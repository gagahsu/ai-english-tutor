import { createHash } from "node:crypto";
import type { PdfLine, PdfPage } from "../pdf/read.js";
import type { SectionKind } from "./types.js";

export interface BuiltSection {
  position: number;
  kind: SectionKind;
  title: string;
  /** First PDF page of the section, 1-based. */
  page: number;
  sourceMarkdown: string;
  /** Pages with little text and a picture that may hold the exercise. */
  picturePages: number[];
  sourceHash: string;
}

const KIND_BY_NAME: Record<string, SectionKind> = {
  learningmaterials: "learning-materials",
  warmup: "warm-up",
  shorttalk: "short-talk",
  vocabulary: "vocabulary",
  conversation: "conversation",
  reading: "reading",
  readingcomprehension: "reading",
  grammar: "grammar",
  gramma: "grammar",
  expression: "expression",
  expressions: "expression",
  sentencestructure: "sentence-structure",
  speaking: "speaking",
  discussion: "discussion",
  statementdebate: "debate",
  debate: "debate",
  groupactivity: "group-activity",
  extendedlearning: "extended-learning",
};
// Titles of pages that continue the section before them.
const CONTINUATIONS = new Set(["practice", "practices", "exercise", "exercises", "questions", "continued", "練習"]);

// Slides around the lesson itself; there is nothing on them to teach.
const FURNITURE = new Set(["本課重點", "課程大綱", "classoverview", "overview", "agenda", "課程結束", "theend", "thankyou", "謝謝"]);
// Taught only when the page has something besides this title.
const EMPTY_CLOSERS = new Set(["reviewandqa", "review", "qa", "homework"]);
// Everything after this divider repeats earlier pages with the answers filled in.
const ANSWER_KEYS = new Set(["answerkey", "answerkeys", "answers", "解答", "參考答案", "答案"]);

const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9一-鿿]/g, "");

export function sectionKind(title: string): SectionKind {
  return KIND_BY_NAME[normalize(title)] ?? "other";
}

export const sourceHash = (title: string, source: string) => createHash("sha256").update(`${title}\n${source}`).digest("hex");

/** Mark the teacher-only parts of `sourceMarkdown`; the extraction prompt refers to them. */
export const ANSWER_KEY_LABEL = "[Answer key]";
/** Marks text an AI read from pictures. */
export const PICTURE_LABEL = "[Text inside the pictures]";
export const BACKGROUND_LABEL = "[Background: the text these questions are about]";

const MAX_COVER_CHARS = 300;
const MAX_TITLE_CHARS = 60;

/**
 * Splits a handout into sections by page titles: a page titled "Reading" starts the Reading
 * section, and pages without a title of their own continue the section before them. Unknown
 * titles become `other` sections, so no content is dropped because its name is unknown.
 *
 * Pages after an "Answer Key" divider are added to the section they answer, and a comprehension
 * page gets the text it asks about. Both go into `sourceMarkdown`, which students never receive.
 */
