import type { Lesson, Section } from "../lessons/types.js";
import type { Correction, Intent, NextAction, Progress, TeacherOutput } from "./types.js";

// The teacher controller owns lesson progression (CLAUDE.md, SRS §2 step 5). The model only
// proposes a next action; these pure functions decide what actually happens to Progress.

/** Follow-ups, hints and corrections allowed on one question before moving on. */
export const MAX_FOLLOW_UPS = 2;
/** Questions per section when extraction has not produced prompts and the teacher works from the source. */
export const FALLBACK_QUESTIONS_PER_SECTION = 3;

const NON_TEACHING_KINDS = new Set(["learning-materials"]);

export interface Step {
  section: Section;
  questionIndex: number;
  /** Null when the section has no extracted prompts; the teacher picks from its source. */
  question: string | null;
}

export interface TurnPlan {
  current: Step;
  /** Where "advance" leads; null when the current question is the last of the lesson. */
  next: Step | null;
  followUps: number;
  /** The question has used up its follow-ups; the teacher must move on. */
  mustAdvance: boolean;
  pendingAssistance: string | null;
}

export interface Decision {
  progress: Progress;
  nextAction: NextAction;
  /** Text the controller adds to the reply when it overrode the model, e.g. the next question. */
  replySuffix: string | null;
  /** The question the lesson moves to on "advance" (also the one inside replySuffix), if known. */
  nextQuestion: string | null;
  lessonCompleted: boolean;
}

export function teachableSections(lesson: Lesson): Section[] {
  return lesson.sections
    .filter((s) => !s.stale && !NON_TEACHING_KINDS.has(s.kind))
    .sort((a, b) => a.position - b.position);
}

const questionCount = (s: Section) => s.prompts.length || FALLBACK_QUESTIONS_PER_SECTION;

const step = (section: Section, questionIndex: number): Step => ({
  section,
  questionIndex,
  question: section.prompts[questionIndex] ?? null,
});

export function initialProgress(lesson: Lesson, sectionId?: string): Progress | null {
  const sections = teachableSections(lesson);
  // Warm-up first when present (AT-02); otherwise the first teachable section.
  const first = sectionId
    ? sections.find((s) => s.id === sectionId)
    : (sections.find((s) => s.kind === "warm-up") ?? sections[0]);
  return first ? { sectionId: first.id, questionIndex: 0, followUps: 0, pendingAssistance: null } : null;
}

/**
 * Resolves Progress against the current lesson snapshot. A re-sync may have made the section
 * stale or shortened its prompts; then teaching continues at the next valid position.
 */
export function currentStep(lesson: Lesson, p: Progress): Step | null {
  if (!p.sectionId) return null;
  const sections = teachableSections(lesson);
  const section = sections.find((s) => s.id === p.sectionId);
  if (section) {
    if (p.questionIndex < questionCount(section)) return step(section, p.questionIndex);
    return firstStepAfter(sections, section.position);
  }
  const gone = lesson.sections.find((s) => s.id === p.sectionId);
  return gone ? firstStepAfter(sections, gone.position) : (sections[0] ? step(sections[0], 0) : null);
}

function firstStepAfter(sections: Section[], position: number): Step | null {
  const next = sections.find((s) => s.position > position);
  return next ? step(next, 0) : null;
}

export function planTurn(lesson: Lesson, p: Progress): TurnPlan | null {
  const current = currentStep(lesson, p);
  if (!current) return null;
  const sections = teachableSections(lesson);
  const next =
    current.questionIndex + 1 < questionCount(current.section)
      ? step(current.section, current.questionIndex + 1)
      : firstStepAfter(sections, current.section.position);
  // A stale-section jump resets the counters for the new position.
  const moved = current.section.id !== p.sectionId || current.questionIndex !== p.questionIndex;
  const followUps = moved ? 0 : p.followUps;
  return {
    current,
    next,
    followUps,
    mustAdvance: followUps >= MAX_FOLLOW_UPS,
    pendingAssistance: moved ? null : p.pendingAssistance,
  };
}

const toProgress = (s: Step): Progress => ({
  sectionId: s.section.id,
  questionIndex: s.questionIndex,
  followUps: 0,
  pendingAssistance: null,
});

const FINISHED: Progress = { sectionId: null, questionIndex: 0, followUps: 0, pendingAssistance: null };

/** The plan's position with nothing spent, for a turn whose reply could not be understood. */
export function holdPosition(plan: TurnPlan): Progress {
  return {
    sectionId: plan.current.section.id,
    questionIndex: plan.current.questionIndex,
    followUps: plan.followUps,
    pendingAssistance: plan.pendingAssistance,
  };
}

