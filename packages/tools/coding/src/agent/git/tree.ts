/** Index and object operations: `stageAll`, `writeTree`, `readTree`, `mergeTree`, `commitTree`, `apply`. */

import { utf8ByteLength } from "@arnilo/prism/util";
import type { GitOperations } from "../git.js";
import { GitError, type GitExecResult, gitRequireOk, gitText } from "../git-exec.js";
import { ensureCleanOrCheckpoint, restoreCheckpoint } from "./checkpoint.js";
import { type GitContext, validateCommitish, validateCommitMessage, withTempFile } from "./context.js";
import { patchPaths } from "./patch-paths.js";
import { validateBranchName } from "./refs.js";

const OID = /^[0-9a-f]{40,64}$/;

async function mergeTree(
  ctx: GitContext,
  request: { into: string; from: string; signal?: AbortSignal },
): Promise<{ tree: string; conflicts: readonly string[] }> {
  const into = await validateBranchName(ctx, request.into, request.signal);
  const from = await validateBranchName(ctx, request.from, request.signal);
  const result = await ctx.runner.exec({
    args: ["merge-tree", "--write-tree", "--name-only", into, from],
    cwd: ctx.cwd,
    signal: request.signal,
    maxOutputBytes: ctx.limits.maxOutputBytes,
  });
  if (result.timedOut) throw new GitError("git merge-tree timed out", result.exitCode);
  if (result.aborted) throw new GitError("git merge-tree aborted", result.exitCode);
  // 0 = clean, 1 = conflicts (both report a tree); anything else is a usage/version failure the
  // caller maps to an unsupported-git error rather than a merge result.
  if (result.exitCode !== 0 && result.exitCode !== 1) {
    const detail = gitText(result, "stderr").trim() || gitText(result).trim() || `exit ${result.exitCode}`;
    throw new GitError(`git merge-tree failed: ${detail}`, result.exitCode);
  }
  const lines = gitText(result).split("\n");
  const tree = (lines.shift() ?? "").trim();
  if (!OID.test(tree)) throw new GitError("git merge-tree did not report a tree");
  if (result.exitCode === 0) return { tree, conflicts: [] };
  // Conflicted paths come first, then a blank line, then informational messages.
  const conflicts: string[] = [];
  for (const line of lines) {
    if (line.trim() === "") break;
    conflicts.push(line.trim());
  }
  return { tree, conflicts };
}

async function commitTree(
  ctx: GitContext,
  request: { tree: string; parents: readonly string[]; message: string; signal?: AbortSignal },
): Promise<string> {
  if (!OID.test(request.tree)) throw new GitError("commit-tree requires a tree oid");
  if (!Array.isArray(request.parents) || request.parents.length === 0) {
    throw new GitError("commit-tree requires at least one parent");
  }
  validateCommitMessage(request.message, ctx.limits);
  // The resolved identity, as `commit` uses it; without one git falls back to the repository's config.
  const identity = ctx.commitIdentity;
  const args = identity !== undefined ? ["-c", `user.name=${identity.name}`, "-c", `user.email=${identity.email}`] : [];
  args.push("commit-tree", request.tree);
  for (const parent of request.parents) {
    args.push("-p", await validateBranchName(ctx, parent, request.signal));
  }
  args.push("-m", request.message);
  const result = await gitRequireOk(
    ctx.runner,
    { args, cwd: ctx.cwd, signal: request.signal, maxOutputBytes: 64 * 1024 },
    "git commit-tree",
  );
  const sha = gitText(result).trim();
  if (!OID.test(sha)) throw new GitError("git commit-tree did not report a commit");
  return sha;
}

async function stageAll(ctx: GitContext, options?: { signal?: AbortSignal }): Promise<void> {
  await gitRequireOk(
    ctx.runner,
    { args: ["add", "-A"], cwd: ctx.cwd, signal: options?.signal, maxOutputBytes: ctx.limits.maxOutputBytes },
    "git add -A",
  );
}

async function writeTree(ctx: GitContext, options?: { signal?: AbortSignal }): Promise<string> {
  const result = await gitRequireOk(
    ctx.runner,
    { args: ["write-tree"], cwd: ctx.cwd, signal: options?.signal, maxOutputBytes: 64 * 1024 },
    "git write-tree",
  );
  const tree = gitText(result).trim();
  if (!OID.test(tree)) throw new GitError("git write-tree did not report a tree");
  return tree;
}

async function readTree(ctx: GitContext, request: { tree: string; signal?: AbortSignal }): Promise<void> {
  await gitRequireOk(
    ctx.runner,
    { args: ["read-tree", validateCommitish(request.tree, ctx.limits)], cwd: ctx.cwd, signal: request.signal, maxOutputBytes: 64 * 1024 },
    "git read-tree",
  );
}

function appendRestoreNote(output: string, note: string | undefined): string {
  return note ? `${output}\n${note}` : output;
}

/**
 * Undo a failed apply/reverse. With a checkpoint, pop it. Without one,
 * `git apply` is atomic, so there is normally nothing to undo; as a guard
 * (hooks and filters run by git) restore only the worktree paths the patch
 * names, from the index. A failure or a skipped path is reported.
 */
