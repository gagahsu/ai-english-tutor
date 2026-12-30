# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project status

P0-1 (data layer: PDF import and generation, SQLite, lesson API) and P0-2 (teaching engine: Groq/Gemini adapter, section extraction, teacher controller, sessions/turns, settings) are implemented in `server/`. P0-3 (voice UI: React frontend, STT/TTS, voice state machine, text fallback) is implemented in `web/`. P0-4 (after-class summary, resume, history, learning-data export/delete) is implemented on both sides. Next is P0-5: run acceptance tests AT-02 to AT-16 (AT-13 is retired) by hand in a real browser and fix what fails. The source of truth for requirements is `docs/SRS.md` (Traditional Chinese; v1.3 replaced Notion with PDFs and overrides older sections); `README.md` summarizes it. Project docs are written in Traditional Chinese (zh-TW), so keep new user-facing docs in that language unless asked otherwise.

The live voice class (FR-20 to FR-23) is implemented with Gemini Live and a hands-free Groq fallback. The user took a first real class on 2026-12-30; its problems led to the one-connection design below, which has only been run against a local stand-in. AT-17 to AT-21 still need a person with a microphone.

## Commands

npm workspaces (Node 22). Run these from the repo root:

```sh
npm install
npm run dev         # API on :3001 (tsx watch) + web on http://127.0.0.1:5173 (Vite, proxies /api)
npm test            # vitest: server, then web (jsdom)
npm run typecheck
npm run build       # server/dist + web/dist
npm start           # built API on :3001, also serving web/dist at /
npx -w server vitest run test/api.test.ts   # single file; add -t "<name>" for one test
npx -w web vitest run test/classroom.test.tsx
```

Voice features need a real browser and a person (Chrome or Edge on Windows). Headless Chrome has no English TTS voices and no speech recognition, so it exercises only the text fallbacks.

