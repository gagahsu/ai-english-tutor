import { useEffect, useRef, useState } from "react";
import { ApiError, type LessonSection, type Session, type StudentTurn, type TeacherTurn, type VoiceMode } from "../api";
import { SummaryView } from "../components/SummaryView";
import { useDeps } from "../deps";
import { LiveClass } from "../live/LiveClass";
import { safeUrl } from "../safeUrl";
import { canListen, canSubmit, canType, type VoiceStatus } from "../voice/machine";
import { HandoutView } from "./HandoutView";
import { useClassroom, type Classroom as ClassroomState } from "./useClassroom";

const STATUS_TEXT: Record<VoiceStatus, string> = {
  IDLE: "尚未開始",
  TEACHER_SPEAKING: "老師說話中",
  WAITING_FOR_STUDENT: "輪到你回答",
  LISTENING: "錄音中",
  TRANSCRIPT_REVIEW: "請確認你的回答",
  THINKING: "AI 老師思考中…",
  MIC_DENIED: "無法使用麥克風",
  STT_UNSUPPORTED: "語音辨識不可用",
  STT_NO_MATCH: "沒有辨識到內容",
  NETWORK_ERROR: "連線出錯",
  LLM_RATE_LIMIT: "AI 老師忙碌中",
  TTS_UNAVAILABLE: "語音朗讀不可用",
};

const ERROR_STATES = new Set<VoiceStatus>(["MIC_DENIED", "STT_UNSUPPORTED", "STT_NO_MATCH", "NETWORK_ERROR", "LLM_RATE_LIMIT", "TTS_UNAVAILABLE"]);

type Tab = "material" | "chat" | "notes";

export function Classroom({ lessonId }: { lessonId: string }) {
  // Taking the lesson again starts from a fresh classroom, so nothing of the last class leaks in.
  const [run, setRun] = useState(0);
  return <ClassroomRun key={run} lessonId={lessonId} onAgain={() => setRun((n) => n + 1)} />;
}

function ClassroomRun({ lessonId, onAgain }: { lessonId: string; onAgain: () => void }) {
  const c = useClassroom(lessonId);
  const [tab, setTab] = useState<Tab>("chat");
  const [live, setLive] = useState<{ mode: "live" | "hands-free"; session: Session } | null>(null);

  if (live && c.lesson) {
    return (
      <LiveClass
        lesson={c.lesson}
        session={live.session}
        mode={live.mode}
        rate={c.rate}
        handsFreeReady={!!c.voices?.handsFree.configured}
        onAgain={onAgain}
      />
    );
  }

  if (c.phase === "loading" || c.phase === "preparing" || !c.lesson) {
    return (
      <div className="page-message">
        {c.phase === "error" ? (
          <>
            <p role="alert">{c.notice}</p>
            <a href="#/">回課程列表</a>
          </>
        ) : (
          <p aria-live="polite">{c.phase === "preparing" ? "第一次上這堂課，正在整理教材（約 10–30 秒）…" : "載入課程中…"}</p>
        )}
      </div>
    );
  }

  return (
    <div className="classroom">
      <header className="classroom-header">
        <a href="#/" className="back">
          ← 課程列表
        </a>
        <h1>{c.lesson.title}</h1>
        <StatusBadge c={c} />
        {c.phase === "active" && (
          <button type="button" onClick={c.finish} disabled={c.voice.status === "THINKING" || c.voice.status === "LISTENING"}>
            結束課程
          </button>
        )}
      </header>

      <nav className="tabs" aria-label="切換區塊">
        {(
          [
            ["material", "教材"],
            ["chat", "對話"],
            ["notes", "筆記"],
          ] as const
        ).map(([key, label]) => (
          <button key={key} type="button" aria-pressed={tab === key} onClick={() => setTab(key)}>
            {label}
          </button>
        ))}
      </nav>

      <div className={c.lesson.file ? "classroom-grid with-handout" : "classroom-grid"} data-tab={tab}>
        <SectionsPanel c={c} />
        {c.lesson.file && <HandoutPanel c={c} />}
        <section className="panel chat-panel" aria-label="對話">
          {c.notice && (
            <p className="notice" role="status">
              {c.notice}
            </p>
          )}
          {c.phase === "ready" || c.phase === "starting" ? <StartCard c={c} onLive={(mode, session) => setLive({ mode, session })} /> : <Conversation c={c} onAgain={onAgain} />}
        </section>
        <NotesPanel c={c} />
      </div>
      {c.phase === "active" && <ControlBar c={c} />}
    </div>
  );
}

