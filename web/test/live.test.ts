import type { LiveServerMessage } from "@google/genai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type ClassPosition } from "../src/api";
import type { AudioIO } from "../src/live/audio";
import { createGeminiTeacher, type LiveSocket } from "../src/live/gemini";
import { createHandsFreeTeacher } from "../src/live/handsFree";
import { downsample, fromBase64, toBase64, toPcm16, toWav } from "../src/live/pcm";
import type { SpokenExchange, TeacherEvents, TeacherState } from "../src/live/teacher";
import { createVad } from "../src/live/vad";

class FakeAudio implements AudioIO {
  playing = false;
  mic: (s: Int16Array, level: number) => void = () => {};
  idle: () => void = () => {};
  flushed = 0;
  onMic(h: (s: Int16Array, level: number) => void) {
    this.mic = h;
  }
  onIdle(h: () => void) {
    this.idle = h;
  }
  play() {
    this.playing = true;
  }
  flush() {
    this.flushed++;
    if (this.playing) this.end();
  }
  end() {
    this.playing = false;
    this.idle();
  }
  close() {}
}

const at = (over: Partial<ClassPosition> = {}): ClassPosition => ({
  id: "s1", state: "active", sectionId: "wu", sectionTitle: "Warm-up", questionIndex: 0, question: "How was your week?", questionCount: 2, page: null, ...over,
});
const sound = toBase64(new Int16Array(240));

function recorder() {
  const seen = { states: [] as TeacherState[], exchanges: new Map<string, SpokenExchange>(), failed: [] as string[], unsent: [] as string[], notices: [] as string[], finished: 0, position: null as ClassPosition | null, panels: [] as string[] };
  const events: TeacherEvents = {
    onState: (s) => seen.states.push(s),
    onExchange: (e) => seen.exchanges.set(e.id, e),
    onPosition: (p) => (seen.position = p),
    onPanel: (p) => seen.panels.push(p),
    onLevel: () => {},
    onNotice: (m) => seen.notices.push(m),
    onFailed: (m) => seen.failed.push(m),
    onUnsent: (t) => seen.unsent.push(t),
    onFinished: () => seen.finished++,
  };
  return { seen, events };
}

