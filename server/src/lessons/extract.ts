import type { Db } from "../db.js";
import { AppError } from "../errors.js";
import type { LlmProvider } from "../llm/provider.js";
import { completeStructured } from "../llm/structured.js";
import { picturePages, withPictureText } from "./pictures.js";
import { getLesson, getLessonFile, saveExtraction, saveSource } from "./repository.js";
import { ANSWER_KEY_LABEL, BACKGROUND_LABEL, PICTURE_LABEL } from "./sections.js";
import { sectionContentSchema, type ExtractionStatus, type Lesson, type LessonSource, type Section, type SectionContent, type SectionKind } from "./types.js";

// Sections that only hold links or leftovers; nothing to ask about.
const SKIPPED_KINDS = new Set(["learning-materials"]);
const MAX_SOURCE_CHARS = 12_000;

// Warm-up is small talk about the student's week. In Notion lessons its notes are an old diary entry,
// which the teacher keeps as background (referenceAnswers) instead of turning it into quiz questions.
export const WARM_UP_PROMPTS = ["How was your week?", "What did you do last weekend?", "What are your plans for this week?"];

const extractionSchema = sectionContentSchema.extend({
  prompts: sectionContentSchema.shape.prompts.max(40),
  vocabulary: sectionContentSchema.shape.vocabulary.max(80),
  referenceAnswers: sectionContentSchema.shape.referenceAnswers.max(60),
});

export interface ExtractResult {
  sections: { id: string; title: string; extractionStatus: ExtractionStatus }[];
}

const running = new Set<string>();

/**
 * Runs the one-time LLM extraction (SRS §6.4) for a lesson's sections that are `pending` or
 * `failed`. Each section is saved as soon as it is done, so a call interrupted by a rate limit
 * resumes where it stopped.
 *
 * With a `vision` model, text inside pictures is read first. When that model is only busy, the
 * section stays pending so the next class tries again, and the error is thrown once the other
 * sections are done.
 */
export async function extractLesson(db: Db, llm: LlmProvider, lessonId: string, vision: LlmProvider | null = null): Promise<ExtractResult> {
  if (running.has(lessonId)) throw new AppError(409, "EXTRACTION_IN_PROGRESS", "這堂課正在整理教材，請稍候。");
  const lesson = getLesson(db, lessonId);
  if (!lesson) throw new AppError(404, "LESSON_NOT_FOUND", "找不到這堂課。");
  running.add(lessonId);
  try {
    const todo = lesson.sections.filter(
      (s) => !s.stale && (s.extractionStatus === "pending" || s.extractionStatus === "failed"),
    );
    const file = vision && lesson.source === "pdf" && todo.some((s) => s.page) ? getLessonFile(db, lessonId) : null;
    const pictures = file ? await picturePages(file.data) : new Map<number, number[]>();
    let busy: AppError | undefined;
    for (const section of todo) {
      const pages = pictures.get(section.page ?? 0);
      if (vision && file && pages && !section.sourceMarkdown.includes(PICTURE_LABEL)) {
        try {
          section.sourceMarkdown = await withPictureText(vision, file.data, pages, section.sourceMarkdown);
          saveSource(db, section.id, section.sourceMarkdown);
        } catch (err) {
          if (!(err instanceof AppError)) throw err;
          if (err.code === "LLM_RATE_LIMIT" || err.code === "LLM_UNREACHABLE") {
            busy = err;
            continue;
          }
          // Any other failure would repeat every time: teach from the printed text alone.
          console.warn(`[pictures] pages=${pages.join(",")} skipped error=${err.code}`);
        }
      }
      if (SKIPPED_KINDS.has(section.kind) || !section.sourceMarkdown.trim()) {
        saveExtraction(db, section.id, section.sourceHash, tidy({ kind: section.kind, source: lesson.source }, { prompts: [], vocabulary: [], referenceAnswers: [] }));
        continue;
      }
      const result = await completeStructured(
        llm,
        { messages: extractionMessages(lesson, section), maxTokens: 4_000, temperature: 0, rateLimitWaitMs: 65_000, purpose: "extract" },
        extractionSchema,
      );
      saveExtraction(db, section.id, section.sourceHash, result.ok ? tidy({ kind: section.kind, source: lesson.source }, withoutBackgroundBlanks(section, result.value)) : null);
    }
    if (busy) throw busy;
    const after = getLesson(db, lessonId)!;
    return {
      sections: after.sections
        .filter((s) => !s.stale)
        .map((s) => ({ id: s.id, title: s.title, extractionStatus: s.extractionStatus })),
    };
  } finally {
    running.delete(lessonId);
  }
}

/** Models keep re-asking the blanks of the passage a comprehension page refers to; those were done in its own section. */
export function withoutBackgroundBlanks(section: { sourceMarkdown: string }, content: SectionContent): SectionContent {
  const [own, background] = section.sourceMarkdown.split(BACKGROUND_LABEL);
  if (background === undefined || own!.includes("__")) return content;
  const about = (text: string | undefined) => /\bblanks?\b|_{2,}/i.test(text ?? "");
  return {
    ...content,
    prompts: content.prompts.filter((p) => !about(p)),
    referenceAnswers: content.referenceAnswers.filter((a) => !about(a.prompt)),
  };
}

