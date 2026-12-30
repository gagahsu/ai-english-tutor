import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, type ClassPosition, type Lesson, type MatchResult, type Session, type StudyGuide } from "../api";
import { useDeps } from "../deps";
import { MicError, openAudio as openBrowserAudio, type AudioIO } from "./audio";
import { connectGemini, createGeminiTeacher } from "./gemini";
import { createHandsFreeTeacher } from "./handsFree";
import type { LiveTeacher, Panel, SpokenExchange, TeacherEvents, TeacherState } from "./teacher";

export type LiveMode = "live" | "hands-free";
export type GuideState = StudyGuide | "loading" | { failed: string };

const messageOf = (err: unknown, fallback: string) => (err instanceof ApiError || err instanceof MicError ? err.message : fallback);

/** Shows what was said before, when a class is continued. */
function pastExchanges(session: Session): SpokenExchange[] {
  const out: SpokenExchange[] = [];
  for (const t of session.turns) {
    const last = out.at(-1);
    if (t.role === "student") {
      const corrections = t.corrections.map((c) => ({ ...(c.type === "pronunciation" ? { kind: "pronunciation" as const } : {}), original: c.original, better: c.suggestion, ...(c.reasonZh ? { reasonZh: c.reasonZh } : {}) }));
      out.push({ id: t.requestId ?? t.id, student: t.text, teacher: null, corrections, phrase: null });
    } else {
      const phrase = t.assistance ? { english: t.assistance.english, ...(t.assistance.zhExplanation ? { meaningZh: t.assistance.zhExplanation } : {}) } : null;
      if (last && last.student && !last.teacher) Object.assign(last, { teacher: t.text, phrase });
      else out.push({ id: t.id, student: null, teacher: t.text, corrections: [], phrase });
    }
  }
  return out;
}

