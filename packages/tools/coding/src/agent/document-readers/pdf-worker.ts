/**
 * Worker entry of the PDF document reader: one PDF per worker. pdf.js inflates and parses a page in
 * one synchronous stretch, so it runs off the main thread, where `terminate()` can stop it.
 */
import { Buffer } from "node:buffer";
import type { PdfWorkerReply, PdfWorkerRequest } from "./pdf.js";

/** Named through a constant, so the type checker does not need the optional peer. */
const PDF_PEER = "pdf-parse";
/** pdf-parse loops over the page count the file declares, once per call, so a forged count must not reach it. */
const MAX_DECLARED_PAGES = 100_000;

/** The part of the v2 `PDFParse` class used here, typed locally because the peer is optional. */
type PdfParseCtor = new (options: {
  readonly data: Uint8Array;
  readonly isEvalSupported: boolean;
}) => {
  getInfo(): Promise<{ readonly total: number }>;
  getText(options: { readonly partial: number[]; readonly pageJoiner: string }): Promise<{ readonly text: string }>;
};

const scope = globalThis as unknown as {
  onmessage: ((event: { data: PdfWorkerRequest }) => void) | null;
  postMessage: (reply: PdfWorkerReply) => void;
};

async function extract({ data, maxPages, maxTextBytes }: PdfWorkerRequest): Promise<PdfWorkerReply> {
  const { PDFParse } = (await import(PDF_PEER)) as { PDFParse?: PdfParseCtor };
  if (typeof PDFParse !== "function") throw new Error("the pdf-parse peer must be version 2 or later");
  // No eval: a PDF function must not become code.
  const parser = new PDFParse({ data, isEvalSupported: false });
  const pages = (await parser.getInfo()).total;
  if (pages > MAX_DECLARED_PAGES) throw new Error(`it declares ${pages} pages, more than ${MAX_DECLARED_PAGES}`);
  let text = "";
  let textBytes = 0;
  for (let page = 1; page <= pages; page++) {
    if (page > maxPages) return { text, pages, page: maxPages, truncatedBy: "pages" };
    const pageText = (await parser.getText({ partial: [page], pageJoiner: "" })).text;
    const bytes = Buffer.from(pageText, "utf8");
    if (textBytes + bytes.length > maxTextBytes) {
      // `stream` drops a character the cut split.
      text += new TextDecoder().decode(bytes.subarray(0, maxTextBytes - textBytes), { stream: true });
      return { text, pages, page, truncatedBy: "bytes" };
    }
    text += pageText;
    textBytes += bytes.length;
  }
  return { text, pages, page: pages, truncatedBy: null };
}

scope.onmessage = (event) => {
  extract(event.data).then(scope.postMessage.bind(scope), (error: unknown) => {
    const encrypted = error instanceof Error && error.name === "PasswordException";
    const message = error instanceof Error ? error.message : String(error);
    scope.postMessage({ error: encrypted ? "it is encrypted with a password." : message });
  });
};
