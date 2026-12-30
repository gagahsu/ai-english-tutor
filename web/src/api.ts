// Typed client for the Node API. Shapes mirror server/src/*/views.ts (student-facing only).

export type SttLanguage = "en-US" | "zh-TW";

export type VoiceMode = "live" | "hands-free" | "push-to-talk";

export interface Settings {
  correctionMode: "balanced";
  speechRate: number;
  teachingLanguage: "english";
  studentLevel: "A1" | "A2" | "B1" | "B2" | "C1" | "C2";
  locale: "zh-TW";
  sttLanguage: SttLanguage;
  voiceMode?: VoiceMode;
  teacher: TeacherId;
  /** Null: the teacher's own voice. */
  teacherVoice: string | null;
  customTeacherName: string;
  customTeacherAbout: string;
}

export type TeacherId = "zoe" | "owen" | "maya" | "grace" | "custom";
export type TeacherChoice = Pick<Settings, "teacher" | "teacherVoice" | "customTeacherName" | "customTeacherAbout">;
export interface TeacherList {
  teachers: { id: TeacherId; name: string; voice: string; aboutZh: string }[];
  voices: { name: string; gender: "female" | "male"; styleZh: string }[];
}
export type PreviewToken = Pick<LiveConnection, "token" | "model" | "apiVersion" | "baseUrl">;

export interface LessonSummary {
  id: string;
  title: string;
  /** `notion` lessons were synced before PDFs replaced Notion. */
  source: "pdf" | "generated" | "notion";
  level: string | null;
  course: string | null;
  series: string | null;
  unit: number | null;
  totalUnits: number | null;
  stale: boolean;
  addedAt: string;
}

export interface LessonListItem extends LessonSummary {
  hasFile: boolean;
  timesTaken: number;
  lastTakenAt: string | null;
}

export interface ImportResult {
  lesson: Lesson;
  duplicate: boolean;
  warnings: string[];
}

export interface Resource {
  kind: string;
  name?: string;
  url?: string;
}

export interface LessonSection {
  id: string;
  kind: string;
  title: string;
  /** First page in the PDF; null when the section is not in it. */
  page: number | null;
  prompts: string[];
  vocabulary: { term: string; meaningZh?: string }[];
  resources: Resource[];
  extractionStatus: "pending" | "done" | "failed";
}

export interface Lesson extends LessonSummary {
  file: { name: string; pages: number } | null;
  sections: LessonSection[];
}

export interface Assistance {
  english: string;
  zhExplanation?: string;
}

export interface Correction {
  id?: string;
  type: string;
  original: string;
  suggestion: string;
  reasonZh: string | null;
}

export interface TeacherTurn {
  id: string;
  role: "teacher";
  text: string;
  lessonSectionId: string | null;
  intent: string | null;
  nextAction: string | null;
  assistance: Assistance | null;
  degraded: boolean;
  createdAt: string;
}

export interface StudentTurn {
  id: string;
  role: "student";
  text: string;
  requestId: string | null;
  inputLanguage: string | null;
  verifiedByStudent: boolean | null;
  corrections: Correction[];
  createdAt: string;
}

export type Turn = TeacherTurn | StudentTurn;

export interface SessionProgress {
  id: string;
  state: "active" | "completed" | "finished";
  sectionId: string | null;
  sectionTitle: string | null;
  questionIndex: number;
}

export interface Session extends SessionProgress {
  lessonId: string;
  lessonTitle: string;
  settings: Settings;
  startedAt: string;
  endedAt: string | null;
  turns: Turn[];
  summary: SessionSummary | null;
}

export interface SessionSummary {
  generatedAt: string;
  degraded: boolean;
  overviewZh: string;
  sectionsCovered: { id: string; title: string }[];
  stats: { answers: number; chineseHelp: number; corrections: number };
  corrections: Correction[];
  naturalExpressions: { original: string; better: string; noteZh?: string }[];
  phrases: Assistance[];
  vocabulary: { term: string; meaningZh?: string }[];
  nextSteps: string[];
}

export interface SessionListItem extends SessionProgress {
  lessonId: string;
  lessonTitle: string;
  startedAt: string;
  endedAt: string | null;
  answers: number;
  hasSummary: boolean;
}

