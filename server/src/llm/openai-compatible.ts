import {
  AppError,
  llmDailyLimit,
  llmError,
  llmModelUnavailable,
  llmNoBudget,
  llmRateLimited,
  llmTooLarge,
  llmUnauthorized,
  llmUnreachable,
} from "../errors.js";
import type { ChatMessage, CompletionRequest, LlmProvider } from "./provider.js";

export interface Vendor {
  name: string;
  /** Chat completions URL. */
  endpoint: string;
  /** The .env variable that holds the key, named in error messages. */
  keyVar: string;
}

export const GROQ: Vendor = {
  name: "Groq",
  endpoint: "https://api.groq.com/openai/v1/chat/completions",
  keyVar: "GROQ_API_KEY",
};
export const GEMINI: Vendor = {
  name: "Gemini",
  endpoint: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
  keyVar: "GEMINI_API_KEY",
};

export interface ProviderOptions {
  vendor: Vendor;
  apiKey: string;
  model: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Base backoff before retrying a timeout, 5xx or 429; doubles per attempt (a short Retry-After wins). */
  retryDelayMs?: number;
  /** Receives one non-sensitive line per request (NFR-06): model, status, latency, tokens. */
  log?: (line: string) => void;
}

const DEFAULT_RATE_LIMIT_WAIT_MS = 5_000;
const MAX_ATTEMPTS = 3;

/** Talks to one model of a vendor with an OpenAI-compatible chat API. */
export function createProvider({
  vendor,
  apiKey,
  model,
  fetch: fetchImpl = globalThis.fetch,
  timeoutMs = 30_000,
  retryDelayMs = 1_500,
  log = (line) => console.info(line),
}: ProviderOptions): LlmProvider {
  async function attempt(req: CompletionRequest): Promise<{ res: Response; body: ChatResponse }> {
    const res = await fetchImpl(vendor.endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: req.image ? withImage(req.messages, req.image) : req.messages,
        max_completion_tokens: req.maxTokens,
        temperature: req.temperature,
        // These models reason before answering; more effort costs quota and makes the student wait.
        reasoning_effort: "low",
        ...(req.json ? { response_format: { type: "json_object" } } : {}),
      }),
      signal: AbortSignal.timeout(req.timeoutMs ?? timeoutMs),
    });
    const text = await res.text();
    try {
      return { res, body: (JSON.parse(text) ?? {}) as ChatResponse };
    } catch {
      return { res, body: {} };
    }
  }

  return {
    model,
    async complete(req) {
      for (let tries = 1; ; tries++) {
        const started = Date.now();
        const line = (rest: string) => log(`[llm] purpose=${req.purpose} model=${model} ${rest} ms=${Date.now() - started}`);
        let reply: Awaited<ReturnType<typeof attempt>>;
        try {
          reply = await attempt(req);
        } catch {
          line("error=network");
          if (tries < MAX_ATTEMPTS) {
            await sleep(retryDelayMs * 2 ** (tries - 1));
            continue;
          }
          throw llmUnreachable();
        }

        const { res, body } = reply;
        if (res.ok) {
          const choice = body.choices?.[0];
          const cut = choice?.finish_reason === "length" ? " finish=length" : "";
          line(`status=200 tokens=${body.usage?.prompt_tokens ?? "?"}+${body.usage?.completion_tokens ?? "?"}${cut}`);
          return { text: choice?.message?.content ?? "" };
        }
        line(`status=${res.status}`);

        // Groq rejects output that is not JSON; hand it back like any invalid reply, so the caller retries.
        if (body.error?.code === "json_validate_failed") return { text: body.error.failed_generation ?? "" };

        const err = toAppError(res.status, body, vendor, model);
        const retryAfter = Number(res.headers.get("retry-after")) * 1000;
        const patience = req.rateLimitWaitMs ?? DEFAULT_RATE_LIMIT_WAIT_MS;
        const retryable = res.status >= 500 || (err.code === "LLM_RATE_LIMIT" && !isDaily(body) && !(retryAfter > patience));
        if (tries < MAX_ATTEMPTS && retryable) {
          await sleep(retryAfter > 0 ? retryAfter : retryDelayMs * 2 ** (tries - 1));
          continue;
        }
        throw err;
      }
    },
  };
}

// Another model can still answer after these; a bad key must be reported, not hidden.
const TRY_NEXT = new Set(["LLM_RATE_LIMIT", "LLM_MODEL_UNAVAILABLE", "LLM_UNREACHABLE", "LLM_TOO_LARGE", "LLM_ERROR"]);

/**
 * Tries the providers in order. Free quotas are counted per model, so when one runs out in the
 * middle of a class the next one carries on. If all fail, the first one's error is reported.
 */
export function withFallback(providers: LlmProvider[]): LlmProvider {
  const [first] = providers;
  if (!first) throw new Error("withFallback needs at least one provider");
  return {
    model: first.model,
    async complete(req) {
      let failure: AppError | undefined;
      for (const provider of providers) {
        try {
          return await provider.complete(req);
        } catch (err) {
          if (!(err instanceof AppError)) throw err;
          failure ??= err;
          if (!TRY_NEXT.has(err.code)) break;
        }
      }
      throw failure!;
    },
  };
}

const withImage = (messages: ChatMessage[], url: string) =>
  messages.map((m, i) =>
    i === messages.length - 1
      ? { ...m, content: [{ type: "text", text: m.content }, { type: "image_url", image_url: { url } }] }
      : m,
  );

interface ChatResponse {
  choices?: { message?: { content?: string | null }; finish_reason?: string }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string; code?: string | number; failed_generation?: string };
}

const isDaily = (body: ChatResponse) => /per ?day/i.test(body.error?.message ?? "");

function toAppError(status: number, body: ChatResponse, vendor: Vendor, model: string): AppError {
  if (status === 401 || status === 403) return llmUnauthorized(vendor.name, vendor.keyVar);
  if (status === 402) return llmNoBudget(vendor.name);
  if (status === 404) return llmModelUnavailable(vendor.name, model);
  if (status === 413) return llmTooLarge();
  if (status === 429) return isDaily(body) ? llmDailyLimit() : llmRateLimited();
  if (status >= 500) return llmUnreachable();
  return llmError(status);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
