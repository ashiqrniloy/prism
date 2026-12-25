/**
 * Worker entry for `./pdf.ts`: one PDF in, its text per page out, read with the optional `pdf-parse`
 * peer. pdf.js starts no worker of its own under Node or Bun and parses on the calling thread, so
 * this file must only run where the parent can terminate it.
 *
 * The peer is imported when the worker starts, before it serves, so the parse deadline does not count
 * the import. Only text is read: no page is rendered, no script in the PDF runs, and pdf.js may not
 * compile PDF functions to code (`isEvalSupported: false`).
 */
import { workerData } from "node:worker_threads";
import { serveWorker } from "./worker-pool.js";

export interface PdfWorkerData {
  /** Module name of the peer. */
  readonly peer: string;
}
export interface PdfRequest {
  readonly bytes: Uint8Array;
  readonly maxPages: number;
  /** Reading stops after this many UTF-8 bytes of Markdown. */
  readonly maxTextBytes: number;
}
/** `missing` and `version` are about the peer; the others are about the file. */
export type PdfProblem = "missing" | "version" | "encrypted" | "damaged" | "pages" | "no_text";
export type PdfReply =
  | { readonly problem: Exclude<PdfProblem, "no_text"> }
  | { readonly problem: "no_text"; readonly pages: number; readonly pagesRead: number }
  | { readonly markdown: string; readonly title?: string; readonly truncated: boolean };

/** The part of the v2 `PDFParse` class used here, typed locally because the peer is optional. */
type PdfParse = {
  getInfo(): Promise<{ readonly total: number; readonly info?: { readonly Title?: unknown } }>;
  getText(options: { readonly partial: number[]; readonly pageJoiner: string }): Promise<{ readonly total: number; readonly text: string }>;
  destroy(): Promise<void>;
};
type PdfParseCtor = new (options: { readonly data: Uint8Array; readonly isEvalSupported: boolean }) => PdfParse;

/** pdf-parse loops over the page count the file declares, once per page read, so a forged count must not reach it. */
const MAX_DECLARED_PAGES = 100_000;
const MAX_TITLE_CHARS = 300;
/** Control characters, except tab and line feed. */
const CONTROL = /[\0-\x08\x0b-\x1f\x7f-\x9f]/gu;
/** Characters that have no place in a one-line title: controls, line separators, and direction overrides that reorder the text after them. */
const TITLE_NOISE = /[\0-\x1f\x7f-\x9f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069\p{Cs}\s]+/gu;

const peer = await loadPeer((workerData as PdfWorkerData).peer);

async function loadPeer(name: string): Promise<PdfParseCtor | "missing" | "version"> {
  let module: { PDFParse?: unknown };
  try {
    module = (await import(name)) as { PDFParse?: unknown };
  } catch {
    return "missing";
  }
  return typeof module.PDFParse === "function" ? (module.PDFParse as PdfParseCtor) : "version";
}

async function read({ bytes, maxPages, maxTextBytes }: PdfRequest): Promise<PdfReply> {
  if (typeof peer === "string") return { problem: peer };
  const parser = new peer({ data: bytes, isEvalSupported: false });
  try {
    const { total, info } = await parser.getInfo();
    if (total > MAX_DECLARED_PAGES) return { problem: "pages" };
    const pages = await readPages(parser, Math.min(total, maxPages), maxTextBytes);
    // A byte limit that cut the text says nothing about the pages after it.
    if (!pages.hasText && !pages.truncated) return { problem: "no_text", pages: total, pagesRead: Math.min(total, maxPages) };
    const title = cleanTitle(info?.Title);
    return { markdown: pages.markdown, ...(title === "" ? {} : { title }), truncated: pages.truncated || total > maxPages };
  } catch (error) {
    // The name only: the message can quote the file.
    return { problem: error instanceof Error && error.name === "PasswordException" ? "encrypted" : "damaged" };
  } finally {
    await parser.destroy();
  }
}

/** One page at a time, so a long document stops at the text limit instead of being held whole. */
async function readPages(
  parser: PdfParse,
  count: number,
  maxTextBytes: number,
): Promise<{ readonly markdown: string; readonly hasText: boolean; readonly truncated: boolean }> {
  const sections: string[] = [];
  let bytes = 0;
  let hasText = false;
  for (let page = 1; page <= count; page++) {
    const text = (await parser.getText({ partial: [page], pageJoiner: "" })).text.replace(CONTROL, "").trim();
    hasText ||= text !== "";
    const section = Buffer.from(text === "" ? `## Page ${page}` : `## Page ${page}\n\n${text}`, "utf8");
    const separator = page === 1 ? 0 : 2;
    const room = maxTextBytes - bytes - separator;
    if (section.byteLength > room) {
      // `stream` drops a character the cut split.
      if (room > 0) sections.push(new TextDecoder().decode(section.subarray(0, room), { stream: true }));
      return { markdown: sections.join("\n\n"), hasText, truncated: true };
    }
    sections.push(section.toString("utf8"));
    bytes += section.byteLength + separator;
  }
  return { markdown: sections.join("\n\n"), hasText, truncated: false };
}

function cleanTitle(value: unknown): string {
  if (typeof value !== "string") return "";
  const line = value.slice(0, MAX_TITLE_CHARS * 4).replace(TITLE_NOISE, " ");
  // By code point, so the cut splits no character.
  return [...line.trim()].slice(0, MAX_TITLE_CHARS).join("").trim();
}

serveWorker(read);
