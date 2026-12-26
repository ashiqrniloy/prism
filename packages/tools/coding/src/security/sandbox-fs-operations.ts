/**
 * ExecFile-backed filesystem and repository operations for a disposable sandbox tree.
 *
 * Paths must stay under `workspaceRoot` (default `/workspace`). Commands use fixed
 * `/bin/sh -c` scripts with positional args so content never needs shell escaping.
 * No host↔container sync loops: a read is one exec, an edit a read plus one write, and a search
 * one `grep` prefilter plus one exec per batch of up to 200 files (plan 242 Task 7).
 */

import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import { ignore } from "@arnilo/prism/util";
import {
  compileGlob,
  type DeleteOperations,
  type EditOperations,
  type FileStat,
  isBinaryBuffer,
  literalMatcher,
  type MoveOperations,
  type MultiFileOperations,
  type ReadOperations,
  type ReadTextOptions,
  type ReadTextResult,
  type RepositoryGlobResult,
  type RepositoryLimitOptions,
  type RepositoryListResult,
  type RepositoryOperations,
  type RepositorySearchMatch,
  type RepositorySearchResult,
  resolveRepositoryLimits,
  validateGlobPattern,
  type WriteOperations,
} from "../agent/index.js";
import { literalMatcherSpec } from "../agent/repository/search.js";
import type { DisposableSandbox } from "./sandbox.js";

/** Exec stdout a sandbox filesystem or repository operation collects; `maxOutputBytes` in its options. */
export const DEFAULT_SANDBOX_EXEC_OUTPUT_BYTES = 1024 * 1024 * 1024;

/**
 * Rename a finished temp file (`$1`) over the target (`$2`). A symlink target is followed
 * (`readlink -f`) and must stay under the workspace root (`$3`, also resolved); an existing
 * target's mode is copied onto the temp file; a directory target is refused. Any failure
 * removes the temp file and leaves the target unchanged. `$4` is a mode to set instead. With `$5`
 * the written file's modification time is printed.
 */
const SANDBOX_COMMIT = [
  't="$2"',
  'if [ -L "$t" ]; then',
  '  t=$(readlink -f -- "$2") && r=$(readlink -f -- "$3") || { rm -f -- "$1"; exit 1; }',
  '  case "$t" in "$r"|"$r"/*) ;; *) rm -f -- "$1"; exit 1 ;; esac',
  "fi",
  'if [ -d "$t" ]; then rm -f -- "$1"; exit 1; fi',
  'if [ -n "$4" ]; then chmod -- "$4" "$1" || { rm -f -- "$1"; exit 1; }; elif [ -e "$t" ]; then m=$(stat -c %a -- "$t") && chmod -- "$m" "$1" || { rm -f -- "$1"; exit 1; }; fi',
  'mv -f -- "$1" "$t" || { rm -f -- "$1"; exit 1; }',
  'if [ -n "$5" ]; then stat -L -c "%Y %y" -- "$t" 2>/dev/null || :; fi',
].join("\n");

/**
 * One regular file in one exec: its size on the first line, then at most `$2` of its bytes. With `$3`
 * the size is followed by the modification time, taken before the bytes.
 * Exit 3 when `$1` does not exist; any other failure (a directory, unreadable) exits 1.
 */
const SANDBOX_READ_SIZED = [
  'if [ ! -e "$1" ] && [ ! -L "$1" ]; then exit 3; fi',
  '[ -f "$1" ] || exit 1',
  'm=; if [ -n "$3" ]; then m=" $(stat -L -c "%Y %y" -- "$1" 2>/dev/null)"; fi',
  's=$(wc -c < "$1") || exit 1',
  `printf '%s%s\\n' $((s)) "$m"`,
  'exec head -c "$2" -- "$1"',
].join("\n");

/**
 * Many paths in one exec (`$1` max file bytes, `-1` for headers only; `$2` scan budget; then the
 * paths). Per path one header line: `f <size>` followed by exactly `<size>` bytes (a file that
 * shrank is padded with NULs), `F <size>` for a file over `$1` (no bytes), `S <size>` for a file
 * over the remaining budget (no bytes, and the batch stops), `l` symlink, `d` directory, `o` other
 * or unreadable, `n` missing.
 */
const SANDBOX_BATCH = [
  "m=$1; r=$2; shift 2",
  "for p do",
  '  if [ -L "$p" ]; then echo l',
  '  elif [ -f "$p" ]; then',
  '    s=$(wc -c < "$p" 2>/dev/null) || { echo o; continue; }',
  "    s=$((s))",
  '    if [ "$m" -lt 0 ] || [ "$s" -gt "$m" ]; then echo "F $s"',
  '    elif [ "$s" -gt "$r" ]; then echo "S $s"; exit 0',
  '    else echo "f $s"; r=$((r - s)); { head -c "$s" -- "$p" 2>/dev/null; head -c "$s" /dev/zero; } | head -c "$s"',
  "    fi",
  '  elif [ -d "$p" ]; then echo d',
  '  elif [ -e "$p" ]; then echo o',
  "  else echo n",
  "  fi",
  "done",
].join("\n");

/**
 * One regular file with its identity in one exec: `f <link> <mode> <id> <mtime> <size>`, then at
 * most `$2` bytes. `n <resolved path>` when nothing is at `$1`; a dangling link, a directory or an unreadable
 * file exits 1.
 */
const SANDBOX_SNAPSHOT = [
  "l=-",
  'if [ -L "$1" ]; then l=l; [ -e "$1" ] || exit 1; fi',
  'if [ ! -e "$1" ]; then p=$(readlink -f -- "$1") || p=$1; printf "n %s" "$p"; exit 0; fi',
  '[ -f "$1" ] || exit 1',
  'm=$(stat -L -c \'%a %d:%i %Y %y\' -- "$1") && s=$(wc -c < "$1") || exit 1',
  `printf 'f %s %s %s\\n' "$l" "$m" $((s))`,
  'exec head -c "$2" -- "$1"',
].join("\n");

