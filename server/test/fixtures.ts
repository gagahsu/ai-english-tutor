import PDFDocument from "pdfkit";
import type { Db } from "../src/db.js";
import { saveLesson, type NewSection } from "../src/lessons/repository.js";
import { sectionKind, sourceHash } from "../src/lessons/sections.js";
import type { LessonSource } from "../src/lessons/types.js";
import type { CompletionRequest, LlmProvider } from "../src/llm/provider.js";

const SAMPLE: [title: string, source: string][] = [
  ["Learning materials", "worksheet.pdf"],
  ["Warm-up", "Tell me about your week."],
  ["Short Talk", "## Have you ever traveled abroad?\nYes, I have been to Japan."],
  ["Vocabulary", "- a) suitcase：行李箱\n1. ( a ) A bag for clothes.\n  - 答案：a) suitcase"],
  ["GROUP ACTIVITY", "Describe the pictures.\nSPEAKING: What items are prohibited?"],
  ["Gramma", "Use some in positive sentences."],
];

/** Stores a lesson whose sections still need extraction. The default is one synced before PDFs replaced Notion. */
export function seedLesson(db: Db, source: LessonSource = "notion"): string {
  const sections = SAMPLE.map(
    ([title, text]): NewSection => ({
      kind: sectionKind(title),
      title,
      page: null,
      sourceMarkdown: text,
      sourceHash: sourceHash(title, text),
      content: null,
    }),
  );
  return saveLesson(db, {
    source,
    meta: { title: "A2 基礎會話c 3/10", level: "A2", course: "基礎會話", series: "c", unit: 3, totalUnits: 10 },
    topic: null,
    sections,
    file: null,
    addedAt: "2026-10-01T00:00:00.000Z",
  });
}

/** Builds a real PDF; each page is a list of [text, font size]. */
export async function makePdf(pages: [string, number][][]): Promise<Buffer> {
  const doc = new PDFDocument({ size: [960, 540], autoFirstPage: false });
  const chunks: Buffer[] = [];
  const done = new Promise((resolve) => doc.on("end", resolve));
  doc.on("data", (c: Buffer) => chunks.push(c));
  for (const lines of pages) {
    doc.addPage();
    for (const [text, size] of lines) doc.fontSize(size).text(text);
  }
  doc.end();
  await done;
  return Buffer.concat(chunks);
}

/** A handout laid out like the user's: cover, a logo on every page, titled and untitled pages. */
export const samplePdf = () =>
  makePdf([
    [["LOGO SCHOOL", 10], ["Weekend Plans", 40]],
    [["LOGO SCHOOL", 10], ["Reading", 32], ["Fill in the blank", 14], ["Tom goes to the ______ every Sunday.", 18], ["2", 10]],
    [["LOGO SCHOOL", 10], ["He buys fresh fruit there.", 18], ["3", 10]],
    [["LOGO SCHOOL", 10], ["Conversation", 32], ["Amy: What are you doing on Saturday?", 18], ["Ben: I am going hiking.", 18]],
    [["LOGO SCHOOL", 10], ["Will You Press It?", 32], ["You can fly but only at night.", 16]],
  ]);

type FakeReply = string | Error | ((req: CompletionRequest) => string);

/** Replies are consumed in order; every request is recorded for assertions. */
export class FakeLlm implements LlmProvider {
  model = "fake-model";
  requests: CompletionRequest[] = [];
  private queue: FakeReply[] = [];

  reply(...replies: FakeReply[]): this {
    this.queue.push(...replies);
    return this;
  }
  async complete(req: CompletionRequest) {
    this.requests.push(structuredClone(req));
    const next = this.queue.shift();
    if (next === undefined) throw new Error("FakeLlm: no reply queued");
    if (next instanceof Error) throw next;
    return { text: typeof next === "function" ? next(req) : next };
  }
}

export const teacherJson = (out: Record<string, unknown> = {}) =>
  JSON.stringify({ teacherReply: "Nice! Tell me more.", intent: "answer", nextAction: "follow_up", corrections: [], assistance: null, ...out });
