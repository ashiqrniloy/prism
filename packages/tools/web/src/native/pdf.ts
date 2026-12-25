/**
 * PDF text for the native fetch backend, through the optional `pdf-parse` peer (v2).
 *
 * pdf.js inflates and parses a page in one synchronous stretch on the thread that calls it, so the
 * peer is only ever loaded in a worker (`./pdf-worker.ts`), started by the first PDF and terminated at
 * `pdfTimeoutMs`, on abort and on close.
 *
 * Memory: a small file can inflate to far more than its size and Bun ignores a worker's
 * `resourceLimits`, so the deadline is what stops the growth. One worker reads one PDF at a time, so
 * several hostile files cannot grow together; the others wait.
 */
import { ignore } from "@arnilo/prism/util";
import { DEFAULT_WEB_LIMITS } from "../limits.js";
import { WebToolError } from "../transport.js";
import type { WebLimits } from "../types.js";
import type { PdfReply, PdfRequest, PdfWorkerData } from "./pdf-worker.js";
import { createWorkerPool, type WorkerFailure } from "./worker-pool.js";

const PDF_PEER = "pdf-parse";
const WORKER_ENTRY = new URL("./pdf-worker.js", import.meta.url);

export interface PdfText {
  /** One `## Page N` section per page. */
  readonly markdown: string;
  /** From the info dictionary: one line, at most 300 characters. */
  readonly title?: string;
  /** Pages or text were left out. */
  readonly truncated: boolean;
}
export interface PdfReader {
  /** Rejects with the signal's reason on abort, and with `ERR_PRISM_WEB_CONTENT_TYPE` naming why a PDF cannot be read. */
  read(bytes: Uint8Array, options: { readonly maxTextBytes: number; readonly signal?: AbortSignal }): Promise<PdfText>;
  /** Terminates the worker and rejects waiting and running reads; a later read starts a fresh one. */
  close(): Promise<void>;
}
export interface PdfReaderOptions extends Pick<WebLimits, "maxPdfPages" | "pdfTimeoutMs"> {
  /** Module the worker loads in place of `pdf-parse`, for tests. */
  readonly peer?: string;
}

/** Whether the optional peer is installed. Resolves it without loading it. */
export function hasPdfPeer(): boolean {
  try {
    import.meta.resolve(PDF_PEER);
    return true;
  } catch (error) {
    ignore("an optional peer that does not resolve is not installed")(error);
    return false;
  }
}

/** The package keeps one reader and closes it on dispose. No worker starts before the first PDF. */
export function createPdfReader(options: PdfReaderOptions = {}): PdfReader {
  const maxPages = options.maxPdfPages ?? DEFAULT_WEB_LIMITS.maxPdfPages;
  const pool = createWorkerPool<PdfRequest, PdfReply>({
    name: "PDF reader",
    entry: WORKER_ENTRY,
    maxWorkers: 1,
    timeoutMs: options.pdfTimeoutMs ?? DEFAULT_WEB_LIMITS.pdfTimeoutMs,
    workerData: { peer: options.peer ?? PDF_PEER } satisfies PdfWorkerData,
  });
  return {
    async read(bytes, { maxTextBytes, signal }) {
      const outcome = await pool.run({ bytes, maxPages, maxTextBytes }, signal);
      if ("failure" in outcome) throw unreadable(FAILURES[outcome.failure]);
      const { reply } = outcome;
      if ("problem" in reply) throw unreadable(problemMessage(reply));
      return reply;
    },
    close: () => pool.close(),
  };
}

const FAILURES: Readonly<Record<WorkerFailure, string>> = {
  timeout: "PDF could not be read in time",
  worker_error: "PDF could not be read",
};

function problemMessage(reply: Extract<PdfReply, { readonly problem: unknown }>): string {
  switch (reply.problem) {
    case "missing":
      return `install ${PDF_PEER} to read PDF`;
    case "version":
      return `install ${PDF_PEER} version 2 or later to read PDF`;
    case "encrypted":
      return "PDF is encrypted and needs a password, so its text cannot be read";
    case "damaged":
      return "PDF is damaged or not a valid PDF, so its text cannot be read";
    case "pages":
      return "PDF declares too many pages to be read";
    case "no_text": {
      const where = reply.pagesRead < reply.pages ? ` on its first ${reply.pagesRead} of ${reply.pages} pages` : "";
      return `PDF has no text layer${where}; it may hold scanned images, and native fetch does no OCR`;
    }
  }
}

function unreadable(message: string): WebToolError {
  return new WebToolError("ERR_PRISM_WEB_CONTENT_TYPE", message);
}
