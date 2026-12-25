/**
 * One index pass over the configured sources of `@arnilo/prism-knowledge/rag`.
 *
 * `index-scheduler.ts` decides when a pass runs: on the first retrieval, or from a timer in background mode, never
 * during `createAgent`. A local source is read from disk here; a URL source is fetched through the `web.fetch`
 * service and skipped with a note when no package provides one.
 *
 * A pass enumerates every source, indexes up to `concurrency` documents at once (commits one at a
 * time), skips a document whose content digest is unchanged (one read, one hash, no embed), and then deletes the
 * stored sources a fully enumerated source indexed before but no longer produces. A source that could not be
 * enumerated, and every record it does not own, is left alone.
 */
import { createHash } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { ignore } from "@arnilo/prism/util";
import type { Embedder } from "@arnilo/prism-memory-system/core";
import type { WebFetchService } from "@arnilo/prism-tools/web";
import { chunkText } from "./chunk.js";
import { DEFAULT_RAG_GLOB, DEFAULT_RAG_INDEX_CONCURRENCY, MAX_RAG_INDEX_CONCURRENCY, type RagSourceConfig } from "./config.js";
import { RagLimitError, RagScopeError, RagValidationError } from "./errors.js";
import { createSourceTally, type IndexSourceProgress, indexErrorCode, type SourceOutcome, sourceLabel } from "./index-status.js";
import { createFileResourceLoader, createResourceDocumentLoader, createWebFetchDocumentLoader } from "./loaders.js";
import { htmlParser, markdownParser, pdfParser, textParser } from "./parsers.js";
import { deleteSource, replaceDocument } from "./sources.js";
import type { Chunker, DocumentLoader, IngestionStatusStore, LoadedDocument, Parser, RagScope, TransactionalVectorStore } from "./types.js";
import { isSourceId } from "./util.js";

/**
 * Files one local source may contribute by default, so a stray glob cannot walk a filesystem. The
 * directory's contents are not the host's, so this stays a ceiling; the host raises it per source
 * with `sources[].maxFiles`.
 */
export const DEFAULT_MAX_SOURCE_FILES = 4096;

export interface IndexSourcesOptions {
  readonly sources: readonly RagSourceConfig[];
  readonly embedder: Embedder;
  readonly store: TransactionalVectorStore;
  readonly scope: RagScope;
  readonly webFetch?: WebFetchService;
  readonly signal?: AbortSignal;
  /**
   * Called once per skipped source (missing `web.fetch`, unreadable path) and once per skipped document (a file or URL
   * that cannot be read, parsed or chunked, or whose name cannot be a source id; the reason starts with its `sourceId`,
   * quoted in the last case). Never throws.
   */
  readonly onSkip?: (source: RagSourceConfig, reason: string) => void;
  /** Called whenever the counts or the state of one configured source change. Must not throw. */
  readonly onProgress?: (progress: IndexSourceProgress) => void;
  /**
   * Receives one status row per document: `pending`, then `indexed` or `failed` with an error code (never the error's
   * message). An unchanged document writes both rows too. A store that throws fails the pass.
   */
  readonly statusStore?: IngestionStatusStore;
  /** Documents indexed at once, 1..{@link MAX_RAG_INDEX_CONCURRENCY}. Default {@link DEFAULT_RAG_INDEX_CONCURRENCY}. */
  readonly concurrency?: number;
}

export interface IndexSourcesResult {
  readonly indexed: number;
  /** Sources skipped whole (missing `web.fetch`, unreadable path, no matching files). */
  readonly skipped: number;
  /** Documents (files or URLs) skipped because they could not be named, read, parsed or chunked. */
  readonly skippedFiles: number;
  /** Documents indexed (an unchanged document counts; its replace was skipped). */
  readonly files: number;
  /** Stored sources deleted because their configured source no longer produces them. */
  readonly deleted: number;
}

/** Longest error message a skip reason carries. */
const MAX_SKIP_MESSAGE_CHARS = 200;

/** A document-level failure (load, parse or chunk) that skips one document; never raised for embedder or store errors. */
class DocumentSkipError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "DocumentSkipError";
  }
}

