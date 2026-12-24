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
  sourceHash: string;
}

const KIND_BY_NAME: Record<string, SectionKind> = {
  learningmaterials: "learning-materials",
  warmup: "warm-up",
  shorttalk: "short-talk",
  vocabulary: "vocabulary",
  conversation: "conversation",
  reading: "reading",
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

const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9一-鿿]/g, "");

export function sectionKind(title: string): SectionKind {
  return KIND_BY_NAME[normalize(title)] ?? "other";
}

export const sourceHash = (title: string, source: string) => createHash("sha256").update(`${title}\n${source}`).digest("hex");

const MAX_COVER_CHARS = 300;
const MAX_TITLE_CHARS = 60;

/**
 * Splits a handout into sections by page titles: a page titled "Reading" starts the Reading
 * section, and pages without a title of their own continue the section before them. Unknown
 * titles become `other` sections, so no content is dropped because its name is unknown.
 */
export function buildSections(input: PdfPage[]): { cover: PdfLine[]; sections: BuiltSection[]; emptyPages: number[] } {
  const pages = withoutRunningHeaders(input);
  const emptyPages = pages.filter((p) => p.lines.length === 0).map((p) => p.number);
  const groups: { title: string; page: number; body: string[] }[] = [];
  let cover: PdfLine[] = [];

  for (const [index, page] of pages.entries()) {
    if (!page.lines.length) continue;
    const title = pageTitle(page.lines);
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
    } else {
      groups.push({ title: title?.text ?? "Introduction", page: page.number, body });
    }
  }

  const sections = groups
    .filter((g) => g.body.length > 0)
    .map((g, position) => {
      const sourceMarkdown = g.body.join("\n");
      return { position, kind: sectionKind(g.title), title: g.title, page: g.page, sourceMarkdown, sourceHash: sourceHash(g.title, sourceMarkdown) };
    });
  return { cover, sections, emptyPages };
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
