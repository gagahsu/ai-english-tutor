export type SttLanguage = "en-US" | "zh-TW";

export interface TranscriptionRequest {
  /** A complete WAV file (16 kHz mono PCM from the web app). Held in memory only, never stored. */
  audio: Buffer;
  language: SttLanguage;
  /** Lesson words likely to come up, to bias recognition. */
  vocabulary: string[];
}

/** Vendor-neutral speech-to-text engine. */
export interface SttProvider {
  /** Whether the engine is up and ready to transcribe right now. */
  ready(): Promise<boolean>;
  /** The recognised text, or "" when nothing was said. */
  transcribe(req: TranscriptionRequest): Promise<string>;
}
