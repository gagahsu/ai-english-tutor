/** An error whose code and message are safe to return to the browser. */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const llmNotConfigured = () =>
  new AppError(503, "LLM_NOT_CONFIGURED", "尚未設定 LLM：請在 .env 設定 GROQ_API_KEY 或 GEMINI_API_KEY。");

export const llmRateLimited = () =>
  new AppError(429, "LLM_RATE_LIMIT", "AI 老師目前請求過多，請等一分鐘再送出；你的回答已保留。");

export const llmDailyLimit = () =>
  new AppError(429, "LLM_RATE_LIMIT", "AI 老師今天的免費額度用完了，請過幾個小時再繼續；你的回答和進度都已保留。");

export const llmTooLarge = () =>
  new AppError(502, "LLM_TOO_LARGE", "這次要處理的內容超過免費方案的單次上限，請縮短內容後再試。");

export const llmModelUnavailable = (vendor: string, model: string) =>
  new AppError(502, "LLM_MODEL_UNAVAILABLE", `你的 ${vendor} 帳號無法使用模型「${model}」，請在 .env 改用可用的模型。`);

export const llmNoBudget = (vendor: string) =>
  new AppError(502, "LLM_NO_BUDGET", `你的 ${vendor} 帳號目前沒有可用額度，請到 ${vendor} 後台確認方案與付款設定。`);

export const llmUnauthorized = (vendor: string, keyVar: string) =>
  new AppError(502, "LLM_UNAUTHORIZED", `${vendor} API Key 無效或已撤銷，請更新 .env 的 ${keyVar}。`);

export const llmUnreachable = () =>
  new AppError(503, "LLM_UNREACHABLE", "暫時無法連線到 AI 老師，請檢查網路後重新送出；你的回答已保留。");

export const llmError = (status: number) =>
  new AppError(502, "LLM_ERROR", `AI 老師服務回傳錯誤（${status}），請稍後再試；你的回答已保留。`);

export const liveNotConfigured = () =>
  new AppError(503, "LIVE_NOT_CONFIGURED", "尚未設定即時語音：請在 .env 設定 GEMINI_API_KEY（aistudio.google.com/apikey，免費）。");

export const liveUnauthorized = () =>
  new AppError(502, "LIVE_UNAUTHORIZED", "Gemini API Key 無效或沒有權限，請更新 .env 的 GEMINI_API_KEY。");

export const liveRateLimited = () =>
  new AppError(429, "LIVE_RATE_LIMIT", "Gemini 即時語音的免費額度暫時用完了，請等一分鐘再試，或改用備援語音。");

export const liveUnreachable = () =>
  new AppError(503, "LIVE_UNREACHABLE", "暫時無法連線到 Gemini 即時語音，請檢查網路後再試，或改用備援語音。");

export const liveError = (status: number) =>
  new AppError(502, "LIVE_ERROR", `Gemini 即時語音回傳錯誤（${status}），請稍後再試，或改用備援語音。`);

export const sttNotConfigured = () =>
  new AppError(503, "STT_NOT_CONFIGURED", "尚未設定備援語音：請在 .env 設定 GROQ_API_KEY。");

export const sttRateLimited = () =>
  new AppError(429, "STT_RATE_LIMIT", "Groq 語音辨識的免費額度暫時用完了，請稍後再試，或先打字回答。");

export const sttUnauthorized = () =>
  new AppError(502, "STT_UNAUTHORIZED", "Groq API Key 無效或已撤銷，請更新 .env 的 GROQ_API_KEY。");

export const sttUnreachable = () =>
  new AppError(503, "STT_UNREACHABLE", "暫時無法連線到 Groq 語音辨識，請再說一次，或先打字回答。");

export const sttError = (status: number) =>
  new AppError(502, "STT_ERROR", `Groq 語音辨識回傳錯誤（${status}），請再說一次，或先打字回答。`);
