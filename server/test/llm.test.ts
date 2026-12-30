import { describe, expect, it } from "vitest";
import { AppError } from "../src/errors.js";
import { createProvider, GROQ, withFallback } from "../src/llm/openai-compatible.js";

type Step = Response | Error;

function setup(...steps: Step[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const logs: string[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const step = steps.shift();
    if (!step) throw new Error("no response queued");
    if (step instanceof Error) throw step;
    return step;
  }) as unknown as typeof globalThis.fetch;
  const llm = createProvider({ vendor: GROQ, apiKey: "test-key", model: "m-1", fetch, retryDelayMs: 0, log: (l) => logs.push(l) });
  return { llm, calls, logs };
}

const ok = (content: string) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 12, completion_tokens: 3 } }), {
    status: 200,
  });
const status = (code: number, headers: Record<string, string> = {}) => new Response("{}", { status: code, headers });

const fail = (code: number, error: object) => new Response(JSON.stringify({ error }), { status: code });

const req = { messages: [{ role: "user" as const, content: "PRIVATE TRANSCRIPT" }], json: true, purpose: "turn" };

async function errorCode(p: Promise<unknown>) {
  const err = await p.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(AppError);
  return (err as AppError).code;
}

describe("OpenAI-compatible provider", () => {
  it("sends a JSON-mode chat request and logs usage without content", async () => {
    const { llm, calls, logs } = setup(ok('{"a":1}'));
    expect(await llm.complete(req)).toEqual({ text: '{"a":1}' });

    expect(calls[0]!.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer test-key");
    expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({
      model: "m-1",
      response_format: { type: "json_object" },
      messages: req.messages,
    });
    expect(logs).toEqual([expect.stringMatching(/purpose=turn model=m-1 status=200 tokens=12\+3 ms=\d+/)]);
    expect(logs.join()).not.toContain("PRIVATE");
    expect(logs.join()).not.toContain("test-key");
  });

  it("shows a picture with the last message", async () => {
    const { llm, calls } = setup(ok("{}"));
    await llm.complete({ ...req, image: "data:image/jpeg;base64,AA" });
    expect(JSON.parse(calls[0]!.init.body as string).messages.at(-1).content).toEqual([
      { type: "text", text: "PRIVATE TRANSCRIPT" },
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,AA" } },
    ]);
  });

  it("retries a 5xx or a network failure up to twice", async () => {
    expect((await setup(status(503), ok("x")).llm.complete(req)).text).toBe("x");
    expect((await setup(new TypeError("fetch failed"), status(502), ok("y")).llm.complete(req)).text).toBe("y");
    const down = setup(new TypeError("a"), new TypeError("b"), new TypeError("c"));
    expect(await errorCode(down.llm.complete(req))).toBe("LLM_UNREACHABLE");
    expect(down.calls).toHaveLength(3);
  });

  it("retries a short rate limit up to twice, then reports it", async () => {
    expect((await setup(status(429, { "retry-after": "0" }), status(429), ok("z")).llm.complete(req)).text).toBe("z");
    const limited = setup(status(429), status(429), status(429));
    expect(await errorCode(limited.llm.complete(req))).toBe("LLM_RATE_LIMIT");
    expect(limited.calls).toHaveLength(3);
    const long = setup(status(429, { "retry-after": "60" }));
    expect(await errorCode(long.llm.complete(req))).toBe("LLM_RATE_LIMIT");
    expect(long.calls).toHaveLength(1);
  });

  it("waits out a longer limit only when the caller can", async () => {
    const s = setup(status(429, { "retry-after": "0.01" }), ok("done"));
    expect((await s.llm.complete({ ...req, rateLimitWaitMs: 5 }).catch((e: AppError) => ({ text: e.code }))).text).toBe("LLM_RATE_LIMIT");
    expect((await setup(status(429, { "retry-after": "0.01" }), ok("done")).llm.complete({ ...req, rateLimitWaitMs: 50 })).text).toBe("done");
  });

  it("does not retry when the daily quota is used up", async () => {
    const s = setup(fail(429, { message: "Rate limit reached on requests per day (RPD): Limit 100, Used 100" }));
    await expect(s.llm.complete(req)).rejects.toMatchObject({ code: "LLM_RATE_LIMIT", message: expect.stringContaining("今天") });
    expect(s.calls).toHaveLength(1);
  });

  it("returns output the vendor rejected as invalid JSON, so the caller can ask again", async () => {
    const s = setup(fail(400, { code: "json_validate_failed", failed_generation: "Hello" }));
    expect(await s.llm.complete(req)).toEqual({ text: "Hello" });
  });

  it("maps auth and other client errors", async () => {
    expect(await errorCode(setup(status(401)).llm.complete(req))).toBe("LLM_UNAUTHORIZED");
    expect(await errorCode(setup(status(402)).llm.complete(req))).toBe("LLM_NO_BUDGET");
    expect(await errorCode(setup(status(400)).llm.complete(req))).toBe("LLM_ERROR");
    expect(await errorCode(setup(status(404)).llm.complete(req))).toBe("LLM_MODEL_UNAVAILABLE");
    expect(await errorCode(setup(status(413)).llm.complete(req))).toBe("LLM_TOO_LARGE");
  });
});

describe("withFallback", () => {
  const limited = () => setup(status(429, { "retry-after": "60" }));

  it("moves to the next model when one is out of quota", async () => {
    const [a, b] = [limited(), setup(ok("from b"))];
    expect((await withFallback([a.llm, b.llm]).complete(req)).text).toBe("from b");
  });

  it("lets the backup vendor answer when the first rejects the request", async () => {
    const [a, b] = [setup(status(400)), setup(ok("from b"))];
    expect((await withFallback([a.llm, b.llm]).complete(req)).text).toBe("from b");
  });

  it("reports a bad key instead of hiding it, and the first error when all fail", async () => {
    const b = setup(ok("unused"));
    expect(await errorCode(withFallback([setup(status(401)).llm, b.llm]).complete(req))).toBe("LLM_UNAUTHORIZED");
    expect(b.calls).toHaveLength(0);
    expect(await errorCode(withFallback([limited().llm, setup(status(404)).llm]).complete(req))).toBe("LLM_RATE_LIMIT");
  });
});
