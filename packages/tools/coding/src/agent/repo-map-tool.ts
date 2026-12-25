/**
 * `repo_map` tool: a bounded outline of the workspace. Files in listing order, each with its top-level
 * declarations as `  <kind> <name> :<line>`, from the host's document symbols when it has them for the
 * file, else from the lexical scan in `repository/outline.ts`. Names and lines only, never a body.
 */
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { extname, isAbsolute, join, posix, relative as relativePath, sep } from "node:path";
import type { JsonObject, ToolDefinition, ToolExecutionContext, ToolResult } from "@arnilo/prism";
import { type CodingToolRootsOptions, containCodingPath, linksFor, resolveToolPath, toolRoots } from "../paths.js";
import { CODING_OBSERVATION_EFFECT } from "./effects.js";
import type { ExecutionPolicy } from "./execution-policy.js";
import { enforceExecutionPolicy } from "./execution-policy.js";
import type { LanguageHandle } from "./language/handle.js";
import { languageIdForPath } from "./language/intelligence.js";
import type { LanguageServerSpec } from "./language/types.js";
import { type CodingArgCeilings, DEFAULT_MAX_EDIT_FILE_BYTES, resolveCodingArgCeilings, validateCodingLimit } from "./limits.js";
import type { ReadOperations } from "./read.js";
import { extractOutline, hasOutline, MAX_OUTLINE_NAME_CHARS, type OutlineEntry } from "./repository/outline.js";
import {
  createLocalRepositoryOperations,
  type RepositoryLimitOptions,
  type RepositoryListResult,
  type RepositoryOperations,
  type RepositoryPathSkip,
  resolveRepositoryLimits,
} from "./repository.js";

export const DEFAULT_REPO_MAP_FILES = 400;
export const DEFAULT_REPO_MAP_BYTES = 32 * 1024;
/** Most bytes of one file the lexical scan reads; a longer file is outlined from its start. */
export const REPO_MAP_FILE_BYTES = 256 * 1024;
/** Smallest output budget: room for one path and both truncation lines. */
const MIN_REPO_MAP_BYTES = 256;
/** Kept free of files and declarations so the truncation lines always fit `maxBytes`. */
const TRUNCATION_RESERVE_BYTES = 128;
/** The most one call waits for language servers: the scan that stands in for them is instant and nearly as good. */
const SYMBOL_PHASE_MS = 2_000;
/** How long a server that ran out that time is left alone. */
const SYMBOL_COOL_DOWN_MS = 60_000;

const BINARY_EXTENSIONS: ReadonlySet<string> = new Set(
  (
    ".png .jpg .jpeg .gif .webp .bmp .ico .icns .tif .tiff .avif .heic .psd .pdf .doc .docx .xls .xlsx .ppt .pptx .odt .zip .gz .tgz .bz2 .xz " +
    ".zst .7z .rar .tar .jar .war .whl .class .pyc .pyo .o .a .so .dylib .dll .exe .lib .obj .bin .dat .wasm .node .db .sqlite .sqlite3 " +
    ".woff .woff2 .ttf .otf .eot .mp3 .mp4 .m4a .wav .flac .ogg .webm .mov .avi .mkv .parquet .onnx .pt .safetensors .gguf"
  ).split(" "),
);

/**
 * Top-level symbols of one file (`file` is relative to the tool's `cwd`), 1-based lines. `undefined`
 * when no server serves the file. A throw stops the tool asking for the rest of the call.
 */
export type RepoMapDocumentSymbols = (file: string, signal: AbortSignal) => Promise<readonly OutlineEntry[] | undefined>;