/** Milliseconds from `stat`'s `%Y %y`: whole seconds, then a date whose time may carry a fraction. */
function parseMtime([seconds, , time]: readonly string[]): number | undefined {
  if (!seconds || !/^\d+$/.test(seconds)) return undefined;
  return (Number(seconds) + Number(`0.${/^[\d:]+\.(\d+)$/.exec(time ?? "")?.[1] ?? 0}`)) * 1000;
}

/** Fixed scripts — tests match these exact strings. */
export const SANDBOX_FS_SCRIPTS = Object.freeze({
  /** `$1` path, `$2` max bytes: see {@link SANDBOX_READ_SIZED}. */
  readSized: SANDBOX_READ_SIZED,
  /** `$1` path, `$2` max bytes: see {@link SANDBOX_SNAPSHOT}. */
  snapshot: SANDBOX_SNAPSHOT,
  /** `$1` max file bytes, `$2` scan budget, then paths: see {@link SANDBOX_BATCH}. */
  batch: SANDBOX_BATCH,
  /** The image's `grep` with argv built in JS; the query and the start path are positional arguments. */
  grepList: 'exec grep "$@"',
  /** `$1` temp path, `$2` target, `$3` workspace root: stdin to the temp file, then {@link SANDBOX_COMMIT}. */
  // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX parameter expansion, not a JS template
  writeTemp: ['mkdir -p -- "${1%/*}" && cat > "$1" || { rm -f -- "$1"; exit 1; }', SANDBOX_COMMIT].join("\n"),
  /** `$1` base64 chunk, `$2` temp path: one argv chunk appended to the temp file. */
  // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX parameter expansion, not a JS template
  appendTemp: 'mkdir -p -- "${2%/*}" && printf "%s" "$1" | base64 -d >> "$2"',
  /** `$1` temp path, `$2` target, `$3` workspace root. */
  commit: SANDBOX_COMMIT,
  mkdir: 'mkdir -p -- "$1"',
  access: 'test -e -- "$1"',
  // Absolute paths; prune common heavy dirs. Extra excludes filtered in JS.
  find: `find "$1" -mindepth 1 -maxdepth "$2" \\( -name .git -o -name node_modules -o -name dist \\) -prune -o \\( -type f -o -type d -o -type l \\) -print 2>/dev/null`,
  delete: 'if [ -L "$1" ] || [ -f "$1" ]; then rm -f -- "$1"; elif [ -d "$1" ]; then rmdir -- "$1"; else exit 1; fi',
  listdir: 'ls -A -- "$1" 2>/dev/null',
  move: 'mv -- "$1" "$2"',
  remove: 'rm -f -- "$1"',
});

export class SandboxFsError extends Error {
  readonly code = "ERR_PRISM_SANDBOX_FS";
  constructor(message: string) {
    super(message);
    this.name = "SandboxFsError";
  }
}

export interface SandboxFsOperationsOptions {
  readonly workspaceRoot?: string;
  /** Cap collected exec stdout (default 1 GiB, `DEFAULT_SANDBOX_EXEC_OUTPUT_BYTES`). */
  readonly maxOutputBytes?: number;
  /** Report modification times from `statFile`, for tools with `staleWrites: "refuse"`; without them only sizes are compared. */
  readonly mtimes?: boolean;
}

export interface SandboxRepositoryOperationsOptions {
  readonly workspaceRoot?: string;
  readonly limits?: RepositoryLimitOptions;
  readonly maxOutputBytes?: number;
}

/**
 * Raw bytes per argv write chunk when the adapter has no stdin: 48 KiB encodes to 64 KiB of
 * base64, well under Linux `MAX_ARG_STRLEN` (32 pages, 131,072 bytes for one argument).
 */
const WRITE_CHUNK_BYTES = 48 * 1024;

/**
 * Bytes the read probe (`access`, `statFile`) fetches with the size, so the `read` and `edit`
 * tools' following `readFile`/`readText` needs no second exec: the edit target and search file
 * default (8 MiB). A larger read runs its own bounded exec.
 */
const SANDBOX_READ_PROBE_BYTES = 8 * 1024 * 1024;

/** Paths per batch exec, and the argv bytes they may take (well under `ARG_MAX`). */
const BATCH_MAX_PATHS = 200;
const BATCH_MAX_ARG_BYTES = 96 * 1024;

type SandboxBatchKind = "file" | "oversize" | "scan" | "symlink" | "directory" | "other" | "missing";

interface SandboxBatchEntry {
  readonly path: string;
  readonly kind: SandboxBatchKind;
  readonly size?: number;
  readonly bytes?: Buffer;
}

const BATCH_KINDS: Readonly<Record<string, SandboxBatchKind>> = {
  f: "file",
  F: "oversize",
  S: "scan",
  l: "symlink",
  d: "directory",
  o: "other",
  n: "missing",
};

/**
 * Read many paths in one exec ({@link SANDBOX_BATCH}). `maxFileBytes < 0` reads headers only. The
 * result can be shorter than `paths` when a file exceeds `scanBudget` (its entry is `scan`).
 */
