import { createRequire } from "node:module";
import PDFDocument from "pdfkit";
import { BLANK, type Handout } from "../lessons/generate.js";
import type { SectionKind } from "../lessons/types.js";

const require = createRequire(import.meta.url);
const font = (file: string) => require.resolve(`@expo-google-fonts/noto-sans-tc/${file}`);
const REGULAR = font("400Regular/NotoSansTC_400Regular.ttf");
const BOLD = font("700Bold/NotoSansTC_700Bold.ttf");

// 16:9 slides, like the handouts shared on screen in class.
const SIZE: [number, number] = [960, 540];
const MARGINS = { top: 100, bottom: 40, left: 60, right: 60 };
const INK = "#1f2328";
const ACCENT = "#3b3a98";
const MUTED = "#5f6670";
const RULE = "#f5b800";

export interface RenderedHandout {
  data: Buffer;
  pages: number;
  /** First page of each section, 1-based. */
  pageOf: Partial<Record<SectionKind, number>>;
}

/** Typesets the student's handout. Answers are left out on purpose: the teacher holds them. */
export async function renderHandout(h: Handout, level: string): Promise<RenderedHandout> {
  const doc = new PDFDocument({ size: SIZE, margins: MARGINS, autoFirstPage: false, info: { Title: `${h.titleEn} ${h.titleZh}` } });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  doc.registerFont("regular", REGULAR).registerFont("bold", BOLD);

  let pages = 0;
  let title: string | null = null;
  const pageOf: RenderedHandout["pageOf"] = {};
  // Also runs when long text flows onto a new page, so that page keeps the section title.
  doc.on("pageAdded", () => {
    pages++;
    if (!title) return;
    // pdfkit restores the font of flowing text only if it is put back here.
    doc.save().rect(MARGINS.left, 84, SIZE[0] - 120, 3).fill(RULE).restore();
    doc.font("bold").fontSize(32).fillColor(ACCENT).text(title, MARGINS.left, 34, { lineBreak: false });
    doc.x = MARGINS.left;
    doc.y = MARGINS.top;
    body();
  });

  const body = (size = 17) => doc.font("regular").fontSize(size).fillColor(INK);
  const bold = (size = 17, color = INK) => doc.font("bold").fontSize(size).fillColor(color);
  const section = (kind: SectionKind, name: string, instruction: string) => {
    title = name;
    doc.addPage();
    pageOf[kind] ??= pages;
    doc.font("regular").fontSize(14).fillColor(MUTED).text(instruction).moveDown(0.6);
  };
  /** Starts a new page rather than splitting an item across two. */
  const keepTogether = (content: string, size = 17) => {
    doc.font("regular").fontSize(size);
    if (doc.y + doc.heightOfString(content, { width: contentWidth }) > SIZE[1] - MARGINS.bottom) doc.addPage();
  };
  const contentWidth = SIZE[0] - MARGINS.left - MARGINS.right;
  const list = (items: string[]) => {
    items.forEach((item, i) => {
      keepTogether(`${i + 1}. ${item}`, 20);
      body(20).text(`${i + 1}. ${item}`).moveDown(0.7);
    });
  };

  doc.addPage();
  doc.rect(0, 0, 24, SIZE[1]).fill(RULE);
  bold(18, MUTED).text(`${level} English Conversation`, 80, 150);
  bold(42, ACCENT).text(h.titleEn, 80, 190, { width: 800 });
  bold(28, INK).text(h.titleZh, { width: 800 });

  section("short-talk", "Short Talk", "Talk about these questions.");
  list(h.shortTalk);

  section("vocabulary", "Vocabulary", "Read each word in the sentence. What does it mean?");
  for (const v of h.vocabulary) {
    keepTogether(`${v.term}  ${v.example}`);
    bold(17, ACCENT).text(v.term, { continued: true });
    body().text(`   ${v.example}`).moveDown(0.5);
  }

  section("reading", "Reading", "Read the text and fill in the blanks.");
  bold(19).text(h.reading.title).moveDown(0.3);
  let n = 0;
  const passage = h.reading.passage.replace(BLANK, () => `(${++n}) ________`);
  body(18).text(passage, { lineGap: 5 }).moveDown(0.6);
  const bank = [...h.reading.passage.matchAll(BLANK)].map((m) => m[1]!).sort((a, b) => a.localeCompare(b));
  keepTogether(bank.join("   /   "));
  bold(16, ACCENT).text(bank.join("   /   "));

  section("reading", "Reading", "Answer the questions.");
  list(h.reading.questions.map((q) => q.question));

  section("conversation", "Conversation", "Read the conversation aloud.");
  for (const line of h.conversation.lines) {
    keepTogether(`${line.speaker}: ${line.text}`);
    bold(17, ACCENT).text(`${line.speaker}: `, { continued: true });
    body().text(line.text).moveDown(0.25);
  }
  section("conversation", "Conversation", "Talk about the conversation.");
  list(h.conversation.questions.map((q) => q.question));

  section("grammar", "Grammar", h.grammar.explanation);
  bold(20).text(h.grammar.point).moveDown(0.4);
  for (const g of h.grammar.groups) {
    keepTogether([g.label, ...g.examples].join("\n"));
    bold(17, ACCENT).text(g.label);
    body().list(g.examples, { bulletRadius: 2, textIndent: 14 }).moveDown(0.5);
  }
  section("grammar", "Grammar", "Practice");
  list(h.grammar.practice.map((p) => p.question));

  section("discussion", "Discussion", "What would you do? Say why.");
  list(h.situations);

  doc.end();
  return { data: await done, pages, pageOf };
}