export interface RepoMapToolOptions extends CodingToolRootsOptions {
  executionPolicy?: ExecutionPolicy;
  /** Repository listing backend (default: the local walk). */
  operations?: RepositoryOperations;
  /**
   * Read backend when files exist only in a sandbox. Set it together with `operations`: paths are then
   * contained lexically and `operations` lists the sandbox tree. Default: the host filesystem.
   */
  readOperations?: Pick<ReadOperations, "readText">;
  repository?: RepositoryLimitOptions;
  exclude?: readonly string[];
  /**
   * Files the listing skips (the package passes its protected read list), asked with the path relative to every root
   * that holds the file; counted as `filesSkippedProtected`.
   */
  skipPath?: RepositoryPathSkip;
  /** Language-server outline, preferred over the lexical scan. Asked only for files under `cwd`. */
  documentSymbols?: RepoMapDocumentSymbols;
  /** Default `maxFiles` (400) and `maxBytes` (32 KiB), lowered to the ceiling when above it. */
  maxFiles?: number;
  maxBytes?: number;
  /** Host ceilings on the model's arguments (`repoMapFiles`, `repoMapBytes`; plan 239 Task 5). */
  ceilings?: CodingArgCeilings;
}

/** LSP `SymbolKind`, from 1. */
const SYMBOL_KINDS = (
  "file module namespace package class method property field constructor enum interface function variable const string number " +
  "boolean array object key null enum-member struct event operator type-parameter"
).split(" ");

/**
 * The declarations the language servers of `cwd` report. A file they cannot answer for is left to the lexical scan, and
 * so is every file of a server that just ran out of time.
 */
export function languageDocumentSymbols(
  language: LanguageHandle,
  servers: Readonly<Record<string, LanguageServerSpec>>,
): RepoMapDocumentSymbols {
  const coolUntil = new Map<LanguageServerSpec, number>();
  return async (file, signal) => {
    const languageId = languageIdForPath(file);
    const server = Object.values(servers).find(({ languages }) => languages.includes(languageId));
    if (server === undefined || performance.now() < (coolUntil.get(server) ?? 0)) return undefined;
    const path = language.absolute(file);
    try {
      // The server gets the whole text; a bundle this large is worth only the scan's first part.
      if ((await stat(path)).size > DEFAULT_MAX_EDIT_FILE_BYTES) return undefined;
      const symbols = await language.get().documentSymbols(path, { signal });
      // Also what a server that is still loading answers. A file without declarations scans to nothing too.
      if (symbols.length === 0) return undefined;
      return symbols.map(({ kind, name, line }) => ({ kind: SYMBOL_KINDS[kind - 1] ?? "symbol", name, line: line + 1 }));
    } catch (error) {
      // Any other abort is the caller's, and says nothing about the server.
      if (signal.aborted && signal.reason?.name === "TimeoutError") coolUntil.set(server, performance.now() + SYMBOL_COOL_DOWN_MS);
      const code = (error as { code?: unknown }).code;
      if (code === "ENOENT" || code === "ERR_PRISM_LSP_UNSUPPORTED" || code === "ERR_PRISM_LSP_WORKSPACE") return undefined;
      throw error;
    }
  };
}

function errorResult(toolCallId: string, message: string): ToolResult {
  return {
    toolCallId,
    name: "repo_map",
    content: [{ type: "text", text: message }],
    error: { message },
  };
}

/** Control characters, line separators and bidirectional overrides: each could forge or hide output. */
function isUnsafeCode(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

function escapeUnsafe(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) as number;
    out += isUnsafeCode(code) ? `\\u${code.toString(16).padStart(4, "0")}` : char;
  }
  return out;
}

/** A path as one line. Quoted when it holds an unsafe character or starts like one of the tool's own lines. */
function pathLine(path: string): string {
  const escaped = escapeUnsafe(path);
  return escaped !== path || path.startsWith(" ") || path.startsWith("[") || path.startsWith('"')
    ? `"${escapeUnsafe(path.replaceAll("\\", "\\\\").replaceAll('"', '\\"'))}"`
    : path;
}

function declarationLines(entries: readonly OutlineEntry[]): string[] {
  return entries
    .filter((entry) => Number.isSafeInteger(entry.line) && entry.line >= 1)
    .map(
      (entry) =>
        `  ${escapeUnsafe(entry.kind.slice(0, MAX_OUTLINE_NAME_CHARS))} ${escapeUnsafe(entry.name.slice(0, MAX_OUTLINE_NAME_CHARS))} :${entry.line}`,
    );
}

