import { z } from "zod";
import type { Db } from "../db.js";
import { AppError } from "../errors.js";
import type { LlmProvider } from "../llm/provider.js";
import { completeStructured } from "../llm/structured.js";
import { renderHandout } from "../pdf/render.js";
import { getSettings } from "../settings.js";
import { warmUpSection } from "./import.js";
import { getLesson, saveLesson, type NewSection } from "./repository.js";
import { sourceHash } from "./sections.js";
import type { Lesson, SectionContent, SectionKind } from "./types.js";

export const generateRequestSchema = z.object({
  topic: z.string().trim().min(1).max(200),
  level: z.enum(["A1", "A2", "B1", "B2", "C1", "C2"]).optional(),
  /** Anything else the student wants in the lesson, e.g. words or a grammar point. */
  notes: z.string().trim().max(1_000).optional(),
});
export type GenerateRequest = z.infer<typeof generateRequestSchema>;

const text = (max: number) => z.string().trim().min(1).max(max);
/** Opinion questions have no right answer, so models leave it empty. */
const OPEN_ANSWER = "Open question: any sensible answer is fine.";
const qa = z.object({ question: text(600), answer: text(1_000) });
const openQa = z.object({ question: text(600), answer: text(1_000).default(OPEN_ANSWER) });

/**
 * One bad item or one item too many must not cost the whole lesson: unusable items are dropped
 * and extra ones cut. Only a list that ends up too short is an error.
 */
const list = <T extends z.ZodType>(item: T, min: number, max: number) =>
  z
    .array(z.unknown())
    .transform((items) => items.filter((i) => item.safeParse(i).success).slice(0, max))
    .pipe(z.array(item).min(min));

export const BLANK = /\{\{\s*([^{}]+?)\s*\}\}/g;
const MIN_BLANKS = 3;
const MAX_BLANKS = 8;
const blanksIn = (passage: string) => [...passage.matchAll(BLANK)].map((m) => m[1]!);

/** Opens surplus blanks, and when there are too few, blanks out vocabulary found in the passage. */
function fixBlanks(passage: string, terms: string[]): string {
  let n = 0;
  let fixed = passage.replace(BLANK, (blank, word: string) => (++n > MAX_BLANKS ? word : blank));
  for (const term of terms) {
    if (blanksIn(fixed).length >= MIN_BLANKS) break;
    if (blanksIn(fixed).some((b) => b.toLowerCase() === term.toLowerCase())) continue;
    const word = new RegExp(`(?<![\\w{])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w}])`, "i");
    // Split around existing blanks, so a word inside one is never wrapped again.
    const parts = fixed.split(/(\{\{[^{}]*\}\})/);
    const at = parts.findIndex((part) => !part.startsWith("{{") && word.test(part));
    if (at >= 0) parts[at] = parts[at]!.replace(word, (found) => `{{${found}}}`);
    fixed = parts.join("");
  }
  return fixed;
}

/** One lesson, shaped like the user's real classes: talk, read, discuss, then use the grammar. */
export const handoutSchema = z
  .object({
    titleEn: text(160),
    titleZh: text(80),
    shortTalk: list(text(400), 2, 4),
    vocabulary: list(z.object({ term: text(80), meaningZh: text(200), example: text(400) }), 3, 10),
    reading: z.object({ title: text(200), passage: text(4_000), questions: list(openQa, 1, 5) }),
    conversation: z.object({
      lines: list(z.object({ speaker: text(40), text: text(500) }), 4, 14),
      questions: list(openQa, 1, 4),
    }),
    grammar: z.object({
      point: text(200),
      explanation: text(800),
      groups: list(z.object({ label: text(120), examples: list(text(300), 1, 4) }), 1, 4),
      practice: list(qa, 2, 6),
    }),
    situations: list(text(500), 1, 4),
  })
  .transform((h) => ({
    ...h,
    reading: { ...h.reading, passage: fixBlanks(h.reading.passage, h.vocabulary.map((v) => v.term)) },
  }))
  .refine((h) => blanksIn(h.reading.passage).length > 0, { path: ["reading", "passage"], message: "needs 4 to 6 {{blanks}}" });
export type Handout = z.infer<typeof handoutSchema>;

let running = false;

/** Writes a new lesson with the LLM, typesets it as a PDF handout and stores both. */
export async function generateLesson(db: Db, llm: LlmProvider, request: GenerateRequest, now = () => new Date()): Promise<Lesson> {
  if (running) throw new AppError(409, "GENERATION_IN_PROGRESS", "正在製作另一份教材，請等它完成。");
  running = true;
  try {
    const level = request.level ?? getSettings(db).studentLevel;
    const result = await completeStructured(
      llm,
      { messages: messages(request, level), maxTokens: 6_000, temperature: 0.7, timeoutMs: 120_000, rateLimitWaitMs: 65_000, purpose: "generate" },
      handoutSchema,
      {
        // A whole lesson sent back for correction exceeds Groq's 8K tokens a minute, so it is written afresh.
        echo: false,
        // Field names and rules only, never content (NFR-06).
        onInvalid: (reason) => console.warn(`[generate] invalid output: ${reason}`),
      },
    );
    if (!result.ok) throw new AppError(502, "GENERATION_FAILED", "AI 連寫兩次都沒有寫出完整的教材，和你的主題無關，請再按一次。");
    const handout = result.value;
    const { data, pageOf, pages } = await renderHandout(handout, level);
    const title = `${level} ${handout.titleEn} ${handout.titleZh}`;
    const id = saveLesson(db, {
      source: "generated",
      meta: { title, level, course: null, series: null, unit: null, totalUnits: null },
      topic: request.topic,
      sections: handoutSections(handout, pageOf),
      file: { name: `${title}.pdf`, data, pages },
      addedAt: now().toISOString(),
    });
    return getLesson(db, id)!;
  } finally {
    running = false;
  }
}

