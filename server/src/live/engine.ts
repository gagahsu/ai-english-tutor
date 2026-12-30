import { z } from "zod";
import type { Db } from "../db.js";
import { AppError } from "../errors.js";
import { questionPage } from "../lessons/pages.js";
import { getLesson } from "../lessons/repository.js";
import type { Lesson } from "../lessons/types.js";
import { announceSection, decide, planTurn, sectionStart, type TurnPlan } from "../sessions/controller.js";
import { newCorrections } from "../sessions/engine.js";
import { getSession, listFeedback, listTurns, saveLiveTurn, saveProgress } from "../sessions/repository.js";
import type { Progress, Session } from "../sessions/types.js";
import { toProgressView } from "../sessions/views.js";
import { liveSetup } from "./prompt.js";
import type { LiveProvider } from "./provider.js";

/** Student answers on one question before the teacher is told to move on. */
const NUDGE_AFTER = 4;

const spoken = z.string().trim().min(1).max(4_000);
export const liveTurnSchema = z
  .object({
    /** Client-generated; saving the same exchange twice is a no-op. */
    requestId: z.string().trim().min(1).max(100),
    sectionId: z.string().min(1),
    student: spoken.nullable(),
    teacher: spoken.nullable(),
    corrections: z
      .array(z.object({ original: spoken.max(500), better: spoken.max(500), reasonZh: z.string().trim().max(500).optional() }))
      .max(5)
      .default([]),
    phrase: z.object({ english: spoken.max(500), meaningZh: z.string().trim().max(500).optional() }).nullable().default(null),
  })
  .refine((t) => t.student || t.teacher, "empty exchange");
export type LiveTurn = z.infer<typeof liveTurnSchema>;

export const progressSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("next_question") }),
  z.object({ action: z.literal("next_section") }),
  z.object({ action: z.literal("go_to"), sectionId: z.string().min(1) }),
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

/** A token for the section being taught. The class goes on from the saved turns, so this also reconnects. */
export async function connectLive(db: Db, live: LiveProvider, sessionId: string) {
  const { session, lesson, plan } = activeClass(db, sessionId);
  const token = await live.createToken(liveSetup(lesson, session, plan, listTurns(db, sessionId)));
  return { ...token, position: await classPosition(db, sessionId) };
}

/** Saves what was said. Speech is never "verified": the student can drop misheard corrections after class. */
export function recordLiveTurn(db: Db, sessionId: string, turn: LiveTurn, now = () => new Date()) {
  const session = getSession(db, sessionId);
  if (!session) throw new AppError(404, "SESSION_NOT_FOUND", "找不到這堂課的上課紀錄。");
  const lesson = getLesson(db, session.lessonId)!;
  if (!lesson.sections.some((s) => s.id === turn.sectionId)) throw new AppError(404, "SECTION_NOT_FOUND", "找不到這個章節。");
  const same = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const corrections = newCorrections(
    turn.corrections.filter((c) => same(c.original) !== same(c.better)),
    listFeedback(db, sessionId).map((f) => f.original),
  );
  const saved = saveLiveTurn(db, {
    sessionId,
    requestId: turn.requestId,
    sectionId: turn.sectionId,
    student: turn.student,
    teacher: turn.teacher,
    corrections: corrections.map((c) => ({ type: "expression", original: c.original, suggestion: c.better, reasonZh: c.reasonZh, severity: "minor", deferred: false })),
    assistance: turn.phrase ? { english: turn.phrase.english, ...(turn.phrase.meaningZh ? { zhExplanation: turn.phrase.meaningZh } : {}) } : undefined,
    now: now().toISOString(),
  });
  // The server, not the model, keeps count of how long a question has taken (SRS §4.2).
  const { progress } = session;
  if (!saved || !turn.student || turn.phrase || session.state !== "active" || progress.sectionId !== turn.sectionId) return { nudge: null };
  const followUps = progress.followUps + 1;
  saveProgress(db, sessionId, { ...progress, followUps }, "active", null);
  return {
    nudge: followUps >= NUDGE_AFTER ? "(Class note, not from the student: this question has taken long enough. After the student's next answer, call next_question.)" : null,
  };
}

/** Moves the class on. Only this function changes the position; the model just asks for it. */
export async function moveLive(db: Db, sessionId: string, move: z.infer<typeof progressSchema>, now = () => new Date()) {
  const { session, lesson, plan } = activeClass(db, sessionId);
  let progress: Progress | null;
  if (move.action === "next_question") {
    const decision = decide(plan, { intent: "answer", nextAction: "advance" });
    progress = decision.lessonCompleted ? null : decision.progress;
  } else {
    progress = sectionStart(lesson, move.action === "go_to" ? { id: move.sectionId } : { after: plan.current.section.id });
    if (!progress && move.action === "go_to") throw new AppError(404, "SECTION_NOT_FOUND", "找不到這個章節。");
  }
  saveProgress(
    db,
    sessionId,
    progress ?? { sectionId: null, questionIndex: 0, followUps: 0, pendingAssistance: null },
    progress ? "active" : "completed",
    progress ? null : now().toISOString(),
  );
  const position = await classPosition(db, sessionId);
  const newSection = !!progress && progress.sectionId !== session.progress.sectionId;
  const teacher = !progress
    ? "The lesson is over. Say one or two warm closing sentences, praise one specific thing the student did well, and say goodbye. Do not ask anything."
    : newSection
      ? announceSection(position.sectionTitle!)
      : `Next question (number ${progress.questionIndex + 1}): ${position.question ?? "ask your own next question from the material"}`;
  return { position, newSection, completed: !progress, teacher };
}
