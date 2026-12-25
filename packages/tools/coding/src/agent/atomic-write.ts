/**
 * Crash-safe UTF-8 file replacement for `write`, `edit` and rename edits.
 *
 * - A regular file is replaced by a same-directory temp file and a rename. The temp file is
 *   created `0600` and `chmod`ed to the target's permission bits (`mode & 0o7777`) just before
 *   the rename, so the mode is kept and a secret file never passes through a world-readable mode.
 *   Owner and group are not kept: a non-root process cannot `chown`.
 * - A symlink is followed: the write goes to `realpath(target)` and the link stays a link.
 *   A dangling symlink is refused. Containment is not checked here; the coding hard-deny hook
 *   has already realpathed the target and denied an outside realpath before any tool runs.
 * - A file with more than one hard link is written in place (truncate, write, `fsync`) so every
 *   link sees the new content. That path is NOT atomic: a crash mid-write leaves a partial file.
 * - A new file gets `0o666` less the process umask, as `writeFile` gives.
 *
 * Abort before the rename unlinks the temp file. Custom WriteOperations/EditOperations should
 * provide equivalent durability.
 */

import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { ignore } from "@arnilo/prism/util";

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function lstatOrUndefined(path: string): Promise<Stats | undefined> {
  try {
    return await fs.lstat(path);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("Operation aborted");
}

export async function atomicWriteUtf8File(
  targetPath: string,
  content: string | Buffer,
  options?: { signal?: AbortSignal; mode?: number },
): Promise<void> {
  const signal = options?.signal;
  let path = targetPath;
  let stats = await lstatOrUndefined(path);
  // A restore supplies the saved mode and replaces the checked entry without following a new link.
  if (stats?.isSymbolicLink() && options?.mode === undefined) {
    try {
      path = await fs.realpath(targetPath);
    } catch (error) {
      if (isNotFound(error)) throw new Error(`write target is a dangling symlink: ${targetPath}`);
      throw error;
    }
    stats = await fs.lstat(path);
  }
  throwIfAborted(signal);

  if (stats?.isFile() && stats.nlink > 1) {
    // In place so hardlink peers share the edit; not atomic (documented above).
    const handle = await fs.open(path, "r+");
    try {
      await handle.truncate(0);
      await handle.writeFile(content, { encoding: "utf-8" });
      if (options?.mode !== undefined) await handle.chmod(options.mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    return;
  }

  const tempPath = join(dirname(path), `.prism-write-${randomBytes(8).toString("hex")}`);
  try {
    // An existing target: a private temp, chmod to the kept mode before rename.
    // A new file: 0o666 so the umask applies, which is what `writeFile` gives.
    const handle = await fs.open(tempPath, "wx", stats === undefined && options?.mode === undefined ? 0o666 : 0o600);
    try {
      await handle.writeFile(content, { encoding: "utf-8" });
      const mode = options?.mode ?? stats?.mode;
      if (mode !== undefined) await handle.chmod(mode & 0o7777);
    } finally {
      await handle.close();
    }
    throwIfAborted(signal);
    await fs.rename(tempPath, path);
  } catch (error) {
    await fs.unlink(tempPath).catch(ignore("temp file cleanup after a failed write; the write error is rethrown"));
    throw error;
  }
}
