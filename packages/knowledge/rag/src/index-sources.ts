/**
 * Lazy source indexing for `@arnilo/prism-knowledge/rag` (plan 158 Task 3, decision (b)).
 *
 * There is no agent-scope background task, so indexing runs on the first `rag_search` or
 * `context.build` call behind a per-agent promise. A local source is read from disk here; a URL source
 * is fetched through the `web.fetch` service and skipped with a note when no package provides one.
 * Nothing in this module runs during `createAgent`.
 *
 * A pass (plan 261 Task 11) enumerates every source, indexes up to `concurrency` documents at once (commits one at a
 * time), skips a document whose content digest is unchanged (one read, one hash, no embed), and then deletes the
 * stored sources a fully enumerated source indexed before but no longer produces. A source that could not be
 * enumerated, and every record it does not own, is left alone.
 */
import { createHash } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import type { Embedder } from "@arnilo/prism-memory-system/core";
import type { WebFetchService } from "@arnilo/prism-tools/web";
import { chunkText } from "./chunk.js";
import { DEFAULT_RAG_GLOB, DEFAULT_RAG_INDEX_CONCURRENCY, MAX_RAG_INDEX_CONCURRENCY, type RagSourceConfig } from "./config.js";
import { RagLimitError, RagScopeError, RagValidationError } from "./errors.js";
import { createFileResourceLoader, createResourceDocumentLoader, createWebFetchDocumentLoader } from "./loaders.js";
import { htmlParser, markdownParser, pdfParser, textParser } from "./parsers.js";
import { deleteSource, replaceDocument } from "./sources.js";
import type { Chunker, DocumentLoader, LoadedDocument, Parser, RagScope, TransactionalVectorStore } from "./types.js";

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
   * that cannot be read, parsed or chunked; the reason starts with its `sourceId`). Never throws.
   */
  readonly onSkip?: (source: RagSourceConfig, reason: string) => void;
  /** Documents indexed at once, 1..{@link MAX_RAG_INDEX_CONCURRENCY}. Default {@link DEFAULT_RAG_INDEX_CONCURRENCY}. */
  readonly concurrency?: number;
}

export interface IndexSourcesResult {
  readonly indexed: number;
  /** Sources skipped whole (missing `web.fetch`, unreadable path, no matching files). */
  readonly skipped: number;
  /** Documents (files or URLs) skipped because they could not be read, parsed or chunked. */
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
async function runBounded<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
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
    tail = run.catch(() => undefined);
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

export async function indexSources(options: IndexSourcesOptions): Promise<IndexSourcesResult> {
  const concurrency = options.concurrency ?? DEFAULT_RAG_INDEX_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_RAG_INDEX_CONCURRENCY) {
    throw new RagValidationError(`indexConcurrency must be an integer in 1..${MAX_RAG_INDEX_CONCURRENCY}`);
  }
  let indexed = 0;
  let skipped = 0;
  let skippedFiles = 0;
  let files = 0;
  // --- plan: enumerate every source first, so ownership and id collisions are decided before any write.
  /** Markers of the sources whose enumeration succeeded; only their missing ids are purged. */
  const complete = new Set<string>();
  /** Every source id a configured source claimed this pass, indexed or skipped. */
  const claimed = new Set<string>();
  const planned: PlannedDocument[] = [];
  const claim = (document: PlannedDocument): void => {
    if (claimed.has(document.sourceId)) {
      skippedFiles += 1;
      options.onSkip?.(document.source, `${document.sourceId}: another source already indexes this source id`);
      return;
    }
    claimed.add(document.sourceId);
    planned.push(document);
  };
  // One hardened loader per source kind (plan 261 Task 14): a local file is size-checked before it is read, and a URL
  // goes through the `web.fetch` service's public-URL and `untrusted` checks.
  const fileLoader = createResourceDocumentLoader({ loader: createFileResourceLoader() });
  const webLoader = options.webFetch ? createWebFetchDocumentLoader({ fetcher: options.webFetch }) : undefined;
  for (const source of options.sources) {
    options.signal?.throwIfAborted();
    if (source.url !== undefined) {
      if (!webLoader) {
        skipped += 1;
        options.onSkip?.(source, "web.fetch is not provided by any loaded package");
        continue;
      }
      const marker = sourceMarker("url", source.url);
      complete.add(marker);
      claim({ source, marker, sourceId: source.url, uri: source.url, loader: webLoader, parser: markdownParser });
      continue;
    }
    if (source.path === undefined) {
      skipped += 1;
      options.onSkip?.(source, "source needs either path or url");
      continue;
    }
    let targets: readonly SourceFile[];
    try {
      targets = await resolveSourceFiles(source, options.signal);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      skipped += 1;
      options.onSkip?.(source, error instanceof Error ? error.message : "source could not be read");
      continue;
    }
    // An enumeration that succeeded is authoritative even when empty: the last deleted file is purged too.
    const marker = sourceMarker("path", resolve(source.path));
    complete.add(marker);
    for (const target of targets) {
      claim({ source, marker, sourceId: target.sourceId, uri: target.path, loader: fileLoader, parser: parserFor(target.path) });
    }
    if (targets.length === 0) {
      skipped += 1;
      options.onSkip?.(source, `no files matched ${JSON.stringify(source.glob ?? DEFAULT_RAG_GLOB)}`);
    }
  }

