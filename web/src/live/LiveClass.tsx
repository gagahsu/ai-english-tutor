import { useEffect, useRef, useState } from "react";
import type { Lesson, MatchResult, Session, StudyGuide } from "../api";
import { HandoutView } from "../classroom/HandoutView";
import { SummaryView } from "../components/SummaryView";
import type { Panel, SpokenExchange, TeacherState } from "./teacher";
import { useLiveClass, type GuideState, type LiveClassState, type LiveMode } from "./useLiveClass";

const STATE_TEXT: Record<TeacherState, string> = {
  connecting: "連線中…",
  speaking: "老師說話中",
  listening: "換你說，老師在聽",
  hearing: "正在聽你說…",
  thinking: "老師思考中…",
  reconnecting: "重新連線中…",
  stopped: "已停止",
};
const PANELS: [Panel, string][] = [
  ["handout", "講義"],
  ["translation", "中英對照"],
  ["phrases", "片語"],
  ["matching", "配對"],
];
type Tab = "material" | "chat";

export interface LiveClassProps {
  lesson: Lesson;
  session: Session;
  mode: LiveMode;
  rate: number;
  handsFreeReady: boolean;
  onAgain: () => void;
}

export function LiveClass({ lesson, session, mode, rate, handsFreeReady, onAgain }: LiveClassProps) {
  const c = useLiveClass(lesson, session, mode, rate);
  const [tab, setTab] = useState<Tab>("chat");
  const over = !!c.summary || c.ending !== "no";
  const sectionId = c.position?.sectionId ?? session.sectionId;
  const guide = sectionId ? c.guides[sectionId] : undefined;

  return (
    <div className="classroom live">
      <header className="classroom-header">
        <a href="#/" className="back">
          ← 課程列表
        </a>
        <h1>{lesson.title}</h1>
        <span className="status" data-status={over ? "ended" : c.failure ? "NETWORK_ERROR" : c.state} role="status">
          {over ? "課程結束" : c.failure ? "語音中斷" : STATE_TEXT[c.state]}
        </span>
        {!over && (
          <button type="button" onClick={() => void c.finish()}>
            結束課程
          </button>
        )}
      </header>

      {!over && (
        <nav className="tabs" aria-label="切換區塊">
          {(
            [
              ["chat", "對話"],
              ["material", "教材"],
            ] as const
          ).map(([key, label]) => (
            <button key={key} type="button" aria-pressed={tab === key} onClick={() => setTab(key)}>
              {label}
            </button>
          ))}
        </nav>
      )}

      {over ? (
        <Ending c={c} onAgain={onAgain} />
      ) : (
        <div className="live-grid" data-tab={tab}>
          <section className="live-material" aria-label="教材">
            <SectionStrip lesson={lesson} current={sectionId} onPick={(id) => void c.goTo(id)} disabled={!!c.failure || c.state === "connecting" || c.state === "reconnecting"} />
            <Material c={c} lesson={lesson} sectionId={sectionId} guide={guide} />
          </section>
          <Talk c={c} handsFreeReady={handsFreeReady} />
        </div>
      )}
      {!over && <MicBar c={c} />}
    </div>
  );
}

function SectionStrip({ lesson, current, onPick, disabled }: { lesson: Lesson; current: string | null; onPick: (id: string) => void; disabled: boolean }) {
  const sections = lesson.sections.filter((s) => s.kind !== "learning-materials");
  return (
    <ol className="section-strip" aria-label="小節">
      {sections.map((s) => (
        <li key={s.id}>
          <button type="button" aria-current={s.id === current ? "step" : undefined} disabled={disabled || s.id === current} onClick={() => onPick(s.id)}>
            {s.title}
          </button>
        </li>
      ))}
    </ol>
  );
}

