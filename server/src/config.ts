import fs from "node:fs";
import path from "node:path";

export const repoRoot = path.resolve(import.meta.dirname, "../..");

export interface Config {
  port: number;
  databasePath: string;
  groqApiKey: string | undefined;
  /** Tried in order: each model has its own free quota. */
  groqModels: string[];
  /** Reads text inside handout pictures. */
  groqVisionModel: string;
  /** Which vendor answers first; the other one is the backup. */
  llmFirst: "gemini" | "groq";
  geminiApiKey: string | undefined;
  geminiModel: string;
  /** Realtime voice; uses geminiApiKey. */
  geminiLiveModel: string;
  geminiLiveVoice: string;
  /** Writes down the student's words during a live class. */
  geminiCaptionModel: string;
  geminiLiveApiVersion: string | undefined;
  /** Replaces Google's address, for a proxy or a local test server. */
  geminiBaseUrl: string | undefined;
}

/** Loads the repo-root .env into process.env without overriding variables that are already set. */
export function loadEnvFile(file = path.join(repoRoot, ".env")): void {
  if (fs.existsSync(file)) process.loadEnvFile(file);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databasePath = env.DATABASE_PATH ?? path.join(repoRoot, "data", "tutor.db");
  return {
    port: Number(env.PORT ?? 3001),
    databasePath: databasePath === ":memory:" ? databasePath : path.resolve(repoRoot, databasePath),
    groqApiKey: env.GROQ_API_KEY || undefined,
    groqModels: (env.GROQ_MODELS || "openai/gpt-oss-120b,openai/gpt-oss-20b,qwen/qwen3.8-27b")
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean),
    groqVisionModel: env.GROQ_VISION_MODEL || "qwen/qwen3.8-27b",
    llmFirst: env.LLM_FIRST?.trim().toLowerCase() === "groq" ? "groq" : "gemini",
    geminiApiKey: env.GEMINI_API_KEY || undefined,
    geminiModel: env.GEMINI_MODEL || "gemini-3.5-flash-lite",
    // Unlike the newer gemini-live-1, this one has no daily request limit on the free tier (2026-12).
    geminiLiveModel: env.GEMINI_LIVE_MODEL || "gemini-4-live",
    geminiLiveVoice: env.GEMINI_LIVE_VOICE || "Kore",
    geminiCaptionModel: env.GEMINI_CAPTION_MODEL || "gemini-transcribe-live-1",
    geminiLiveApiVersion: env.GEMINI_LIVE_API_VERSION || undefined,
    geminiBaseUrl: env.GEMINI_BASE_URL || undefined,
  };
}