  // --- index: up to `concurrency` documents at once; commits are serialized on the shared store.
  const store = serializeCommits(options.store);
  await runBounded(planned, concurrency, async (document) => {
    options.signal?.throwIfAborted();
    try {
      const loaded = await skippableLoader(document.loader, options.signal).load(document.uri, {
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const result = await replaceDocument({
        uri: document.uri,
        sourceId: document.sourceId,
        loader: preloaded(loaded),
        parser: skippableParser(document.parser, options.signal),
        chunker: skippableChunker,
        chunk: { metadata: { [RAG_INDEX_SOURCE_KEY]: document.marker } },
        contentHash: contentDigest(document.marker, loaded),
        embedder: options.embedder,
        store,
        scope: options.scope,
        // One pass indexes many sources into one scope: advancing the generation per file would hide the files
        // indexed before it (multi-source sync, as `sync.ts` does).
        advanceGeneration: false,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      indexed += result.indexed;
      files += 1;
    } catch (error) {
      if (!(error instanceof DocumentSkipError)) throw error;
      skippedFiles += 1;
      options.onSkip?.(document.source, `${document.sourceId}: ${error.reason}`);
    }
  });

  // --- purge: only after a pass with no abort and no failure, and only ids a complete source owns.
  options.signal?.throwIfAborted();
  const deleted = await purgeUnclaimed(options.store, options.scope, complete, claimed, options.signal);
  return Object.freeze({ indexed, skipped, skippedFiles, files, deleted });
}

/**
 * Deletes the stored sources a complete configured source indexed before but did not claim this pass. A record
 * without the {@link RAG_INDEX_SOURCE_KEY} marker of a complete source (another writer's, a skipped source's, or one
 * no longer configured) is kept. A store without `listByThread` purges nothing. Returns the sources deleted.
 */
async function purgeUnclaimed(
  store: TransactionalVectorStore,
  scope: RagScope,
  complete: ReadonlySet<string>,
  claimed: ReadonlySet<string>,
  signal: AbortSignal | undefined,
): Promise<number> {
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
    await deleteSource({ sourceId, store, scope, ...(signal ? { signal } : {}) });
  }
  return gone.size;
}

/** One local file and the URL-safe source id derived from it. */
export interface SourceFile {
  readonly path: string;
  /** Relative to the source root (or the basename for a single-file source); `sourceId`-safe. */
  readonly sourceId: string;
}

/** Absolute local files a source contributes, capped at `source.maxFiles` (default {@link DEFAULT_MAX_SOURCE_FILES}). */
export async function resolveSourceFiles(source: RagSourceConfig, signal?: AbortSignal): Promise<readonly SourceFile[]> {
  const root = resolve(source.path!);
  const info = await stat(root).catch(() => undefined);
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
        out += ".*";
        i += 1;
        if (glob[i + 1] === "/") i += 1;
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

function parserFor(file: string): Parser {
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
