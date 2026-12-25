/** Repository path family (0.2.5 plan 025 Task 1 split).
 * Moved verbatim from repository.ts; public surface unchanged behind the barrel. */

import type { Dirent } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { containCodingPath, expandCodingPath } from "../../paths.js";
import { DEFAULT_BINARY_SNIFF_BYTES } from "../limits.js";
import type { RepoEntryKind } from "./types.js";
import { RepositoryError } from "./types.js";

export function toRepoRelative(root: string, absolutePath: string): string {
  const rel = relative(root, absolutePath);
  if (rel === "") return ".";
  return rel.split(sep).join("/");
}

export function isPathInsideRoot(root: string, target: string): boolean {
  const from = resolve(root);
  const to = resolve(target);
  if (to === from) return true;
  const rel = relative(from, to);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Resolve a list/search start path under the workspace root through the kernel resolver (plan 253
 * Task 4): the returned `absolute` is the realpath to walk, and a link that leaves the root fails
 * closed. A missing start path is allowed, so listing it fails later with a clear error.
 */
export async function resolveRepoPath(
  root: string,
  inputPath: string | undefined,
): Promise<{
  absolute: string;
  relative: string;
  rootReal: string;
}> {
  const rootResolved = resolve(root);
  const rootResult = await containCodingPath(rootResolved, [rootResolved], "follow");
  if (!rootResult.ok) throw new RepositoryError(`workspace root is missing or unreadable: ${rootResolved}`);
  const rootReal = rootResult.root;

  if (!inputPath || inputPath === "." || inputPath === "./") {
    return { absolute: rootReal, relative: ".", rootReal };
  }

  const result = await containCodingPath(await expandCodingPath("glob", inputPath, rootReal, false), [rootResolved], "follow");
  if (!result.ok) {
    if (result.reason === "root_unresolvable") throw new RepositoryError(`workspace root is missing or unreadable: ${rootResolved}`);
    throw new RepositoryError(`path escapes workspace root: ${inputPath}`);
  }
  return { absolute: result.path, relative: toRepoRelative(rootReal, result.path), rootReal };
}

/**
 * For a backend that does not honor `skipPath` (its result has no `filesSkippedProtected`): drop the
 * skipped paths from its result after the fact, keeping a file named directly as the start path.
 * Returns the paths kept and how many distinct paths were dropped.
 */
export function filterSkippedPaths<T>(
  items: readonly T[],
  pathOf: (item: T) => string,
  skipPath: (relativePath: string) => boolean,
  startPath: string,
): { readonly kept: T[]; readonly skipped: number } {
  const dropped = new Set<string>();
  const kept: T[] = [];
  for (const item of items) {
    const path = pathOf(item);
    if (path !== startPath && skipPath(path)) dropped.add(path);
    else kept.push(item);
  }
  return { kept, skipped: dropped.size };
}

export function shouldSkipName(name: string, includeHidden: boolean, exclude: ReadonlySet<string>): boolean {
  if (name === "." || name === "..") return true;
  if (exclude.has(name)) return true;
  if (!includeHidden && name.startsWith(".")) return true;
  return false;
}

export function kindFromDirent(dirent: Dirent): RepoEntryKind {
  if (dirent.isSymbolicLink()) return "symlink";
  if (dirent.isDirectory()) return "directory";
  if (dirent.isFile()) return "file";
  return "other";
}

export function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new RepositoryError("Operation aborted");
}

export function assertDeadline(deadlineAt: number | undefined): void {
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
    throw new RepositoryError("Repository operation exceeded time limit");
  }
}

export function isBinaryBuffer(buffer: Buffer): boolean {
  const length = Math.min(buffer.length, DEFAULT_BINARY_SNIFF_BYTES);
  for (let i = 0; i < length; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}
