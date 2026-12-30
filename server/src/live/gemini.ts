import { ApiError, Behavior, GoogleGenAI, Modality, type LiveConnectConfig } from "@google/genai";
import { liveError, liveRateLimited, liveUnauthorized, liveUnreachable } from "../errors.js";
import type { LiveProvider, LiveSetup } from "./provider.js";

export interface GeminiLiveOptions {
  apiKey: string;
  model: string;
  voice: string;
  baseUrl?: string;
  /** Google documents v1beta for these tokens, but its SDK still warns that they need v1alpha. */
  apiVersion?: string;
  log?: (line: string) => void;
}

const TOKEN_MINUTES = 60;
// An A2 learner pauses mid-sentence; the default (about 800 ms) would cut them off.
const SILENCE_MS = 1_200;
// The free tier allows 65K input tokens a minute and the whole context may count on every turn, so
// keep it short. Each section also starts with a fresh context (see prompt.ts).
const COMPRESS_AT = 16_000;
const COMPRESS_TO = 8_000;

export function liveConfig(setup: LiveSetup, voice: string): LiveConnectConfig {
  return {
    responseModalities: [Modality.AUDIO],
    speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
    systemInstruction: { parts: [{ text: setup.systemInstruction }] },
    tools: [
      {
        functionDeclarations: setup.tools.map((t) => ({
          name: t.name,
          description: t.description,
          behavior: t.wait ? Behavior.BLOCKING : Behavior.NON_BLOCKING,
          ...(t.parameters ? { parametersJsonSchema: t.parameters } : {}),
        })),
      },
    ],
    inputAudioTranscription: setup.vocabulary.length ? { customVocabulary: setup.vocabulary.slice(0, 100) } : {},
    outputAudioTranscription: {},
    realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: SILENCE_MS, prefixPaddingMs: 300 } },
    contextWindowCompression: { triggerTokens: String(COMPRESS_AT), slidingWindow: { targetTokens: String(COMPRESS_TO) } },
  };
}

export function createGeminiLive({ apiKey, model, voice, baseUrl, apiVersion = "v1beta", log = (line) => console.info(line) }: GeminiLiveOptions): LiveProvider {
  const ai = new GoogleGenAI({ apiKey, httpOptions: { apiVersion, timeout: 15_000, ...(baseUrl ? { baseUrl } : {}) } });
  return {
    model,
    async createToken(setup) {
      const started = Date.now();
      const expiresAt = new Date(started + TOKEN_MINUTES * 60_000).toISOString();
      let status: number | "ok" | "network" = "network";
      try {
        const token = await ai.authTokens.create({
          config: {
            uses: 1,
            expireTime: expiresAt,
            newSessionExpireTime: new Date(started + 2 * 60_000).toISOString(),
            liveConnectConstraints: { model, config: liveConfig(setup, voice) },
            // Lock exactly the fields above. The browser may still send its session resumption handle.
            lockAdditionalFields: [],
          },
        });
        if (!token.name) throw liveError(502);
        status = "ok";
        return { token: token.name, model, expiresAt, apiVersion, ...(baseUrl ? { baseUrl } : {}) };
      } catch (err) {
        if (!(err instanceof ApiError)) throw err instanceof Error && "code" in err && String(err.code).startsWith("LIVE_") ? err : liveUnreachable();
        status = err.status;
        if (status === 401 || status === 403 || /api key/i.test(err.message)) throw liveUnauthorized();
        if (status === 429) throw liveRateLimited();
        throw status >= 500 ? liveUnreachable() : liveError(status);
      } finally {
        log(`[live] token model=${model} status=${status} ms=${Date.now() - started}`);
      }
    },
  };
}