/** The first {@link REPO_MAP_FILE_BYTES} of a host file. The listing named a regular file; anything else by now is refused. */
async function readHostPrefix(path: string, signal: AbortSignal): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("not a regular file");
    const buffer = Buffer.allocUnsafe(Math.min(stat.size, REPO_MAP_FILE_BYTES));
    let offset = 0;
    while (offset < buffer.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buffer.toString("utf8", 0, offset);
  } finally {
    await handle.close();
  }
}

/** Settles with `work`, or rejects when `signal` aborts first, so a backend that ignores its signal cannot hold the tool. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

interface Listing {
  /** `/`-separated paths relative to the root they were found under. */
  readonly files: readonly string[];
  readonly truncatedBy: RepositoryListResult["truncatedBy"];
  readonly skipped: number;
}

function limitArg(name: string, value: unknown, fallback: number, ceiling: number): number {
  return value === undefined ? fallback : validateCodingLimit(name, value as number, ceiling);
}

/** Print the outlines in listing order until `maxFiles`, `maxBytes` or `signal` stops it. */
async function printOutlines(
  files: readonly string[],
  { maxFiles, maxBytes, concurrency }: { maxFiles: number; maxBytes: number; concurrency: number },
  outline: (file: string) => Promise<readonly OutlineEntry[]>,
  shownAs: (file: string) => string,
  signal: AbortSignal,
): Promise<{ lines: string[]; shown: number; declarations: number; cut: boolean }> {
  const lines: string[] = [];
  let bytes = 0;
  const fits = (line: string): boolean => {
    const size = Buffer.byteLength(line, "utf8") + 1;
    if (bytes + size > maxBytes - TRUNCATION_RESERVE_BYTES) return false;
    bytes += size;
    lines.push(line);
    return true;
  };

  const end = Math.min(files.length, maxFiles);
  // Outlines run `concurrency` at a time and are printed in listing order.
  const pending: Promise<readonly OutlineEntry[]>[] = [];
  let started = 0;
  let shown = 0;
  let declarations = 0;
  let cut = false;
  while (shown < end && !cut && !signal.aborted) {
    while (started < end && pending.length < concurrency) pending.push(outline(files[started++] as string));
    const entries = declarationLines((await pending.shift()) ?? []);
    if (signal.aborted) break;
    const file = files[shown] as string;
    if (!fits(pathLine(shownAs(file)))) break;
    shown++;
    let printed = 0;
    while (printed < entries.length && fits(entries[printed] as string)) printed++;
    declarations += printed;
    if (printed < entries.length) {
      cut = true;
      lines.push(`  [${entries.length - printed} more declarations]`);
    }
  }
  return { lines, shown, declarations, cut };
}

