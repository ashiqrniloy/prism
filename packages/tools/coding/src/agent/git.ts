/**
 * Structured Git operations over a typed runner.
 *
 * All invocations use file+argument arrays with `--` pathspec separation,
 * `git check-ref-format` for refs, and safe config that disables hooks,
 * external diff/textconv, pagers, and credential prompts by default.
 *
 * The operations live by family in `./git/` (`read`, `refs`, `tree`,
 * `worktree`, `commit`); this module holds the public types and the factory.
 */

import { commitOps } from "./git/commit.js";
import type { GitContext } from "./git/context.js";
import { readOps } from "./git/read.js";
import { refOps } from "./git/refs.js";
import { treeOps } from "./git/tree.js";
import { worktreeOps } from "./git/worktree.js";
import { type CreateGitRunnerOptions, createBoundGitRunner } from "./git-exec.js";
import type { GitStatusResult } from "./git-status.js";
import {
  DEFAULT_MAX_GIT_CHANGED_FILES,
  DEFAULT_MAX_GIT_DIFF_LINES,
  DEFAULT_MAX_GIT_MESSAGE_BYTES,
  DEFAULT_MAX_GIT_OUTPUT_BYTES,
  DEFAULT_MAX_GIT_PATCH_BYTES,
  DEFAULT_MAX_GIT_PATHS,
  DEFAULT_MAX_GIT_REF_BYTES,
  DEFAULT_MAX_GIT_WORKTREES,
  DEFAULT_MAX_PR_COMMITS,
  DEFAULT_MAX_PR_HANDOFF_BYTES,
  validateCodingLimit,
} from "./limits.js";
import { resolveToCwd } from "./path-utils.js";

export interface GitLimitOptions {
  readonly maxPaths?: number;
  readonly maxRefBytes?: number;
  readonly maxMessageBytes?: number;
  readonly maxOutputBytes?: number;
  readonly maxDiffLines?: number;
  readonly maxChangedFiles?: number;
  readonly maxPatchBytes?: number;
  readonly maxWorktrees?: number;
  readonly maxPrCommits?: number;
  readonly maxPrHandoffBytes?: number;
}

export interface ResolvedGitLimits {
  readonly maxPaths: number;
  readonly maxRefBytes: number;
  readonly maxMessageBytes: number;
  readonly maxOutputBytes: number;
  readonly maxDiffLines: number;
  readonly maxChangedFiles: number;
  readonly maxPatchBytes: number;
  readonly maxWorktrees: number;
  readonly maxPrCommits: number;
  readonly maxPrHandoffBytes: number;
}

export function resolveGitLimits(options?: GitLimitOptions): ResolvedGitLimits {
  return {
    maxPaths: validateCodingLimit("maxPaths", options?.maxPaths ?? DEFAULT_MAX_GIT_PATHS),
    maxRefBytes: validateCodingLimit("maxRefBytes", options?.maxRefBytes ?? DEFAULT_MAX_GIT_REF_BYTES),
    maxMessageBytes: validateCodingLimit("maxMessageBytes", options?.maxMessageBytes ?? DEFAULT_MAX_GIT_MESSAGE_BYTES),
    maxOutputBytes: validateCodingLimit("maxOutputBytes", options?.maxOutputBytes ?? DEFAULT_MAX_GIT_OUTPUT_BYTES),
    maxDiffLines: validateCodingLimit("maxDiffLines", options?.maxDiffLines ?? DEFAULT_MAX_GIT_DIFF_LINES),
    maxChangedFiles: validateCodingLimit("maxChangedFiles", options?.maxChangedFiles ?? DEFAULT_MAX_GIT_CHANGED_FILES),
    maxPatchBytes: validateCodingLimit("maxPatchBytes", options?.maxPatchBytes ?? DEFAULT_MAX_GIT_PATCH_BYTES),
    maxWorktrees: validateCodingLimit("maxWorktrees", options?.maxWorktrees ?? DEFAULT_MAX_GIT_WORKTREES),
    maxPrCommits: validateCodingLimit("maxPrCommits", options?.maxPrCommits ?? DEFAULT_MAX_PR_COMMITS),
    maxPrHandoffBytes: validateCodingLimit("maxPrHandoffBytes", options?.maxPrHandoffBytes ?? DEFAULT_MAX_PR_HANDOFF_BYTES),
  };
}

export interface ArtifactReference {
  readonly kind: "patch" | "bundle" | "diff" | "other";
  readonly uri: string;
  readonly sha256: string;
  readonly bytes: number;
}

export type ArtifactWriter = (input: {
  readonly kind: ArtifactReference["kind"];
  readonly filename: string;
  readonly bytes: Buffer;
}) => Promise<ArtifactReference>;

export interface PrHandoff {
  readonly base: string;
  readonly head: string;
  readonly commits: readonly { sha: string; subject: string }[];
  readonly changedPaths: readonly string[];
  readonly diffstat: string;
  readonly checks: readonly { name: string; exitCode: number; summary: string }[];
  readonly artifact?: ArtifactReference;
}

/** One entry from `git worktree list --porcelain -z` (plan 026 Task 3). */
export interface GitWorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
  /** Porcelain `locked` record present. */
  locked?: boolean;
  /** Lock reason text when the porcelain record carries one. */
  lockReason?: string;
}

export interface GitFingerprint {
  /** SHA-256 of the credential-free remote URL plus default branch; never the URL itself. */
  readonly remoteFingerprint: string;
  readonly defaultBranch?: string;
}