async function readBatch(
  sandbox: DisposableSandbox,
  workspaceRoot: string,
  paths: readonly string[],
  options: { maxFileBytes: number; scanBudget: number; signal?: AbortSignal; timeout?: number },
): Promise<SandboxBatchEntry[]> {
  const budget = Math.max(0, options.scanBudget);
  const { exitCode, stdout } = await sh(sandbox, SANDBOX_FS_SCRIPTS.batch, [String(options.maxFileBytes), String(budget), ...paths], {
    cwd: workspaceRoot,
    signal: options.signal,
    timeout: options.timeout,
    maxBytes: (options.maxFileBytes < 0 ? 0 : budget) + paths.length * 32 + 64,
  });
  if (exitCode !== 0) throw new SandboxFsError("sandbox batch read failed");
  const entries: SandboxBatchEntry[] = [];
  let at = 0;
  while (at < stdout.byteLength && entries.length < paths.length) {
    const nl = stdout.indexOf(10, at);
    if (nl < 0) throw new SandboxFsError("sandbox batch read returned a malformed header");
    const [tag = "", sizeText] = stdout.subarray(at, nl).toString("utf8").split(" ");
    at = nl + 1;
    const kind = BATCH_KINDS[tag];
    if (kind === undefined) throw new SandboxFsError("sandbox batch read returned a malformed header");
    const path = paths[entries.length] ?? "";
    if (sizeText === undefined) {
      entries.push({ path, kind });
      continue;
    }
    const size = Number.parseInt(sizeText, 10);
    if (!Number.isSafeInteger(size) || size < 0) throw new SandboxFsError("sandbox batch read returned an invalid size");
    if (kind !== "file") {
      entries.push({ path, kind, size });
      if (kind === "scan") break;
      continue;
    }
    if (at + size > stdout.byteLength) throw new SandboxFsError("sandbox batch read was cut short");
    entries.push({ path, kind, size, bytes: stdout.subarray(at, at + size) });
    at += size;
  }
  return entries;
}

/** Split paths into batches of at most {@link BATCH_MAX_PATHS} and {@link BATCH_MAX_ARG_BYTES}. */
function* batches(paths: readonly string[]): Generator<string[]> {
  let batch: string[] = [];
  let bytes = 0;
  for (const path of paths) {
    const size = Buffer.byteLength(path, "utf8") + 1;
    if (batch.length > 0 && (batch.length >= BATCH_MAX_PATHS || bytes + size > BATCH_MAX_ARG_BYTES)) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(path);
    bytes += size;
  }
  if (batch.length > 0) yield batch;
}

function normalizeWorkspaceRoot(root: string | undefined): string {
  const value = root ?? "/workspace";
  if (!posix.isAbsolute(value) || value.includes("\0")) {
    throw new SandboxFsError("workspaceRoot must be an absolute container path");
  }
  return posix.resolve(value);
}

/** Fail closed if target escapes workspace root (posix string containment; no host realpath). */
export function assertSandboxPath(workspaceRoot: string, absolutePath: string): string {
  if (!absolutePath || absolutePath.includes("\0")) {
    throw new SandboxFsError("path must be a non-empty absolute container path");
  }
  if (!posix.isAbsolute(absolutePath)) {
    throw new SandboxFsError(`path must be absolute under sandbox workspace: ${absolutePath}`);
  }
  const root = posix.resolve(workspaceRoot);
  const target = posix.resolve(absolutePath);
  if (target !== root && !target.startsWith(`${root}/`)) {
    throw new SandboxFsError(`path escapes sandbox workspace: ${absolutePath}`);
  }
  return target;
}

async function execCollect(
  sandbox: DisposableSandbox,
  file: string,
  args: readonly string[],
  options: {
    cwd: string;
    signal?: AbortSignal;
    timeout?: number;
    maxBytes: number;
    stdin?: Uint8Array;
  },
): Promise<{ exitCode: number | null; stdout: Buffer }> {
  if (options.signal?.aborted) throw new SandboxFsError("Operation aborted");
  const chunks: Buffer[] = [];
  let size = 0;
  const { exitCode } = await sandbox.execFile({
    file,
    args: [...args],
    cwd: options.cwd,
    signal: options.signal,
    timeout: options.timeout,
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
    onData: (data) => {
      if (size + data.byteLength > options.maxBytes) {
        throw new SandboxFsError(`sandbox exec output exceeded ${options.maxBytes} bytes`);
      }
      chunks.push(data);
      size += data.byteLength;
    },
  });
  return { exitCode, stdout: Buffer.concat(chunks, size) };
}

export function sh(
  sandbox: DisposableSandbox,
  script: string,
  positional: readonly string[],
  options: { cwd: string; signal?: AbortSignal; timeout?: number; maxBytes: number },
): Promise<{ exitCode: number | null; stdout: Buffer }> {
  return execCollect(sandbox, "/bin/sh", ["-c", script, "prism-sandbox-fs", ...positional], options);
}

function paginateText(buffer: Buffer, options: ReadTextOptions): ReadTextResult {
  const text = buffer.toString("utf8");
  const lines = text.split("\n");
  if (text.endsWith("\n") && lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const totalLines = lines.length;
  const startIndex = Math.max(0, options.offset - 1);
  const maxLines = options.limit ?? options.maxLines;
  let retained = 0;
  let outputLines = 0;
  const out: string[] = [];
  let truncatedBy: "lines" | "bytes" | null = null;
  let firstLineExceedsLimit = false;

  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i];
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    if (outputLines === 0 && Buffer.byteLength(line, "utf8") > options.maxBytes) {
      firstLineExceedsLimit = true;
      truncatedBy = "bytes";
      break;
    }
    if (outputLines >= maxLines) {
      truncatedBy = "lines";
      break;
    }
    if (retained + lineBytes > options.maxBytes) {
      truncatedBy = "bytes";
      break;
    }
    out.push(line);
    retained += lineBytes;
    outputLines += 1;
  }

  const hasMore = startIndex + outputLines < totalLines || truncatedBy !== null;
  return {
    content: firstLineExceedsLimit ? "" : out.join("\n"),
    startLine: options.offset,
    outputLines: firstLineExceedsLimit ? 0 : outputLines,
    hasMore,
    nextOffset: hasMore ? options.offset + (firstLineExceedsLimit ? 0 : outputLines) : undefined,
    truncatedBy,
    firstLineExceedsLimit,
    scannedBytes: buffer.byteLength,
    totalLines,
    totalBytes: buffer.byteLength,
  };
}

