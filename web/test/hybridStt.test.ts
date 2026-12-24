import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api";
import { createHybridStt } from "../src/voice/hybridStt";
import type { SttHandlers } from "../src/voice/stt";

function setup(transcribe: () => Promise<string>, audio: Blob | null = new Blob(["a"])) {
  let browser!: SttHandlers;
  const recognition = { stop: vi.fn(), abort: vi.fn() };
  const recorder = { stop: vi.fn(async () => audio), abort: vi.fn() };
  const startRecorder = vi.fn(() => recorder);
  const send = vi.fn(transcribe);
  const stt = createHybridStt({ supported: true, start: (_l, h) => ((browser = h), recognition) }, startRecorder, send);
  const handlers = { onInterim: vi.fn(), onFinal: vi.fn(), onError: vi.fn(), onEnd: vi.fn(), onFallback: vi.fn() };
  return { stt, handlers, recorder, startRecorder, recognition, send, browser: () => browser };
}
const flush = () => new Promise((r) => setTimeout(r));

describe("hybrid speech-to-text", () => {
  it("replaces the browser's text with the accurate one", async () => {
    const t = setup(async () => "My cat.");
    const rec = t.stt.start("en-US", t.handlers, "s1");
    t.browser().onFinal("my text");
    rec.stop();
    await flush();
    t.browser().onFinal("my text"); // a late browser result must not win
    t.browser().onEnd();
    expect(t.handlers.onFinal.mock.calls.at(-1)).toEqual(["My cat."]);
    expect(t.handlers.onEnd).toHaveBeenCalledTimes(1);
    expect(t.handlers.onFallback).not.toHaveBeenCalled();
  });

  it("keeps the browser's text and says why when the service fails", async () => {
    const t = setup(async () => Promise.reject(new ApiError("STT_RATE_LIMIT", "額度用完")));
    t.stt.start("en-US", t.handlers, "s1").stop();
    await flush();
    expect(t.handlers.onEnd).not.toHaveBeenCalled(); // still waiting for the browser's last words
    t.browser().onFinal("my text");
    t.browser().onEnd();
    await flush();
    expect(t.handlers.onFinal.mock.calls).toEqual([["my text"]]);
    expect(t.handlers.onFallback).toHaveBeenCalledWith("額度用完");
    expect(t.handlers.onEnd).toHaveBeenCalledTimes(1);
  });

  it("works while the browser's own recognition is down, and reports that only if both fail", async () => {
    for (const [text, errors] of [["My cat.", []], ["", [["network"]]]] as const) {
      const t = setup(async () => text);
      const rec = t.stt.start("en-US", t.handlers, "s1");
      t.browser().onError("network");
      t.browser().onEnd();
      await flush();
      expect(t.handlers.onEnd).not.toHaveBeenCalled(); // still recording
      rec.stop();
      await flush();
      expect(t.handlers.onError.mock.calls).toEqual(errors);
      expect(t.handlers.onEnd).toHaveBeenCalledTimes(1);
    }
  });

  it("stops at once when the microphone is denied", async () => {
    const t = setup(async () => "x");
    t.stt.start("en-US", t.handlers, "s1");
    t.browser().onError("not-allowed");
    t.browser().onEnd();
    await flush();
    expect(t.handlers.onError).toHaveBeenCalledWith("not-allowed");
    expect(t.recorder.abort).toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
    expect(t.handlers.onEnd).toHaveBeenCalledTimes(1);
  });

  it("records nothing for Chinese or when the service is not configured", () => {
    const t = setup(async () => "x");
    t.stt.start("zh-TW", t.handlers, "s1");
    t.stt.start("en-US", t.handlers);
    expect(t.startRecorder).not.toHaveBeenCalled();
  });
});
