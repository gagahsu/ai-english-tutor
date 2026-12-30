import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { openDatabase, type Db } from "../src/db.js";
import { liveRateLimited } from "../src/errors.js";
import { findPage } from "../src/lessons/pages.js";
import { getLesson, updateSectionContent } from "../src/lessons/repository.js";
import { checked, printedText } from "../src/lessons/study.js";
import { liveConfig } from "../src/live/gemini.js";
import type { LiveProvider, LiveSetup } from "../src/live/provider.js";
import type { SttProvider, TranscribeRequest } from "../src/stt/provider.js";
import { FakeLlm, seedLesson, teacherJson } from "./fixtures.js";

class FakeLive implements LiveProvider {
  model = "fake-live";
  setups: LiveSetup[] = [];
  error: Error | null = null;
  async createToken(setup: LiveSetup) {
    if (this.error) throw this.error;
    this.setups.push(setup);
    return { token: `auth_tokens/${this.setups.length}`, model: this.model, expiresAt: "2026-12-30T00:00:00Z" };
  }
}
class FakeStt implements SttProvider {
  requests: TranscribeRequest[] = [];
  async transcribe(req: TranscribeRequest) {
    this.requests.push(req);
    return { text: "I went to the market." };
  }
}

const STUDY = {
  taskZh: "把片語和意思配對。",
  lines: [
    { en: "A bag for clothes.", zh: "裝衣服的袋子。" },
    { en: "Dragons invented umbrellas yesterday.", zh: "不在講義裡的句子。" },
  ],
  phrases: [{ term: "pack a suitcase", meaningZh: "打包行李", example: "I pack a suitcase at night.", exampleZh: "我晚上打包行李。" }],
  matching: { items: ["a bag for clothes", "a paper for travel"], options: [{ key: "a", text: "suitcase" }, { key: "b", text: "passport" }], answers: ["a", "b"] },
};

let db: Db;
let llm: FakeLlm;
let live: FakeLive;
let stt: FakeStt;
let app: ReturnType<typeof createApp>;
let lessonId: string;
const section = (title: string) => getLesson(db, lessonId)!.sections.find((s) => s.title === title)!;

beforeEach(() => {
  db = openDatabase(":memory:");
  lessonId = seedLesson(db, "pdf");
  updateSectionContent(db, lessonId, section("Warm-up").id, { prompts: ["How was your week?", "Any plans?"], vocabulary: [], referenceAnswers: [] });
  updateSectionContent(db, lessonId, section("Short Talk").id, {
    prompts: ["Have you ever traveled abroad?"],
    vocabulary: [{ term: "abroad", meaningZh: "國外" }],
    referenceAnswers: [{ prompt: "Have you ever traveled abroad?", answer: "SECRET-ANSWER" }],
  });
  llm = new FakeLlm();
  live = new FakeLive();
  stt = new FakeStt();
  app = createApp({ db, llm, live, stt });
});

const open = async (title = "Warm-up") =>
  (await request(app).post("/api/sessions").send({ lessonId, sectionId: section(title).id, live: true }).expect(201)).body as { id: string; turns: unknown[] };
const say = (id: string, requestId: string, extra: Record<string, unknown> = {}, title = "Warm-up") =>
  request(app)
    .post(`/api/sessions/${id}/live/turns`)
    .send({ requestId, sectionId: section(title).id, student: "I go park yesterday.", teacher: "Nice! With whom?", ...extra });
const move = (id: string, body: object) => request(app).post(`/api/sessions/${id}/live/progress`).send(body);

