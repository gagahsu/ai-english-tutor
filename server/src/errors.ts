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
  new AppError(503, "LLM_NOT_CONFIGURED", "尚未設定 LLM：請在 .env 設定 GROQ_API_KEY。");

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