/** Applies the model's proposal to the plan, overriding it where it breaks the lesson rules. */
export function decide(plan: TurnPlan, out: Pick<TeacherOutput, "intent" | "nextAction" | "assistance">): Decision {
  let action: NextAction = out.nextAction;
  let forced = false;
  if (out.intent === "chinese_assistance" && out.assistance) action = "repeat_or_skip";
  if (out.intent === "request_end") action = "end";
  // Only the student, or running out of questions, ends the lesson.
  else if (action === "end" && plan.next) {
    action = "advance";
    forced = true;
  }
  if (plan.mustAdvance && (action === "follow_up" || action === "hint" || action === "correct")) {
    action = "advance";
    forced = true;
  }

  const stay = (changes: Partial<Progress>): Progress => ({
    sectionId: plan.current.section.id,
    questionIndex: plan.current.questionIndex,
    followUps: plan.followUps,
    pendingAssistance: null,
    ...changes,
  });

  switch (action) {
    case "repeat_or_skip":
      // Chinese help is not an answer attempt: it costs no follow-up (SRS §4.4).
      return {
        progress: stay({ pendingAssistance: out.assistance?.english ?? plan.pendingAssistance }),
        nextAction: action,
        replySuffix: null,
        nextQuestion: null,
        lessonCompleted: false,
      };
    case "confirm_transcript":
      return {
        progress: stay({ pendingAssistance: plan.pendingAssistance }),
        nextAction: action,
        replySuffix: null,
        nextQuestion: null,
        lessonCompleted: false,
      };
    case "follow_up":
    case "hint":
    case "correct":
      return {
        progress: stay({ followUps: plan.followUps + 1 }),
        nextAction: action,
        replySuffix: null,
        nextQuestion: null,
        lessonCompleted: false,
      };
    case "advance":
      if (!plan.next) {
        return {
          progress: FINISHED,
          nextAction: "end",
          replySuffix: forced ? CLOSING : null,
          nextQuestion: null,
          lessonCompleted: true,
        };
      }
      return {
        progress: toProgress(plan.next),
        nextAction: action,
        replySuffix: forced ? announce(plan.current, plan.next) : null,
        nextQuestion: plan.next.question,
        lessonCompleted: false,
      };
    case "end":
      return { progress: FINISHED, nextAction: action, replySuffix: null, nextQuestion: null, lessonCompleted: true };
  }
}

const CLOSING = "That's the end of today's lesson. Great job!";

/** Deterministic wording for a move the model did not make itself. */
export function announce(from: Step | null, to: Step): string {
  const intro = from?.section.id === to.section.id ? "Next question:" : `Let's move on to ${to.section.title}.`;
  return to.question ? `${intro} ${to.question}` : intro;
}

// Chinese help and transcript checks ask their own questions ("Can you try saying that?").
const RECONCILED_ACTIONS = new Set<NextAction>(["follow_up", "hint", "correct", "advance"]);
// Below this, a reply's question is not considered to be a given lesson question.
const MATCH_THRESHOLD = 0.5;
// A later question must match clearly better than the current one before the pointer moves.
const MATCH_MARGIN = 0.2;

const STOPWORDS = new Set(
  "the and you your for are what who how why when where which this that with from have has had did does was were will would can could about into than then there their them they its it's".split(
    " ",
  ),
);

function contentWords(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !STOPWORDS.has(w))
      // Crude stemming so "shops"/"shopping" and "travel"/"traveled" match.
      .map((w) => w.replace(/(?:ing|ed|es|s)$/, "").replace(/(.)\1$/, "$1") || w),
  );
}

/** Dice overlap of content words, 0..1; tolerant of the model rephrasing a lesson question. */
export function questionSimilarity(a: string, b: string): number {
  const x = contentWords(a);
  const y = contentWords(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return (2 * shared) / (x.size + y.size);
}

/**
 * Keeps Progress on the question the student actually heard. When the student answers ahead,
 * the model skips to a later question of the section (sometimes calling it a follow-up); the
 * pointer then moves there instead of the lesson re-asking or drifting one question behind.
 * Only forward moves within the section are taken, and only on a clear match.
 */
export function reconcile(lesson: Lesson, decision: Decision, reply: string): Decision {
  if (!RECONCILED_ACTIONS.has(decision.nextAction)) return decision;
  const { sectionId, questionIndex } = decision.progress;
  const section = lesson.sections.find((s) => s.id === sectionId);
  const asked = reply
    .trim()
    .split(/(?<=[.!?])\s+/)
    .findLast((s) => s.trim().endsWith("?"));
  if (!section || !asked || section.prompts.length <= questionIndex + 1) return decision;

  const current = questionSimilarity(asked, section.prompts[questionIndex] ?? "");
  let best = { index: -1, score: 0 };
  section.prompts.forEach((prompt, index) => {
    if (index <= questionIndex) return;
    const score = questionSimilarity(asked, prompt);
    if (score > best.score) best = { index, score };
  });
  if (best.score < MATCH_THRESHOLD || best.score < current + MATCH_MARGIN) return decision;

  return {
    ...decision,
    progress: { sectionId, questionIndex: best.index, followUps: 0, pendingAssistance: null },
    nextAction: "advance",
    nextQuestion: section.prompts[best.index] ?? null,
  };
}

/**
 * Balanced correction (SRS §4.3): at most one blocking error is corrected now; everything else
 * is deferred to the summary. Unverified STT text is never graded (FR-05), and neither is a
 * Chinese-help turn or a suspected mishearing.
 */
export function filterCorrections(
  corrections: Correction[],
  ctx: { verifiedByStudent: boolean; intent: Intent | null; nextAction: NextAction },
): (Correction & { deferred: boolean })[] {
  if (!ctx.verifiedByStudent || ctx.nextAction === "confirm_transcript") return [];
  let immediateUsed = ctx.intent === "chinese_assistance";
  return corrections.map((c) => {
    const immediate = c.severity === "blocking" && !immediateUsed;
    if (immediate) immediateUsed = true;
    return { ...c, deferred: !immediate };
  });
}

/** The first question of a section, or of the one after it; null when there is none. */
export function sectionStart(lesson: Lesson, target: { id: string } | { after: string }): Progress | null {
  const sections = teachableSections(lesson);
  const index = sections.findIndex((s) => s.id === ("id" in target ? target.id : target.after));
  const section = index < 0 ? undefined : sections["id" in target ? index : index + 1];
  return section ? toProgress(step(section, 0)) : null;
}

/** What the live teacher hears when a section ends; the next one starts on a new connection. */
export const announceSection = (title: string) =>
  `This section is finished. Say one short sentence such as "Great, let's move on to ${title}." Then stop. Do not ask a question and do not start the next section yet.`;
