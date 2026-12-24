export interface ParsedTitle {
  title: string;
  level: string;
  course: string;
  series: string | null;
  unit: number;
  totalUnits: number;
}

const TITLE_RE = /^([ABC][12])\s*(.+?)\s*(\d+)\s*\/\s*(\d+)$/i;
// A trailing single-letter series either follows whitespace ("Business English c")
// or sits directly after a non-ASCII character ("基礎會話c").
const SERIES_RE = /^(.*?)(?:\s+|(?<=[^\x00-\x7F]))([a-z])$/i;

/** Parses lesson titles like "A2 基礎會話c 3/10"; returns null for rows that are not lessons (e.g. "Template"). */
export function parseLessonTitle(raw: string): ParsedTitle | null {
  const title = raw.replace(/\s+/g, " ").trim();
  const m = TITLE_RE.exec(title);
  if (!m) return null;
  const [, level, rest, unit, total] = m as unknown as [string, string, string, string, string];
  const unitNo = Number(unit);
  const totalUnits = Number(total);
  if (unitNo < 1 || unitNo > totalUnits) return null;

  const s = SERIES_RE.exec(rest);
  const course = (s ? s[1]! : rest).trim();
  if (!course) return null;
  return {
    title,
    level: level.toUpperCase(),
    course,
    series: s ? s[2]!.toLowerCase() : null,
    unit: unitNo,
    totalUnits,
  };
}

export interface LessonMeta {
  title: string;
  level: string | null;
  course: string | null;
  series: string | null;
  unit: number | null;
  totalUnits: number | null;
}

// "主修會話A2d第2堂" on a cover.
const COVER_RE = /([\u4e00-\u9fff]{2,8})?\s*([ABC][12])\s*([a-z])?\s*第\s*(\d+)\s*堂/i;

/** Names an imported handout from its file name and cover page; every part except the title may be missing. */
export function lessonMeta(fileName: string, cover: { text: string; size: number }[]): LessonMeta {
  const base = fileName.replace(/\.pdf$/i, "").replace(/\s+/g, " ").trim();
  const parsed = parseLessonTitle(base);
  if (parsed) return parsed;

  const code = COVER_RE.exec(cover.map((l) => l.text).join("\n"));
  const names = cover.filter((l) => !COVER_RE.test(l.text) && /\p{L}/u.test(l.text)).sort((a, b) => b.size - a.size);
  const name = names.slice(0, 2).map((l) => l.text).join(" ");
  const label = code ? code[0].replace(/\s+/g, " ").trim() : "";
  return {
    title: ([label, name].filter(Boolean).join(" ") || base || "未命名教材").slice(0, 120),
    level: code?.[2]?.toUpperCase() ?? null,
    course: code?.[1] ?? null,
    series: code?.[3]?.toLowerCase() ?? null,
    unit: code ? Number(code[4]) : null,
    totalUnits: null,
  };
}
