import { useEffect, useRef, useState } from "react";
import { ApiError, type Settings, type TeacherChoice, type TeacherList } from "../api";
import { useDeps } from "../deps";
import { openSpeaker as openBrowserSpeaker } from "../live/audio";
import { connectGemini } from "../live/gemini";
import { playPreview } from "../live/preview";

const EXAMPLE = "例如：住在紐約的廚師，講話很快、愛開玩笑，喜歡聊食物和旅行。";

/** Who teaches the live class, and with which voice; each can be heard first. */
export function TeacherPicker({ settings, onSave }: { settings: Settings; onSave: (patch: Partial<Settings>) => Promise<void> }) {
  const { api, connectLive = connectGemini, openSpeaker = openBrowserSpeaker } = useDeps();
  const [list, setList] = useState<TeacherList | null>(null);
  const [name, setName] = useState(settings.customTeacherName);
  const [about, setAbout] = useState(settings.customTeacherAbout);
  const [playing, setPlaying] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const preview = useRef<ReturnType<typeof playPreview> | null>(null);

  useEffect(() => {
    api.teachers().then(setList, (err) => setError(err instanceof ApiError ? err.message : "無法載入老師名單。"));
    return () => {
      preview.current?.stop();
    };
  }, [api]);

  async function listen(button: string, choice: TeacherChoice) {
    const again = playing === button;
    preview.current?.stop();
    preview.current = null;
    setPlaying(null);
    if (again) return;
    setError(null);
    setPlaying(button);
    const mine = playPreview({ key: JSON.stringify(choice), token: () => api.previewTeacher(choice), connect: connectLive, openSpeaker });
    preview.current = mine;
    try {
      await mine.done;
    } catch (err) {
      if (preview.current === mine) setError(err instanceof ApiError ? err.message : "試聽失敗，請再試一次。");
    }
    if (preview.current === mine) {
      preview.current = null;
      setPlaying(null);
    }
  }

  if (!list) return error ? <p className="error" role="alert">{error}</p> : null;
  const custom = { customTeacherName: name.trim(), customTeacherAbout: about.trim() };
  const own = settings.teacher === "custom" ? "Kore" : list.teachers.find((t) => t.id === settings.teacher)?.voice;
  const edited = custom.customTeacherName !== settings.customTeacherName || custom.customTeacherAbout !== settings.customTeacherAbout;
  const voices = (gender: "female" | "male") =>
    list.voices
      .filter((v) => v.gender === gender)
      .map((v) => (
        <option key={v.name} value={v.name}>
          {v.name}（{v.styleZh}）
        </option>
      ));
  const button = (id: string, label: string, choice: TeacherChoice) => (
    <button type="button" aria-label={playing === id ? `停止試聽 ${label}` : `試聽 ${label}`} onClick={() => void listen(id, choice)}>
      {playing === id ? "停止" : "試聽"}
    </button>
  );

  return (
    <section className="teachers">
      <h2>即時對話的老師</h2>
      <p className="hint">選好會自動儲存，下次進入課堂時生效。試聽會用一點 Gemini 即時語音額度，同一位重聽不會再用。</p>
      <ul>
        {list.teachers.map((t) => (
          <li key={t.id} data-chosen={settings.teacher === t.id || undefined}>
            <label>
              <input type="radio" name="teacher" checked={settings.teacher === t.id} onChange={() => void onSave({ teacher: t.id, teacherVoice: null })} />
              <span>
                <strong lang="en">{t.name}</strong>
                <br />
                {t.aboutZh}
              </span>
            </label>
            {button(t.id, t.name, { teacher: t.id, teacherVoice: null, customTeacherName: "", customTeacherAbout: "" })}
          </li>
        ))}
        <li data-chosen={settings.teacher === "custom" || undefined}>
          <label>
            <input type="radio" name="teacher" checked={settings.teacher === "custom"} onChange={() => void onSave({ teacher: "custom", teacherVoice: null })} />
            <span>
              <strong>自己寫一位</strong>
              <br />
              用中文描述就可以：從哪裡來、個性、興趣、講話方式。
            </span>
          </label>
        </li>
      </ul>
      {settings.teacher === "custom" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void onSave(custom);
          }}
        >
          <label>
            名字
            <input type="text" lang="en" maxLength={30} value={name} onChange={(e) => setName(e.target.value)} placeholder="Alex" />
          </label>
          <label>
            人設
            <textarea rows={4} maxLength={800} value={about} onChange={(e) => setAbout(e.target.value)} placeholder={EXAMPLE} />
          </label>
          <button type="submit" className="primary" disabled={!edited}>
            {edited ? "儲存人設" : "人設已儲存"}
          </button>
        </form>
      )}
      <div className="row">
        <label>
          聲音
          <select value={settings.teacherVoice ?? ""} onChange={(e) => void onSave({ teacherVoice: e.target.value || null })}>
            <option value="">這位老師原本的聲音（{own}）</option>
            <optgroup label="女聲">{voices("female")}</optgroup>
            <optgroup label="男聲">{voices("male")}</optgroup>
          </select>
        </label>
        {button("voice", "目前的老師和聲音", { teacher: settings.teacher, teacherVoice: settings.teacherVoice, ...custom })}
      </div>
      {playing && <p role="status">試聽中，連線需要一兩秒…</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