export interface GitOperations {
  status(options?: { includeIgnored?: boolean; signal?: AbortSignal }): Promise<GitStatusResult>;
  diff(options?: {
    staged?: boolean;
    /** Diff the worktree against this commit-ish instead of the index (`git diff <base>`). */
    base?: string;
    paths?: readonly string[];
    signal?: AbortSignal;
  }): Promise<{ text: string; truncated: boolean; lineCount: number; artifact?: ArtifactReference }>;
  branch(options: {
    action: "validate" | "create" | "switch" | "list" | "delete";
    name?: string;
    /** `delete` only: `-D` instead of the merged-only default `-d`. */
    force?: boolean;
    createCheckpoint?: boolean;
    signal?: AbortSignal;
  }): Promise<{ refs?: string[]; name?: string; checkpoint?: string }>;
  worktree(options: {
    action: "list" | "add" | "remove" | "lock" | "unlock";
    path?: string;
    branch?: string;
    /** `add` only: the commit-ish the new branch starts at (default `HEAD`). */
    base?: string;
    force?: boolean;
    reason?: string;
    signal?: AbortSignal;
  }): Promise<{ worktrees: readonly GitWorktreeEntry[]; path?: string }>;
  /**
   * Read-only merge probe (`merge-tree --write-tree --name-only`). Returns the merged tree oid
   * and the conflicted paths; a clean merge reports none. Never touches a ref, the index, or a
   * worktree, so a conflict leaves every tree byte-for-byte unchanged.
   */
  mergeTree(options: { into: string; from: string; signal?: AbortSignal }): Promise<{ tree: string; conflicts: readonly string[] }>;
  /**
   * Create a commit object from an existing tree (`commit-tree`). Writes one loose object and no
   * ref. The repository's configured identity is used; with none configured this fails.
   */
  commitTree(options: { tree: string; parents: readonly string[]; message: string; signal?: AbortSignal }): Promise<string>;
  /**
   * Stage every change in the worktree, including untracked files (`add -A`). Mutates the index;
   * callers that need it unchanged snapshot it first with {@link GitOperations.writeTree}.
   */
  stageAll(options?: { signal?: AbortSignal }): Promise<void>;
  /** The tree object of the current index (`write-tree`). Writes one loose object and no ref. */
  writeTree(options?: { signal?: AbortSignal }): Promise<string>;
  /** Replace the index with `tree` (`read-tree`), leaving the worktree untouched. */
  readTree(options: { tree: string; signal?: AbortSignal }): Promise<void>;
  /** Compare-and-swap a ref (`update-ref`). `expected` makes the update fail when the ref moved. */
  updateRef(options: { ref: string; to: string; expected?: string; signal?: AbortSignal }): Promise<void>;
  /**
   * Fast-forward the checked-out branch to `to` (`merge --ff-only`), updating the index and the
   * worktree so they stay consistent with HEAD. Refuses when `to` is not a descendant.
   */
  fastForward(options: { to: string; signal?: AbortSignal }): Promise<void>;
  /** Untracked, non-ignored paths (`ls-files --others --exclude-standard`), worktree-relative. */
  untrackedFiles(options?: { signal?: AbortSignal }): Promise<readonly string[]>;
  /**
   * Repository identity for durable correlation: credential-free remote
   * fingerprint plus default branch. Runs bounded read-only git queries only.
   */
  fingerprint(options?: { signal?: AbortSignal }): Promise<GitFingerprint>;
  apply(options: {
    patch: string;
    action: "check" | "apply" | "reverse";
    createCheckpoint?: boolean;
    signal?: AbortSignal;
  }): Promise<{ ok: boolean; checkpoint?: string; restored?: boolean; output: string }>;
  commit(options: {
    paths: readonly string[];
    message: string;
    createCheckpoint?: boolean;
    signal?: AbortSignal;
  }): Promise<{ sha: string; checkpoint?: string }>;
  prHandoff(options: {
    base: string;
    head?: string;
    checks?: readonly { name: string; exitCode: number; summary: string }[];
    includeBundle?: boolean;
    signal?: AbortSignal;
  }): Promise<PrHandoff>;
}

export interface CreateGitOperationsOptions extends CreateGitRunnerOptions, GitLimitOptions {
  readonly cwd: string;
  readonly artifactWriter?: ArtifactWriter;
  /** Required for `commit` when the repository has no usable identity. */
  readonly commitIdentity?: { readonly name: string; readonly email: string };
}

export async function createGitOperations(options: CreateGitOperationsOptions): Promise<GitOperations> {
  const ctx: GitContext = {
    cwd: resolveToCwd(options.cwd, process.cwd()),
    limits: resolveGitLimits(options),
    runner: await createBoundGitRunner(options),
    artifacts: options.artifactWriter,
    commitIdentity: options.commitIdentity,
  };
  return { ...readOps(ctx), ...refOps(ctx), ...treeOps(ctx), ...worktreeOps(ctx), ...commitOps(ctx) };
}

export { redactRemoteUrl } from "./git/read.js";

export type { BoundGitRunner, CreateGitRunnerOptions, GitExecRequest, GitExecResult, GitRunner } from "./git-exec.js";
export {
  createBoundGitRunner,
  GitError,
  GitUnsafeConfigError,
  runGitCli,
  SAFE_GIT_CONFIG_ARGS,
  SAFE_GIT_ENV,
  UNSAFE_GIT_CONFIG_KEYS,
} from "./git-exec.js";
export type { GitStatusBranch, GitStatusEntry, GitStatusEntryKind, GitStatusResult } from "./git-status.js";
export { parsePorcelainV2 } from "./git-status.js";