/** Breadth-first order with sorted names: fewer segments first, then segment by segment. */
function compareWalkOrder(a: string, b: string): number {
  const left = a.split("/");
  const right = b.split("/");
  if (left.length !== right.length) return left.length - right.length;
  for (let i = 0; i < left.length; i++) {
    const l = left[i] ?? "";
    const r = right[i] ?? "";
    if (l !== r) return l < r ? -1 : 1;
  }
  return 0;
}

function toRel(root: string, abs: string): string {
  const prefix = root.endsWith("/") ? root : `${root}/`;
  if (abs === root) return ".";
  if (abs.startsWith(prefix)) return abs.slice(prefix.length);
  return abs;
}

export function createSandboxFilesystemOperations(
  sandbox: DisposableSandbox,
  options?: SandboxFsOperationsOptions,
): {
  read: ReadOperations;
  write: WriteOperations;
  edit: EditOperations;
  applyPatch: MultiFileOperations;
  delete: DeleteOperations;
  move: MoveOperations;
} {
  return sandboxFiles(sandbox, options);
}

export function sandboxFiles(sandbox: DisposableSandbox, options?: SandboxFsOperationsOptions) {
  const workspaceRoot = normalizeWorkspaceRoot(options?.workspaceRoot);
  const maxOutputBytes = options?.maxOutputBytes ?? DEFAULT_SANDBOX_EXEC_OUTPUT_BYTES;

  /**
   * The last read probe, reused by the next call on the same path in the same event-loop turn
   * (the `read` tool's `access` → `readText`, the `edit` tool's `access` → `statFile` → `readFile`).
   * Any I/O callback or timer between them drops it, as does any write, delete or move.
   */
  let probe:
    | { readonly path: string; readonly size: number; readonly mtimeMs?: number; readonly bytes: Buffer; readonly once?: boolean }
    | undefined;
  const remember = (entry: NonNullable<typeof probe>): void => {
    probe = entry;
    setImmediate(() => {
      if (probe === entry) probe = undefined;
    });
  };
  const forget = (): void => {
    probe = undefined;
  };

  const readSized = async (path: string, maxBytes: number, signal?: AbortSignal) => {
    const { exitCode, stdout } = await sh(
      sandbox,
      SANDBOX_FS_SCRIPTS.readSized,
      [path, String(maxBytes), ...(options?.mtimes ? ["1"] : [])],
      {
        cwd: workspaceRoot,
        signal,
        maxBytes: maxBytes + 128,
      },
    );
    if (exitCode === 3) throw new SandboxFsError(`ENOENT: ${path}`);
    const nl = stdout.indexOf(10);
    const [sizeText = "", ...mtime] = stdout.subarray(0, Math.max(nl, 0)).toString("utf8").split(" ");
    const size = Number.parseInt(sizeText, 10);
    if (exitCode !== 0 || !Number.isSafeInteger(size) || size < 0) throw new SandboxFsError(`failed to read ${path}`);
    return { path, size, mtimeMs: parseMtime(mtime), bytes: stdout.subarray(nl + 1, nl + 1 + maxBytes) };
  };

  const probePath = async (absolutePath: string, bytes: number, signal?: AbortSignal) => {
    const path = assertSandboxPath(workspaceRoot, absolutePath);
    if (probe?.path === path) {
      const hit = probe;
      if (hit.once) forget();
      return hit;
    }
    const entry = await readSized(path, bytes, signal);
    remember(entry);
    return entry;
  };

  const readFile = async (absolutePath: string, opts: { maxBytes: number; signal?: AbortSignal }): Promise<Buffer> => {
    const path = assertSandboxPath(workspaceRoot, absolutePath);
    const maxBytes = Math.max(1, opts.maxBytes);
    const hit = probe?.path === path ? probe : undefined;
    // The probe answers when it holds every byte this read may return.
    if (hit !== undefined && hit.bytes.byteLength >= Math.min(hit.size, maxBytes)) {
      forget();
      return hit.bytes.subarray(0, maxBytes);
    }
    forget();
    return (await readSized(path, maxBytes, opts.signal)).bytes;
  };

  /** `read`/`edit` access: one exec that also fetches the size and the first bytes. */
  const probeAccess = async (absolutePath: string, opts?: { signal?: AbortSignal }): Promise<void> => {
    await probePath(absolutePath, SANDBOX_READ_PROBE_BYTES, opts?.signal);
  };

  /** Existence only (`move`): any file type. */
  const access = async (absolutePath: string, opts?: { signal?: AbortSignal }): Promise<void> => {
    const path = assertSandboxPath(workspaceRoot, absolutePath);
    const { exitCode } = await sh(sandbox, SANDBOX_FS_SCRIPTS.access, [path], {
      cwd: workspaceRoot,
      signal: opts?.signal,
      maxBytes: 64,
    });
    if (exitCode !== 0) throw new SandboxFsError(`ENOENT: ${path}`);
  };

  const statFile = async (absolutePath: string, opts?: { signal?: AbortSignal }): Promise<FileStat> => {
    const { size, mtimeMs } = await probePath(absolutePath, 0, opts?.signal);
    return mtimeMs === undefined ? { size } : { size, mtimeMs };
  };

  const mkdir = async (dir: string, opts?: { signal?: AbortSignal }): Promise<void> => {
    const path = assertSandboxPath(workspaceRoot, dir);
    const { exitCode } = await sh(sandbox, SANDBOX_FS_SCRIPTS.mkdir, [path], {
      cwd: workspaceRoot,
      signal: opts?.signal,
      maxBytes: 64,
    });
    if (exitCode !== 0) throw new SandboxFsError(`failed to mkdir ${path}`);
  };

  const writeFile = async (
    absolutePath: string,
    content: string | Buffer,
    opts?: { maxBytes?: number; signal?: AbortSignal; mode?: number },
  ): Promise<void> => {
    forget();
    const path = assertSandboxPath(workspaceRoot, absolutePath);
    // The tool layer bounded the content by the host's limit; a caller's `maxBytes` adds its own bound.
    const maxBytes = opts?.maxBytes ?? Number.POSITIVE_INFINITY;
    const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    if (buf.byteLength > maxBytes) {
      throw new SandboxFsError(`write exceeds ${maxBytes} byte limit`);
    }

    const tmp = assertSandboxPath(workspaceRoot, posix.join(posix.dirname(path), `.prism-write-${randomBytes(8).toString("hex")}`));
    const target = [tmp, path, workspaceRoot];
    if (opts?.mode !== undefined || options?.mtimes) target.push(opts?.mode?.toString(8) ?? "");
    if (options?.mtimes) target.push("1");
    // The commit's own stat answers the `statFile` that records this write, and no later check.
    const finish = ({ exitCode, stdout }: { exitCode: number | null; stdout: Buffer }) => {
      if (exitCode !== 0) throw new SandboxFsError(`failed to write ${path}`);
      const mtimeMs = parseMtime(stdout.toString("utf8").split(" "));
      if (mtimeMs !== undefined) remember({ path, size: buf.byteLength, mtimeMs, bytes: Buffer.alloc(0), once: true });
    };
    const run = (script: string, positional: readonly string[], stdin?: Uint8Array) =>
      execCollect(sandbox, "/bin/sh", ["-c", script, "prism-sandbox-fs", ...positional], {
        cwd: workspaceRoot,
        signal: opts?.signal,
        maxBytes: 128,
        ...(stdin !== undefined ? { stdin } : {}),
      });
    // Cleanup runs without the caller's signal: an aborted write must still remove its temp file.
    const removeTemp = () =>
      execCollect(sandbox, "/bin/sh", ["-c", SANDBOX_FS_SCRIPTS.remove, "prism-sandbox-fs", tmp], {
        cwd: workspaceRoot,
        maxBytes: 64,
      }).catch(ignore("sandbox temp file removal is best effort; the write outcome stands"));

    try {
      if (sandbox.supportsStdin === true) {
        finish(await run(SANDBOX_FS_SCRIPTS.writeTemp, target, buf));
        return;
      }
      if (buf.byteLength === 0) {
        const { exitCode } = await run(SANDBOX_FS_SCRIPTS.appendTemp, ["", tmp]);
        if (exitCode !== 0) throw new SandboxFsError(`failed to write ${path}`);
      }
      for (let offset = 0; offset < buf.byteLength; offset += WRITE_CHUNK_BYTES) {
        const b64 = buf.subarray(offset, offset + WRITE_CHUNK_BYTES).toString("base64");
        const { exitCode } = await run(SANDBOX_FS_SCRIPTS.appendTemp, [b64, tmp]);
        if (exitCode !== 0) throw new SandboxFsError(`failed to write ${path}`);
      }
      finish(await run(SANDBOX_FS_SCRIPTS.commit, target));
    } catch (error) {
      await removeTemp();
      throw error;
    }
  };

  const read: ReadOperations = {
    readFile,
    readText: async (absolutePath, options) => {
      if (options.signal?.aborted) throw new SandboxFsError("Operation aborted");
      const maxScan = options.maxScanBytes;
      const buf = await readFile(absolutePath, { maxBytes: maxScan, signal: options.signal });
      return paginateText(buf, options);
    },
    access: probeAccess,
    statFile,
  };

  const write: WriteOperations = { writeFile, mkdir, statFile };

  const edit: EditOperations = {
    readFile: async (absolutePath, opts) => {
      const maxBytes = opts.maxBytes;
      return readFile(absolutePath, { maxBytes, signal: opts.signal });
    },
    writeFile: async (absolutePath, content, opts) => writeFile(absolutePath, content, { signal: opts?.signal }),
    access: probeAccess,
    statFile,
  };

  const sandboxLstat = async (absolutePath: string, opts?: { signal?: AbortSignal }) => {
    forget();
    const path = assertSandboxPath(workspaceRoot, absolutePath);
    const [entry] = await readBatch(sandbox, workspaceRoot, [path], { maxFileBytes: -1, scanBudget: 0, signal: opts?.signal });
    if (entry === undefined || entry.kind === "missing") throw new SandboxFsError(`failed to stat ${path}`);
    const isFile = entry.kind === "oversize" || entry.kind === "file";
    return {
      isFile: () => isFile,
      isDirectory: () => entry.kind === "directory",
      isSymbolicLink: () => entry.kind === "symlink",
      size: isFile ? (entry.size ?? 0) : 0,
    };
  };

  const del: DeleteOperations = {
    lstat: sandboxLstat,
    unlink: async (absolutePath, opts) => {
      forget();
      const path = assertSandboxPath(workspaceRoot, absolutePath);
      const { exitCode } = await sh(sandbox, SANDBOX_FS_SCRIPTS.delete, [path], {
        cwd: workspaceRoot,
        signal: opts?.signal,
        maxBytes: 64,
      });
      if (exitCode !== 0) throw new SandboxFsError(`failed to delete ${path}`);
    },
    rmdir: async (absolutePath, opts) => {
      forget();
      const path = assertSandboxPath(workspaceRoot, absolutePath);
      const { exitCode } = await sh(sandbox, SANDBOX_FS_SCRIPTS.delete, [path], {
        cwd: workspaceRoot,
        signal: opts?.signal,
        maxBytes: 64,
      });
      if (exitCode !== 0) throw new SandboxFsError(`failed to delete ${path}`);
    },
    readdir: async (absolutePath, opts) => {
      const path = assertSandboxPath(workspaceRoot, absolutePath);
      const { exitCode, stdout } = await sh(sandbox, SANDBOX_FS_SCRIPTS.listdir, [path], {
        cwd: workspaceRoot,
        signal: opts?.signal,
        maxBytes: maxOutputBytes,
      });
      if (exitCode !== 0) throw new SandboxFsError(`failed to list ${path}`);
      return stdout
        .toString("utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    },
  };

  const move: MoveOperations = {
    lstat: sandboxLstat,
    rename: async (from, to, opts) => {
      forget();
      const fromPath = assertSandboxPath(workspaceRoot, from);
      const toPath = assertSandboxPath(workspaceRoot, to);
      const { exitCode } = await sh(sandbox, SANDBOX_FS_SCRIPTS.move, [fromPath, toPath], {
        cwd: workspaceRoot,
        signal: opts?.signal,
        maxBytes: 64,
      });
      if (exitCode !== 0) throw new SandboxFsError(`failed to move ${fromPath} to ${toPath}`);
    },
    unlink: async (absolutePath, opts) => {
      forget();
      const path = assertSandboxPath(workspaceRoot, absolutePath);
      const { exitCode } = await sh(sandbox, SANDBOX_FS_SCRIPTS.remove, [path], {
        cwd: workspaceRoot,
        signal: opts?.signal,
        maxBytes: 64,
      });
      if (exitCode !== 0) throw new SandboxFsError(`failed to remove ${path}`);
    },
    access,
  };

  const applyPatch: MultiFileOperations = {
    snapshot: async (absolutePath, opts) => {
      forget();
      const path = assertSandboxPath(workspaceRoot, absolutePath);
      const { exitCode, stdout } = await sh(sandbox, SANDBOX_FS_SCRIPTS.snapshot, [path, String(opts.maxBytes)], {
        cwd: workspaceRoot,
        signal: opts.signal,
        maxBytes: opts.maxBytes + 1024,
      });
      if (exitCode !== 0) throw new SandboxFsError(`failed to read ${path}`);
      if (stdout[0] === 110) return { id: stdout.subarray(2).toString("utf8") };
      const nl = stdout.indexOf(10);
      const [, link, mode = "", id = "", ...rest] = stdout.subarray(0, Math.max(nl, 0)).toString("utf8").split(" ");
      const size = Number.parseInt(rest.at(-1) ?? "", 10);
      if (!/^[0-7]{1,4}$/.test(mode) || !Number.isSafeInteger(size)) throw new SandboxFsError(`failed to read ${path}`);
      if (size > opts.maxBytes) throw new SandboxFsError(`File exceeds ${opts.maxBytes} byte limit: ${path}`);
      const bytes = stdout.subarray(nl + 1);
      if (bytes.byteLength !== size) throw new SandboxFsError(`failed to read ${path}`);
      return { id, link: link === "l", bytes, mode: Number.parseInt(mode, 8), mtimeMs: parseMtime(rest) };
    },
    writeFile,
    unlink: del.unlink,
    mkdir,
    statFile,
  };

  return { read, write, edit, applyPatch, delete: del, move, writeBytes: writeFile };
}

export function createSandboxRepositoryOperations(
  sandbox: DisposableSandbox,
  options?: SandboxRepositoryOperationsOptions,
): RepositoryOperations {
  const workspaceRoot = normalizeWorkspaceRoot(options?.workspaceRoot);
  const limits = resolveRepositoryLimits(options?.limits);
  const maxOutputBytes = options?.maxOutputBytes ?? DEFAULT_SANDBOX_EXEC_OUTPUT_BYTES;

  async function listAbsPaths(startAbs: string, maxDepth: number, signal?: AbortSignal): Promise<string[]> {
    const root = assertSandboxPath(workspaceRoot, startAbs);
    const depth = Math.min(Math.max(1, maxDepth), limits.maxDepth);
    const { stdout } = await sh(sandbox, SANDBOX_FS_SCRIPTS.find, [root, String(depth)], {
      cwd: workspaceRoot,
      signal,
      maxBytes: maxOutputBytes,
    });
    return splitPaths(stdout);
  }

  function splitPaths(stdout: Buffer): string[] {
    return stdout
      .toString("utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => assertSandboxPath(workspaceRoot, line));
  }

  /**
   * Files under `start` that contain the literal, from one `grep -rlF` exec: a superset of the files
   * the JS matcher matches. `undefined` when the image's `grep` exits with an error (status 2), or says it
   * found something (status 0) and printed nothing: that output was lost, which is not "no matches".
   */
  async function grepCandidates(
    start: string,
    spec: { query: string; caseSensitive: boolean },
    filter: { exclude: ReadonlySet<string>; includeHidden: boolean },
    signal: AbortSignal | undefined,
    timeout: number,
  ): Promise<string[] | undefined> {
    const startName = posix.basename(start);
    const args = ["-rlsF"];
    if (!spec.caseSensitive) args.push("-i");
    // Optimisation only: the JS filter below decides. Names with glob characters are not passed.
    // GNU grep tries the glob on every path suffix of `start`, and `*` matches a slash: below a dot directory
    // (`/home/u/.work/ws`) it would skip the whole tree and exit 1, as if nothing matched.
    if (!filter.includeHidden && !start.includes("/.")) args.push("--exclude-dir=.*");
    for (const name of filter.exclude) {
      if (name !== startName && !/[*?[\\]/.test(name)) args.push(`--exclude-dir=${name}`);
    }
    args.push("-e", spec.query);
    if (!spec.caseSensitive) {
      // The only non-ASCII characters whose JS lower case holds an ASCII letter (U+0130 → "i̇", U+212A → "k").
      const needle = spec.query.toLowerCase();
      if (needle.includes("i")) args.push("-e", "\u0130");
      if (needle.includes("k")) args.push("-e", "\u212a");
    }
    args.push("--", start);
    const { exitCode, stdout } = await sh(sandbox, SANDBOX_FS_SCRIPTS.grepList, args, {
      cwd: workspaceRoot,
      signal,
      timeout,
      maxBytes: maxOutputBytes,
    });
    if (exitCode !== 0 && exitCode !== 1) return undefined;
    if (exitCode === 0 && stdout.byteLength === 0) return undefined;
    return splitPaths(stdout);
  }

  /** A walk-style filter: every segment under `start` checked for hidden and excluded names, and the depth. */
  function walkVisible(start: string, absPath: string, exclude: ReadonlySet<string>, includeHidden: boolean): boolean {
    const segments = toRel(start, absPath).split("/");
    if (segments.length > limits.maxDepth) return false;
    return segments.every((name) => !exclude.has(name) && (includeHidden || !name.startsWith(".")));
  }

  return {
    async list(request): Promise<RepositoryListResult> {
      if (request.signal?.aborted) throw new SandboxFsError("Operation aborted");
      const root = assertSandboxPath(workspaceRoot, request.root);
      const start = request.path ? assertSandboxPath(workspaceRoot, posix.resolve(root, request.path)) : root;
      const maxDepth = request.maxDepth ?? limits.maxDepth;
      const maxResults = request.maxResults ?? limits.maxResults;
      const offset = request.offset ?? 0;
      const exclude = new Set(request.exclude ?? limits.exclude);
      const includeHidden = request.includeHidden === true;

      const visible = (await listAbsPaths(start, maxDepth, request.signal)).filter((absPath) => {
        const base = posix.basename(toRel(start, absPath));
        return (includeHidden || !base.startsWith(".")) && !exclude.has(base);
      });
      const entries: RepositoryListResult["entries"][number][] = [];
      let scannedEntries = 0;
      let scannedFiles = 0;
      let truncatedBy: RepositoryListResult["truncatedBy"] = null;

      // Kinds and sizes come from one header-only batch exec per 200 paths.
      walk: for (const batch of batches(visible)) {
        if (request.signal?.aborted) {
          truncatedBy = "abort";
          break;
        }
        for (const entry of await readBatch(sandbox, workspaceRoot, batch, { maxFileBytes: -1, scanBudget: 0, signal: request.signal })) {
          if (entry.kind === "missing") continue;
          scannedEntries += 1;
          if (scannedEntries > limits.maxEntries) {
            truncatedBy = "entries";
            break walk;
          }
          const rel = toRel(start, entry.path);
          if (entry.kind === "file" || entry.kind === "oversize") {
            scannedFiles += 1;
            if (scannedFiles > limits.maxFiles) {
              truncatedBy = "files";
              break walk;
            }
            entries.push({ path: rel, kind: "file", size: entry.size ?? 0 });
          } else {
            entries.push({ path: rel, kind: entry.kind === "symlink" ? "symlink" : entry.kind === "directory" ? "directory" : "other" });
          }
          if (entries.length >= offset + maxResults) {
            truncatedBy = truncatedBy ?? "results";
            break walk;
          }
        }
      }

      const sliced = entries.slice(offset, offset + maxResults);
      const truncated = truncatedBy !== null || entries.length > offset + sliced.length;
      return {
        entries: sliced,
        truncated,
        truncatedBy: truncated ? (truncatedBy ?? "results") : null,
        scannedEntries,
        scannedFiles,
        offset,
        nextOffset: truncated ? offset + sliced.length : undefined,
      };
    },

    async search(request): Promise<RepositorySearchResult> {
      if (request.signal?.aborted) throw new SandboxFsError("Operation aborted");
      const root = assertSandboxPath(workspaceRoot, request.root);
      const start = request.path ? assertSandboxPath(workspaceRoot, posix.resolve(root, request.path)) : root;
      const mode = request.mode ?? "literal";
      if (mode !== "literal") {
        throw new SandboxFsError(`unsupported search mode: ${String(mode)} (literal only)`);
      }
      const caseSensitive = request.caseSensitive === true;
      const matcher = request.matcher ?? literalMatcher(request.query, caseSensitive, limits.maxPatternBytes, limits.maxLineBytes);
      const maxMatches = request.maxMatches ?? limits.maxMatches;
      const context = Math.min(request.context ?? limits.maxContextLines, limits.maxContextLines);
      const exclude = new Set(request.exclude ?? limits.exclude);
      const includeHidden = request.includeHidden === true;
      const globMatch = request.glob !== undefined ? compileGlob(request.glob) : undefined;
      const deadlineAt = Date.now() + (request.deadlineMs ?? limits.maxTimeMs);

      const matches: RepositorySearchMatch[] = [];
      let scannedBytes = 0;
      let scannedFiles = 0;
      let scannedEntries = 0;
      let filesSkippedBinary = 0;
      let filesSkippedOversize = 0;
      let filesSkippedProtected = 0;
      let truncatedBy: RepositorySearchResult["truncatedBy"] = null;
      let fallback: RepositorySearchResult["fallback"];
      const result = (): RepositorySearchResult => ({
        matches,
        truncated: truncatedBy !== null,
        truncatedBy,
        scannedBytes,
        scannedFiles,
        scannedEntries,
        filesSkippedBinary,
        filesSkippedOversize,
        filesSkippedProtected,
        ...(fallback !== undefined ? { fallback } : {}),
      });
      const stopped = (): boolean => {
        if (request.signal?.aborted) truncatedBy = "abort";
        else if (Date.now() >= deadlineAt) truncatedBy = "time";
        return truncatedBy !== null;
      };

      // Candidates: one `grep -rlF` exec when the matcher is literal and grep's matching is a
      // superset of it; otherwise (a regex matcher, or a case-folded non-ASCII query) every file.
      const literal = request.matcher === undefined ? { query: request.query, caseSensitive } : literalMatcherSpec(request.matcher);
      const prefilter =
        literal !== undefined && !literal.query.includes("\ufffd") && (literal.caseSensitive || /^[\x00-\x7f]*$/.test(literal.query));
      let candidates: string[] | undefined;
      try {
        if (prefilter) {
          candidates = await grepCandidates(
            start,
            literal,
            { exclude, includeHidden },
            request.signal,
            Math.max(1, deadlineAt - Date.now()),
          );
          if (candidates === undefined) fallback = "no-grep";
        }
        // The start itself comes first, so a file named as the path is searched (find lists only below it).
        candidates ??= [start, ...(await listAbsPaths(start, limits.maxDepth, request.signal))];
      } catch (error) {
        if (stopped()) return result();
        throw error;
      }
      if (stopped()) return result();

      const kept: { abs: string; rel: string }[] = [];
      for (const abs of new Set(candidates)) {
        const rel = toRel(root, abs);
        if (abs !== start) {
          if (!walkVisible(start, abs, exclude, includeHidden)) continue;
          if (globMatch !== undefined && !globMatch(rel)) continue;
          if (request.skipPath?.(rel) === true) {
            filesSkippedProtected += 1;
            continue;
          }
        } else if (globMatch !== undefined && !globMatch(rel)) continue;
        kept.push({ abs, rel });
      }
      // The host walk's order: breadth first, names sorted within a directory.
      kept.sort((a, b) => compareWalkOrder(toRel(start, a.abs), toRel(start, b.abs)));
      const relOf = new Map(kept.map((entry) => [entry.abs, entry.rel]));

      search: for (const batch of batches(kept.map((entry) => entry.abs))) {
        if (stopped()) break;
        let entries: SandboxBatchEntry[];
        try {
          entries = await readBatch(sandbox, workspaceRoot, batch, {
            maxFileBytes: limits.maxFileBytes,
            scanBudget: limits.maxScanBytes - scannedBytes,
            signal: request.signal,
            timeout: Math.max(1, deadlineAt - Date.now()),
          });
        } catch (error) {
          if (stopped()) break;
          throw error;
        }
        for (const entry of entries) {
          if (entry.kind !== "file" && entry.kind !== "oversize" && entry.kind !== "scan") continue;
          scannedEntries += 1;
          scannedFiles += 1;
          if (entry.kind === "oversize") {
            filesSkippedOversize += 1;
            continue;
          }
          if (entry.kind === "scan") {
            scannedBytes = limits.maxScanBytes;
            truncatedBy = "scan";
            break search;
          }
          const buf = entry.bytes ?? Buffer.alloc(0);
          scannedBytes += buf.byteLength;
          if (isBinaryBuffer(buf.subarray(0, limits.binarySniffBytes))) {
            filesSkippedBinary += 1;
            continue;
          }
          const rel = relOf.get(entry.path) ?? toRel(root, entry.path);
          for (const match of await matcher(buf.toString("utf8"), context)) {
            if (matches.length >= maxMatches) {
              truncatedBy = "matches";
              break search;
            }
            matches.push({ path: rel, ...match });
          }
        }
      }

      // As the host search: a full match list is a truncation, and matches come sorted by path.
      if (truncatedBy === null && matches.length >= maxMatches) truncatedBy = "matches";
      matches.sort((a, b) => (a.path !== b.path ? (a.path < b.path ? -1 : 1) : a.line - b.line || a.column - b.column));
      return result();
    },

    async glob(request): Promise<RepositoryGlobResult> {
      if (request.signal?.aborted) throw new SandboxFsError("Operation aborted");
      try {
        validateGlobPattern(request.pattern, limits.maxPatternBytes, { braceExpansion: request.braceExpansion });
      } catch (error) {
        throw new SandboxFsError(error instanceof Error ? error.message : String(error));
      }
      const root = assertSandboxPath(workspaceRoot, request.root);
      const start = request.path ? assertSandboxPath(workspaceRoot, posix.resolve(root, request.path)) : root;
      const maxDepth = request.maxDepth ?? limits.maxDepth;
      const maxResults = request.maxResults ?? limits.maxResults;
      const patternMatch = compileGlob(request.pattern, request.braceExpansion !== false);
      const offset = request.offset ?? 0;
      const exclude = new Set(request.exclude ?? limits.exclude);
      const includeHidden = request.includeHidden === true;
      const deadlineAt = Date.now() + (request.deadlineMs ?? limits.maxTimeMs);

      const absPaths = await listAbsPaths(start, maxDepth, request.signal);
      const paths: string[] = [];
      let scannedEntries = 0;
      let scannedFiles = 0;
      let seen = 0;
      let truncatedBy: RepositoryGlobResult["truncatedBy"] = null;

      for (const absPath of absPaths) {
        if (Date.now() >= deadlineAt) {
          truncatedBy = "time";
          break;
        }
        if (request.signal?.aborted) {
          truncatedBy = "abort";
          break;
        }
        const rel = toRel(root, absPath);
        const base = posix.basename(rel);
        if (!includeHidden && base.startsWith(".")) continue;
        if (exclude.has(base)) continue;
        scannedEntries += 1;
        if (scannedEntries > limits.maxEntries) {
          truncatedBy = "entries";
          break;
        }
        scannedFiles += 1;
        if (scannedFiles > limits.maxFiles) {
          truncatedBy = "files";
          break;
        }
        if (!patternMatch(rel)) continue;
        if (seen < offset) {
          seen++;
          continue;
        }
        if (paths.length >= maxResults) {
          truncatedBy = "results";
          break;
        }
        paths.push(rel);
        seen++;
      }

      const truncated = truncatedBy !== null;
      return {
        paths,
        truncated,
        truncatedBy,
        scannedEntries,
        scannedFiles,
        offset,
        nextOffset: truncated ? offset + paths.length : undefined,
      };
    },
  };
}
