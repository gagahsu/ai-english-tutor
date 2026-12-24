import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, type Settings } from "../api";
import { useDeps } from "../deps";
import { MIC_ERROR_TEXT, startMicMeter, type MicCheckError, type MicMeter } from "../voice/mic";
import type { SttEngine, SttRecording } from "../voice/stt";

const LEVELS: Settings["studentLevel"][] = ["A1", "A2", "B1", "B2", "C1", "C2"];

export function SettingsPage() {
  const { api, tts } = useDeps();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    api.getSettings().then(setSettings, (err) => setMessage(err instanceof ApiError ? err.message : "無法載入設定。"));
  }, [api]);

  async function save(patch: Partial<Settings>) {
    setSettings((s) => (s ? { ...s, ...patch } : s));
    try {
      setSettings(await api.updateSettings(patch));
      setMessage("已儲存");
    } catch (err) {
      setMessage(err instanceof ApiError ? err.message : "儲存失敗。");
    }
  }

  return (
    <main className="page">
      <header className="page-header stacked">
        <a href="#/">← 課程列表</a>
        <h1>設定與裝置檢查</h1>
      </header>
      {message && <p role="status">{message}</p>}

      {settings && (
        <section className="settings">
          <h2>教學設定</h2>
          <p>
            糾錯方式：Balanced（只當場糾正影響溝通的錯，其他留到課後）
            <br />
            老師語言：英文
          </p>
          <label>
            程度
            <select value={settings.studentLevel} onChange={(e) => save({ studentLevel: e.target.value as Settings["studentLevel"] })}>
              {LEVELS.map((l) => (
                <option key={l}>{l}</option>
              ))}
            </select>
          </label>
          <label>
            老師語速：{settings.speechRate.toFixed(1)}（1.0 為正常）
            <input
              type="range"
              min={0.5}
              max={1.5}
              step={0.1}
              value={settings.speechRate}
              onChange={(e) => setSettings({ ...settings, speechRate: Number(e.target.value) })}
              onPointerUp={(e) => save({ speechRate: Number((e.target as HTMLInputElement).value) })}
              onKeyUp={(e) => save({ speechRate: Number((e.target as HTMLInputElement).value) })}
            />
          </label>
          <label>
            預設辨識語言
            <select value={settings.sttLanguage} onChange={(e) => save({ sttLanguage: e.target.value as Settings["sttLanguage"] })}>
              <option value="en-US">English（en-US）</option>
              <option value="zh-TW">中文（zh-TW）</option>
            </select>
          </label>
        </section>
      )}

      <section className="devices">
        <h2>裝置檢查</h2>
        <MicCheck />
        <SttCheck />
        <VoiceCheck rate={settings?.speechRate ?? 1} supported={tts.supported} />
      </section>

      <LearningData />

      <section className="privacy">
        <h2>隱私與資料傳輸</h2>
        <ul>
          <li>網站不會保存你的聲音，錄音只在辨識時暫存於記憶體；只保存文字回答與糾錯紀錄。</li>
          <li>設定本機 Whisper 時，錄音只會送到你在 WHISPER_URL 指定的 Whisper。</li>
          <li>沒有設定、或 Whisper 沒有回應時會改用瀏覽器辨識；Chrome 會傳到 Google、Edge 會傳到 Microsoft 的雲端。</li>
          <li>你的文字回答與課程教材（含 Notion 筆記裡的個人內容）會傳給 Mistral 產生老師回覆。</li>
          <li>API 金鑰只存在伺服器，不會出現在瀏覽器。</li>
        </ul>
      </section>
    </main>
  );
}

function LearningData() {
  const { api } = useDeps();
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function deleteAll() {
    try {
      const { deleted } = await api.deleteAllSessions();
      setMessage(`已刪除 ${deleted} 次上課紀錄。`);
    } catch (err) {
      setMessage(err instanceof ApiError ? err.message : "刪除失敗。");
    }
    setConfirming(false);
  }

  return (
    <section className="data">
      <h2>學習資料</h2>
      <p>上課紀錄、糾錯與課後摘要只存在這台電腦的資料庫裡。</p>
      <div className="row">
        <a className="button" href="/api/export" download>
          匯出全部紀錄（JSON）
        </a>
        {confirming ? (
          <>
            <span>確定刪除全部上課紀錄？無法復原。</span>
            <button type="button" onClick={deleteAll}>
              確定刪除
            </button>
            <button type="button" onClick={() => setConfirming(false)}>
              取消
            </button>
          </>
        ) : (
          <button type="button" onClick={() => setConfirming(true)}>
            刪除全部上課紀錄
          </button>
        )}
      </div>
      <p className="hint">課程教材來自 Notion，可隨時重新同步，不在這裡刪除。</p>
      {message && <p role="status">{message}</p>}
    </section>
  );
}

function MicCheck() {
  const [level, setLevel] = useState(0);
  const [state, setState] = useState<"off" | "on" | MicCheckError>("off");
  const meter = useRef<MicMeter | null>(null);
  useEffect(() => () => meter.current?.stop(), []);

  async function toggle() {
    if (meter.current) {
      meter.current.stop();
      meter.current = null;
      setState("off");
      setLevel(0);
      return;
    }
    try {
      meter.current = await startMicMeter(setLevel);
      setState("on");
    } catch (err) {
      setState(err as MicCheckError);
    }
  }

  return (
    <div className="mic-check">
      <button type="button" onClick={toggle}>
        {state === "on" ? "停止麥克風測試" : "測試麥克風"}
      </button>
      {state === "on" && (
        <>
          <meter min={0} max={1} value={level} aria-label="麥克風音量" />
          <span className="hint">對麥克風說話，音量條應該會跳動（不會錄音）。</span>
        </>
      )}
      {state !== "on" && state !== "off" && (
        <p className="error" role="alert">
          {MIC_ERROR_TEXT[state]}
        </p>
      )}
    </div>
  );
}