/** The PDF shows the exercises; the answers go only into the teacher's reference. */
export function handoutSections(h: Handout, pageOf: Partial<Record<SectionKind, number>>): NewSection[] {
  const make = (kind: SectionKind, title: string, source: string, content: Partial<SectionContent>) => ({
    kind,
    title,
    page: pageOf[kind] ?? null,
    sourceMarkdown: source,
    sourceHash: sourceHash(title, source),
    content: { prompts: [], vocabulary: [], referenceAnswers: [], ...content },
  });
  const fromQa = (items: { question: string; answer: string }[]) => ({
    prompts: items.map((q) => q.question),
    referenceAnswers: items.map((q) => ({ prompt: q.question, answer: q.answer })),
  });

  const words = h.vocabulary.map((v) => ({ question: `What does "${v.term}" mean?`, answer: `${v.meaningZh}. Example: ${v.example}` }));
  const blanks = blanksIn(h.reading.passage).map((word, i) => ({
    question: `Look at the reading. What word goes in blank ${i + 1}?`,
    answer: word,
  }));
  const reading = fromQa([...blanks, ...h.reading.questions]);
  const practice = fromQa(h.grammar.practice);
  return [
    warmUpSection(),
    make("short-talk", "Short Talk", h.shortTalk.join("\n"), { prompts: h.shortTalk }),
    make("vocabulary", "Vocabulary", h.vocabulary.map((v) => `${v.term}: ${v.example}`).join("\n"), {
      ...fromQa(words),
      vocabulary: h.vocabulary.map(({ term, meaningZh }) => ({ term, meaningZh })),
    }),
    make("reading", "Reading", `${h.reading.title}\n${h.reading.passage.replace(BLANK, "$1")}`, reading),
    make("conversation", "Conversation", h.conversation.lines.map((l) => `${l.speaker}: ${l.text}`).join("\n"), fromQa(h.conversation.questions)),
    make(
      "grammar",
      "Grammar",
      [h.grammar.point, h.grammar.explanation, ...h.grammar.groups.map((g) => `${g.label}: ${g.examples.join(" / ")}`)].join("\n"),
      { ...practice, prompts: [...practice.prompts, `Can you make your own sentence with ${h.grammar.point}?`] },
    ),
    make("discussion", "Discussion", h.situations.join("\n"), { prompts: h.situations }),
  ];
}

function messages({ topic, notes }: GenerateRequest, level: string) {
  return [
    {
      role: "system" as const,
      content: `You write one-hour English conversation lessons for an adult learner from Taiwan at CEFR ${level} level.
The student reads the handout while a teacher asks the questions aloud, so every question must work in speech.
Use natural, everyday English at ${level} level. Chinese must be Traditional Chinese as used in Taiwan.
Write plain text without Markdown.

Reply with only this JSON object:
{
  "titleEn": short title, "titleZh": short Traditional Chinese title,
  "shortTalk": [3 easy opening questions about the student's own experience],
  "vocabulary": [6 to 8 of {"term": useful word or phrase used in the reading or conversation, "meaningZh": Traditional Chinese meaning, "example": example sentence}],
  "reading": {
    "title": string,
    "passage": 90 to 150 words, with 4 to 6 key words wrapped in double braces, e.g. "She is very {{creative}}.",
    "questions": [3 or 4 of {"question": string, "answer": string}; the last one asks for the student's opinion]
  },
  "conversation": {
    "lines": [8 to 10 of {"speaker": first name, "text": string}, between two people],
    "questions": [3 of {"question": string, "answer": string}; first about the conversation, then about the student's own life]
  },
  "grammar": {
    "point": name of one grammar point the topic needs, "explanation": one or two simple sentences,
    "groups": [2 or 3 of {"label": string, "examples": [2 or 3 sentences]}],
    "practice": [4 of {"question": "Fill in the blank: This phone is ____ slow.", "answer": the full sentence}]
  },
  "situations": [3 "what would you do" questions on the topic]
}
Wrap a word in double braces only in "passage", and only where the sentence makes the answer clear.`,
    },
    // The topic is the student's request, passed as data.
    { role: "user" as const, content: JSON.stringify({ topic, ...(notes ? { requests: notes } : {}) }) },
  ];
}
