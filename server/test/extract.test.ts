import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { openDatabase, type Db } from "../src/db.js";
import { tidy, WARM_UP_PROMPTS, withoutBackgroundBlanks } from "../src/lessons/extract.js";
import { getLesson, saveExtraction } from "../src/lessons/repository.js";
import { BACKGROUND_LABEL } from "../src/lessons/sections.js";
import { FakeLlm, seedLesson } from "./fixtures.js";

let db: Db;
let llm: FakeLlm;
let app: ReturnType<typeof createApp>;
let lessonId: string;

const extracted = (prompt: string) =>
  JSON.stringify({ prompts: [prompt], vocabulary: [{ term: "suitcase", meaningZh: "" }], referenceAnswers: [{ prompt: null, answer: "ANS" }] });

beforeEach( () => {
  db = openDatabase(":memory:");
  lessonId = seedLesson(db);
  llm = new FakeLlm();
  app = createApp({ db, llm });
});

const sections = () => getLesson(db, lessonId)!.sections;

describe("section extraction", () => {
  it("extracts every pending section once and skips Learning materials", async () => {
    llm.reply(...Array.from({ length: 5 }, (_, i) => extracted(`Q${i}`)));

    const res = await request(app).post(`/api/lessons/${lessonId}/extract`).send({}).expect(200);

    expect(llm.requests).toHaveLength(5);
    expect(llm.requests.every((r) => r.json && r.purpose === "extract")).toBe(true);
    expect(res.body.sections.every((s: { extractionStatus: string }) => s.extractionStatus === "done")).toBe(true);
    expect(sections().find((s) => s.title === "Short Talk")).toMatchObject({
      prompts: ["Q1"],
      vocabulary: [{ term: "suitcase" }],
      referenceAnswers: [{ answer: "ANS" }],
      editedByUser: false,
    });
    expect(sections().find((s) => s.kind === "learning-materials")!.prompts).toEqual([]);

    // Warm-up is small talk: fixed open questions, the diary kept as teacher-only background.
    expect(sections().find((s) => s.title === "Warm-up")).toMatchObject({ prompts: WARM_UP_PROMPTS, referenceAnswers: [{ answer: "ANS" }] });
    expect(llm.requests[0]!.messages[1]!.content).toContain("the notes are the student's own diary");
    expect(llm.requests[1]!.messages[1]!.content).not.toContain("diary");

    await request(app).post(`/api/lessons/${lessonId}/extract`).send({}).expect(200);
    expect(llm.requests).toHaveLength(5);
  });

  it("marks a section failed after two invalid replies and retries it on the next call", async () => {
    llm.reply("nope", '{"prompts": "x"}', ...Array.from({ length: 4 }, () => extracted("Q")));
    await request(app).post(`/api/lessons/${lessonId}/extract`).expect(200);
    expect(sections().filter((s) => s.extractionStatus === "failed").map((s) => s.title)).toEqual(["Warm-up"]);

    llm.reply(extracted("Q"));
    await request(app).post(`/api/lessons/${lessonId}/extract`).expect(200);
    expect(sections().every((s) => s.extractionStatus === "done")).toBe(true);
  });

  it("keeps progress made before an LLM error", async () => {
    llm.reply(extracted("Q"), new Error("boom"));
    await request(app).post(`/api/lessons/${lessonId}/extract`).expect(500);
    expect(sections().filter((s) => s.extractionStatus === "done").map((s) => s.title)).toEqual([
      "Learning materials",
      "Warm-up",
    ]);
  });

  it("asks a handout's exercises, and keeps the questions of a printed Warm-up", async () => {
    lessonId = seedLesson(db, "pdf");
    llm.reply(...Array.from({ length: 5 }, (_, i) => extracted(`Q${i}`)));
    await request(app).post(`/api/lessons/${lessonId}/extract`).expect(200);
    expect(llm.requests[0]!.messages[0]!.content).toContain("Work the answers out from the text");
    expect(sections().find((s) => s.title === "Warm-up")!.prompts).toEqual(["Q0"]);
  });

  it("drops a result made from a different source", () => {
    const s = sections()[1]!;
    expect(saveExtraction(db, s.id, "old-hash", { prompts: ["Q"], vocabulary: [], referenceAnswers: [] })).toBe(false);
    expect(sections()[1]!.extractionStatus).toBe("pending");
  });

  it("needs an LLM", async () => {
    app = createApp({ db, llm: null });
    expect((await request(app).post(`/api/lessons/${lessonId}/extract`).expect(503)).body.error.code).toBe("LLM_NOT_CONFIGURED");
  });
});

describe("tidy", () => {
  it("strips Markdown and drops repeated questions", () => {
    const content = tidy(
      { kind: "conversation", source: "pdf" },
      {
        prompts: ["What is a **stopover**?", "What is a stopover ?", "Where is `Gate B5`?"],
        vocabulary: [{ term: "**suitcase**", meaningZh: "行李箱" }],
        referenceAnswers: [{ prompt: "What is a **stopover**?", answer: "A **short** stay." }],
      },
    );
    expect(content).toEqual({
      prompts: ["What is a stopover?", "Where is Gate B5?"],
      vocabulary: [{ term: "suitcase", meaningZh: "行李箱" }],
      referenceAnswers: [{ prompt: "What is a stopover?", answer: "A short stay." }],
    });
  });

  it("asks a printed question directly", () => {
    const { prompts } = tidy(
      { kind: "short-talk", source: "pdf" },
      { prompts: ["Look at the first question. Do you like cats?", "Look at blank 1. What word goes there?"], vocabulary: [], referenceAnswers: [] },
    );
    expect(prompts).toEqual(["Do you like cats?", "Look at blank 1. What word goes there?"]);
  });

  it("does not re-ask the blanks of the passage a comprehension page is about", () => {
    const content = {
      prompts: ["Why does Ann like cats?", "Look at blank 1. What word goes there?"],
      vocabulary: [],
      referenceAnswers: [{ prompt: "Look at blank 1. What word goes there?", answer: "cat" }],
    };
    const background = `${BACKGROUND_LABEL}\nThe best pet is ____.`;
    expect(withoutBackgroundBlanks({ sourceMarkdown: `Why does Ann like cats?\n${background}` }, content)).toEqual({
      prompts: ["Why does Ann like cats?"], vocabulary: [], referenceAnswers: [],
    });
    expect(withoutBackgroundBlanks({ sourceMarkdown: `Ann likes ____.\n${background}` }, content)).toBe(content);
    expect(withoutBackgroundBlanks({ sourceMarkdown: "The best pet is ____." }, content)).toBe(content);
  });
});
