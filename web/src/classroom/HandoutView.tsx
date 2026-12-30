import { useEffect, useState } from "react";
import { pdfUrl, type Lesson } from "../api";

/** The PDF, turned to `target`; the student can look at another page until the class moves on. */
export function HandoutView({ lesson, target }: { lesson: Lesson; target: number | null | undefined }) {
  // Sections that are not in the PDF (small talk) keep the page that is open.
  const [page, setPage] = useState(target ?? 1);
  useEffect(() => {
    if (target) setPage(target);
  }, [target]);
  const starts = lesson.sections.filter((s) => s.page && s.page > 1);
  return (
    <>
      <div className="handout-bar">
        <label>
          跳到
          <select value={page} onChange={(e) => setPage(Number(e.target.value))}>
            <option value={1}>封面</option>
            {starts.map((s) => (
              <option key={s.id} value={s.page!}>
                {s.title}
              </option>
            ))}
            {page > 1 && !starts.some((s) => s.page === page) && <option value={page}>第 {page} 頁</option>}
          </select>
        </label>
        <a href={pdfUrl(lesson.id)} target="_blank" rel="noopener noreferrer">
          在新分頁開啟
        </a>
      </div>
      {/* PDF viewers ignore a changed #page, so each jump loads a new frame. */}
      <iframe key={page} src={pdfUrl(lesson.id, page)} title={`${lesson.title} 講義`} />
    </>
  );
}