function Material({ c, lesson, sectionId, guide }: { c: LiveClassState; lesson: Lesson; sectionId: string | null; guide: GuideState | undefined }) {
  const ready = guide && typeof guide === "object" && !("failed" in guide) ? guide : null;
  const warmUp = lesson.sections.find((s) => s.id === sectionId)?.kind === "warm-up";
  const available = (p: Panel) =>
    p === "handout" ? !!lesson.file : p === "matching" ? !!ready?.matching : p === "phrases" ? !ready || ready.phrases.length > 0 : !ready || ready.lines.length > 0;
  const tabs = PANELS.filter(([p]) => available(p) && (p === "handout" || !warmUp));
  const shown = tabs.some(([p]) => p === c.panel) ? c.panel : tabs[0]?.[0];
  return (
    <>
      <div className="task">
        <p>{ready ? ready.taskZh : guide === "loading" ? "正在整理這個小節的說明和中英對照…" : ""}</p>
        {guide && typeof guide === "object" && "failed" in guide && (
          <p className="hint">
            {guide.failed}{" "}
            <button type="button" className="link" onClick={() => void c.loadGuide(sectionId!)}>
              再試一次
            </button>
          </p>
        )}
        {c.position?.question && (
          <p className="question">
            {c.position.questionCount > 0 && (
              <span className="count">
                第 {c.position.questionIndex + 1} 題，共 {c.position.questionCount} 題
              </span>
            )}
            <span lang="en">{c.position.question}</span>
          </p>
        )}
      </div>
      {tabs.length > 1 && (
        <div className="panel-tabs" role="tablist" aria-label="教材顯示">
          {tabs.map(([p, label]) => (
            <button key={p} type="button" role="tab" aria-selected={shown === p} onClick={() => c.setPanel(p)}>
              {label}
            </button>
          ))}
        </div>
      )}
      <div className="panel-body">
        {shown === "handout" && <HandoutView lesson={lesson} target={c.position?.page ?? null} />}
        {shown && shown !== "handout" && !ready && <p className="hint">{guide === "loading" || !guide ? "整理中，課可以先上。" : "這個小節還沒有對照內容。"}</p>}
        {shown === "translation" && ready && <Translation key={sectionId} guide={ready} />}
        {shown === "phrases" && ready && <Phrases guide={ready} />}
        {shown === "matching" && ready?.matching && sectionId && (
          <Matching key={sectionId} matching={ready.matching} onSubmit={(picks) => c.grade(sectionId, picks)} />
        )}
      </div>
    </>
  );
}

function Translation({ guide }: { guide: StudyGuide }) {
  const [zh, setZh] = useState(true);
  return (
    <>
      <button type="button" className="small" aria-pressed={!zh} onClick={() => setZh(!zh)}>
        {zh ? "遮住中文" : "顯示中文"}
      </button>
      <ol className="lines">
        {guide.lines.map((l, i) => (
          <li key={i}>
            <p lang="en">{l.en}</p>
            {zh && <p className="zh">{l.zh}</p>}
          </li>
        ))}
      </ol>
    </>
  );
}

function Phrases({ guide }: { guide: StudyGuide }) {
  return (
    <ul className="phrase-cards">
      {guide.phrases.map((p) => (
        <li key={p.term}>
          <h3>
            <span lang="en">{p.term}</span> <span className="zh">{p.meaningZh}</span>
          </h3>
          {p.noteZh && <p className="zh">{p.noteZh}</p>}
          <p lang="en">{p.example}</p>
          <p className="zh">{p.exampleZh}</p>
        </li>
      ))}
    </ul>
  );
}

