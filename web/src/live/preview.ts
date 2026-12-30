import { ApiError, type PreviewToken } from "../api";
import type { Speaker } from "./audio";
import type { ConnectLive, LiveSocket } from "./gemini";
import { fromBase64 } from "./pcm";

export interface PreviewOptions {
  /** Kept samples of the same teacher and voice play again without asking Google. */
  key: string;
  token(): Promise<PreviewToken>;
  connect: ConnectLive;
  openSpeaker(onIdle: () => void): Speaker;
}

const SILENT_MS = 15_000;
const samples = new Map<string, Int16Array[]>();
export const forgetSamples = () => samples.clear();

/** Lets a teacher introduce themselves, on the live service itself, so they sound as they do in class. */
export function playPreview({ key, token, connect, openSpeaker }: PreviewOptions): { done: Promise<void>; stop(): void } {
  let socket: LiveSocket | null = null;
  let over = false;
  let complete = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const done = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Opened at once, while the click still counts as permission to make a sound.
  const speaker = openSpeaker(() => {
    if (complete) end();
  });

  function end(err?: Error) {
    if (over) return;
    over = true;
    clearTimeout(timer);
    socket?.close();
    speaker.close();
    if (err) reject(err);
    else resolve();
  }
  const waitForSound = () => {
    clearTimeout(timer);
    timer = setTimeout(() => end(new ApiError("LIVE_TIMEOUT", "Gemini 沒有回應，請再試一次。")), SILENT_MS);
  };

  async function run() {
    const kept = samples.get(key);
    if (kept) {
      complete = true;
      kept.forEach((s) => speaker.play(s));
      return;
    }
    waitForSound();
    const connection = await token();
    if (over) return;
    const heard: Int16Array[] = [];
    let begun = false;
    const begin = () => {
      if (begun || !socket || !ready) return;
      begun = true;
      socket.sendClientContent({ turns: [{ role: "user", parts: [{ text: "(The student is listening. Introduce yourself now.)" }] }], turnComplete: true });
    };
    let ready = false;
    const opened = await connect(connection, null, {
      message(m) {
        if (over) return;
        if (m.setupComplete) {
          ready = true;
          begin();
        }
        for (const part of m.serverContent?.modelTurn?.parts ?? []) {
          if (!part.inlineData?.data) continue;
          waitForSound();
          const sound = fromBase64(part.inlineData.data);
          heard.push(sound);
          speaker.play(sound);
        }
        if (m.serverContent?.turnComplete) {
          clearTimeout(timer);
          if (!heard.length) return end(new ApiError("LIVE_SILENT", "這次沒有收到聲音，請再試一次。"));
          samples.set(key, heard);
          complete = true;
          if (!speaker.playing) end();
        }
      },
      close(reason) {
        if (complete) return;
        const quota = /quota|exhaust|rate limit|too many/i.test(reason);
        end(new ApiError("LIVE_CLOSED", quota ? "Gemini 即時語音的免費額度暫時用完了，請等一分鐘再試聽。" : `試聽連線中斷${reason ? `（${reason.slice(0, 160)}）` : ""}，請再試一次。`));
      },
    });
    if (over) return opened.close();
    socket = opened;
    begin();
  }
  run().catch((err) => end(err instanceof Error ? err : new Error(String(err))));

  return {
    done,
    stop() {
      if (over) return;
      speaker.flush();
      end();
    },
  };
}
