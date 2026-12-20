import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createRunDirectory, resolveGitExclude, writeExcludeBlock } from "../index.js";

const run = promisify(execFile);
const INDEX = fileURLToPath(new URL("../index.ts", import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), "excl-"));
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd }).toString();

/** A repo with one commit, so `git worktree add` has a HEAD to branch from. */
function repo(): string {
  const dir = tmp();
  git(dir, "init", "-q");
  git(dir, "-c", "user.email=a@b.c", "-c", "user.name=t", "commit", "--allow-empty", "-qm", "init");
  return dir;
}

describe("git exclude", () => {
  it("overlay_on_linked_worktree_writes_common_exclude", async () => {
    const main = repo();
    const wt = join(tmp(), "wt");
    git(main, "worktree", "add", "-q", wt);
    assert.equal(await resolveGitExclude(wt), join(main, ".git", "info", "exclude"));
    const dir = await createRunDirectory(tmp(), "run-linked");
    await dir.overlay(wt, [{ path: ".vendor/config.json", content: "{}" }]);
    assert.equal(git(wt, "status", "--porcelain"), "");
    const exclude = join(main, ".git", "info", "exclude");
    assert.ok(readFileSync(exclude, "utf8").includes("/.vendor/config.json"));
    await dir.dispose();
    assert.ok(!readFileSync(exclude, "utf8").includes(".vendor/config.json"));
    assert.equal(git(wt, "status", "--porcelain"), "");
  });

  it("exclude_blocks_are_per_owner", async () => {
    const main = repo();
    const one = await createRunDirectory(tmp(), "run-one");
    const two = await createRunDirectory(tmp(), "run-two");
    // One live overlay per path per worktree (plan 253 Task 6): the two owners overlay distinct paths.
    await one.overlay(main, [{ path: ".vendor/one.json", content: "{}" }]);
    await two.overlay(main, [{ path: ".vendor/two.json", content: "{}" }]);
    await one.dispose();
    const exclude = readFileSync(join(main, ".git", "info", "exclude"), "utf8");
    assert.ok(exclude.includes("# prism-overlay run-two begin"));
    assert.ok(exclude.includes("/.vendor/two.json"));
    assert.ok(!exclude.includes("/.vendor/one.json"));
    assert.ok(!exclude.includes("# prism-overlay run-one begin"));
    await two.dispose();
    assert.ok(!readFileSync(join(main, ".git", "info", "exclude"), "utf8").includes(".vendor/"));
  });

  it("exclude_keeps_user_lines", async () => {
    const main = repo();
    const exclude = join(main, ".git", "info", "exclude");
    writeFileSync(exclude, "# mine\n/keep-me\n");
    const block = await writeExcludeBlock(main, "run-keep", ["/.vendor/config.json"]);
    assert.deepEqual(block.lines, ["/.vendor/config.json"]);
    assert.ok(readFileSync(exclude, "utf8").startsWith("# mine\n/keep-me\n"));
    await block.dispose();
    assert.equal(readFileSync(exclude, "utf8"), "# mine\n/keep-me\n");
  });

  it("concurrent_exclude_writers_keep_both_blocks", async () => {
    // probe KP-9: two runs read-modify-wrote the shared exclude file and one block was lost.
    const main = repo();
    const script = join(tmp(), "writer.ts");
    writeFileSync(
      script,
      `import { writeExcludeBlock } from ${JSON.stringify(INDEX)};
const [wt, tag] = process.argv.slice(2);
const kept = [];
for (let round = 0; round < 20; round++) {
  const blocks = await Promise.all(
    Array.from({ length: 10 }, (_, i) => writeExcludeBlock(wt, \`\${tag}-r\${round}-w\${i}\`, [\`/.vendor/\${tag}-\${round}-\${i}\`])),
  );
  // Odd writers dispose concurrently with the next writes; even ones stay.
  await Promise.all(blocks.filter((_, i) => i % 2 === 1).map((b) => b.dispose()));
  kept.push(...blocks.filter((_, i) => i % 2 === 0));
}
`,
    );
    await Promise.all(["pa", "pb"].map((tag) => run(process.execPath, [script, main, tag], { timeout: 60_000 })));
    const exclude = join(main, ".git", "info", "exclude");
    const text = readFileSync(exclude, "utf8");
    const begins = text.split("\n").filter((l) => l.startsWith("# prism-overlay ") && l.endsWith(" begin"));
    assert.equal(begins.length, 2 * 20 * 5);
    for (const tag of ["pa", "pb"]) {
      for (let round = 0; round < 20; round++) {
        for (let i = 0; i < 10; i++) assert.equal(text.includes(`/.vendor/${tag}-${round}-${i}\n`), i % 2 === 0, `${tag} ${round} ${i}`);
      }
    }
    assert.equal(statSync(exclude).mode & 0o777, 0o644);
    assert.equal(existsSync(`${exclude}.prism-lock`), false);
  }, 90_000);

  it("exclude_lock_timeout_fails_closed", async () => {
    const main = repo();
    const exclude = join(main, ".git", "info", "exclude");
    writeFileSync(exclude, "# mine\n");
    writeFileSync(`${exclude}.prism-lock`, "");
    await assert.rejects(writeExcludeBlock(main, "run-busy", ["/x"]), /profile_invalid: exclude file busy/);
    assert.equal(readFileSync(exclude, "utf8"), "# mine\n");
    // A lock older than 30 s is stale and taken over.
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${exclude}.prism-lock`, old, old);
    const block = await writeExcludeBlock(main, "run-stale", ["/x"]);
    assert.ok(readFileSync(exclude, "utf8").includes("# prism-overlay run-stale begin"));
    await block.dispose();
    assert.equal(readFileSync(exclude, "utf8"), "# mine\n");
    assert.equal(existsSync(`${exclude}.prism-lock`), false);
  }, 10_000);

  it("git_file_pointing_outside_is_rejected", async () => {
    const wt = tmp();
    writeFileSync(join(wt, ".git"), "gitdir: /etc\n");
    await assert.rejects(resolveGitExclude(wt), /worktree_not_git/);
    const dir = await createRunDirectory(tmp(), "run-bad");
    await assert.rejects(dir.overlay(wt, [{ path: "x", content: "y" }]), /worktree_not_git/);
    assert.equal(existsSync(join(wt, "x")), false);
  });

  it("missing_git_directory_is_rejected", async () => {
    await assert.rejects(resolveGitExclude(tmp()), /worktree_not_git/);
  });
});
