import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { patchPaths } from "../git/patch-paths.js";
import { createGitOperations } from "../git.js";
import { type GitExecResult, type GitRunner, runGitCli, SAFE_GIT_CONFIG_ARGS, SAFE_GIT_ENV } from "../git-exec.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  const result = spawnSync("/usr/bin/git", [...SAFE_GIT_CONFIG_ARGS, ...args], {
    cwd,
    env: {
      ...SAFE_GIT_ENV,
      GIT_AUTHOR_NAME: "Prism",
      GIT_AUTHOR_EMAIL: "prism@example.com",
      GIT_COMMITTER_NAME: "Prism",
      GIT_COMMITTER_EMAIL: "prism@example.com",
    },
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`);
  return result.stdout;
}

/** A repo with two tracked files: `target.txt` (the patch's) and `other.txt` (not in the patch). */
async function initRepo(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "prism-git-restore-"));
  dirs.push(cwd);
  git(cwd, ["init", "-q", "-b", "main"]);
  await writeFile(join(cwd, "target.txt"), "one\ntwo\n");
  await writeFile(join(cwd, "other.txt"), "keep\n");
  git(cwd, ["add", "--", "target.txt", "other.txt"]);
  git(cwd, ["commit", "-q", "-m", "initial"]);
  return cwd;
}

const PATCH = [
  "diff --git a/target.txt b/target.txt",
  "--- a/target.txt",
  "+++ b/target.txt",
  "@@ -1,2 +1,3 @@",
  " one",
  " two",
  "+three",
  "",
].join("\n");

const isApply = (args: readonly string[]): boolean => args[0] === "apply" && !args.includes("--check");

function fail(stderr: string): GitExecResult {
  return { exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.from(stderr), timedOut: false, aborted: false, outputBytes: 0 };
}

test("reverse_on_dirty_tree_is_refused", async () => {
  const cwd = await initRepo();
  const ops = await createGitOperations({ cwd, gitPath: "/usr/bin/git" });
  await ops.apply({ action: "apply", patch: PATCH });
  git(cwd, ["commit", "-q", "-am", "three"]);
  await writeFile(join(cwd, "other.txt"), "uncommitted\n");
  await assert.rejects(ops.apply({ action: "reverse", patch: PATCH }), /git apply reverse refused: worktree is dirty/);
  assert.equal(await readFile(join(cwd, "other.txt"), "utf8"), "uncommitted\n");
  assert.equal(await readFile(join(cwd, "target.txt"), "utf8"), "one\ntwo\nthree\n");
});

test("failed_apply_keeps_unrelated_uncommitted_edits", async () => {
  const cwd = await initRepo();
  const calls: string[][] = [];
  const runner: GitRunner = async (request) => {
    calls.push([...request.args]);
    if (isApply(request.args)) {
      // Another writer edits between the clean-tree check / `--check` and the apply.
      await writeFile(join(cwd, "other.txt"), "edited meanwhile\n");
      await writeFile(join(cwd, "target.txt"), "conflict\n");
    }
    return await runGitCli(request);
  };
  const ops = await createGitOperations({ cwd, gitPath: "/usr/bin/git", runner });
  const result = await ops.apply({ action: "apply", patch: PATCH });
  assert.equal(result.ok, false);
  assert.equal(await readFile(join(cwd, "other.txt"), "utf8"), "edited meanwhile\n");
  assert.ok(!calls.some((args) => args.join(" ") === "checkout -- ."));
});

test("failed_apply_restores_only_patch_paths", async () => {
  const cwd = await initRepo();
  const calls: string[][] = [];
  const runner: GitRunner = async (request) => {
    calls.push([...request.args]);
    if (isApply(request.args)) {
      await writeFile(join(cwd, "other.txt"), "edited meanwhile\n");
      await writeFile(join(cwd, "target.txt"), "conflict\n");
    }
    return await runGitCli(request);
  };
  const ops = await createGitOperations({ cwd, gitPath: "/usr/bin/git", runner });
  const result = await ops.apply({ action: "apply", patch: PATCH });
  assert.equal(result.ok, false);
  assert.equal(result.restored, true);
  assert.deepEqual(
    calls.find((args) => args[0] === "checkout"),
    ["checkout", "--", ":(top,literal)target.txt"],
  );
  assert.equal(await readFile(join(cwd, "target.txt"), "utf8"), "one\ntwo\n");
  assert.equal(await readFile(join(cwd, "other.txt"), "utf8"), "edited meanwhile\n");
});

test("restore_failure_is_reported", async () => {
  const cwd = await initRepo();
  const runner: GitRunner = async (request) => {
    if (isApply(request.args)) return fail("error: patch failed: target.txt:1");
    if (request.args[0] === "checkout") return fail("fatal: unable to restore target.txt");
    return await runGitCli(request);
  };
  const ops = await createGitOperations({ cwd, gitPath: "/usr/bin/git", runner });
  const result = await ops.apply({ action: "apply", patch: PATCH });
  assert.equal(result.ok, false);
  assert.equal(result.restored, false);
  assert.match(result.output, /patch failed: target\.txt:1/);
  assert.match(result.output, /restore failed: fatal: unable to restore target\.txt/);
});

test("restore_skips_and_reports_paths_outside_the_worktree", async () => {
  const cwd = await initRepo();
  const calls: string[][] = [];
  const runner: GitRunner = async (request) => {
    calls.push([...request.args]);
    if (isApply(request.args)) return fail("error: patch failed");
    if (request.args[0] === "apply") return { ...fail(""), exitCode: 0 };
    return await runGitCli(request);
  };
  const ops = await createGitOperations({ cwd, gitPath: "/usr/bin/git", runner });
  const escape = "--- a/../outside.txt\n+++ b/../outside.txt\n@@ -1 +1 @@\n-a\n+b\n";
  const result = await ops.apply({ action: "apply", patch: `${PATCH}${escape}` });
  assert.equal(result.restored, false);
  assert.match(result.output, /outside the worktree/);
  const checkout = calls.find((args) => args[0] === "checkout");
  assert.deepEqual(checkout, ["checkout", "--", ":(top,literal)target.txt"]);
});

test("successful_apply_runs_no_restore", async () => {
  const cwd = await initRepo();
  const calls: string[][] = [];
  const runner: GitRunner = async (request) => {
    calls.push([...request.args]);
    return await runGitCli(request);
  };
  const ops = await createGitOperations({ cwd, gitPath: "/usr/bin/git", runner });
  assert.equal((await ops.apply({ action: "apply", patch: PATCH })).ok, true);
  assert.ok(!calls.some((args) => args[0] === "checkout" || args[0] === "ls-files"));
});

test("no_repo_wide_checkout_in_git_module", async () => {
  // The operations live in `agent/git/` since plan 258 Task 12; scan the factory and every family.
  const files = ["../git.ts", ...(await readdir(new URL("../git/", import.meta.url))).map((name) => `../git/${name}`)];
  for (const file of files) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    assert.ok(!/"checkout",\s*"--",\s*"\."/.test(source), file);
  }
});

test("patchPaths reads headers, renames and quoted paths, skips hunk bodies", () => {
  const patch = [
    "diff --git a/src/a.sql b/src/a.sql",
    "--- a/src/a.sql",
    "+++ b/src/a.sql",
    "@@ -1,2 +1 @@",
    "--- a comment line removed",
    " keep",
    "diff --git a/old.txt b/new.txt",
    "similarity index 100%",
    "rename from old.txt",
    "rename to new.txt",
    'diff --git "a/sp ace\\303\\251.txt" "b/sp ace\\303\\251.txt"',
    "new file mode 100644",
    "--- /dev/null",
    '+++ "b/sp ace\\303\\251.txt"',
    "@@ -0,0 +1 @@",
    "+x",
    "--- a/*\t2026-01-01 00:00:00",
    "+++ b/*\t2026-01-01 00:00:00",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "--- /abs/x",
    "+++ b/../../etc/passwd",
    "",
  ].join("\n");
  const { paths, rejected } = patchPaths(patch);
  assert.deepEqual(paths, ["src/a.sql", "old.txt", "new.txt", "sp aceé.txt", "*", "abs/x"]);
  assert.equal(rejected, 1);
});

// Plan 267 Task 6: a failed restore after a failed commit or switch used to vanish, leaving the
// worktree changed with nothing saying so. It now rides on the thrown error's `cause`.
const failingRestore: GitRunner = async (request) => {
  if (request.args.includes("commit") || request.args[0] === "switch") return fail("fatal: operation refused");
  if (request.args[0] === "stash" && request.args[1] === "pop") return fail("fatal: stash pop refused");
  return await runGitCli(request);
};

test("commit_failure_with_failed_checkpoint_restore_surfaces", async () => {
  const cwd = await initRepo();
  await writeFile(join(cwd, "other.txt"), "dirty\n");
  await writeFile(join(cwd, "target.txt"), "changed\n");
  const ops = await createGitOperations({
    cwd,
    gitPath: "/usr/bin/git",
    runner: failingRestore,
    commitIdentity: { name: "Prism", email: "prism@example.com" },
  });
  const error = await ops.commit({ paths: ["target.txt"], message: "m", createCheckpoint: true }).catch((thrown: unknown) => thrown);
  assert.ok(error instanceof Error);
  assert.match(error.message, /git commit failed: fatal: operation refused/);
  assert.match(String(error.cause), /stash pop refused/);
});

test("switch_failure_with_failed_checkpoint_restore_surfaces", async () => {
  const cwd = await initRepo();
  git(cwd, ["branch", "other"]);
  await writeFile(join(cwd, "other.txt"), "dirty\n");
  const ops = await createGitOperations({ cwd, gitPath: "/usr/bin/git", runner: failingRestore });
  const error = await ops.branch({ action: "switch", name: "other", createCheckpoint: true }).catch((thrown: unknown) => thrown);
  assert.ok(error instanceof Error);
  assert.match(error.message, /git switch failed/);
  assert.match(String(error.cause), /stash pop refused/);
});
