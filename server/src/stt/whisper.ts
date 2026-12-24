import { sttFailed, sttUnreachable } from "../errors.js";
import type { SttLanguage, SttProvider } from "./provider.js";

export interface WhisperOptions {
  /** Base URL of a running whisper.cpp `whisper-server`, e.g. http://127.0.0.1:8080. */
  url: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Receives one non-sensitive line per request (NFR-06): status, latency, audio size; never the text. */
  log?: (line: string) => void;
}

// Whisper only reads the end of a long prompt, and a longer one slows every request down.
const MAX_PROMPT_CHARS = 400;
const HEALTH_TIMEOUT_MS = 2_000;

/** The only code that talks to whisper.cpp's HTTP server. */
export function createWhisperProvider({
  url,
  fetch: fetchImpl = globalThis.fetch,
  timeoutMs = 60_000,
  log = (line) => console.info(line),
}: WhisperOptions): SttProvider {
  const base = url.replace(/\/+$/, "");
  return {
    async ready() {
      try {
        // 503 while the model is still loading.
        return (await fetchImpl(`${base}/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) })).ok;
      } catch {
        return false;
      }
    },

    async transcribe({ audio, language, vocabulary }) {
      const form = new FormData();
      form.set("file", new Blob([new Uint8Array(audio)], { type: "audio/wav" }), "answer.wav");
      form.set("response_format", "json");
      form.set("language", language === "zh-TW" ? "zh" : "en");
      form.set("temperature", "0");
      form.set("prompt", buildPrompt(language, vocabulary));

      const started = Date.now();
      const done = (outcome: string) => log(`[stt] engine=whisper ${outcome} ms=${Date.now() - started} bytes=${audio.length}`);
      let res: Response;
      let body: { text?: unknown } | null;
      try {
        res = await fetchImpl(`${base}/inference`, { method: "POST", body: form, signal: AbortSignal.timeout(timeoutMs) });
        body = (await res.json().catch((err: unknown) => {
          if (err instanceof SyntaxError) return null;
          throw err;
        })) as { text?: unknown } | null;
      } catch {
        done("error=network");
        throw sttUnreachable();
      }
      done(`status=${res.status}`);
      if (!res.ok || typeof body?.text !== "string") throw sttFailed();
      return cleanTranscript(body.text);
    },
  };
}

export function buildPrompt(language: SttLanguage, vocabulary: string[]): string {
  // The Chinese sentence steers Whisper towards Traditional characters.
  let prompt = language === "zh-TW" ? "以下是繁體中文的句子，可能夾雜英文。" : "";
  const terms: string[] = [];
  for (const term of new Set(vocabulary.map((t) => t.replace(/\s+/g, " ").trim()).filter(Boolean))) {
    if (prompt.length + [...terms, term].join(", ").length > MAX_PROMPT_CHARS) break;
    terms.push(term);
  }
  if (terms.length) prompt += `Vocabulary: ${terms.join(", ")}.`;
  return prompt;
}

/**
 * Joins Whisper's segment lines and drops the annotations it writes for non-speech, such as
 * "[BLANK_AUDIO]", "(字幕製作:…)" or "♪". Spoken words never come back in brackets.
 */
export function cleanTranscript(text: string): string {
  return text
    .replace(/\[[^\]]*\]|\([^)]*\)|（[^）]*）|【[^】]*】|[♪♫]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
