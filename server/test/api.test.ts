import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { openDatabase, type Db } from "../src/db.js";
import { handoutSchema } from "../src/lessons/generate.js";
import { getLesson, updateSectionContent } from "../src/lessons/repository.js";
import { readPdf } from "../src/pdf/read.js";
import { FakeLlm, makePdf, samplePdf, seedLesson, teacherJson } from "./fixtures.js";

let db: Db;
let llm: FakeLlm;
let app: ReturnType<typeof createApp>;

beforeEach(() => {
  db = openDatabase(":memory:");
  llm = new FakeLlm();
  app = createApp({ db, llm });
});

const upload = (data: Buffer, filename = "weekend.pdf") =>
  request(app).post(`/api/lessons/import?filename=${encodeURIComponent(filename)}`).set("Content-Type", "application/pdf").send(data);
const download = (id: string, query = "") =>
  request(app).get(`/api/lessons/${id}/pdf${query}`).buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on("data", (c: Buffer) => chunks.push(c));
    res.on("end", () => cb(null, Buffer.concat(chunks)));
  });

describe("PDF import", () => {
  it("stores a PDF as a lesson that opens with small talk, and serves the original file", async () => {
    const pdf = await samplePdf();
    const { body } = await upload(pdf, "週末 plan.pdf").expect(201);
    expect(body).toMatchObject({ duplicate: false, warnings: [], lesson: { title: "Weekend Plans", source: "pdf", file: { name: "週末 plan.pdf", pages: 5 } } });
    expect(body.lesson.sections.map((s: { title: string; page: number | null; extractionStatus: string }) => [s.title, s.page, s.extractionStatus])).toEqual([
      ["Warm-up", null, "done"],
      ["Reading", 2, "pending"],
      ["Conversation", 4, "pending"],
      ["Will You Press It?", 5, "pending"],
    ]);

    const file = await download(body.lesson.id).expect(200);
    expect(file.headers["content-type"]).toBe("application/pdf");
    expect(file.headers["content-disposition"]).toBe(`inline; filename*=UTF-8''${encodeURIComponent("週末 plan.pdf")}`);
    expect(pdf.equals(file.body)).toBe(true);
    expect((await download(body.lesson.id, "?download=1")).headers["content-disposition"]).toMatch(/^attachment/);
  });

  it("returns the existing lesson when the same file is imported again", async () => {
    const pdf = await samplePdf();
    const first = await upload(pdf).expect(201);
    const again = await upload(pdf, "renamed.pdf").expect(200);
    expect(again.body).toMatchObject({ duplicate: true, lesson: { id: first.body.lesson.id } });
    expect((await request(app).get("/api/lessons")).body.lessons).toHaveLength(1);
  });

  it("explains files it cannot use", async () => {
    const code = async (data: Buffer) => (await upload(data)).body.error.code;
    expect(await code(Buffer.from("hello"))).toBe("PDF_INVALID");
    expect(await code(Buffer.from("%PDF-1.4 broken"))).toBe("PDF_INVALID");
    expect(await code(await makePdf([[]]))).toBe("PDF_NO_TEXT");
    expect((await request(app).post("/api/lessons/import").send({}).expect(400)).body.error.code).toBe("PDF_REQUIRED");
    expect((await request(app).get("/api/lessons")).body.lessons).toEqual([]);
  });

  it("warns about pages without text", async () => {
    const { body } = await upload(await makePdf([[["Reading", 32], ["Some text to read here.", 14]], []])).expect(201);
    expect(body.warnings).toEqual([expect.stringContaining("第 2 頁")]);
  });
});

const handout = {
  titleEn: "At the Market",
  titleZh: "逛市場",
  shortTalk: ["Do you like markets?", "What do you buy there?"],
  vocabulary: ["fresh", "stall", "bargain", "ripe"].map((term) => ({ term, meaningZh: `${term}的意思`, example: `This is ${term}.` })),
  reading: {
    title: "Sunday Morning",
    passage: "Amy goes to the {{market}} on Sunday. She buys {{ripe}} mangoes. She pays in {{cash}}.",
    questions: [{ question: "When does Amy go?", answer: "On Sunday." }, { question: "Do you like mangoes?", answer: "Yes, I do." }],
  },
  conversation: {
    lines: Array.from({ length: 6 }, (_, i) => ({ speaker: i % 2 ? "Ben" : "Amy", text: `Line number ${i}.` })),
    questions: [{ question: "Who is speaking?", answer: "Amy and Ben." }, { question: "Where do you shop?", answer: "At a market." }],
  },
  grammar: {
    point: "some and any",
    explanation: "Use some in positive sentences.",
    groups: [{ label: "Positive", examples: ["I have some apples."] }],
    practice: ["a", "b", "c"].map((x) => ({ question: `Fill in the blank: I have ____ ${x}.`, answer: `SECRET I have some ${x}.` })),
  },
  situations: ["Your bag breaks. What do you do?", "The price is wrong. What do you say?"],
};

