import fs from "node:fs";
import path from "node:path";
import { createApp } from "./app.js";
import { loadConfig, loadEnvFile, repoRoot } from "./config.js";
import { openDatabase } from "./db.js";
import { createProvider, GEMINI, GROQ, withFallback } from "./llm/openai-compatible.js";

loadEnvFile();
const config = loadConfig();
const db = openDatabase(config.databasePath);

const { groqApiKey, groqModels, geminiApiKey, geminiModel } = config;
const providers = [
  ...(groqApiKey ? groqModels.map((model) => createProvider({ vendor: GROQ, apiKey: groqApiKey, model })) : []),
  ...(geminiApiKey ? [createProvider({ vendor: GEMINI, apiKey: geminiApiKey, model: geminiModel })] : []),
];
const llm = providers.length ? withFallback(providers) : null;

if (!llm) console.warn("GROQ_API_KEY is not set; the AI teacher is disabled.");

// Serve the built frontend when there is one (npm run build); in dev, Vite serves it on :5173.
const builtWeb = path.join(repoRoot, "web", "dist");
const webDir = fs.existsSync(path.join(builtWeb, "index.html")) ? builtWeb : undefined;

// Single-user app: listen on loopback only.
createApp({ db, llm, webDir }).listen(config.port, "127.0.0.1", () => {
  console.log(`API listening on http://127.0.0.1:${config.port}${webDir ? " (serving web/dist)" : ""}`);
});
