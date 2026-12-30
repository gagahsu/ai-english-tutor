import type { FunctionCall, FunctionResponse, LiveServerMessage } from "@google/genai";
import { ApiError, type api as realApi, type ClassPosition, type LiveConnection } from "../api";
import type { AudioIO } from "./audio";
import { createCaptions, type Captions } from "./captions";
import { fromBase64, INPUT_RATE, toBase64 } from "./pcm";
import { createVad } from "./vad";
import { emptyExchange, type LiveTeacher, type Panel, type SpokenExchange, type TeacherEvents, type TeacherState } from "./teacher";

/** The part of the SDK's session this uses, so tests can stand in for Google. */
export interface LiveSocket {
  sendRealtimeInput(input: { audio?: { data: string; mimeType: string }; audioStreamEnd?: boolean }): void;
  sendClientContent(content: { turns: { role: string; parts: { text: string }[] }[]; turnComplete: boolean }): void;
  sendToolResponse(response: { functionResponses: FunctionResponse[] }): void;
  close(): void;
}
export type ConnectLive = (
  connection: Pick<LiveConnection, "token" | "model" | "apiVersion" | "baseUrl">,
  resumeHandle: string | null,
  on: { message(m: LiveServerMessage): void; close(reason: string): void },
) => Promise<LiveSocket>;

export const connectGemini: ConnectLive = async (connection, resumeHandle, on) => {
  // Loaded only when a live class starts.
  const { GoogleGenAI, Modality } = await import("@google/genai");
  const ai = new GoogleGenAI({
    apiKey: connection.token,
    httpOptions: { apiVersion: connection.apiVersion ?? "v1beta", ...(connection.baseUrl ? { baseUrl: connection.baseUrl } : {}) },
  });
  // Everything else, such as the teacher's instructions and tools, is locked inside the token; the
  // browser never sees it.
  const captions = connection.model.includes("transcribe");
  return ai.live.connect({
    model: connection.model,
    config: captions
      ? { responseModalities: [Modality.TEXT], inputAudioTranscription: {} }
      : { responseModalities: [Modality.AUDIO], sessionResumption: resumeHandle ? { handle: resumeHandle } : {} },
    callbacks: { onmessage: on.message, onclose: (e) => on.close(e.reason ?? ""), onerror: () => {} },
  }) as Promise<LiveSocket>;
};

export interface GeminiTeacherOptions {
  api: Pick<typeof realApi, "connectLive" | "saveLiveTurn" | "moveClass">;
  sessionId: string;
  audio: AudioIO;
  connect: ConnectLive;
  events: TeacherEvents;
}

const SETUP_TIMEOUT_MS = 12_000;
/** The goodbye is said around the end_lesson call; close without it if it never comes. */
const LAST_WORDS_MS = 5_000;
const MAX_RECONNECTS = 3;
/** She called a tool instead of going on: she is waiting for an answer that never comes. */
const STALLED_MS = 400;
/** She only made a comment; leave the student a moment to react to it. */
const HANGING_MS = 5_000;
/** Her audio has ended but the service never said that her turn has. */
const SILENT_MS = 4_000;
/** Do not keep pushing when the student has simply left the room. */
const MAX_PUSHES = 2;
const GO_ON =
  "(Class note, not from the student: the student is waiting for you. Do not mention this note and do not repeat yourself. Go on with the next step now, and finish with one question or one thing to do. If the class is over, call end_lesson.)";
/** Captions may come after a short reply is complete; wait this long before saving without them. */
const LATE_CAPTION_MS = 3_000;
/** Kept from before speech was detected, so the first syllable is not lost. */
const LEAD_IN_MS = 400;
const PANELS = new Set(["handout", "translation", "phrases", "matching"]);

type After = "finish" | "renew";