describe("lesson generation", () => {
  it("writes a lesson and a PDF handout whose answers stay with the teacher", async () => {
    llm.reply(JSON.stringify(handout));
    const { body } = await request(app).post("/api/lessons/generate").send({ topic: "traditional markets", level: "A2" }).expect(201);
    expect(body.lesson).toMatchObject({ title: "A2 At the Market 逛市場", source: "generated", level: "A2", file: { pages: 10 } });
    expect(JSON.stringify(body)).not.toContain("SECRET");
    expect(llm.requests[0]).toMatchObject({ purpose: "generate", timeoutMs: 120_000 });

    const pdf = await readPdf((await download(body.lesson.id).expect(200)).body);
    const textOf = (n: number) => pdf[n - 1]!.lines.map((l) => l.text).join("\n");
    const all = pdf.map((p) => textOf(p.number)).join("\n");
    expect(all).toContain("逛市場");
    expect(all).toContain("(1) ________");
    expect(all).not.toContain("SECRET");
    expect(all).not.toContain("的意思"); // the student is asked for the meaning
    // Every section points at the page that shows it, and is ready to teach without another LLM call.
    for (const s of body.lesson.sections.filter((x: { page: number | null }) => x.page)) {
      expect(textOf(s.page)).toContain(s.title);
      expect(s.extractionStatus).toBe("done");
    }
    const reading = getLesson(db, body.lesson.id)!.sections.find((s) => s.kind === "reading")!;
    expect(reading.referenceAnswers[0]).toEqual({ prompt: "Look at the reading. What word goes in blank 1?", answer: "market" });
    expect(reading.sourceMarkdown).toContain("goes to the market on Sunday");
  });

  it("flows long content onto more pages under the same title", async () => {
    const long = handoutSchema.parse({ ...handout, shortTalk: Array.from({ length: 4 }, () => "What do you think about this very long question? ".repeat(4)) });
    llm.reply(JSON.stringify(long));
    const { body } = await request(app).post("/api/lessons/generate").send({ topic: "x" }).expect(201);
    const pdf = await readPdf((await download(body.lesson.id)).body);
    expect(pdf.length).toBe(body.lesson.file.pages);
    for (const p of pdf.slice(1)) expect(p.lines.length).toBeGreaterThan(1);
    const vocabulary = body.lesson.sections.find((s: { kind: string }) => s.kind === "vocabulary");
    expect(pdf[vocabulary.page - 1]!.lines[0]!.text).toBe("Vocabulary");
  });

  it("stores nothing when the model does not produce a usable lesson", async () => {
    const noBlanks = { ...handout, reading: { ...handout.reading, passage: "No blanks here." } };
    llm.reply(JSON.stringify(noBlanks), "nope");
    const res = await request(app).post("/api/lessons/generate").send({ topic: "x" }).expect(502);
    expect(res.body.error.code).toBe("GENERATION_FAILED");
    expect((await request(app).get("/api/lessons")).body.lessons).toEqual([]);
    // Sending the long invalid lesson back would exceed Groq's tokens per minute.
    expect(llm.requests[1]!.messages.map((m) => m.role)).toEqual(["system", "user", "user"]);
    expect(llm.requests[1]!.messages.at(-1)!.content).toContain("reading.passage");
  });

  it("keeps a lesson with small slips: open answers left empty, broken or extra items, missing blanks", async () => {
    const sloppy = {
      ...handout,
      vocabulary: [...handout.vocabulary, { term: "no meaning" }, ...Array.from({ length: 9 }, (_, i) => ({ term: `w${i}`, meaningZh: "字", example: "Hi." }))],
      reading: {
        ...handout.reading,
        passage: "The {{fresh}} fruit is at the stall. You can bargain there. Fresh and ripe!",
        questions: [handout.reading.questions[0], { question: "What do you think?", answer: "" }],
      },
    };
    llm.reply(JSON.stringify(sloppy));
    const { body } = await request(app).post("/api/lessons/generate").send({ topic: "x" }).expect(201);
    expect(llm.requests).toHaveLength(1);
    const { sections } = getLesson(db, body.lesson.id)!;
    expect(sections.find((s) => s.kind === "vocabulary")!.vocabulary).toHaveLength(10);
    const answers = sections.find((s) => s.kind === "reading")!.referenceAnswers;
    expect(answers.map((a) => a.answer)).toEqual(["fresh", "stall", "bargain", "On Sunday.", expect.stringContaining("Open question")]);
  });

  it("opens blanks beyond the eighth", () => {
    const passage = Array.from({ length: 10 }, (_, i) => `{{w${i}}}`).join(" ");
    const parsed = handoutSchema.parse({ ...handout, reading: { ...handout.reading, passage } });
    expect(parsed.reading.passage).toMatch(/\{\{w7\}\} w8 w9$/);
  });

  it("needs a topic and an LLM", async () => {
    await request(app).post("/api/lessons/generate").send({ topic: " " }).expect(400);
    app = createApp({ db, llm: null });
    expect((await request(app).post("/api/lessons/generate").send({ topic: "x" }).expect(503)).body.error.code).toBe("LLM_NOT_CONFIGURED");
  });
});

