/**
 * Per-source index status for `rag:status`.
 *
 * {@link createSourceTally} turns the documents one index pass settles into one {@link IndexSourceProgress} report per
 * configured source; {@link createIndexStatusTracker} keeps the latest report of every source in process. Neither holds
 * document content: a status carries counts, a configured path or URL, an error code, and a skip reason.
 */
import type { JsonObject } from "@arnilo/prism";
import type { RagSourceConfig } from "./config.js";
import type { RagConnectorKind } from "./connectors/config.js";

/**
 * State of one configured source. `partial`: at least one document was indexed and at least one was skipped.
 * `skipped`: the source contributed nothing (no `web.fetch`, no matching file). `failed`: the source could not be
 * read, every document was skipped, or the pass stopped before the source was finished. For a connector, `partial`
 * also means that more pages are waiting, and `skipped` that it cannot run in this agent.
 */
export type RagSourceState = "pending" | "indexing" | "indexed" | "partial" | "failed" | "skipped";

/** One configured source or connector as `rag:status` reports it. The counts of a connector describe its latest sync, not its whole corpus. */
export interface RagSourceStatus {
  /** The configured path or URL, or the connector's id. A URL is shown without credentials, query and fragment. */
  readonly id: string;
  readonly kind: "path" | "url" | RagConnectorKind;
  readonly state: RagSourceState;
  /** Documents indexed so far in the latest pass that reached this source (unchanged ones count). */
  readonly files: number;
  /** Chunks those documents hold. */
  readonly chunks: number;
  /** Documents that pass skipped or, for a connector, withheld from every principal. */
  readonly skippedFiles: number;
  /** Machine-readable reason, set when the state is `partial`, `failed` or `skipped`. */
  readonly code?: string;
  /** Short explanation without document content. */
  readonly message?: string;
  /** ISO timestamp of the last change. */
  readonly updatedAt: string;
}

/**
 * State of the whole index. `idle`: no pass has started. `indexing`: a pass is running. `failed`: the last pass
 * threw. `ready`: every other case, including a pass that skipped documents.
 */
export type RagIndexState = "idle" | "indexing" | "ready" | "failed";

/** What the `rag:status` command returns. */
export interface RagIndexStatus {
  readonly state: RagIndexState;
  readonly sources: readonly RagSourceStatus[];
}

/** One progress report of one configured source, as `indexSources` hands it to `onProgress`. */
export interface IndexSourceProgress {
  /** Position of the source in `IndexSourcesOptions.sources`. */
  readonly index: number;
  readonly state: Exclude<RagSourceState, "pending">;
  readonly files: number;
  readonly chunks: number;
  readonly skippedFiles: number;
  readonly code?: string;
  readonly message?: string;
}

/** Why a source contributed nothing. */
export interface SourceOutcome {
  readonly state: "failed" | "skipped";
  readonly code: string;
  readonly message: string;
}

/** Code reported when an error carries no usable `code` of its own. */
const FALLBACK_ERROR_CODE = "index_failed";
/** `ERR_PRISM_RAG_LIMIT`, `ENOENT`, `rate_limited`: constant-style or snake_case names, so no token-like value passes. */
const ERROR_CODE = /^(?:[A-Z][A-Z0-9_]{0,63}|[a-z][a-z_]{0,63})$/;

/** The error's `code` when it looks like a code, else `index_failed`. Never the message, which may echo input. */
export function indexErrorCode(error: unknown): string {
  const code = typeof error === "object" && error !== null ? (error as { readonly code?: unknown }).code : undefined;
  return typeof code === "string" && ERROR_CODE.test(code) ? code : FALLBACK_ERROR_CODE;
}

