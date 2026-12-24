import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { openDatabase } from "../src/db.js";
import { getLesson, updateSectionContent } from "../src/lessons/repository.js";
import type { SttProvider, TranscriptionRequest } from "../src/stt/provider.js";
import { buildPrompt, cleanTranscript, createWhisperProvider } from "../src/stt/whisper.js";
import { FakeGateway, sampleLessonBlocks } from "./fixtures.js";

const wav = Buffer.from("RIFF-fake-audio");

function whisper(respond: () => Response | Promise<Response>) {
  const calls: { url: string; form: FormData }[] = [];
  const logs: string[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, form: init.body as FormData });
    return respond();
  }) as unknown as typeof globalThis.fetch;
  return { calls, logs, stt: createWhisperProvider({ url: "http://127.0.0.1:8080/", fetch, log: (l) => logs.push(l) }) };
}

describe("whisper provider", () => {
  it("sends the audio with language and vocabulary, and never logs the text", async () => {
    const { stt, calls, logs } = whisper(() => Response.json({ text: " I forget bring my\n passport.\n" }));
    expect(await stt.transcribe({ audio: wav, language: "en-US", vocabulary: ["boarding pass"] })).toBe("I forget bring my passport.");
    expect(calls[0]!.url).toBe("http://127.0.0.1:8080/inference");
    expect(calls[0]!.form.get("language")).toBe("en");
    expect(calls[0]!.form.get("prompt")).toBe("Vocabulary: boarding pass.");
    expect((calls[0]!.form.get("file") as File).size).toBe(wav.length);
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain("passport");
  });

  it("tells an unreachable server from a failed recording", async () => {
    const req = { audio: wav, language: "en-US" as const, vocabulary: [] };
    const down = whisper(() => Promise.reject(new TypeError("fetch failed")));
    await expect(down.stt.transcribe(req)).rejects.toMatchObject({ code: "STT_UNREACHABLE" });
    expect(await down.stt.ready()).toBe(false);
    await expect(whisper(() => new Response("oops", { status: 500 })).stt.transcribe(req)).rejects.toMatchObject({ code: "STT_FAILED" });
    expect(await whisper(() => new Response("{}", { status: 503 })).stt.ready()).toBe(false);
  });

  it("drops the annotations Whisper writes for non-speech", () => {
    expect(cleanTranscript(" [BLANK_AUDIO]\n")).toBe("");
    expect(cleanTranscript("(字幕製作:貝爾)\n")).toBe("");
    expect(cleanTranscript("Hello. [Pause]\n I'm fine.")).toBe("Hello. I'm fine.");
  });

  it("asks for Traditional Chinese and limits the prompt length", () => {
    expect(buildPrompt("zh-TW", [])).toContain("繁體中文");
    expect(buildPrompt("en-US", [])).toBe("");
    expect(buildPrompt("en-US", Array.from({ length: 500 }, (_, i) => `term ${i}`)).length).toBeLessThan(430);
  });
});

describe("speech-to-text API", () => {
  it("transcribes with the lesson's visible vocabulary only", async () => {
    const db = openDatabase(":memory:");
    const gateway = new FakeGateway();
    gateway.addLesson("A2 基礎會話c 3/10", sampleLessonBlocks());
    const seen: TranscriptionRequest[] = [];
    const stt: SttProvider = {
      ready: async () => true,
      transcribe: async (r) => {
        seen.push(r);
        return "hello";
      },
    };
    const app = createApp({ db, notion: { gateway, databaseId: "db" }, llm: null, stt });
    const lessonId = (await request(app).post("/api/lessons/sync").expect(200)).body.lessons[0].id as string;
    const section = getLesson(db, lessonId)!.sections.find((s) => s.title === "Vocabulary")!;
    updateSectionContent(db, lessonId, section.id, {
      prompts: ["q"],
      vocabulary: [{ term: "suitcase" }],
      referenceAnswers: [{ answer: "SECRET-ANSWER" }],
    });
    const post = (query: string) => request(app).post(`/api/stt/transcribe?${query}`).set("Content-Type", "audio/wav");

    expect((await request(app).get("/api/stt/status")).body).toEqual({ configured: true, ok: true });
    expect((await post(`language=en-US&lessonId=${lessonId}`).send(wav).expect(200)).body).toEqual({ text: "hello" });
    expect(seen[0]!.audio.equals(wav)).toBe(true);
    expect(seen[0]!.vocabulary).toContain("suitcase");
    expect(JSON.stringify(seen[0]!.vocabulary)).not.toContain("SECRET");

    await post("language=fr").send(wav).expect(400);
    expect((await post("language=en-US").expect(400)).body.error.code).toBe("NO_AUDIO");
  });

  it("reports when Whisper is not configured", async () => {
    const app = createApp({ db: openDatabase(":memory:"), notion: null, llm: null });
    expect((await request(app).get("/api/stt/status")).body).toEqual({ configured: false, ok: false });
    const res = await request(app).post("/api/stt/transcribe?language=en-US").set("Content-Type", "audio/wav").send(wav).expect(503);
    expect(res.body.error.code).toBe("STT_NOT_CONFIGURED");
  });
});
