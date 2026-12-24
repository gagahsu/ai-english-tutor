import { ApiError } from "../api";
import type { Recorder } from "./recorder";
import type { SttEngine } from "./stt";

/** How long to wait for the browser's last words when they are needed after all. */
const BROWSER_END_TIMEOUT_MS = 3_000;

/**
 * Runs the browser's recognition for live words while also recording the answer; when the student
 * stops, a more accurate server transcription replaces the browser's text. If that fails, the
 * browser's text is kept, so this is never worse than the browser alone.
 */
export function createHybridStt(
  browser: SttEngine,
  startRecorder: () => Recorder,
  transcribe: (sessionId: string, audio: Blob) => Promise<string>,
): SttEngine {
  return {
    supported: browser.supported,
    start(language, handlers, sessionId) {
      if (!sessionId || language !== "en-US") return browser.start(language, handlers);

      let browserText = "";
      let browserError: string | null = null;
      let finishing = false;
      let settled = false;
      let browserEnded!: () => void;
      const browserEnd = new Promise<void>((resolve) => (browserEnded = resolve));

      const recorder = startRecorder();
      const settle = () => {
        settled = true;
        handlers.onEnd();
      };

      async function finish() {
        if (finishing || settled) return;
        finishing = true;
        let reason: string | null = null;
        let text = "";
        try {
          const audio = await recorder.stop();
          if (settled) return;
          if (audio) text = await transcribe(sessionId!, audio);
          else reason = "沒有錄到聲音。";
        } catch (err) {
          reason = err instanceof ApiError ? err.message : "高準確度辨識失敗。";
        }
        if (settled) return;
        if (text) {
          recognition.abort();
          handlers.onFinal(text);
          return settle();
        }
        await Promise.race([browserEnd, new Promise((r) => setTimeout(r, BROWSER_END_TIMEOUT_MS))]);
        if (settled) return;
        if (browserText && reason) handlers.onFallback?.(reason);
        if (!browserText && browserError) handlers.onError(browserError);
        settle();
      }

      const recognition = browser.start(language, {
        onInterim(interim) {
          if (!settled) handlers.onInterim(interim);
        },
        onFinal(final) {
          if (settled) return;
          browserText = final;
          handlers.onFinal(final);
        },
        onError(code) {
          if (settled) return;
          browserError = code;
          // A denied microphone, or silence until the browser gave up, ends the recording. Any
          // other browser failure does not matter while our own recording is running.
          if (code === "not-allowed" || (code === "no-speech" && !finishing)) {
            recorder.abort();
            handlers.onError(code);
            settle();
          }
        },
        onEnd() {
          browserEnded();
          if (!browserError) void finish();
        },
      });

      return {
        stop() {
          recognition.stop();
          void finish();
        },
        abort() {
          settled = true;
          recorder.abort();
          recognition.abort();
        },
      };
    },
  };
}