function Matching({ matching, onSubmit }: { matching: NonNullable<StudyGuide["matching"]>; onSubmit: (picks: (string | null)[]) => Promise<MatchResult> }) {
  const [picks, setPicks] = useState<(string | null)[]>(() => matching.items.map(() => null));
  const [result, setResult] = useState<MatchResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  async function submit() {
    setBusy(true);
    setError(false);
    try {
      setResult(await onSubmit(picks));
    } catch {
      setError(true);
    }
    setBusy(false);
  }
  return (
    <div className="matching">
      <ul className="options">
        {matching.options.map((o) => (
          <li key={o.key}>
            <strong>{o.key}</strong> <span lang="en">{o.text}</span>
          </li>
        ))}
      </ul>
      <ol className="lines">
        {matching.items.map((item, i) => {
          const r = result?.results[i];
          return (
            <li key={i} data-result={r ? (r.correct ? "right" : "wrong") : undefined}>
              <label>
                <span lang="en">{item}</span>
                <select value={picks[i] ?? ""} disabled={!!result} onChange={(e) => setPicks(picks.with(i, e.target.value || null))}>
                  <option value="">選一個</option>
                  {matching.options.map((o) => (
                    <option key={o.key} value={o.key}>
                      {o.key}
                    </option>
                  ))}
                </select>
              </label>
              {r && <span className={r.correct ? "ok" : "error"}>{r.correct ? "答對" : `正確是 ${r.answer}`}</span>}
            </li>
          );
        })}
      </ol>
      {error && (
        <p className="error" role="alert">
          沒有送出成功，請再按一次。
        </p>
      )}
      {result ? (
        <p>
          答對 {result.score} 題，共 {result.total} 題。{" "}
          <button
            type="button"
            className="small"
            onClick={() => {
              setResult(null);
              setPicks(matching.items.map(() => null));
            }}
          >
            再做一次
          </button>
        </p>
      ) : (
        <button type="button" className="primary" disabled={busy || picks.some((p) => !p)} onClick={() => void submit()}>
          {busy ? "對答案中…" : "對答案"}
        </button>
      )}
    </div>
  );
}

function Talk({ c, handsFreeReady }: { c: LiveClassState; handsFreeReady: boolean }) {
  const end = useRef<HTMLDivElement>(null);
  const last = c.exchanges.at(-1);
  const grown = `${c.exchanges.length}-${last?.student?.length ?? 0}-${last?.teacher?.length ?? 0}-${last?.corrections.length ?? 0}`;
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "nearest" });
  }, [grown]);
  return (
    <section className="live-talk" aria-label="對話">
      {c.failure && (
        <div className="notice" role="alert">
          <p>{c.failure}</p>
          <div className="row">
            <button type="button" className="primary" onClick={() => c.restart(c.mode)}>
              重新連線
            </button>
            {c.mode === "live" && handsFreeReady && (
              <button type="button" onClick={() => c.restart("hands-free")}>
                改用備援語音接著上
              </button>
            )}
          </div>
        </div>
      )}
      {c.notice && (
        <p className="notice" role="status">
          {c.notice}{" "}
          <button type="button" className="link" onClick={c.clearNotice}>
            知道了
          </button>
        </p>
      )}
      <ol className="chat-log">
        {c.exchanges.map((e) => (
          <Exchange key={e.id} e={e} onEdit={c.editStudent} />
        ))}
      </ol>
      <div ref={end} className="log-end" />
    </section>
  );
}

/** What the student said, as written down. Correcting it is optional: speech recognition mishears. */
function Spoken({ text, rough, onSave }: { text: string; rough: boolean; onSave: (text: string) => Promise<boolean> }) {
  const [draft, setDraft] = useState<string | null>(null);
  if (draft === null) {
    return (
      <li className="msg student">
        <p>{text}</p>
        {rough && <span className="hint">逐字字幕沒收到，這是大意。</span>}{" "}
        <button type="button" className="link fix" onClick={() => setDraft(text)}>
          字幕聽錯了？
        </button>
      </li>
    );
  }
  return (
    <li className="msg student editing">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          const value = draft.trim();
          if (value && (value === text || (await onSave(value)))) setDraft(null);
        }}
      >
        <textarea aria-label="你實際說的話" rows={2} autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} />
        <div className="row">
          <button type="submit" className="primary" disabled={!draft.trim()}>
            存好
          </button>
          <button type="button" onClick={() => setDraft(null)}>
            取消
          </button>
        </div>
      </form>
    </li>
  );
}

