/**
 * PDF text for the `read` tool through its {@link DocumentReader} seam, backed by the optional
 * `pdf-parse` peer (v2). Each PDF is parsed in its own worker, which loads the peer and is
 * terminated on abort and at a deadline.
 *
 * Memory is not bounded: a compressed page inflates to far more than its file size (about 2 GiB from
 * under 1 MiB), and Bun ignores a worker's `resourceLimits`. The deadline is what stops the growth.
 */
import type { Buffer } from "node:buffer";
import { ignore } from "@arnilo/prism/util";
import { DEFAULT_MAX_BYTES, validateCodingLimit } from "../limits.js";
import type { DocumentReader } from "../read.js";
import { formatSize } from "../truncate.js";

const PDF_PEER = "pdf-parse";
const DEFAULT_MAX_PDF_INPUT_BYTES = 32 * 1024 * 1024;
/** Pages read before the text cap is reached; bounds a scanned PDF that yields no text. */
const MAX_PDF_PAGES = 500;
/** Text bytes held back so the notice always fits under the cap. */
const NOTICE_RESERVE_BYTES = 256;
/** Wall-clock time for one PDF, worker start included. */
const PDF_DEADLINE_MS = 30_000;
/** Readers accept the header anywhere in the first KiB. */
const HEADER_WINDOW_BYTES = 1024;

export interface PdfDocumentReaderOptions {
  /** Largest PDF read, in bytes (default 32 MiB). */
  readonly maxInputBytes?: number;
}

export interface PdfDocumentReader extends DocumentReader {
  /** Whether `path` names a PDF, so `read` need not load any other file for this reader. */
  accepts(path: string): boolean;
}

export interface PdfWorkerRequest {
  readonly data: Uint8Array;
  readonly maxPages: number;
  readonly maxTextBytes: number;
}

export type PdfWorkerReply =
  | { readonly text: string; readonly pages: number; readonly page: number; readonly truncatedBy: "pages" | "bytes" | null }
  | { readonly error: string };

/** Whether the optional `pdf-parse` peer is installed. Resolves it without loading it. */
export async function hasPdfParsePeer(resolve: (name: string) => string = (name) => import.meta.resolve(name)): Promise<boolean> {
  try {
    resolve(PDF_PEER);
    return true;
  } catch (error) {
    ignore("an unresolvable optional peer means it is not installed")(error);
    return false;
  }
}

/** Parse one PDF in a worker of its own. Rejects on abort, at the deadline and for a PDF that does not parse. */
export async function parsePdfInWorker(
  buffer: Buffer,
  signal: AbortSignal | undefined,
  deadlineMs: number = PDF_DEADLINE_MS,
): Promise<Exclude<PdfWorkerReply, { error: string }>> {
  if (signal?.aborted) throw new Error("Operation aborted");
  // Bun resolves the `.js` specifier to the TypeScript source this package ships.
  const worker = new Worker(new URL("./pdf-worker.js", import.meta.url));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const reply = await new Promise<PdfWorkerReply>((resolve, reject) => {
      onAbort = () => reject(new Error("Operation aborted"));
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => resolve({ error: `it took longer than ${deadlineMs / 1000} s.` }), deadlineMs);
      worker.onmessage = (event: MessageEvent) => resolve(event.data as PdfWorkerReply);
      worker.onerror = (event: ErrorEvent) => resolve({ error: event.message });
      // A copy, handed over: the caller keeps its buffer.
      const data = new Uint8Array(buffer);
      const request: PdfWorkerRequest = { data, maxPages: MAX_PDF_PAGES, maxTextBytes: DEFAULT_MAX_BYTES - NOTICE_RESERVE_BYTES };
      worker.postMessage(request, [data.buffer]);
    });
    if ("error" in reply) throw new Error(`Could not read PDF: ${reply.error}`);
    return reply;
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
    await worker.terminate();
  }
}

export function createPdfDocumentReader(options: PdfDocumentReaderOptions = {}): PdfDocumentReader {
  const maxInputBytes = validateCodingLimit("maxInputBytes", options.maxInputBytes ?? DEFAULT_MAX_PDF_INPUT_BYTES);
  const maxTextBytes = DEFAULT_MAX_BYTES;
  const accepts = (path: string): boolean => path.toLowerCase().endsWith(".pdf");

  return {
    maxInputBytes,
    maxTextBytes,
    accepts,
    async extract({ buffer, path, signal }) {
      if (!accepts(path) || !buffer.subarray(0, HEADER_WINDOW_BYTES).includes("%PDF-")) return null;
      const { text: raw, pages, page, truncatedBy } = await parsePdfInWorker(buffer, signal);
      let text = raw.trimEnd();
      if (truncatedBy !== null) {
        const limit = truncatedBy === "bytes" ? `${formatSize(maxTextBytes)} text limit` : `${MAX_PDF_PAGES} page limit`;
        text += `\n\n[PDF text stopped in page ${page} of ${pages} (${limit}). offset and limit do not apply to a PDF.]`;
      } else if (text.length === 0) {
        text = `[PDF has ${pages} page(s) and no extractable text; it may be scanned images.]`;
      }
      return { text, format: "pdf", pages, truncatedBy };
    },
  };
}