/**
 * The skip reason for an error a loader, parser or chunker raised, or `undefined` when it must propagate. Skippable:
 * `RagValidationError`, `RagLimitError`, and a loader's read error (`fs` code or a fetch failure). An abort is never
 * skippable. Only document stages are classified, so an embedder or store failure still fails the index.
 */
export function isSkippableDocumentError(error: unknown, signal?: AbortSignal, stage: "load" | "parse" = "parse"): string | undefined {
  if (signal?.aborted) return undefined;
  if (!(error instanceof Error) || error.name === "AbortError") return undefined;
  if (error instanceof RagValidationError || error instanceof RagLimitError) return error.message.slice(0, MAX_SKIP_MESSAGE_CHARS);
  if (stage === "load") return "source could not be read";
  return undefined;
}

function skipOn<T>(run: () => Promise<T>, signal: AbortSignal | undefined, stage: "load" | "parse"): Promise<T> {
  return run().catch((error: unknown) => {
    const reason = isSkippableDocumentError(error, signal, stage);
    throw reason === undefined ? error : new DocumentSkipError(reason);
  });
}

function skippableLoader(loader: DocumentLoader, signal: AbortSignal | undefined): DocumentLoader {
  return { load: (uri, options) => skipOn(() => loader.load(uri, options), signal, "load") };
}

function skippableParser(parser: Parser, signal: AbortSignal | undefined): Parser {
  return { parse: (document, options) => skipOn(async () => parser.parse(document, options), signal, "parse") };
}

const skippableChunker: Chunker = (text, options) => {
  try {
    return chunkText(text, options);
  } catch (error) {
    if (error instanceof RagLimitError) throw new DocumentSkipError(error.message.slice(0, MAX_SKIP_MESSAGE_CHARS));
    throw error;
  }
};

/** One document a pass plans to index, with the configured source that claims it. */
interface PlannedDocument {
  /** Position of `source` in the configured list. */
  readonly index: number;
  readonly source: RagSourceConfig;
  /** {@link sourceMarker} of the configured source; stamped on its chunks so a later pass can prove it owns them. */
  readonly marker: string;
  readonly sourceId: string;
  readonly uri: string;
  readonly loader: DocumentLoader;
  readonly parser: Parser;
}

/**
 * Chunk metadata key naming the configured source that indexed a document. Its value is a digest of the source's
 * resolved path or URL ({@link sourceMarker}), so no local path reaches a hit's metadata.
 */
export const RAG_INDEX_SOURCE_KEY = "ragIndexSource";

/** Records one `listByThread` page reads during the purge pass. */
const PURGE_LIST_PAGE = 256;

/** A stable, path-free id for one configured source: `path:<resolved root>` or `url:<url>`, hashed. */
function sourceMarker(kind: "path" | "url", value: string): string {
  return createHash("sha256").update(`${kind}:${value}`).digest("hex").slice(0, 32);
}

/** SHA-256 of the marker and the loaded content: a file that moves to another source, or changes, is re-indexed. */
function contentDigest(marker: string, document: LoadedDocument): string {
  const hash = createHash("sha256").update(marker).update("\0");
  if (document.data) hash.update(document.data);
  else hash.update(document.text ?? "");
  return hash.digest("hex");
}