export function useLiveClass(lesson: Lesson, initial: Session, initialMode: LiveMode, rate: number) {
  const { api, tts, openAudio = openBrowserAudio, connectLive = connectGemini } = useDeps();
  const sessionId = initial.id;
  const [mode, setMode] = useState(initialMode);
  // Bumped to build the teacher again, after a failure or a change of mode.
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<TeacherState>("connecting");
  const [exchanges, setExchanges] = useState<SpokenExchange[]>(() => pastExchanges(initial));
  const [position, setPosition] = useState<ClassPosition | null>(null);
  const [panel, setPanel] = useState<Panel>("handout");
  const [level, setLevel] = useState(0);
  const [muted, setMuted] = useState(false);
  const [interruptible, setInterruptible] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [unsent, setUnsent] = useState("");
  const [guides, setGuides] = useState<Record<string, GuideState>>({});
  const [summary, setSummary] = useState<Session | null>(null);
  const [ending, setEnding] = useState<"no" | "saving" | "failed">("no");
  const teacher = useRef<LiveTeacher | null>(null);
  const switches = useRef({ muted, interruptible });
  switches.current = { muted, interruptible };
  const ended = useRef(false);

  const summarize = useCallback(async () => {
    setEnding("saving");
    try {
      setSummary(await api.finishSession(sessionId));
      setEnding("no");
    } catch (err) {
      setNotice(messageOf(err, "無法產生課後摘要。"));
      setEnding("failed");
    }
  }, [api, sessionId]);

  const finish = useCallback(async () => {
    if (ended.current) return;
    ended.current = true;
    setEnding("saving");
    await teacher.current?.stop();
    await summarize();
  }, [summarize]);

  useEffect(() => {
    if (ended.current) return;
    let cancelled = false;
    let audio: AudioIO | null = null;
    let mine: LiveTeacher | null = null;
    const guard =
      <A extends unknown[]>(fn: (...args: A) => void) =>
      (...args: A) => {
        if (!cancelled) fn(...args);
      };
    const events: TeacherEvents = {
      onState: guard(setState),
      onExchange: guard((e) =>
        setExchanges((all) => {
          const at = all.findIndex((x) => x.id === e.id);
          return at < 0 ? [...all, e] : all.with(at, e);
        }),
      ),
      onPosition: guard(setPosition),
      onPanel: guard(setPanel),
      onLevel: guard(setLevel),
      onNotice: guard(setNotice),
      onUnsent: guard(setUnsent),
      onFailed: guard((message) => {
        setFailure(message);
        void mine?.stop();
      }),
      onFinished: guard(() => void finish()),
    };
    // Waiting a tick keeps React's development double-mount from opening two classes.
    const timer = setTimeout(async () => {
      try {
        audio = await openAudio();
        if (cancelled) return audio.close();
        mine =
          mode === "live"
            ? createGeminiTeacher({ api, sessionId, audio, connect: connectLive, events })
            : createHandsFreeTeacher({ api, sessionId, audio, tts, rate, events });
        teacher.current = mine;
        mine.setMuted(switches.current.muted);
        mine.setInterruptible(switches.current.interruptible);
        await mine.start();
      } catch (err) {
        if (cancelled) return;
        void mine?.stop();
        setFailure(messageOf(err, `無法開始語音課${err instanceof Error && err.message ? `（${err.message.slice(0, 160)}）` : ""}。`));
      }
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (teacher.current === mine) teacher.current = null;
      void mine?.stop();
      audio?.close();
    };
    // The speech rate is read when the teacher is built; changing it mid-class does not restart her.
  }, [api, attempt, connectLive, finish, mode, openAudio, sessionId, tts]);

  // Prepare the study guides in teaching order, starting with the current section, one at a time.
  const loadGuide = useCallback(
    async (sectionId: string) => {
      setGuides((g) => ({ ...g, [sectionId]: "loading" }));
      let next: GuideState;
      try {
        next = await api.studyGuide(lesson.id, sectionId);
      } catch (err) {
        next = { failed: messageOf(err, "中英對照沒有整理成功。") };
      }
      setGuides((g) => ({ ...g, [sectionId]: next }));
    },
    [api, lesson.id],
  );
  const startSection = initial.sectionId;
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const sections = lesson.sections.filter((s) => s.kind !== "learning-materials");
      const from = Math.max(0, sections.findIndex((s) => s.id === startSection));
      for (const s of sections.slice(from)) {
        await Promise.resolve();
        if (cancelled) return;
        await loadGuide(s.id);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [lesson, loadGuide, startSection]);

  const restart = (next: LiveMode) => {
    setFailure(null);
    setNotice(null);
    setMode(next);
    setAttempt((n) => n + 1);
  };

  return {
    mode,
    state,
    exchanges,
    position,
    panel,
    level,
    muted,
    interruptible,
    notice,
    failure,
    unsent,
    guides,
    summary,
    ending,
    setPanel,
    restart,
    finish,
    summarize,
    loadGuide,
    clearNotice: () => setNotice(null),
    toggleMuted() {
      teacher.current?.setMuted(!muted);
      setMuted(!muted);
    },
    toggleInterruptible() {
      teacher.current?.setInterruptible(!interruptible);
      setInterruptible(!interruptible);
    },
    say(text: string) {
      setUnsent("");
      setNotice(null);
      if (teacher.current) teacher.current.say(text);
      else setUnsent(text);
    },
    async editStudent(id: string, text: string): Promise<boolean> {
      try {
        await api.editSpoken(sessionId, id, text);
      } catch (err) {
        setNotice(messageOf(err, "沒有改成功，請再試一次。"));
        return false;
      }
      setExchanges((all) => all.map((e) => (e.id === id ? { ...e, student: text, rough: false } : e)));
      return true;
    },
    goOn: () => teacher.current?.goOn(),
    hint: () => teacher.current?.hint?.(),
    checkSpeech: () => teacher.current?.checkSpeech?.(),
    async goTo(sectionId: string) {
      try {
        await teacher.current?.goTo(sectionId);
      } catch (err) {
        setFailure(messageOf(err, "無法切換小節。"));
      }
    },
    async grade(sectionId: string, picks: (string | null)[]): Promise<MatchResult> {
      const result = await api.gradeMatching(lesson.id, sectionId, picks);
      const guide = guides[sectionId];
      if (guide && typeof guide === "object" && "matching" in guide && guide.matching) {
        const option = (key: string | null | undefined) => guide.matching!.options.find((o) => o.key === key)?.text ?? "nothing";
        const wrong = result.results.flatMap((r, i) =>
          r.correct ? [] : [`"${guide.matching!.items[i]}": chose "${option(picks[i])}", correct is "${option(r.answer)}"`],
        );
        teacher.current?.note(
          `the student finished the matching exercise, ${result.score} of ${result.total} correct.${wrong.length ? ` Wrong: ${wrong.join("; ")}. Explain these briefly.` : " Praise them."}`,
        );
      }
      return result;
    },
    async dropCorrection(correctionId: string) {
      try {
        setSummary(await api.dropCorrection(sessionId, correctionId));
      } catch (err) {
        setNotice(messageOf(err, "刪除失敗，請再試一次。"));
      }
    },
  };
}

export type LiveClassState = ReturnType<typeof useLiveClass>;
