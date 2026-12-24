import { renderPageAsImage } from "unpdf";

/** Draws one page (1-based) as a JPEG data URL, large enough to read text inside its pictures. */
export async function pageImage(data: Buffer, page: number): Promise<string> {
  // pdf.js takes ownership of the bytes it is given, so hand it a copy.
  return renderPageAsImage(new Uint8Array(data), page, {
    canvasImport: () => import("@napi-rs/canvas"),
    width: 1280,
    format: "jpeg",
    quality: 0.85,
    toDataURL: true,
  });
}
