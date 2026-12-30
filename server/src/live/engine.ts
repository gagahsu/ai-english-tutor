import { z } from "zod";
import type { Db } from "../db.js";
import { AppError } from "../errors.js";
import { questionPage } from "../lessons/pages.js";
import { getLesson } from "../lessons/repository.js";
import type { Lesson } from "../lessons/types.js";
import { planTurn, questionSimilarity, sectionStart, teachableSections, type TurnPlan } from "../sessions/controller.js";
import { memoryText } from "../sessions/memory.js";
import { newCorrections } from "../sessions/engine.js";
import { getSession, listFeedback, listTurns, saveLiveTurn, saveProgress, updateTranscript } from "../sessions/repository.js";
import { PRONUNCIATION, type Progress, type Session } from "../sessions/types.js";
import { toProgressView } from "../sessions/views.js";
import { getSettings, settingsSchema } from "../settings.js";
import { chosenTeacher } from "./persona.js";
import { liveSetup, previewSetup, scriptLines } from "./prompt.js";
import type { LiveProvider } from "./provider.js";

/** Above this, the teacher's question is taken to be that lesson question. */
const ASKED = 0.6;

const spoken = z.string().trim().min(1).max(4_000);
export const liveTurnSchema = z
  .object({
    /** Client-generated; saving the same exchange twice is a no-op. */
    requestId: z.string().trim().min(1).max(100),
    sectionId: z.string().min(1),
    student: spoken.nullable(),
    teacher: spoken.nullable(),
    corrections: z
      .array(z.object({ kind: z.enum(["expression", "pronunciation"]).default("expression"), original: spoken.max(500), better: spoken.max(500), reasonZh: z.string().trim().max(500).optional() }))
      .max(5)
      .default([]),
    phrase: z.object({ english: spoken.max(500), meaningZh: z.string().trim().max(500).optional() }).nullable().default(null),
  })
  .refine((t) => t.student || t.teacher, "empty exchange");
export type LiveTurn = z.infer<typeof liveTurnSchema>;

export const progressSchema = z.discriminatedUnion("action", [
  /** The teacher opened a section (question 0) or asked one of its questions; both count from 1. */
  z.object({ action: z.literal("mark"), section: z.number().int(), question: z.number().int() }),
  /** The student picked a section on screen. */
  z.object({ action: z.literal("go_to"), sectionId: z.string().min(1) }),
  /** The teacher said goodbye. */
  z.object({ action: z.literal("end") }),
]);

function activeClass(db: Db, sessionId: string): { session: Session; lesson: Lesson; plan: TurnPlan } {
  const session = getSession(db, sessionId);
  if (!session) throw new AppError(404, "SESSION_NOT_FOUND", "找不到這堂課的上課紀錄。");
  const lesson = getLesson(db, session.lessonId)!;
  const plan = session.state === "active" ? planTurn(lesson, session.progress) : null;
  if (!plan) throw new AppError(409, "SESSION_NOT_ACTIVE", "這堂課已經結束。");
  return { session, lesson, plan };
}

/** Where the class is, for the screen: section, question and the handout page it is on. */
export async function classPosition(db: Db, sessionId: string) {
  const session = getSession(db, sessionId);
  if (!session) throw new AppError(404, "SESSION_NOT_FOUND", "找不到這堂課的上課紀錄。");
  const lesson = getLesson(db, session.lessonId)!;
  const plan = planTurn(lesson, session.progress);
  return {
    ...toProgressView(session, lesson),
    question: plan?.current.question ?? null,
    questionCount: plan?.current.section.prompts.length ?? 0,
    page: await questionPage(db, lesson, session.progress.sectionId, session.progress.questionIndex),
  };
}

/** A token for this class. The class goes on from the saved turns, so this also reconnects. */
export async function connectLive(db: Db, live: LiveProvider, sessionId: string) {
  const { session, lesson, plan } = activeClass(db, sessionId);
  // The current choice, not the one the class started with, so a change also reaches a continued class.
  const teacher = chosenTeacher(getSettings(db));
  const [token, captions] = await Promise.all([
    live.createToken(liveSetup(lesson, session, plan, listTurns(db, sessionId), memoryText(db, sessionId), teacher)),
    // Without captions the class still works, with the teacher's own, less faithful transcript.
    live.createCaptionToken().catch(() => null),
  ]);
  return { ...token, captions, position: await classPosition(db, sessionId), script: scriptLines(lesson), sections: teachableSections(lesson).map((s) => s.id) };
}

export const previewSchema = settingsSchema.pick({ teacher: true, teacherVoice: true, customTeacherName: true, customTeacherAbout: true }).partial().strict();

/** A token to hear a teacher before choosing them; nothing is saved. */
export function connectPreview(db: Db, live: LiveProvider, choice: z.infer<typeof previewSchema>) {
  const settings = getSettings(db);
  return live.createToken(previewSetup(chosenTeacher({ ...settings, ...choice }), settings.studentLevel));
}

