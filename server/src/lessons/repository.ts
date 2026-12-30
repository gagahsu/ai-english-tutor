import { createHash, randomUUID } from "node:crypto";
import type { Db } from "../db.js";
import type { LessonMeta } from "./title.js";
import type { Lesson, LessonSource, LessonSummary, Section, SectionContent, SectionKind, ExtractionStatus, StudyGuide } from "./types.js";

interface LessonRowDb {
  id: string;
  source: string;
  title: string;
  level: string | null;
  course: string | null;
  series: string | null;
  unit: number | null;
  total_units: number | null;
  topic: string | null;
  last_synced_at: string;
  stale: number;
}

interface SectionRowDb {
  id: string;
  lesson_id: string;
  page: number | null;
  position: number;
  kind: string;
  title: string;
  source_markdown: string;
  source_hash: string;
  prompts: string;
  vocabulary: string;
  reference_answers: string;
  resources: string;
  extraction_status: string;
  study: string | null;
  edited_by_user: number;
  stale: number;
}

const toLessonSummary = (r: LessonRowDb): LessonSummary => ({
  id: r.id,
  source: r.source as LessonSource,
  title: r.title,
  level: r.level,
  course: r.course,
  series: r.series,
  unit: r.unit,
  totalUnits: r.total_units,
  topic: r.topic,
  addedAt: r.last_synced_at,
  stale: r.stale === 1,
});

const toSection = (r: SectionRowDb): Section => ({
  id: r.id,
  lessonId: r.lesson_id,
  position: r.position,
  kind: r.kind as SectionKind,
  title: r.title,
  page: r.page,
  sourceMarkdown: r.source_markdown,
  sourceHash: r.source_hash,
  prompts: JSON.parse(r.prompts),
  vocabulary: JSON.parse(r.vocabulary),
  referenceAnswers: JSON.parse(r.reference_answers),
  resources: JSON.parse(r.resources),
  extractionStatus: r.extraction_status as ExtractionStatus,
  study: r.study ? JSON.parse(r.study) : null,
  editedByUser: r.edited_by_user === 1,
  stale: r.stale === 1,
});

export interface LessonListItem extends LessonSummary {
  hasFile: boolean;
  /** Classes with at least one answer; every lesson can be taken again any time. */
  timesTaken: number;
  lastTakenAt: string | null;
}

export function listLessons(db: Db): LessonListItem[] {
  const rows = db
    .prepare(
      `SELECT l.*, f.lesson_id IS NOT NULL AS has_file, COUNT(s.id) AS times_taken, MAX(s.started_at) AS last_taken_at
       FROM lessons l
       LEFT JOIN lesson_files f ON f.lesson_id = l.id
       LEFT JOIN sessions s ON s.lesson_id = l.id
         AND EXISTS (SELECT 1 FROM turns t WHERE t.session_id = s.id AND t.role = 'student')
       GROUP BY l.id
       ORDER BY l.stale, l.last_synced_at DESC, l.level, l.course, l.series, l.unit, l.title`,
    )
    .all() as (LessonRowDb & { has_file: number; times_taken: number; last_taken_at: string | null })[];
  return rows.map((r) => ({
    ...toLessonSummary(r),
    hasFile: r.has_file === 1,
    timesTaken: r.times_taken,
    lastTakenAt: r.last_taken_at,
  }));
}

export function getLesson(db: Db, id: string): Lesson | null {
  const row = db.prepare("SELECT * FROM lessons WHERE id = ?").get(id) as LessonRowDb | undefined;
  if (!row) return null;
  const sections = db
    .prepare("SELECT * FROM sections WHERE lesson_id = ? ORDER BY stale, position")
    .all(id) as SectionRowDb[];
  const file = db.prepare("SELECT name, pages FROM lesson_files WHERE lesson_id = ?").get(id) as Lesson["file"] | undefined;
  return { ...toLessonSummary(row), sections: sections.map(toSection), file: file ?? null };
}

/** The lesson made from exactly this file, if any. */
export function findLessonByFile(db: Db, sha256: string): string | null {
  const row = db.prepare("SELECT lesson_id FROM lesson_files WHERE sha256 = ?").get(sha256) as { lesson_id: string } | undefined;
  return row?.lesson_id ?? null;
}

export function getLessonFile(db: Db, lessonId: string): { name: string; data: Buffer } | null {
  const row = db.prepare("SELECT name, data FROM lesson_files WHERE lesson_id = ?").get(lessonId) as
    | { name: string; data: Buffer }
    | undefined;
  return row ?? null;
}

export function getSection(db: Db, lessonId: string, sectionId: string): Section | null {
  const row = db.prepare("SELECT * FROM sections WHERE id = ? AND lesson_id = ?").get(sectionId, lessonId) as
    | SectionRowDb
    | undefined;
  return row ? toSection(row) : null;
}

