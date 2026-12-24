import { AppError, sttError, sttRateLimited, sttUnauthorized, sttUnreachable } from "../errors.js";
import type { SttProvider } from "./provider.js";

export interface GroqSttOptions {
  apiKey: string;
  /** Tried in order. Each model has its own free quota, so the next one covers a used-up one. */
  models?: string[];
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Receives one non-sensitive line per request (NFR-06): model, status, latency, size. */
  log?: (line: string) => void;
}

const ENDPOINT = "https://api.groq.com/openai/v1/audio/transcriptions";
/** Whisper reads at most 224 prompt tokens and keeps the end, so stay well below that. */
const MAX_HINT_CHARS = 600;

export function createGroqStt({
  apiKey,
  models = ["whisper-large-v3", "whisper-large-v3-turbo"],
  fetch: fetchImpl = globalThis.fetch,
  timeoutMs = 6_000,
  log = (line) => console.info(line),
}: GroqSttOptions): SttProvider {
  return {
    async transcribe({ audio, mimeType, hint }) {
      let failure: AppError = sttUnreachable();
      for (const model of models) {
        const form = new FormData();
        form.set("model", model);
        form.set("language", "en");
        form.set("temperature", "0");
        form.set("response_format", "verbose_json");
        if (hint) form.set("prompt", hint.slice(-MAX_HINT_CHARS));
        // Groq picks the decoder from the file extension.
        const extension = mimeType.includes("mp4") ? "mp4" : mimeType.includes("ogg") ? "ogg" : "webm";
        form.set("file", new Blob([new Uint8Array(audio)], { type: mimeType }), `answer.${extension}`);

        const started = Date.now();
        let status: number | "network" = "network";
        try {
          const res = await fetchImpl(ENDPOINT, {
            method: "POST",
            headers: { Authorization: `Bearer ${apiKey}` },
            body: form,
            signal: AbortSignal.timeout(timeoutMs),
          });
          status = res.status;
          if (res.ok) return { text: spokenText((await res.json()) as WhisperResponse) };
          failure =
            status === 401 || status === 403
              ? sttUnauthorized()
              : status === 429
                ? sttRateLimited()
                : status >= 500
                  ? sttUnreachable()
                  : sttError(status);
        } catch {
          failure = sttUnreachable();
        } finally {
          log(`[stt] model=${model} status=${status} ms=${Date.now() - started} bytes=${audio.length}`);
        }
        // A bad key or bad audio fails the same way on every model.
        if (failure.code !== "STT_RATE_LIMIT" && failure.code !== "STT_UNREACHABLE") break;
      }
      throw failure;
    },
  };
}

interface WhisperResponse {
  text?: string;
  segments?: { text: string; no_speech_prob?: number; avg_logprob?: number }[];
}

/** Whisper invents text for silence; drop segments it itself rates as unlikely speech (its own rule). */
function spokenText(body: WhisperResponse): string {
  if (!body.segments) return (body.text ?? "").trim();
  return body.segments
    .filter((s) => !((s.no_speech_prob ?? 0) > 0.6 && (s.avg_logprob ?? 0) < -1))
    .map((s) => s.text)
    .join("")
    .trim();
}
