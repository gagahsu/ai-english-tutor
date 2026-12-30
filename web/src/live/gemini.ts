import type { FunctionCall, FunctionResponse, LiveServerMessage } from "@google/genai";
import { ApiError, type api as realApi, type ClassPosition, type LiveConnection } from "../api";
import type { AudioIO } from "./audio";
import { fromBase64, INPUT_RATE, toBase64 } from "./pcm";
import { emptyExchange, type LiveTeacher, type Panel, type SpokenExchange, type TeacherEvents, type TeacherState } from "./teacher";

/** The part of the SDK's session this uses, so tests can stand in for Google. */
export interface LiveSocket {
  sendRealtimeInput(input: { audio?: { data: string; mimeType: string }; audioStreamEnd?: boolean }): void;
  sendClientContent(content: { turns: { role: string; parts: { text: string }[] }[]; turnComplete: boolean }): void;
  sendToolResponse(response: { functionResponses: FunctionResponse[] }): void;
  close(): void;
}
export type ConnectLive = (
  connection: LiveConnection,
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
  return ai.live.connect({
    model: connection.model,
    // The teacher's instructions and tools are locked inside the token; the browser never sees them.
    config: { responseModalities: [Modality.AUDIO], sessionResumption: resumeHandle ? { handle: resumeHandle } : {} },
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
/** After a tool ends a section the teacher says one line; go on without it if it never comes. */
const LAST_WORDS_MS = 8_000;
const MAX_RECONNECTS = 3;
const PANELS = new Set(["handout", "translation", "phrases", "matching"]);

type After = "section" | "finish" | "renew";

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
  /** One answer moves the class one question at most, whatever the model asks for. */
  let studentActed = false;
  let turnDone = true;
  let after: After | null = null;
  let lastWords: ReturnType<typeof setTimeout> | undefined;
  let saving: Promise<void> = Promise.resolve();
  let state: TeacherState = "connecting";

  const setState = (next: TeacherState) => {
    if (state !== next) events.onState((state = next));
  };
  const show = () => events.onExchange({ ...current, corrections: [...current.corrections] });

  /** Closes the current exchange and saves it, in order, without holding up the conversation. */
  function commit() {
    const done: SpokenExchange = current;
    const sectionId = currentSection;
    current = emptyExchange();
    currentSection = position?.sectionId ?? sectionId;
    if (!done.student?.trim() && !done.teacher?.trim()) return;
    const turn = {
      requestId: done.id,
      sectionId,
      student: done.student?.trim() || null,
      teacher: done.teacher?.trim() || null,
      corrections: done.corrections,
      phrase: done.phrase,
    };
    const at = epoch;
    saving = saving
      .then(() => api.saveLiveTurn(sessionId, turn).catch(() => api.saveLiveTurn(sessionId, turn)))
      .then(({ nudge }) => {
        if (nudge && at === epoch) send(nudge, false);
      })
      .catch(() => events.onNotice("剛才那段對話沒有存進紀錄；課可以繼續上。"));
  }

  const send = (text: string, answer: boolean) => socket?.sendClientContent({ turns: [{ role: "user", parts: [{ text }] }], turnComplete: answer });

  async function open(resume: boolean) {
    const mine = ++epoch;
    socket?.close();
    socket = null;
    after = null;
    turnDone = true;
    clearTimeout(lastWords);
    if (!resume || !connection) {
      // The new teacher is told what was said, so save it first.
      await saving;
      resumeHandle = null;
      connection = await api.connectLive(sessionId);
      if (mine !== epoch) return;
      moveTo(connection.position);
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
    studentActed = false;
    setState("thinking");
    send("(The student is here and listening. Begin now.)", true);
  }

  /** The connection dropped by itself: first resume where it was, then start afresh from the saved class. */
  async function lost(reason: string) {
    if (stopped) return;
    if (after === "finish") return finish();
    epoch++;
    socket = null;
    audio.flush();
    const nextSection = after === "section";
    commit();
    if (isQuota(reason)) return events.onFailed(closedMessage(reason));
    setState("reconnecting");
    let failure: unknown = new ApiError("LIVE_CLOSED", closedMessage(reason));
    while (reconnects < MAX_RECONNECTS) {
      const first = reconnects++ === 0;
      try {
        await open(first && !nextSection && !!resumeHandle);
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
        commit();
        setState("hearing");
      }
      if (c.inputTranscription?.text) {
        studentActed = true;
        current.student = (current.student ?? "") + c.inputTranscription.text;
        if (!audio.playing) setState("hearing");
        show();
      }
      for (const part of c.modelTurn?.parts ?? []) {
        if (!part.inlineData?.data) continue;
        turnDone = false;
        audio.play(fromBase64(part.inlineData.data));
        setState("speaking");
      }
      if (c.outputTranscription?.text) {
        current.teacher = (current.teacher ?? "") + c.outputTranscription.text;
        show();
      }
      if (c.turnComplete) {
        reconnects = 0;
        turnDone = true;
        if (current.teacher) commit();
        if (!audio.playing) quiet();
      }
    }
    if (m.toolCall?.functionCalls?.length) void answerTools(m.toolCall.functionCalls);
  }

  /** The teacher has nothing left to say: act on what is due, else it is the student's turn. */
  function quiet() {
    if (stopped) return;
    if (!turnDone) return;
    if (after) return proceed();
    if (state === "speaking" || state === "thinking" || state === "connecting") setState("listening");
  }

  function plan(next: After) {
    // Ending the class or the section also replaces a connection that is about to expire.
    if (!after || after === "renew") after = next;
    if (next === "renew") {
      if (turnDone && !audio.playing && state === "listening") proceed();
      return;
    }
    turnDone = false;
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
    setState(what === "section" ? "connecting" : "reconnecting");
    open(what === "renew" && !!resumeHandle).catch((err) => {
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
    epoch++;
    clearTimeout(lastWords);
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
    const functionResponses: FunctionResponse[] = [];
    for (const call of calls) {
      let response: Record<string, unknown>;
      try {
        response = { output: await runTool(call.name ?? "", call.args ?? {}) };
      } catch (err) {
        response = { error: err instanceof Error ? err.message : "failed" };
      }
      const silent = SILENT_TOOLS.has(call.name ?? "");
      functionResponses.push({ id: call.id, name: call.name, response, ...(silent ? { scheduling: "SILENT" } : {}) } as FunctionResponse);
    }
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
      case "next_question":
      case "next_section": {
        if (after === "section" || after === "finish") return "Already moving on. Say one short closing sentence and stop.";
        if (!studentActed) return `The student has not answered yet. Current question: ${position?.question ?? "ask your own"}`;
        studentActed = false;
        const moved = await api.moveClass(sessionId, { action: name });
        moveTo(moved.position);
        if (moved.completed) plan("finish");
        else if (moved.newSection) plan("section");
        return moved.teacher;
      }
      case "end_lesson":
        plan("finish");
        return "Say one warm goodbye sentence and stop.";
      default:
        return "Unknown tool.";
    }
  }

  audio.onIdle(quiet);
  audio.onMic((samples, level) => {
    const open = !muted && (interruptible || !audio.playing);
    events.onLevel(open ? level : 0);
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
      studentActed = true;
      current.student = current.student ? `${current.student} ${text}` : text;
      show();
      setState("thinking");
      send(text, true);
    },
    note(text) {
      if (!socket) return;
      if (current.teacher) commit();
      audio.flush();
      studentActed = true;
      setState("thinking");
      send(`(On screen, not spoken: ${text})`, true);
    },
    async goTo(sectionId) {
      audio.flush();
      commit();
      setState("connecting");
      const moved = await api.moveClass(sessionId, { action: "go_to", sectionId });
      moveTo(moved.position);
      await open(false);
    },
  };
}

const SILENT_TOOLS = new Set(["show_correction", "show_phrase", "show_panel"]);
const isQuota = (reason: string) => /quota|exhaust|rate limit|too many/i.test(reason);

function closedMessage(reason: string): string {
  if (isQuota(reason)) return "Gemini 即時語音的免費額度暫時用完了，請等一分鐘再接著上，或改用備援語音。";
  const detail = reason.trim().slice(0, 160);
  return `Gemini 即時語音連線中斷${detail ? `（${detail}）` : ""}。進度都有保留，可以重新連線或改用備援語音。`;
}
