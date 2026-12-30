import type { FunctionCall, FunctionResponse, LiveServerMessage } from "@google/genai";
import { ApiError, type api as realApi, type ClassPosition, type LiveConnection } from "../api";
import type { AudioIO } from "./audio";
import { createCaptions, isFiller, isThinking, type Captions } from "./captions";
import { fromBase64, INPUT_RATE, toBase64 } from "./pcm";
import { checkCorrections, cleanSpeech, writtenCalls } from "./speech";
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
/** No caption yet: show the teacher connection's version meanwhile. */
const ROUGH_MS = 2_500;
const NOT_OVER =
  "(Class note, not from the student: the class is not over, there are still sections to do and the student has not asked to stop. Do not mention this note. Take back the goodbye lightly, and go on with the next question or section. Only if everything really is done, say goodbye and call end_lesson again.)";
const HINT =
  "(On screen, not spoken: the student is stuck and pressed \"give me a hint\". Stay on this question. Say it again in simpler words, then give the start of a sentence or two answers to choose from. Do not answer for them and do not go on.)";
const NOT_ANSWERED =
  "(Class note, not from the student: the student has not answered yet, they only made thinking sounds. Do not mention this note. Go back to the question they were stuck on, ask it in simpler words, and give the start of a sentence or two answers to choose from. Do not go on until they answer or ask to skip.)";
/** The teacher takes a pause for the end of an answer. While the student is thinking, she is not sent the silence. */
const HOLD_AFTER_MS = 200;
const HOLD_SOUNDS_MS = 6_000;
const HOLD_UNFINISHED_MS = 5_000;
const CHECK_SPEECH =
  "(On screen, not spoken: the student pressed \"check my pronunciation\". Think back to how their last answers sounded. Name the one or two sounds, stresses or endings that were most off, call show_pronunciation for each, and let them try. If you did not hear a problem, say so honestly and give them one sentence from the handout to read aloud, then judge that.)";
