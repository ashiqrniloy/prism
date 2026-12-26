/** Repository search family (0.2.5 plan 025 Task 1 split).
 * Moved verbatim from repository.ts; public surface unchanged behind the barrel. */

import { lstat, open } from "node:fs/promises";
import { compileGlob } from "../glob-match.js";
import { validateCodingLimit, validateCodingLimitAllowZero } from "../limits.js";
import { assertDeadline, assertNotAborted, isBinaryBuffer, resolveRepoPath } from "./path.js";
import type {
  RepositoryFileMatcher,
  RepositoryLineMatch,
  RepositorySearchMatch,
  RepositorySearchRequest,
  RepositorySearchResult,
  ResolvedRepositoryLimits,
} from "./types.js";
import { RepositoryError } from "./types.js";
import type { RepositoryWalk } from "./walk.js";

export function compileSearchPattern(
  query: string,
  caseSensitive: boolean,
  maxPatternBytes: number,
): { testLine: (line: string) => { column: number } | null; patternBytes: number } {
  const patternBytes = Buffer.byteLength(query, "utf8");
  if (patternBytes < 1) throw new RepositoryError("query must be non-empty");
  if (patternBytes > maxPatternBytes) {
    throw new RepositoryError(`query exceeds ${maxPatternBytes} byte pattern limit`);
  }

  if (caseSensitive) {
    return {
      patternBytes,
      testLine: (line) => {
        const column = line.indexOf(query);
        return column >= 0 ? { column: column + 1 } : null;
      },
    };
  }
  const needle = query.toLowerCase();
  return {
    patternBytes,
    testLine: (line) => {
      const column = line.toLowerCase().indexOf(needle);
      return column >= 0 ? { column: column + 1 } : null;
    },
  };
}

/**
 * One file's text → its line matches with context. Pure, no I/O: the `grep` worker imports this
 * too, so literal and regex modes format from the same matches.
 */
export function matchLines(
  text: string,
  testLine: (line: string) => { column: number } | null,
  context: number,
  maxLineBytes: number,
): RepositoryLineMatch[] {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const out: RepositoryLineMatch[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (maxLineBytes > 0 && Buffer.byteLength(line, "utf8") > maxLineBytes) continue;
    const hit = testLine(line);
    if (!hit) continue;
    out.push({
      line: i + 1,
      column: hit.column,
      text: line,
      before: lines.slice(Math.max(0, i - context), i),
      after: lines.slice(i + 1, i + 1 + context),
    });
  }
  return out;
}

/** What a {@link literalMatcher} searches for, so a backend can prefilter files (plan 242 Task 7). */
export interface LiteralMatcherSpec {
  readonly query: string;
  readonly caseSensitive: boolean;
}

const LITERAL_SPECS = new WeakMap<RepositoryFileMatcher, LiteralMatcherSpec>();

/** The query of a matcher built by {@link literalMatcher}; undefined for any other (regex) matcher. */
export function literalMatcherSpec(matcher: RepositoryFileMatcher): LiteralMatcherSpec | undefined {
  return LITERAL_SPECS.get(matcher);
}

/** The literal matcher: `matchLines` over a compiled substring test. */
export function literalMatcher(
  query: string,
  caseSensitive: boolean,
  maxPatternBytes: number,
  maxLineBytes: number,
): RepositoryFileMatcher {
  const { testLine } = compileSearchPattern(query, caseSensitive, maxPatternBytes);
  const matcher: RepositoryFileMatcher = (text, context) => matchLines(text, testLine, context, maxLineBytes);
  LITERAL_SPECS.set(matcher, { query, caseSensitive });
  return matcher;
}

type FileOutcome = "ok" | "binary" | "oversize" | "scan" | "matches";

/** A shared scan budget: a reservation either fits or exhausts the budget and fails. */
interface ScanBudget {
  reserve(bytes: number): boolean;
}

/** A file's place in walk order. Files are read concurrently but charged in this order, so a search is repeatable. */
interface ScanTurn {
  readonly before: Promise<void>;
  done(): void;
}

