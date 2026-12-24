import { createCanvas } from "@napi-rs/canvas";
import PDFDocument from "pdfkit";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/db.js";
import { llmModelUnavailable, llmRateLimited } from "../src/errors.js";
import { extractLesson } from "../src/lessons/extract.js";
import { importPdf } from "../src/lessons/import.js";
import { addPictureText } from "../src/lessons/pictures.js";
import { getLesson } from "../src/lessons/repository.js";
import { ANSWER_KEY_LABEL, buildSections, PICTURE_LABEL } from "../src/lessons/sections.js";
import type { PdfPage } from "../src/pdf/read.js";
import { FakeLlm } from "./fixtures.js";

const LONG = "Use a degree word to say how strong something is. ".repeat(5);
const PICTURES = JSON.stringify({ pictures: ["The tea is ____ sweet. (a boy makes a face)"] });
const EXTRACTED = JSON.stringify({ prompts: ["What word fits picture 1?"], vocabulary: [], referenceAnswers: [] });

/** Page 1: a text-only Grammar page. Page 2: Grammar again, with its exercise only inside a picture. */
async function picturePdf(): Promise<Buffer> {
  const canvas = createCanvas(200, 100);
  canvas.getContext("2d").fillRect(20, 20, 50, 50);
  const doc = new PDFDocument({ size: [960, 540], autoFirstPage: false });
  const chunks: Buffer[] = [];
  const done = new Promise((resolve) => doc.on("end", resolve));
  doc.on("data", (c: Buffer) => chunks.push(c));
  doc.addPage().fontSize(32).text("Grammar").fontSize(14).text(LONG);
  doc.addPage().fontSize(32).text("Grammar").fontSize(14).text("Fill in the blanks!").image(canvas.toBuffer("image/png"), 100, 200);
  doc.end();
  await done;
  return Buffer.concat(chunks);
}

async function setup() {
  const db = openDatabase(":memory:");
  const { lesson, warnings } = await importPdf(db, { fileName: "g.pdf", data: await picturePdf() });
  const grammar = () => getLesson(db, lesson.id)!.sections.find((s) => s.kind === "grammar")!;
  return { db, id: lesson.id, warnings, grammar };
}

describe("text inside pictures", () => {
  it("is read from sparse pages with a picture, and used for the questions", async () => {
    const { db, id, warnings, grammar } = await setup();
    expect(warnings).toEqual([expect.stringContaining("第 2 頁")]);
    const [llm, vision] = [new FakeLlm().reply(EXTRACTED), new FakeLlm().reply(PICTURES)];
    await extractLesson(db, llm, id, vision);

    expect(vision.requests).toHaveLength(1);
    expect(vision.requests[0]!.image).toMatch(/^data:image\/jpeg;base64,/);
    expect(llm.requests[0]!.messages.at(-1)!.content).toContain(`${PICTURE_LABEL}\nThe tea is ____ sweet.`);
    expect(llm.requests[0]!.image).toBeUndefined();
    expect(grammar()).toMatchObject({ extractionStatus: "done", prompts: ["What word fits picture 1?"] });
    expect(grammar().sourceMarkdown).toContain(PICTURE_LABEL);
  });

  it("tries again next time when the vision model is busy", async () => {
    const { db, id, grammar } = await setup();
    const vision = new FakeLlm().reply(llmRateLimited(), PICTURES);
    await expect(extractLesson(db, new FakeLlm(), id, vision)).rejects.toMatchObject({ code: "LLM_RATE_LIMIT" });
    expect(grammar().extractionStatus).toBe("pending");
    await extractLesson(db, new FakeLlm().reply(EXTRACTED), id, vision);
    expect(grammar().extractionStatus).toBe("done");
  });

  it("teaches from the printed text when pictures cannot be read at all", async () => {
    for (const vision of [null, new FakeLlm().reply(llmModelUnavailable("Groq", "v"))]) {
      const { db, id, grammar } = await setup();
      await extractLesson(db, new FakeLlm().reply(EXTRACTED), id, vision);
      expect(grammar().extractionStatus).toBe("done");
      expect(grammar().sourceMarkdown).not.toContain(PICTURE_LABEL);
    }
  });

  it("goes before the answer key, and changes nothing when there is none", () => {
    expect(addPictureText(`Fill in\n${ANSWER_KEY_LABEL}\nvery`, ["A ____ b"])).toBe(`Fill in\n${PICTURE_LABEL}\nA ____ b\n${ANSWER_KEY_LABEL}\nvery`);
    expect(addPictureText("", ["A"])).toBe(`${PICTURE_LABEL}\nA`);
    expect(addPictureText("Fill in", [])).toBe("Fill in");
  });

  it("keeps a section whose only content is a picture, and a page without any text", () => {
    const pages: PdfPage[] = [
      { number: 1, lines: [{ text: "Conversation", size: 32 }, { text: "Amy: Hello there, how are you today?", size: 14 }] },
      { number: 2, lines: [{ text: "Vocabulary", size: 32 }], hasPicture: true },
      { number: 3, lines: [], hasPicture: true },
    ];
    expect(buildSections(pages).sections.map(({ title, picturePages }) => ({ title, picturePages }))).toEqual([
      { title: "Conversation", picturePages: [] },
      { title: "Vocabulary", picturePages: [2, 3] },
    ]);
  });
});
