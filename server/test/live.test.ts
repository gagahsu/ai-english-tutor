import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { openDatabase, type Db } from "../src/db.js";
import { liveRateLimited } from "../src/errors.js";
import { findPage } from "../src/lessons/pages.js";
import { getLesson, updateSectionContent } from "../src/lessons/repository.js";
import { checked, printedText } from "../src/lessons/study.js";
import { askedQuestion } from "../src/live/engine.js";
import { captionConfig, liveConfig } from "../src/live/gemini.js";
import { dialogue } from "../src/live/prompt.js";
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
  captionError: Error | null = null;
  async createCaptionToken() {
    if (this.captionError) throw this.captionError;
    return { token: "auth_tokens/captions", model: "fake-transcribe", expiresAt: "2026-12-30T00:00:00Z" };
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
  });

  it("keeps words to pronounce apart from corrected sentences, each once", async () => {
    const { id } = await open();
    const red = { kind: "pronunciation", original: "park", better: "pɑrk", reasonZh: "嘴巴張大，尾音捲舌" };
    await say(id, "p1", { corrections: [{ original: "I go park yesterday.", better: "I went to the park yesterday." }, red] }).expect(200);
    await say(id, "p2", { corrections: [red] }).expect(200);
    llm.reply(JSON.stringify({ overviewZh: "好。", naturalExpressions: [], nextSteps: [] }));
    const { summary } = (await request(app).post(`/api/sessions/${id}/finish`).expect(200)).body;
    expect(summary.corrections.map((c: { type: string; original: string }) => [c.type, c.original])).toEqual([
      ["expression", "I go park yesterday."],
      ["pronunciation", "park"],
    ]);
  });

  it("saves the teacher's opening line once although no student spoke", async () => {
    const { id } = await open();
    await say(id, "o", { student: null }).expect(200);
    await say(id, "o", { student: null }).expect(200);
    expect((await request(app).get(`/api/sessions/${id}`)).body.turns).toHaveLength(1);
    await say(id, "x", { student: null, teacher: null }).expect(400);
  });

  it("gives one teacher the whole class, and everything said so far when she reconnects", async () => {
    const { id } = await open();
    for (let i = 0; i < 15; i++) await say(id, `r${i}`, { student: `Student line ${i}.`, teacher: `Teacher line ${i}.` });
    await move(id, { action: "mark", section: 2, question: 1 });
    await request(app).post(`/api/sessions/${id}/live/connect`).expect(200);
    const prompt = live.setups[0]!.systemInstruction;
    for (const title of ["Warm-up", "Short Talk", "Vocabulary", "Gramma"]) expect(prompt).toMatch(new RegExp(`=== Section \\d: "${title}"`));
    expect(prompt).toContain("Student: Student line 0.");
    expect(prompt.indexOf("line 0.")).toBeLessThan(prompt.indexOf("line 14."));
    expect(prompt).toContain('now at section 2 ("Short Talk"), question 1');
    expect(prompt).toContain("Do not greet again");
    expect(prompt).toContain("Never add disclaimers");
  });

  it("adds a captions connection, and goes on without one", async () => {
    const { id } = await open();
    const connect = () => request(app).post(`/api/sessions/${id}/live/connect`).expect(200);
    expect((await connect()).body.captions).toMatchObject({ token: "auth_tokens/captions" });
    live.captionError = liveRateLimited();
    expect((await connect()).body).toMatchObject({ captions: null, token: "auth_tokens/2" });
  });

  it("lets the student put right what was written down, which then counts as reviewed", async () => {
    const { id } = await open();
    await say(id, "r1", { student: "When my wife drinks, she usually laughs a lot." });
    const edit = (requestId: string, text: string) => request(app).patch(`/api/sessions/${id}/live/turns/${requestId}`).send({ text });
    await edit("r1", "When my wife gets drunk, she laughs a lot.").expect(204);
    await edit("nope", "x").expect(404);
    await edit("r1", " ").expect(400);
    expect((await request(app).get(`/api/sessions/${id}`)).body.turns[0]).toMatchObject({ text: "When my wife gets drunk, she laughs a lot.", verifiedByStudent: true });
    llm.reply(JSON.stringify({ overviewZh: "好。", naturalExpressions: [], nextSteps: [] }));
    await request(app).post(`/api/sessions/${id}/finish`).expect(200);
    expect(llm.requests.at(-1)!.messages[1]!.content).toContain("Student: When my wife gets drunk");
  });

  it("follows the places the teacher marks, and only real ones", async () => {
    const { id } = await open();
    const mark = async (section: number, question: number) => (await move(id, { action: "mark", section, question }).expect(200)).body.position;
    expect(await mark(1, 2)).toMatchObject({ sectionTitle: "Warm-up", question: "Any plans?" });
    // Opening the section she is already in keeps the question.
    expect(await mark(1, 0)).toMatchObject({ question: "Any plans?" });
    expect(await mark(2, 0)).toMatchObject({ sectionTitle: "Short Talk", questionIndex: 0 });
    expect(await mark(2, 99)).toMatchObject({ sectionTitle: "Short Talk", questionIndex: 0 });
    await move(id, { action: "mark", section: 99, question: 1 }).expect(404);
    expect((await move(id, { action: "go_to", sectionId: section("Gramma").id })).body.position.sectionTitle).toBe("Gramma");
    await move(id, { action: "go_to", sectionId: "nope" }).expect(404);
  });

  it("notices a question the teacher forgot to mark", async () => {
    const { id } = await open();
    expect((await say(id, "a", { teacher: "Nice! So, do you have any plans?" })).body.position).toMatchObject({ questionIndex: 1 });
    expect((await say(id, "b", { teacher: "Sounds fun! With whom?" })).body.position).toBeNull();
    expect((await request(app).get(`/api/sessions/${id}`)).body.questionIndex).toBe(1);
    const lesson = getLesson(db, lessonId)!;
    expect(askedQuestion(lesson, { sectionId: section("Warm-up").id, questionIndex: 1, followUps: 0, pendingAssistance: null }, "How was your week?")).toBeNull();
  });

  it("completes the lesson after the last section, but keeps the place when the student leaves early", async () => {
    const early = await open();
    expect((await move(early.id, { action: "end" })).body.position).toMatchObject({ state: "active", sectionTitle: "Warm-up" });
    const { id } = await open("Gramma");
    expect((await move(id, { action: "end" })).body.position.state).toBe("completed");
    await move(id, { action: "end" }).expect(409);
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

describe("choosing a teacher", () => {
  const setup = () => live.setups.at(-1)!;
  it("teaches as the chosen person, also in a class that is continued", async () => {
    const { id } = await open();
    await request(app).post(`/api/sessions/${id}/live/connect`).expect(200);
    expect(setup()).toMatchObject({ voice: "Kore", systemInstruction: expect.stringContaining("You are Zoe") });
    await request(app).put("/api/settings").send({ teacher: "grace" }).expect(200);
    await request(app).post(`/api/sessions/${id}/live/connect`).expect(200);
    expect(setup()).toMatchObject({ voice: "Sulafat", systemInstruction: expect.stringContaining("You are Grace") });
    expect(setup().systemInstruction).not.toContain("Waffles");
    await request(app).put("/api/settings").send({ teacherVoice: "Puck" }).expect(200);
    await request(app).post(`/api/sessions/${id}/live/connect`).expect(200);
    expect(setup().voice).toBe("Puck");
    await request(app).put("/api/settings").send({ teacherVoice: "Nobody" }).expect(400);
  });

  it("lists the choices, and lets one be heard without saving or teaching anything", async () => {
    const { body } = await request(app).get("/api/teachers").expect(200);
    expect(body.voices).toHaveLength(30);
    expect(body.teachers.map((t: { name: string }) => t.name)).toEqual(["Zoe", "Owen", "Maya", "Grace"]);
    for (const t of body.teachers) expect(body.voices.map((v: { name: string }) => v.name)).toContain(t.voice);
    const choice = { teacher: "custom", teacherVoice: "Fenrir", customTeacherName: "Leo", customTeacherAbout: "紐約的廚師，愛開玩笑" };
    expect((await request(app).post("/api/teachers/preview").send(choice).expect(200)).body.token).toBeTruthy();
    expect(setup()).toMatchObject({ voice: "Fenrir", tools: [] });
    expect(setup().systemInstruction).toContain("紐約的廚師");
    expect(liveConfig(setup()).tools).toBeUndefined();
    expect((await request(app).get("/api/settings")).body.teacher).toBe("zoe");
  });
});

describe("the teacher's memory", () => {
  const finish = async (id: string, notes: string[]) => {
    llm.reply(JSON.stringify({ overviewZh: "好。", naturalExpressions: [], nextSteps: [], notes }));
    await request(app).post(`/api/sessions/${id}/finish`).expect(200);
  };
  const prompt = async (id: string) => {
    await request(app).post(`/api/sessions/${id}/live/connect`).expect(200);
    return live.setups.at(-1)!.systemInstruction;
  };
  const notes = async () => (await request(app).get("/api/notes").expect(200)).body.notes as { id: string; text: string }[];

  it("knows nothing in the first class, then brings up what was said and got wrong before", async () => {
    const first = await open();
    expect(await prompt(first.id)).toContain("Do not pretend to remember");
    await say(first.id, "a", { student: "I will go to Okinawa next month.", corrections: [{ original: "I will go Okinawa", better: "I will go to Okinawa" }] });
    await finish(first.id, ["He plans to go to Okinawa next month."]);

    const second = await open();
    const text = await prompt(second.id);
    expect(text).toContain("He plans to go to Okinawa next month.");
    expect(text).toContain('"I will go Okinawa" -> "I will go to Okinawa"');
    expect(text).toContain("You are Zoe");
  });

  it("keeps one note per fact, in its newest wording", async () => {
    const first = await open();
    await say(first.id, "a");
    await finish(first.id, ["He plans to visit Okinawa with his kids.", "He likes board games."]);
    const second = await open();
    await say(second.id, "b");
    await finish(second.id, ["He plans to visit Okinawa with his kids in March."]);
    expect(llm.requests.at(-1)!.messages[1]!.content).toContain("He likes board games.");
    expect((await notes()).map((n) => n.text)).toEqual(["He plans to visit Okinawa with his kids in March.", "He likes board games."]);
  });

  it("forgets what the student removes, and everything with the records", async () => {
    const { id } = await open();
    await say(id, "a");
    await finish(id, ["He likes tea.", "He has a cat."]);
    const [one] = await notes();
    await request(app).delete(`/api/notes/${one!.id}`).expect(204);
    await request(app).delete(`/api/notes/${one!.id}`).expect(404);
    expect(await notes()).toHaveLength(1);
    await request(app).delete("/api/sessions?confirm=all").expect(200);
    expect(await notes()).toEqual([]);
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

it("tells the browser the printed role-play lines, and nothing from the answer key", async () => {
  db.prepare("UPDATE sections SET source_markdown = ? WHERE id = ?").run("Emma: A drink?\nKen: No.\nEmma: Why?\nKen: I get red.\n[Answer key]\nKen: SECRET.", section("Short Talk").id);
  const { id } = await open();
  expect((await request(app).post(`/api/sessions/${id}/live/connect`).expect(200)).body.script).toEqual(["A drink?", "No.", "Why?", "I get red."]);
});

describe("role-play script", () => {
  it("is read from the handout, with wrapped lines joined and nothing after it", () => {
    expect(dialogue("Read together.\nEmma: Do you want to\nhave a drink?\nKen: I'm not sure.\nEmma: Oh really?\nKen: Yes!\nWhy does Ken get red?")).toEqual([
      { speaker: "Emma", text: "Do you want to have a drink?" },
      { speaker: "Ken", text: "I'm not sure." },
      { speaker: "Emma", text: "Oh really?" },
      { speaker: "Ken", text: "Yes!" },
    ]);
  });
  it("is not mistaken for labels", () => {
    expect(dialogue("Example: I am tired.\nNote: use it often.\nTip: say it aloud.\nAnswer: B.")).toEqual([]);
  });
});

it("tells speech recognition nothing about the lesson", () => {
  const config = liveConfig({ systemInstruction: "x", tools: [], voice: "Kore" });
  expect(config.inputAudioTranscription).toEqual({});
  expect(captionConfig).toEqual({ responseModalities: ["TEXT"], inputAudioTranscription: { languageCodes: [], mode: "VERBATIM" } });
});

it("remembers a long class, never waits for tools, and gives a learner time to think", () => {
  const config = liveConfig({ systemInstruction: "x", tools: [{ name: "mark_progress", description: "d" }], voice: "Kore" });
  expect(Number(config.contextWindowCompression?.triggerTokens)).toBeGreaterThanOrEqual(40_000);
  expect(JSON.stringify(config.tools)).toContain('"behavior":"NON_BLOCKING"');
  expect(config.realtimeInputConfig?.automaticActivityDetection?.silenceDurationMs).toBeGreaterThanOrEqual(1_000);
});