export interface Exchange {
  student: StudentTurn;
  teacher: TeacherTurn;
  session: SessionProgress;
}

/** Where the class is, including the handout page of the current question. */
export interface ClassPosition extends SessionProgress {
  question: string | null;
  questionCount: number;
  page: number | null;
}

export interface LiveCorrection {
  /** For pronunciation, `original` is the word and `better` its KK symbols. */
  kind?: "expression" | "pronunciation";
  original: string;
  better: string;
  reasonZh?: string;
}
export interface LivePhrase {
  english: string;
  meaningZh?: string;
}
export interface LiveTurnInput {
  requestId: string;
  sectionId: string;
  student: string | null;
  teacher: string | null;
  corrections: LiveCorrection[];
  phrase: LivePhrase | null;
}
export interface LiveConnection {
  token: string;
  model: string;
  expiresAt: string;
  apiVersion?: string;
  baseUrl?: string;
  position: ClassPosition;
  /** Token for the separate captions connection; null when it could not be made. */
  captions?: { token: string; model: string; apiVersion?: string; baseUrl?: string } | null;
  /** Printed role-play lines: after one of these the teacher waits for the student's line. */
  script?: string[];
  /** Section ids in teaching order. */
  sections?: string[];
}
export type ClassMove = { action: "mark"; section: number; question: number } | { action: "go_to"; sectionId: string } | { action: "end" };

export interface StudyGuide {
  taskZh: string;
  lines: { en: string; zh: string }[];
  phrases: { term: string; meaningZh: string; noteZh?: string; example: string; exampleZh: string }[];
  matching: { items: string[]; options: { key: string; text: string }[] } | null;
}
export interface MatchResult {
  results: { correct: boolean; answer: string }[];
  score: number;
  total: number;
}

export interface VoiceStatus {
  live: { configured: boolean; model?: string };
  handsFree: { configured: boolean };
}

export interface ServiceStatus {
  configured: boolean;
  ok?: boolean;
  model?: string;
  error?: { code: string; message: string };
}

/** An error whose zh-TW message can be shown to the student as is. */
export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 0,
  ) {
    super(message);
  }
}

const TURN_TIMEOUT_MS = 60_000;

async function request<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": body instanceof Blob ? body.type || "application/pdf" : "application/json" },
      body: body === undefined || body instanceof Blob ? body : JSON.stringify(body),
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      throw new ApiError("TIMEOUT", "老師回覆逾時，請重新送出；你的回答還在。");
    }
    throw new ApiError("NETWORK_ERROR", "無法連線到伺服器，請確認網站後端有在執行後再試。");
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const error = (data as { error?: { code?: string; message?: string } } | null)?.error;
    throw new ApiError(error?.code ?? "HTTP_ERROR", error?.message ?? `伺服器錯誤（${res.status}）`, res.status);
  }
  return data as T;
}

/** The lesson's PDF; `page` opens the browser viewer there. */
export const pdfUrl = (lessonId: string, page?: number | null) =>
  `/api/lessons/${encodeURIComponent(lessonId)}/pdf${page ? `#page=${page}&view=FitH&navpanes=0` : ""}`;

