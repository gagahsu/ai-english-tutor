import { randomUUID } from "node:crypto";
import type { Db } from "../db.js";
import type { Settings } from "../settings.js";
import { CONVERSATION } from "./types.js";
import type {
  Assistance,
  Correction,
  FeedbackRecord,
  Progress,
  Session,
  SessionState,
  SessionSummary,
  TeacherMeta,
  TurnRecord,
} from "./types.js";

interface SessionRowDb {
  id: string;
  lesson_id: string;
  state: string;
  progress: string;
  settings_snapshot: string;
  started_at: string;
  ended_at: string | null;
  summary: string | null;
}

interface TurnRowDb {
  id: string;
  session_id: string;
  seq: number;
  role: string;
  section_id: string | null;
  request_id: string | null;
  in_reply_to: string | null;
  input_language: string | null;
  transcript: string | null;
  verified_by_student: number | null;
  teacher_text: string | null;
  meta: string | null;
  created_at: string;
}

interface FeedbackRowDb {
  id: string;
  turn_id: string;
  type: string;
  original: string;
  suggestion: string;
  reason_zh: string | null;
  deferred: number;
  review_status: string;
}

const toSession = (r: SessionRowDb): Session => ({
  id: r.id,
  lessonId: r.lesson_id,
  state: r.state as SessionState,
  progress: JSON.parse(r.progress),
  settings: JSON.parse(r.settings_snapshot),
  startedAt: r.started_at,
  endedAt: r.ended_at,
  summary: r.summary ? JSON.parse(r.summary) : null,
});

const toTurn = (r: TurnRowDb): TurnRecord => ({
  id: r.id,
  seq: r.seq,
  role: r.role as TurnRecord["role"],
  sectionId: r.section_id,
  requestId: r.request_id,
  inReplyTo: r.in_reply_to,
  inputLanguage: r.input_language,
  transcript: r.transcript,
  verifiedByStudent: r.verified_by_student === null ? null : r.verified_by_student === 1,
  teacherText: r.teacher_text,
  meta: r.meta ? JSON.parse(r.meta) : null,
  createdAt: r.created_at,
});

const toFeedback = (r: FeedbackRowDb): FeedbackRecord => ({
  id: r.id,
  turnId: r.turn_id,
  type: r.type,
  original: r.original,
  suggestion: r.suggestion,
  reasonZh: r.reason_zh,
  deferred: r.deferred === 1,
  reviewStatus: r.review_status,
});

export function getSession(db: Db, id: string): Session | null {
  const row = db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRowDb | undefined;
  return row ? toSession(row) : null;
}

export interface SessionListItem {
  session: Session;
  answers: number;
}

/** Newest first; optionally for one lesson. */
export function listSessions(db: Db, lessonId?: string): SessionListItem[] {
  const rows = db
    .prepare(
      `SELECT s.*, (SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id AND t.role = 'student') AS answers
       FROM sessions s ${lessonId ? "WHERE s.lesson_id = ?" : ""}
       ORDER BY s.started_at DESC, s.rowid DESC`,
    )
    .all(...(lessonId ? [lessonId] : [])) as (SessionRowDb & { answers: number })[];
  return rows.map((r) => ({ session: toSession(r), answers: r.answers }));
}

/** Stores the after-class summary and closes the session (FR-11). */
export function saveSummary(db: Db, sessionId: string, summary: SessionSummary, now: string): void {
  db.prepare(
    `UPDATE sessions SET summary = ?, state = 'finished', ended_at = COALESCE(ended_at, ?) WHERE id = ?`,
  ).run(JSON.stringify(summary), now, sessionId);
}

/** Deletes sessions with their turns and feedback (NFR-05). Returns how many were removed. */
export function deleteSessions(db: Db, sessionId?: string): number {
  return db.transaction(() => {
    const ids = sessionId
      ? [sessionId]
      : (db.prepare("SELECT id FROM sessions").all() as { id: string }[]).map((r) => r.id);
    let removed = 0;
    for (const id of ids) {
      // Teacher turns reference student turns (in_reply_to), so clear those links first.
      db.prepare("UPDATE turns SET in_reply_to = NULL WHERE session_id = ?").run(id);
      removed += db.prepare("DELETE FROM sessions WHERE id = ?").run(id).changes;
    }
    return removed;
  })();
}

export function listTurns(db: Db, sessionId: string): TurnRecord[] {
  return (db.prepare("SELECT * FROM turns WHERE session_id = ? ORDER BY seq").all(sessionId) as TurnRowDb[]).map(toTurn);
}

export function listFeedback(db: Db, sessionId: string): FeedbackRecord[] {
  return (
    db
      .prepare(
        `SELECT f.* FROM feedback f JOIN turns t ON t.id = f.turn_id
         WHERE t.session_id = ? ORDER BY t.seq, f.rowid`,
      )
      .all(sessionId) as FeedbackRowDb[]
  ).map(toFeedback);
}

/** The stored exchange for a request id, so a resubmitted answer gets the same reply. */
export function findExchange(db: Db, sessionId: string, requestId: string): { student: TurnRecord; teacher: TurnRecord } | null {
  const student = db.prepare("SELECT * FROM turns WHERE session_id = ? AND request_id = ?").get(sessionId, requestId) as
    | TurnRowDb
    | undefined;
  if (!student) return null;
  const teacher = db.prepare("SELECT * FROM turns WHERE in_reply_to = ?").get(student.id) as TurnRowDb | undefined;
  return teacher ? { student: toTurn(student), teacher: toTurn(teacher) } : null;
}

export interface NewTeacherTurn {
  sectionId: string | null;
  text: string;
  meta: TeacherMeta;
}