export function createGeminiTeacher({ api, sessionId, audio, connect, events }: GeminiTeacherOptions): LiveTeacher {
  let socket: LiveSocket | null = null;
  let connection: LiveConnection | null = null;
  // Each connection gets a number; messages from an older one are ignored.
  let epoch = 0;
  let stopped = false;
  let muted = false;
  let interruptible = true;
  let resumeHandle: string | null = null;
  let reconnects = 0;
  let position: ClassPosition | null = null;

  let current = emptyExchange();
  let currentSection = "";
  let turnDone = true;
  let after: After | null = null;
  let usedTool = false;
  let pushes = 0;
  let push: ReturnType<typeof setTimeout> | undefined;
  // Sensitive: missing a quiet student costs their words, while an extra sound costs nothing.
  const voice = createVad({ startMs: 120, minLevel: 0.006 });
  let captions: Captions | null = null;
  let captionsWork = false;
  /** The student was heard speaking since the current exchange began. */
  let spoke = false;
  /** The teacher connection's own version of what the student said; see captions.ts for why it is second choice. */
  let guess = "";
  /** A finished exchange still waiting for the caption of what the student said in it. */
  let late: ((caption: string | null) => void) | null = null;
  let talking = false;
  let leadIn: Int16Array[] = [];
  let lastWords: ReturnType<typeof setTimeout> | undefined;
  let saving: Promise<void> = Promise.resolve();
  let state: TeacherState = "connecting";

  const setState = (next: TeacherState) => {
    if (state !== next) events.onState((state = next));
  };
  const show = () => events.onExchange({ ...current, corrections: [...current.corrections] });

  /** One stretch of the student's speech, written down; empty if it was only thinking sounds. */
  function caption(text: string) {
    captionsWork = true;
    if (late) return late(text);
    if (!text) return;
    current.student = current.student ? `${current.student} ${text}` : text;
    show();
  }

  /**
   * Closes the current exchange and saves it, in order, without holding up the conversation.
   * `interrupted`: what the student is saying now belongs to the next exchange.
   */
  function commit(interrupted = false) {
    const done: SpokenExchange = current;
    const [sectionId, heard, own] = [currentSection, spoke, guess];
    late?.(null);
    current = emptyExchange();
    currentSection = position?.sectionId ?? sectionId;
    spoke = interrupted && heard;
    guess = "";
    const useGuess = () => {
      // Once captions work, no caption means there was nothing to write down.
      if (!done.student && own.trim() && !(captions?.active && captionsWork && heard)) {
        done.student = own.trim();
        events.onExchange({ ...done });
      }
    };
    let settled: Promise<void> | null = null;
    if (!done.student && done.teacher && heard && !interrupted && captions?.active) {
      settled = new Promise((resolve) => {
        const settle = (text: string | null) => {
          clearTimeout(timer);
          late = null;
          if (text) {
            done.student = text;
            events.onExchange({ ...done });
          } else if (text === null) useGuess();
          resolve();
        };
        const timer = setTimeout(() => settle(null), LATE_CAPTION_MS);
        late = settle;
      });
    } else if (!interrupted) useGuess();
    saving = saving.then(() => settled).then(() => save(done, sectionId));
  }

  async function save(done: SpokenExchange, sectionId: string) {
    const student = done.student?.trim() || null;
    const teacher = done.teacher?.trim() || null;
    if (!student && !teacher) return;
    const turn = { requestId: done.id, sectionId, student, teacher, corrections: done.corrections, phrase: done.phrase };
    try {
      const { position: found } = await api.saveLiveTurn(sessionId, turn).catch(() => api.saveLiveTurn(sessionId, turn));
      if (found && !stopped) moveTo(found);
    } catch {
      events.onNotice("剛才那段對話沒有存進紀錄；課可以繼續上。");
    }
  }

  const send = (text: string) => socket?.sendClientContent({ turns: [{ role: "user", parts: [{ text }] }], turnComplete: true });

  async function open(resume: boolean) {
    const mine = ++epoch;
    socket?.close();
    socket = null;
    after = null;
    turnDone = true;
    usedTool = false;
    clearTimeout(lastWords);
    clearTimeout(push);
    if (!resume || !connection) {
      // The new teacher is told what was said, so save it first.
      await saving;
      resumeHandle = null;
      connection = await api.connectLive(sessionId);
      if (mine !== epoch) return;
      moveTo(connection.position);
      captions?.close();
      captions = createCaptions({ connection: connection.captions, connect, onText: caption });
    }
    let ready!: () => void;
    let refuse!: (err: Error) => void;
    const setup = new Promise<void>((resolve, reject) => {
      ready = resolve;
      refuse = reject;
    });
    setup.catch(() => {});
    const timer = setTimeout(() => refuse(new ApiError("LIVE_TIMEOUT", "Gemini 即時語音沒有回應，請再試一次。")), SETUP_TIMEOUT_MS);
    let opened = false;
    try {
      const next = await connect(connection, resume ? resumeHandle : null, {
        message(m) {
          if (mine !== epoch) return;
          if (m.setupComplete) ready();
          receive(m);
        },
        close(reason) {
          if (mine !== epoch) return;
          if (opened) void lost(reason);
          else refuse(new ApiError("LIVE_CLOSED", closedMessage(reason)));
        },
      });
      if (mine !== epoch) return next.close();
      socket = next;
      await setup;
      if (mine !== epoch) return;
      opened = true;
    } catch (err) {
      if (mine === epoch) {
        epoch++;
        socket?.close();
        socket = null;
        throw err;
      }
      return;
    } finally {
      clearTimeout(timer);
    }
    if (resume) return setState("listening");
    setState("thinking");
    send("(The student is here and listening. Begin now.)");
  }

  /** The connection dropped by itself: first resume where it was, then start afresh from the saved class. */
  async function lost(reason: string) {
    if (stopped) return;
    if (after === "finish") return finish();
    epoch++;
    socket = null;
    audio.flush();
    commit();
    if (isQuota(reason)) return events.onFailed(closedMessage(reason));
    setState("reconnecting");
    let failure: unknown = new ApiError("LIVE_CLOSED", closedMessage(reason));
    while (reconnects < MAX_RECONNECTS) {
      const first = reconnects++ === 0;
      try {
        await open(first && !!resumeHandle);
        return;
      } catch (err) {
        failure = err;
        if (stopped || (err instanceof ApiError && err.status === 429)) break;
        await new Promise((r) => setTimeout(r, 1_000 * reconnects));
        if (stopped) return;
      }
    }
    if (!stopped) events.onFailed(failure instanceof ApiError ? failure.message : closedMessage(""));
  }

  function receive(m: LiveServerMessage) {
    if (m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate.newHandle) resumeHandle = m.sessionResumptionUpdate.newHandle;
    if (m.goAway) plan("renew");
    const c = m.serverContent;
    if (c) {
      if (c.interrupted) {
        audio.flush();
        commit(true);
        usedTool = false;
        studentTurn();
        setState("hearing");
      }
      if (c.inputTranscription?.text) {
        studentTurn();
        guess += c.inputTranscription.text;
        if (!audio.playing) setState("hearing");
        if (!captions?.active) {
          current.student = guess;
          show();
        }
      }
      for (const part of c.modelTurn?.parts ?? []) {
        if (!part.inlineData?.data) continue;
        turnDone = false;
        clearTimeout(push);
        audio.play(fromBase64(part.inlineData.data));
        setState("speaking");
      }
      if (c.outputTranscription?.text) {
        current.teacher = joined(current.teacher, c.outputTranscription.text);
        show();
      }
      if (c.turnComplete) {
        reconnects = 0;
        turnDone = true;
        waitForStudentOrGoOn(current.teacher ?? "", !!current.student || !!guess);
        if (current.teacher) commit();
        if (!audio.playing) quiet();
      }
    }
    if (m.toolCall?.functionCalls?.length) {
      usedTool = true;
      void answerTools(m.toolCall.functionCalls);
    }
  }

  function studentTurn() {
    pushes = 0;
    pending = null;
    clearTimeout(push);
  }

  /** What to do once her audio has finished playing; null while it is the student's turn. */
  let pending: number | null = null;

  /**
   * A teacher's turn must leave the student something to do. The model sometimes stops after a
   * comment, above all when it calls a tool and expects a result, so the class would hang.
   */
  function waitForStudentOrGoOn(said: string, answered: boolean) {
    const tool = usedTool;
    usedTool = false;
    pending = null;
    // Nothing said, nothing done: background noise she rightly ignored.
    if (!said.trim() && !tool && !answered) return;
    if (handsOver(said, connection?.script)) return;
    pending = tool ? STALLED_MS : HANGING_MS;
  }

  function goOnSoon() {
    if (pending === null || pushes >= MAX_PUSHES) return;
    const [delay, mine] = [pending, epoch];
    pending = null;
    clearTimeout(push);
    push = setTimeout(() => {
      if (stopped || mine !== epoch || audio.playing || after === "finish") return;
      pushes++;
      setState("thinking");
      send(GO_ON);
    }, delay);
  }

  /** The teacher has nothing left to say: act on what is due, else it is the student's turn. */
  function quiet() {
    if (stopped) return;
    if (!turnDone) {
      clearTimeout(push);
      const mine = epoch;
      push = setTimeout(() => {
        if (stopped || mine !== epoch || turnDone || audio.playing) return;
        turnDone = true;
        waitForStudentOrGoOn(current.teacher ?? "", !!current.student || !!guess);
        if (current.teacher) commit();
        quiet();
      }, SILENT_MS);
      return;
    }
    if (after) return proceed();
    goOnSoon();
    if (state === "speaking" || state === "thinking" || state === "connecting") setState("listening");
  }

  function plan(next: After) {
    // Ending the class comes before renewing a connection that is about to expire.
    if (!after || after === "renew") after = next;
    if (next === "renew") {
      if (turnDone && !audio.playing && state === "listening") proceed();
      return;
    }
    clearTimeout(lastWords);
    const mine = epoch;
    lastWords = setTimeout(() => {
      if (mine !== epoch || stopped) return;
      turnDone = true;
      if (!audio.playing) quiet();
    }, LAST_WORDS_MS);
  }

  function proceed() {
    const what = after;
    after = null;
    if (what === "finish") return finish();
    commit();
    setState("reconnecting");
    open(!!resumeHandle).catch((err) => {
      if (stopped) return;
      setState("reconnecting");
      void lost(err instanceof Error ? err.message : "");
    });
  }

  function finish() {
    commit();
    close();
    void saving.then(() => events.onFinished());
  }

  function close() {
    stopped = true;
    captions?.close();
    late?.(null);
    epoch++;
    clearTimeout(lastWords);
    clearTimeout(push);
    socket?.close();
    socket = null;
    setState("stopped");
  }

  function moveTo(next: ClassPosition) {
    position = next;
    if (!current.student && !current.teacher) currentSection = next.sectionId ?? currentSection;
    events.onPosition(next);
  }

  async function answerTools(calls: FunctionCall[]) {
    const mine = epoch;
    const functionResponses = await Promise.all(
      calls.map(async (call) => {
        // A failed card or marker is no reason to disturb the conversation.
        const output = await runTool(call.name ?? "", call.args ?? {}).catch(() => "not shown");
        return { id: call.id, name: call.name, response: { output }, scheduling: "SILENT" } as FunctionResponse;
      }),
    );
    if (mine === epoch) socket?.sendToolResponse({ functionResponses });
  }

  async function runTool(name: string, args: Record<string, unknown>): Promise<string> {
    const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string).trim().slice(0, 500) : "");
    switch (name) {
      case "show_correction": {
        const [original, better, reasonZh] = [text("original"), text("better"), text("reason_zh")];
        if (!original || !better) return "Nothing shown: original and better are both needed.";
        if (current.corrections.length < 5) current.corrections.push({ original, better, ...(reasonZh ? { reasonZh } : {}) });
        show();
        return "shown";
      }
      case "show_pronunciation": {
        const [word, kk, tip] = [text("word"), text("kk").replace(/^[/[\s]+|[/\]\s]+$/g, ""), text("tip_zh")];
        if (!word || !kk) return "Nothing shown: word and kk are both needed.";
        if (current.corrections.length < 5) current.corrections.push({ kind: "pronunciation", original: word, better: kk, ...(tip ? { reasonZh: tip } : {}) });
        show();
        return "shown";
      }
      case "show_phrase": {
        const [english, meaningZh] = [text("english"), text("meaning_zh")];
        if (!english) return "Nothing shown: english is needed.";
        current.phrase = { english, ...(meaningZh ? { meaningZh } : {}) };
        show();
        return "shown";
      }
      case "show_panel":
        if (!PANELS.has(text("panel"))) return "Unknown panel.";
        events.onPanel(text("panel") as Panel);
        return "shown";
      case "mark_progress": {
        const [section, question] = [Number(args.section), Number(args.question ?? 0)];
        if (!Number.isInteger(section) || !Number.isInteger(question)) return "Unknown place.";
        moveTo((await api.moveClass(sessionId, { action: "mark", section, question })).position);
        return "ok";
      }
      case "end_lesson":
        plan("finish");
        await api.moveClass(sessionId, { action: "end" });
        return "ok";
      default:
        return "Unknown tool.";
    }
  }

  audio.onIdle(quiet);
  audio.onMic((samples, level) => {
    const open = !muted && (interruptible || !audio.playing);
    events.onLevel(open ? level : 0);
    // Heard here before the transcript arrives, so she does not start talking over the student.
    const ms = (samples.length / INPUT_RATE) * 1_000;
    const change = voice.push(open ? level : 0, ms, audio.playing);
    if (change === "start") {
      studentTurn();
      spoke = true;
      talking = true;
      leadIn.forEach((s) => captions?.send(s));
      leadIn = [];
    }
    // Captions get speech only: silence and room noise are what recognisers make words up from.
    if (talking) captions?.send(samples);
    else {
      leadIn.push(samples);
      while (leadIn.length * ms > LEAD_IN_MS) leadIn.shift();
    }
    if (change === "end") {
      talking = false;
      captions?.end();
    }
    if (open) socket?.sendRealtimeInput({ audio: { data: toBase64(samples), mimeType: `audio/pcm;rate=${INPUT_RATE}` } });
  });

  return {
    async start() {
      events.onState(state);
      await open(false);
    },
    async stop() {
      if (!stopped) {
        commit();
        audio.flush();
        close();
      }
      await saving;
    },
    setMuted(on) {
      muted = on;
      // Lets the service finish the sentence it was hearing.
      if (on) socket?.sendRealtimeInput({ audioStreamEnd: true });
    },
    setInterruptible(on) {
      interruptible = on;
    },
    say(text) {
      if (!socket) return events.onUnsent(text);
      if (current.teacher) commit();
      audio.flush();
      studentTurn();
      current.student = current.student ? `${current.student} ${text}` : text;
      show();
      setState("thinking");
      send(text);
    },
    note(text) {
      if (!socket) return;
      if (current.teacher) commit();
      audio.flush();
      studentTurn();
      setState("thinking");
      send(`(On screen, not spoken: ${text})`);
    },
    goOn() {
      if (!socket || audio.playing) return;
      studentTurn();
      setState("thinking");
      send(GO_ON);
    },
    async goTo(sectionId) {
      audio.flush();
      studentTurn();
      commit();
      const { position: next } = await api.moveClass(sessionId, { action: "go_to", sectionId });
      moveTo(next);
      setState("thinking");
      send(`(On screen, not spoken: the student opened the section "${next.sectionTitle}". Go there now and start it.)`);
    },
  };
}

