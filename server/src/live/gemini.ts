import { ApiError, AudioTranscriptionConfigMode, Behavior, GoogleGenAI, Modality, type LiveConnectConfig } from "@google/genai";
import { liveError, liveRateLimited, liveUnauthorized, liveUnreachable } from "../errors.js";
import type { LiveProvider, LiveSetup } from "./provider.js";

export interface GeminiLiveOptions {
  apiKey: string;
  model: string;
  captionModel: string;
  baseUrl?: string;
  /** Google documents v1beta for these tokens, but its SDK still warns that they need v1alpha. */
  apiVersion?: string;
  log?: (line: string) => void;
}

const TOKEN_MINUTES = 60;
// An A2 learner pauses mid-sentence; the default (about 800 ms) would cut them off.
const SILENCE_MS = 1_200;
// Compression deletes the oldest part of the conversation, so it should come late: audio takes 25
// tokens a second, about 30 minutes to this limit. A real class peaked at 2.8K of the free tier's 65K
// tokens a minute (AI Studio, 2026-12-30), so the context is not counted again on every turn.
const COMPRESS_AT = 48_000;
const COMPRESS_TO = 32_000;

export function liveConfig(setup: LiveSetup): LiveConnectConfig {
  return {
    responseModalities: [Modality.AUDIO],
    speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: setup.voice } } },
    systemInstruction: { parts: [{ text: setup.systemInstruction }] },
    ...(setup.tools.length
      ? {
          tools: [
            {
              functionDeclarations: setup.tools.map((t) => ({
                name: t.name,
                description: t.description,
                behavior: Behavior.NON_BLOCKING,
                ...(t.parameters ? { parametersJsonSchema: t.parameters } : {}),
              })),
            },
          ],
        }
      : {}),
    // Only a signal that the student spoke, and a fallback for the captions. Give it no vocabulary: with
    // the handout in context it already writes handout sentences the student never said.
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: SILENCE_MS, prefixPaddingMs: 300 } },
    contextWindowCompression: { triggerTokens: String(COMPRESS_AT), slidingWindow: { targetTokens: String(COMPRESS_TO) } },
  };
}

/** Word for word, thinking sounds included, and without a word about the lesson. */
export const captionConfig: LiveConnectConfig = {
  responseModalities: [Modality.TEXT],
  inputAudioTranscription: { languageCodes: [], mode: AudioTranscriptionConfigMode.VERBATIM },
};

export function createGeminiLive({ apiKey, model, captionModel, baseUrl, apiVersion = "v1beta", log = (line) => console.info(line) }: GeminiLiveOptions): LiveProvider {
  const ai = new GoogleGenAI({ apiKey, httpOptions: { apiVersion, timeout: 15_000, ...(baseUrl ? { baseUrl } : {}) } });

  async function mint(forModel: string, config: LiveConnectConfig, uses: number, startWithinMinutes: number, minutes: number) {
    const started = Date.now();
    const expiresAt = new Date(started + minutes * 60_000).toISOString();
    let status: number | "ok" | "network" = "network";
    try {
      const token = await ai.authTokens.create({
        config: {
          uses,
          expireTime: expiresAt,
          newSessionExpireTime: new Date(started + startWithinMinutes * 60_000).toISOString(),
          liveConnectConstraints: { model: forModel, config },
          // Lock exactly the fields above. The browser may still send its session resumption handle.
          lockAdditionalFields: [],
        },
      });
      if (!token.name) throw liveError(502);
      status = "ok";
      return { token: token.name, model: forModel, expiresAt, apiVersion, ...(baseUrl ? { baseUrl } : {}) };
    } catch (err) {
      if (!(err instanceof ApiError)) throw err instanceof Error && "code" in err && String(err.code).startsWith("LIVE_") ? err : liveUnreachable();
      status = err.status;
      if (status === 401 || status === 403 || /api key/i.test(err.message)) throw liveUnauthorized();
      if (status === 429) throw liveRateLimited();
      throw status >= 500 ? liveUnreachable() : liveError(status);
    } finally {
      log(`[live] token model=${forModel} status=${status} ms=${Date.now() - started}`);
    }
  }

  return {
    model,
    createToken: (setup) => mint(model, liveConfig(setup), 1, 2, TOKEN_MINUTES),
    // A transcription connection lasts about ten minutes, so one class needs several.
    createCaptionToken: () => mint(captionModel, captionConfig, 30, 180, 180),
  };
}