/**
 * Read one bounded file and return its matches. Sniff first (plan 258 Task 9): the first
 * `binarySniffBytes` are read and checked before the rest, so a binary file charges only the sniff.
 * The charge waits for every earlier file's, so a file is never refused for bytes a later one took.
 */
async function searchFile(
  absolutePath: string,
  matcher: RepositoryFileMatcher,
  options: {
    maxFileBytes: number;
    budget: ScanBudget;
    turn: ScanTurn;
    context: number;
    signal?: AbortSignal;
    deadlineAt?: number;
    binarySniffBytes: number;
  },
): Promise<{ outcome: Exclude<FileOutcome, "matches">; matches?: readonly RepositoryLineMatch[] }> {
  assertNotAborted(options.signal);
  assertDeadline(options.deadlineAt);

  const handle = await open(absolutePath, "r");
  try {
    const st = await handle.stat();
    if (st.size > options.maxFileBytes) return { outcome: "oversize" };
    const sniffLength = Math.min(st.size, options.binarySniffBytes);
    const buf = Buffer.alloc(st.size);
    const { bytesRead: sniffRead } = await handle.read(buf, 0, sniffLength, 0);
    const binary = isBinaryBuffer(buf.subarray(0, sniffRead));
    await options.turn.before;
    const fits = options.budget.reserve(binary ? sniffLength : st.size);
    options.turn.done();
    if (!fits) return { outcome: "scan" };
    if (binary) return { outcome: "binary" };
    let offset = sniffRead;
    while (offset < st.size) {
      const { bytesRead } = await handle.read(buf, offset, st.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    assertDeadline(options.deadlineAt);
    return { outcome: "ok", matches: await matcher(buf.subarray(0, offset).toString("utf8"), options.context) };
  } finally {
    await handle.close();
  }
}

export async function searchLocal(
  request: RepositorySearchRequest,
  defaults: ResolvedRepositoryLimits,
  walk: RepositoryWalk,
): Promise<RepositorySearchResult> {
  const mode = request.mode ?? "literal";
  if (mode !== "literal") {
    throw new RepositoryError(`unsupported search mode: ${String(mode)} (literal only)`);
  }
  const caseSensitive = request.caseSensitive === true;
  const matcher = request.matcher ?? literalMatcher(request.query, caseSensitive, defaults.maxPatternBytes, defaults.maxLineBytes);

  const resolved = await resolveRepoPath(request.root, request.path);
  const maxMatches = validateCodingLimit("maxMatches", request.maxMatches ?? defaults.maxMatches);
  const context = validateCodingLimitAllowZero("context", request.context ?? defaults.maxContextLines);
  const exclude = new Set(request.exclude ?? defaults.exclude);
  const globMatch = request.glob !== undefined ? compileGlob(request.glob) : undefined;
  const deadlineAt = request.deadlineMs !== undefined ? Date.now() + request.deadlineMs : Date.now() + defaults.maxTimeMs;

  const matches: RepositorySearchMatch[] = [];
  let scannedBytes = 0;
  let scannedFiles = 0;
  let scannedEntries = 0;
  let filesSkippedBinary = 0;
  let filesSkippedOversize = 0;
  let filesSkippedProtected = 0;
  let truncated = false;
  let truncatedBy: RepositorySearchResult["truncatedBy"] = null;

  const budget: ScanBudget = {
    reserve: (bytes) => {
      if (scannedBytes >= defaults.maxScanBytes || scannedBytes + bytes > defaults.maxScanBytes) {
        scannedBytes = defaults.maxScanBytes;
        return false;
      }
      scannedBytes += bytes;
      return true;
    },
  };
  type Settled = Awaited<ReturnType<typeof searchFile>> | { readonly error: unknown };
  // Up to `maxConcurrency` files are read at once; results are applied in walk order (plan 258 Task 9).
  const pending: Array<{ readonly relativePath: string; readonly settled: Promise<Settled> }> = [];
  let stopReason: RepositorySearchResult["truncatedBy"] = null;

  const stopFor = (error: unknown): boolean => {
    if (!(error instanceof RepositoryError)) return false;
    if (error.message === "Operation aborted") stopReason ??= "abort";
    else if (error.message === "Repository operation exceeded time limit") stopReason ??= "time";
    else return false;
    return true;
  };

  const apply = (relativePath: string, settled: Settled): void => {
    if (truncated) return;
    if ("error" in settled) {
      // Abort and the deadline stop the search; an unreadable file is skipped.
      if (stopFor(settled.error)) {
        truncated = true;
        truncatedBy = stopReason;
      }
      return;
    }
    if (settled.outcome === "binary") filesSkippedBinary++;
    else if (settled.outcome === "oversize") filesSkippedOversize++;
    else if (settled.outcome === "scan") {
      truncated = true;
      truncatedBy = "scan";
    } else {
      for (const match of settled.matches ?? []) {
        if (matches.length >= maxMatches) {
          truncated = true;
          truncatedBy = "matches";
          return;
        }
        matches.push({ path: relativePath, ...match });
      }
    }
  };

  let lastTurn = Promise.resolve();
  const launch = (absolutePath: string, relativePath: string): void => {
    const before = lastTurn;
    let done = (): void => {};
    lastTurn = new Promise((resolve) => {
      done = resolve;
    });
    const settled: Promise<Settled> = searchFile(absolutePath, matcher, {
      maxFileBytes: defaults.maxFileBytes,
      budget,
      turn: { before, done },
      context,
      signal: request.signal,
      deadlineAt,
      binarySniffBytes: defaults.binarySniffBytes,
    })
      .catch((error: unknown) => ({ error }))
      // An oversize or unreadable file takes no turn; the next file must not wait for it.
      .finally(done);
    pending.push({ relativePath, settled });
  };

  const drainOne = async (): Promise<void> => {
    const next = pending.shift();
    if (next !== undefined) apply(next.relativePath, await next.settled);
  };

  let walkError: unknown;
  try {
    const startStat = await lstat(resolved.absolute);
    if (startStat.isFile()) {
      scannedEntries = 1;
      if (globMatch === undefined || globMatch(resolved.relative)) {
        scannedFiles = 1;
        launch(resolved.absolute, resolved.relative);
      }
    } else if (startStat.isDirectory()) {
      for await (const event of walk(resolved.rootReal, resolved.absolute, {
        maxDepth: defaults.maxDepth,
        maxEntries: defaults.maxEntries,
        maxFiles: defaults.maxFiles,
        exclude,
        includeHidden: request.includeHidden === true,
        signal: request.signal,
        deadlineAt,
      })) {
        if (truncated) break;
        if (event.type === "limit") {
          stopReason = event.truncatedBy;
          break;
        }
        scannedEntries++;
        if (event.entry.kind !== "file") continue;
        if (globMatch !== undefined && !globMatch(event.entry.path)) continue;
        if (request.skipPath?.(event.entry.path) === true) {
          filesSkippedProtected++;
          continue;
        }
        scannedFiles++;
        launch(event.absolutePath, event.entry.path);
        while (pending.length >= defaults.maxConcurrency && !truncated) await drainOne();
      }
    } else if (startStat.isSymbolicLink()) {
      // Symlink starts are not followed for search content.
      scannedEntries = 1;
    }
  } catch (error) {
    walkError = error;
  }
  // Every launched read settles before the search returns, so no handle outlives it.
  while (pending.length > 0) await drainOne();

  if (walkError !== undefined && !stopFor(walkError)) {
    if (walkError instanceof RepositoryError) throw walkError;
    const message = walkError instanceof Error ? walkError.message : String(walkError);
    throw new RepositoryError(`cannot search path: ${message}`);
  }
  if (!truncated && stopReason !== null) {
    truncated = true;
    truncatedBy = stopReason;
  }

  if (!truncated && matches.length >= maxMatches) {
    truncated = true;
    truncatedBy = "matches";
  }

  matches.sort((a, b) => {
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;
    if (a.line !== b.line) return a.line - b.line;
    return a.column - b.column;
  });

  return {
    matches: matches.slice(0, maxMatches),
    truncated,
    truncatedBy,
    scannedBytes,
    scannedFiles,
    scannedEntries,
    filesSkippedBinary,
    filesSkippedOversize,
    filesSkippedProtected,
  };
}