/** Saves what was said. Speech is never "verified": the student can drop misheard corrections after class. */
export async function recordLiveTurn(db: Db, sessionId: string, turn: LiveTurn, now = () => new Date()) {
  const session = getSession(db, sessionId);
  if (!session) throw new AppError(404, "SESSION_NOT_FOUND", "找不到這堂課的上課紀錄。");
  const lesson = getLesson(db, session.lessonId)!;
  if (!lesson.sections.some((s) => s.id === turn.sectionId)) throw new AppError(404, "SECTION_NOT_FOUND", "找不到這個章節。");
  const same = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const recorded = listFeedback(db, sessionId);
  const spokenWords = new Set(recorded.filter((f) => f.type === PRONUNCIATION).map((f) => same(f.original)));
  const corrections = [
    ...newCorrections(
      turn.corrections.filter((c) => c.kind !== PRONUNCIATION && same(c.original) !== same(c.better)),
      recorded.filter((f) => f.type !== PRONUNCIATION).map((f) => f.original),
    ),
    // A word to practise may well be part of a sentence that was corrected; list each word once.
    ...turn.corrections.filter((c) => c.kind === PRONUNCIATION && !spokenWords.has(same(c.original))),
  ];
  saveLiveTurn(db, {
    sessionId,
    requestId: turn.requestId,
    sectionId: turn.sectionId,
    student: turn.student,
    teacher: turn.teacher,
    corrections: corrections.map((c) => ({ type: c.kind, original: c.original, suggestion: c.better, reasonZh: c.reasonZh, severity: "minor", deferred: false })),
    assistance: turn.phrase ? { english: turn.phrase.english, ...(turn.phrase.meaningZh ? { zhExplanation: turn.phrase.meaningZh } : {}) } : undefined,
    now: now().toISOString(),
  });
  // The model sometimes forgets to mark a question; what it asked tells where the class is.
  const asked = session.state === "active" && turn.teacher ? askedQuestion(lesson, session.progress, turn.teacher) : null;
  if (asked === null) return { position: null };
  saveProgress(db, sessionId, { ...session.progress, questionIndex: asked, followUps: 0, pendingAssistance: null }, "active", null);
  return { position: await classPosition(db, sessionId) };
}

/** Index of a later question of the current section that the teacher just asked, if any. */
export function askedQuestion(lesson: Lesson, progress: Progress, said: string): number | null {
  const prompts = lesson.sections.find((s) => s.id === progress.sectionId)?.prompts ?? [];
  const question = said
    .split(/(?<=[.!?])\s*/)
    .findLast((s) => s.trim().endsWith("?"));
  if (!question) return null;
  let best = { index: -1, score: Math.max(ASKED, questionSimilarity(question, prompts[progress.questionIndex] ?? "") + 0.01) };
  prompts.forEach((p, index) => {
    const score = index > progress.questionIndex ? questionSimilarity(question, p) : 0;
    if (score >= best.score) best = { index, score };
  });
  return best.index < 0 ? null : best.index;
}

/**
 * Records where the class is. In a live class the teacher leads, as in any conversation; the server
 * only accepts places that exist, so the screen, the records and a new connection always agree.
 */
export async function moveLive(db: Db, sessionId: string, move: z.infer<typeof progressSchema>, now = () => new Date()) {
  const { session, lesson, plan } = activeClass(db, sessionId);
  const sections = teachableSections(lesson);
  if (move.action === "end") {
    // Leaving early keeps the place, so the class can be continued another day.
    if (plan.current.section.id === sections.at(-1)?.id) {
      saveProgress(db, sessionId, { sectionId: null, questionIndex: 0, followUps: 0, pendingAssistance: null }, "completed", now().toISOString());
    }
    return { position: await classPosition(db, sessionId) };
  }
  const id = move.action === "go_to" ? move.sectionId : sections[move.section - 1]?.id;
  const start: Progress | null = id ? sectionStart(lesson, { id }) : null;
  if (!start) throw new AppError(404, "SECTION_NOT_FOUND", "找不到這個章節。");
  const count = sections.find((s) => s.id === id)!.prompts.length;
  let questionIndex = move.action === "mark" ? Math.min(Math.max(move.question, 1), Math.max(count, 1)) - 1 : 0;
  // "Opening" the section the class is already in must not take it back to the first question.
  if (move.action === "mark" && move.question < 1 && id === session.progress.sectionId) questionIndex = session.progress.questionIndex;
  saveProgress(db, sessionId, { ...start, questionIndex }, "active", null);
  return { position: await classPosition(db, sessionId) };
}

export const editSchema = z.object({ text: spoken.max(2_000) });

/** The student fixes the written version of something they said; from then on it counts as reviewed. */
export function editSpokenTurn(db: Db, sessionId: string, requestId: string, text: string): void {
  if (!updateTranscript(db, sessionId, requestId, text)) throw new AppError(404, "TURN_NOT_FOUND", "這句話還沒存好，等老師回答完再改。");
}
