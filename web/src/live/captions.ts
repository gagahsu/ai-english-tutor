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
  /** A finished piece of speech, of which one answer may have several; empty when it held only thinking sounds. */
  onText(text: string): void;
  /** What the piece being spoken sounds like so far; each version replaces the one before. Thinking sounds included. */
  onInterim(text: string): void;
}

const MAX_FAILURES = 4;
/** Speech kept while a connection is being replaced. */
const MAX_QUEUED_MS = 15_000;
const FILLERS = /^(?:(?:u+h*m*|a+h+|o+h+|e+r+m*|h*m+|m+h+m+|呃+|嗯+|啊+|喔+|哦+|痾+|額+|诶+|欸+)[\s,.…，。、?!？！-]*)+$/iu;

export const isFiller = (text: string) => FILLERS.test(text.trim());

/** Nobody ends a sentence with these, whatever punctuation the captions add. */
const NEVER_LAST = /(?:\b(?:and|but|or|because|the|a|an|my|your|our|their|u+h+m*|u+m+|e+r+m*|h+m+)|呃|嗯|痾|額|因為)[\s,.…，。]*$/iu;
/** These can end one ("Yes, I am."), so only without a full stop. */
const RARELY_LAST = /(?:\b(?:so|if|when|that|which|who|to|of|for|with|in|on|at|from|about|his|her|i|we|they|he|she|is|am|are|was|were|very|like)|那個|就是|然後)(?:[\s,，]*|\s*(?:…|\.{3}))$/iu;

/** Whether the student is still looking for words, judging by what they said last. */
export const isThinking = (text: string) => !!text.trim() && (isFiller(text) || NEVER_LAST.test(text.trim()) || RARELY_LAST.test(text.trim()));

export function createCaptions({ connection, connect, onText, onInterim }: CaptionsOptions): Captions {
  let socket: LiveSocket | null = null;
  let closed = !connection;
  let failures = 0;
  let queue: (Int16Array | "end")[] = [];
  let queuedMs = 0;
  const msOf = (s: Int16Array | "end") => (s === "end" ? 0 : (s.length / INPUT_RATE) * 1_000);

  function deliver(item: Int16Array | "end") {
    if (socket) {
      socket.sendRealtimeInput(item === "end" ? { audioStreamEnd: true } : { audio: { data: toBase64(item), mimeType: `audio/pcm;rate=${INPUT_RATE}` } });
      return;
    }
    if (closed || failures > MAX_FAILURES) return;
    queue.push(item);
    queuedMs += msOf(item);
    while (queuedMs > MAX_QUEUED_MS) queuedMs -= msOf(queue.shift()!);
  }
  function use(next: LiveSocket) {
    if (socket === next) return;
    socket = next;
    const waiting = queue;
    queue = [];
    queuedMs = 0;
    waiting.forEach(deliver);
  }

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
            if (mine) use(mine);
          }
          const interim = m.serverContent?.interimInputTranscription?.text?.trim();
          if (interim !== undefined) onInterim(interim);
          const text = m.serverContent?.inputTranscription?.text?.trim();
          if (!text) return;
          failures = 0;
          onText(isFiller(text) ? "" : text);
        },
        close: lost,
      });
      if (closed) return mine.close();
      if (ready && !over) use(mine);
    } catch {
      lost();
    }
  }
  void open();

  return {
    get active() {
      return !closed && (!!socket || failures <= MAX_FAILURES);
    },
    send: deliver,
    end: () => deliver("end"),
    close() {
      closed = true;
      socket?.close();
      socket = null;
    },
  };
}
