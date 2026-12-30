export interface TranscribeRequest {
  audio: Buffer;
  mimeType: string;
  /** What the student is probably talking about; steers similar-sounding words. */
  hint?: string;
}

/**
 * The only interface the server uses to reach a speech-to-text service. Implementations throw AppError
 * (STT_*) with zh-TW guidance, and never store the audio. The language is detected, because the
 * student may switch between English and Chinese.
 */
export interface SttProvider {
  transcribe(req: TranscribeRequest): Promise<{ text: string }>;
}