const settle = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("Gemini teacher", () => {
  let audio: FakeAudio;
  let links: { socket: { [K in keyof LiveSocket]: ReturnType<typeof vi.fn> }; handle: string | null; message(m: object): void; drop(reason?: string): void }[];
  let api: { connectLive: ReturnType<typeof vi.fn>; saveLiveTurn: ReturnType<typeof vi.fn>; moveClass: ReturnType<typeof vi.fn> };

  function build() {
    const { seen, events } = recorder();
    const teacher = createGeminiTeacher({
      api: api as never,
      sessionId: "s1",
      audio,
      events,
      connect: async (_c, handle, on) => {
        const socket = { sendRealtimeInput: vi.fn(), sendClientContent: vi.fn(), sendToolResponse: vi.fn(), close: vi.fn() };
        links.push({ socket, handle, message: (m) => on.message(m as LiveServerMessage), drop: (reason = "") => on.close(reason) });
        queueMicrotask(() => on.message({ setupComplete: {} } as LiveServerMessage));
        return socket as never;
      },
    });
    return { teacher, seen };
  }
  const link = () => links.at(-1)!;
  const speak = (text: string) => link().message({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sound } }] }, outputTranscription: { text } } });
  const hear = (text: string) => link().message({ serverContent: { inputTranscription: { text } } });
  const done = () => link().message({ serverContent: { turnComplete: true } });
  const tool = (name: string, args = {}) => link().message({ toolCall: { functionCalls: [{ id: "c1", name, args }] } });
  const output = () => link().socket.sendToolResponse.mock.calls.at(-1)![0].functionResponses[0].response;

  beforeEach(() => {
    audio = new FakeAudio();
    links = [];
    api = {
      connectLive: vi.fn(async () => ({ token: "auth_tokens/x", model: "m", expiresAt: "", position: at() })),
      saveLiveTurn: vi.fn(async () => ({ nudge: null })),
      moveClass: vi.fn(async () => ({ position: at({ questionIndex: 1, question: "Any plans?" }), newSection: false, completed: false, teacher: "Next question (number 2): Any plans?" })),
    };
  });

  it("speaks first, then listens, and saves the exchange", async () => {
    const { teacher, seen } = build();
    await teacher.start();
    expect(link().socket.sendClientContent).toHaveBeenCalledWith(expect.objectContaining({ turnComplete: true }));
    speak("Hi! How was your week?");
    expect(seen.states.at(-1)).toBe("speaking");
    done();
    expect(seen.states.at(-1)).toBe("speaking"); // still playing
    audio.end();
    expect(seen.states.at(-1)).toBe("listening");
    await settle();
    expect(api.saveLiveTurn).toHaveBeenCalledWith("s1", expect.objectContaining({ sectionId: "wu", student: null, teacher: "Hi! How was your week?" }));

    audio.mic(new Int16Array(4), 0.1);
    expect(link().socket.sendRealtimeInput).toHaveBeenCalledWith({ audio: expect.objectContaining({ mimeType: "audio/pcm;rate=16000" }) });
  });

  it("stops talking at once when the student interrupts", async () => {
    const { teacher } = build();
    await teacher.start();
    speak("Let me tell you about");
    link().message({ serverContent: { interrupted: true } });
    expect(audio.playing).toBe(false);
    hear("Wait, what does it mean?");
    done();
    speak("Sure!");
    done();
    await settle();
    expect(api.saveLiveTurn.mock.calls.map((c) => [c[1].student, c[1].teacher])).toEqual([
      [null, "Let me tell you about"],
      ["Wait, what does it mean?", "Sure!"],
    ]);
  });

  it("shows corrections and phrases without making the teacher talk about them", async () => {
    const { teacher, seen } = build();
    await teacher.start();
    hear("I go park");
    tool("show_correction", { original: "I go park", better: "I went to the park.", reason_zh: "過去式" });
    await settle();
    expect(link().socket.sendToolResponse.mock.calls[0]![0].functionResponses[0]).toMatchObject({ id: "c1", scheduling: "SILENT" });
    speak("I went to the park.");
    done();
    await settle();
    expect([...seen.exchanges.values()].at(-1)!.corrections).toEqual([{ original: "I go park", better: "I went to the park.", reasonZh: "過去式" }]);
    expect(api.saveLiveTurn.mock.calls.at(-1)![1].corrections).toHaveLength(1);
  });

  it("lets one answer move the class one question at most", async () => {
    const { teacher } = build();
    await teacher.start();
    tool("next_question");
    await settle();
    expect(api.moveClass).not.toHaveBeenCalled();
    expect(output().output).toContain("has not answered");
    hear("It was fine.");
    tool("next_question");
    await settle();
    tool("next_question");
    await settle();
    expect(api.moveClass).toHaveBeenCalledTimes(1);
  });

  it("opens a new connection for the next section once the teacher has finished her sentence", async () => {
    const { teacher, seen } = build();
    await teacher.start();
    hear("Good.");
    api.moveClass.mockResolvedValueOnce({ position: at({ sectionId: "st", sectionTitle: "Short Talk" }), newSection: true, completed: false, teacher: "Say goodbye to this section" });
    tool("next_question");
    await settle();
    speak("Great, let's move on.");
    done();
    await settle();
    expect(links).toHaveLength(1);
    api.connectLive.mockResolvedValueOnce({ token: "t2", model: "m", expiresAt: "", position: at({ sectionId: "st" }) });
    audio.end();
    await settle();
    expect(links).toHaveLength(2);
    expect(links[1]!.handle).toBeNull();
    // Said during the old section, so filed there; saved before the new teacher is briefed.
    expect(api.saveLiveTurn.mock.calls.at(-1)![1].sectionId).toBe("wu");
    expect(api.saveLiveTurn.mock.invocationCallOrder.at(-1)!).toBeLessThan(api.connectLive.mock.invocationCallOrder.at(-1)!);
    expect(seen.position?.sectionId).toBe("st");
  });

  it("goes on even if the teacher says nothing after a section ends", async () => {
    const { teacher } = build();
    await teacher.start();
    hear("Good.");
    api.moveClass.mockResolvedValueOnce({ position: at({ sectionId: "st" }), newSection: true, completed: false, teacher: "" });
    tool("next_section");
    await vi.advanceTimersByTimeAsync(9_000);
    expect(links).toHaveLength(2);
  });

  it("ends the class after the goodbye", async () => {
    const { teacher, seen } = build();
    await teacher.start();
    hear("Bye.");
    tool("end_lesson");
    await settle();
    speak("Goodbye!");
    done();
    expect(seen.finished).toBe(0);
    audio.end();
    await settle();
    expect(seen.finished).toBe(1);
    expect(link().socket.close).toHaveBeenCalled();
  });

  it("resumes where it was when Google renews the connection, without greeting again", async () => {
    const { teacher, seen } = build();
    await teacher.start();
    link().message({ sessionResumptionUpdate: { resumable: true, newHandle: "h1" } });
    speak("Hi!");
    link().message({ goAway: { timeLeft: "50s" } });
    done();
    expect(links).toHaveLength(1);
    audio.end();
    await settle();
    expect(links).toHaveLength(2);
    expect(link().handle).toBe("h1");
    expect(link().socket.sendClientContent).not.toHaveBeenCalled();
    expect(api.connectLive).toHaveBeenCalledTimes(1);
    expect(seen.states.at(-1)).toBe("listening");
  });

  it("starts afresh from the saved class when resuming fails", async () => {
    const { teacher, seen } = build();
    await teacher.start();
    link().drop("network");
    await settle();
    expect(api.connectLive).toHaveBeenCalledTimes(2);
    expect(seen.failed).toEqual([]);
  });

  it("gives up with a message when the quota is used up or the server keeps refusing", async () => {
    const a = build();
    await a.teacher.start();
    link().drop("You exceeded your current quota");
    await settle();
    expect(a.seen.failed[0]).toContain("免費額度");

    const b = build();
    await b.teacher.start();
    api.connectLive.mockRejectedValue(new ApiError("LIVE_UNREACHABLE", "連不上", 503));
    link().drop("");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(b.seen.failed).toEqual(["連不上"]);
  });

  it("keeps the microphone closed while muted, and while the teacher speaks over loudspeakers", async () => {
    const { teacher } = build();
    await teacher.start();
    teacher.setMuted(true);
    audio.mic(new Int16Array(4), 0.1);
    teacher.setMuted(false);
    teacher.setInterruptible(false);
    speak("Hello");
    audio.mic(new Int16Array(4), 0.1);
    expect(link().socket.sendRealtimeInput.mock.calls.filter((c) => c[0].audio)).toHaveLength(0);
    audio.end();
    audio.mic(new Int16Array(4), 0.1);
    expect(link().socket.sendRealtimeInput.mock.calls.filter((c) => c[0].audio)).toHaveLength(1);
  });

  it("passes typed text on as the student's answer", async () => {
    const { teacher, seen } = build();
    await teacher.start();
    speak("How was your week?");
    teacher.say("人很多怎麼說？");
    expect(audio.playing).toBe(false);
    expect(link().socket.sendClientContent).toHaveBeenLastCalledWith({ turns: [{ role: "user", parts: [{ text: "人很多怎麼說？" }] }], turnComplete: true });
    expect([...seen.exchanges.values()].at(-1)!.student).toBe("人很多怎麼說？");
  });
});

