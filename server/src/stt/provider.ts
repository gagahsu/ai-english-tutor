export interface TranscribeRequest {
  audio: Buffer;
  mimeType: string;
  /** What the student is probably talking about (the question, the vocabulary); steers similar-sounding words. */
  hint?: string;
}

/**
 * The only interface the app uses to reach a speech-to-text service, so the vendor can be swapped.
 * English only. Implementations throw AppError (STT_*) with zh-TW guidance, and never store the audio.
 */
export interface SttProvider {
  transcribe(req: TranscribeRequest): Promise<{ text: string }>;
}
