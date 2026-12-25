/**
 * Pending-context queue: hook `additionalContext` accumulated between assemblies and
 * delivered exactly once at the next turn boundary.
 *
 * Oversized payloads follow Codex: spill to a file and inject a pointer instead of the text. The
 * directory is private to the agent (`mkdtemp`, mode 0700) and each file is created `0600` with `wx`.
 * That spill is the only filesystem write in this package, and it is asynchronous.
 */
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ContextQueue {
  /** Queue injected text; empty/whitespace-only strings are dropped. `limitTokens` overrides the queue default. */
  add(text: string, limitTokens?: number): void;
  /** Take everything queued so far, applying each item's inline cap and spilling when over it. */
  drain(): Promise<string>;
}

/** Token estimate used for the inline cap: ~4 UTF-16 code units per token. */
export function estimateContextTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** A spill directory: `path()` gives it (creating it on first use), `dispose()` removes one this package created. */
export interface SpillDir {
  path(): Promise<string>;
  dispose(): Promise<void>;
}

/**
 * A host-named spill directory: created `0700` if missing; a symlink or a group- or world-writable directory is
 * refused (another local user could read or plant files there). Kept on dispose: the host owns it.
 */
export function hostSpillDir(dir: string): SpillDir {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink()) throw new Error(`${dir} is a symlink`);
  if (!stat.isDirectory()) throw new Error(`${dir} is not a directory`);
  if (process.platform !== "win32" && (stat.mode & 0o022) !== 0) throw new Error(`${dir} is group- or world-writable`);
  return { path: async () => dir, dispose: async () => undefined };
}

/** A private spill directory: one `mkdtemp(<tmpdir>/prism-hooks-)` on first spill, removed on dispose. */
export function privateSpillDir(): SpillDir {
  let dir: Promise<string> | undefined;
  return {
    path() {
      if (dir === undefined) {
        const made = mkdtemp(join(tmpdir(), "prism-hooks-"));
        dir = made;
        // A failed make is not cached: the next spill tries again.
        made.catch(() => {
          if (dir === made) dir = undefined;
        });
      }
      return dir;
    },
    async dispose() {
      const made = dir;
      dir = undefined;
      if (made === undefined) return;
      let path: string;
      try {
        path = await made;
      } catch {
        return; // nothing was made, so nothing to remove
      }
      await rm(path, { recursive: true, force: true });
    },
  };
}

/** `outputDir` is the spill directory (a path, or a `SpillDir` that creates it lazily). */
export function createContextQueue(limitTokens: number, outputDir: string | SpillDir): ContextQueue {
  const pending: { text: string; limit: number }[] = [];
  const dirOf = typeof outputDir === "string" ? async () => outputDir : () => outputDir.path();
  // Codex applies `additionalContextLimit` per handler, so the cap is checked per queued item.
  const spill = async (text: string): Promise<string> => {
    const file = join(await dirOf(), `hook-output-${randomUUID()}.txt`);
    await writeFile(file, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return `Hook output exceeded the inline context limit and was written to ${file}. Read that file before continuing.`;
  };
  return {
    add(text, limit) {
      const trimmed = text.trim();
      if (trimmed !== "") pending.push({ text: trimmed, limit: limit ?? limitTokens });
    },
    async drain() {
      if (pending.length === 0) return "";
      // Taken before the first await: a concurrent drain sees an empty queue, so each item is delivered once.
      const items = pending.splice(0);
      const parts: string[] = [];
      for (const item of items) {
        parts.push(item.limit === 0 || estimateContextTokens(item.text) <= item.limit ? item.text : await spill(item.text));
      }
      return parts.join("\n\n");
    },
  };
}