describe("hands-free teacher", () => {
  const block = new Int16Array(640); // 40 ms
  function build() {
    const audio = new FakeAudio();
    let finish: (() => void) | null = null;
    const tts = { supported: true, speak: vi.fn(() => new Promise<void>((r) => (finish = r))), cancel: vi.fn(() => finish?.()), pause() {}, resume() {}, voices: async () => [] };
    const api = {
      getSession: vi.fn(async () => ({ turns: [{ id: "t0", role: "teacher", text: "Hi! How was your week?" }] })),
      classPosition: vi.fn(async () => at()),
      transcribe: vi.fn(async () => ({ text: "It was good." })),
      submitTurn: vi.fn(async () => ({
        student: { corrections: [{ type: "grammar", original: "a", suggestion: "b", reasonZh: null }] },
        teacher: { text: "Nice! What did you do?", assistance: null },
        session: { state: "active" },
      })),
      saveLiveTurn: vi.fn(async () => ({ nudge: null })),
      moveClass: vi.fn(async () => ({ position: at({ sectionId: "st", sectionTitle: "Short Talk", question: "Have you been abroad?" }) })),
    };
    const { seen, events } = recorder();
    const teacher = createHandsFreeTeacher({ api: api as never, sessionId: "s1", audio, tts, rate: 1, events });
    const talk = (level: number, ms: number) => {
      for (let t = 0; t < ms; t += 40) audio.mic(block, level);
    };
    return { audio, tts, api, seen, teacher, talk, spoken: () => finish!() };
  }

  it("reads the opening, hears an answer by itself and replies", async () => {
    const { api, tts, seen, teacher, talk, spoken } = build();
    await teacher.start();
    expect(tts.speak).toHaveBeenCalledWith("Hi! How was your week?", 1);
    expect(seen.exchanges.size).toBe(0); // the session already shows the opening
    spoken();
    await settle();
    expect(seen.states.at(-1)).toBe("listening");
    talk(0.1, 800);
    expect(seen.states.at(-1)).toBe("hearing");
    talk(0.001, 1_400);
    await settle();
    expect(api.transcribe).toHaveBeenCalledTimes(1);
    expect(api.submitTurn).toHaveBeenCalledWith("s1", expect.objectContaining({ text: "It was good.", conversation: true, verifiedByStudent: false }));
    expect(tts.speak).toHaveBeenLastCalledWith("Nice! What did you do?", 1);
    expect([...seen.exchanges.values()].at(-1)).toMatchObject({ student: "It was good.", corrections: [{ original: "a", better: "b" }] });
  });

  it("lets the student interrupt, but not a quiet echo of the teacher", async () => {
    const { tts, seen, teacher, talk } = build();
    await teacher.start();
    talk(0.02, 800);
    expect(tts.cancel).not.toHaveBeenCalled();
    talk(0.2, 800);
    expect(tts.cancel).toHaveBeenCalled();
    expect(seen.states.at(-1)).toBe("hearing");
  });

  it("gives an answer back when it could not be sent", async () => {
    const { api, seen, teacher } = build();
    await teacher.start();
    api.submitTurn.mockRejectedValueOnce(new ApiError("LLM_RATE_LIMIT", "忙碌"));
    teacher.say("Hello there");
    await settle();
    expect(seen.unsent).toEqual(["Hello there"]);
    expect(seen.notices).toEqual(["忙碌"]);
    expect(seen.states.at(-1)).toBe("listening");
  });

  it("opens another section with its first question", async () => {
    const { api, tts, teacher } = build();
    await teacher.start();
    await teacher.goTo("st");
    expect(tts.speak).toHaveBeenLastCalledWith("Let's move on to Short Talk. Have you been abroad?", 1);
    expect(api.saveLiveTurn).toHaveBeenCalledWith("s1", expect.objectContaining({ sectionId: "st", student: null }));
  });
});