export const api = {
  llmStatus: () => request<ServiceStatus>("GET", "/api/llm/status"),
  listLessons: () => request<{ lessons: LessonListItem[] }>("GET", "/api/lessons").then((r) => r.lessons),
  getLesson: (id: string) => request<Lesson>("GET", `/api/lessons/${encodeURIComponent(id)}`),
  importPdf: (file: File) => request<ImportResult>("POST", `/api/lessons/import?filename=${encodeURIComponent(file.name)}`, file),
  // Writing a whole lesson takes a minute or so; the server has its own timeout.
  generateLesson: (input: { topic: string; level?: string; notes?: string }) =>
    request<{ lesson: Lesson }>("POST", "/api/lessons/generate", input).then((r) => r.lesson),
  renameLesson: (id: string, title: string) => request<Lesson>("PATCH", `/api/lessons/${encodeURIComponent(id)}`, { title }),
  deleteLesson: (id: string) => request<null>("DELETE", `/api/lessons/${encodeURIComponent(id)}`),
  extractLesson: (id: string) => request<unknown>("POST", `/api/lessons/${encodeURIComponent(id)}/extract`, {}),
  getSettings: () => request<Settings>("GET", "/api/settings"),
  updateSettings: (patch: Partial<Settings>) => request<Settings>("PUT", "/api/settings", patch),
  startSession: (lessonId: string, sectionId?: string) => request<Session>("POST", "/api/sessions", { lessonId, sectionId }),
  startLiveSession: (lessonId: string, sectionId?: string) => request<Session>("POST", "/api/sessions", { lessonId, sectionId, live: true }),
  teachers: () => request<TeacherList>("GET", "/api/teachers"),
  previewTeacher: (choice: TeacherChoice) => request<PreviewToken>("POST", "/api/teachers/preview", choice),
  voiceStatus: () => request<VoiceStatus>("GET", "/api/voice/status"),
  classPosition: (id: string) => request<ClassPosition>("GET", `/api/sessions/${encodeURIComponent(id)}/position`),
  connectLive: (id: string) => request<LiveConnection>("POST", `/api/sessions/${encodeURIComponent(id)}/live/connect`),
  saveLiveTurn: (id: string, turn: LiveTurnInput) =>
    request<{ position: ClassPosition | null }>("POST", `/api/sessions/${encodeURIComponent(id)}/live/turns`, turn),
  editSpoken: (id: string, requestId: string, text: string) =>
    request<null>("PATCH", `/api/sessions/${encodeURIComponent(id)}/live/turns/${encodeURIComponent(requestId)}`, { text }),
  moveClass: (id: string, move: ClassMove) =>
    request<{ position: ClassPosition }>(
      "POST",
      `/api/sessions/${encodeURIComponent(id)}/live/progress`,
      move,
    ),
  transcribe: (id: string, wav: Blob) =>
    request<{ text: string }>("POST", `/api/sessions/${encodeURIComponent(id)}/transcribe`, wav, TURN_TIMEOUT_MS),
  studyGuide: (lessonId: string, sectionId: string) =>
    request<StudyGuide>("POST", `/api/lessons/${encodeURIComponent(lessonId)}/sections/${encodeURIComponent(sectionId)}/study`),
  gradeMatching: (lessonId: string, sectionId: string, picks: (string | null)[]) =>
    request<MatchResult>("POST", `/api/lessons/${encodeURIComponent(lessonId)}/sections/${encodeURIComponent(sectionId)}/match`, { picks }),
  dropCorrection: (sessionId: string, correctionId: string) =>
    request<Session>("DELETE", `/api/sessions/${encodeURIComponent(sessionId)}/corrections/${encodeURIComponent(correctionId)}`),
  getSession: (id: string) => request<Session>("GET", `/api/sessions/${encodeURIComponent(id)}`),
  listSessions: (lessonId?: string) =>
    request<{ sessions: SessionListItem[] }>("GET", `/api/sessions${lessonId ? `?lessonId=${encodeURIComponent(lessonId)}` : ""}`).then(
      (r) => r.sessions,
    ),
  // Summaries can take a while (one LLM call), so no short timeout here.
  finishSession: (id: string) => request<Session>("POST", `/api/sessions/${encodeURIComponent(id)}/finish`),
  deleteSession: (id: string) => request<null>("DELETE", `/api/sessions/${encodeURIComponent(id)}`),
  listNotes: () => request<{ notes: { id: string; text: string; createdAt: string }[] }>("GET", "/api/notes").then((r) => r.notes),
  deleteNote: (id: string) => request<null>("DELETE", `/api/notes/${encodeURIComponent(id)}`),
  deleteAllSessions: () => request<{ deleted: number }>("DELETE", "/api/sessions?confirm=all"),
  submitTurn: (
    sessionId: string,
    turn: { requestId: string; text: string; inputLanguage: SttLanguage; verifiedByStudent: boolean; conversation?: boolean },
  ) => request<Exchange>("POST", `/api/sessions/${encodeURIComponent(sessionId)}/turns`, turn, TURN_TIMEOUT_MS),
};
