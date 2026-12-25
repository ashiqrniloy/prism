/** Commit and hand-off operations: `commit`, `prHandoff`. */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { utf8ByteLength } from "@arnilo/prism/util";
import type { ArtifactReference, GitOperations, PrHandoff } from "../git.js";
import { GitError, gitRequireOk, gitText } from "../git-exec.js";
import { runRestores, withRestoreFailure } from "../restore-failure.js";
import { ensureCleanOrCheckpoint, restoreCheckpoint } from "./checkpoint.js";
import { type GitContext, truncateLines, validateCommitMessage, validatePaths, withTempFile } from "./context.js";

async function commit(
  ctx: GitContext,
  request: { paths: readonly string[]; message: string; createCheckpoint?: boolean; signal?: AbortSignal },
): Promise<{ sha: string; checkpoint?: string }> {
  const { runner, cwd, limits } = ctx;
  const paths = validatePaths(request.paths, limits);
  validateCommitMessage(request.message, limits);

  const identity = ctx.commitIdentity;
  if (!identity?.name?.trim() || !identity?.email?.trim()) {
    throw new GitError("commitIdentity name and email are required for git commit");
  }
  if (identity.name.includes("\n") || identity.email.includes("\n")) {
    throw new GitError("commitIdentity must not contain newlines");
  }

  const checkpoint = await ensureCleanOrCheckpoint(ctx, request.createCheckpoint, request.signal, "git commit", new Set(paths));

  try {
    await gitRequireOk(
      runner,
      {
        args: ["add", "--", ...paths],
        cwd,
        signal: request.signal,
        maxOutputBytes: limits.maxOutputBytes,
      },
      "git add",
    );

    await withTempFile("prism-git-msg-", request.message, async (messageFile) => {
      await gitRequireOk(
        runner,
        {
          args: [
            "-c",
            `user.name=${identity.name}`,
            "-c",
            `user.email=${identity.email}`,
            "commit",
            "--no-verify",
            "-F",
            messageFile,
            "--",
            ...paths,
          ],
          cwd,
          signal: request.signal,
          maxOutputBytes: limits.maxOutputBytes,
        },
        "git commit",
      );
    });

    const shaResult = await gitRequireOk(
      runner,
      { args: ["rev-parse", "HEAD"], cwd, signal: request.signal, maxOutputBytes: 64 * 1024 },
      "git rev-parse HEAD",
    );
    return { sha: gitText(shaResult).trim(), checkpoint };
  } catch (error) {
    // Reset index for the attempted paths; never drop pre-existing dirty work unless checkpointed.
    // A failed reset or checkpoint restore rides on the thrown error's `cause` (plan 267 Task 6).
    const restoreError = await runRestores([
      () =>
        gitRequireOk(
          runner,
          { args: ["reset", "-q", "HEAD", "--", ...paths], cwd, signal: request.signal, maxOutputBytes: limits.maxOutputBytes },
          "git reset",
        ),
      async () => {
        if (checkpoint) await restoreCheckpoint(ctx, checkpoint, request.signal);
      },
    ]);
    throw withRestoreFailure(error, restoreError);
  }
}

function nonEmptyLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/** The bundle or binary patch for `baseSha..head`, written through the artifact writer. */
async function handoffArtifact(
  ctx: GitContext,
  baseSha: string,
  head: string,
  includeBundle: boolean | undefined,
  signal: AbortSignal | undefined,
): Promise<ArtifactReference | undefined> {
  const { runner, cwd, limits, artifacts } = ctx;
  if (!artifacts) return undefined;
  if (includeBundle) {
    const bundleDir = await mkdtemp(join(tmpdir(), "prism-git-bundle-"));
    const bundlePath = join(bundleDir, "handoff.bundle");
    try {
      await gitRequireOk(
        runner,
        {
          args: ["bundle", "create", bundlePath, `${baseSha}..${head}`],
          cwd,
          signal,
          maxOutputBytes: limits.maxOutputBytes,
        },
        "git bundle create",
      );
      const bytes = await readFile(bundlePath);
      return await artifacts({ kind: "bundle", filename: "handoff.bundle", bytes });
    } finally {
      await rm(bundleDir, { recursive: true, force: true });
    }
  }
  const patch = await gitRequireOk(
    runner,
    {
      args: ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--binary", `${baseSha}...${head}`],
      cwd,
      signal,
      maxOutputBytes: limits.maxOutputBytes,
    },
    "git diff patch",
  );
  return await artifacts({
    kind: "patch",
    filename: "handoff.patch",
    bytes: patch.stdout,
  });
}

