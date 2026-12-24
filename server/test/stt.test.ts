import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { openDatabase } from "../src/db.js";
import { AppError } from "../src/errors.js";
import { getLesson, updateSectionContent } from "../src/lessons/repository.js";
import { syncAllLessons } from "../src/lessons/sync.js";
import { createGroqStt } from "../src/stt/groq.js";
import type { TranscribeRequest } from "../src/stt/provider.js";
import { FakeGateway, FakeLlm, sampleLessonBlocks, teacherJson } from "./fixtures.js";

function setup(...steps: (Response | Error)[]) {
  const forms: FormData[] = [];
  const logs: string[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    forms.push(init.body as FormData);
    const step = steps.shift()!;
    if (step instanceof Error) throw step;
    return step;
  }) as unknown as typeof globalThis.fetch;
  return { stt: createGroqStt({ apiKey: "test-key", fetch, log: (l) => logs.push(l) }), forms, logs };
}
const heard = (...segments: object[]) => new Response(JSON.stringify({ segments }), { status: 200 });
const status = (code: number) => new Response("{}", { status: code });
const req = { audio: Buffer.from("audio"), mimeType: "audio/webm;codecs=opus", hint: "Do you have a pet?" };
const errorCode = async (p: Promise<unknown>) => ((await p.catch((e: unknown) => e)) as AppError).code;

describe("Groq speech-to-text", () => {
  it("sends the hint and logs no content", async () => {
    const { stt, forms, logs } = setup(heard({ text: " My cat.", no_speech_prob: 0.01, avg_logprob: -0.2 }));
    expect(await stt.transcribe(req)).toEqual({ text: "My cat." });
    expect(forms[0]!.get("prompt")).toBe("Do you have a pet?");
    expect(forms[0]!.get("language")).toBe("en");
    expect((forms[0]!.get("file") as File).name).toBe("answer.webm");
    expect(logs.join()).toMatch(/model=whisper-large-v3 status=200/);
    expect(logs.join()).not.toMatch(/cat|pet|test-key/);
  });

  it("drops text invented for silence", async () => {
    const { stt } = setup(heard({ text: " Thank you.", no_speech_prob: 0.9, avg_logprob: -1.4 }));
    expect(await stt.transcribe(req)).toEqual({ text: "" });
  });

  it("moves to the next model when a quota is used up, but not for a bad key", async () => {
    const limited = setup(status(429), heard({ text: "My cat." }));
    expect(await limited.stt.transcribe(req)).toEqual({ text: "My cat." });
    expect(limited.forms.map((f) => f.get("model"))).toEqual(["whisper-large-v3", "whisper-large-v3-turbo"]);

    expect(await errorCode(setup(status(429), status(429)).stt.transcribe(req))).toBe("STT_RATE_LIMIT");
    expect(await errorCode(setup(new TypeError("x"), new TypeError("y")).stt.transcribe(req))).toBe("STT_UNREACHABLE");
    const badKey = setup(status(401));
    expect(await errorCode(badKey.stt.transcribe(req))).toBe("STT_UNAUTHORIZED");
    expect(badKey.forms).toHaveLength(1);
  });
});

describe("transcribe API", () => {
  async function open(withStt = true) {
    const db = openDatabase(":memory:");
    const notion = new FakeGateway();
    notion.addLesson("A2 基礎會話c 3/10", sampleLessonBlocks());
    const lessonId = (await syncAllLessons(db, notion, "db-id")).lessons[0]!.id;
    const warmUp = getLesson(db, lessonId)!.sections.find((s) => s.title === "Warm-up")!;
    updateSectionContent(db, lessonId, warmUp.id, {
      prompts: ["Do you have a pet?"],
      vocabulary: [{ term: "kitten" }],
      referenceAnswers: [{ prompt: "Do you have a pet?", answer: "SECRET" }],
    });
    const calls: TranscribeRequest[] = [];
    const stt = {
      transcribe: async (r: TranscribeRequest) => {
        calls.push(r);
        return { text: "My cat." };
      },
    };
    const llm = new FakeLlm().reply(teacherJson({ teacherReply: "Hi! Do you have a pet?" }));
    const app = createApp({ db, notion: null, llm, stt: withStt ? stt : null });
    const { body } = await request(app).post("/api/sessions").send({ lessonId }).expect(201);
    return { app, calls, id: body.id as string };
  }
  const post = (app: Awaited<ReturnType<typeof open>>["app"], id: string, body = "audio") =>
    request(app).post(`/api/sessions/${id}/transcribe`).set("Content-Type", "audio/webm;codecs=opus").send(Buffer.from(body));

  it("uses the vocabulary and the question as the hint, never the answer key", async () => {
    const { app, calls, id } = await open();
    expect((await request(app).get("/api/stt/status")).body).toEqual({ configured: true });
    expect((await post(app, id).expect(200)).body).toEqual({ text: "My cat." });
    expect(calls[0]!.audio.toString()).toBe("audio");
    expect(calls[0]!.hint).toMatch(/^kitten\. .*Do you have a pet\?$/);
    expect(calls[0]!.hint).not.toContain("SECRET");
  });

  it("rejects an unknown session, an empty recording and a missing key", async () => {
    const { app, id } = await open();
    await post(app, "nope").expect(404);
    await post(app, id, "").expect(400);
    const without = await open(false);
    expect((await request(without.app).get("/api/stt/status")).body.configured).toBe(false);
    expect((await post(without.app, without.id).expect(503)).body.error.code).toBe("STT_NOT_CONFIGURED");
  });
});
