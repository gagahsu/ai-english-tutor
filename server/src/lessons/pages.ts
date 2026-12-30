import type { Db } from "../db.js";
import { readPdf, type PdfPage } from "../pdf/read.js";
import { getLessonFile } from "./repository.js";
import type { Lesson } from "./types.js";

// Lessons never change after import, so the page text of the last few is worth keeping.
const cache = new Map<string, Promise<PageText[]>>();
const MAX_CACHED = 5;

export interface PageText {
  number: number;
  text: string;
}

const ANSWER_KEY = /^(answer keys?|answers|解答|參考答案|答案)$/i;

export const toPageText = (pages: PdfPage[]): PageText[] => {
  const end = pages.findIndex((p) => p.lines.some((l) => ANSWER_KEY.test(l.text.trim())));
  return (end < 0 ? pages : pages.slice(0, end)).map((p) => ({ number: p.number, text: p.lines.map((l) => l.text).join("\n") }));
};

/** The PDF page the current question is on, so the handout follows the class; null when unknown. */
export async function questionPage(db: Db, lesson: Lesson, sectionId: string | null, questionIndex: number): Promise<number | null> {
  const section = lesson.sections.find((s) => s.id === sectionId);
  if (!section?.page || !lesson.file) return section?.page ?? null;
  let pages = cache.get(lesson.id);
  if (!pages) {
    const file = getLessonFile(db, lesson.id);
    pages = file ? readPdf(file.data).then(toPageText, () => []) : Promise.resolve([]);
    cache.set(lesson.id, pages);
    if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
  }
  const later = lesson.sections.map((s) => s.page).filter((p): p is number => !!p && p > section.page!);
  const last = later.length ? Math.min(...later) - 1 : Infinity;
  const own = (await pages).filter((p) => p.number >= section.page! && p.number <= last);
  return findPage(own, section.prompts[questionIndex]) ?? section.page;
}

const words = (s: string) => new Set(s.toLowerCase().match(/[a-z']{3,}/g) ?? []);
const MIN_OVERLAP = 0.6;

export function findPage(pages: PageText[], prompt: string | undefined): number | null {
  if (!prompt || pages.length < 2) return null;
  const blank = /\bblank (\d+)/i.exec(prompt);
  if (blank) {
    let seen = 0;
    for (const p of pages) {
      seen += p.text.match(/_{2,}/g)?.length ?? 0;
      if (seen >= Number(blank[1])) return p.number;
    }
  }
  const own = words(prompt);
  let best = { page: null as number | null, score: MIN_OVERLAP };
  for (const p of pages) {
    const there = words(p.text);
    const score = own.size ? [...own].filter((w) => there.has(w)).length / own.size : 0;
    if (score > best.score) best = { page: p.number, score };
  }
  return best.page;
}
