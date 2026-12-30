import { randomUUID } from "node:crypto";
import type { Db } from "../db.js";
import { PRONUNCIATION } from "./types.js";

// What the live teacher remembers between classes: small facts the student told her, and the
// mistakes they keep making. Notes belong to the class they came from and are deleted with it.

export interface StudentNote {
  id: string;
  text: string;
  createdAt: string;
}

/** Newest first. */
export function listNotes(db: Db, limit = 100): StudentNote[] {
  return db.prepare("SELECT id, text, created_at AS createdAt FROM student_notes ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit) as StudentNote[];
}

const words = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{N}']{3,}/gu) ?? []);
/** Two notes that share most of their words say the same thing. */
const SAME = 0.75;

function same(a: string, b: string): boolean {
  const [x, y] = [words(a), words(b)];
  if (!x.size || !y.size) return a.trim() === b.trim();
  return [...x].filter((w) => y.has(w)).length / Math.min(x.size, y.size) >= SAME;
}

/** Replaces the notes of one class, so finishing it again does not add them twice. */
export function saveNotes(db: Db, sessionId: string, notes: string[], now: string): void {
  db.transaction(() => {
    db.prepare("DELETE FROM student_notes WHERE session_id = ?").run(sessionId);
    const known = listNotes(db);
    const insert = db.prepare("INSERT INTO student_notes (id, session_id, text, created_at) VALUES (?, ?, ?, ?)");
    for (const text of notes) {
      const before = known.find((n) => same(n.text, text));
      // The newer wording wins: plans become things that happened.
      if (before) db.prepare("DELETE FROM student_notes WHERE id = ?").run(before.id);
      insert.run(randomUUID(), sessionId, text, now);
    }
  })();
}

export const deleteNote = (db: Db, id: string): boolean => db.prepare("DELETE FROM student_notes WHERE id = ?").run(id).changes > 0;

const RECENT_NOTES = 20;
const RECENT_MISTAKES = 10;

/** For the teacher's instructions; empty in the very first class. */
export function memoryText(db: Db, currentSessionId: string): string {
  const notes = listNotes(db, RECENT_NOTES);
  const mistakes = db
    .prepare(
      `SELECT f.type, f.original, f.suggestion FROM feedback f
       JOIN turns t ON t.id = f.turn_id JOIN sessions s ON s.id = t.session_id
       WHERE t.session_id != ? ORDER BY s.started_at DESC, f.rowid DESC LIMIT ?`,
    )
    .all(currentSessionId, RECENT_MISTAKES) as { type: string; original: string; suggestion: string }[];
  const parts: string[] = [];
  if (notes.length) parts.push(`Things they told you (with the date of that class):\n${notes.map((n) => `- ${n.createdAt.slice(0, 10)}: ${n.text}`).join("\n")}`);
  if (mistakes.length) {
    parts.push(
      `Mistakes from recent classes:\n${mistakes
        .map((m) => (m.type === PRONUNCIATION ? `- pronunciation of "${m.original}"` : `- "${m.original}" -> "${m.suggestion}"`))
        .join("\n")}`,
    );
  }
  return parts.join("\n");
}
