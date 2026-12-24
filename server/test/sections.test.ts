import { describe, expect, it } from "vitest";
import { buildSections, sectionKind } from "../src/lessons/sections.js";
import { lessonMeta } from "../src/lessons/title.js";
import { readPdf, toLines, type PdfPage } from "../src/pdf/read.js";
import { samplePdf } from "./fixtures.js";

const page = (number: number, ...lines: [string, number][]): PdfPage => ({ number, lines: lines.map(([text, size]) => ({ text, size })) });
const FILLER: [string, number] = ["Some ordinary body text on this page.", 16];

describe("buildSections", () => {
  it("splits a real PDF by page titles, without the cover, logo and page numbers", async () => {
    const { cover, sections } = buildSections(await readPdf(await samplePdf()));
    expect(cover.map((l) => l.text)).toEqual(["Weekend Plans"]);
    expect(sections.map(({ title, kind, page, sourceMarkdown }) => ({ title, kind, page, sourceMarkdown }))).toEqual([
      // The untitled page 3 continues Reading.
      { title: "Reading", kind: "reading", page: 2, sourceMarkdown: "Fill in the blank\nTom goes to the ______ every Sunday.\nHe buys fresh fruit there." },
      { title: "Conversation", kind: "conversation", page: 4, sourceMarkdown: "Amy: What are you doing on Saturday?\nBen: I am going hiking." },
      { title: "Will You Press It?", kind: "other", page: 5, sourceMarkdown: "You can fly but only at night." },
    ]);
  });

  it("joins repeated titles and practice pages to the same section", () => {
    const { sections } = buildSections([
      page(1, ["Grammar", 32], FILLER),
      page(2, ["Grammar", 32], ["This phone is ____ slow.", 16]),
      page(3, ["Practice", 32], ["The bag is ____ heavy.", 16]),
    ]);
    expect(sections).toHaveLength(1);
    expect(sections[0]!.sourceMarkdown).toContain("This phone is ____ slow.\nPractice\nThe bag is ____ heavy.");
  });

  it("does not take an agenda or a section name in running text for a title", () => {
    const { sections } = buildSections([
      page(1, ["Reading", 32], FILLER),
      page(2, ["Reading", 20], ["Conversation", 20], ["Grammar", 20], FILLER),
      page(3, ["Vocabulary", 16], FILLER),
    ]);
    expect(sections.map((s) => s.title)).toEqual(["Reading"]);
  });

  it("keeps content that comes before any title, and reports pages without text", () => {
    const { sections, emptyPages } = buildSections([page(1, FILLER)]);
    expect(sections[0]).toMatchObject({ title: "Introduction", kind: "other", page: 1 });
    expect(emptyPages).toEqual([]);
    expect(buildSections([page(1, FILLER), page(2)]).emptyPages).toEqual([2]);
  });

  it("skips overview and closing slides, and files answer pages under the section they answer", () => {
    const { sections } = buildSections([
      page(1, ["本課重點", 50], ["CLASS", 50], ["OVERVIEW", 50], ["閱讀/Reading", 30]),
      page(2, ["Reading", 50], ["The best pet is ____, it is quiet.", 32]),
      page(3, ["Reading Comprehension", 50], ["Why does Ann like this pet?", 32]),
      page(4, ["Grammar", 50], ["The tea is ____ hot.", 32]),
      page(5, ["Review and Q&A", 50]),
      page(6, ["請同學記得完成作業", 48], ["課程結束", 80], ["THE END", 80]),
      page(7, ["Answer Key", 120]),
      page(8, ["Reading", 50], ["The best pet is a cat, it is quiet.", 32]),
    ]);
    expect(sections.map(({ title, kind, page }) => ({ title, kind, page }))).toEqual([
      { title: "Reading", kind: "reading", page: 2 },
      { title: "Reading Comprehension", kind: "reading", page: 3 },
      { title: "Grammar", kind: "grammar", page: 4 },
    ]);
    const reading = "The best pet is ____, it is quiet.\n[Answer key]\nThe best pet is a cat, it is quiet.";
    expect(sections[0]!.sourceMarkdown).toBe(reading);
    expect(sections[1]!.sourceMarkdown).toBe(`Why does Ann like this pet?\n[Background: the text these questions are about]\n${reading}`);
    expect(sections[2]!.sourceMarkdown).toBe("The tea is ____ hot.");
  });

  it("joins letter-spaced text but keeps ordinary short words apart", () => {
    const item = (str: string) => ({ str, width: 10, height: 20, transform: [1, 0, 0, 20, 0, 0], hasEOL: true });
    expect(toLines([item("本 課 重 點"), item("I am a cat")]).map((l) => l.text)).toEqual(["本課重點", "I am a cat"]);
  });

  it("maps known names, including typos, to kinds", () => {
    expect(sectionKind("Gramma")).toBe("grammar");
    expect(sectionKind("Statement Debate")).toBe("debate");
    expect(sectionKind("Role Play")).toBe("other");
  });
});

describe("lessonMeta", () => {
  it("reads the course code and title from a cover", () => {
    const cover = [{ text: "主修會話A2z第5堂", size: 24 }, { text: "週末計畫", size: 40 }, { text: "Weekend Plans", size: 20 }];
    expect(lessonMeta("A2z5(v1).pdf", cover)).toEqual({
      title: "主修會話A2z第5堂 週末計畫 Weekend Plans", level: "A2", course: "主修會話", series: "z", unit: 5, totalUnits: null,
    });
  });

  it("prefers a file name in the course format, and falls back to the file name", () => {
    expect(lessonMeta("A2 基礎會話z 1／10.pdf".replace("／", "/"), [])).toMatchObject({ level: "A2", series: "z", unit: 1, totalUnits: 10 });
    expect(lessonMeta("my notes.pdf", [])).toMatchObject({ title: "my notes", level: null });
  });
});
