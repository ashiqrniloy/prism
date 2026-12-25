/**
 * All-or-nothing writes over several files, for tools that change more than one file in a call.
 *
 * Each file is replaced atomically, but the set is not: a crash between two files leaves the first
 * one written. A failed write (or an abort) puts back the original bytes and mode of every file
 * already written. Parent directories created for an added file stay, and a deleted file that is
 * put back is a new file, no longer hard-linked; deletes run last so that few are.
 */
import { constants } from "node:fs";
import { access, lstat, mkdir, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import type { ToolExecutionContext } from "@arnilo/prism";
import { errorMessage } from "@arnilo/prism/util";
import { atomicWriteUtf8File } from "./atomic-write.js";
import { readFileBounded } from "./bounded-file.js";
import { mutate } from "./file-mutation-queue.js";
import { type FileStat, hostFileStat, statWritten } from "./read-path-set.js";

/** What is at a path. `bytes` and `mode` are absent when nothing is there. */
export interface FileSnapshot {
  /** Equal for two paths that name one file (hard links; symlinks where the backend follows them). */
  readonly id: string;
  readonly link?: boolean;
  readonly bytes?: Buffer;
  readonly mode?: number;
  readonly mtimeMs?: number;
}

/** Pluggable file operations of a multi-file tool (default: the local filesystem). */
export interface MultiFileOperations {
  /** Read a regular file with its mode; throws for a directory and over `maxBytes`. `writable` also checks write access. */
  snapshot: (absolutePath: string, options: { maxBytes: number; signal?: AbortSignal; writable?: boolean }) => Promise<FileSnapshot>;
  /** Replace or create a file atomically. An existing file keeps its mode unless `mode` is given. */
  writeFile: (absolutePath: string, content: string | Buffer, options?: { signal?: AbortSignal; mode?: number }) => Promise<void>;
  unlink: (absolutePath: string) => Promise<void>;
  mkdir: (dir: string, options?: { signal?: AbortSignal }) => Promise<void>;
  /** Used only with `staleWrites: "refuse"`, to record a file just written. */
  statFile?: (absolutePath: string, options?: { signal?: AbortSignal }) => Promise<FileStat>;
}

export const hostMultiFileOperations: MultiFileOperations = {
  async snapshot(path, { maxBytes, signal, writable }) {
    const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      throw error;
    });
    if (stat === undefined) return { id: path };
    if (stat.isSymbolicLink()) return { id: path, link: true };
    if (!stat.isFile()) throw new Error(`Not a regular file: ${path}`);
    if (stat.size > maxBytes) throw new Error(`File exceeds ${maxBytes} byte limit: ${path}`);
    if (writable) await access(path, constants.R_OK | constants.W_OK);
    return {
      id: `${stat.dev}:${stat.ino}`,
      bytes: await readFileBounded(path, maxBytes, signal),
      mode: stat.mode & 0o7777,
      mtimeMs: stat.mtimeMs,
    };
  },
  writeFile: atomicWriteUtf8File,
  unlink,
  mkdir: (dir) => mkdir(dir, { recursive: true }).then(() => {}),
  statFile: hostFileStat,
};

export interface FileChange {
  /** Absolute path, already contained; its mutation queue is held by the caller (`queueMutations`). */
  readonly path: string;
  /** The file as read under the lock; absent when the change creates it. */
  readonly before?: { readonly bytes: Buffer; readonly mode: number };
  /** The new content; absent when the change deletes the file. */
  readonly content?: string;
}

/** A failed write whose undo failed too: `paths` do not have their original content. */
export class RestoreFailedError extends Error {
  constructor(
    message: string,
    readonly paths: readonly string[],
    options: ErrorOptions,
  ) {
    super(message, options);
  }
}

/**
 * Write every change, deletes last, or none: on a failure each file already written is restored and the
 * error names the file that failed and any file that could not be restored. No path of `changes` may
 * be inside another. `written` receives the stat of each file right after its write; after a failure
 * it holds only the files that were rewritten with their original bytes.
 */
export async function writeFilesAllOrNothing(
  context: Pick<ToolExecutionContext, "signal">,
  changes: readonly FileChange[],
  ops: MultiFileOperations,
  written?: Map<string, FileStat | undefined>,
): Promise<void> {
  const writeAll = async () => {
    const started: FileChange[] = [];
    const ordered = [...changes].sort((a, b) => Number(a.content === undefined) - Number(b.content === undefined));
    for (const change of ordered) {
      try {
        if (context.signal?.aborted) throw new Error("Operation aborted");
        started.push(change);
        if (change.content === undefined) await ops.unlink(change.path);
        else {
          if (change.before === undefined) await ops.mkdir(dirname(change.path), { signal: context.signal });
          await ops.writeFile(change.path, change.content, { signal: context.signal });
          written?.set(change.path, await statWritten(ops.statFile, change.path, context.signal));
        }
      } catch (error) {
        written?.clear();
        const failures = await restoreAll(started, ops, written);
        const failed = `Writing ${change.path} failed: ${errorMessage(error)}.`;
        if (failures.size === 0) throw new Error(`${failed} Every file already written was restored.`, { cause: error });
        const reasons = [...failures].map(([path, reason]) => `${path} (${reason})`).join("; ");
        throw new RestoreFailedError(`${failed} Could not restore: ${reasons}`, [...failures.keys()], { cause: error });
      }
    }
  };
  // Nested, so each checkpoint capture sees the outcome of the whole call: a rolled-back call records nothing.
  const apply = changes.reduceRight<() => Promise<void>>(
    (next, { path, before, content }) =>
      () =>
        mutate(context, { path, before: before?.bytes, content }, next),
    writeAll,
  );
  await apply();
}

/** Undo in reverse order; returns the reason for each path that is not back to its original. */
async function restoreAll(
  started: readonly FileChange[],
  ops: MultiFileOperations,
  written: Map<string, FileStat | undefined> | undefined,
): Promise<Map<string, string>> {
  const failures = new Map<string, string>();
  for (const { path, before, content } of [...started].reverse()) {
    try {
      // The failed file may be untouched or, written in place through a hard link, half written.
      const { bytes } = await ops.snapshot(path, { maxBytes: Number.MAX_SAFE_INTEGER });
      if (before !== undefined) {
        if (bytes?.equals(before.bytes)) continue;
        await ops.writeFile(path, before.bytes, { mode: before.mode });
        written?.set(path, await statWritten(ops.statFile, path, undefined));
      } else if (bytes !== undefined) {
        if (!bytes.equals(Buffer.from(content ?? ""))) throw new Error("another program changed it");
        await ops.unlink(path);
      }
    } catch (error) {
      failures.set(path, errorMessage(error));
    }
  }
  return failures;
}
