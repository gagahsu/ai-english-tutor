import express, { type ErrorRequestHandler } from "express";
import { z, ZodError } from "zod";
import type { Db } from "./db.js";
import { AppError, llmNotConfigured, notionNotConfigured, sttNotConfigured } from "./errors.js";
import { extractLesson, extractRequestSchema } from "./lessons/extract.js";
import {
  getLesson,
  getSection,
  isKnownResourceBlock,
  keepSectionCorrection,
  listLessons,
  updateSectionContent,
} from "./lessons/repository.js";
import { syncAllLessons, syncLesson } from "./lessons/sync.js";
import { sectionContentSchema } from "./lessons/types.js";
import { toStudentLesson, toStudentLessonSummary } from "./lessons/views.js";
import type { LlmProvider } from "./llm/provider.js";
import type { NotionGateway } from "./notion/gateway.js";
import { exportLearningData, finishSession, sessionList, sessionView, startSession, submitTurn } from "./sessions/engine.js";
import { deleteSessions } from "./sessions/repository.js";
import { createSessionSchema, turnInputSchema } from "./sessions/types.js";
import type { SttProvider } from "./stt/provider.js";
import { getSettings, settingsPatchSchema, updateSettings } from "./settings.js";

export interface AppDeps {
  db: Db;
  /** Null when NOTION_TOKEN or NOTION_LESSONS_DATABASE_ID is missing; synced lessons stay usable. */
  notion: { gateway: NotionGateway; databaseId: string } | null;
  /** Null when MISTRAL_API_KEY is missing; lessons open with a fixed line and turns return LLM_NOT_CONFIGURED. */
  llm: LlmProvider | null;
  /** Null or omitted when WHISPER_URL is missing; the browser then does speech recognition. */
  stt?: SttProvider | null;
  /** The built frontend (web/dist) to serve at `/`; omitted in dev, where Vite serves it. */
  webDir?: string;
}

