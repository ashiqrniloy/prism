import { open, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import { MemoryValidationError } from "../errors.js";
import { LOCK_FILE } from "./layout.js";

/**
 * Write serialization for the markdown store: an in-process promise queue plus a cross-process
 * `<root>/.lock` (`open wx`). A stale lock (dead owner pid, or older than 30 s) is reclaimed.
 */

/** How long a writer waits for the store lock (`lock.timeoutMs`). */
const LOCK_TIMEOUT_MS = 5_000;
/** A lock file older than this is taken over (`lock.staleMs`). */
const LOCK_STALE_MS = 30_000;

/** The markdown store's file-lock timing; the host's values are the caps. */
export interface WriteLockOptions {
  readonly timeoutMs?: number;
  readonly staleMs?: number;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const sleep = (ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));

async function acquireFileLock(lockPath: string, timeoutMs: number, staleMs: number): Promise<() => Promise<void>> {
  const start = Date.now();
  let delay = 10;
  for (;;) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      await handle.writeFile(`${process.pid}\n`);
      return async () => {
        await handle.close();
        await rm(lockPath, { force: true });
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    try {
      const handle = await open(lockPath, "r");
      let info: Awaited<ReturnType<typeof handle.stat>>;
      let raw: string;
      try {
        info = await handle.stat();
        raw = await handle.readFile("utf8").catch(() => "");
      } finally {
        await handle.close();
      }
      const pid = Number.parseInt(raw.trim(), 10);
      if (!Number.isFinite(pid) || !isAlive(pid) || Date.now() - info.mtimeMs > staleMs) {
        await rm(lockPath, { force: true });
        continue;
      }
    } catch {
      // The lock disappeared between attempts; retry immediately.
    }
    if (Date.now() - start > timeoutMs) {
      throw new MemoryValidationError(`timed out acquiring the markdown store lock: ${lockPath}`);
    }
    await sleep(delay);
    delay = Math.min(delay * 2, 200);
  }
}

export interface WriteLock {
  run<T>(fn: () => Promise<T>): Promise<T>;
  drain(): Promise<void>;
  /**
   * Called inside `run`: keeps the file lock when the run ends, so the next run reuses it without a round trip and no
   * other process writes in between. The next run that does not call `hold` releases it. The caller bounds the hold.
   */
  hold(): void;
  /** The age after which a lock file is taken over (`lock.staleMs`). */
  readonly staleMs: number;
}

export function createWriteLock(root: string, options: WriteLockOptions = {}): WriteLock {
  const lockPath = join(root, LOCK_FILE);
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  for (const [name, value] of [
    ["timeoutMs", timeoutMs],
    ["staleMs", staleMs],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 1) throw new MemoryValidationError(`lock.${name} must be a positive integer`);
  }
  let tail: Promise<unknown> = Promise.resolve();
  /** The release of a file lock a run kept with `hold`; the next run takes it over. */
  let held: (() => Promise<void>) | undefined;
  let keep = false;
  return {
    run<T>(fn: () => Promise<T>): Promise<T> {
      const next = tail.then(async () => {
        let release = held;
        held = undefined;
        if (release === undefined) release = await acquireFileLock(lockPath, timeoutMs, staleMs);
        else {
          // A held lock is still ours: refresh its age so a waiting process does not take it as stale.
          const now = new Date();
          await utimes(lockPath, now, now).catch(() => undefined);
        }
        keep = false;
        try {
          return await fn();
        } finally {
          if (keep) held = release;
          else await release();
          keep = false;
        }
      });
      tail = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    async drain() {
      await tail;
    },
    hold() {
      keep = true;
    },
    staleMs,
  };
}
