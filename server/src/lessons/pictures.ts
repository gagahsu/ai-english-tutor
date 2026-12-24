import { z } from "zod";
import type { LlmProvider } from "../llm/provider.js";
import { completeStructured } from "../llm/structured.js";
import { readPdf } from "../pdf/read.js";
import { pageImage } from "../pdf/page-image.js";
import { ANSWER_KEY_LABEL, BACKGROUND_LABEL, buildSections, PICTURE_LABEL } from "./sections.js";

const picturesSchema = z.object({ pictures: z.array(z.string().trim().min(1).max(500)).max(30) });

/** For each section (keyed by its first page), the pages whose exercise is probably inside a picture. */
export async function picturePages(pdf: Buffer): Promise<Map<number, number[]>> {
  const { sections } = buildSections(await readPdf(pdf));
  return new Map(sections.filter((s) => s.picturePages.length).map((s) => [s.page, s.picturePages]));
}

/**
 * Has a vision model read the text inside the pictures of these pages, such as comic speech
 * bubbles, and returns `source` with that text added. Provider errors propagate.
 */
export async function withPictureText(vision: LlmProvider, pdf: Buffer, pages: number[], source: string): Promise<string> {
  const found: string[] = [];
  for (const page of pages) {
    const result = await completeStructured(
      vision,
      { messages: messages(source), image: await pageImage(pdf, page), maxTokens: 900, temperature: 0, rateLimitWaitMs: 65_000, purpose: "picture" },
      picturesSchema,
    );
    if (result.ok) found.push(...result.value.pictures);
  }
  return addPictureText(source, found);
}

/** Puts the text with the section's own exercises, ahead of its answers and background. */
export function addPictureText(source: string, pictures: string[]): string {
  if (!pictures.length) return source;
  const lines = source ? source.split("\n") : [];
  const end = lines.findIndex((l) => l === ANSWER_KEY_LABEL || l === BACKGROUND_LABEL);
  lines.splice(end < 0 ? lines.length : end, 0, PICTURE_LABEL, ...pictures.map((p) => p.replace(/\s+/g, " ")));
  return lines.join("\n");
}

const messages = (source: string) => [
  {
    role: "system" as const,
    content: `You read one page of an English handout for a teacher who cannot see it. Some exercises are printed inside
pictures, such as speech bubbles, signs, menus or tables. Copy that text exactly, one entry per picture or speech
bubble, in reading order. Write ____ where a word is covered or left blank, and never fill in the missing word.
If the picture shows something needed to answer, add it briefly in parentheses after the text.
Leave out logos, watermarks, decoration, and text that is already in the list you are given. If nothing is left,
return an empty list. Reply with only a JSON object: {"pictures": ["The tea is ____ sweet. (a boy makes a face)"]}`,
  },
  { role: "user" as const, content: `Text already known:\n${source.slice(0, 2_000) || "(none)"}` },
];
