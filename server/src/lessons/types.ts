import { z } from "zod";

export const SECTION_KINDS = [
  "learning-materials",
  "warm-up",
  "short-talk",
  "vocabulary",
  "conversation",
  "reading",
  "grammar",
  "expression",
  "sentence-structure",
  "speaking",
  "discussion",
  "debate",
  "group-activity",
  "extended-learning",
  "other",
] as const;
export type SectionKind = (typeof SECTION_KINDS)[number];

export type ExtractionStatus = "pending" | "done" | "failed";

export const vocabularyItemSchema = z.object({
  term: z.string().trim().min(1),
  meaningZh: z.string().trim().min(1).optional(),
});
export const referenceAnswerSchema = z.object({
  prompt: z.string().trim().min(1).optional(),
  answer: z.string().trim().min(1),
});
/** The fields an LLM extracts from a section's source, and that the user may correct by hand. */
export const sectionContentSchema = z.object({
  prompts: z.array(z.string().trim().min(1)),
  vocabulary: z.array(vocabularyItemSchema),
  referenceAnswers: z.array(referenceAnswerSchema),
});
export type VocabularyItem = z.infer<typeof vocabularyItemSchema>;
export type ReferenceAnswer = z.infer<typeof referenceAnswerSchema>;
export type SectionContent = z.infer<typeof sectionContentSchema>;

export interface StudyGuide {
  taskZh: string;
  lines: { en: string; zh: string }[];
  phrases: { term: string; meaningZh: string; noteZh?: string; example: string; exampleZh: string }[];
  /** `answers` holds one option key per item and never leaves the backend. */
  matching: { items: string[]; options: { key: string; text: string }[]; answers: string[] } | null;
}

export interface Resource {
  kind: "pdf" | "file" | "image" | "video" | "audio" | "link";
  blockId: string;
  name?: string;
  /** Only stored for external links; files hosted by Notion are no longer reachable. */
  url?: string;
  hosted: boolean;
}

export interface Section extends SectionContent {
  id: string;
  lessonId: string;
  position: number;
  kind: SectionKind;
  title: string;
  /** First page of the section in the PDF, 1-based; null when it is not in the PDF. */
  page: number | null;
  sourceMarkdown: string;
  sourceHash: string;
  resources: Resource[];
  extractionStatus: ExtractionStatus;
  /** Null until the live classroom first needs it. */
  study: StudyGuide | null;
  editedByUser: boolean;
  stale: boolean;
}

export type LessonSource = "pdf" | "generated" | "notion";

export interface LessonSummary {
  id: string;
  /** `notion` marks lessons synced before PDF handouts replaced Notion. */
  source: LessonSource;
  title: string;
  level: string | null;
  course: string | null;
  series: string | null;
  unit: number | null;
  totalUnits: number | null;
  topic: string | null;
  addedAt: string;
  stale: boolean;
}

export interface Lesson extends LessonSummary {
  sections: Section[];
  file: { name: string; pages: number } | null;
}