/** Has a grammar mistake on purpose: a good engine writes down what was said, not what is correct. */
const STT_SAMPLE = "Yesterday I go to the airport and I forget bring my passport.";

const STT_CHECK_ERRORS: Record<string, string> = {
  "not-allowed": MIC_ERROR_TEXT.denied,
  "audio-capture": MIC_ERROR_TEXT["no-device"],
  "no-speech": "沒有聽到聲音，請再試一次。",
  "whisper-fallback": "本機 Whisper 沒有回應，已改用瀏覽器辨識。",
};

/** Shows which engine is in use and lets the student compare its accuracy and speed by voice. */
function SttCheck() {
  const { stt } = useDeps();
  const [info, setInfo] = useState<{ engine: SttEngine["engine"]; whisperConfigured: boolean } | null>(null);
  const [state, setState] = useState<"idle" | "opening" | "recording" | "recognising">("idle");
  const [results, setResults] = useState<{ engine: string; text: string; seconds: number }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const recording = useRef<SttRecording | null>(null);
  const stoppedAt = useRef(0);

  const check = useCallback(async () => {
    const { whisperConfigured } = await stt.check();
    setInfo({ engine: stt.engine, whisperConfigured });
  }, [stt]);
  useEffect(() => {
    void check();
    return () => recording.current?.abort();
  }, [check]);

  function start() {
    setError(null);
    setState("opening");
    const engine = stt.engine === "whisper" ? "本機 Whisper" : "瀏覽器";
    let text = "";
    let failed = false;
    recording.current = stt.start("en-US", {
      onStart: () => setState("recording"),
      onInterim: () => {},
      onFinal: (t) => (text = t),
      onError: (code) => {
        failed = true;
        if (code !== "aborted") setError(STT_CHECK_ERRORS[code] ?? "辨識沒有完成，請再試一次。");
      },
      onEnd: () => {
        recording.current = null;
        setState("idle");
        setInfo((i) => i && { ...i, engine: stt.engine });
        if (text) setResults((r) => [...r, { engine, text, seconds: (performance.now() - stoppedAt.current) / 1000 }]);
        else if (!failed) setError(STT_CHECK_ERRORS["no-speech"]!);
      },
    });
  }

  function stop() {
    stoppedAt.current = performance.now();
    setState("recognising");
    recording.current?.stop();
  }

  return (
    <div className="stt-check">
      <p>
        語音辨識：
        {!info
          ? "檢查中…"
          : info.engine === "whisper"
            ? "使用本機 Whisper。"
            : info.engine === "browser"
              ? `使用瀏覽器辨識（${info.whisperConfigured ? "已設定本機 Whisper，但它沒有回應或還在載入模型" : "尚未設定本機 Whisper"}）。`
              : "無法使用，上課時請用打字回答；可設定本機 Whisper，或改用 Chrome、Edge。"}{" "}
        {info?.whisperConfigured && info.engine !== "whisper" && (
          <button type="button" onClick={() => void check()} disabled={state !== "idle"}>
            重新檢查
          </button>
        )}
      </p>
      {info?.engine && (
        <>
          <p className="hint">
            照著唸（故意有文法錯誤，好的辨識會照實寫出來）：<span lang="en">{STT_SAMPLE}</span>
          </p>
          {state === "recording" ? (
            <button type="button" onClick={stop}>
              ■ 結束錄音
            </button>
          ) : (
            <button type="button" onClick={start} disabled={state !== "idle"}>
              {state === "opening" ? "正在開啟麥克風…" : state === "recognising" ? "辨識中…" : "測試語音辨識"}
            </button>
          )}
          {results.length > 0 && (
            <ol>
              {results.map((r, i) => (
                <li key={i}>
                  <span lang="en">{r.text}</span>（{r.engine}，{r.seconds.toFixed(1)} 秒）
                </li>
              ))}
            </ol>
          )}
        </>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function VoiceCheck({ rate, supported }: { rate: number; supported: boolean }) {
  const { tts } = useDeps();
  const [voices, setVoices] = useState<SpeechSynthesisVoice[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (supported) tts.voices().then(setVoices, () => setVoices([]));
  }, [supported, tts]);

  if (!supported) return <p>語音朗讀：這個瀏覽器不支援，老師的話會以文字顯示。</p>;
  return (
    <div className="voice-check">
      <p>
        語音朗讀：
        {voices === null ? "檢查中…" : voices.length ? `會使用「${voices[0]!.name}」（共 ${voices.length} 個英文語音）` : "找不到英文語音，老師的話會以文字顯示。"}
      </p>
      <button
        type="button"
        disabled={!voices?.length}
        onClick={() => {
          setError(null);
          tts.speak("Hello! I'm your English teacher. Can you hear me clearly?", rate).catch((e: Error) => setError(e.message));
        }}
      >
        播放測試語音
      </button>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