export interface NewSection {
  kind: SectionKind;
  title: string;
  page: number | null;
  sourceMarkdown: string;
  sourceHash: string;
  /** Null when the LLM still has to extract the questions from the source. */
  content: SectionContent | null;
}

export interface NewLesson {
  source: LessonSource;
  meta: LessonMeta;
  topic: string | null;
  sections: NewSection[];
  file: { name: string; data: Buffer; pages: number } | null;
  addedAt: string;
}

/** Stores a lesson with its sections and PDF, all or nothing. */
export function saveLesson(db: Db, input: NewLesson): string {
  return db.transaction(() => {
    const id = randomUUID();
    db.prepare(
      `INSERT INTO lessons (id, source, title, level, course, series, unit, total_units, topic, last_synced_at)
       VALUES (@id, @source, @title, @level, @course, @series, @unit, @totalUnits, @topic, @addedAt)`,
    ).run({ id, source: input.source, ...input.meta, topic: input.topic, addedAt: input.addedAt });
    const insert = db.prepare(
      `INSERT INTO sections (id, lesson_id, position, kind, title, page, source_markdown, source_hash,
                             prompts, vocabulary, reference_answers, extraction_status)
       VALUES (@id, @lessonId, @position, @kind, @title, @page, @sourceMarkdown, @sourceHash,
               @prompts, @vocabulary, @referenceAnswers, @status)`,
    );
    input.sections.forEach(({ content, ...s }, position) =>
      insert.run({
        kind: s.kind,
        title: s.title,
        page: s.page,
        sourceMarkdown: s.sourceMarkdown,
        sourceHash: s.sourceHash,
        id: randomUUID(),
        lessonId: id,
        position,
        prompts: JSON.stringify(content?.prompts ?? []),
        vocabulary: JSON.stringify(content?.vocabulary ?? []),
        referenceAnswers: JSON.stringify(content?.referenceAnswers ?? []),
        status: content ? "done" : "pending",
      }),
    );
    if (input.file) {
      const hash = createHash("sha256").update(input.file.data).digest("hex");
      db.prepare("INSERT INTO lesson_files (lesson_id, name, sha256, pages, data) VALUES (?, ?, ?, ?, ?)").run(
        id,
        input.file.name,
        hash,
        input.file.pages,
        input.file.data,
      );
    }
    return id;
  })();
}

export function renameLesson(db: Db, id: string, title: string): boolean {
  return db.prepare("UPDATE lessons SET title = ? WHERE id = ?").run(title, id).changes > 0;
}

/** Deletes a lesson with its PDF, sections and every class taken with it. */
export function deleteLesson(db: Db, id: string): boolean {
  return db.transaction(() => {
    db.prepare("DELETE FROM sessions WHERE lesson_id = ?").run(id);
    return db.prepare("DELETE FROM lessons WHERE id = ?").run(id).changes > 0;
  })();
}

/** Stores a manual correction (FR-02); extraction never overwrites it. */
export function updateSectionContent(db: Db, lessonId: string, sectionId: string, content: SectionContent): Section | null {
  const result = db
    .prepare(
      `UPDATE sections SET prompts = ?, vocabulary = ?, reference_answers = ?,
         edited_by_user = 1, extraction_status = 'done'
       WHERE id = ? AND lesson_id = ?`,
    )
    .run(
      JSON.stringify(content.prompts),
      JSON.stringify(content.vocabulary),
      JSON.stringify(content.referenceAnswers),
      sectionId,
      lessonId,
    );
  return result.changes ? getSection(db, lessonId, sectionId) : null;
}

/**
 * Stores an LLM extraction result (or its failure) for the section source it was made from.
 * Does nothing if the section no longer has that source.
 */
/** Adds to a section's source without touching its hash, which identifies the text of the original file. */
export function saveSource(db: Db, sectionId: string, sourceMarkdown: string): void {
  db.prepare("UPDATE sections SET source_markdown = ? WHERE id = ?").run(sourceMarkdown, sectionId);
}

export function saveExtraction(db: Db, sectionId: string, sourceHash: string, content: SectionContent | null): boolean {
  const result = content
    ? db
        .prepare(
          `UPDATE sections SET prompts = ?, vocabulary = ?, reference_answers = ?,
             edited_by_user = 0, extraction_status = 'done'
           WHERE id = ? AND source_hash = ?`,
        )
        .run(
          JSON.stringify(content.prompts),
          JSON.stringify(content.vocabulary),
          JSON.stringify(content.referenceAnswers),
          sectionId,
          sourceHash,
        )
    : db
        .prepare("UPDATE sections SET extraction_status = 'failed' WHERE id = ? AND source_hash = ?")
        .run(sectionId, sourceHash);
  return result.changes > 0;
}

export function saveStudy(db: Db, sectionId: string, study: StudyGuide): void {
  db.prepare("UPDATE sections SET study = ? WHERE id = ?").run(JSON.stringify(study), sectionId);
}