export interface NewStudentTurn {
  sectionId: string | null;
  requestId: string;
  inputLanguage: string;
  transcript: string;
  verifiedByStudent: boolean;
  corrections: (Correction & { deferred: boolean })[];
}

export function createSession(
  db: Db,
  input: { lessonId: string; progress: Progress; settings: Settings; opening: NewTeacherTurn | null; now: string },
): string {
  const id = randomUUID();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO sessions (id, lesson_id, state, progress, settings_snapshot, started_at)
       VALUES (?, ?, 'active', ?, ?, ?)`,
    ).run(id, input.lessonId, JSON.stringify(input.progress), JSON.stringify(input.settings), input.now);
    if (input.opening) insertTeacherTurn(db, id, null, input.opening, input.now);
  })();
  return id;
}

/** Saves one exchange and the controller's new state atomically. */
export function saveExchange(
  db: Db,
  input: {
    sessionId: string;
    student: NewStudentTurn;
    teacher: NewTeacherTurn;
    progress: Progress;
    state: SessionState;
    now: string;
  },
): void {
  db.transaction(() => {
    const studentId = insertStudentTurn(db, input.sessionId, input.student, input.now);
    insertTeacherTurn(db, input.sessionId, studentId, input.teacher, input.now);
    db.prepare("UPDATE sessions SET progress = ?, state = ?, ended_at = ? WHERE id = ?").run(
      JSON.stringify(input.progress),
      input.state,
      input.state === "active" ? null : input.now,
      input.sessionId,
    );
  })();
}

/** Saves one spoken exchange; either side may be missing. Returns false when it was saved before. */
export function saveLiveTurn(
  db: Db,
  input: {
    sessionId: string;
    requestId: string;
    sectionId: string;
    student: string | null;
    teacher: string | null;
    corrections: (Correction & { deferred: boolean })[];
    assistance: Assistance | undefined;
    now: string;
  },
): boolean {
  return db.transaction(() => {
    const { sessionId, requestId, sectionId, now } = input;
    if (db.prepare("SELECT 1 FROM turns WHERE session_id = ? AND request_id = ?").get(sessionId, requestId)) return false;
    const studentId = input.student
      ? insertStudentTurn(
          db,
          sessionId,
          { sectionId, requestId, inputLanguage: CONVERSATION, transcript: input.student, verifiedByStudent: false, corrections: input.corrections },
          now,
        )
      : null;
    if (input.teacher) {
      const meta: TeacherMeta = { intent: input.assistance ? "chinese_assistance" : null, nextAction: "follow_up", assistance: input.assistance };
      insertTeacherTurn(db, sessionId, studentId, { sectionId, text: input.teacher, meta }, now, studentId ? null : requestId);
    }
    return true;
  })();
}

export function saveProgress(db: Db, sessionId: string, progress: Progress, state: SessionState, endedAt: string | null): void {
  db.prepare("UPDATE sessions SET progress = ?, state = ?, ended_at = ? WHERE id = ?").run(JSON.stringify(progress), state, endedAt, sessionId);
}

/** Removes a correction the student says was a mishearing, also from the finished summary. */
export function deleteFeedback(db: Db, sessionId: string, feedbackId: string): boolean {
  return db.transaction(() => {
    const removed = db
      .prepare("DELETE FROM feedback WHERE id = ? AND turn_id IN (SELECT id FROM turns WHERE session_id = ?)")
      .run(feedbackId, sessionId).changes;
    const summary = getSession(db, sessionId)?.summary;
    if (removed && summary) {
      const corrections = summary.corrections.filter((c) => c.id !== feedbackId);
      db.prepare("UPDATE sessions SET summary = ? WHERE id = ?").run(
        JSON.stringify({ ...summary, corrections, stats: { ...summary.stats, corrections: corrections.length } }),
        sessionId,
      );
    }
    return removed > 0;
  })();
}

function insertStudentTurn(db: Db, sessionId: string, s: NewStudentTurn, now: string): string {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO turns (id, session_id, seq, role, section_id, request_id, input_language, transcript,
                        verified_by_student, created_at)
     VALUES (?, ?, ?, 'student', ?, ?, ?, ?, ?, ?)`,
  ).run(id, sessionId, nextSeq(db, sessionId), s.sectionId, s.requestId, s.inputLanguage, s.transcript, s.verifiedByStudent ? 1 : 0, now);
  const insertFeedback = db.prepare(
    `INSERT INTO feedback (id, turn_id, type, original, suggestion, reason_zh, deferred)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const c of s.corrections) {
    insertFeedback.run(randomUUID(), id, c.type, c.original, c.suggestion, c.reasonZh ?? null, c.deferred ? 1 : 0);
  }
  return id;
}

function insertTeacherTurn(db: Db, sessionId: string, inReplyTo: string | null, t: NewTeacherTurn, now: string, requestId: string | null = null): void {
  db.prepare(
    `INSERT INTO turns (id, session_id, seq, role, section_id, request_id, in_reply_to, teacher_text, meta, created_at)
     VALUES (?, ?, ?, 'teacher', ?, ?, ?, ?, ?, ?)`,
  ).run(randomUUID(), sessionId, nextSeq(db, sessionId), t.sectionId, requestId, inReplyTo, t.text, JSON.stringify(t.meta), now);
}

const nextSeq = (db: Db, sessionId: string) =>
  (db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM turns WHERE session_id = ?").get(sessionId) as { seq: number })
    .seq;

/** Replaces the transcript of one of the student's turns with their own wording. */
export function updateTranscript(db: Db, sessionId: string, requestId: string, text: string): boolean {
  return (
    db
      .prepare("UPDATE turns SET transcript = ?, verified_by_student = 1 WHERE session_id = ? AND request_id = ? AND role = 'student'")
      .run(text, sessionId, requestId).changes > 0
  );
}
