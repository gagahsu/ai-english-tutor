import type { LessonListItem } from "./repository.js";
import type { Lesson, LessonSummary, Resource } from "./types.js";

// Student-facing projections (SRS §6.4). Anything not copied here explicitly — notably
// sourceMarkdown and referenceAnswers — never leaves the backend through these views.

export function toStudentLessonSummary(l: LessonSummary) {
  return {
    id: l.id,
    title: l.title,
    source: l.source,
    level: l.level,
    course: l.course,
    series: l.series,
    unit: l.unit,
    totalUnits: l.totalUnits,
    stale: l.stale,
    addedAt: l.addedAt,
  };
}

export function toStudentLessonListItem(l: LessonListItem) {
  return { ...toStudentLessonSummary(l), hasFile: l.hasFile, timesTaken: l.timesTaken, lastTakenAt: l.lastTakenAt };
}

export function toStudentLesson(l: Lesson) {
  return {
    ...toStudentLessonSummary(l),
    file: l.file,
    sections: l.sections
      .filter((s) => !s.stale)
      .map((s) => ({
        id: s.id,
        kind: s.kind,
        title: s.title,
        page: s.page,
        prompts: s.prompts,
        vocabulary: s.vocabulary.map((v) => ({ term: v.term, meaningZh: v.meaningZh })),
        resources: s.resources.map(toStudentResource),
        // Lets the client know whether to call POST /api/lessons/:id/extract before class.
        extractionStatus: s.extractionStatus,
      })),
  };
}

function toStudentResource(r: Resource) {
  return {
    kind: r.kind,
    name: r.name,
    url: r.hosted ? undefined : r.url,
  };
}
