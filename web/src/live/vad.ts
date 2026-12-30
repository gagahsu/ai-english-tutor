// Decides from loudness alone when the student starts and stops talking (hands-free fallback only;
// Gemini Live does this itself).

export interface VadOptions {
  /** Speech this long counts as talking, so a click or a cough does not. */
  startMs?: number;
  /** A pause this long ends the turn; learners stop to think mid-sentence. */
  silenceMs?: number;
  /** Quietest level that can count as speech. */
  minLevel?: number;
}

const OVER_NOISE = 3;
/** The teacher's own voice may leak into the microphone, so interrupting her takes a clearer voice. */
const WHILE_TEACHER_SPEAKS = 3;

export function createVad({ startMs = 150, silenceMs = 1_300, minLevel = 0.012 }: VadOptions = {}) {
  let noise = 0.004;
  let talking = false;
  let loud = 0;
  let quiet = 0;
  return {
    push(level: number, ms: number, teacherSpeaking = false): "start" | "end" | null {
      const threshold = Math.max(minLevel, noise * OVER_NOISE) * (teacherSpeaking && !talking ? WHILE_TEACHER_SPEAKS : 1);
      if (level > threshold) {
        loud += ms;
        quiet = 0;
      } else {
        quiet += ms;
        if (!talking) loud = 0;
        // Follow the room's background noise, never the teacher or the student.
        if (!talking && !teacherSpeaking) noise += (level - noise) * 0.05;
      }
      if (!talking && loud >= startMs * (teacherSpeaking ? 2 : 1)) {
        talking = true;
        quiet = 0;
        return "start";
      }
      if (talking && quiet >= silenceMs) {
        talking = false;
        loud = 0;
        return "end";
      }
      return null;
    },
    /** How long it has been quiet. */
    get quietMs() {
      return quiet;
    },
    reset() {
      talking = false;
      loud = 0;
      quiet = 0;
    },
  };
}
