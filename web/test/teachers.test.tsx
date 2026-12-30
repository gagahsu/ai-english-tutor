import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { LiveServerMessage } from "@google/genai";
import { beforeEach, expect, it, vi } from "vitest";
import { api as realApi, type Settings } from "../src/api";
import { DepsProvider } from "../src/deps";
import type { ConnectLive } from "../src/live/gemini";
import { toBase64 } from "../src/live/pcm";
import { forgetSamples } from "../src/live/preview";
import { SettingsPage } from "../src/pages/SettingsPage";
import type { SttEngine } from "../src/voice/stt";
import type { TtsEngine } from "../src/voice/tts";

const base: Settings = { correctionMode: "balanced", speechRate: 1, teachingLanguage: "english", studentLevel: "A2", locale: "zh-TW", sttLanguage: "en-US", teacher: "zoe", teacherVoice: null, customTeacherName: "", customTeacherAbout: "" };
let api: typeof realApi;
let link: { message(m: object): void; close(reason: string): void; sent: ReturnType<typeof vi.fn>; closed: ReturnType<typeof vi.fn> };
let connects = 0;
let speaker: { played: number; closed: boolean; idle(): void };

const connectLive: ConnectLive = async (_c, _h, on) => {
  connects++;
  link = { message: (m) => on.message(m as LiveServerMessage), close: on.close, sent: vi.fn(), closed: vi.fn() };
  return { sendRealtimeInput: vi.fn(), sendClientContent: link.sent, sendToolResponse: vi.fn(), close: link.closed } as never;
};
const openSpeaker = (idle: () => void) => {
  const mine = { played: 0, closed: false, idle: () => ((playing = false), idle()) };
  let playing = false;
  speaker = mine;
  return { get playing() { return playing; }, play: () => (mine.played++, void (playing = true)), flush: () => void (playing = false), close: () => void (mine.closed = true) };
};

beforeEach(() => {
  forgetSamples();
  connects = 0;
  let settings = base;
  api = {
    ...realApi,
    getSettings: vi.fn(async () => settings),
    updateSettings: vi.fn(async (patch: Partial<Settings>) => (settings = { ...settings, ...patch })),
    listNotes: vi.fn(async () => []),
    teachers: vi.fn(async () => ({
      teachers: [{ id: "zoe" as const, name: "Zoe", voice: "Kore", aboutZh: "愛聊天" }, { id: "owen" as const, name: "Owen", voice: "Achird", aboutZh: "有耐心" }],
      voices: [{ name: "Kore", gender: "female" as const, styleZh: "堅定" }, { name: "Achird", gender: "male" as const, styleZh: "友善" }],
    })),
    previewTeacher: vi.fn(async () => ({ token: "t", model: "m" })),
  };
  render(
    <DepsProvider deps={{ api, stt: { supported: false } as SttEngine, tts: { supported: false } as TtsEngine, connectLive, openSpeaker }}>
      <SettingsPage />
    </DepsProvider>,
  );
});

it("plays a sample of a teacher, and repeats it without asking again", async () => {
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "試聽 Owen" }));
  expect(api.previewTeacher).toHaveBeenCalledWith(expect.objectContaining({ teacher: "owen", teacherVoice: null }));
  await act(async () => link.message({ setupComplete: {} }));
  expect(link.sent).toHaveBeenCalledTimes(1);
  await act(async () => {
    link.message({ serverContent: { modelTurn: { parts: [{ inlineData: { data: toBase64(new Int16Array(240)) } }] } } });
    link.message({ serverContent: { turnComplete: true } });
  });
  expect(screen.getByRole("button", { name: "停止試聽 Owen" })).toBeTruthy();
  await act(async () => speaker.idle());
  expect(speaker.closed).toBe(true);
  expect(link.closed).toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "試聽 Owen" }));
  expect(speaker.played).toBe(1);
  expect(connects).toBe(1);
  expect(api.updateSettings).not.toHaveBeenCalled();
});

it("says why a sample failed", async () => {
  await userEvent.click(await screen.findByRole("button", { name: "試聽 Zoe" }));
  await act(async () => link.close("quota exceeded"));
  expect(screen.getByRole("alert").textContent).toContain("額度");
  expect(screen.getByRole("button", { name: "試聽 Zoe" })).toBeTruthy();
});

it("saves the teacher, a voice and a character of one's own", async () => {
  const user = userEvent.setup();
  await user.selectOptions(await screen.findByLabelText("聲音"), "Achird");
  expect(api.updateSettings).toHaveBeenLastCalledWith({ teacherVoice: "Achird" });
  await user.click(screen.getByRole("radio", { name: /自己寫一位/ }));
  expect(api.updateSettings).toHaveBeenLastCalledWith({ teacher: "custom", teacherVoice: null });
  await user.type(screen.getByLabelText("名字"), "Leo");
  await user.type(screen.getByLabelText("人設"), "紐約廚師");
  await user.click(screen.getByRole("button", { name: "儲存人設" }));
  expect(api.updateSettings).toHaveBeenLastCalledWith({ customTeacherName: "Leo", customTeacherAbout: "紐約廚師" });
});