const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Whether the teacher's turn leaves the student something to do: a question, a request, or a role-play line. */
export function handsOver(said: string, script: string[] = []): boolean {
  if (/[?？]/.test(said)) return true;
  const last = said.trim().split(/(?<=[.!。！])\s*/).filter(Boolean).slice(-2).join(" ");
  if (/\b(your turn|go ahead|try|repeat|say it|say that|tell me|read|pick|choose|answer|after me|take your time|let me hear|i'?m listening)\b/i.test(last)) return true;
  if (/換你|輪到你|試試|試著|跟著我|請你|說說看|唸唸看|念念看/.test(last)) return true;
  const end = plain(said);
  return script.some((line) => plain(line).length > 0 && end.endsWith(plain(line)));
}

/** Two stretches of speech in one turn arrive without a space between them. */
export const joined = (before: string | null, next: string) => (before && /[.!?]$/.test(before) && /^\p{L}/u.test(next) ? `${before} ${next}` : (before ?? "") + next);

const isQuota = (reason: string) => /quota|exhaust|rate limit|too many/i.test(reason);

function closedMessage(reason: string): string {
  if (isQuota(reason)) return "Gemini 即時語音的免費額度暫時用完了，請等一分鐘再接著上，或改用備援語音。";
  const detail = reason.trim().slice(0, 160);
  return `Gemini 即時語音連線中斷${detail ? `（${detail}）` : ""}。進度都有保留，可以重新連線或改用備援語音。`;
}