/** Leaving an open question before this many answers is rushing. */
const ENOUGH_ANSWERS = 3;
/** This many answers without any help on pronunciation is probably politeness. */
const POLITE_ANSWERS = 4;
const WANTS_TO_STOP = /\b(?:bye|goodbye|stop|finish|end|enough|that'?s all|see you|(?:have|need|got) to go|gotta go|tired)\b|下課|結束|再見|拜拜|不上了|先這樣|好累|累了/i;
/** Captions may come after a short reply is complete; wait this long before saving without them. */
const LATE_CAPTION_MS = 8_000;
/** An answer may be written down in several pieces; this long after one, it is complete. */
const LAST_PIECE_MS = 1_500;
/** Speech this fresh cannot have been written down yet, so a caption belongs to the answer before it. */
const TOO_FRESH_MS = 700;
/** Kept from before speech was detected, so the first syllable is not lost. */
const LEAD_IN_MS = 400;
const PANELS = new Set(["handout", "translation", "phrases", "matching"]);

type After = "finish" | "renew";

/** One exchange with everything heard about it, from which the screen and the records are made. */
interface Entry {
  id: string;
  sectionId: string;
  /** Finished pieces of the student's words: captions, or typed. */
  words: string;
  /** The piece still being written down. */
  interim: string;
  /** The captions answered, if only to say that these were thinking sounds. */
  answered: boolean;
  /** The teacher connection's version of the student's words, before and after she started to reply. */
  guess: string;
  laterGuess: string;
  useGuess: boolean;
  /** The microphone heard the student, before and after she started to reply. */
  heard: boolean;
  heardLater: boolean;
  teacher: string;
  corrections: SpokenExchange["corrections"];
  phrase: SpokenExchange["phrase"];
}
const newEntry = (sectionId: string): Entry => {
  const { id, corrections, phrase } = emptyExchange();
  return { id, sectionId, words: "", interim: "", answered: false, guess: "", laterGuess: "", useGuess: false, heard: false, heardLater: false, teacher: "", corrections, phrase };
};
/** The student said something that can be an answer. */
const hasWords = (e: Entry) => !!(e.words || (e.interim && !isFiller(e.interim)) || (!e.answered && (e.guess || e.laterGuess)));
/** The captions are certain that there were only thinking sounds; silence or a late caption proves nothing. */
const onlySounds = (e: Entry) => (e.answered || isFiller(e.interim)) && !hasWords(e);
const add = (before: string, next: string) => (before && next ? `${before} ${next}` : before || next);

function view(e: Entry): SpokenExchange {
  const faithful = add(e.words, isFiller(e.interim) ? "" : e.interim);
  const rough = !faithful && e.useGuess && !e.answered ? (e.guess + e.laterGuess).trim() : "";
  return {
    id: e.id,
    student: faithful || rough || null,
    ...(rough ? { rough: true } : {}),
    teacher: cleanSpeech(e.teacher).trim() || null,
    corrections: faithful ? checkCorrections(e.corrections, faithful) : [...e.corrections],
    phrase: e.phrase,
  };
}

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

  let current = newEntry("");
  let turnDone = true;
  let after: After | null = null;
  let usedTool = false;
  let calledTools = new Set<string>();
  let pushes = 0;
  /** Answers since the last question was opened, and since she last helped with pronunciation. */
  let answersHere = 0;
  let answersUnchecked = 0;
  let recentWords = "";
  /** She tried to end a class that is not over; allowed the second time. */
  let endRefused = false;
  let pushText = GO_ON;
  let push: ReturnType<typeof setTimeout> | undefined;
  // Sensitive: missing a quiet student costs their words, while an extra sound costs nothing.
  const voice = createVad({ startMs: 120, minLevel: 0.006 });
  let captions: Captions | null = null;
  /** When the student last started to speak. */
  let spokeAt = 0;
  /** A finished exchange that may still get captions, and what to do when one comes or time is up. */
  let waiting: { entry: Entry; touched(): void; settle(): void } | null = null;
  let talking = false;
  let leadIn: Int16Array[] = [];
  let lastWords: ReturnType<typeof setTimeout> | undefined;
  let saving: Promise<void> = Promise.resolve();
  let state: TeacherState = "connecting";

  const setState = (next: TeacherState) => {
    if (state !== next) events.onState((state = next));
  };
  const show = (entry = current) => events.onExchange(view(entry));

  /** Captions carry no reference to what they caption; the answer before the newest speech may still be due. */
  function captioned(): Entry {
    const fresh = !(current.heard || current.heardLater) || Date.now() - spokeAt < TOO_FRESH_MS;
    return waiting && fresh ? waiting.entry : current;
  }

  /** A piece of the student's speech, written down; empty if it was only thinking sounds. */
  function caption(text: string) {
    const entry = captioned();
    entry.answered = true;
    entry.interim = "";
    entry.words = add(entry.words, text);
    if (view(entry).student || text) show(entry);
    if (waiting?.entry === entry) waiting.touched();
  }

  function captionSoFar(text: string) {
    const entry = captioned();
    if (entry.interim === text) return;
    entry.interim = text;
    if (view(entry).student) show(entry);
    if (waiting?.entry === entry) waiting.touched();
  }

  /**
   * Closes the current exchange and saves it, in order, without holding up the conversation.
   * `interrupted`: what the student is saying now belongs to the next exchange.
   */
  function commit(interrupted = false) {
    const done = current;
    waiting?.settle();
    if (hasWords(done)) {
      answersHere++;
      answersUnchecked++;
      recentWords = lastWordsOf(done);
    }
    current = newEntry(position?.sectionId ?? done.sectionId);
    if (interrupted) {
      current.heard = done.heardLater;
      current.guess = done.laterGuess;
      done.heardLater = false;
      done.laterGuess = "";
      // Said after she had started to reply, so it is the interruption itself.
      if (current.heard) {
        current.interim = done.interim;
        done.interim = "";
      }
    }
    if (!captions?.active || !(done.heard || done.heardLater)) {
      done.useGuess = true;
      if (view(done).rough) show(done);
      saving = saving.then(() => save(done));
      return;
    }
    const settled = new Promise<void>((resolve) => {
      const reveal = () => {
        done.useGuess = true;
        if (view(done).rough) show(done);
      };
      const settle = () => {
        clearTimeout(timer);
        clearTimeout(rough);
        if (waiting?.entry === done) waiting = null;
        reveal();
        resolve();
      };
      const rough = setTimeout(reveal, ROUGH_MS);
      let timer = setTimeout(settle, done.answered ? LAST_PIECE_MS : LATE_CAPTION_MS);
      const touched = () => {
        clearTimeout(timer);
        // A piece that is still open gets longer to be finished.
        timer = setTimeout(settle, done.interim ? 2 * LAST_PIECE_MS : LAST_PIECE_MS);
      };
      waiting = { entry: done, touched, settle };
    });
    saving = saving.then(() => settled).then(() => save(done));
  }

  async function save(entry: Entry) {
    const { id, student, teacher, corrections, phrase } = view(entry);
    if (!student && !teacher) return;
    const turn = { requestId: id, sectionId: entry.sectionId, student, teacher, corrections, phrase };
    try {
      const { position: found } = await api.saveLiveTurn(sessionId, turn).catch(() => api.saveLiveTurn(sessionId, turn));
      if (found && !stopped) moveTo(found);
    } catch {
      events.onNotice("剛才那段對話沒有存進紀錄；課可以繼續上。");
    }
  }

  const lastWordsOf = (e: Entry) => [e.words, e.interim, e.guess, e.laterGuess].join(" ");

  /** Tool results are read silently, so they can carry advice without making her speak. */
  function advice(before: ClassPosition | null, after: ClassPosition): string {
    const left = before && (before.sectionId !== after.sectionId || before.questionIndex !== after.questionIndex);
    // The answer she is reacting to may not have been closed yet.
    const extra = hasWords(current) ? 1 : 0;
    const answers = answersHere + extra;
    const notes: string[] = [];
    if (left) {
      if (answers < ENOUGH_ANSWERS) notes.push(`You left the last question after ${answers} answer${answers === 1 ? "" : "s"}. If this one is an open question, stay with it: at least two follow-ups about what the student says. There is no hurry.`);
      answersHere = -extra;
    }
    if (answersUnchecked + extra >= POLITE_ANSWERS) notes.push("You have not helped with pronunciation for a while. Listen closely to the sounds, endings and stress of the next answers, and correct what is really off.");
    return notes.length ? `ok. Private note, do not say it: ${notes.join(" ")}` : "ok";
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
      waiting?.settle();
      await saving;
      resumeHandle = null;
      connection = await api.connectLive(sessionId);
      if (mine !== epoch) return;
      moveTo(connection.position);
      captions?.close();
      captions = createCaptions({ connection: connection.captions, connect, onText: caption, onInterim: captionSoFar });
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
        if (current.teacher) current.laterGuess += c.inputTranscription.text;
        else current.guess += c.inputTranscription.text;
        if (!audio.playing) setState("hearing");
        if (!captions?.active) {
          current.useGuess = true;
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
        endTurn();
        if (!audio.playing) quiet();
      }
    }
    if (m.toolCall?.functionCalls?.length) {
      usedTool = true;
      for (const call of m.toolCall.functionCalls) calledTools.add(call.name ?? "");
      void answerTools(m.toolCall.functionCalls);
    }
  }

  function endTurn() {
    // The model sometimes writes a call into its speech instead of making it; the class must still move.
    for (const call of writtenCalls(current.teacher)) {
      usedTool = true;
      if (!calledTools.has(call.name)) void runTool(call.name, call.args).catch(() => {});
    }
    calledTools = new Set();
    waitForStudentOrGoOn(cleanSpeech(current.teacher), !!(current.words || current.interim || current.guess || current.laterGuess));
    if (current.teacher) commit();
  }

  function studentTurn() {
    pushes = 0;
    pending = null;
    pushText = GO_ON;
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
    if (pushText === GO_ON && handsOver(said, connection?.script)) return;
    // After a comment on "uh...", being told to go on would make her skip the question.
    if (pushText === GO_ON && onlySounds(current)) pushText = NOT_ANSWERED;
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
      send(pushText);
      pushText = GO_ON;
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
        endTurn();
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
    waiting?.settle();
    epoch++;
    clearTimeout(lastWords);
    clearTimeout(push);
    socket?.close();
    socket = null;
    setState("stopped");
  }

  function moveTo(next: ClassPosition) {
    position = next;
    if (!current.words && !current.interim && !current.guess && !current.teacher) current.sectionId = next.sectionId ?? current.sectionId;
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

  function tooEarly(): boolean {
    const last = connection?.sections?.at(-1);
    if (endRefused || !last || !position?.sectionId || position.sectionId === last) return false;
    return !WANTS_TO_STOP.test(`${recentWords} ${lastWordsOf(current)}`);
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
        answersUnchecked = 0;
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
        const before = position;
        const here = before && connection?.sections ? connection.sections.indexOf(before.sectionId ?? "") + 1 : 0;
        const forward = here > 0 && (section > here || (section === here && question > before!.questionIndex + 1));
        if (forward && answersHere <= 0 && onlySounds(current)) {
          pushText = NOT_ANSWERED;
          pending = STALLED_MS;
          if (turnDone && !audio.playing) goOnSoon();
          return "Not moved: the student has not answered the last question.";
        }
        const { position: next } = await api.moveClass(sessionId, { action: "mark", section, question });
        moveTo(next);
        return advice(before, next);
      }
      case "end_lesson":
        if (tooEarly()) {
          endRefused = true;
          pushText = NOT_OVER;
          pending = STALLED_MS;
          if (turnDone && !audio.playing) goOnSoon();
          return "Not ended: there are sections left.";
        }
        plan("finish");
        await api.moveClass(sessionId, { action: "end" });
        return "ok";
      default:
        return "Unknown tool.";
    }
  }

  let heldMs = 0;
  let held: Int16Array[] = [];
  /** Whether to keep this silence from the teacher, because the student is still looking for words. */
  function holdSilence(ms: number): boolean {
    if (voice.quietMs === 0) heldMs = 0;
    if (voice.quietMs < HOLD_AFTER_MS || audio.playing || current.teacher || !current.heard || !captions?.active) return false;
    const said = current.interim || current.words || (current.answered ? "uh" : "");
    if (!isThinking(said)) return false;
    const limit = isFiller(add(current.words, current.interim) || "uh") ? HOLD_SOUNDS_MS : HOLD_UNFINISHED_MS;
    if (heldMs >= limit) return false;
    heldMs += ms;
    return true;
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
      spokeAt = Date.now();
      if (current.teacher) current.heardLater = true;
      else current.heard = true;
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
    if (!open) return;
    if (holdSilence(ms)) {
      held.push(samples);
      while (held.length * ms > LEAD_IN_MS) held.shift();
      return;
    }
    // The end of the pause may hold the soft start of the next word.
    for (const s of [...held, samples]) socket?.sendRealtimeInput({ audio: { data: toBase64(s), mimeType: `audio/pcm;rate=${INPUT_RATE}` } });
    held = [];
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
      current.words = add(current.words, text);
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
    checkSpeech() {
      if (!socket) return;
      if (current.teacher) commit();
      audio.flush();
      studentTurn();
      setState("thinking");
      send(CHECK_SPEECH);
    },
    hint() {
      if (!socket) return;
      if (current.teacher) commit();
      audio.flush();
      studentTurn();
      setState("thinking");
      send(HINT);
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