/** The configured path or URL of a source, for status and notes; a URL loses credentials, query and fragment. */
export function sourceLabel(source: RagSourceConfig): string {
  if (source.url === undefined) return source.path ?? "unnamed";
  if (!/[@?#]/.test(source.url)) return source.url;
  if (!URL.canParse(source.url)) return "invalid url";
  const url = new URL(source.url);
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.href;
}

/** Counts one pass's documents per source and reports each change. */
export interface SourceTally {
  /** One more document of the source will be settled. */
  plan(index: number): void;
  /** Every document of the source is planned or skipped; the source finishes once the planned ones settle. */
  enumerated(index: number): void;
  indexed(index: number, chunks: number): void;
  skipped(index: number, reason: string): void;
  /** The source contributes nothing this pass. */
  settle(index: number, outcome: SourceOutcome): void;
}

interface Tally {
  waiting: number;
  enumerated: boolean;
  files: number;
  chunks: number;
  skippedFiles: number;
  firstSkip?: string;
}

export function createSourceTally(count: number, report: ((progress: IndexSourceProgress) => void) | undefined): SourceTally {
  const tallies = Array.from({ length: count }, (): Tally => ({ waiting: 0, enumerated: false, files: 0, chunks: 0, skippedFiles: 0 }));
  const change = (index: number, apply: (tally: Tally) => void): void => {
    const tally = tallies[index];
    if (!tally) return;
    apply(tally);
    if (tally.enumerated) report?.({ index, ...counts(tally), ...tallyOutcome(tally) });
  };
  return {
    plan: (index) => change(index, (tally) => (tally.waiting += 1)),
    enumerated: (index) => change(index, (tally) => (tally.enumerated = true)),
    indexed: (index, chunks) =>
      change(index, (tally) => {
        tally.waiting -= 1;
        tally.files += 1;
        tally.chunks += chunks;
      }),
    skipped: (index, reason) =>
      change(index, (tally) => {
        // A document skipped while its source is still being enumerated was never planned.
        if (tally.enumerated) tally.waiting -= 1;
        tally.skippedFiles += 1;
        tally.firstSkip ??= reason;
      }),
    settle: (index, outcome) => report?.({ index, files: 0, chunks: 0, skippedFiles: 0, ...outcome }),
  };
}

function counts(tally: Tally): Pick<IndexSourceProgress, "files" | "chunks" | "skippedFiles"> {
  return { files: tally.files, chunks: tally.chunks, skippedFiles: tally.skippedFiles };
}

function tallyOutcome(tally: Tally): Pick<IndexSourceProgress, "state" | "code" | "message"> {
  if (tally.waiting > 0) return { state: "indexing" };
  if (tally.skippedFiles === 0) return { state: "indexed" };
  return {
    state: tally.files === 0 ? "failed" : "partial",
    code: "files_skipped",
    message: `${tally.skippedFiles} skipped; first: ${tally.firstSkip ?? "unknown"}`,
  };
}

/** The in-process status of every configured source and connector, fed by the index passes. */
export interface IndexStatusTracker {
  /**
   * A pass starts: each entry in `selection` (default all) is `indexing` until its own report arrives. Returns the
   * overall state before the pass.
   */
  begin(selection?: ReadonlySet<number>): RagIndexState;
  update(progress: IndexSourceProgress): void;
  /** The running pass settled. With an error, every unfinished entry is `failed` with the error's code. */
  end(failure?: { readonly error: unknown }): void;
  /** Sets the overall state back after a pass that read only connectors, whose failures do not fail the index. */
  restore(state: RagIndexState): void;
  snapshot(): RagIndexStatus;
}

/** What names one entry of `rag:status`. */
export type IndexStatusEntry = Pick<RagSourceStatus, "id" | "kind">;

export function sourceStatusEntry(source: RagSourceConfig): IndexStatusEntry {
  return { id: sourceLabel(source), kind: source.url === undefined ? "path" : "url" };
}

export function createIndexStatusTracker(named: readonly IndexStatusEntry[]): IndexStatusTracker {
  let state: RagIndexState = "idle";
  const now = () => new Date().toISOString();
  const entries: RagSourceStatus[] = named.map(({ id, kind }) => ({
    id,
    kind,
    state: "pending",
    files: 0,
    chunks: 0,
    skippedFiles: 0,
    updatedAt: now(),
  }));
  const replace = (index: number, change: Omit<IndexSourceProgress, "index">): void => {
    const entry = entries[index];
    if (entry) entries[index] = { id: entry.id, kind: entry.kind, ...change, updatedAt: now() };
  };
  return {
    begin(selection) {
      const previous = state;
      state = "indexing";
      entries.forEach(({ files, chunks, skippedFiles }, index) => {
        if (!selection || selection.has(index)) replace(index, { state: "indexing", files, chunks, skippedFiles });
      });
      return previous;
    },
    update: ({ index, ...change }) => replace(index, change),
    end(failure) {
      state = failure ? "failed" : "ready";
      if (!failure) return;
      const code = indexErrorCode(failure.error);
      entries.forEach((entry, index) => {
        if (entry.state !== "indexing") return;
        const { files, chunks, skippedFiles } = entry;
        replace(index, {
          state: "failed",
          files,
          chunks,
          skippedFiles,
          code,
          message: "the index pass stopped before this source was finished",
        });
      });
    },
    restore: (previous) => {
      state = previous;
    },
    snapshot: () => ({ state, sources: entries.map((entry) => ({ ...entry })) }),
  };
}

/** The status as a command result. */
export function indexStatusJson(status: RagIndexStatus): JsonObject {
  return { state: status.state, sources: status.sources.map((source) => ({ ...source })) };
}