function StatusBadge({ c }: { c: ClassroomState }) {
  const { status } = c.voice;
  const ended = c.phase === "completed" || c.phase === "finishing" || c.phase === "finished";
  const label = ended && status !== "TEACHER_SPEAKING" ? "課程結束" : STATUS_TEXT[status];
  const text = status === "LISTENING" && c.stopping ? "正在辨識…" : label;
  return (
    <span className="status" data-status={status} aria-live="polite">
      {text}
    </span>
  );
}

const MODES: [VoiceMode, string, string][] = [
  ["live", "即時對話", "像真人視訊課：直接開口說，隨時可以插話。使用 Gemini Live。"],
  ["hands-free", "備援語音", "一樣不用按按鈕，但每句會停一下，老師的聲音較機械。使用 Groq。"],
  ["push-to-talk", "一句一句來", "按下錄音才開始聽，確認辨識文字後再送出。"],
];

function StartCard({ c, onLive }: { c: ClassroomState; onLive: (mode: "live" | "hands-free", session: Session) => void }) {
  const { api } = useDeps();
  const ready: Record<VoiceMode, boolean> = {
    live: !!c.voices?.live.configured,
    "hands-free": !!c.voices?.handsFree.configured,
    "push-to-talk": true,
  };
  const [chosen, setChosen] = useState<VoiceMode | null>(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const preferred = chosen ?? c.settings?.voiceMode ?? "push-to-talk";
  const mode = ready[preferred] ? preferred : (MODES.find(([m]) => ready[m])![0] as VoiceMode);
  const busy = opening || c.phase === "starting";

  function choose(next: VoiceMode) {
    setChosen(next);
    c.setVoiceMode(next);
  }
  async function open(load: () => Promise<Session>, talk: "live" | "hands-free") {
    setOpening(true);
    setError(null);
    try {
      onLive(talk, await load());
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "無法開始上課。");
      setOpening(false);
    }
  }
  const start = (id: string) =>
    mode === "push-to-talk"
      ? void c.start(id)
      : void open(() => (mode === "live" ? api.startLiveSession(c.lesson!.id, id) : api.startSession(c.lesson!.id, id)), mode);
  const resume = (id: string) => (mode === "push-to-talk" ? void c.resume(id) : void open(() => api.getSession(id), mode));

  const sections = c.lesson!.sections.filter((s) => s.kind !== "learning-materials");
  const [sectionId, setSectionId] = useState(sections.find((s) => s.kind === "warm-up")?.id ?? sections[0]?.id ?? "");
  // The most recent unfinished session with at least one answer can be continued (FR-10).
  const unfinished = c.history.find((h) => h.state === "active" && h.answers > 0);
  const past = c.history.filter((h) => h.state !== "active" || h.answers > 0);
  return (
    <div className="start-card">
      {c.voices && (
        <fieldset className="modes">
          <legend>怎麼上課</legend>
          {MODES.map(([m, label, about]) => (
            <label key={m} data-disabled={!ready[m] || undefined}>
              <input type="radio" name="voice-mode" value={m} checked={mode === m} disabled={!ready[m] || busy} onChange={() => choose(m)} />
              <span>
                <strong>{label}</strong>
                <span className="hint">
                  {about}
                  {!ready[m] && ` 要先在 .env 設定 ${m === "live" ? "GEMINI_API_KEY" : "GROQ_API_KEY"}。`}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {unfinished && (
        <div className="resume">
          <h2>繼續上次的課</h2>
          <p>
            {formatDate(unfinished.startedAt)}・已回答 {unfinished.answers} 次
            {unfinished.sectionTitle && <>・目前在「{unfinished.sectionTitle}」</>}
          </p>
          <button type="button" className="primary" disabled={busy} onClick={() => resume(unfinished.id)}>
            {busy ? "載入中…" : "繼續上課"}
          </button>
        </div>
      )}
      <h2>{unfinished ? "或重新開始" : "準備上課"}</h2>
      <p>
        {mode === "push-to-talk"
          ? "老師會看著教材，用英文帶你一題一題練習。播完老師的話後，按麥克風回答，確認辨識結果再送出；也可以直接打字。"
          : "老師會先跟你聊聊近況，再一節一節帶你看講義。聽到老師說完就直接回答，不會說的地方講中文就好。建議戴耳機。"}
      </p>
      <label>
        從哪個章節開始
        <select value={sectionId} onChange={(e) => setSectionId(e.target.value)}>
          {sections.map((s) => (
            <option key={s.id} value={s.id}>
              {s.title}
            </option>
          ))}
        </select>
      </label>
      {mode === "push-to-talk" && !c.sttSupported && <p className="hint">這個瀏覽器不支援語音辨識，這堂課會用打字作答。</p>}
      {mode !== "live" && !c.ttsSupported && <p className="hint">這個瀏覽器不支援語音朗讀，老師的話會以文字顯示。</p>}
      <button
        type="button"
        className={unfinished ? undefined : "primary"}
        disabled={busy || !sectionId}
        onClick={() => start(sectionId)}
      >
        {busy ? "老師準備中…" : unfinished ? "開始新的一堂" : "開始上課"}
      </button>
      {past.length > 0 && (
        <>
          <h2>上課紀錄</h2>
          <ul className="history">
            {past.map((h) => (
              <li key={h.id}>
                <a href={`#/sessions/${encodeURIComponent(h.id)}`}>{formatDate(h.startedAt)}</a>
                <span className="hint">
                  回答 {h.answers} 次・{h.hasSummary ? "有課後摘要" : h.state === "active" ? "未結束" : "未產生摘要"}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

export const formatDate = (iso: string) =>
  new Date(iso).toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

function Conversation({ c, onAgain }: { c: ClassroomState; onAgain: () => void }) {
  const turns = c.session?.turns ?? [];
  const lastTeacher = turns.findLast((t): t is TeacherTurn => t.role === "teacher");
  const logEnd = useRef<HTMLDivElement>(null);
  // Block body on purpose: newer Chrome returns a Promise from scrollIntoView, which React would
  // otherwise take for this effect's cleanup function and crash on.
  useEffect(() => {
    logEnd.current?.scrollIntoView?.({ block: "end" });
  }, [turns.length]);
  const summaryRef = useRef<HTMLDivElement>(null);
  const summary = c.session?.summary;
  useEffect(() => {
    if (summary) summaryRef.current?.scrollIntoView?.({ block: "start" });
  }, [summary]);

  return (
    <>
      {lastTeacher && (
        <div className="subtitle" aria-live="polite">
          <p className="subtitle-text">{lastTeacher.text}</p>
          <div className="speech-controls">
            <button type="button" onClick={() => c.replay(lastTeacher.text, lastTeacher.id)} disabled={c.voice.status === "LISTENING" || c.voice.status === "THINKING"}>
              ↻ 重播
            </button>
            {c.voice.status === "TEACHER_SPEAKING" && (
              <>
                <button type="button" onClick={c.togglePause}>
                  {c.paused ? "▶ 繼續" : "⏸ 暫停"}
                </button>
                <button type="button" onClick={c.stopSpeaking}>
                  ■ 停止
                </button>
              </>
            )}
            <label className="rate">
              語速 {c.rate.toFixed(1)}
              <input type="range" min={0.5} max={1.5} step={0.1} value={c.rate} onChange={(e) => c.setRate(Number(e.target.value))} />
            </label>
          </div>
        </div>
      )}
      <ol className="chat-log">
        {turns.map((t) =>
          t.role === "teacher" ? (
            <TeacherMessage key={t.id} turn={t} c={c} latest={t.id === lastTeacher?.id} />
          ) : (
            <StudentMessage key={t.id} turn={t} />
          ),
        )}
        {c.voice.status === "THINKING" && c.voice.pending && (
          <li className="msg student pending">
            <p>{c.voice.pending.text}</p>
          </li>
        )}
      </ol>
      <div ref={logEnd} className="log-end" />
      {(c.phase === "completed" || c.phase === "finishing") && (
        <div className="done-card" role="status">
          <h2>這堂課結束了！</h2>
          {c.phase === "finishing" ? (
            <p>正在整理課後摘要…</p>
          ) : (
            <button type="button" className="primary" onClick={c.finish}>
              產生課後摘要
            </button>
          )}
        </div>
      )}
      {summary && (
        <div ref={summaryRef} className="done-card">
          <SummaryView summary={summary} onRetry={c.finish} retrying={c.phase === "finishing"} />
          <div className="row">
            <button type="button" className="primary" onClick={onAgain}>
              再上一次這堂課
            </button>
            <a href="#/">回課程列表</a>
          </div>
        </div>
      )}
    </>
  );
}

function TeacherMessage({ turn, c, latest }: { turn: TeacherTurn; c: ClassroomState; latest: boolean }) {
  const offered = turn.nextAction === "repeat_or_skip" && turn.assistance;
  return (
    <li className="msg teacher" data-speaking={c.speakingTurnId === turn.id || undefined}>
      <p>{turn.text}</p>
      {turn.degraded && <p className="hint">（AI 老師暫時無法正常回覆，這是備用訊息）</p>}
      {turn.assistance && (
        <div className="assistance">
          <p className="english" lang="en">
            {turn.assistance.english}
          </p>
          {turn.assistance.zhExplanation && <p className="zh">{turn.assistance.zhExplanation}</p>}
          <div className="row">
            <button type="button" onClick={() => c.replay(turn.assistance!.english, turn.id)} disabled={c.voice.status === "LISTENING" || c.voice.status === "THINKING"}>
              🔊 聽英文
            </button>
            {offered && latest && c.phase === "active" && (
              <>
                {c.sttSupported && c.voice.sttAvailable && (
                  <button type="button" onClick={() => c.listen("en-US")} disabled={!canListen(c.voice)}>
                    🎤 跟著說
                  </button>
                )}
                <button type="button" onClick={c.skipRepeat} disabled={!canType(c.voice)}>
                  跳過
                </button>
              </>
            )}
          </div>
        </div>
      )}
      <button type="button" className="link" onClick={() => c.replay(turn.text, turn.id)} disabled={c.voice.status === "LISTENING" || c.voice.status === "THINKING"}>
        重播這句
      </button>
    </li>
  );
}

function StudentMessage({ turn }: { turn: StudentTurn }) {
  return (
    <li className="msg student">
      <p lang={turn.inputLanguage === "zh-TW" ? "zh-Hant-TW" : "en"}>{turn.text}</p>
      {turn.corrections.map((x, i) => (
        <p key={i} className="correction">
          <span className="from">{x.original}</span> → <span className="to">{x.suggestion}</span>
          {x.reasonZh && <span className="why">（{x.reasonZh}）</span>}
        </p>
      ))}
    </li>
  );
}

function ControlBar({ c }: { c: ClassroomState }) {
  const { voice } = c;
  const listening = voice.status === "LISTENING";
  const completed = c.phase === "completed";
  const retryable = voice.status === "NETWORK_ERROR" || voice.status === "LLM_RATE_LIMIT";
  const speechDraft = voice.draftSource === "speech" && voice.status === "TRANSCRIPT_REVIEW";

  return (
    <footer className="control-bar" aria-label="回答">
      {voice.error && (
        <p className="error" role="alert">
          {voice.error}
        </p>
      )}
      {!completed && (
        <>
          <div className="row">
            <fieldset className="lang" disabled={listening}>
              <legend className="sr-only">辨識語言</legend>
              {(
                [
                  ["en-US", "English"],
                  ["zh-TW", "中文"],
                ] as const
              ).map(([code, label]) => (
                <button key={code} type="button" aria-pressed={c.language === code} onClick={() => c.setLanguage(code)}>
                  {label}
                </button>
              ))}
            </fieldset>
            {c.sttSupported && voice.sttAvailable && (
              <button
                type="button"
                className={listening ? "mic recording" : "mic"}
                onClick={listening ? c.stopListening : () => c.listen()}
                disabled={listening ? c.stopping : !canListen(voice)}
                title={voice.status === "TEACHER_SPEAKING" ? "老師說完後才能錄音" : undefined}
              >
                {listening ? (c.stopping ? "辨識中…" : "■ 結束錄音") : speechDraft ? "🎤 重錄" : "🎤 開始回答"}
              </button>
            )}
          </div>
          {listening && (
            <p className="interim" aria-live="polite">
              {[voice.draft, voice.interim].filter(Boolean).join(" ") || "請開始說話…"}
            </p>
          )}
          <form
            className="answer"
            onSubmit={(e) => {
              e.preventDefault();
              void c.submit();
            }}
          >
            <label htmlFor="answer" className={speechDraft ? "" : "sr-only"}>
              {speechDraft ? "辨識結果（可以修改後再送出）" : "打字回答"}
            </label>
            <textarea
              id="answer"
              rows={2}
              value={listening ? "" : voice.draft}
              placeholder={c.language === "zh-TW" ? "可以用中文或中英混合回答" : "Type your answer here"}
              disabled={!canType(voice)}
              onChange={(e) => c.edit(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  void c.submit();
                }
              }}
            />
            <button type="submit" className="primary" disabled={!canSubmit(voice)}>
              {retryable && voice.pending?.text === voice.draft.trim() ? "重新送出" : "送出"}
            </button>
          </form>
        </>
      )}
    </footer>
  );
}

/** The PDF stays on screen during class and turns to the section being taught. */
function HandoutPanel({ c }: { c: ClassroomState }) {
  const lesson = c.lesson!;
  return (
    <section className="panel handout-panel" aria-label="講義">
      <HandoutView lesson={lesson} target={lesson.sections.find((s) => s.id === c.session?.sectionId)?.page} />
    </section>
  );
}

function SectionsPanel({ c }: { c: ClassroomState }) {
  const current = c.session?.sectionId;
  const materials = c.lesson!.sections.filter((s) => s.kind === "learning-materials").flatMap((s) => s.resources);
  return (
    <aside className="panel sections-panel" aria-label="章節">
      <h2>章節</h2>
      <ol className="sections">
        {c.lesson!.sections
          .filter((s) => s.kind !== "learning-materials")
          .map((s) => (
            <li key={s.id} aria-current={s.id === current ? "step" : undefined}>
              {s.title}
              {s.id === current && c.session && s.prompts.length > 0 && (
                <span className="progress">
                  {" "}
                  {Math.min(c.session.questionIndex + 1, s.prompts.length)}/{s.prompts.length}
                </span>
              )}
            </li>
          ))}
      </ol>
      {materials.length > 0 && (
        <>
          <h2>講義</h2>
          <ul className="resources">
            {materials.map((r, i) => {
              const url = safeUrl(r.url);
              return <li key={i}>{url ? <a href={url} target="_blank" rel="noopener noreferrer">{r.name ?? "教材檔案"}</a> : (r.name ?? "教材檔案（無法開啟）")}</li>;
            })}
          </ul>
        </>
      )}
    </aside>
  );
}

function NotesPanel({ c }: { c: ClassroomState }) {
  const section: LessonSection | undefined = c.lesson!.sections.find((s) => s.id === c.session?.sectionId);
  // The teacher asks what these words mean, so the answers stay hidden until the student wants them.
  const [showMeaning, setShowMeaning] = useState(false);
  const turns = c.session?.turns ?? [];
  const phrases = turns.filter((t): t is TeacherTurn => t.role === "teacher" && !!t.assistance).map((t) => t.assistance!);
  return (
    <aside className="panel notes-panel" aria-label="筆記">
      <h2>字彙{section ? `：${section.title}` : ""}</h2>
      {section?.vocabulary.length ? (
        <>
          <button type="button" aria-pressed={showMeaning} onClick={() => setShowMeaning(!showMeaning)}>
            {showMeaning ? "隱藏中文" : "顯示中文"}
          </button>
          <ul className="vocab">
            {section.vocabulary.map((v) => (
              <li key={v.term}>
                <span lang="en">{v.term}</span>
                {showMeaning && v.meaningZh && <span className="zh">{v.meaningZh}</span>}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="hint">{section ? "這個章節沒有字彙表。" : "開始上課後顯示目前章節的字彙。"}</p>
      )}
      {phrases.length > 0 && (
        <>
          <h2>老師教的說法</h2>
          <ul className="phrases">
            {phrases.map((p, i) => (
              <li key={i}>
                <span lang="en">{p.english}</span>
                {p.zhExplanation && <span className="zh">{p.zhExplanation}</span>}
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="privacy">
        隱私：不會錄下或保存你的聲音。語音辨識由瀏覽器處理（Chrome/Edge 可能傳到 Google 或 Microsoft 雲端）；你的文字回答與這堂課的教材會傳給 Google Gemini 產生老師回覆，Gemini 無法使用時改傳給 Groq（只設定其中一個時就只用那一個）。選「即時對話」時，聲音、這堂課的教材和老師記得的事會傳給 Google Gemini。
      </p>
    </aside>
  );
}