export function buildSections(input: PdfPage[]): { cover: PdfLine[]; sections: BuiltSection[]; emptyPages: number[] } {
  const pages = withoutRunningHeaders(input);
  const emptyPages = pages.filter((p) => p.lines.length === 0).map((p) => p.number);
  const groups: { title: string; page: number; body: string[]; answers: string[]; picturePages: number[] }[] = [];
  let cover: PdfLine[] = [];
  let inAnswerKey = false;

  for (const [index, page] of pages.entries()) {
    const pictures = page.hasPicture ? [page.number] : [];
    if (!page.lines.length) {
      if (!inAnswerKey) groups.at(-1)?.picturePages.push(...pictures);
      continue;
    }
    const headings = largestLines(page.lines);
    if (headings.some((h) => FURNITURE.has(h))) continue;
    if (page.lines.length === 1 && EMPTY_CLOSERS.has(headings[0]!)) continue;
    const title = pageTitle(page.lines);
    if (groups.length && headings.some((h) => ANSWER_KEYS.has(h))) inAnswerKey = true;
    if (inAnswerKey) {
      const lines = page.lines.filter((l) => l !== title && !ANSWER_KEYS.has(normalize(l.text))).map((l) => l.text);
      const target = groups.find((g) => title && normalize(g.title) === normalize(title.text)) ?? groups.at(-1)!;
      target.answers.push(...lines);
      continue;
    }
    const known = title && sectionKind(title.text) !== "other";
    const length = page.lines.reduce((n, l) => n + l.text.length, 0);
    if (index === 0 && !known && pages.length > 1 && length <= MAX_COVER_CHARS) {
      cover = page.lines;
      continue;
    }
    const last = groups.at(-1);
    const body = page.lines.filter((l) => l !== title).map((l) => l.text);
    if (last && (!title || normalize(title.text) === normalize(last.title) || CONTINUATIONS.has(normalize(title.text)))) {
      last.body.push(...(title && normalize(title.text) !== normalize(last.title) ? [title.text] : []), ...body);
      last.picturePages.push(...pictures);
    } else {
      groups.push({ title: title?.text ?? "Introduction", page: page.number, body, answers: [], picturePages: pictures });
    }
  }

  const source = (g: (typeof groups)[number]) => [...g.body, ...(g.answers.length ? [ANSWER_KEY_LABEL, ...g.answers] : [])];
  const passageFor = (g: (typeof groups)[number]) => {
    const reading = /comprehension/i.test(g.title) && groups.slice(0, groups.indexOf(g)).findLast((r) => sectionKind(r.title) === "reading");
    return reading ? [BACKGROUND_LABEL, ...source(reading)] : [];
  };
  const sections = groups
    .filter((g) => g.body.length > 0 || g.picturePages.length > 0)
    .map((g, position) => {
      const sourceMarkdown = [...source(g), ...passageFor(g)].join("\n");
      return { position, kind: sectionKind(g.title), title: g.title, page: g.page, sourceMarkdown, picturePages: g.picturePages, sourceHash: sourceHash(g.title, sourceMarkdown) };
    });
  return { cover, sections, emptyPages };
}

/** The normalized text set in the page's largest size, line by line and joined (a title may wrap). */
function largestLines(lines: PdfLine[]): string[] {
  // A giant decorative numeral is not a heading.
  const words = lines.filter((l) => /\p{L}/u.test(l.text));
  const size = Math.max(...words.map((l) => l.size));
  const largest = words.filter((l) => l.size === size).map((l) => normalize(l.text));
  return [...largest, largest.join("")];
}

/** The page's heading: one known section name, or else a short line clearly larger than the body. */
function pageTitle(lines: PdfLine[]): PdfLine | null {
  const body = bodySize(lines);
  const known = lines.filter((l) => sectionKind(l.text) !== "other" && (l.size > body || lines.length === 1));
  // Several section names on one page is an agenda, not a heading.
  if (new Set(known.map((l) => normalize(l.text))).size > 1) return null;
  if (known[0]) return known[0];
  const largest = lines.reduce((a, b) => (b.size > a.size ? b : a));
  return largest.size >= body * 1.5 && largest.text.length <= MAX_TITLE_CHARS && normalize(largest.text) ? largest : null;
}

/** The size most of the page's characters are set in. */
function bodySize(lines: PdfLine[]): number {
  const chars = new Map<number, number>();
  for (const l of lines) chars.set(l.size, (chars.get(l.size) ?? 0) + l.text.length);
  return [...chars].reduce((a, b) => (b[1] > a[1] ? b : a))[0];
}

/** Drops page numbers and lines repeated on most pages, such as a school's logo text. */
function withoutRunningHeaders(pages: PdfPage[]): PdfPage[] {
  const seenOn = new Map<string, number>();
  for (const p of pages) {
    for (const key of new Set(p.lines.map((l) => l.text))) seenOn.set(key, (seenOn.get(key) ?? 0) + 1);
  }
  const repeated = (text: string) => {
    const count = seenOn.get(text) ?? 0;
    return count >= 3 && count > pages.length / 2 && sectionKind(text) === "other";
  };
  return pages.map((p) => ({ ...p, lines: p.lines.filter((l) => !repeated(l.text) && !/^\d{1,3}(\s*\/\s*\d{1,3})?$/.test(l.text)) }));
}