async function restoreAfterFailure(
  ctx: GitContext,
  checkpoint: string | undefined,
  patch: string | undefined,
  signal: AbortSignal | undefined,
): Promise<{ restored: boolean; note?: string }> {
  const { runner, cwd, limits } = ctx;
  if (checkpoint) {
    try {
      return { restored: await restoreCheckpoint(ctx, checkpoint, signal) };
    } catch (error) {
      return { restored: false, note: `checkpoint restore failed: ${(error as Error).message}` };
    }
  }
  if (patch === undefined) return { restored: false };
  const { paths, rejected } = patchPaths(patch);
  const skipped = rejected > 0 ? `restore skipped ${rejected} patch path(s) outside the worktree` : undefined;
  if (paths.length === 0) return { restored: false, note: skipped };
  if (paths.length > limits.maxPaths) {
    return { restored: false, note: `restore skipped: patch names more than ${limits.maxPaths} paths` };
  }
  // `top,literal` magic: worktree-relative and never a glob, so a path like `*` stays one file.
  const pathspecs = paths.map((path) => `:(top,literal)${path}`);
  let result: GitExecResult;
  try {
    // `checkout` refuses a pathspec git does not track (a file the patch creates): restore tracked ones only.
    const listed = await runner.exec({
      args: ["ls-files", "-z", "--full-name", "--", ...pathspecs],
      cwd,
      signal,
      maxOutputBytes: limits.maxOutputBytes,
    });
    if (listed.exitCode !== 0) {
      result = listed;
    } else {
      const tracked = gitText(listed)
        .split("\0")
        .filter((path) => path.length > 0);
      if (tracked.length === 0) return { restored: false, note: skipped };
      result = await runner.exec({
        args: ["checkout", "--", ...tracked.map((path) => `:(top,literal)${path}`)],
        cwd,
        signal,
        maxOutputBytes: limits.maxOutputBytes,
      });
    }
  } catch (error) {
    return { restored: false, note: `restore failed: ${(error as Error).message}` };
  }
  if (result.exitCode !== 0) {
    const stderr = (gitText(result, "stderr") || gitText(result)).trim();
    return { restored: false, note: `restore failed: ${stderr || `exit ${result.exitCode}`}` };
  }
  return { restored: skipped === undefined, note: skipped };
}

async function apply(
  ctx: GitContext,
  request: { patch: string; action: "check" | "apply" | "reverse"; createCheckpoint?: boolean; signal?: AbortSignal },
): Promise<{ ok: boolean; checkpoint?: string; restored?: boolean; output: string }> {
  const { runner, cwd, limits } = ctx;
  if (typeof request.patch !== "string") throw new GitError("patch must be a string");
  const patchBytes = utf8ByteLength(request.patch);
  if (patchBytes < 1) throw new GitError("patch must be non-empty");
  if (patchBytes > limits.maxPatchBytes) {
    throw new GitError(`patch exceeds ${limits.maxPatchBytes} byte limit`);
  }

  const runApply = async (args: string[], filePath: string): Promise<GitExecResult> =>
    runner.exec({
      args: [...args, "--", filePath],
      cwd,
      signal: request.signal,
      maxOutputBytes: limits.maxOutputBytes,
    });

  return await withTempFile("prism-git-patch-", request.patch, async (filePath) => {
    if (request.action === "check") {
      const result = await runApply(["apply", "--check"], filePath);
      const output = (gitText(result, "stderr") || gitText(result)).trim();
      if (result.exitCode !== 0) {
        return { ok: false, output: output || `exit ${result.exitCode}` };
      }
      return { ok: true, output: output || "patch applies cleanly" };
    }

    // `reverse` rewrites tracked files exactly like `apply`, so both pass the clean-tree gate.
    const checkpoint = await ensureCleanOrCheckpoint(ctx, request.createCheckpoint, request.signal, `git apply ${request.action}`);

    // Always check first for apply/reverse.
    const checkArgs = request.action === "reverse" ? ["apply", "--reverse", "--check"] : ["apply", "--check"];
    const check = await runApply(checkArgs, filePath);
    if (check.exitCode !== 0) {
      const output = (gitText(check, "stderr") || gitText(check)).trim();
      const restore = await restoreAfterFailure(ctx, checkpoint, undefined, request.signal);
      return {
        ok: false,
        checkpoint,
        restored: restore.restored,
        output: appendRestoreNote(output || "patch check failed", restore.note),
      };
    }

    const applyArgs = request.action === "reverse" ? ["apply", "--reverse"] : ["apply"];
    const result = await runApply(applyArgs, filePath);
    if (result.exitCode !== 0) {
      const output = (gitText(result, "stderr") || gitText(result)).trim();
      // Without a checkpoint, restore only the patch's own paths: never a repo-wide reset.
      const restore = await restoreAfterFailure(ctx, checkpoint, request.patch, request.signal);
      return {
        ok: false,
        checkpoint,
        restored: restore.restored,
        output: appendRestoreNote(output || `apply failed with exit ${result.exitCode}`, restore.note),
      };
    }
    return {
      ok: true,
      checkpoint,
      output: (gitText(result, "stderr") || gitText(result) || "patch applied").trim(),
    };
  });
}

export function treeOps(
  ctx: GitContext,
): Pick<GitOperations, "stageAll" | "writeTree" | "readTree" | "mergeTree" | "commitTree" | "apply"> {
  return {
    stageAll: (options) => stageAll(ctx, options),
    writeTree: (options) => writeTree(ctx, options),
    readTree: (request) => readTree(ctx, request),
    mergeTree: (request) => mergeTree(ctx, request),
    commitTree: (request) => commitTree(ctx, request),
    apply: (request) => apply(ctx, request),
  };
}
