/**
 * The ripgrep engine for host `grep` (plan 258 Task 9): one `rg --json` process per search, argv
 * only, never a shell. ripgrep honours `.gitignore`, `.ignore` and `.rgignore`, so ignored trees
 * (`target/`, `build/`, `vendor/`) cost nothing. Results map to the same `RepositorySearchMatch`
 * shape the JS scan returns; a search `rg` cannot run (a pattern it rejects, a start path that is not
 * a directory, an exclude name that is not a plain name) is a `fallback`, and the caller runs the JS
 * scan instead.
 */

import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { ignore } from "@arnilo/prism/util";
import { compileGlob } from "../glob-match.js";
import { resolveRepoPath, toRepoRelative } from "./path.js";
import type { RepositoryPathSkip, RepositorySearchMatch, RepositorySearchResult, ResolvedRepositoryLimits } from "./types.js";
import { RepositoryError } from "./types.js";

/**
 * The absolute path of `rg` on an absolute `PATH` entry (relative entries are skipped), or
 * undefined. Resolved once at setup; the model never names the program.
 */
export function findRipgrep(env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir.length === 0 || !isAbsolute(dir)) continue;
    const candidate = join(dir, "rg");
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch (error) {
      ignore("the candidate is not an executable file; keep probing")(error);
    }
  }
  return undefined;
}

export interface RipgrepSearchRequest {
  readonly root: string;
  readonly path?: string;
  readonly query: string;
  /** `false` adds `--fixed-strings`. */
  readonly regex: boolean;
  readonly caseSensitive: boolean;
  readonly includeHidden: boolean;
  readonly exclude: readonly string[];
  /** Filtered with the same matcher as the JS scan, so glob semantics do not change with the engine. */
  readonly glob?: string;
  readonly context: number;
  readonly maxMatches: number;
  readonly skipPath?: RepositoryPathSkip;
  readonly signal?: AbortSignal;
  readonly deadlineMs: number;
}

export type RipgrepOutcome =
  | { readonly kind: "result"; readonly result: RepositorySearchResult }
  | { readonly kind: "fallback"; readonly reason: string };

const GLOB_META = /[*?[\]{}\\!]/;
const MAX_STDERR_BYTES = 4096;

type RgText = { text?: string; bytes?: string };

function decodeRgText(value: RgText | undefined): Buffer {
  if (value?.text !== undefined) return Buffer.from(value.text, "utf8");
  if (value?.bytes !== undefined) return Buffer.from(value.bytes, "base64");
  return Buffer.alloc(0);
}

function stripNewline(line: Buffer): Buffer {
  return line.length > 0 && line[line.length - 1] === 0x0a ? line.subarray(0, line.length - 1) : line;
}

interface FileState {
  readonly path: string;
  readonly skip: "glob" | "protected" | null;
  readonly lines: Map<number, string>;
  readonly hits: Array<{ line: number; column: number; text: string }>;
}

/** The `rg` argv for one search. The pattern follows `--`; the start path is the last argument. */
export function ripgrepArgs(request: RipgrepSearchRequest, limits: ResolvedRepositoryLimits, start: string): string[] {
  const args = [
    "--json",
    "--no-config",
    "--no-follow",
    "--sort",
    "path",
    "--max-filesize",
    String(limits.maxFileBytes),
    // JS depth 0 is the start directory's own files; rg counts them as depth 1.
    "--max-depth",
    String(limits.maxDepth + 1),
  ];
  if (!request.regex) args.push("--fixed-strings");
  if (!request.caseSensitive) args.push("-i");
  if (request.context > 0) args.push("-C", String(request.context));
  if (request.includeHidden) args.push("--hidden");
  for (const name of request.exclude) args.push("--glob", `!${name}`);
  args.push("--", request.query, start);
  return args;
}

