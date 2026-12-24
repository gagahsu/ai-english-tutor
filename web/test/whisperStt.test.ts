import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api";
import { encodeWav, isSilent } from "../src/voice/recorder";
import type { SttEngine, SttHandlers } from "../src/voice/stt";
import { createStt } from "../src/voice/whisperStt";

const flush = () => new Promise((r) => setTimeout(r, 0));

function setup({ ok = true, browserSupported = true, wav = new Blob(["x"]) as Blob | null } = {}) {
  const api = {
    sttStatus: vi.fn(async () => ({ configured: true, ok })),
    transcribe: vi.fn(async (..._args: unknown[]) => "I go there."),
  };
  const browser = { supported: browserSupported, start: vi.fn(() => ({ stop() {}, abort() {} })) } as unknown as SttEngine;
  const rec = { stop: vi.fn(async () => wav), abort: vi.fn() };
  const record = vi.fn(async (_onTimeUp: () => void) => rec);
  const stt = createStt(api, browser, { available: () => true, record });
  const events: string[] = [];
  const handlers: SttHandlers = {
    onStart: () => events.push("start"),
    onInterim: () => {},
    onFinal: (t) => events.push(`final:${t}`),
    onError: (c) => events.push(`error:${c}`),
    onEnd: () => events.push("end"),
  };
  return { api, browser, rec, record, stt, events, handlers };
}

describe("speech engine selection", () => {
  it("transcribes with Whisper when it is running", async () => {
    const t = setup();
    await t.stt.check();
    expect(t.stt.engine).toBe("whisper");
    const recording = t.stt.start("en-US", t.handlers, "l1");
    await flush();
    recording.stop();
    recording.stop();
    await flush();
    expect(t.api.transcribe).toHaveBeenCalledOnce();
    expect(t.api.transcribe.mock.calls[0]!.slice(1, 3)).toEqual(["en-US", "l1"]);
    expect(t.events).toEqual(["start", "final:I go there.", "end"]);
  });

  it("uses the browser when Whisper is not running, and nothing when neither works", async () => {
    const t = setup({ ok: false });
    expect(await t.stt.check()).toEqual({ whisperConfigured: true });
    expect(t.stt.engine).toBe("browser");
    t.stt.start("zh-TW", t.handlers);
    expect(t.browser.start).toHaveBeenCalled();
    expect(t.record).not.toHaveBeenCalled();

    const none = setup({ ok: false, browserSupported: false });
    await none.stt.check();
    expect(none.stt.engine).toBeNull();
  });

  it("falls back only when Whisper is unreachable, not when one recording fails", async () => {
    const t = setup();
    await t.stt.check();
    t.api.transcribe.mockRejectedValueOnce(new ApiError("STT_FAILED", ""));
    t.stt.start("en-US", t.handlers).stop();
    await flush();
    expect(t.stt.engine).toBe("whisper");
    t.api.transcribe.mockRejectedValueOnce(new ApiError("STT_UNREACHABLE", ""));
    t.stt.start("en-US", t.handlers).stop();
    await flush();
    expect(t.stt.engine).toBe("browser");
    expect(t.events).toEqual(["error:whisper-failed", "end", "error:whisper-fallback", "end"]);
  });

  it("keeps Whisper for a retry when the browser has no recogniser", async () => {
    const t = setup({ browserSupported: false });
    await t.stt.check();
    t.api.transcribe.mockRejectedValueOnce(new ApiError("STT_UNREACHABLE", ""));
    t.stt.start("en-US", t.handlers).stop();
    await flush();
    expect(t.stt.engine).toBe("whisper");
    expect(t.events).toEqual(["error:whisper-unavailable", "end"]);
  });

  it("never sends silence, reports a denied microphone, and releases it on abort", async () => {
    const t = setup({ wav: null });
    await t.stt.check();
    t.stt.start("en-US", t.handlers).stop();
    await flush();
    t.record.mockRejectedValueOnce(new DOMException("", "NotAllowedError"));
    t.stt.start("en-US", t.handlers);
    await flush();
    // Aborted while the permission prompt is still open: the late recording must be closed.
    t.stt.start("en-US", t.handlers).abort();
    await flush();
    expect(t.rec.abort).toHaveBeenCalledOnce();
    expect(t.api.transcribe).not.toHaveBeenCalled();
    expect(t.events).toEqual(["error:no-speech", "end", "error:not-allowed", "end", "error:aborted", "end"]);
  });
});

describe("recording format", () => {
  it("tells speech from silence", () => {
    expect(isSilent(new Float32Array(16_000).fill(0.001))).toBe(true);
    expect(isSilent(new Float32Array(16_000).map((_, i) => 0.05 * Math.sin(i / 10)))).toBe(false);
  });

  it("writes a 16 kHz mono 16-bit WAV", async () => {
    const blob = encodeWav(new Float32Array([0, 1, -2]));
    const buffer = await new Promise<ArrayBuffer>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.readAsArrayBuffer(blob);
    });
    const view = new DataView(buffer);
    expect(blob.type).toBe("audio/wav");
    expect(view.byteLength).toBe(50);
    expect([view.getUint16(22, true), view.getUint32(24, true), view.getUint16(34, true)]).toEqual([1, 16_000, 16]);
    expect([view.getInt16(44, true), view.getInt16(46, true), view.getInt16(48, true)]).toEqual([0, 32767, -32767]);
  });
});