Config comes from the repo-root `.env` (see `.env.example`): `GROQ_API_KEY`, `GEMINI_API_KEY` (live voice, and the first LLM for text; Groq is the backup since 2026-12-30, the user's choice; `LLM_FIRST=groq` swaps them), and optionally `GROQ_MODELS`, `GROQ_VISION_MODEL`, `GEMINI_MODEL`, `GEMINI_LIVE_MODEL`, `GEMINI_LIVE_VOICE`, `GEMINI_CAPTION_MODEL`, `GEMINI_LIVE_API_VERSION`, `GEMINI_BASE_URL`, `PORT` and `DATABASE_PATH` (default `data/tutor.db`, gitignored). Without a key, PDFs can still be imported, sessions open with a fixed line, and turns and generation return `LLM_NOT_CONFIGURED`.

Groq's free plan (measured 2026-12-24) allows 100 requests a day and 8K tokens a minute **per model**, and `qwen/qwen3.8-27b` only 1K output tokens a minute. `GROQ_MODELS` is therefore a list tried in order (`withFallback`): when one model is limited, the next answers. Gemini's free tier may use the content to improve Google's products; the live class already sends it the handouts, and the app says so. Batch calls (extract, generate) set `rateLimitWaitMs` to sit out a per-minute limit; turns wait 5 s at most. In a Claude Code cloud container, run live LLM scripts with `NODE_USE_ENV_PROXY=1`, or Node's fetch bypasses the proxy that injects the key.


## Server layout

- One PDF is one lesson. `src/pdf/read.ts` reads text lines with font sizes (unpdf); `src/pdf/render.ts` typesets generated handouts (PDFKit + Noto Sans TC). Test fixtures are synthetic (`makePdf`, `samplePdf`, `seedLesson` in `test/fixtures.ts`); never copy real lesson content into the repo.
- `src/lessons/sections.ts` splits pages into sections by page title (largest text or a known name), drops running headers, and never drops unknown titles. Overview and closing slides are skipped, pages after an "Answer Key" divider are filed under the section they answer, and a comprehension page gets its passage as background; these teacher-only parts of `sourceMarkdown` are marked with `ANSWER_KEY_LABEL` and `BACKGROUND_LABEL`. `src/lessons/title.ts` names a lesson from its file name and cover. Both are pure functions.
- `src/lessons/import.ts` stores a PDF (deduplicated by SHA-256) and adds a small-talk Warm-up when the handout has none. `src/lessons/generate.ts` has the LLM write a schema-checked lesson, renders the PDF, and saves sections already extracted; answers go only into `referenceAnswers`, never the PDF. The schema repairs small slips (drops broken items, cuts extras, fixes blanks) instead of rejecting a lesson, and its retry does not echo the invalid reply, which would exceed 8K tokens a minute on Groq. `src/lessons/repository.ts` holds the SQLite access; PDFs are BLOBs in `lesson_files`. `src/db.ts` holds the schema as append-only migrations tracked by `PRAGMA user_version`. Lessons with `source = 'notion'` predate PDFs: still teachable, never updated, and extracted with their own prompt because their notes are answer keys.
- Text inside pictures (comics, signs): `readPdf` flags pages with little text and a picture (`hasPicture`), and `buildSections` lists them per section (`picturePages`). Extraction renders those pages (`src/pdf/page-image.ts`, `@napi-rs/canvas`) and a vision model reads them (`src/lessons/pictures.ts`); the text joins `sourceMarkdown` under `PICTURE_LABEL`. The page list is recomputed from the stored PDF, not saved. If the vision model is rate-limited, the section stays pending and the next class retries.
- `src/llm/provider.ts` is the vendor-neutral `LlmProvider` interface, and `src/llm/openai-compatible.ts` is the only code that talks to a vendor (Groq and Gemini share the OpenAI chat format; fetch, JSON mode, retries, error mapping, one non-sensitive usage log line per call). Past teacher turns are sent to the model in the full JSON reply format: with plain-text history the model starts its reply as plain text and Groq rejects it (`json_validate_failed`). `src/llm/structured.ts` validates JSON output against a zod schema and retries once with the validation error. Tests use `FakeLlm` (`test/fixtures.ts`).
- `src/lessons/extract.ts` runs the §6.4 extraction **per lesson on demand** (`POST /api/lessons/:id/extract`), not during import, so importing many PDFs doesn't spend LLM calls on lessons that are never taught. Until a section is extracted, the teacher works from `sourceMarkdown`. Warm-up is open small talk: unless a PDF prints its own questions it uses the fixed `WARM_UP_PROMPTS` ("How was your week?" and so on), and the diary in old Notion notes is stored as `referenceAnswers` for the teacher to use as background, never as quiz questions (the user's decision, 2026-10-29). `tidy()` strips Markdown and drops duplicate prompts.
- `src/sessions/controller.ts` is the pure teacher controller. It owns progression (`Progress`: section, question index, follow-ups used, pending Chinese-help phrase). The model only proposes `nextAction`, and `decide()` overrides it: it caps follow-ups and forces an advance, only the student can end early, Chinese help costs no follow-up, and balanced correction allows at most one immediate fix and never grades unverified STT. `src/sessions/prompt.ts` builds the teacher prompt. `src/sessions/engine.ts` runs a turn (LLM → controller → one transaction) and post-processes the reply so it matches the decision: at most about 3 sentences with exactly one question, an advance actually asks the next question, sentence help is always "You can say: … Can you try saying that?", a word request gets "It's <word>.", and there is no Markdown for TTS. When the teacher's last question asks what a word means (`asksMeaning()`), a Chinese answer is a normal answer, not Chinese help. Live testing showed that `ministral-14b` follows prompt rules only some of the time, so rules that matter are enforced in code. For example, a mixed-Chinese answer without help, or a word request (`wordRequest()`) answered wrongly, gets one `turn-recheck` call, and overlapping corrections are deduped per session. After the reply is composed, `reconcile()` moves Progress forward within the section when the reply clearly asks a later lesson question (content-word similarity), so a student answering ahead doesn't leave the controller one question behind. On an LLM error nothing is saved, so the same `requestId` can be resent.
- `src/sessions/summary.ts` builds the after-class summary (FR-11) for `POST /api/sessions/:id/finish`, which sets the state to `finished`. Corrections (all `feedback`, deferred included), phrases taught during Chinese help, and the covered sections' vocabulary come straight from the DB. The LLM writes only `overviewZh`, `naturalExpressions` and `nextSteps`. Its `naturalExpressions` are kept only when the `original` is one of the student's own reviewed sentences (not a repeat of the teacher's offered sentence, which `analyse()` detects by word similarity), differ from the suggestion, aren't Chinese, and don't overlap a recorded correction. If the LLM fails, a fixed zh-TW summary marked `degraded` is saved, and finishing again regenerates it (a good summary is never replaced by a fallback). Finishing a finished session returns the stored summary.
- History and data: `GET /api/sessions?lessonId=` (newest first, with answer counts) feeds resume and review. `DELETE /api/sessions/:id`, `DELETE /api/sessions?confirm=all` and `GET /api/export` (a JSON download including deferred feedback) cover NFR-05. `DELETE /api/lessons/:id` deletes a lesson with its PDF and sessions.
- `src/lessons/views.ts` holds the student-facing whitelist projections. `GET /api/lessons/:id/sections/:sectionId` is the deliberate exception: it is the full editing view for FR-02.

### Live class (server)

- `src/live/provider.ts` is the vendor-neutral `LiveProvider`; `src/live/gemini.ts` is the only server code that talks to Gemini Live. It mints a one-use ephemeral token with the model, system instruction and tools **locked inside**, so the answer key never reaches the browser. The browser then connects to Google directly.
- `src/live/prompt.ts` builds one teacher for the **whole class** on one connection, with every section's material and, when she reconnects, everything said so far. An earlier version opened a new connection per section to save tokens; the user's first real class (2026-12-30) showed her "losing her memory" at every change, while peaking at only 2.8K of the 65K tokens a minute. Printed dialogues become a numbered role-play script (`dialogue()`), or she skips lines. The prompt also bans the safety disclaimers Gemini adds to topics such as alcohol, except when the student is really unwell.
- `src/live/persona.ts` is who she is: Zoe, chatty, funny, upbeat, with fixed life facts (the user's choice, 2026-12-30). `src/sessions/memory.ts` is what she remembers between classes: `student_notes`, written by the after-class summary call from the student's own words, plus recent corrections. The student sees and deletes notes on the settings page; they go with the class they came from.
- **Every live tool is background-only** (`NON_BLOCKING`, answered `SILENT`). Tools she waited for made her say her line both before and after the result, and a check on "has the student answered" misfired because transcripts arrive late. Do not reintroduce either.
- Because no tool answers, the model may stop after a comment plus a tool call and wait for ever (seen in the second real class). `web/src/live/gemini.ts` catches this in code: when her turn ends without a question, a request or a role-play line (`handsOver()`), it sends a class note to go on, at most twice in a row. The student also has a "請老師繼續" button.
- `src/live/engine.ts` records where the class is. Unlike in the other modes, the teacher leads: `mark_progress` reports the section and question, `moveLive()` accepts only places that exist, and `askedQuestion()` recognises a question she forgot to mark. `recordLiveTurn()` saves each exchange (idempotent by `requestId`) with `inputLanguage: "conversation"`.
- **Captions come from a second connection** (`gemini-transcribe-live-1`, verbatim, `web/src/live/captions.ts`) that is told nothing about the lesson. The teacher connection's own `inputTranscription` rewrote the user's answers and turned "uh..." into a handout sentence (2026-12-30), so it is only a signal that the student spoke and a fallback. Never give speech recognition lesson vocabulary. The student can fix a caption (`PATCH /api/sessions/:id/live/turns/:requestId`), which marks it reviewed.
- Gemini's context compression **deletes** the oldest audio rather than summarising it, so it starts late (48K tokens, about 30 minutes).
- `gemini-4-live` is the default because it has no daily limit on the free tier; `gemini-live-1` allows 20 requests a day (AI Studio, 2026-12-30).
- `src/lessons/study.ts` writes the study guide (task, line-by-line translation, phrase cards, matching) once per section, on first use. Lines not found in the handout are dropped, and matching answers stay on the server. `src/lessons/pages.ts` finds the handout page of the current question.
- `src/stt/groq.ts` is Whisper for the hands-free class; it goes through the normal turn engine with `conversation: true`, so unreviewed speech still gets corrections. The student can delete a misheard one (`DELETE /api/sessions/:id/corrections/:correctionId`).

## Web layout

React 19 + Vite, with hash routes (`#/`, `#/lessons/:id`, `#/sessions/:id`, `#/settings`) and no router dependency.

- `src/voice/machine.ts` is the SRS §5 voice state machine as a pure reducer. Every exception state still allows typing and retrying, and none of them drops the draft. A failed answer keeps its `requestId`, so a resend is deduplicated by the server (AT-10). Recording is impossible in `TEACHER_SPEAKING` and `THINKING`.
- `src/voice/stt.ts` (SpeechRecognition, explicit en-US/zh-TW, manual start/stop), `src/voice/tts.ts` (speechSynthesis, English voice only, Chinese stripped before speaking, sentence chunking, a start watchdog that turns a silent failure into `TTS_UNAVAILABLE`), and `src/voice/mic.ts` (permission plus level meter on the settings page; nothing is recorded). The UI reaches them only through `Deps` (`src/deps.tsx`), so tests inject fakes.
- `src/classroom/useClassroom.ts` drives a lesson: it runs the one-time extraction, starts the session, and wires the machine to STT, TTS and the API. Submitted text is always reviewed (`verifiedByStudent: true`). "跟著說" records in en-US regardless of the toggle, and "跳過" sends `SKIP_REPEAT_TEXT`. `src/classroom/Classroom.tsx` is the SRS §9 layout: three columns on desktop, tabs plus a fixed control bar under 960px.
- Resume and summary: the start card offers "繼續上課" for the newest unfinished session that has answers. Resuming (or starting) has the teacher re-read her last line. "結束課程" or a lesson that completes on its own calls finish. The automatic call lets the goodbye finish speaking and runs once per session, so a failure leaves a retry button instead of a loop. `src/pages/SessionReview.tsx` shows a past session's summary and transcript, with delete. The settings page has export and delete-all.
- A PDF lesson shows the handout in an iframe beside the chat and jumps to the current section's page; the iframe is re-keyed per page because PDF viewers ignore a changed `#page`. Word meanings stay hidden until the student clicks. "再上一次" remounts the classroom; every lesson can be taken any number of times.
- `src/live/` is the live class. `teacher.ts` is the interface both voice engines implement; `gemini.ts` (Gemini Live) and `handsFree.ts` (Groq + browser speech, with `vad.ts`) are plain functions without React, tested with fake audio and sockets in `test/live.test.ts`. `audio.ts` holds the microphone worklet and gapless playback, `useLiveClass.ts` the state, `LiveClass.tsx` the screen. In `gemini.ts` a renewal (`goAway`) or the end waits until the teacher's audio has finished playing.
- Lesson links pass through `safeUrl()` (http(s) only). React escapes all lesson text.
- Effects must use block bodies. Current Chrome's `scrollIntoView` returns a Promise, which an expression-bodied effect hands to React as its cleanup function, crashing the page. `test/classroom.test.tsx` simulates this.

## What is being built

A single-user AI English tutor website. It teaches from PDF handouts, imported or written by the AI from a topic, through **turn-based voice conversation**, with a free-first cost model. The goal is to feel like the user's real one-on-one online class: the handout stays on screen, and the teacher moves from word meanings to comprehension to the student's own life. The user's handouts are private, so don't commit lesson content without consent.

Planned stack (still to be validated in P0): React + Vite + TypeScript frontend, Node.js + Express backend, SQLite, Groq LLM behind a provider adapter, browser Web Speech API for STT, and `speechSynthesis` for TTS.

## Architecture (from SRS §5–8)

```
Browser (UI + STT + TTS) ⇄ Node API (config/session/prompt) ⇄ LLM provider adapter → Groq (Gemini optional)
                               ⇅ SQLite (lessons, PDF files, sessions, settings)
```

- **PDF lessons (SRS §6.5):** the original file is stored and lessons never change after import, so sessions stay valid. Scanned PDFs have no text and are refused with an explanation. In handouts that do have text, a vision model reads pages whose exercise is inside a picture.
- **Answers stay on the backend** (SRS §6.4). `sourceMarkdown` and `referenceAnswers` are teacher-only. A one-time LLM extraction per section fills `prompts`, `vocabulary`, and `referenceAnswers`. The output is schema-validated, and on failure the lesson falls back to `sourceMarkdown`. Student-facing APIs return only a **whitelist**: titles, pages, `prompts`, the vocabulary list, material links, and the PDF itself.
- **LLM only via the backend.** The API key lives in a server env var (`.env`, gitignored; `.env.example` is allowed) and never in browser JS or exported lesson data. Keep the provider behind an adapter so it can be swapped, because free-tier limits change (Mistral ended its free API in 2026).
- **Structured LLM output.** The model returns JSON (`teacherReply`, `intent`, `nextAction`, `lessonSectionId`, `corrections[]`, `assistance{english, zhExplanation}`). The backend validates it against a schema. On invalid output it retries once, then degrades to a plain-text teacher reply. It must never crash the lesson.
- **A teacher controller, not the LLM, owns lesson progression** (follow-up, hint, correct, or advance section). Section state must survive Chinese-assistance detours and errors.
- **Voice state machine (frontend):** `IDLE → TEACHER_SPEAKING → WAITING_FOR_STUDENT → LISTENING → TRANSCRIPT_REVIEW → THINKING → TEACHER_SPEAKING`. The exception states are `MIC_DENIED`, `STT_UNSUPPORTED`, `STT_NO_MATCH`, `NETWORK_ERROR`, `LLM_RATE_LIMIT`, and `TTS_UNAVAILABLE`. Every one must fall back to text input or retry without losing the conversation. Recording is disabled while the teacher speaks. Turn submissions carry a `requestId` for dedup.
- **STT transcripts must be reviewed by the student** (editable, `verifiedByStudent`) before submission. Unverified STT text must not count toward grammar errors. The STT language is an explicit en-US / zh-TW toggle; don't assume mixed-language auto-detection.
- **Data model:** `Lesson → Section` (kind maps the handout's page titles such as Warm-up, Short Talk, Vocabulary, Conversation, and GROUP ACTIVITY). `Session → Turn → Feedback` (`deferred` flag for after-class corrections). `sourceMarkdown` and `referenceAnswers` must not be returned by student-facing endpoints (`GET /api/lessons/:id`).
- **Rendering safety:** escape lesson content when rendering and allow only http(s) links.
- **API surface:** `/api/lessons` (`import`, `generate`, list, get, rename, delete, `:id/pdf`, `PUT :id/sections/:sectionId` for corrections), `/api/sessions` (create, `:id/turns`, `:id/finish`, get), `/api/settings`. See SRS §7.

## Teaching behavior invariants (SRS §4)

- Defaults: `correctionMode: "balanced"`, `speechRate: 1.0`, `teachingLanguage: "english"`, `studentLevel: "A2"`, `locale: "zh-TW"`.
- The teacher speaks English, uses 1–3 sentences, and asks one core question per turn at A2 level.
- **Balanced correction:** correct immediately only errors that block meaning, and only one point at a time before resuming. Defer minor errors to the post-lesson summary. If a possible STT mishearing is suspected, ask the student to confirm instead of grading it.
- **Chinese / code-switch help is not a wrong answer.** Give one natural A2 English phrasing, have TTS read only the English, invite the student to repeat it (skippable), then return to the original question.
- Privacy: store text and corrections only, never raw audio. Don't log full transcripts in application logs.

## Roadmap

The P0 milestones (P0-1 data layer through P0-5 acceptance) are in SRS §12. The MVP is done only when the acceptance tests in SRS §11 pass. Features tagged P1/P2 are out of scope for P0. New requirements should be tagged P0/P1/P2 with acceptance criteria.
