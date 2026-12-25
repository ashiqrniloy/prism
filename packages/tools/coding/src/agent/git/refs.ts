/** Ref operations and validators: `branch`, `updateRef`, `fastForward`, `validateRef`, `validateBranchName`. */

import { utf8ByteLength } from "@arnilo/prism/util";
import type { GitOperations } from "../git.js";
import { GitError, gitRequireOk, gitText } from "../git-exec.js";
import { runRestores, withRestoreFailure } from "../restore-failure.js";
import { ensureCleanOrCheckpoint, restoreCheckpoint } from "./checkpoint.js";
import { type GitContext } from "./context.js";

export async function validateBranchName(ctx: GitContext, name: string, signal?: AbortSignal): Promise<string> {
  const { limits } = ctx;
  if (typeof name !== "string" || name.length === 0) throw new GitError("branch name is required");
  if (utf8ByteLength(name) > limits.maxRefBytes) throw new GitError(`branch name exceeds ${limits.maxRefBytes} byte limit`);
  if (name.includes("\0") || name.includes("\n") || name.includes("\r") || name.startsWith("-")) {
    throw new GitError("branch name must not start with '-' or contain NUL/newlines");
  }
  const result = await ctx.runner.exec({
    args: ["check-ref-format", "--branch", name],
    cwd: ctx.cwd,
    signal,
    maxOutputBytes: 64 * 1024,
  });
  if (result.exitCode !== 0) {
    throw new GitError(`invalid branch name: ${name}`);
  }
  return name;
}

export async function validateRef(ctx: GitContext, ref: string, signal?: AbortSignal): Promise<string> {
  const { limits } = ctx;
  if (typeof ref !== "string" || !ref.startsWith("refs/")) throw new GitError("ref must be a full refs/ name");
  if (utf8ByteLength(ref) > limits.maxRefBytes) throw new GitError(`ref exceeds ${limits.maxRefBytes} byte limit`);
  if (ref.includes("\0") || ref.includes("\n") || ref.includes("\r") || ref.includes("..")) {
    throw new GitError("ref must not contain NUL/newlines or '..'");
  }
  const result = await ctx.runner.exec({ args: ["check-ref-format", ref], cwd: ctx.cwd, signal, maxOutputBytes: 64 * 1024 });
  if (result.exitCode !== 0) throw new GitError(`invalid ref: ${ref}`);
  return ref;
}

async function branch(
  ctx: GitContext,
  request: {
    action: "validate" | "create" | "switch" | "list" | "delete";
    name?: string;
    force?: boolean;
    createCheckpoint?: boolean;
    signal?: AbortSignal;
  },
): Promise<{ refs?: string[]; name?: string; checkpoint?: string }> {
  const { runner, cwd, limits } = ctx;
  if (request.action === "list") {
    const result = await gitRequireOk(
      runner,
      {
        args: ["for-each-ref", "--format=%(refname:short)", "refs/heads"],
        cwd,
        signal: request.signal,
        maxOutputBytes: limits.maxOutputBytes,
      },
      "git for-each-ref",
    );
    const refs = gitText(result)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    return { refs };
  }

  const name = await validateBranchName(ctx, request.name ?? "", request.signal);
  if (request.action === "validate") return { name };

  if (request.action === "create") {
    await gitRequireOk(
      runner,
      { args: ["branch", "--", name], cwd, signal: request.signal, maxOutputBytes: limits.maxOutputBytes },
      "git branch create",
    );
    return { name };
  }

  if (request.action === "delete") {
    // `-d` (default) refuses a branch that is not fully merged; `-D` is the caller's explicit choice.
    await gitRequireOk(
      runner,
      {
        args: ["branch", request.force === true ? "-D" : "-d", "--", name],
        cwd,
        signal: request.signal,
        maxOutputBytes: limits.maxOutputBytes,
      },
      "git branch delete",
    );
    return { name };
  }

  // switch
  const checkpoint = await ensureCleanOrCheckpoint(ctx, request.createCheckpoint, request.signal, "git switch");
  try {
    await gitRequireOk(
      runner,
      { args: ["switch", "--", name], cwd, signal: request.signal, maxOutputBytes: limits.maxOutputBytes },
      "git switch",
    );
    return { name, checkpoint };
  } catch (error) {
    // A failed checkpoint restore rides on the thrown error's `cause` (plan 267 Task 6).
    const restoreError = await runRestores([
      async () => {
        if (checkpoint) await restoreCheckpoint(ctx, checkpoint, request.signal);
      },
    ]);
    throw withRestoreFailure(error, restoreError);
  }
}

async function updateRef(ctx: GitContext, request: { ref: string; to: string; expected?: string; signal?: AbortSignal }): Promise<void> {
  const ref = await validateRef(ctx, request.ref, request.signal);
  const to = await validateBranchName(ctx, request.to, request.signal);
  const args = ["update-ref", ref, to];
  if (request.expected !== undefined) {
    args.push(await validateBranchName(ctx, request.expected, request.signal));
  }
  await gitRequireOk(
    ctx.runner,
    { args, cwd: ctx.cwd, signal: request.signal, maxOutputBytes: ctx.limits.maxOutputBytes },
    "git update-ref",
  );
}

async function fastForward(ctx: GitContext, request: { to: string; signal?: AbortSignal }): Promise<void> {
  const to = await validateBranchName(ctx, request.to, request.signal);
  await gitRequireOk(
    ctx.runner,
    { args: ["merge", "--ff-only", "--no-edit", to], cwd: ctx.cwd, signal: request.signal, maxOutputBytes: ctx.limits.maxOutputBytes },
    "git merge --ff-only",
  );
}

export function refOps(ctx: GitContext): Pick<GitOperations, "branch" | "updateRef" | "fastForward"> {
  return {
    branch: (request) => branch(ctx, request),
    updateRef: (request) => updateRef(ctx, request),
    fastForward: (request) => fastForward(ctx, request),
  };
}
