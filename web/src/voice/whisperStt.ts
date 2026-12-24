import { ApiError, type api as Api } from "../api";
import { canRecord, recordWav, type WavRecording } from "./recorder";
import type { SttEngine, SttHandlers, SttRecording } from "./stt";

interface Recorder {
  available(): boolean;
  record(onTimeUp: () => void): Promise<WavRecording>;
}

/**
 * Prefers the user's own Whisper (through our backend) and falls back to the browser's recogniser.
 * The fallback may send audio to the browser vendor, so `engine` always says which one is in use
 * and the UI shows it.
 */
export function createStt(
  api: Pick<typeof Api, "sttStatus" | "transcribe">,
  browser: SttEngine,
  recorder: Recorder = { available: canRecord, record: recordWav },
): SttEngine {
  const fallback = browser.supported ? ("browser" as const) : null;
  let engine: SttEngine["engine"] = fallback;

  function startWhisper(language: Parameters<SttEngine["start"]>[0], handlers: SttHandlers, lessonId?: string): SttRecording {
    let over = false;
    let stopRequested = false;
    let recording: WavRecording | null = null;
    const upload = new AbortController();

    const end = (errorCode?: string) => {
      if (over) return;
      over = true;
      if (errorCode) handlers.onError(errorCode);
      handlers.onEnd();
    };

    const finish = async (rec: WavRecording) => {
      try {
        const wav = await rec.stop();
        if (over) return;
        if (!wav) return end("no-speech");
        const text = await api.transcribe(wav, language, lessonId, upload.signal);
        if (over) return;
        if (!text) return end("no-speech");
        handlers.onFinal(text);
        end();
      } catch (err) {
        if (over) return;
        const code = err instanceof ApiError ? err.code : "";
        if (code !== "STT_UNREACHABLE" && code !== "STT_NOT_CONFIGURED" && code !== "TIMEOUT") return end("whisper-failed");
        engine = fallback ?? "whisper";
        end(fallback ? "whisper-fallback" : "whisper-unavailable");
      }
    };

    const stop = () => {
      if (stopRequested) return;
      stopRequested = true;
      // Still waiting for the microphone: finished below once it opens.
      if (recording) void finish(recording);
    };

    recorder.record(stop).then(
      (rec) => {
        if (over) return rec.abort();
        recording = rec;
        if (stopRequested) void finish(rec);
        else handlers.onStart?.();
      },
      (err: unknown) => {
        const name = (err as DOMException | undefined)?.name;
        end(name === "NotAllowedError" || name === "SecurityError" ? "not-allowed" : "audio-capture");
      },
    );

    return {
      stop,
      abort() {
        if (over) return;
        recording?.abort();
        upload.abort();
        end("aborted");
      },
    };
  }

  return {
    // Optimistic until check() has asked the server.
    supported: browser.supported || recorder.available(),
    get engine() {
      return engine;
    },
    async check() {
      const status = await api.sttStatus().catch(() => ({ configured: false, ok: false }));
      engine = status.ok && recorder.available() ? "whisper" : fallback;
      return { whisperConfigured: status.configured };
    },
    start: (language, handlers, lessonId) =>
      engine === "whisper" ? startWhisper(language, handlers, lessonId) : browser.start(language, handlers, lessonId),
  };
}
