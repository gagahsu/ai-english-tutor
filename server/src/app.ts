import express, { type ErrorRequestHandler } from "express";
import { z, ZodError } from "zod";
import type { Db } from "./db.js";
import { AppError, llmNotConfigured } from "./errors.js";
import { extractLesson } from "./lessons/extract.js";
import { generateLesson, generateRequestSchema } from "./lessons/generate.js";
import { importPdf } from "./lessons/import.js";
import {
  deleteLesson,
  getLesson,
  getLessonFile,
  getSection,
  listLessons,
  renameLesson,
  updateSectionContent,
} from "./lessons/repository.js";
import { sectionContentSchema } from "./lessons/types.js";
import { toStudentLesson, toStudentLessonListItem } from "./lessons/views.js";
import type { LlmProvider } from "./llm/provider.js";
import { exportLearningData, finishSession, sessionList, sessionView, startSession, submitTurn } from "./sessions/engine.js";
import { deleteSessions } from "./sessions/repository.js";
import { createSessionSchema, turnInputSchema } from "./sessions/types.js";
import { getSettings, settingsPatchSchema, updateSettings } from "./settings.js";

export interface AppDeps {
  db: Db;
  /** Null when no LLM key is set; lessons open with a fixed line and turns return LLM_NOT_CONFIGURED. */
  llm: LlmProvider | null;
  /** Reads text inside handout pictures; without it that text is unknown to the teacher. */
  vision?: LlmProvider | null;
  /** The built frontend (web/dist) to serve at `/`; omitted in dev, where Vite serves it. */
  webDir?: string;
}

const MAX_PDF_BYTES = 40 * 1024 * 1024;
const importQuerySchema = z.object({ filename: z.string().trim().min(1).max(255).default("handout.pdf") });
const renameSchema = z.object({ title: z.string().trim().min(1).max(200) });
const encodeRFC5987 = (s: string) => encodeURIComponent(s).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function createApp({ db, llm, vision = null, webDir }: AppDeps) {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "100kb" }));

  const requireLlm = () => {
    if (!llm) throw llmNotConfigured();
    return llm;
  };

  app.get("/api/llm/status", (_req, res) => {
    res.json(llm ? { configured: true, model: llm.model } : { configured: false, error: toBody(llmNotConfigured()).error });
  });

  // One PDF is one lesson: the body is the file itself.
  app.post("/api/lessons/import", express.raw({ type: "application/pdf", limit: MAX_PDF_BYTES }), async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new AppError(400, "PDF_REQUIRED", "請選擇一個 PDF 檔案。");
    const { filename } = importQuerySchema.parse(req.query);
    const { lesson, duplicate, warnings } = await importPdf(db, { fileName: filename, data: req.body });
    res.status(duplicate ? 200 : 201).json({ lesson: toStudentLesson(lesson), duplicate, warnings });
  });

  app.post("/api/lessons/generate", async (req, res) => {
    const lesson = await generateLesson(db, requireLlm(), generateRequestSchema.parse(req.body));
    res.status(201).json({ lesson: toStudentLesson(lesson) });
  });

  app.get("/api/lessons", (_req, res) => {
    res.json({ lessons: listLessons(db).map(toStudentLessonListItem) });
  });

  app.get("/api/lessons/:id", (req, res) => {
    const lesson = getLesson(db, req.params.id);
    if (!lesson) throw lessonNotFound();
    res.json(toStudentLesson(lesson));
  });

  app.patch("/api/lessons/:id", (req, res) => {
    const { title } = renameSchema.parse(req.body);
    if (!renameLesson(db, req.params.id, title)) throw lessonNotFound();
    res.json(toStudentLesson(getLesson(db, req.params.id)!));
  });

  // Also deletes the classes taken with it; the web page asks for confirmation first.
  app.delete("/api/lessons/:id", (req, res) => {
    if (!deleteLesson(db, req.params.id)) throw lessonNotFound();
    res.status(204).end();
  });

  app.get("/api/lessons/:id/pdf", (req, res) => {
    const file = getLessonFile(db, req.params.id);
    if (!file) throw new AppError(404, "PDF_NOT_FOUND", "這堂課沒有 PDF 教材。");
    const disposition = req.query.download === "1" ? "attachment" : "inline";
    res
      .set("Content-Type", "application/pdf")
      .set("Content-Disposition", `${disposition}; filename*=UTF-8''${encodeRFC5987(file.name)}`)
      .set("X-Content-Type-Options", "nosniff")
      .send(file.data);
  });

  // Lesson-editing view (FR-02): deliberately includes the answer key and source text.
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

  // Section extraction (SRS §6.4) runs per lesson on demand, so importing
  // many handouts does not spend LLM quota on lessons that are never taught.
  app.post("/api/lessons/:id/extract", async (req, res) => {
    res.json(await extractLesson(db, requireLlm(), req.params.id, vision));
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

  app.use("/api", (_req, _res, next) => next(new AppError(404, "NOT_FOUND", "找不到這個 API。")));
  // The frontend uses hash routes, so only static files need serving.
  if (webDir) app.use(express.static(webDir));
  app.use(errorHandler);
  return app;
}

const lessonNotFound = () => new AppError(404, "LESSON_NOT_FOUND", "找不到這堂課。");
const sectionNotFound = () => new AppError(404, "SECTION_NOT_FOUND", "找不到這個章節。");

const toBody = (err: AppError) => ({ error: { code: err.code, message: err.message } });

const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof AppError) {
    res.status(err.status).json(toBody(err));
  } else if (err instanceof ZodError) {
    res.status(400).json({ error: { code: "INVALID_REQUEST", message: "資料格式不正確。", issues: err.issues } });
  } else if (err?.type === "entity.too.large" && err.limit === MAX_PDF_BYTES) {
    res.status(413).json({ error: { code: "PDF_TOO_LARGE", message: "PDF 檔案太大（上限 40 MB）。" } });
  } else if (err?.type === "entity.parse.failed" || err?.type === "entity.too.large") {
    res.status(err.status ?? 400).json({ error: { code: "INVALID_REQUEST", message: "請求內容無法解析或過大。" } });
  } else {
    // Log only the error, never request bodies (they may contain private transcripts).
    console.error(err);
    res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "伺服器發生錯誤。" } });
  }
};
