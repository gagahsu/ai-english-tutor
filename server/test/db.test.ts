import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { migrations, openDatabase } from "../src/db.js";
import { getLesson, listLessons } from "../src/lessons/repository.js";

it("keeps lessons and classes from a database made while lessons came from Notion", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "db-")), "tutor.db");
  const old = new Database(file);
  for (const sql of migrations.slice(0, 3)) old.exec(sql);
  old.pragma("user_version = 3");
  old.exec(`
    INSERT INTO lessons (id, notion_page_id, title, last_synced_at) VALUES ('l', 'p', 'Old lesson', '2026-10-01');
    INSERT INTO sections (id, lesson_id, notion_block_id, position, kind, title, source_markdown, source_hash, prompts, extraction_status)
      VALUES ('s', 'l', 'b', 0, 'reading', 'Reading', 'text', 'h', '["Mine?"]', 'needs_review');
    INSERT INTO sessions (id, lesson_id, state, progress, settings_snapshot, started_at) VALUES ('x', 'l', 'finished', '{}', '{}', '2026-10-02');
    INSERT INTO turns (id, session_id, seq, role, created_at) VALUES ('t', 'x', 1, 'student', '2026-10-02');
  `);
  old.close();

  const db = openDatabase(file);
  expect(listLessons(db)).toEqual([expect.objectContaining({ id: "l", source: "notion", hasFile: false, timesTaken: 1 })]);
  expect(getLesson(db, "l")!.sections[0]).toMatchObject({ prompts: ["Mine?"], extractionStatus: "done", page: null });
  db.close();
});
