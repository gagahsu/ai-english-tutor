import type { LiveServerMessage } from "@google/genai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type ClassPosition } from "../src/api";
import type { AudioIO } from "../src/live/audio";
import { isFiller, isThinking } from "../src/live/captions";
import { createGeminiTeacher, handsOver, joined, type LiveSocket } from "../src/live/gemini";
import { createHandsFreeTeacher } from "../src/live/handsFree";
import { downsample, fromBase64, toBase64, toPcm16, toWav } from "../src/live/pcm";
import { checkCorrections } from "../src/live/speech";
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

  beforeEach(() => {
    audio = new FakeAudio();
    links = [];
    api = {
      connectLive: vi.fn(async () => ({ token: "auth_tokens/x", model: "m", expiresAt: "", position: at() })),
      saveLiveTurn: vi.fn(async (): Promise<{ position: ClassPosition | null }> => ({ position: null })),
      moveClass: vi.fn(async () => ({ position: at({ questionIndex: 1, question: "Any plans?" }) })),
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

  it("shows how to say a word", async () => {
    const { teacher, seen } = build();
    await teacher.start();
    hear("I can run very fast");
    tool("show_pronunciation", { word: "get red", kk: "/gɛt rɛd/", tip_zh: "red 的 r 要捲舌" });
    await settle();
    expect([...seen.exchanges.values()].at(-1)!.corrections).toEqual([{ kind: "pronunciation", original: "get red", better: "gɛt rɛd", reasonZh: "red 的 r 要捲舌" }]);
  });

  it("follows the class on screen in the background, on the same connection", async () => {
    const { teacher, seen } = build();
    await teacher.start();
    hear("It was fine.");
    speak("Great!");
    tool("mark_progress", { section: 1, question: 2 });
    await settle();
    expect(api.moveClass).toHaveBeenCalledWith("s1", { action: "mark", section: 1, question: 2 });
    expect(seen.position?.question).toBe("Any plans?");
    expect(link().socket.sendToolResponse.mock.calls[0]![0].functionResponses[0]).toMatchObject({ scheduling: "SILENT", response: { output: expect.stringMatching(/^ok/) } });
    api.moveClass.mockResolvedValueOnce({ position: at({ sectionId: "st", sectionTitle: "Short Talk" }) });
    tool("mark_progress", { section: 2, question: 0 });
    done();
    audio.end();
    await settle();
    expect(seen.position?.sectionTitle).toBe("Short Talk");
    expect(links).toHaveLength(1);
    expect(api.connectLive).toHaveBeenCalledTimes(1);
  });

  it("does not trouble the teacher when a marker fails", async () => {
    const { teacher, seen } = build();
    await teacher.start();
    api.moveClass.mockRejectedValueOnce(new ApiError("SECTION_NOT_FOUND", "找不到", 404));
    tool("mark_progress", { section: 9, question: 1 });
    await settle();
    expect(link().socket.sendToolResponse.mock.calls[0]![0].functionResponses[0].response).toEqual({ output: "not shown" });
    expect(seen.failed).toEqual([]);
  });

  it("tells the same teacher when the student opens another section", async () => {
    const { teacher } = build();
    await teacher.start();
    speak("How was");
    api.moveClass.mockResolvedValueOnce({ position: at({ sectionId: "st", sectionTitle: "Short Talk" }) });
    await teacher.goTo("st");
    expect(audio.playing).toBe(false);
    expect(links).toHaveLength(1);
    expect(link().socket.sendClientContent.mock.calls.at(-1)![0].turns[0].parts[0].text).toContain('"Short Talk"');
  });

  it("updates the screen when the server recognises the question", async () => {
    const { teacher, seen } = build();
    await teacher.start();
    api.saveLiveTurn.mockResolvedValueOnce({ position: at({ questionIndex: 1, question: "Any plans?" }) });
    speak("Any plans?");
    done();
    await settle();
    expect(seen.position?.questionIndex).toBe(1);
  });

  describe("when the teacher stops without giving the student anything to do", () => {
    const notes = () => link().socket.sendClientContent.mock.calls.filter((c) => c[0].turns[0].parts[0].text.startsWith("(Class note"));

    it("gets her going at once if she is waiting for a tool", async () => {
      const { teacher } = build();
      await teacher.start();
      hear("I try not to go overboard when I drink.");
      speak("That is a wonderful sentence and shows you really understand the phrase.");
      tool("mark_progress", { section: 1, question: 2 });
      done();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(notes()).toHaveLength(0); // still talking
      audio.end();
      await vi.advanceTimersByTimeAsync(500);
      expect(notes()).toHaveLength(1);
    });

    it("waits a little after a plain comment, and not at all if the student speaks", async () => {
      const { teacher } = build();
      await teacher.start();
      speak("That is a nice idea.");
      done();
      audio.end();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(notes()).toHaveLength(0);
      for (let i = 0; i < 10; i++) audio.mic(new Int16Array(640), 0.2); // before any transcript arrives
      await vi.advanceTimersByTimeAsync(10_000);
      expect(notes()).toHaveLength(0);
    });

    it("leaves the student alone after a question, a request or a role-play line", async () => {
      api.connectLive.mockResolvedValue({ token: "t", model: "m", expiresAt: "", position: at(), script: ["That sounds uncomfortable."] });
      const { teacher } = build();
      await teacher.start();
      for (const line of ["Do you like it?", "Now try it slowly.", "Oh. That sounds uncomfortable."]) {
        speak(line);
        tool("mark_progress", { section: 1, question: 1 });
        done();
        audio.end();
        await vi.advanceTimersByTimeAsync(10_000);
      }
      expect(notes()).toHaveLength(0);
    });

    it("recovers when the service never ends her turn, and gives up after two pushes", async () => {
      const { teacher, seen } = build();
      await teacher.start();
      speak("Good job.");
      audio.end();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(notes()).toHaveLength(1);
      for (let i = 0; i < 4; i++) {
        speak("Good job.");
        done();
        audio.end();
        await vi.advanceTimersByTimeAsync(10_000);
      }
      expect(notes()).toHaveLength(2);
      expect(seen.states.at(-1)).toBe("listening");
      teacher.goOn();
      expect(notes()).toHaveLength(3);
    });
  });

  describe("captions", () => {
    let caption: { socket: { [K in keyof LiveSocket]: ReturnType<typeof vi.fn> }; message(m: object): void; drop(reason?: string): void };
    const write = (text: string) => caption.message({ serverContent: { inputTranscription: { text } } });
    const talk = (ms: number, level = 0.2) => {
      for (let t = 0; t < ms; t += 40) audio.mic(new Int16Array(640), level);
    };
    /** The captions connection opens first in `links`; the teacher's stays the latest. */
    async function begin() {
      api.connectLive.mockResolvedValue({ token: "t", model: "m", expiresAt: "", position: at(), captions: { token: "c", model: "x-transcribe" } });
      const built = build();
      await built.teacher.start();
      await settle();
      caption = links[0]!;
      expect(links).toHaveLength(2);
      speak("How is your wife?");
      done();
      audio.end();
      await settle();
      return built;
    }
    const saved = () => api.saveLiveTurn.mock.calls.map((c) => [c[1].student, c[1].teacher]).slice(1);

    it("shows and saves the student's own words, not the teacher connection's version", async () => {
      const { seen } = await begin();
      talk(800);
      expect(caption.socket.sendRealtimeInput).toHaveBeenCalledWith({ audio: expect.anything() });
      talk(1_400, 0.001);
      expect(caption.socket.sendRealtimeInput).toHaveBeenLastCalledWith({ audioStreamEnd: true });
      hear("When my wife drinks, she usually laughs a lot.");
      write("When my wife gets drunk, she usually laughs a lot, even when nothing is funny.");
      speak("Ha, a happy drunk! What does she laugh about?");
      done();
      await vi.advanceTimersByTimeAsync(1_600);
      expect(saved()).toEqual([["When my wife gets drunk, she usually laughs a lot, even when nothing is funny.", "Ha, a happy drunk! What does she laugh about?"]]);
      expect([...seen.exchanges.values()].at(-1)!.student).toContain("gets drunk");
    });

    it("writes nothing when the student only made thinking sounds", async () => {
      await begin();
      talk(800);
      write("Uh... uh, um.");
      hear("Stop drinking more alcohol to avoid feeling worse.");
      speak("Take your time.");
      done();
      await vi.advanceTimersByTimeAsync(3_100);
      expect(saved()).toEqual([[null, "Take your time."]]);
    });

    it("waits for a caption that comes after a quick reply", async () => {
      const { seen } = await begin();
      talk(800);
      hear("Wrong words.");
      speak("Nice! And then?");
      done();
      await settle();
      expect(saved()).toEqual([]);
      write("We stayed home.");
      await vi.advanceTimersByTimeAsync(1_600);
      expect(saved()).toEqual([["We stayed home.", "Nice! And then?"]]);
      expect([...seen.exchanges.values()].at(-1)).toMatchObject({ student: "We stayed home.", teacher: "Nice! And then?" });
    });

    it("puts an interruption in the next exchange", async () => {
      await begin();
      speak("Let me tell you a long story about");
      talk(800);
      link().message({ serverContent: { interrupted: true } });
      write("Wait, what does it mean?");
      done();
      speak("Sure! Which word?");
      done();
      await vi.advanceTimersByTimeAsync(1_600);
      expect(saved()).toEqual([
        [null, "Let me tell you a long story about"],
        ["Wait, what does it mean?", "Sure! Which word?"],
      ]);
    });

    it("falls back to the teacher connection's version when captions are gone or never worked", async () => {
      await begin();
      talk(800);
      hear("I was busy.");
      speak("I see. Why?");
      done();
      await vi.advanceTimersByTimeAsync(8_100);
      expect(saved()).toEqual([["I was busy.", "I see. Why?"]]);
      caption.socket.sendRealtimeInput.mockClear();
      audio.end();
      hear("Work.");
      speak("Oh no. What happened?");
      done();
      await settle();
      expect(saved().at(-1)).toEqual(["Work.", "Oh no. What happened?"]);
    });

    const interim = (text: string) => caption.message({ serverContent: { interimInputTranscription: { text } } });
    const last = (seen: { exchanges: Map<string, SpokenExchange> }) => [...seen.exchanges.values()].at(-1)!;

    it("keeps every piece of an answer, also those that come after her reply", async () => {
      const { seen } = await begin();
      talk(800);
      interim("We went to Cost");
      expect(last(seen).student).toBe("We went to Cost");
      write("We went to Costco and");
      speak("Oh, Costco! What did you get?");
      done();
      await vi.advanceTimersByTimeAsync(1_000);
      write("bought some milk.");
      await vi.advanceTimersByTimeAsync(1_000);
      interim("And two");
      write("And two chickens.");
      await vi.advanceTimersByTimeAsync(1_600);
      expect(saved()).toEqual([["We went to Costco and bought some milk. And two chickens.", "Oh, Costco! What did you get?"]]);
    });

    it("never leaves an answered line blank: shows the rough version, then the real words", async () => {
      const { seen } = await begin();
      talk(800);
      write("I am fine.");
      speak("Good! Any plans?");
      done();
      await vi.advanceTimersByTimeAsync(1_600);
      audio.end();
      talk(1_400, 0.001);
      await vi.advanceTimersByTimeAsync(1_000);
      talk(800);
      hear("No plans.");
      speak("That keeps things flexible! How often do you shop?");
      done();
      await vi.advanceTimersByTimeAsync(2_600);
      expect(last(seen)).toMatchObject({ student: "No plans.", rough: true });
      write("I have no plan for this week.");
      await vi.advanceTimersByTimeAsync(1_600);
      expect(last(seen).student).toBe("I have no plan for this week.");
      expect(last(seen).rough).toBeUndefined();
      expect(saved().at(-1)![0]).toBe("I have no plan for this week.");
    });

    it("gives new speech its own exchange while the last one still waits", async () => {
      await begin();
      talk(800);
      speak("Hm?");
      done();
      audio.end();
      talk(1_400, 0.001);
      talk(800);
      await vi.advanceTimersByTimeAsync(1_000);
      write("Second answer.");
      speak("I see. And you?");
      done();
      await vi.advanceTimersByTimeAsync(1_600);
      expect(saved()).toEqual([[null, "Hm?"], ["Second answer.", "I see. And you?"]]);
    });

    const toTeacher = () => link().socket.sendRealtimeInput.mock.calls.length;

    it("does not hand her the silence while the student is looking for words", async () => {
      await begin();
      talk(800);
      interim("Uh...");
      const before = toTeacher();
      talk(5_000, 0.001);
      expect((toTeacher() - before) * 40).toBeLessThan(400);
      // The student goes on: she hears it at once, and a finished sentence ends as usual.
      talk(800);
      interim("Uh... I went home.");
      const after = toTeacher();
      talk(2_000, 0.001);
      expect((toTeacher() - after) * 40).toBeGreaterThanOrEqual(2_000);
    });

    it("gives up waiting after a while, sooner after half a sentence", async () => {
      await begin();
      talk(800);
      interim("We went to Costco and");
      const before = toTeacher();
      talk(5_000, 0.001);
      const sent = (toTeacher() - before) * 40;
      expect(sent).toBeGreaterThan(1_500);
      expect(sent).toBeLessThan(2_800);
    });

    it("sends her back when she skips a question that got only thinking sounds", async () => {
      api.connectLive.mockResolvedValue({ token: "t", model: "m", expiresAt: "", position: at(), sections: ["wu"], captions: { token: "c", model: "x-transcribe" } });
      const { teacher } = build();
      await teacher.start();
      await settle();
      caption = links[0]!;
      speak("How was your week?");
      done();
      audio.end();
      talk(800);
      write("Uh...");
      hear("It was good.");
      speak("Great! Any plans for this week?");
      tool("mark_progress", { section: 1, question: 2 });
      await settle();
      done();
      audio.end();
      await vi.advanceTimersByTimeAsync(500);
      expect(api.moveClass).not.toHaveBeenCalled();
      expect(link().socket.sendClientContent.mock.calls.at(-1)![0].turns[0].parts[0].text).toContain("has not answered yet");
    });

    it("keeps speech while the captions reconnect", async () => {
      await begin();
      caption.drop();
      talk(800);
      await vi.advanceTimersByTimeAsync(600);
      const next = links.at(-1)!;
      expect(next.socket.sendRealtimeInput).toHaveBeenCalledWith({ audio: expect.anything() });
    });
  });

  it("shows no tool call she wrote into her speech, but follows it", async () => {
    const { teacher, seen } = build();
    await teacher.start();
    speak("How was your week?<con");
    expect([...seen.exchanges.values()].at(-1)!.teacher).toBe("How was your week?");
    speak("text>### Action: mark_progress({question: 1, section: 1})</context>");
    done();
    await settle();
    expect([...seen.exchanges.values()].at(-1)!.teacher).toBe("How was your week?");
    expect(api.saveLiveTurn.mock.calls[0]![1].teacher).toBe("How was your week?");
    expect(api.moveClass).toHaveBeenCalledWith("s1", { action: "mark", section: 1, question: 1 });
  });

  it("corrects only what the student really said", () => {
    const said = "Yes, I always make a shopping list before I go to supermarket.";
    const better = "I always make a shopping list before I go to the supermarket.";
    expect(checkCorrections([{ original: "Always do. Make a shopping list before I go to supermarket.", better, reasonZh: "加上主詞" }], said)).toEqual([{ original: said, better }]);
    expect(checkCorrections([{ original: "I go to supermarket", better: "I go to the supermarket", reasonZh: "冠詞" }], said)).toHaveLength(1);
    expect(checkCorrections([{ original: "I make shopping list", better: "I always make a shopping list" }], said)).toEqual([]);
  });

  it("tells thinking sounds from words", () => {
    for (const s of ["Uh...", "um, uh", "呃呃呃呃", "痾痾痾", "Hmm."]) expect(isFiller(s)).toBe(true);
    for (const s of ["Uh, I think so.", "Umbrella", "Her", "我", "Ah, yes", "A"]) expect(isFiller(s)).toBe(false);
  });

  it("hears when a sentence is not finished", () => {
    for (const t of ["Um", "I went there because", "I like the", "We went to Costco and...", "I think, uh", "We went to"]) expect(isThinking(t)).toBe(true);
    for (const t of ["", "I went home.", "Yes", "Yes, I am.", "It is what I like.", "My wife laughs a lot"]) expect(isThinking(t)).toBe(false);
  });

  it("knows what hands the turn to the student", () => {
    expect(handsOver("Great! What about you?")).toBe(true);
    expect(handsOver("你可以說 I was tired. 換你試試。")).toBe(true);
    expect(handsOver("That is a wonderful sentence and shows you really understand the phrase.")).toBe(false);
  });

  it("puts a space between two stretches of speech", () => {
    expect(joined("That is the end!", "You did well")).toBe("That is the end! You did well");
    expect(joined("It costs 3.", "5 dollars")).toBe("It costs 3.5 dollars");
    expect(joined(null, "Hi")).toBe("Hi");
    expect(joined("wa", "ter")).toBe("water");
  });

  describe("a teacher in a hurry", () => {
    const results = () => link().socket.sendToolResponse.mock.calls.map((c) => c[0].functionResponses[0].response.output as string);
    const lastSent = () => link().socket.sendClientContent.mock.calls.at(-1)![0].turns[0].parts[0].text as string;
    const answer = async (words: string, reply: string) => {
      hear(words);
      speak(reply);
      done();
      audio.end();
      await settle();
    };

    it("is told silently when she leaves a question too soon or never helps with pronunciation", async () => {
      const { teacher } = build();
      await teacher.start();
      api.moveClass.mockResolvedValueOnce({ position: at({ questionIndex: 1 }) }).mockResolvedValueOnce({ position: at({ questionIndex: 2 }) });
      hear("Good.");
      speak("Nice! Any plans?");
      tool("mark_progress", { section: 1, question: 2 });
      await settle();
      expect(results()[0]).toContain("after 1 answer.");
      done();
      audio.end();
      for (const n of [1, 2, 3]) await answer(`Answer ${n}.`, "Really? Why?");
      hear("Four.");
      speak("How often do you shop?");
      tool("mark_progress", { section: 1, question: 3 });
      await settle();
      expect(results()[1]).not.toContain("You left");
      expect(results()[1]).toContain("pronunciation");
      expect(link().socket.sendToolResponse.mock.calls[1]![0].functionResponses[0].scheduling).toBe("SILENT");
    });

    it("cannot end the class with sections left, unless the student wants to or she insists", async () => {
      api.connectLive.mockResolvedValue({ token: "t", model: "m", expiresAt: "", position: at(), sections: ["wu", "talk"] });
      const { teacher, seen } = build();
      await teacher.start();
      hear("I like it.");
      speak("Great work today. Goodbye!");
      tool("end_lesson");
      await settle();
      done();
      audio.end();
      await vi.advanceTimersByTimeAsync(500);
      expect(seen.finished).toBe(0);
      expect(lastSent()).toContain("the class is not over");
      speak("Goodbye!");
      tool("end_lesson");
      await settle();
      done();
      audio.end();
      await settle();
      expect(seen.finished).toBe(1);

      const second = build();
      await second.teacher.start();
      hear("Sorry, I have to go now.");
      speak("Sure, goodbye!");
      tool("end_lesson");
      await settle();
      done();
      audio.end();
      await settle();
      expect(second.seen.finished).toBe(1);
    });

    it("checks pronunciation when the student asks on screen", async () => {
      const { teacher } = build();
      await teacher.start();
      teacher.checkSpeech!();
      expect(lastSent()).toContain("check my pronunciation");
    });
  });

  it("ends the class after the goodbye", async () => {
    const { teacher, seen } = build();
    await teacher.start();
    hear("Bye.");
    speak("Goodbye!");
    tool("end_lesson");
    await settle();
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
      saveLiveTurn: vi.fn(async (): Promise<{ position: ClassPosition | null }> => ({ position: null })),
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
