import { ApiError, type api as realApi, type ClassPosition } from "../api";
import type { TtsEngine } from "../voice/tts";
import type { AudioIO } from "./audio";
import { INPUT_RATE, toWav } from "./pcm";
import { emptyExchange, type LiveTeacher, type TeacherEvents, type TeacherState } from "./teacher";
import { createVad } from "./vad";

export interface HandsFreeOptions {
  api: Pick<typeof realApi, "getSession" | "classPosition" | "transcribe" | "submitTurn" | "saveLiveTurn" | "moveClass">;
  sessionId: string;
  audio: AudioIO;
  tts: TtsEngine;
  rate: number;
  events: TeacherEvents;
}

/** Kept from before speech was detected, so the first syllable is not lost. */
const LEAD_IN_MS = 400;
const MAX_ANSWER_MS = 90_000;

/**
 * The fallback class: listens by itself, sends each answer through Groq speech recognition and the
 * same turn engine as the push-to-talk class, and reads the reply with the browser's voice.
 */
export function createHandsFreeTeacher({ api, sessionId, audio, tts, rate, events }: HandsFreeOptions): LiveTeacher {
  const vad = createVad();
  let stopped = false;
  let muted = false;
  let interruptible = true;
  let speaking = 0;
  let speech = 0;
  let busy = false;
  let recording = false;
  let chunks: Int16Array[] = [];
  let recordedMs = 0;
  let position: ClassPosition | null = null;
  let state: TeacherState = "connecting";

  const setState = (next: TeacherState) => {
    if (!stopped && state !== next) events.onState((state = next));
  };
  const rest = () => setState(recording ? "hearing" : busy ? "thinking" : "listening");

  async function speak(text: string) {
    const mine = ++speech;
    speaking = mine;
    setState("speaking");
    try {
      await tts.speak(text, rate);
    } catch (err) {
      if (!stopped) events.onNotice(err instanceof Error ? err.message : "語音朗讀失敗，老師的話會以文字顯示。");
    }
    if (speaking === mine) {
      speaking = 0;
      rest();
    }
  }

  function hush() {
    speaking = 0;
    speech++;
    tts.cancel();
  }

  /** A line that did not come from the model, such as the one that opens a section. */
  async function announce(text: string, sectionId: string | null) {
    const exchange = { ...emptyExchange(), teacher: text };
    events.onExchange(exchange);
    if (sectionId) {
      api
        .saveLiveTurn(sessionId, { requestId: exchange.id, sectionId, student: null, teacher: text, corrections: [], phrase: null })
        .catch(() => events.onNotice("剛才那句話沒有存進紀錄；課可以繼續上。"));
    }
    await speak(text);
  }

  async function answer(text: string) {
    if (busy) {
      events.onNotice("老師還在回覆上一句，等她說完再送出。");
      return events.onUnsent(text);
    }
    busy = true;
    // Typing replaces whatever the microphone was picking up.
    recording = false;
    chunks = [];
    vad.reset();
    hush();
    const exchange = { ...emptyExchange(), student: text };
    events.onExchange(exchange);
    setState("thinking");
    try {
      const result = await api.submitTurn(sessionId, {
        requestId: exchange.id,
        text,
        inputLanguage: /\p{Script=Han}/u.test(text) ? "zh-TW" : "en-US",
        verifiedByStudent: false,
        conversation: true,
      });
      busy = false;
      if (stopped) return;
      const { assistance } = result.teacher;
      events.onExchange({
        ...exchange,
        teacher: result.teacher.text,
        corrections: result.student.corrections.map((c) => ({ original: c.original, better: c.suggestion, ...(c.reasonZh ? { reasonZh: c.reasonZh } : {}) })),
        phrase: assistance ? { english: assistance.english, ...(assistance.zhExplanation ? { meaningZh: assistance.zhExplanation } : {}) } : null,
      });
      const ended = result.session.state !== "active";
      api.classPosition(sessionId).then((p) => !stopped && events.onPosition((position = p)), () => {});
      await speak(result.teacher.text);
      if (ended && !stopped) events.onFinished();
    } catch (err) {
      busy = false;
      if (stopped) return;
      events.onNotice(err instanceof ApiError ? err.message : "送出失敗，請再試一次。");
      events.onUnsent(text);
      rest();
    }
  }

  async function heard(samples: Int16Array[]) {
    busy = true;
    setState("thinking");
    let text = "";
    try {
      text = (await api.transcribe(sessionId, toWav(samples))).text.trim();
    } catch (err) {
      if (!stopped) events.onNotice(err instanceof ApiError ? err.message : "沒有聽清楚，請再說一次。");
    }
    busy = false;
    if (stopped) return;
    if (text) await answer(text);
    else rest();
  }

  audio.onMic((samples, level) => {
    const teacherSpeaking = speaking > 0;
    const open = !muted && !busy && !stopped && (interruptible || !teacherSpeaking);
    events.onLevel(open ? level : 0);
    if (!open) {
      if (recording || chunks.length) {
        recording = false;
        chunks = [];
        vad.reset();
      }
      return;
    }
    const ms = (samples.length / INPUT_RATE) * 1_000;
    chunks.push(samples);
    if (recording) recordedMs += ms;
    else while (chunks.length > 1 && ((chunks.length - 1) * samples.length) / INPUT_RATE > LEAD_IN_MS / 1_000) chunks.shift();

    const change = vad.push(level, ms, teacherSpeaking);
    if (change === "start") {
      if (teacherSpeaking) hush();
      recording = true;
      recordedMs = 0;
      setState("hearing");
    } else if (recording && (change === "end" || recordedMs > MAX_ANSWER_MS)) {
      const said = chunks;
      recording = false;
      chunks = [];
      vad.reset();
      void heard(said);
    }
  });

  const opening = (p: ClassPosition, first: string) => `${first} ${p.question ?? "Tell me what you see on this page."}`;

  return {
    async start() {
      events.onState(state);
      const [session, at] = await Promise.all([api.getSession(sessionId), api.classPosition(sessionId)]);
      if (stopped) return;
      events.onPosition((position = at));
      const last = session.turns.at(-1);
      // A new class already has its opening line; one taken over from live voice goes on with its question.
      if (session.turns.length === 1 && last?.role === "teacher") {
        // The screen already shows it, as part of the session.
        void speak(last.text);
      } else {
        void announce(opening(at, session.turns.length ? "Let's continue." : `Hi! Let's start with ${at.sectionTitle}.`), at.sectionId);
      }
    },
    async stop() {
      if (stopped) return;
      hush();
      setState("stopped");
      stopped = true;
    },
    setMuted(on) {
      muted = on;
    },
    setInterruptible(on) {
      interruptible = on;
    },
    say: (text) => void answer(text),
    // The turn engine takes only the student's own words, so what happens on screen stays there.
    note() {},
    goOn() {
      if (busy || recording) return;
      hush();
      void announce(opening(position ?? ({ question: null } as ClassPosition), "Let's go on."), position?.sectionId ?? null);
    },
    async goTo(sectionId) {
      hush();
      const moved = await api.moveClass(sessionId, { action: "go_to", sectionId });
      if (stopped) return;
      events.onPosition((position = moved.position));
      void announce(opening(position, `Let's move on to ${position.sectionTitle}.`), position.sectionId);
    },
  };
}
