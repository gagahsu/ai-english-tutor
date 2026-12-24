import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api as realApi, type Lesson, type LessonListItem } from "../src/api";
import { DepsProvider } from "../src/deps";
import { LessonList } from "../src/pages/LessonList";
import type { SttEngine } from "../src/voice/stt";
import type { TtsEngine } from "../src/voice/tts";

const item = (over: Partial<LessonListItem>): LessonListItem => ({
  id: "l1", title: "Weekend Plans", source: "pdf", level: "A2", course: null, series: null, unit: null, totalUnits: null,
  stale: false, addedAt: "2026-12-24T00:00:00Z", hasFile: true, timesTaken: 0, lastTakenAt: null, ...over,
});
const lesson = (title: string) => ({ ...item({ title }), file: { name: "x.pdf", pages: 3 }, sections: [] }) as Lesson;

let api: typeof realApi;
beforeEach(() => {
  api = {
    ...realApi,
    llmStatus: vi.fn(async () => ({ configured: true, model: "m" })),
    listSessions: vi.fn(async () => []),
    listLessons: vi.fn(async () => [item({}), item({ id: "l2", title: "Old one", source: "notion", hasFile: false, timesTaken: 2, lastTakenAt: "2026-12-20T10:00:00Z" })]),
    importPdf: vi.fn(), generateLesson: vi.fn(), deleteLesson: vi.fn(async () => null), renameLesson: vi.fn(),
  };
});
const open = () =>
  render(
    <DepsProvider deps={{ api, stt: { supported: false } as SttEngine, tts: { supported: false } as TtsEngine }}>
      <LessonList />
    </DepsProvider>,
  );

describe("lesson library", () => {
  it("shows each lesson's PDF and how often it was taken, and offers taking it again", async () => {
    open();
    const first = (await screen.findByText("Weekend Plans")).closest("li")!;
    expect(within(first).getByText(/還沒上過/)).toBeTruthy();
    expect(within(first).getByRole("link", { name: "PDF" }).getAttribute("href")).toBe("/api/lessons/l1/pdf");
    const second = screen.getByText("Old one").closest("li")!;
    expect(within(second).getByText(/上過 2 次/)).toBeTruthy();
    expect(within(second).getByRole("link", { name: "再上一次" }).getAttribute("href")).toBe("#/lessons/l2");
    expect(within(second).queryByRole("link", { name: "PDF" })).toBeNull();
  });

  it("imports several PDFs and reports each one, even when one fails", async () => {
    vi.mocked(api.importPdf)
      .mockResolvedValueOnce({ lesson: lesson("One"), duplicate: false, warnings: ["第 2 頁沒有文字。"] })
      .mockRejectedValueOnce(new ApiError("PDF_NO_TEXT", "這份 PDF 沒有可讀取的文字。"))
      .mockResolvedValueOnce({ lesson: lesson("Three"), duplicate: true, warnings: [] });
    open();
    const pdf = (name: string) => new File(["%PDF-"], name, { type: "application/pdf" });
    await userEvent.upload(await screen.findByLabelText("選擇 PDF"), [pdf("a.pdf"), pdf("b.pdf"), pdf("c.pdf")]);
    const results = await screen.findByRole("list", { name: "匯入結果" });
    await waitFor(() => expect(within(results).getAllByRole("listitem").map((l) => l.textContent)).toEqual([
      "a.pdf：已加入「One」。第 2 頁沒有文字。",
      "b.pdf：這份 PDF 沒有可讀取的文字。",
      "c.pdf：之前匯入過了：「Three」。",
    ]));
    expect(api.listLessons).toHaveBeenCalledTimes(2);
  });

  it("generates a lesson from a topic, and keeps the topic when it fails", async () => {
    vi.mocked(api.generateLesson).mockRejectedValueOnce(new ApiError("GENERATION_FAILED", "請再試一次")).mockResolvedValueOnce(lesson("A2 Camping"));
    open();
    const button = await screen.findByRole("button", { name: "製作 PDF 教材" });
    expect(button).toHaveProperty("disabled", true);
    await userEvent.type(screen.getByLabelText("主題"), "camping");
    await userEvent.click(button);
    expect((await screen.findByRole("alert")).textContent).toBe("請再試一次");
    await userEvent.click(button);
    expect((await screen.findByRole("link", { name: "A2 Camping" })).getAttribute("href")).toBe("#/lessons/l1");
    expect(api.generateLesson).toHaveBeenLastCalledWith({ topic: "camping", level: undefined, notes: undefined });
  });

  it("deletes a lesson only after confirming", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    open();
    const button = await screen.findByRole("button", { name: "刪除 Old one" });
    await userEvent.click(button);
    expect(api.deleteLesson).not.toHaveBeenCalled();
    await userEvent.click(button);
    expect(api.deleteLesson).toHaveBeenCalledWith("l2");
    expect(confirm.mock.calls[0]![0]).toContain("2 次上課紀錄");
    confirm.mockRestore();
  });
});
