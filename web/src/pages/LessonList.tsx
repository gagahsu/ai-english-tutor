import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ApiError, pdfUrl, type LessonListItem, type ServiceStatus, type SessionListItem, type Settings } from "../api";
import { formatDate } from "../classroom/Classroom";
import { useDeps } from "../deps";

const LEVELS: Settings["studentLevel"][] = ["A1", "A2", "B1", "B2", "C1", "C2"];
const messageOf = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);
const lessonHref = (id: string) => `#/lessons/${encodeURIComponent(id)}`;

export function LessonList() {
  const { api } = useDeps();
  const [lessons, setLessons] = useState<LessonListItem[] | null>(null);
  const [recent, setRecent] = useState<SessionListItem[]>([]);
  const [llm, setLlm] = useState<ServiceStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setLessons(await api.listLessons());
    } catch (err) {
      setError(messageOf(err, "無法載入課程列表。"));
    }
    api.listSessions().then((s) => setRecent(s.filter((x) => x.answers > 0).slice(0, 5)), () => setRecent([]));
  }, [api]);

  useEffect(() => {
    void load();
    api.llmStatus().then(setLlm, () => setLlm(null));
  }, [api, load]);

  async function change(action: () => Promise<unknown>, failure: string) {
    setError(null);
    try {
      await action();
      await load();
    } catch (err) {
      setError(messageOf(err, failure));
    }
  }

  function rename(l: LessonListItem) {
    const title = window.prompt("課程名稱", l.title)?.trim();
    if (title && title !== l.title) void change(() => api.renameLesson(l.id, title), "無法重新命名。");
  }

  function remove(l: LessonListItem) {
    const taken = l.timesTaken ? `和 ${l.timesTaken} 次上課紀錄` : "";
    if (window.confirm(`要刪除「${l.title}」嗎？教材${taken}都會刪除，無法復原。`)) {
      void change(() => api.deleteLesson(l.id), "無法刪除這堂課。");
    }
  }

  return (
    <main className="page">
      <header className="page-header">
        <h1>AI 英文家教</h1>
        <a href="#/settings">設定與裝置檢查</a>
      </header>

      <section className="services" aria-label="服務狀態">
        <ServiceLine label="AI 老師" status={llm} okText={llm?.model ? `已設定（${llm.model}）` : "已設定"} />
      </section>

      <div className="add-lesson">
        <ImportCard onAdded={load} />
        <GenerateCard onAdded={load} disabled={llm?.configured === false} />
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      {recent.length > 0 && (
        <section aria-label="最近的練習">
          <h2>最近的練習</h2>
          <ul className="history">
            {recent.map((r) => (
              <li key={r.id}>
                <a href={r.state === "active" && !r.hasSummary ? lessonHref(r.lessonId) : `#/sessions/${encodeURIComponent(r.id)}`}>{r.lessonTitle}</a>
                <span className="hint">
                  {formatDate(r.startedAt)}・回答 {r.answers} 次・{r.hasSummary ? "看課後摘要" : r.state === "active" ? "可繼續上課" : "未產生摘要"}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section aria-label="課程">
        <h2>我的教材</h2>
        {lessons === null ? (
          <p>載入中…</p>
        ) : lessons.length === 0 ? (
          <p className="hint">還沒有教材。匯入一份 PDF，或讓 AI 幫你做一份。</p>
        ) : (
          <ul className="lesson-list">
            {lessons.map((l) => (
              <li key={l.id}>
                <div className="info">
                  <a className="title" href={lessonHref(l.id)}>
                    {l.title}
                  </a>
                  <span className="hint">
                    {l.source === "generated" ? "AI 製作" : l.source === "pdf" ? "匯入的 PDF" : "舊的 Notion 課程"}・
                    {l.timesTaken ? `上過 ${l.timesTaken} 次，最近 ${formatDate(l.lastTakenAt!)}` : "還沒上過"}
                  </span>
                </div>
                <div className="row">
                  <a className="button" href={lessonHref(l.id)}>
                    {l.timesTaken ? "再上一次" : "上課"}
                  </a>
                  {l.hasFile && (
                    <a className="button" href={pdfUrl(l.id)} target="_blank" rel="noopener noreferrer">
                      PDF
                    </a>
                  )}
                  <button type="button" onClick={() => rename(l)} aria-label={`重新命名 ${l.title}`}>
                    改名
                  </button>
                  <button type="button" onClick={() => remove(l)} aria-label={`刪除 ${l.title}`}>
                    刪除
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}

/** Imports one or more PDFs, one lesson each; a file that fails does not stop the others. */
function ImportCard({ onAdded }: { onAdded: () => Promise<void> }) {
  const { api } = useDeps();
  const [progress, setProgress] = useState<string | null>(null);
  const [results, setResults] = useState<{ file: string; text: string; ok: boolean }[]>([]);

  async function importFiles(files: File[]) {
    setResults([]);
    for (const [i, file] of files.entries()) {
      setProgress(`匯入中（${i + 1}/${files.length}）…`);
      let result: { text: string; ok: boolean };
      try {
        const { lesson, duplicate, warnings } = await api.importPdf(file);
        result = { ok: true, text: [duplicate ? `之前匯入過了：「${lesson.title}」。` : `已加入「${lesson.title}」。`, ...warnings].join("") };
      } catch (err) {
        result = { ok: false, text: messageOf(err, "匯入失敗。") };
      }
      setResults((r) => [...r, { file: file.name, ...result }]);
    }
    setProgress(null);
    await onAdded();
  }

  return (
    <section className="panel" aria-label="匯入 PDF">
      <h2>匯入 PDF 教材</h2>
      <p className="hint">一份 PDF 就是一堂課，可以一次選很多份。</p>
      <label>
        選擇 PDF
        <input
          type="file"
          accept="application/pdf,.pdf"
          multiple
          disabled={progress !== null}
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.target.value = ""; // choosing the same file again must fire a change
            if (files.length) void importFiles(files);
          }}
        />
      </label>
      {progress && <p role="status">{progress}</p>}
      {results.length > 0 && (
        <ul className="summary-list" aria-label="匯入結果">
          {results.map((r, i) => (
            <li key={i} className={r.ok ? undefined : "error"}>
              {r.file}：{r.text}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function GenerateCard({ onAdded, disabled }: { onAdded: () => Promise<void>; disabled: boolean }) {
  const { api } = useDeps();
  const [topic, setTopic] = useState("");
  const [notes, setNotes] = useState("");
  const [level, setLevel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ id: string; title: string } | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setCreated(null);
    try {
      const lesson = await api.generateLesson({ topic: topic.trim(), level: level || undefined, notes: notes.trim() || undefined });
      setCreated(lesson);
      setTopic("");
      setNotes("");
      await onAdded();
    } catch (err) {
      setError(messageOf(err, "無法製作教材。"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="panel" aria-label="製作教材" onSubmit={submit}>
      <h2>讓 AI 做一份教材</h2>
      <label>
        主題
        <input type="text" value={topic} maxLength={200} onChange={(e) => setTopic(e.target.value)} placeholder="例如：第一次露營" />
      </label>
      <label>
        特別想練習的（可不填）
        <input type="text" value={notes} maxLength={1000} onChange={(e) => setNotes(e.target.value)} placeholder="例如：過去式、訂位會用到的字" />
      </label>
      <label>
        程度
        <select value={level} onChange={(e) => setLevel(e.target.value)}>
          <option value="">依照設定</option>
          {LEVELS.map((l) => (
            <option key={l}>{l}</option>
          ))}
        </select>
      </label>
      <button type="submit" className="primary" disabled={busy || disabled || !topic.trim()}>
        {busy ? "製作中，請稍候…" : "製作 PDF 教材"}
      </button>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {created && (
        <p role="status">
          做好了：<a href={lessonHref(created.id)}>{created.title}</a>
        </p>
      )}
    </form>
  );
}

function ServiceLine({ label, status, okText }: { label: string; status: ServiceStatus | null; okText: string }) {
  if (!status) return <p>{label}：檢查中…</p>;
  const ok = status.configured && status.ok !== false;
  return (
    <p className={ok ? "ok" : "warn"}>
      {label}：{ok ? okText : (status.error?.message ?? "尚未設定")}
    </p>
  );
}