export function createRepoMapTool(cwd: string, options?: RepoMapToolOptions): ToolDefinition {
  const limits = resolveRepositoryLimits({ ...options?.repository, exclude: options?.exclude ?? options?.repository?.exclude });
  const { repoMapFiles: fileCeiling, repoMapBytes: byteCeiling } = resolveCodingArgCeilings(options?.ceilings);
  const defaultFiles = Math.min(fileCeiling, validateCodingLimit("maxFiles", options?.maxFiles ?? DEFAULT_REPO_MAP_FILES));
  const defaultBytes = Math.min(byteCeiling, validateCodingLimit("maxBytes", options?.maxBytes ?? DEFAULT_REPO_MAP_BYTES));
  if (defaultBytes < MIN_REPO_MAP_BYTES) throw new Error(`repo_map maxBytes must be at least ${MIN_REPO_MAP_BYTES}`);

  const readOperations = options?.readOperations;
  const localOps = createLocalRepositoryOperations(limits);
  const ops = options?.operations ?? localOps;
  const containment = { roots: options?.roots, links: linksFor(readOperations) };

  const readPrefix = async (absolutePath: string, signal: AbortSignal): Promise<string> => {
    if (readOperations === undefined) return readHostPrefix(absolutePath, signal);
    const page = await readOperations.readText(absolutePath, {
      offset: 1,
      maxLines: REPO_MAP_FILE_BYTES,
      maxBytes: REPO_MAP_FILE_BYTES,
      // One byte over the page, so a longer file ends the page instead of failing the scan limit.
      maxScanBytes: REPO_MAP_FILE_BYTES + 1,
      signal,
    });
    return page.content;
  };

  const scanFile = async (absolutePath: string, signal: AbortSignal): Promise<readonly OutlineEntry[]> => {
    if (!hasOutline(absolutePath)) return [];
    try {
      const text = await untilAborted(readPrefix(absolutePath, signal), signal);
      return text.slice(0, limits.binarySniffBytes).includes("\0") ? [] : extractOutline(absolutePath, text);
    } catch {
      // Deleted or unreadable since the listing: the path is still shown, without declarations.
      return [];
    }
  };

  /** `start` is absolute; `relative` is the same path below `root`, `""` for the root itself. */
  const listFiles = async (root: string, start: string, relative: string, isCwd: boolean, signal: AbortSignal): Promise<Listing> => {
    const request = {
      includeHidden: relative.split("/").some((name) => name.startsWith(".")),
      exclude: limits.exclude,
      maxDepth: limits.maxDepth,
      maxResults: limits.maxEntries,
      signal,
      deadlineMs: limits.maxTimeMs,
    };
    let files: string[];
    let result: RepositoryListResult;
    if (readOperations === undefined) {
      // The package's git-aware listing is bound to `cwd`; another root is walked.
      // The listing expands `path` once more, which must not reach the root's own name (a no-break space) or an `@`.
      result = await (isCwd ? ops : localOps).list({ ...request, root, path: `./${relative}` });
      files = result.entries.filter((entry) => entry.kind === "file").map((entry) => entry.path);
    } else {
      // Listed with the start as its root: a sandbox reports paths relative to the start, unsorted.
      result = await ops.list({ ...request, root: start });
      const exclude = new Set(limits.exclude);
      files = result.entries
        .filter((entry) => entry.kind === "file")
        .filter((entry) => !entry.path.split("/").some((name) => exclude.has(name) || (!request.includeHidden && name.startsWith("."))))
        .map((entry) => posix.join(relative, entry.path))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      // It lists nothing for a file start, which a read tells apart from an empty directory.
      if (result.entries.length === 0 && relative !== "") {
        const isFile = await readPrefix(start, signal).then(
          () => true,
          () => false,
        );
        if (isFile) files = [relative];
      }
    }
    const visible = files.filter((path) => path === relative || !BINARY_EXTENSIONS.has(extname(path).toLowerCase()));
    // As in `grep`: a file the call names is the hook's to ask about, not the listing's to skip.
    const skipPath = options?.skipPath;
    let kept = visible;
    if (skipPath !== undefined) {
      // As the hook does: a file is matched below every root that holds it.
      const resolvedRoots = await Promise.all(
        toolRoots(cwd, options?.roots).map((path) => containCodingPath(path, [path], containment.links)),
      );
      const below = resolvedRoots.flatMap((result) => (result.ok ? [relativePath(root, result.root)] : []));
      const skipped = (path: string) =>
        below.some((from) => {
          const inside = relativePath(from, path);
          return inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside) && skipPath(inside.split(sep).join("/"));
        });
      kept = visible.filter((path) => path === relative || !skipped(path));
    }
    return { files: kept, truncatedBy: result.truncated ? result.truncatedBy : null, skipped: visible.length - kept.length };
  };

  return {
    name: "repo_map",
    kind: "search",
    effect: CODING_OBSERVATION_EFFECT,
    effects: ["read"],
    description: `Outline the workspace, or one directory or file: each file path followed by its top-level declarations as "  <kind> <name> :<line>" (names and 1-based lines, no bodies). Declarations are listed for TypeScript/JavaScript, Python, Go, Rust and Java; other files are listed by path only. Skips binary files, hidden names and excluded basenames (default: ${limits.exclude.join(", ")}). Stops at maxFiles or maxBytes and then says how many files were left out; pass a narrower path to see them. Use it to find where code lives before reading files.`,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative directory or file to outline (default: workspace root)" },
        maxFiles: { type: "number", description: `Maximum files shown (default ${defaultFiles}, max ${fileCeiling})` },
        maxBytes: {
          type: "number",
          description: `Maximum output bytes (default ${defaultBytes}, min ${MIN_REPO_MAP_BYTES}, max ${byteCeiling})`,
        },
      },
      additionalProperties: false,
    } as JsonObject,
    async execute(args, context: ToolExecutionContext): Promise<ToolResult> {
      const toolCallId = context.toolCallId;
      if (context.signal?.aborted) return errorResult(toolCallId, "Operation aborted");
      const input = typeof args.path === "string" && args.path !== "" ? args.path : ".";

      try {
        const maxFiles = limitArg("maxFiles", args.maxFiles, defaultFiles, fileCeiling);
        const maxBytes = limitArg("maxBytes", args.maxBytes, defaultBytes, byteCeiling);
        if (maxBytes < MIN_REPO_MAP_BYTES) return errorResult(toolCallId, `maxBytes must be at least ${MIN_REPO_MAP_BYTES}`);

        const resolved = await resolveToolPath("repo_map", input, cwd, containment);
        if (!resolved.ok) return errorResult(toolCallId, resolved.message);
        const home = await resolveToolPath("repo_map", ".", cwd, containment);
        if (!home.ok) return errorResult(toolCallId, home.message);

        const policyCheck = await enforceExecutionPolicy(
          options?.executionPolicy,
          {
            kind: "repo_map",
            operation: "repo_map",
            paths: [resolved.path],
            risk: "low",
            metadata: { maxFiles, maxBytes, sessionId: context.sessionId, runId: context.runId, signal: context.signal },
          },
          toolCallId,
          "repo_map",
        );
        if (!policyCheck.allowed) return policyCheck.result;

        // One deadline over listing, reads and symbols; symbols get at most half, so a stuck server leaves time to scan.
        const finished = new AbortController();
        const aborts = context.signal === undefined ? [finished.signal] : [finished.signal, context.signal];
        const signal = AbortSignal.any([...aborts, AbortSignal.timeout(limits.maxTimeMs)]);
        const symbolSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(SYMBOL_PHASE_MS, Math.ceil(limits.maxTimeMs / 2)))]);

        const relative = resolved.relative.split(sep).join("/");
        const root = relative === "" ? resolved.path : resolved.path.slice(0, -(relative.length + 1)) || "/";
        const isCwd = root === home.path;
        const listing = await listFiles(root, resolved.path, relative, isCwd, signal);
        if (context.signal?.aborted) return errorResult(toolCallId, "Operation aborted");

        let documentSymbols = isCwd ? options?.documentSymbols : undefined;
        const outline = async (file: string): Promise<readonly OutlineEntry[]> => {
          if (documentSymbols !== undefined) {
            try {
              const symbols = await untilAborted(documentSymbols(file, symbolSignal), symbolSignal);
              if (symbols !== undefined) return symbols;
            } catch {
              // A failed or slow server is not asked again in this call; the scan answers for every later file.
              documentSymbols = undefined;
            }
          }
          return scanFile(join(root, file), signal);
        };

        const { files } = listing;
        const { lines, shown, declarations, cut } = await printOutlines(
          files,
          { maxFiles, maxBytes, concurrency: limits.maxConcurrency },
          outline,
          (file) => (isCwd ? file : join(root, file)),
          signal,
        );
        // Outlines started ahead of the budget are dropped, not waited for; `outline` never rejects.
        finished.abort();
        if (context.signal?.aborted) return errorResult(toolCallId, "Operation aborted");

        const left = files.length - shown;
        const truncated = left > 0 || cut || listing.truncatedBy !== null;
        // A listing that stopped early never counted the files past it, so the number is a lower bound.
        if (truncated) lines.push(`[repo_map truncated: ${left}${listing.truncatedBy === null ? "" : "+"} more files]`);
        return {
          toolCallId,
          name: "repo_map",
          content: [{ type: "text", text: lines.length === 0 ? "(no files)" : lines.join("\n") }],
          metadata: {
            truncated,
            files: shown,
            declarations,
            filesLeft: left,
            listingTruncatedBy: listing.truncatedBy,
            filesSkippedProtected: listing.skipped,
          },
        };
      } catch (error) {
        if (context.signal?.aborted) return errorResult(toolCallId, "Operation aborted");
        return errorResult(toolCallId, error instanceof Error ? error.message : String(error));
      }
    },
  };
}
