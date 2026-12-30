import type { LiveConnection } from "../api";
import type { ConnectLive, LiveSocket } from "./gemini";
import { INPUT_RATE, toBase64 } from "./pcm";

/**
 * Writes down what the student really said, on a connection of its own that knows nothing about the
 * lesson. The teacher's connection also offers a transcript, but with the handout in its context it
 * rewrites answers and even turns "uh..." into a sentence from the handout.
 */
export interface Captions {
  readonly active: boolean;
  /** One stretch of speech: samples while the student talks, then `end`. */
  send(samples: Int16Array): void;
  end(): void;
  close(): void;
}

export interface CaptionsOptions {
  connection: LiveConnection["captions"];
  connect: ConnectLive;
  /** One finished stretch of speech; empty when it held only thinking sounds. */
  onText(text: string): void;
}

const MAX_FAILURES = 4;
const FILLERS = /^(?:(?:u+h*m*|a+h+|o+h+|e+r+m*|h*m+|m+h+m+|呃+|嗯+|啊+|喔+|哦+|痾+|額+|诶+|欸+)[\s,.…，。、?!？！-]*)+$/iu;

export const isFiller = (text: string) => FILLERS.test(text.trim());

export function createCaptions({ connection, connect, onText }: CaptionsOptions): Captions {
  let socket: LiveSocket | null = null;
  let closed = !connection;
  let failures = 0;

  async function open() {
    if (closed || !connection) return;
    let mine: LiveSocket | null = null;
    let over = false;
    let ready = false;
    const lost = () => {
      if (over) return;
      over = true;
      if (socket === mine) socket = null;
      // Google ends a transcription connection after about ten minutes; simply open the next one.
      if (!closed && ++failures <= MAX_FAILURES) setTimeout(() => void open(), 500 * failures);
    };
    try {
      mine = await connect(connection, null, {
        message(m) {
          if (closed || over) return;
          if (m.setupComplete) {
            ready = true;
            if (mine) socket = mine;
          }
          const text = m.serverContent?.inputTranscription?.text?.trim();
          if (!text) return;
          failures = 0;
          onText(isFiller(text) ? "" : text);
        },
        close: lost,
      });
      if (closed) return mine.close();
      if (ready && !over) socket = mine;
    } catch {
      lost();
    }
  }
  void open();

  return {
    get active() {
      return !!socket;
    },
    send(samples) {
      socket?.sendRealtimeInput({ audio: { data: toBase64(samples), mimeType: `audio/pcm;rate=${INPUT_RATE}` } });
    },
    end() {
      socket?.sendRealtimeInput({ audioStreamEnd: true });
    },
    close() {
      closed = true;
      socket?.close();
      socket = null;
    },
  };
}
