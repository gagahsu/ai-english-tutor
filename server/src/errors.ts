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
  new AppError(503, "LLM_NOT_CONFIGURED", "尚未設定 LLM：請在 .env 設定 MISTRAL_API_KEY。");

export const llmRateLimited = () =>
  new AppError(429, "LLM_RATE_LIMIT", "AI 老師目前請求過多或免費額度已用完，請稍後再送出；你的回答已保留。");

export const llmModelUnavailable = (model: string) =>
  new AppError(
    502,
    "LLM_MODEL_UNAVAILABLE",
    `你的 Mistral 方案無法使用模型「${model}」（額度為 0），請在 .env 的 MISTRAL_MODEL 改用可用的模型，例如 ministral-14b-latest。`,
  );

export const llmNoBudget = () =>
  new AppError(502, "LLM_NO_BUDGET", "你的 Mistral 帳號目前沒有可用額度，請到 Mistral 後台確認方案與付款設定。");

export const llmUnauthorized = () =>
  new AppError(502, "LLM_UNAUTHORIZED", "Mistral API Key 無效或已撤銷，請更新 .env 的 MISTRAL_API_KEY。");

export const llmUnreachable = () =>
  new AppError(503, "LLM_UNREACHABLE", "暫時無法連線到 AI 老師，請檢查網路後重新送出；你的回答已保留。");

export const llmError = (status: number) =>
  new AppError(502, "LLM_ERROR", `AI 老師服務回傳錯誤（${status}），請稍後再試；你的回答已保留。`);