export async function searchWithRipgrep(
  rgPath: string,
  request: RipgrepSearchRequest,
  limits: ResolvedRepositoryLimits,
): Promise<RipgrepOutcome> {
  if (request.exclude.some((name) => GLOB_META.test(name) || name.startsWith("#"))) {
    return { kind: "fallback", reason: "an exclude name is not a plain name" };
  }
  const resolved = await resolveRepoPath(request.root, request.path);
  try {
    if (!(await lstat(resolved.absolute)).isDirectory()) return { kind: "fallback", reason: "start path is not a directory" };
  } catch (error) {
    throw new RepositoryError(`cannot search path: ${error instanceof Error ? error.message : String(error)}`);
  }
  const rootReal = resolved.rootReal;
  const globMatch = request.glob !== undefined ? compileGlob(request.glob) : undefined;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && name !== "RIPGREP_CONFIG_PATH") env[name] = value;
  }

  return await new Promise<RipgrepOutcome>((done) => {
    const matches: RepositorySearchMatch[] = [];
    const skippedProtected = new Set<string>();
    let scannedBytes = 0;
    let scannedFiles = 0;
    let filesSkippedBinary = 0;
    let summary: { bytes: number; files: number } | undefined;
    let truncatedBy: RepositorySearchResult["truncatedBy"] = null;
    let messages = 0;
    let stdoutBytes = 0;
    let stderr = "";
    let partial = "";
    let current: FileState | undefined;
    let settled = false;

    const child = spawn(rgPath, ripgrepArgs(request, limits, resolved.relative), {
      cwd: rootReal,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stop = (reason: NonNullable<RepositorySearchResult["truncatedBy"]>): void => {
      if (truncatedBy === null) truncatedBy = reason;
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop("time"), Math.max(0, request.deadlineMs));
    const onAbort = (): void => stop("abort");
    request.signal?.addEventListener("abort", onAbort, { once: true });
    if (request.signal?.aborted) stop("abort");

    const finishFile = (file: FileState, binary: boolean, bytes: number): void => {
      scannedBytes += bytes;
      scannedFiles++;
      if (binary) {
        filesSkippedBinary++;
        return;
      }
      if (file.skip !== null) return;
      for (const hit of file.hits) {
        if (matches.length >= request.maxMatches) {
          stop("matches");
          return;
        }
        const before: string[] = [];
        for (let line = Math.max(1, hit.line - request.context); line < hit.line; line++) {
          const text = file.lines.get(line);
          if (text !== undefined) before.push(text);
        }
        const after: string[] = [];
        for (let line = hit.line + 1; line <= hit.line + request.context; line++) {
          const text = file.lines.get(line);
          if (text === undefined) break;
          after.push(text);
        }
        matches.push({ path: file.path, line: hit.line, column: hit.column, text: hit.text, before, after });
      }
      if (matches.length >= request.maxMatches) stop("matches");
    };

    const onMessage = (raw: string): void => {
      if (truncatedBy !== null || raw.length === 0) return;
      let message: { type?: string; data?: Record<string, unknown> };
      try {
        message = JSON.parse(raw);
      } catch {
        return;
      }
      messages++;
      const data = message.data ?? {};
      if (message.type === "begin") {
        const path = toRepoRelative(rootReal, resolve(rootReal, decodeRgText(data.path as RgText).toString("utf8")));
        let skip: FileState["skip"] = null;
        if (globMatch !== undefined && !globMatch(path)) skip = "glob";
        else if (request.skipPath?.(path) === true) {
          skip = "protected";
          skippedProtected.add(path);
        }
        current = { path, skip, lines: new Map(), hits: [] };
      } else if ((message.type === "match" || message.type === "context") && current !== undefined && current.skip === null) {
        const lineNumber = data.line_number as number | undefined;
        if (typeof lineNumber !== "number") return;
        const bytes = stripNewline(decodeRgText(data.lines as RgText));
        const text = bytes.toString("utf8");
        current.lines.set(lineNumber, text);
        if (message.type === "match" && bytes.length <= limits.maxLineBytes) {
          const first = (data.submatches as Array<{ start?: number }> | undefined)?.[0]?.start ?? 0;
          current.hits.push({ line: lineNumber, column: bytes.subarray(0, first).toString("utf8").length + 1, text });
        }
      } else if (message.type === "end" && current !== undefined) {
        const stats = data.stats as { bytes_searched?: number } | undefined;
        finishFile(current, data.binary_offset !== null && data.binary_offset !== undefined, stats?.bytes_searched ?? 0);
        current = undefined;
      } else if (message.type === "summary") {
        const stats = data.stats as { bytes_searched?: number; searches?: number } | undefined;
        summary = { bytes: stats?.bytes_searched ?? scannedBytes, files: stats?.searches ?? scannedFiles };
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (truncatedBy !== null) return;
      stdoutBytes += chunk.length;
      // JSON escapes and context lines make the stream larger than the bytes read; it is the
      // approximation of `maxScanBytes` this engine has.
      if (stdoutBytes > limits.maxScanBytes) {
        stop("scan");
        return;
      }
      partial += chunk.toString("utf8");
      let newline = partial.indexOf("\n");
      while (newline >= 0) {
        onMessage(partial.slice(0, newline));
        partial = partial.slice(newline + 1);
        newline = partial.indexOf("\n");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_STDERR_BYTES) stderr += chunk.toString("utf8").slice(0, MAX_STDERR_BYTES - stderr.length);
    });

    const finish = (outcome: RipgrepOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
      done(outcome);
    };

    child.on("error", (error) => finish({ kind: "fallback", reason: `rg failed to start: ${error.message}` }));
    child.on("close", (code) => {
      if (truncatedBy === null && partial.length > 0) onMessage(partial);
      if (truncatedBy === null && code === 2 && messages === 0) {
        finish({ kind: "fallback", reason: stderr.trim().split("\n")[0] || "rg exited 2" });
        return;
      }
      const ended = truncatedBy === null && summary !== undefined;
      matches.sort((a, b) => {
        if (a.path !== b.path) return a.path < b.path ? -1 : 1;
        if (a.line !== b.line) return a.line - b.line;
        return a.column - b.column;
      });
      finish({
        kind: "result",
        result: {
          matches: matches.slice(0, request.maxMatches),
          truncated: truncatedBy !== null,
          truncatedBy,
          scannedBytes: ended ? summary!.bytes : scannedBytes,
          scannedFiles: ended ? summary!.files : scannedFiles,
          scannedEntries: ended ? summary!.files : scannedFiles,
          filesSkippedBinary,
          filesSkippedOversize: 0,
          filesSkippedProtected: skippedProtected.size,
        },
      });
    });
  });
}