function Exchange({ e, onEdit }: { e: SpokenExchange; onEdit: (id: string, text: string) => Promise<boolean> }) {
  return (
    <>
      {e.student && <Spoken text={e.student} rough={!!e.rough} onSave={(text) => onEdit(e.id, text)} />}
      {(e.corrections.length > 0 || e.phrase) && (
        <li className="card">
          {e.corrections.map((x, i) => (
            <div key={i}>
              {x.kind === "pronunciation" ? (
                <p className="say">
                  <span className="hint">發音</span> <strong lang="en">{x.original}</strong> <span lang="en">[{x.better}]</span>
                </p>
              ) : (
                <>
                  <p className="from" lang="en">
                    {x.original}
                  </p>
                  <p className="to" lang="en">
                    {x.better}
                  </p>
                </>
              )}
              {x.reasonZh && <p className="zh">{x.reasonZh}</p>}
            </div>
          ))}
          {e.phrase && (
            <div>
              <p className="to" lang="en">
                {e.phrase.english}
              </p>
              {e.phrase.meaningZh && <p className="zh">{e.phrase.meaningZh}</p>}
            </div>
          )}
        </li>
      )}
      {e.teacher && (
        <li className="msg teacher">
          <p>{e.teacher}</p>
        </li>
      )}
    </>
  );
}

function MicBar({ c }: { c: LiveClassState }) {
  const [text, setText] = useState("");
  useEffect(() => {
    if (c.unsent) setText(c.unsent);
  }, [c.unsent]);
  const usable = !c.failure && c.state !== "connecting" && c.state !== "reconnecting" && c.state !== "stopped";
  return (
    <footer className="control-bar live-bar" aria-label="回答">
      <div className="row">
        <button type="button" className="mic" aria-pressed={!c.muted} onClick={c.toggleMuted} disabled={!!c.failure}>
          {c.muted ? "麥克風已關，按這裡打開" : "麥克風開著"}
        </button>
        <meter min={0} max={0.2} value={c.muted ? 0 : Math.min(0.2, c.level)} aria-label="麥克風音量" />
        <button type="button" onClick={c.goOn} disabled={c.state !== "listening"}>
          請老師繼續
        </button>
        {c.mode === "live" && (
          <>
            <button type="button" onClick={c.hint} disabled={!usable}>
              我卡住了，給提示
            </button>
            <button type="button" onClick={c.checkSpeech} disabled={!usable}>
              檢查我的發音
            </button>
          </>
        )}
        <label className="check">
          <input type="checkbox" checked={c.interruptible} onChange={c.toggleInterruptible} />
          老師說話時可以插話（請戴耳機）
        </label>
      </div>
      <form
        className="answer"
        onSubmit={(e) => {
          e.preventDefault();
          const value = text.trim();
          if (!value || !usable) return;
          setText("");
          c.say(value);
        }}
      >
        <label htmlFor="live-answer" className="sr-only">
          打字跟老師說
        </label>
        <input id="live-answer" type="text" value={text} onChange={(e) => setText(e.target.value)} placeholder="直接說話就好，也可以打字，中文英文都行" autoComplete="off" />
        <button type="submit" disabled={!text.trim() || !usable}>
          送出
        </button>
      </form>
    </footer>
  );
}

function Ending({ c, onAgain }: { c: LiveClassState; onAgain: () => void }) {
  return (
    <main className="page">
      {c.notice && (
        <p className="notice" role="status">
          {c.notice}
        </p>
      )}
      {c.summary?.summary ? (
        <>
          <SummaryView summary={c.summary.summary} onRetry={() => void c.summarize()} retrying={c.ending === "saving"} onDrop={(id) => void c.dropCorrection(id)} />
          <div className="row">
            <button type="button" className="primary" onClick={onAgain}>
              再上一次這堂課
            </button>
            <a href="#/">回課程列表</a>
          </div>
        </>
      ) : c.ending === "failed" ? (
        <button type="button" className="primary" onClick={() => void c.summarize()}>
          產生課後摘要
        </button>
      ) : (
        <p aria-live="polite">正在整理課後摘要…</p>
      )}
    </main>
  );
}