describe("live class", () => {
  it("opens without spending an LLM call and puts the teacher's material in the token only", async () => {
    const { id, turns } = await open("Short Talk");
    expect(turns).toEqual([]);
    expect(llm.requests).toHaveLength(0);

    const res = await request(app).post(`/api/sessions/${id}/live/connect`).expect(200);
    expect(res.body).toMatchObject({ token: "auth_tokens/1", model: "fake-live", position: { sectionTitle: "Short Talk", question: "Have you ever traveled abroad?", questionCount: 1 } });
    expect(JSON.stringify(res.body)).not.toContain("SECRET-ANSWER");
    expect(live.setups[0]!.systemInstruction).toContain("SECRET-ANSWER");
    expect(live.setups[0]!.systemInstruction).toContain("start of the class");
    expect(live.setups[0]!.vocabulary).toEqual(["abroad"]);
  });

  it("saves each exchange once, with corrections and phrases", async () => {
    const { id } = await open();
    const extra = {
      corrections: [
        { original: "I go park yesterday.", better: "I went to the park yesterday.", reasonZh: "過去式" },
        { original: "Same thing.", better: "same thing" },
      ],
      phrase: { english: "It was crowded.", meaningZh: "人很多" },
    };
    await say(id, "r1", extra).expect(200);
    await say(id, "r1", extra).expect(200);

    const view = (await request(app).get(`/api/sessions/${id}`).expect(200)).body;
    expect(view.turns).toHaveLength(2);
    expect(view.turns[0]).toMatchObject({ role: "student", inputLanguage: "conversation", verifiedByStudent: false });
    expect(view.turns[0].corrections).toEqual([expect.objectContaining({ suggestion: "I went to the park yesterday." })]);
    expect(view.turns[1].assistance).toEqual({ english: "It was crowded.", zhExplanation: "人很多" });
    // The next connection picks the class up where it was.
    await request(app).post(`/api/sessions/${id}/live/connect`).expect(200);
    expect(live.setups[0]!.systemInstruction).toContain("Student: I go park yesterday.");
    expect(live.setups[0]!.systemInstruction).toContain("Do not greet again");
  });

  it("saves the teacher's opening line once although no student spoke", async () => {
    const { id } = await open();
    await say(id, "o", { student: null }).expect(200);
    await say(id, "o", { student: null }).expect(200);
    expect((await request(app).get(`/api/sessions/${id}`)).body.turns).toHaveLength(1);
    await say(id, "x", { student: null, teacher: null }).expect(400);
  });

  it("nudges the teacher on when one question takes too long", async () => {
    const { id } = await open();
    for (const r of ["1", "2", "3"]) expect((await say(id, r)).body.nudge).toBeNull();
    expect((await say(id, "4")).body.nudge).toContain("next_question");
    expect((await move(id, { action: "next_question" })).body.position.questionIndex).toBe(1);
    expect((await say(id, "5")).body.nudge).toBeNull();
  });

  it("moves question by question, section by section, and ends the class", async () => {
    const { id } = await open();
    expect((await move(id, { action: "next_question" })).body).toMatchObject({ newSection: false, completed: false, position: { question: "Any plans?" } });
    const next = (await move(id, { action: "next_question" })).body;
    expect(next).toMatchObject({ newSection: true, position: { sectionTitle: "Short Talk" } });
    expect(next.teacher).toContain("move on to Short Talk");
    expect((await move(id, { action: "next_section" })).body.position.sectionTitle).toBe("Vocabulary");
    expect((await move(id, { action: "go_to", sectionId: section("Gramma").id })).body.position.sectionTitle).toBe("Gramma");
    await move(id, { action: "go_to", sectionId: "nope" }).expect(404);
    expect((await move(id, { action: "next_section" })).body).toMatchObject({ completed: true, position: { state: "completed" } });
    await move(id, { action: "next_question" }).expect(409);
  });

  it("reports missing setup and quota with their own codes", async () => {
    const { id } = await open();
    live.error = liveRateLimited();
    expect((await request(app).post(`/api/sessions/${id}/live/connect`).expect(429)).body.error.code).toBe("LIVE_RATE_LIMIT");
    const bare = createApp({ db, llm });
    expect((await request(bare).get("/api/voice/status")).body).toEqual({ live: { configured: false }, handsFree: { configured: false } });
    expect((await request(bare).post(`/api/sessions/${id}/live/connect`).expect(503)).body.error.code).toBe("LIVE_NOT_CONFIGURED");
  });

  it("reviews spoken answers after class and lets the student drop a misheard correction", async () => {
    const { id } = await open();
    await say(id, "r1", { corrections: [{ original: "I go park yesterday.", better: "I went to the park yesterday." }] });
    llm.reply(JSON.stringify({ overviewZh: "很好。", naturalExpressions: [], nextSteps: ["多說"] }));
    const { summary } = (await request(app).post(`/api/sessions/${id}/finish`).expect(200)).body;
    expect(summary).toMatchObject({ degraded: false, overviewZh: "很好。", stats: { answers: 1, corrections: 1 } });
    expect(llm.requests[0]!.messages[1]!.content).toContain("Student [heard]: I go park yesterday.");

    const res = await request(app).delete(`/api/sessions/${id}/corrections/${summary.corrections[0].id}`).expect(200);
    expect(res.body.summary).toMatchObject({ corrections: [], stats: { corrections: 0 } });
    await request(app).delete(`/api/sessions/${id}/corrections/${summary.corrections[0].id}`).expect(404);
  });
});

