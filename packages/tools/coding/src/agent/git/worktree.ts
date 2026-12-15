/** `git worktree` operations: list, add, remove, lock, unlock. */
import type { GitOperations, GitWorktreeEntry } from "../git.js";
import { GitError, gitRequireOk, gitText } from "../git-exec.js";
import { type GitContext, validateCommitish } from "./context.js";
import { validateBranchName } from "./refs.js";

type WorktreeResult = { worktrees: readonly GitWorktreeEntry[]; path?: string };

async function listWorktrees(ctx: GitContext, signal: AbortSignal | undefined): Promise<WorktreeResult> {
  const { runner, cwd, limits } = ctx;
  const result = await gitRequireOk(
    runner,
    {
      args: ["worktree", "list", "--porcelain", "-z"],
      cwd,
      signal,
      maxOutputBytes: limits.maxOutputBytes,
    },
    "git worktree list",
  );
  const records = gitText(result).split("\0").filter(Boolean);
  const worktrees: GitWorktreeEntry[] = [];
  let current: GitWorktreeEntry | undefined;
  for (const record of records) {
    if (record.startsWith("worktree ")) {
      if (current) worktrees.push(current);
      current = { path: record.slice("worktree ".length) };
    } else if (current && record.startsWith("HEAD ")) {
      current.head = record.slice("HEAD ".length);
    } else if (current && record.startsWith("branch ")) {
      current.branch = record.slice("branch ".length);
    } else if (current && record.startsWith("locked")) {
      current.locked = true;
      const reason = record.slice("locked".length).trim();
      if (reason) current.lockReason = reason;
    }
  }
  if (current) worktrees.push(current);
  if (worktrees.length > limits.maxWorktrees) {
    return { worktrees: worktrees.slice(0, limits.maxWorktrees) };
  }
  return { worktrees };
}

async function worktree(
  ctx: GitContext,
  request: {
    action: "list" | "add" | "remove" | "lock" | "unlock";
    path?: string;
    branch?: string;
    base?: string;
    force?: boolean;
    reason?: string;
    signal?: AbortSignal;
  },
): Promise<WorktreeResult> {
  const { runner, cwd, limits } = ctx;
  if (request.action === "list") return listWorktrees(ctx, request.signal);

  if (request.action === "lock" || request.action === "unlock") {
    if (!request.path) throw new GitError("worktree path is required");
    if (request.path.includes("\0") || request.path.startsWith("-")) {
      throw new GitError("worktree path must not start with '-' or contain NUL");
    }
    const args = ["worktree", request.action];
    if (request.action === "lock" && request.reason) {
      if (request.reason.includes("\0") || Buffer.byteLength(request.reason, "utf8") > 1024) {
        throw new GitError("worktree lock reason must be bounded and NUL-free");
      }
      args.push("--reason", request.reason);
    }
    args.push("--", request.path);
    await gitRequireOk(
      runner,
      { args, cwd, signal: request.signal, maxOutputBytes: limits.maxOutputBytes },
      `git worktree ${request.action}`,
    );
    return { worktrees: (await listWorktrees(ctx, request.signal)).worktrees, path: request.path };
  }

  if (request.action === "add") {
    const existing = await listWorktrees(ctx, request.signal);
    if (existing.worktrees.length >= limits.maxWorktrees) {
      throw new GitError(`worktree count would exceed ${limits.maxWorktrees} limit`);
    }
    if (!request.path) throw new GitError("worktree path is required");
    if (request.path.includes("\0") || request.path.startsWith("-")) {
      throw new GitError("worktree path must not start with '-' or contain NUL");
    }
    const args = ["worktree", "add"];
    if (request.branch) {
      const branchName = await validateBranchName(ctx, request.branch, request.signal);
      args.push("-b", branchName);
    }
    args.push("--", request.path);
    if (request.base !== undefined) {
      args.push(validateCommitish(request.base, limits));
    }
    await gitRequireOk(runner, { args, cwd, signal: request.signal, maxOutputBytes: limits.maxOutputBytes }, "git worktree add");
    return { worktrees: (await listWorktrees(ctx, request.signal)).worktrees, path: request.path };
  }

  // remove
  if (!request.path) throw new GitError("worktree path is required");
  const args = ["worktree", "remove"];
  if (request.force) args.push("--force");
  args.push("--", request.path);
  await gitRequireOk(runner, { args, cwd, signal: request.signal, maxOutputBytes: limits.maxOutputBytes }, "git worktree remove");
  return { worktrees: (await listWorktrees(ctx, request.signal)).worktrees, path: request.path };
}

export function worktreeOps(ctx: GitContext): Pick<GitOperations, "worktree"> {
  return { worktree: (request) => worktree(ctx, request) };
}