/** Runs `task` over `items` with at most `limit` in flight; the first failure stops new starts and is rethrown. */
export async function runBounded<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failure: { readonly error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    while (failure === undefined && next < items.length) {
      const item = items[next]!;
      next += 1;
      try {
        await task(item);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw failure.error;
}

/**
 * The store with its `transaction` serialized: document work (load, parse, embed) runs in parallel, but commits run
 * one at a time, because a store may copy and replace its whole state on commit (the memory store does).
 */
function serializeCommits(store: TransactionalVectorStore): TransactionalVectorStore {
  let tail: Promise<unknown> = Promise.resolve();
  const transaction: TransactionalVectorStore["transaction"] = (operation, transactionOptions) => {
    const run = tail.then(() => store.transaction(operation, transactionOptions));
    tail = run.catch(ignore("the caller awaits run itself; this tail only keeps the commit queue alive"));
    return run;
  };
  return new Proxy(store, {
    get(target, key) {
      if (key === "transaction") return transaction;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** Preloaded content handed to `replaceDocument`, so a document is read once for both its digest and its chunks. */
function preloaded(document: LoadedDocument): DocumentLoader {
  return { load: async () => document };
}

/** Counts and reports what one pass indexed and skipped. */
interface PassRecorder {
  plan(document: PlannedDocument): void;
  indexed(document: PlannedDocument, chunks: number): void;
  skipDocument(document: PlannedDocument, reason: string): void;
  enumerated(index: number): void;
  skipSource(index: number, outcome: SourceOutcome): void;
  skips(): Pick<IndexSourcesResult, "skipped" | "skippedFiles">;
}

function createPassRecorder(options: IndexSourcesOptions): PassRecorder {
  let skipped = 0;
  let skippedFiles = 0;
  const tally = createSourceTally(options.sources.length, options.onProgress);
  return {
    plan: ({ index }) => tally.plan(index),
    indexed: ({ index }, chunks) => tally.indexed(index, chunks),
    skipDocument({ index, source }, reason) {
      skippedFiles += 1;
      options.onSkip?.(source, reason);
      tally.skipped(index, reason);
    },
    enumerated: (index) => tally.enumerated(index),
    skipSource(index, outcome) {
      skipped += 1;
      const source = options.sources[index];
      if (source) options.onSkip?.(source, outcome.message);
      tally.settle(index, outcome);
    },
    skips: () => ({ skipped, skippedFiles }),
  };
}

interface PassPlan {
  readonly planned: readonly PlannedDocument[];
  /** Every source id a configured source claimed this pass, indexed or skipped. */
  readonly claimed: ReadonlySet<string>;
  /** Markers of the sources whose enumeration succeeded; only their missing ids are purged. */
  readonly complete: ReadonlySet<string>;
}

async function planDocuments(options: IndexSourcesOptions, recorder: PassRecorder): Promise<PassPlan> {
  const complete = new Set<string>();
  const claimed = new Set<string>();
  const planned: PlannedDocument[] = [];
  // One hardened loader per source kind: a local file is size-checked before it is read, and a URL goes through the
  // `web.fetch` service's public-URL and `untrusted` checks.
  const loaders: SourceLoaders = {
    file: createResourceDocumentLoader({ loader: createFileResourceLoader() }),
    ...(options.webFetch ? { web: createWebFetchDocumentLoader({ fetcher: options.webFetch }) } : {}),
  };
  for (const [index, source] of options.sources.entries()) {
    options.signal?.throwIfAborted();
    const found = await sourceDocuments(index, source, loaders, options.signal);
    // An enumeration that succeeded is authoritative even when empty: the last deleted file is purged too.
    if (found.marker !== undefined) complete.add(found.marker);
    if (found.outcome) {
      recorder.skipSource(index, found.outcome);
      continue;
    }
    for (const document of found.documents) {
      const refusal = refuseId(document, claimed);
      if (refusal !== undefined) {
        recorder.skipDocument(document, refusal);
        continue;
      }
      claimed.add(document.sourceId);
      planned.push(document);
      recorder.plan(document);
    }
    recorder.enumerated(index);
  }
  return { planned, claimed, complete };
}

function refuseId(document: PlannedDocument, claimed: ReadonlySet<string>): string | undefined {
  if (!isSourceId(document.sourceId)) return invalidIdReason(document);
  return claimed.has(document.sourceId) ? `${document.sourceId}: another source already indexes this source id` : undefined;
}

interface SourceLoaders {
  readonly file: DocumentLoader;
  readonly web?: DocumentLoader;
}

/** What one configured source contributes. `marker` is set when its enumeration succeeded; `outcome` when it gave nothing. */
interface SourceDocuments {
  readonly documents: readonly PlannedDocument[];
  readonly marker?: string;
  readonly outcome?: SourceOutcome;
}

const nothing = (outcome: SourceOutcome, marker?: string): SourceDocuments => ({
  documents: [],
  outcome,
  ...(marker === undefined ? {} : { marker }),
});

async function sourceDocuments(
  index: number,
  source: RagSourceConfig,
  loaders: SourceLoaders,
  signal: AbortSignal | undefined,
): Promise<SourceDocuments> {
  if (source.url !== undefined) {
    if (!loaders.web) {
      return nothing({ state: "skipped", code: "web_fetch_missing", message: "web.fetch is not provided by any loaded package" });
    }
    const marker = sourceMarker("url", source.url);
    const document = { index, source, marker, sourceId: source.url, uri: source.url, loader: loaders.web, parser: markdownParser };
    return { documents: [document], marker };
  }
  if (source.path === undefined) {
    return nothing({ state: "skipped", code: "source_invalid", message: "source needs either path or url" });
  }
  let targets: readonly SourceFile[];
  try {
    targets = await resolveSourceFiles(source, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    const message = error instanceof Error ? error.message : "source could not be read";
    return nothing({ state: "failed", code: indexErrorCode(error), message });
  }
  const marker = sourceMarker("path", resolve(source.path));
  if (targets.length === 0) {
    const message = `no files matched ${JSON.stringify(source.glob ?? DEFAULT_RAG_GLOB)}`;
    return nothing({ state: "skipped", code: "no_files", message }, marker);
  }
  const documents = targets.map(({ sourceId, path }) => ({
    index,
    source,
    marker,
    sourceId,
    uri: path,
    loader: loaders.file,
    parser: parserFor(path),
  }));
  return { documents, marker };
}

export async function indexSources(options: IndexSourcesOptions): Promise<IndexSourcesResult> {
  const concurrency = options.concurrency ?? DEFAULT_RAG_INDEX_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_RAG_INDEX_CONCURRENCY) {
    throw new RagValidationError(`indexConcurrency must be an integer in 1..${MAX_RAG_INDEX_CONCURRENCY}`);
  }
  let indexed = 0;
  let files = 0;
  const recorder = createPassRecorder(options);
  // Every source is enumerated first, so ownership and id collisions are decided before any write.
  const { planned, claimed, complete } = await planDocuments(options, recorder);

  // --- index: up to `concurrency` documents at once; commits are serialized on the shared store.
  const store = serializeCommits(options.store);
  await runBounded(planned, concurrency, async (document) => {
    options.signal?.throwIfAborted();
    let chunks = 0;
    try {
      const loaded = await skippableLoader(document.loader, options.signal).load(document.uri, {
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const result = await replaceDocument({
        uri: document.uri,
        sourceId: document.sourceId,
        loader: preloaded(loaded),
        parser: skippableParser(document.parser, options.signal),
        chunker: (text, chunkOptions) => {
          const cut = skippableChunker(text, chunkOptions);
          chunks = cut.length;
          return cut;
        },
        chunk: { metadata: { [RAG_INDEX_SOURCE_KEY]: document.marker } },
        contentHash: contentDigest(document.marker, loaded),
        embedder: options.embedder,
        store,
        scope: options.scope,
        // One pass indexes many sources into one scope: advancing the generation per file would hide the files
        // indexed before it (multi-source sync, as `sync.ts` does).
        advanceGeneration: false,
        statusError: indexErrorCode,
        ...(options.statusStore ? { statusStore: options.statusStore } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      indexed += result.indexed;
      files += 1;
      recorder.indexed(document, chunks);
    } catch (error) {
      if (!(error instanceof DocumentSkipError)) throw error;
      recorder.skipDocument(document, `${document.sourceId}: ${error.reason}`);
    }
  });

  // --- purge: only after a pass with no abort and no failure, and only ids a complete source owns.
  options.signal?.throwIfAborted();
  const deleted = await purgeUnclaimed(options, complete, claimed);
  return Object.freeze({ indexed, ...recorder.skips(), files, deleted });
}

/**
 * Deletes the stored sources a complete configured source indexed before but did not claim this pass. A record
 * without the {@link RAG_INDEX_SOURCE_KEY} marker of a complete source (another writer's, a skipped source's, or one
 * no longer configured) is kept. A store without `listByThread` purges nothing. Returns the sources deleted.
 */
async function purgeUnclaimed(
  options: Pick<IndexSourcesOptions, "store" | "scope" | "statusStore" | "signal">,
  complete: ReadonlySet<string>,
  claimed: ReadonlySet<string>,
): Promise<number> {
  const { store, scope, statusStore, signal } = options;
  if (typeof store.listByThread !== "function" || complete.size === 0) return 0;
  const thread = { tenantId: scope.tenantId, resourceId: scope.resourceId, threadId: scope.corpusId };
  const gone = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await store.listByThread({
      ...thread,
      limit: PURGE_LIST_PAGE,
      ...(cursor ? { cursor } : {}),
      ...(signal ? { signal } : {}),
    });
    for (const record of page.records) {
      if (record.tenantId !== thread.tenantId || record.resourceId !== thread.resourceId || record.threadId !== thread.threadId) {
        throw new RagScopeError("source listing crossed tenant/resource/corpus boundary");
      }
      const metadata = record.metadata as
        | { readonly _rag?: { readonly sourceId?: unknown }; readonly [RAG_INDEX_SOURCE_KEY]?: unknown }
        | undefined;
      const sourceId = metadata?._rag?.sourceId;
      const marker = metadata?.[RAG_INDEX_SOURCE_KEY];
      if (typeof sourceId !== "string" || typeof marker !== "string") continue;
      if (complete.has(marker) && !claimed.has(sourceId)) gone.add(sourceId);
    }
    cursor = page.nextCursor;
  } while (cursor);
  for (const sourceId of gone) {
    signal?.throwIfAborted();
    await deleteSource({ sourceId, store, scope, statusStore, signal });
  }
  return gone.size;
}

/** Why a document cannot be indexed under its name. A URL is shown as in the status, without its query. */
function invalidIdReason(document: PlannedDocument): string {
  const name = document.source.url === undefined ? document.sourceId : sourceLabel(document.source);
  return `${JSON.stringify(name.slice(0, MAX_SKIP_MESSAGE_CHARS))}: not a usable source id (letters, digits and ._:/- only, starting with a letter or digit, at most 256 characters)`;
}

/** One local file and the source id derived from it. */
export interface SourceFile {
  readonly path: string;
  /** Relative to the source root (or the basename for a single-file source). `indexSources` skips one it cannot store. */
  readonly sourceId: string;
}

/** Absolute local files a source contributes, capped at `source.maxFiles` (default {@link DEFAULT_MAX_SOURCE_FILES}). */
export async function resolveSourceFiles(source: RagSourceConfig, signal?: AbortSignal): Promise<readonly SourceFile[]> {
  const root = resolve(source.path!);
  const info = await stat(root).catch(ignore("a missing source path is reported as a validation error below"));
  if (!info) throw new RagValidationError(`source path does not exist: ${root}`);
  if (info.isFile()) return [{ path: root, sourceId: basename(root) }];
  if (!info.isDirectory()) throw new RagValidationError(`source path is neither a file nor a directory: ${root}`);
  const matcher = globToRegExp(source.glob ?? DEFAULT_RAG_GLOB);
  const maxFiles = source.maxFiles ?? DEFAULT_MAX_SOURCE_FILES;
  const files: SourceFile[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    signal?.throwIfAborted();
    if (files.length >= maxFiles) throw new RagValidationError(`source exceeds ${maxFiles} files`);
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(resolve(dir, entry.name), relative);
      } else if (entry.isFile() && matcher.test(relative)) {
        files.push({ path: resolve(dir, entry.name), sourceId: relative });
      }
    }
  };
  await walk(root, "");
  return files.sort((a, b) => (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0));
}

/** Minimal glob (`**`, `*`, `?`, `{a,b}`) over a `/`-joined relative path. */
export function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        out += "[^]*";
        i += 1;
        if (glob[i + 1] === "/") i += 1;
        // `**/*` means `**`: two wildcards in a row would try every way to split a long path between them.
        while (glob[i + 1] === "*") {
          const deep = glob[i + 2] === "*";
          i += deep ? 2 : 1;
          if (deep && glob[i + 1] === "/") i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "{") {
      const end = glob.indexOf("}", i);
      if (end === -1) {
        out += "\\{";
      } else {
        out += `(?:${glob
          .slice(i + 1, end)
          .split(",")
          .map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&"))
          .join("|")})`;
        i = end;
      }
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`);
}

/** The parser for a file name; anything unknown is read as plain text. */
export function parserFor(file: string): Parser {
  switch (extname(file).toLowerCase()) {
    case ".md":
    case ".markdown":
    case ".mdx":
      return markdownParser;
    case ".html":
    case ".htm":
      return htmlParser;
    case ".pdf":
      return pdfParser;
    default:
      return textParser;
  }
}
