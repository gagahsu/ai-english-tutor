import type { LiveCorrection } from "../api";

const TOOLS = "mark_progress|show_correction|show_pronunciation|show_phrase|show_panel|end_lesson";
const LEAKS = [
  // "<context>### Action: mark_progress({question: 1, section: 1})</context>", closed or still arriving.
  /<(context|tool_code|tool_call|tool|action)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi,
  /<ctrl\d+>/gi,
  /#+\s*Action\s*:.*$/gim,
  new RegExp(`\\b(?:${TOOLS})\\s*\\([^)]*\\)?`, "g"),
  // The first characters of something above, until the rest arrives.
  /<\/?[a-z_]*$/i,
  /\s#+\s*$/,
];

/** What the teacher said, without the tool calls the model sometimes writes into its speech. */
export const cleanSpeech = (raw: string) => LEAKS.reduce((s, leak) => s.replace(leak, ""), raw).trimEnd();

/** Calls that were written instead of made. Only those that move the class matter; a card is no loss. */
export function writtenCalls(raw: string): { name: string; args: Record<string, unknown> }[] {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  for (const [, name, inside] of raw.matchAll(/\b(mark_progress|end_lesson)\s*\(([^)]*)\)/g)) {
    const args = Object.fromEntries([...inside!.matchAll(/["']?(section|question)["']?\s*[:=]\s*(\d+)/g)].map((m) => [m[1]!, Number(m[2])]));
    calls.push({ name: name!, args });
  }
  return calls;
}

const plain = (s: string) => s.toLowerCase().replace(/[’']/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const contains = (whole: string, part: string) => ` ${plain(whole)} `.includes(` ${plain(part)} `);
const SAME_SENTENCE = 0.5;

/**
 * The teacher quotes the student from what she thinks she heard. The captions are more faithful, so
 * a quote that is not in them is replaced, and a "correction" to what the student did say is dropped.
 */
export function checkCorrections(corrections: LiveCorrection[], said: string): LiveCorrection[] {
  return corrections.flatMap((c) => {
    if (c.kind === "pronunciation") return [c];
    if (contains(said, c.better)) return [];
    if (contains(said, c.original)) return [c];
    const words = new Set(plain(c.original).split(" "));
    let best = { text: "", score: 0 };
    for (const text of said.split(/(?<=[.!?。！？])\s+/)) {
      const own = new Set(plain(text).split(" "));
      const score = [...own].filter((w) => words.has(w)).length / Math.max(own.size, words.size);
      if (score > best.score) best = { text: text.trim(), score };
    }
    // Her reason explains the wrong quote, so it goes too.
    return best.score >= SAME_SENTENCE ? [{ original: best.text, better: c.better }] : [c];
  });
}
