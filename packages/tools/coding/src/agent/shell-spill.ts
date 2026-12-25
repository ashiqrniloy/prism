/**
 * Per-session spill directories for shell output (plan 258 Task 2).
 *
 * One directory per store, `<os.tmpdir()>/prism-coding-<random>/` (mode `0700`, made on the first
 * spill), and one subdirectory per session id under it. Both are made asynchronously: `filePath`
 * names the file at once and `ready` resolves when its directory exists. The package hands the shell tool the store as
 * its `spillDir`, offers each session's directory to `read` and `grep` as a read-only root, deletes a
 * session's directory on `session.closed` and the whole store on agent dispose. A session's files
 * beyond `maxBytesPerSession` are deleted oldest first after each kept spill.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ignore } from "@arnilo/prism/util";
import { DEFAULT_MAX_SPILL_BYTES_PER_SESSION, validateCodingLimit } from "./limits.js";

/** Where the shell tool writes spilled output; the tool only asks for paths. */
export interface ShellSpillDir {
  /**
   * A path for a new spill file of this session. Its directory exists once {@link ShellSpillDir.ready}
   * resolves (at once when `ready` is absent).
   * A `held` path (a running background process's spill file) is never deleted by `settle`; its owner deletes it.
   */
  filePath(sessionId: string | undefined, prefix: string, options?: { readonly held?: boolean }): string;
  /** Resolves when the directory of a `filePath` path exists; rejects when it cannot be made. The writer awaits it before creating the file. */
  ready?(path: string): Promise<void>;
  /** Called after a spill file is kept: delete the session's oldest files past its budget, never `keep`. Never throws. */
  settle(sessionId: string | undefined, keep: string): Promise<void>;
}

/** The package-owned store behind {@link ShellSpillDir}. */
export interface SessionSpillStore extends ShellSpillDir {
  ready(path: string): Promise<void>;
  /** The session's spill directory once it exists, else `undefined`. Never creates it. */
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

interface SessionDir {
  readonly dir: string;
  readonly ready: Promise<void>;
  exists: boolean;
  failed: boolean;
}

interface StoreDir {
  readonly path: string;
  readonly made: Promise<void>;
  failed: boolean;
}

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
  // The store directory, named at once and made once; a failed make is forgotten so the next spill retries.
  let root: StoreDir | undefined;
  // Session directories by name; `ready` settles when the directory exists, `exists` is set then.
  const made = new Map<string, SessionDir>();
  // Held spill files, by session directory: `settle` charges them but never deletes them.
  const held = new Map<string, Set<string>>();
  // Session removals in flight: `dispose` waits for them, so two recursive removals never race.
  const removing = new Set<Promise<void>>();

  const sessionDir = (sessionId: string | undefined): string | undefined => {
    const entry = made.get(sessionDirName(sessionId));
    return entry?.exists === true ? entry.dir : undefined;
  };

  const makeRoot = (): StoreDir => {
    // An unguessable name made without `recursive`: like mkdtemp, an existing entry fails the make.
    const path = join(parent, `prism-coding-${randomBytes(8).toString("hex")}`);
    const entry: StoreDir = { path, failed: false, made: mkdir(path, { mode: 0o700 }).then(() => undefined) };
    entry.made.catch(() => {
      entry.failed = true;
    });
    return entry;
  };

  const settled = (entry: SessionDir): Promise<void> =>
    entry.ready.catch(ignore("a failed spill directory make is the writer's storage error"));

  return {
    sessionDir,
    filePath(sessionId, prefix, fileOptions) {
      if (!/^[A-Za-z0-9._-]+$/.test(prefix)) throw new Error("spill prefix may contain only letters, numbers, dot, underscore, and hyphen");
      const name = sessionDirName(sessionId);
      let entry = made.get(name);
      // A failed make keeps its error for that file's `ready`; the next file tries again.
      if (entry === undefined || entry.failed) {
        if (root === undefined || root.failed) root = makeRoot();
        const dir = join(root.path, name);
        const created: SessionDir = {
          dir,
          exists: false,
          failed: false,
          ready: root.made.then(async () => {
            await mkdir(dir, { recursive: true, mode: 0o700 });
            created.exists = true;
          }),
        };
        created.ready.catch(() => {
          created.failed = true;
        });
        entry = created;
        made.set(name, entry);
      }
      const dir = entry.dir;
      const path = join(dir, `${prefix}-${randomBytes(16).toString("hex")}.log`);
      if (fileOptions?.held === true) {
        const set = held.get(dir) ?? new Set<string>();
        set.add(path);
        held.set(dir, set);
      }
      return path;
    },
    async ready(path) {
      const dir = dirname(path);
      for (const entry of made.values()) if (entry.dir === dir) return await entry.ready;
      throw new Error(`not a spill path of this store: ${path}`);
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
          const info = await stat(path).catch(ignore("a spill file removed between readdir and stat is skipped"));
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
      const entry = made.get(name);
      if (entry === undefined) return;
      made.delete(name);
      held.delete(entry.dir);
      // Remove after an in-flight make settles, so the make cannot recreate the directory behind the removal.
      const removal = settled(entry).then(() =>
        rm(entry.dir, { recursive: true, force: true }).catch(ignore("released spill directory removal is best effort")),
      );
      removing.add(removal);
      await removal;
      removing.delete(removal);
    },
    async dispose() {
      await Promise.all(removing);
      const current = root;
      root = undefined;
      const pending = [...made.values()];
      made.clear();
      await Promise.all(pending.map(settled));
      const dir =
        current === undefined
          ? undefined
          : await current.made.then(() => current.path, ignore("a store directory that was never made has nothing to remove"));
      held.clear();
      if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(ignore("spill root removal on dispose is best effort"));
    },
  };
}
