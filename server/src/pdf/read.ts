import { getDocumentProxy } from "unpdf";
import { AppError } from "../errors.js";

export interface PdfLine {
  text: string;
  /** Font size in points; the largest text on a handout page is its title. */
  size: number;
}
export interface PdfPage {
  /** 1-based page number. */
  number: number;
  lines: PdfLine[];
}

export const MAX_PDF_PAGES = 100;

interface TextItem {
  str: string;
  width: number;
  height: number;
  transform: number[];
  hasEOL: boolean;
}

/** Reads the text of every page. Throws an AppError with zh-TW guidance for unusable files. */
export async function readPdf(data: Buffer): Promise<PdfPage[]> {
  if (!data.subarray(0, 1024).includes("%PDF-")) throw invalidPdf();
  // pdf.js takes ownership of the bytes it is given, so hand it a copy.
  const doc = await getDocumentProxy(new Uint8Array(data)).catch((err: unknown) => {
    if (err instanceof Error && err.name === "PasswordException") {
      throw new AppError(422, "PDF_ENCRYPTED", "這份 PDF 有密碼保護，請先移除密碼再匯入。");
    }
    throw invalidPdf();
  });
  try {
    if (doc.numPages > MAX_PDF_PAGES) {
      throw new AppError(422, "PDF_TOO_LONG", `這份 PDF 超過 ${MAX_PDF_PAGES} 頁，請拆成一堂課一份再匯入。`);
    }
    const pages: PdfPage[] = [];
    for (let number = 1; number <= doc.numPages; number++) {
      const content = await (await doc.getPage(number)).getTextContent();
      pages.push({ number, lines: toLines(content.items.filter((i) => "str" in i) as TextItem[]) });
    }
    return pages;
  } catch (err) {
    throw err instanceof AppError ? err : invalidPdf();
  } finally {
    await doc.loadingTask.destroy();
  }
}

/** Joins text runs into lines, in the order the PDF draws them. */
export function toLines(items: TextItem[]): PdfLine[] {
  const lines: PdfLine[] = [];
  let current: (PdfLine & { y: number; right: number }) | null = null;
  const flush = () => {
    const text = current && unspace(current.text.replace(/\s+/g, " ").trim());
    if (current && text) lines.push({ text, size: current.size });
    current = null;
  };
  for (const item of items) {
    if (item.str) {
      const size = Math.round(item.height || Math.hypot(item.transform[2] ?? 0, item.transform[3] ?? 0));
      const [x, y] = [item.transform[4] ?? 0, item.transform[5] ?? 0];
      if (current && Math.abs(y - current.y) > Math.max(size, current.size) * 0.5) flush();
      if (current) {
        current.text += (x - current.right > size * 0.15 ? " " : "") + item.str;
        current.size = Math.max(current.size, size);
        current.right = x + item.width;
      } else {
        current = { text: item.str, size, y, right: x + item.width };
      }
    }
    if (item.hasEOL) flush();
  }
  flush();
  return lines;
}

/** Undoes letter-spacing: "本 課 重 點" is drawn as separate characters, but it is one phrase. */
function unspace(text: string): string {
  const parts = text.split(" ");
  return parts.length >= 4 && parts.every((p) => [...p].length === 1) ? parts.join("") : text;
}

const invalidPdf = () => new AppError(422, "PDF_INVALID", "無法讀取這個檔案，請確認它是完整的 PDF。");