async function prHandoff(
  ctx: GitContext,
  request: {
    base: string;
    head?: string;
    checks?: readonly { name: string; exitCode: number; summary: string }[];
    includeBundle?: boolean;
    signal?: AbortSignal;
  },
): Promise<PrHandoff> {
  const { runner, cwd, limits } = ctx;
  const base = request.base;
  if (!base || utf8ByteLength(base) > limits.maxRefBytes) {
    throw new GitError("base ref is required and must be within ref byte limits");
  }
  const headResult = await gitRequireOk(
    runner,
    {
      args: ["rev-parse", "--verify", request.head ?? "HEAD"],
      cwd,
      signal: request.signal,
      maxOutputBytes: 64 * 1024,
    },
    "git rev-parse head",
  );
  const head = gitText(headResult).trim();

  const baseShaResult = await gitRequireOk(
    runner,
    { args: ["rev-parse", "--verify", base], cwd, signal: request.signal, maxOutputBytes: 64 * 1024 },
    "git rev-parse base",
  );
  const baseSha = gitText(baseShaResult).trim();

  const log = await gitRequireOk(
    runner,
    {
      args: ["log", "--format=%H%x09%s", `${baseSha}..${head}`],
      cwd,
      signal: request.signal,
      maxOutputBytes: limits.maxOutputBytes,
    },
    "git log",
  );
  const commits = nonEmptyLines(gitText(log))
    .slice(0, limits.maxPrCommits)
    .map((line) => {
      const tab = line.indexOf("\t");
      if (tab < 0) return { sha: line, subject: "" };
      return { sha: line.slice(0, tab), subject: line.slice(tab + 1) };
    });

  const nameStatus = await gitRequireOk(
    runner,
    {
      args: ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--name-only", `${baseSha}...${head}`],
      cwd,
      signal: request.signal,
      maxOutputBytes: limits.maxOutputBytes,
    },
    "git diff name-only",
  );
  const changedPaths = nonEmptyLines(gitText(nameStatus))
    .slice(0, limits.maxChangedFiles)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const stat = await gitRequireOk(
    runner,
    {
      args: ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--stat", `${baseSha}...${head}`],
      cwd,
      signal: request.signal,
      maxOutputBytes: limits.maxOutputBytes,
    },
    "git diff --stat",
  );
  const diffstat = truncateLines(gitText(stat), 200).text.trim();

  const artifact = await handoffArtifact(ctx, baseSha, head, request.includeBundle, request.signal);

  const handoff: PrHandoff = {
    base: baseSha,
    head,
    commits,
    changedPaths,
    diffstat,
    checks: [...(request.checks ?? [])],
    artifact,
  };

  const encoded = Buffer.from(JSON.stringify(handoff), "utf8");
  if (encoded.length > limits.maxPrHandoffBytes) {
    throw new GitError(`PR handoff JSON exceeds ${limits.maxPrHandoffBytes} byte limit`);
  }
  return handoff;
}

export function commitOps(ctx: GitContext): Pick<GitOperations, "commit" | "prHandoff"> {
  return {
    commit: (request) => commit(ctx, request),
    prHandoff: (request) => prHandoff(ctx, request),
  };
}
