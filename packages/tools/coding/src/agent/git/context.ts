/**
 * Shared state and helpers for the git operation families (`read`, `refs`,
 * `tree`, `worktree`, `commit`). Every family runs through the one bound
 * runner, so the preflight and safe config in `git-exec.ts` apply to all.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactWriter, ResolvedGitLimits } from "../git.js";
import { type BoundGitRunner, GitError } from "../git-exec.js";

export interface GitContext {
  readonly cwd: string;
  readonly limits: ResolvedGitLimits;
  readonly runner: BoundGitRunner;
  readonly artifacts?: ArtifactWriter;
  readonly commitIdentity?: { readonly name: string; readonly email: string };
}

export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * Validate a commit-ish (`HEAD`, a ref, an oid, `HEAD~1`) for use as a git argument. A leading
 * `-` is refused so the value can never be read as an option, and NUL/newlines are refused.
 */
export function validateCommitish(value: string, limits: ResolvedGitLimits): string {
  if (typeof value !== "string" || value.length === 0) throw new GitError("commit-ish is required");
  if (byteLength(value) > limits.maxRefBytes) throw new GitError(`commit-ish exceeds ${limits.maxRefBytes} byte limit`);
  if (value.startsWith("-") || value.includes("\0") || value.includes("\n") || value.includes("\r")) {
    throw new GitError("commit-ish must not start with '-' or contain NUL/newlines");
  }
  return value;
}

export function validatePaths(paths: readonly string[], limits: ResolvedGitLimits): string[] {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new GitError("paths must be a non-empty array");
  }
  if (paths.length > limits.maxPaths) {
    throw new GitError(`paths exceed ${limits.maxPaths} entry limit`);
  }
  const out: string[] = [];
  for (const path of paths) {
    if (typeof path !== "string" || path.length === 0) {
      throw new GitError("each path must be a non-empty string");
    }
    if (path.includes("\0")) throw new GitError("path must not contain NUL");
    // Keep leading-dash paths as data; always pass after `--`.
    out.push(path);
  }
  return out;
}

export function validateCommitMessage(message: string, limits: ResolvedGitLimits): void {
  if (typeof message !== "string" || message.trim().length === 0) {
    throw new GitError("commit message is required");
  }
  if (byteLength(message) > limits.maxMessageBytes) {
    throw new GitError(`commit message exceeds ${limits.maxMessageBytes} byte limit`);
  }
}

export function truncateLines(text: string, maxLines: number): { text: string; truncated: boolean; lineCount: number } {
  if (text.length === 0) return { text: "", truncated: false, lineCount: 0 };
  const endsWithNewline = text.endsWith("\n");
  const lines = text.split("\n");
  if (endsWithNewline) lines.pop();
  const lineCount = lines.length;
  if (lineCount <= maxLines) return { text, truncated: false, lineCount };
  const kept = `${lines.slice(0, maxLines).join("\n")}\n`;
  return { text: kept, truncated: true, lineCount };
}

export async function withTempFile<T>(prefix: string, contents: string | Buffer, fn: (path: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const filePath = join(dir, "payload");
  try {
    await writeFile(filePath, contents, { mode: 0o600 });
    return await fn(filePath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