describe("lesson library", () => {
  it("counts the classes taken, and a finished lesson can be taken again", async () => {
    const lessonId = seedLesson(db);
    const take = async () => {
      llm.reply(teacherJson({ teacherReply: "Hi!" }), teacherJson({ teacherReply: "Bye!", intent: "request_end", nextAction: "end" }));
      const session = (await request(app).post("/api/sessions").send({ lessonId }).expect(201)).body;
      const turn = { requestId: "r", text: "Stop please.", inputLanguage: "en-US", verifiedByStudent: true };
      const res = await request(app).post(`/api/sessions/${session.id}/turns`).send(turn).expect(200);
      expect(res.body.session.state).toBe("completed");
    };
    const listed = async () => (await request(app).get("/api/lessons").expect(200)).body.lessons[0];

    expect(await listed()).toMatchObject({ id: lessonId, series: "c", unit: 3, timesTaken: 0, lastTakenAt: null, hasFile: false });
    await take();
    await take();
    expect(await listed()).toMatchObject({ timesTaken: 2, lastTakenAt: expect.any(String) });
    // A class that was only opened does not count.
    llm.reply(teacherJson());
    await request(app).post("/api/sessions").send({ lessonId }).expect(201);
    expect(await listed()).toMatchObject({ timesTaken: 2 });
  });

  it("renames a lesson", async () => {
    const id = seedLesson(db);
    expect((await request(app).patch(`/api/lessons/${id}`).send({ title: "  New name " }).expect(200)).body.title).toBe("New name");
    await request(app).patch(`/api/lessons/${id}`).send({ title: "" }).expect(400);
    await request(app).patch("/api/lessons/missing").send({ title: "x" }).expect(404);
  });

  it("deletes a lesson with its PDF and classes, after which the file can be imported again", async () => {
    const other = seedLesson(db);
    const pdf = await samplePdf();
    const id = (await upload(pdf)).body.lesson.id as string;
    llm.reply(teacherJson(), teacherJson());
    await request(app).post("/api/sessions").send({ lessonId: id }).expect(201);
    await request(app).post("/api/sessions").send({ lessonId: other }).expect(201);

    await request(app).delete(`/api/lessons/${id}`).expect(204);
    await request(app).delete(`/api/lessons/${id}`).expect(404);
    await request(app).get(`/api/lessons/${id}/pdf`).expect(404);
    expect((await request(app).get("/api/sessions")).body.sessions).toHaveLength(1);
    await upload(pdf).expect(201);
  });

  it("never exposes the source or answer key in the student view", async () => {
    const id = seedLesson(db);
    const section = getLesson(db, id)!.sections.find((s) => s.title === "Vocabulary")!;
    updateSectionContent(db, id, section.id, {
      prompts: ["A bag for clothes."],
      vocabulary: [{ term: "suitcase", meaningZh: "行李箱" }],
      referenceAnswers: [{ prompt: "A bag for clothes.", answer: "suitcase-ANSWER" }],
    });
    const res = await request(app).get(`/api/lessons/${id}`).expect(200);
    const body = JSON.stringify(res.body);
    for (const secret of ["sourceMarkdown", "referenceAnswers", "suitcase-ANSWER", "答案"]) expect(body).not.toContain(secret);
    expect(res.body.sections.find((s: { title: string }) => s.title === "Vocabulary")).toEqual({
      id: section.id,
      kind: "vocabulary",
      title: "Vocabulary",
      page: null,
      prompts: ["A bag for clothes."],
      vocabulary: [{ term: "suitcase", meaningZh: "行李箱" }],
      resources: [],
      extractionStatus: "done",
    });
  });

  it("validates and saves section corrections", async () => {
    const id = seedLesson(db);
    const url = `/api/lessons/${id}/sections/${getLesson(db, id)!.sections[1]!.id}`;
    expect((await request(app).put(url).send({ prompts: [""] }).expect(400)).body.error.code).toBe("INVALID_REQUEST");
    const ok = await request(app).put(url).send({ prompts: ["How was your week?"], vocabulary: [], referenceAnswers: [] }).expect(200);
    expect(ok.body).toMatchObject({ editedByUser: true, extractionStatus: "done", prompts: ["How was your week?"] });
    expect((await request(app).get(url).expect(200)).body.sourceMarkdown).toBe("Tell me about your week.");
  });

  it("returns 404s with error codes", async () => {
    expect((await request(app).get("/api/lessons/missing").expect(404)).body.error.code).toBe("LESSON_NOT_FOUND");
    expect((await request(app).get("/api/nope").expect(404)).body.error.code).toBe("NOT_FOUND");
  });
});

describe("frontend", () => {
  it("serves the built web app next to the API", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "web-"));
    fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>t</title>");
    app = createApp({ db, llm: null, webDir: dir });
    expect((await request(app).get("/").expect(200)).text).toContain("<title>t</title>");
    expect((await request(app).get("/api/missing").expect(404)).body.error.code).toBe("NOT_FOUND");
  });
});