describe("hands-free fallback", () => {
  it("transcribes with the lesson's words as a hint, and corrects unreviewed speech", async () => {
    const { id } = await open("Short Talk");
    const heard = await request(app).post(`/api/sessions/${id}/transcribe`).set("Content-Type", "audio/wav").send(Buffer.from("RIFF")).expect(200);
    expect(heard.body).toEqual({ text: "I went to the market." });
    expect(stt.requests[0]!.hint).toContain("abroad");

    llm.reply(teacherJson({ teacherReply: "Where?", corrections: [{ type: "grammar", original: "I goed", suggestion: "I went", severity: "blocking" }] }));
    const turn = await request(app)
      .post(`/api/sessions/${id}/turns`)
      .send({ requestId: "h1", text: "I goed to Japan.", inputLanguage: "en-US", verifiedByStudent: false, conversation: true })
      .expect(200);
    expect(turn.body.student.corrections).toEqual([expect.objectContaining({ suggestion: "I went" })]);
  });
});

describe("study guide", () => {
  const study = (title: string) => request(app).post(`/api/lessons/${lessonId}/sections/${section(title).id}/study`);

  it("is written once, keeps only the handout's own lines and hides the matching answers", async () => {
    llm.reply(JSON.stringify(STUDY));
    const first = (await study("Vocabulary").expect(200)).body;
    expect((await study("Vocabulary").expect(200)).body).toEqual(first);
    expect(llm.requests).toHaveLength(1);
    expect(first.lines).toEqual([STUDY.lines[0]]);
    expect(first.matching).toEqual({ items: STUDY.matching.items, options: [{ key: "A", text: "suitcase" }, { key: "B", text: "passport" }] });

    const graded = await request(app).post(`/api/lessons/${lessonId}/sections/${section("Vocabulary").id}/match`).send({ picks: ["a", "A"] }).expect(200);
    expect(graded.body).toEqual({ results: [{ correct: true, answer: "A" }, { correct: false, answer: "B" }], score: 1, total: 2 });
  });

  it("needs no LLM for the warm-up, and reports a failure without breaking the class", async () => {
    expect((await study("Warm-up").expect(200)).body.lines).toEqual([]);
    llm.reply("nonsense", "nonsense");
    expect((await study("Vocabulary").expect(502)).body.error.code).toBe("STUDY_FAILED");
    llm.reply(JSON.stringify(STUDY));
    await study("Vocabulary").expect(200);
  });

  it("drops a matching exercise whose answers do not add up", () => {
    expect(checked({ ...STUDY, matching: { ...STUDY.matching, answers: ["a", "z"] } }, "a bag for clothes").matching).toBeNull();
  });

  it("never shows answers: no answer key, and generated blanks are blank again", () => {
    const base = { ...section("Vocabulary"), sourceMarkdown: "Tom goes to the ____.\n[Answer key]\nmarket" };
    expect(printedText({ source: "pdf" }, base)).toBe("Tom goes to the ____.");
    const generated = { ...base, sourceMarkdown: "Tom is kind and very kind.", referenceAnswers: [{ prompt: "Look at the reading. What word goes in blank 1?", answer: "kind" }] };
    expect(printedText({ source: "generated" }, generated)).toBe("Tom is ____ and very kind.");
  });
});

describe("handout page of a question", () => {
  const pages = [
    { number: 3, text: "Tom goes to the ____ and the ____." },
    { number: 4, text: "He buys ____ there.\nWhat do people do when they feel tired?" },
  ];
  it("finds numbered blanks and printed questions, else gives up", () => {
    expect(findPage(pages, "Look at blank 2. What word goes there?")).toBe(3);
    expect(findPage(pages, "Look at blank 3. What word goes there?")).toBe(4);
    expect(findPage(pages, "What do people do when they feel tired?")).toBe(4);
    expect(findPage(pages, "Do elephants enjoy swimming pools?")).toBeNull();
  });
});

it("keeps the Gemini context small and gives a learner time to think", () => {
  const config = liveConfig({ systemInstruction: "x", tools: [{ name: "next_question", description: "d", wait: true }], vocabulary: [] }, "Kore");
  expect(config.contextWindowCompression).toEqual({ triggerTokens: "16000", slidingWindow: { targetTokens: "8000" } });
  expect(config.realtimeInputConfig?.automaticActivityDetection?.silenceDurationMs).toBeGreaterThanOrEqual(1_000);
});