/** Strips Markdown the model copies from the notes and drops repeated questions. */
export function tidy(section: { kind: SectionKind; source: LessonSource }, content: SectionContent): SectionContent {
  const clean = (text: string) => text.replace(/\*\*|`/g, "").replace(/\s+/g, " ").trim();
  const seen = new Set<string>();
  // "Look at the first question. What's your sign?": the question alone is enough.
  const direct = (text: string) => clean(text).replace(/^Look at (?:the \w+ question|question \d+)[.,:]\s*(?=\S)/i, "");
  const prompts = content.prompts.map(direct).filter((p) => {
    const key = p.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    prompts: section.kind === "warm-up" && (section.source === "notion" || !prompts.length) ? WARM_UP_PROMPTS : prompts,
    vocabulary: content.vocabulary
      .map((v) => ({ term: clean(v.term), ...(v.meaningZh ? { meaningZh: clean(v.meaningZh) } : {}) }))
      .filter((v) => v.term),
    referenceAnswers: content.referenceAnswers
      .map((r) => ({ ...(r.prompt ? { prompt: direct(r.prompt) } : {}), answer: clean(r.answer) }))
      .filter((r) => r.answer),
  };
}

const JSON_FORMAT = 'Reply with only a JSON object: {"prompts": [...], "vocabulary": [...], "referenceAnswers": [...]}';

function extractionMessages(lesson: Lesson, section: Section) {
  return lesson.source === "notion" ? notesMessages(lesson.title, section) : handoutMessages(lesson.title, section);
}

/** A PDF handout holds the exercises but usually no answers, the opposite of the Notion notes. */
function handoutMessages(lessonTitle: string, section: Section) {
  return [
    {
      role: "system" as const,
      content: `You prepare a spoken lesson from one section of an English handout (text taken from a PDF, English and
Traditional Chinese mixed). The student has the handout on screen while a teacher asks the questions aloud. Return:

- "prompts": what the teacher asks, in English, in teaching order: first the exercises and questions printed in
  the section, in their order, with any key words they depend on asked just before (What does "..." mean?); then at
  most two questions linking the topic to the student's own life or opinion. When the handout prints a question, use that question itself,
  word for word ("Do you like cats?"); never ask what the question is. Turn a fill-in-the-blank or matching
  item into a clear spoken question that says where to look, e.g. "Look at blank 1. What word goes there?".
  Never include the answer in a prompt. For a grammar section, end with asking for the student's own sentence.
- "vocabulary": 3 to 8 useful words or phrases from the text, as {"term": English, "meaningZh": meaning in Traditional Chinese}.
- "referenceAnswers": the correct or a model answer for each prompt that has one, as {"prompt": the prompt, "answer": string}.
  Work the answers out from the text. If an answer cannot be known from the text, such as a word heard in a
  video, leave that exercise out of "prompts" too.

Lines after "${PICTURE_LABEL}" are what the pictures on the page say, such as speech bubbles. They are exercises like any
other: ask about each one, quoting its sentence with "blank" for ____, e.g. "Look at picture 1. The tea is blank sweet.
What word can you use?".
Text after "${ANSWER_KEY_LABEL}" repeats an exercise with its answers filled in: use it for "referenceAnswers" only.
Text after "${BACKGROUND_LABEL}" was covered in an earlier section: use it to work out
answers, but never ask about its blanks or exercises: they are finished.
Ignore page furniture such as logos and links. Do not list the same question twice, even reworded.
Write plain text without Markdown. Use empty arrays for anything the section does not have.
${JSON_FORMAT}`,
    },
    {
      role: "user" as const,
      content: `Lesson: ${lessonTitle}\nSection: ${section.title}\n\n${section.sourceMarkdown.slice(0, MAX_SOURCE_CHARS)}`,
    },
  ];
}

function notesMessages(lessonTitle: string, section: Section) {
  const warmUp =
    section.kind === "warm-up"
      ? 'This is a Warm-up section: the notes are the student\'s own diary. Return "prompts": [] and put each diary sentence or paragraph in "referenceAnswers" (answer only, no prompt).\n'
      : "";
  return [
    {
      role: "system" as const,
      content: `You prepare material for an English teacher. You get one section of a student's lesson notes
(Markdown, English and Traditional Chinese mixed). The notes are mostly an answer key plus personal notes;
nothing marks which text is a question and which is an answer. Extract:

- "prompts": questions or tasks the teacher can ask the student in this section, in English, in lesson order.
  Rewrite fill-in-the-blank or matching items as a clear spoken question. Do not include the answer in the prompt.
- "vocabulary": words or phrases being taught, as {"term": English, "meaningZh": Traditional Chinese meaning if the notes give one}.
- "referenceAnswers": model answers, correct answers and the student's own earlier answers,
  as {"prompt": the question it answers (if known), "answer": the answer text}.

Only use what is in the notes; do not invent content. Do not list the same question twice, even reworded.
Write plain text without Markdown (no **bold**). Use empty arrays for anything the section does not have.
${JSON_FORMAT}`,
    },
    {
      role: "user" as const,
      content: `Lesson: ${lessonTitle}\nSection: ${section.title}\n${warmUp}\n${section.sourceMarkdown.slice(0, MAX_SOURCE_CHARS)}`,
    },
  ];
}