describe("speech samples", () => {
  it("survive the trip to text and back", () => {
    const samples = toPcm16(new Float32Array([0, 0.5, -1, 2]));
    expect([...fromBase64(toBase64(samples))]).toEqual([0, 16383, -32768, 32767]);
  });
  it("are averaged down to 16 kHz", () => {
    expect([...downsample(new Float32Array([0, 0.3, 0.6, 1, 1, 1]), 48_000, 16_000)].map((x) => +x.toFixed(2))).toEqual([0.3, 1]);
  });
  it("make a valid WAV", () => {
    expect(toWav([new Int16Array(10), new Int16Array(6)]).size).toBe(44 + 32);
  });
});

describe("speech detection", () => {
  it("ignores clicks and thinking pauses", () => {
    const vad = createVad();
    expect(vad.push(0.2, 40)).toBeNull();
    for (let i = 0; i < 5; i++) expect(vad.push(0.001, 40)).toBeNull();
    const seen: unknown[] = [];
    const run = (level: number, ms: number) => {
      for (let t = 0; t < ms; t += 40) seen.push(vad.push(level, 40));
    };
    run(0.2, 400);
    run(0.001, 800); // thinking
    run(0.2, 400);
    run(0.001, 1_400);
    expect(seen.filter(Boolean)).toEqual(["start", "end"]);
  });
});
