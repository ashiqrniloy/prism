import { randomBytes } from "node:crypto";
// `fs.fsyncSync` is called through the default export so a test can spy on it.
import fs, {
  chmodSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { CredentialStoreError } from "./errors.js";
import { DEFAULT_FILE_MODE, DEFAULT_LOCK_TIMEOUT_MS, LOCK_STALE_MS } from "./types.js";

function assertRestrictiveMode(mode: number, path: string): void {
  if (process.platform === "win32") return;
  const perms = mode & 0o777;
  if ((perms & 0o077) !== 0) {
    throw new Error(`Credential file permissions are too permissive: ${path} (fix: chmod 600 ${path})`);
  }
}

export function assertCredentialFileMode(mode: number): void {
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) throw new RangeError("fileMode must be an integer between 0 and 0o777");
  assertRestrictiveMode(mode, "configured file mode");
}

/**
 * Writes `data` to a temporary file, fsyncs it, renames it over `path`, then fsyncs the directory
 * (POSIX), so a crash after the call returns leaves the new file on disk, never an empty one.
 */
export function atomicWriteFile(path: string, data: Buffer, mode = DEFAULT_FILE_MODE): void {
  assertCredentialFileMode(mode);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(path)}.${randomBytes(16).toString("hex")}.tmp`);
  try {
    const fd = openSync(tmp, "wx", mode);
    try {
      let offset = 0;
      while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset);
      fs.fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (process.platform !== "win32") chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      /* nothing published */
    }
    throw error;
  }
  syncDirectory(dir);
}

/** Codes a file system answers when it cannot fsync a directory; the rename has landed either way. */
const DIRECTORY_SYNC_UNSUPPORTED = new Set(["EINVAL", "ENOTSUP", "EISDIR", "EPERM"]);

/** fsync a directory so a rename in it is durable. Windows cannot open a directory; skipped there. */
function syncDirectory(dir: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } catch (error) {
    if (!DIRECTORY_SYNC_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
  } finally {
    closeSync(fd);
  }
}

export function readFileIfExists(path: string, maxBytes: number): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    assertRestrictiveMode(stat.mode, path);
    if (!Number.isSafeInteger(stat.size) || stat.size > maxBytes) throw new RangeError(`Credential file exceeds ${maxBytes} byte limit`);
    const buffer = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const bytesRead = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

export function removeFileIfExists(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function assertRestrictiveFileMode(path: string): void {
  assertRestrictiveMode(statSync(path).mode, path);
}

/**
 * The identity of a credential file's current contents: device, inode, size, and `mtimeMs`.
 * An atomic rename by another writer changes the inode, so a handle compares stamps to know when to
 * reload. `undefined` when the file does not exist.
 */
export function fileStamp(path: string): string | undefined {
  try {
    const stat = statSync(path);
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** `lockTimeoutMs`: a non-negative safe integer; the host's value is the cap. */
export function resolveLockTimeoutMs(value: number | undefined): number {
  const timeout = value ?? DEFAULT_LOCK_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 0) throw new RangeError("lockTimeoutMs must be a non-negative safe integer");
  return timeout;
}

const LOCK_POLL_MS = 10;

/** One attempt to take `<path>.lock`: exclusive create, `0600`, holding the pid and the time. */
function tryAcquire(lockPath: string): boolean {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, time: new Date().toISOString() }), { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  // A lock older than LOCK_STALE_MS was left by a writer that died: replace it.
  try {
    if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) removeFileIfExists(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return false;
}

function busy(path: string, timeoutMs: number): CredentialStoreError {
  return new CredentialStoreError(
    "credential_store_busy",
    `Credential store ${path} is locked by another writer; gave up after ${timeoutMs} ms (lockTimeoutMs)`,
  );
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Runs `fn` holding the exclusive lock file `<path>.lock`. Waiting is bounded by `timeoutMs`; past
 * it the call fails with `credential_store_busy` and `fn` never runs. The lock is released whether
 * `fn` resolves or throws.
 */
export async function withFileLock<T>(path: string, timeoutMs: number, fn: () => T | Promise<T>): Promise<T> {
  const lockPath = `${path}.lock`;
  const deadline = Date.now() + timeoutMs;
  while (!tryAcquire(lockPath)) {
    if (Date.now() >= deadline) throw busy(path, timeoutMs);
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
  }
  try {
    return await fn();
  } finally {
    removeFileIfExists(lockPath);
  }
}

/** `withFileLock` for the synchronous file store: waits with a bounded synchronous sleep. */
export function withFileLockSync<T>(path: string, timeoutMs: number, fn: () => T): T {
  const lockPath = `${path}.lock`;
  const deadline = Date.now() + timeoutMs;
  while (!tryAcquire(lockPath)) {
    if (Date.now() >= deadline) throw busy(path, timeoutMs);
    sleepSync(LOCK_POLL_MS);
  }
  try {
    return fn();
  } finally {
    removeFileIfExists(lockPath);
  }
}
