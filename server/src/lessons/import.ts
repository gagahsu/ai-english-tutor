import { createHash } from "node:crypto";
import type { Db } from "../db.js";
import { AppError } from "../errors.js";
import { readPdf } from "../pdf/read.js";
import { WARM_UP_PROMPTS } from "./extract.js";
import { findLessonByFile, getLesson, saveLesson, type NewSection } from "./repository.js";
import { buildSections, sourceHash } from "./sections.js";
import { lessonMeta } from "./title.js";
import type { Lesson } from "./types.js";

export const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export interface ImportResult {
  lesson: Lesson;
  /** The same file was imported before; that lesson is returned and nothing is added. */
  duplicate: boolean;
  warnings: string[];
}

/** Stores a PDF handout as a lesson. Questions are extracted later, before the first class. */
export async function importPdf(db: Db, input: { fileName: string; data: Buffer }, now = () => new Date()): Promise<ImportResult> {
  const known = () => {
    const id = findLessonByFile(db, sha256(input.data));
    return id ? { lesson: getLesson(db, id)!, duplicate: true, warnings: [] } : null;
  };
  const existing = known();
  if (existing) return existing;

  const pages = await readPdf(input.data);
  if (pages.every((p) => p.lines.length === 0)) {
    throw new AppError(422, "PDF_NO_TEXT", "這份 PDF 沒有可讀取的文字（可能是掃描檔或圖片），目前無法用來上課。");
  }
  const { cover, sections, emptyPages } = buildSections(pages);
  if (!sections.length) throw new AppError(422, "PDF_NO_CONTENT", "這份 PDF 只有標題，找不到可以上課的內容。");

  const built: NewSection[] = sections.map((s) => ({ ...s, content: null }));
  // Real classes open with small talk that the handout does not print.
  if (!sections.some((s) => s.kind === "warm-up")) built.unshift(warmUpSection());

  // Reading the PDF is async, so the same file may have been stored by a second request meanwhile.
  const raced = known();
  if (raced) return raced;
  const id = saveLesson(db, {
    source: "pdf",
    meta: lessonMeta(input.fileName, cover),
    topic: null,
    sections: built,
    file: { name: input.fileName, data: input.data, pages: pages.length },
    addedAt: now().toISOString(),
  });
  return {
    lesson: getLesson(db, id)!,
    duplicate: false,
    warnings: emptyPages.length ? [`第 ${emptyPages.join("、")} 頁沒有可讀取的文字（可能是圖片），老師看不到這幾頁的內容。`] : [],
  };
}

export function warmUpSection(): NewSection {
  return {
    kind: "warm-up",
    title: "Warm-up",
    page: null,
    sourceMarkdown: "",
    sourceHash: sourceHash("Warm-up", ""),
    content: { prompts: WARM_UP_PROMPTS, vocabulary: [], referenceAnswers: [] },
  };
}
