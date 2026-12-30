import type { ClassPosition, LiveCorrection, LivePhrase } from "../api";

export type TeacherState = "connecting" | "speaking" | "listening" | "hearing" | "thinking" | "reconnecting" | "stopped";
export type Panel = "handout" | "translation" | "phrases" | "matching";

export interface SpokenExchange {
  id: string;
  student: string | null;
  /** The student's words come from the teacher's connection, which may reword them. */
  rough?: boolean;
  teacher: string | null;
  corrections: LiveCorrection[];
  phrase: LivePhrase | null;
}

export interface TeacherEvents {
  onState(state: TeacherState): void;
  /** The exchange being spoken; called again with the same id as it grows. */
  onExchange(exchange: SpokenExchange): void;
  onPosition(position: ClassPosition): void;
  onPanel(panel: Panel): void;
  onLevel(level: number): void;
  /** Something to tell the student; the class goes on. */
  onNotice(message: string): void;
  /** The class cannot go on in this mode without the student choosing what to do. */
  onFailed(message: string): void;
  /** An answer that did not get through, so it can be sent again. */
  onUnsent(text: string): void;
  /** The goodbye has been said. */
  onFinished(): void;
}

/** A voice teacher: Gemini Live, or the hands-free fallback. Both drive the same screen. */
export interface LiveTeacher {
  start(): Promise<void>;
  /** Ends the class connection and saves what was said. */
  stop(): Promise<void>;
  setMuted(muted: boolean): void;
  /** Off for loudspeakers: the microphone then waits until the teacher is done. */
  setInterruptible(on: boolean): void;
  /** A typed answer or request. */
  say(text: string): void;
  /** Tells the teacher what the student did on screen. */
  note(text: string): void;
  /** The student asks a teacher who went quiet to go on. */
  goOn(): void;
  /** The student asks for their pronunciation to be checked; only a teacher who hears the sound can. */
  checkSpeech?(): void;
  /** The student is stuck and wants help with this question. */
  hint?(): void;
  goTo(sectionId: string): Promise<void>;
}

export const emptyExchange = (): SpokenExchange => ({ id: crypto.randomUUID(), student: null, teacher: null, corrections: [], phrase: null });
