/** The clean-tree gate and stash checkpoint shared by `branch switch`, `apply` and `commit`. */
import { GitError, gitRequireOk, gitText } from "../git-exec.js";
import type { GitContext } from "./context.js";
import { gitStatus } from "./read.js";

export async function ensureCleanOrCheckpoint(
  ctx: GitContext,
  createCheckpoint: boolean | undefined,
  signal: AbortSignal | undefined,
  label: string,
  allowPaths?: ReadonlySet<string>,
): Promise<string | undefined> {
  const { runner, cwd, limits } = ctx;
  const current = await gitStatus(ctx, { signal });
  const blocking = current.entries.filter((entry) => {
    if (entry.kind === "ignored") return false;
    if (!allowPaths) return true;
    if (allowPaths.has(entry.path)) return false;
    if (entry.origPath && allowPaths.has(entry.origPath)) return false;
    return true;
  });
  if (blocking.length === 0) return undefined;
  if (!createCheckpoint) {
    throw new GitError(
      `${label} refused: worktree is dirty. Pass createCheckpoint=true to stash a bounded checkpoint first, or use a disposable worktree.`,
    );
  }
  const stashPaths = [...new Set(blocking.flatMap((entry) => (entry.origPath ? [entry.path, entry.origPath] : [entry.path])))];
  if (stashPaths.length > limits.maxPaths) {
    throw new GitError(`checkpoint paths exceed ${limits.maxPaths} entry limit`);
  }
  await gitRequireOk(
    runner,
    {
      args: ["stash", "push", "-u", "-m", "prism-git-checkpoint", "--", ...stashPaths],
      cwd,
      signal,
      maxOutputBytes: limits.maxOutputBytes,
    },
    "git stash checkpoint",
  );
  const top = await gitRequireOk(
    runner,
    { args: ["rev-parse", "-q", "--verify", "refs/stash"], cwd, signal, maxOutputBytes: 64 * 1024 },
    "git rev-parse stash",
  );
  return gitText(top).trim() || "refs/stash";
}

export async function restoreCheckpoint(ctx: GitContext, checkpoint: string | undefined, signal?: AbortSignal): Promise<boolean> {
  if (!checkpoint) return false;
  await gitRequireOk(
    ctx.runner,
    {
      args: ["stash", "pop", "--index"],
      cwd: ctx.cwd,
      signal,
      maxOutputBytes: ctx.limits.maxOutputBytes,
    },
    "git stash pop",
  );
  return true;
}
