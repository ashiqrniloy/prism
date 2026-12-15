/**
 * Pending-context queue: hook `additionalContext` accumulated between assemblies and
 * delivered exactly once at the next turn boundary.
 *
 * Oversized payloads follow Codex: spill to a file and inject a pointer instead of the text. The
 * directory is private to the agent (`mkdtemp`, mode 0700) and each file is created `0600` with `wx`.
 * That spill is the only filesystem write in this package.
 */
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ContextQueue {
  /** Queue injected text; empty/whitespace-only strings are dropped. `limitTokens` overrides the queue default. */
  add(text: string, limitTokens?: number): void;
  /** Take everything queued so far, applying each item's inline cap and spilling when over it. */
  drain(): string;
}

/** Token estimate used for the inline cap: ~4 UTF-16 code units per token. */
export function estimateContextTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** A spill directory: `path()` gives it (creating it on first use), `dispose()` removes one this package created. */
export interface SpillDir {
  path(): string;
  dispose(): void;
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
  return { path: () => dir, dispose: () => undefined };
}

/** A private spill directory: one `mkdtemp(<tmpdir>/prism-hooks-)` on first spill, removed on dispose. */
export function privateSpillDir(): SpillDir {
  let dir: string | undefined;
  return {
    path() {
      dir ??= mkdtempSync(join(tmpdir(), "prism-hooks-"));
      return dir;
    },
    dispose() {
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    },
  };
}

/** `outputDir` is the spill directory (a path, or a `SpillDir` that creates it lazily). */
export function createContextQueue(limitTokens: number, outputDir: string | SpillDir): ContextQueue {
  const pending: { text: string; limit: number }[] = [];
  const dirOf = typeof outputDir === "string" ? () => outputDir : () => outputDir.path();
  // Codex applies `additionalContextLimit` per handler, so the cap is checked per queued item.
  const spill = (text: string): string => {
    const file = join(dirOf(), `hook-output-${randomUUID()}.txt`);
    writeFileSync(file, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return `Hook output exceeded the inline context limit and was written to ${file}. Read that file before continuing.`;
  };
  return {
    add(text, limit) {
      const trimmed = text.trim();
      if (trimmed !== "") pending.push({ text: trimmed, limit: limit ?? limitTokens });
    },
    drain() {
      if (pending.length === 0) return "";
      return pending
        .splice(0)
        .map((item) => (item.limit === 0 || estimateContextTokens(item.text) <= item.limit ? item.text : spill(item.text)))
        .join("\n\n");
    },
  };
}