export function createApp({ db, notion, llm, stt = null, webDir }: AppDeps) {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "100kb" }));

  const requireNotion = () => {
    if (!notion) throw notionNotConfigured();
    return notion;
  };
  const requireLlm = () => {
    if (!llm) throw llmNotConfigured();
    return llm;
  };

  app.get("/api/notion/status", async (_req, res) => {
    if (!notion) {
      res.json({ configured: false, ok: false, error: toBody(notionNotConfigured()).error });
      return;
    }
    try {
      const databaseTitle = await notion.gateway.getDatabaseTitle(notion.databaseId);
      res.json({ configured: true, ok: true, databaseTitle });
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      res.json({ configured: true, ok: false, error: toBody(err).error });
    }
  });

  app.get("/api/llm/status", (_req, res) => {
    res.json(llm ? { configured: true, model: llm.model } : { configured: false, error: toBody(llmNotConfigured()).error });
  });

  app.get("/api/stt/status", async (_req, res) => {
    res.json({ configured: !!stt, ok: !!stt && (await stt.ready()) });
  });

  // The recording is held in memory for this request only; it is never written to disk or the log.
  app.post("/api/stt/transcribe", express.raw({ type: "audio/wav", limit: MAX_RECORDING_BYTES }), async (req, res) => {
    if (!stt) throw sttNotConfigured();
    const { language, lessonId } = transcribeQuerySchema.parse(req.query);
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw new AppError(400, "NO_AUDIO", "沒有收到錄音。");
    const lesson = lessonId ? getLesson(db, lessonId) : null;
    // Only the student-visible vocabulary: prompting with the answer key would bias what is "heard".
    const vocabulary = lesson ? toStudentLesson(lesson).sections.flatMap((s) => s.vocabulary.map((v) => v.term)) : [];
    res.json({ text: await stt.transcribe({ audio: req.body, language, vocabulary }) });
  });

  app.post("/api/lessons/sync", async (_req, res) => {
    const { gateway, databaseId } = requireNotion();
    res.json(await syncAllLessons(db, gateway, databaseId));
  });

  app.post("/api/lessons/:id/sync", async (req, res) => {
    res.json(await syncLesson(db, requireNotion().gateway, req.params.id));
  });

  app.get("/api/lessons", (_req, res) => {
    res.json({ lessons: listLessons(db).map(toStudentLessonSummary) });
  });

  app.get("/api/lessons/:id", (req, res) => {
    const lesson = getLesson(db, req.params.id);
    if (!lesson) throw lessonNotFound();
    res.json(toStudentLesson(lesson));
  });

  // Lesson-editing view (FR-02): deliberately includes the answer key and Notion source.
  app.get("/api/lessons/:id/sections/:sectionId", (req, res) => {
    const section = getSection(db, req.params.id, req.params.sectionId);
    if (!section) throw sectionNotFound();
    res.json(section);
  });

  app.put("/api/lessons/:id/sections/:sectionId", (req, res) => {
    const content = sectionContentSchema.parse(req.body);
    const section = updateSectionContent(db, req.params.id, req.params.sectionId, content);
    if (!section) throw sectionNotFound();
    res.json(section);
  });

  // Section extraction (SRS §6.4) runs per lesson on demand, so a first sync of every
  // lesson does not spend LLM quota on lessons that are never taught.
  app.post("/api/lessons/:id/extract", async (req, res) => {
    const { reextract } = extractRequestSchema.parse(req.body ?? {});
    res.json(await extractLesson(db, requireLlm(), req.params.id, reextract));
  });

  // For a corrected section whose Notion source changed: keep the correction instead of re-extracting.
  app.post("/api/lessons/:id/sections/:sectionId/keep-correction", (req, res) => {
    const section = keepSectionCorrection(db, req.params.id, req.params.sectionId);
    if (!section) throw new AppError(409, "NOTHING_TO_REVIEW", "這個章節目前不需要確認修正。");
    res.json(section);
  });

  app.get("/api/settings", (_req, res) => {
    res.json(getSettings(db));
  });

  app.put("/api/settings", (req, res) => {
    res.json(updateSettings(db, settingsPatchSchema.parse(req.body)));
  });

  app.post("/api/sessions", async (req, res) => {
    res.status(201).json(await startSession(db, llm, createSessionSchema.parse(req.body)));
  });

  app.get("/api/sessions/:id", (req, res) => {
    res.json(sessionView(db, req.params.id));
  });

  app.post("/api/sessions/:id/turns", async (req, res) => {
    res.json(await submitTurn(db, llm, req.params.id, turnInputSchema.parse(req.body)));
  });

  app.post("/api/sessions/:id/finish", async (req, res) => {
    res.json(await finishSession(db, llm, req.params.id));
  });

  app.get("/api/sessions", (req, res) => {
    const lessonId = typeof req.query.lessonId === "string" ? req.query.lessonId : undefined;
    res.json({ sessions: sessionList(db, lessonId) });
  });

  // Learning data stays under the student's control (NFR-05).
  app.delete("/api/sessions/:id", (req, res) => {
    if (!deleteSessions(db, req.params.id)) throw new AppError(404, "SESSION_NOT_FOUND", "找不到這堂課的上課紀錄。");
    res.status(204).end();
  });

  app.delete("/api/sessions", (req, res) => {
    // Guard against an accidental bare DELETE wiping everything.
    if (req.query.confirm !== "all") throw new AppError(400, "CONFIRM_REQUIRED", "刪除全部紀錄需要加上 confirm=all。");
    res.json({ deleted: deleteSessions(db) });
  });

  app.get("/api/export", (_req, res) => {
    const date = new Date().toISOString().slice(0, 10);
    res.attachment(`ai-english-tutor-${date}.json`).json(exportLearningData(db));
  });

  // Notion-hosted file URLs expire, so files are resolved on demand.
  app.get("/api/resources/:blockId", async (req, res) => {
    if (!isKnownResourceBlock(db, req.params.blockId)) {
      throw new AppError(404, "RESOURCE_NOT_FOUND", "找不到這個教材檔案。");
    }
    const url = await requireNotion().gateway.getFileUrl(req.params.blockId);
    if (!url) throw new AppError(404, "RESOURCE_NOT_FOUND", "Notion 上已找不到這個教材檔案，請重新同步。");
    res.redirect(302, url);
  });

  app.use("/api", (_req, _res, next) => next(new AppError(404, "NOT_FOUND", "找不到這個 API。")));
  // The frontend uses hash routes, so only static files need serving.
  if (webDir) app.use(express.static(webDir));
  app.use(errorHandler);
  return app;
}

// About 5 minutes of 16 kHz mono 16-bit audio.
const MAX_RECORDING_BYTES = "10mb";
const transcribeQuerySchema = z.object({
  language: z.enum(["en-US", "zh-TW"]),
  lessonId: z.string().min(1).optional(),
});

const lessonNotFound = () => new AppError(404, "LESSON_NOT_FOUND", "找不到這堂課。");
const sectionNotFound = () => new AppError(404, "SECTION_NOT_FOUND", "找不到這個章節。");

const toBody = (err: AppError) => ({ error: { code: err.code, message: err.message } });

const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof AppError) {
    res.status(err.status).json(toBody(err));
  } else if (err instanceof ZodError) {
    res.status(400).json({ error: { code: "INVALID_REQUEST", message: "資料格式不正確。", issues: err.issues } });
  } else if (err?.type === "entity.parse.failed" || err?.type === "entity.too.large") {
    res.status(err.status ?? 400).json({ error: { code: "INVALID_REQUEST", message: "請求內容無法解析或過大。" } });
  } else {
    // Log only the error, never request bodies (they may contain private transcripts).
    console.error(err);
    res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "伺服器發生錯誤。" } });
  }
};
