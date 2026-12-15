/**
 * Per-session spill directories for shell output (plan 258 Task 2).
 *
 * One directory per store, `<os.tmpdir()>/prism-coding-<random>/` (mode `0700`, made on the first
 * spill), and one subdirectory per session id under it. The package hands the shell tool the store as
 * its `spillDir`, offers each session's directory to `read` and `grep` as a read-only root, deletes a
 * session's directory on `session.closed` and the whole store on agent dispose. A session's files
 * beyond `maxBytesPerSession` are deleted oldest first after each kept spill.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MAX_SPILL_BYTES_PER_SESSION, validateCodingLimit } from "./limits.js";

/** Where the shell tool writes spilled output; the tool only asks for paths. */
export interface ShellSpillDir {
  /**
   * A path for a new spill file of this session; its directory exists on return. Throws when it cannot be made.
   * A `held` path (a running background process's spill file) is never deleted by `settle`; its owner deletes it.
   */
  filePath(sessionId: string | undefined, prefix: string, options?: { readonly held?: boolean }): string;
  /** Called after a spill file is kept: delete the session's oldest files past its budget, never `keep`. Never throws. */
  settle(sessionId: string | undefined, keep: string): Promise<void>;
}

/** The package-owned store behind {@link ShellSpillDir}. */
export interface SessionSpillStore extends ShellSpillDir {
  /** The session's spill directory when one was made, else `undefined`. Never creates it. */
  sessionDir(sessionId: string | undefined): string | undefined;
  /** Remove the session's directory and its files. Never throws. */
  removeSession(sessionId: string | undefined): Promise<void>;
  /** Remove the store's directory. Later spills make a new one. Never throws. */
  dispose(): Promise<void>;
}

export interface SessionSpillStoreOptions {
  /** Bytes of spill files kept per session (default {@link DEFAULT_MAX_SPILL_BYTES_PER_SESSION}). */
  readonly maxBytesPerSession?: number;
  /** Parent of the store's directory (default `os.tmpdir()`). */
  readonly parent?: string;
}

const NO_SESSION = "no-session";

/** A directory name for a session id: readable prefix plus a hash, so two ids never share one. */
function sessionDirName(sessionId: string | undefined): string {
  if (sessionId === undefined || sessionId.length === 0) return NO_SESSION;
  const readable = sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
  const hash = createHash("sha256").update(sessionId).digest("hex").slice(0, 12);
  return `${readable}-${hash}`;
}

export function createSessionSpillStore(options: SessionSpillStoreOptions = {}): SessionSpillStore {
  const budget = validateCodingLimit("maxBytesPerSession", options.maxBytesPerSession ?? DEFAULT_MAX_SPILL_BYTES_PER_SESSION);
  const parent = options.parent ?? tmpdir();
  let root: string | undefined;
  const made = new Map<string, string>();
  // Held spill files, by session directory: `settle` charges them but never deletes them.
  const held = new Map<string, Set<string>>();
  // Session removals in flight: `dispose` waits for them, so two recursive removals never race.
  const removing = new Set<Promise<void>>();

  const sessionDir = (sessionId: string | undefined): string | undefined => made.get(sessionDirName(sessionId));

  return {
    sessionDir,
    filePath(sessionId, prefix, fileOptions) {
      if (!/^[A-Za-z0-9._-]+$/.test(prefix)) throw new Error("spill prefix may contain only letters, numbers, dot, underscore, and hyphen");
      const name = sessionDirName(sessionId);
      let dir = made.get(name);
      if (dir === undefined) {
        // mkdtemp makes the directory 0700 with an unguessable name.
        root ??= mkdtempSync(join(parent, "prism-coding-"));
        dir = join(root, name);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        made.set(name, dir);
      }
      const path = join(dir, `${prefix}-${randomBytes(16).toString("hex")}.log`);
      if (fileOptions?.held === true) {
        const set = held.get(dir) ?? new Set<string>();
        set.add(path);
        held.set(dir, set);
      }
      return path;
    },
    async settle(sessionId, keep) {
      const dir = sessionDir(sessionId);
      if (dir === undefined) return;
      try {
        const files: { path: string; size: number; mtimeMs: number }[] = [];
        const keepHeld = held.get(dir) ?? new Set<string>();
        const present = new Set<string>();
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          if (!entry.isFile()) continue;
          const path = join(dir, entry.name);
          const info = await stat(path).catch(() => undefined);
          if (info !== undefined) files.push({ path, size: info.size, mtimeMs: info.mtimeMs });
          present.add(path);
        }
        // A held file its owner already deleted is no longer held.
        for (const path of keepHeld) if (!present.has(path)) keepHeld.delete(path);
        let total = files.reduce((sum, file) => sum + file.size, 0);
        files.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.path < b.path ? -1 : 1));
        for (const file of files) {
          if (total <= budget) break;
          if (file.path === keep || keepHeld.has(file.path)) continue;
          await rm(file.path, { force: true });
          total -= file.size;
        }
      } catch {
        // Budget enforcement is best effort; the directory goes with the session either way.
      }
    },
    async removeSession(sessionId) {
      const name = sessionDirName(sessionId);
      const dir = made.get(name);
      if (dir === undefined) return;
      made.delete(name);
      held.delete(dir);
      const removal = rm(dir, { recursive: true, force: true }).catch(() => undefined);
      removing.add(removal);
      await removal;
      removing.delete(removal);
    },
    async dispose() {
      await Promise.all(removing);
      const dir = root;
      root = undefined;
      made.clear();
      held.clear();
      if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}
