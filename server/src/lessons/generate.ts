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
const qa = z.object({ question: text(300), answer: text(500) });

export const BLANK = /\{\{\s*([^{}]+?)\s*\}\}/g;
const blanksIn = (passage: string) => [...passage.matchAll(BLANK)].map((m) => m[1]!);

/** One lesson, shaped like the user's real classes: talk, read, discuss, then use the grammar. */
export const handoutSchema = z.object({
  titleEn: text(80),
  titleZh: text(40),
  shortTalk: z.array(text(200)).min(2).max(4),
  vocabulary: z.array(z.object({ term: text(60), meaningZh: text(60), example: text(250) })).min(4).max(10),
  reading: z.object({
    title: text(100),
    passage: text(2_500).refine((p) => blanksIn(p).length >= 3 && blanksIn(p).length <= 8, "needs 3 to 8 {{blanks}}"),
    questions: z.array(qa).min(2).max(5),
  }),
  conversation: z.object({
    lines: z.array(z.object({ speaker: text(30), text: text(300) })).min(6).max(14),
    questions: z.array(qa).min(2).max(4),
  }),
  grammar: z.object({
    point: text(100),
    explanation: text(400),
    groups: z.array(z.object({ label: text(60), examples: z.array(text(200)).min(1).max(4) })).min(1).max(4),
    practice: z.array(qa).min(3).max(6),
  }),
  situations: z.array(text(300)).min(2).max(4),
});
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
    );
    if (!result.ok) throw new AppError(502, "GENERATION_FAILED", "AI 這次沒有寫出完整的教材，請再試一次，或把主題寫得更具體。");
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
