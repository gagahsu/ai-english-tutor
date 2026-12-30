/** One tool the live teacher can call. She never waits for a result. */
export interface LiveTool {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
}

export interface LiveSetup {
  /** Teacher-only: holds the answer key, so it is locked into the token and never sent to the browser. */
  systemInstruction: string;
  tools: LiveTool[];
  voice: string;
}

export interface LiveToken {
  token: string;
  model: string;
  expiresAt: string;
  apiVersion?: string;
  /** Only set when a proxy or test server replaces Google's. */
  baseUrl?: string;
}

/**
 * The only interface the server uses to open realtime voice, so the vendor can be swapped. The
 * browser talks to the vendor directly with the short-lived token; the API key stays here.
 */
export interface LiveProvider {
  readonly model: string;
  createToken(setup: LiveSetup): Promise<LiveToken>;
  /** For a second connection that only writes down the student's words and knows nothing of the lesson. */
  createCaptionToken(): Promise<LiveToken>;
}
