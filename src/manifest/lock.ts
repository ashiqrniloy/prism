import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ignore } from "../util/ignore.js";
import { delay } from "../util/time.js";
import { ManifestError } from "./errors.js";
import type { ScopeDirs } from "./store.js";

/** Default maximum time a manifest writer waits for the scope lock before failing with `lock_held`. */
export const DEFAULT_LOCK_WAIT_MS = 30_000;

/** Minimum age before an unreadable/empty lock file is treated as a crashed mid-write and reaped. */
const CORRUPT_GRACE_MS = 1_000;
/** Minimum age before a stale reap sentinel itself is cleared. */
const REAP_STALE_MS = 5_000;

export interface ScopeLockRecord {
  readonly pid: number;
  readonly startedAt: string;
  readonly token?: string;
}

export interface ScopeLockOptions {
  /** How long to wait for another writer's lock before failing with `lock_held`. Default 30,000 ms. */
  readonly lockWaitMs?: number;
  /** Test seam: determines whether a lock holder PID is still alive. Default `process.kill(pid, 0)`. */
  readonly isPidAlive?: (pid: number) => boolean;
}

/** Checks whether `pid` currently refers to a live OS process. */
export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists under another user; ESRCH means no such process.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readLockRecord(lockPath: string): Promise<{ readonly record?: ScopeLockRecord; readonly exists: boolean }> {
  let raw: string;
  try {
    raw = await readFile(lockPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false };
    throw error;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0 && typeof parsed.startedAt === "string") {
      return {
        exists: true,
        record: {
          pid: parsed.pid,
          startedAt: parsed.startedAt,
          ...(typeof parsed.token === "string" ? { token: parsed.token } : {}),
        },
      };
    }
  } catch {
    // A concurrent creator may have opened `.lock` with wx and not finished flushing its JSON yet.
  }
  return { exists: true };
}

async function isCorruptAndOld(lockPath: string): Promise<boolean> {
  try {
    const info = await stat(lockPath);
    return Date.now() - info.mtimeMs >= CORRUPT_GRACE_MS;
  } catch {
    // Lock disappeared between read and stat; caller retries acquisition.
    return false;
  }
}

/**
 * Serializes stale-lock removal behind a short-lived `.lock.reap` sentinel so two contenders never
 * delete a fresh lock that one of them just acquired after the other checked the dead PID.
 */
async function tryReapStaleLock(lockPath: string, reapPath: string, isPidAlive: (pid: number) => boolean): Promise<boolean> {
  try {
    await writeFile(reapPath, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`, {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    try {
      const info = await stat(reapPath);
      if (Date.now() - info.mtimeMs >= REAP_STALE_MS) {
        await rm(reapPath, { force: true });
      }
    } catch {
      // Reap sentinel disappeared while checking age; another contender finished reaping.
    }
    return false;
  }

  try {
    const state = await readLockRecord(lockPath);
    if (!state.exists) return true;
    if (state.record !== undefined) {
      if (isPidAlive(state.record.pid)) return false;
      await rm(lockPath, { force: true });
      return true;
    }
    if (await isCorruptAndOld(lockPath)) {
      await rm(lockPath, { force: true });
      return true;
    }
    return false;
  } finally {
    await rm(reapPath, { force: true }).catch(ignore("reap sentinel cleanup is best effort"));
  }
}

/**
 * Holds an exclusive lock file (`<base>/.lock`, created with `wx` and carrying PID + start time)
 * across a manifest writer's read-modify-write. Waits up to `lockWaitMs` (default 30,000 ms),
 * taking over a lock whose holder PID is no longer alive, and fails with `ManifestError("lock_held")`
 * naming the holder PID if the lock does not clear in time.
 */
export async function withScopeLock<T>(dirs: ScopeDirs, fn: () => Promise<T>, options: ScopeLockOptions = {}): Promise<T> {
  const waitMs =
    options.lockWaitMs !== undefined && Number.isFinite(options.lockWaitMs) && options.lockWaitMs >= 0
      ? options.lockWaitMs
      : DEFAULT_LOCK_WAIT_MS;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  await mkdir(dirs.base, { recursive: true, mode: 0o700 });
  const lockPath = join(dirs.base, ".lock");
  const reapPath = join(dirs.base, ".lock.reap");
  const token = randomBytes(8).toString("hex");
  const payload = `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), token })}\n`;
  const deadline = Date.now() + waitMs;

  let attempt = 0;
  for (;;) {
    try {
      await writeFile(lockPath, payload, { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    const state = await readLockRecord(lockPath);
    if (!state.exists) continue;

    if (state.record !== undefined && !isPidAlive(state.record.pid)) {
      if (await tryReapStaleLock(lockPath, reapPath, isPidAlive)) continue;
    } else if (state.record === undefined && (await isCorruptAndOld(lockPath))) {
      if (await tryReapStaleLock(lockPath, reapPath, isPidAlive)) continue;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const holder = state.record?.pid;
      const who = holder !== undefined ? ` by pid ${holder}` : "";
      throw new ManifestError("lock_held", `Manifest ${dirs.scope} scope lock (${lockPath}) is held${who}; waited ${waitMs}ms.`, {
        scope: dirs.scope,
        path: lockPath,
      });
    }

    const step = Math.min(remaining, Math.min(100, 15 + attempt * 10));
    attempt += 1;
    await delay(step);
  }

  try {
    return await fn();
  } finally {
    const current = await readLockRecord(lockPath).catch(ignore("reading lock before release is best effort"));
    if (current?.exists && current.record?.token === token) {
      await rm(lockPath, { force: true }).catch(ignore("releasing scope lock file is best effort"));
    }
  }
}
