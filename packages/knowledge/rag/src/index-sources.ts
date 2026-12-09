/**
 * Lazy source indexing for `@arnilo/prism-knowledge/rag` (plan 158 Task 3, decision (b)).
 *
 * There is no agent-scope background task, so indexing runs on the first `rag_search` or
 * `context.build` call behind a per-agent promise. A local source is read from disk here; a URL source
 * is fetched through the `web.fetch` service and skipped with a note when no package provides one.
 * Nothing in this module runs during `createAgent`.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import type { Embedder } from "@arnilo/prism-memory-system/core";
import type { WebFetchService } from "@arnilo/prism-tools/web";
import { chunkText } from "./chunk.js";
import { DEFAULT_RAG_GLOB, type RagSourceConfig } from "./config.js";
import { RagLimitError, RagValidationError } from "./errors.js";
import { htmlParser, markdownParser, pdfParser, textParser } from "./parsers.js";
import { replaceDocument } from "./sources.js";
import type { Chunker, DocumentLoader, Parser, RagScope, TransactionalVectorStore } from "./types.js";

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
}

export interface IndexSourcesResult {
  readonly indexed: number;
  /** Sources skipped whole (missing `web.fetch`, unreadable path, no matching files). */
  readonly skipped: number;
  /** Documents (files or URLs) skipped because they could not be read, parsed or chunked. */
  readonly skippedFiles: number;
  /** Documents indexed. */
  readonly files: number;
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

export async function indexSources(options: IndexSourcesOptions): Promise<IndexSourcesResult> {
  let indexed = 0;
  let skipped = 0;
  let skippedFiles = 0;
  let files = 0;
  /** Runs one document; a document-level failure skips it with a note, anything else propagates. */
  const indexDocument = async (source: RagSourceConfig, sourceId: string, run: () => Promise<{ readonly indexed: number }>) => {
    try {
      const result = await run();
      indexed += result.indexed;
      files += 1;
    } catch (error) {
      if (!(error instanceof DocumentSkipError)) throw error;
      skippedFiles += 1;
      options.onSkip?.(source, `${sourceId}: ${error.reason}`);
    }
  };
  for (const source of options.sources) {
    options.signal?.throwIfAborted();
    if (source.url !== undefined) {
      const fetcher = options.webFetch;
      if (!fetcher) {
        skipped += 1;
        options.onSkip?.(source, "web.fetch is not provided by any loaded package");
        continue;
      }
      const url = source.url;
      await indexDocument(source, url, () =>
        replaceDocument({
          uri: url,
          sourceId: url,
          loader: skippableLoader(createWebFetchLoader(fetcher), options.signal),
          parser: skippableParser(markdownParser, options.signal),
          chunker: skippableChunker,
          embedder: options.embedder,
          store: options.store,
          scope: options.scope,
          // One pass indexes many sources into one scope: advancing the generation per file would hide the files
          // indexed before it (multi-source sync, as `sync.ts` does).
          advanceGeneration: false,
          ...(options.signal ? { signal: options.signal } : {}),
        }),
      );
      continue;
    }
    if (source.path === undefined) {
      skipped += 1;
      options.onSkip?.(source, "source needs either path or url");
      continue;
    }
    const targets = await resolveSourceFiles(source, options.signal).catch((error: unknown) => {
      skipped += 1;
      options.onSkip?.(source, error instanceof Error ? error.message : "source could not be read");
      return [] as readonly SourceFile[];
    });
    for (const target of targets) {
      options.signal?.throwIfAborted();
      await indexDocument(source, target.sourceId, () =>
        replaceDocument({
          uri: target.path,
          sourceId: target.sourceId,
          loader: skippableLoader(createFileLoader(), options.signal),
          parser: skippableParser(parserFor(target.path), options.signal),
          chunker: skippableChunker,
          embedder: options.embedder,
          store: options.store,
          scope: options.scope,
          // One pass indexes many sources into one scope: advancing the generation per file would hide the files
          // indexed before it (multi-source sync, as `sync.ts` does).
          advanceGeneration: false,
          ...(options.signal ? { signal: options.signal } : {}),
        }),
      );
    }
    if (targets.length === 0) {
      skipped += 1;
      options.onSkip?.(source, `no files matched ${JSON.stringify(source.glob ?? DEFAULT_RAG_GLOB)}`);
    }
  }
  return Object.freeze({ indexed, skipped, skippedFiles, files });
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

function createFileLoader(): DocumentLoader {
  return {
    async load(uri) {
      const data = new Uint8Array(await readFile(uri));
      return { uri, mediaType: mediaTypeFor(uri), data };
    },
  };
}

function createWebFetchLoader(fetcher: WebFetchService): DocumentLoader {
  return {
    async load(uri, loadOptions = {}) {
      const document = await fetcher.fetch(uri, {
        ...(loadOptions.signal ? { signal: loadOptions.signal } : {}),
        ...(loadOptions.maxBytes ? { maxBytes: loadOptions.maxBytes } : {}),
      });
      return {
        uri: document.url,
        sourceId: document.citationId,
        mediaType: "text/markdown",
        text: document.markdown,
        metadata: {
          web: { citationId: document.citationId, provider: document.provider, url: document.url, retrievedAt: document.retrievedAt },
          untrusted: true,
        },
      };
    },
  };
}

function mediaTypeFor(file: string): string {
  switch (extname(file).toLowerCase()) {
    case ".md":
    case ".markdown":
    case ".mdx":
      return "text/markdown";
    case ".html":
    case ".htm":
      return "text/html";
    case ".pdf":
      return "application/pdf";
    case ".json":
      return "application/json";
    default:
      return "text/plain";
  }
}
