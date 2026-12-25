import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import * as nodeFs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunDirectory, type MaterializeFs, sweepDriverRuns } from "../driver-kit/index.js";
import { processIdentity } from "../driver-kit/process/start-time.js";
import { delay } from "../util/time.js";

const posix = process.platform !== "win32";
const dirs: string[] = [];
const children: ChildProcess[] = [];

const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "sweep-"));
  dirs.push(dir);
  return dir;
};
const repo = (): string => {
  const wt = real(tmp());
  execFileSync("git", ["init", "-q"], { cwd: wt });
  return wt;
};
const real = (path: string): string => execFileSync("pwd", ["-P"], { cwd: path }).toString().trim();
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const excludeOf = (wt: string): string => join(wt, ".git/info/exclude");

type Json = Record<string, unknown>;
const readRecord = (dir: string): Json => JSON.parse(readFileSync(join(dir, "run.pid"), "utf8")) as Json;
const patchRecord = (dir: string, patch: Json): void =>
  writeFileSync(join(dir, "run.pid"), JSON.stringify({ ...readRecord(dir), ...patch }));

/** A pid that certainly ran and is certainly gone: a child of ours that has been reaped. */
async function deadPid(): Promise<number> {
  const child = spawn("true", { stdio: "ignore" });
  await new Promise((done) => child.once("exit", done));
  return child.pid as number;
}

async function startedAt(pid: number): Promise<string> {
  const identity = await processIdentity(pid);
  assert.ok(typeof identity !== "string", `pid ${pid} is ${identity}`);
  return identity.startedAt;
}

/** A long-lived process that leads its own group, like a spawned vendor. */
function vendor(): ChildProcess & { pid: number } {
  const child = spawn("sleep", ["600"], { stdio: "ignore", detached: true });
  children.push(child);
  return child as ChildProcess & { pid: number };
}

const alive = (child: ChildProcess): boolean => child.exitCode === null && child.signalCode === null;

/** A run directory whose record says the host is dead. */
async function deadRun(home: string, id: string, worktree?: string, content = "{}") {
  const dir = await createRunDirectory(home, id);
  if (worktree !== undefined) await dir.overlay(worktree, [{ path: ".vendor/config.json", content }]);
  patchRecord(dir.path, { hostPid: await deadPid() });
  return dir;
}

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!posix)("driver run sweep", () => {
  it("run_record_names_the_host_and_is_private", async () => {
    const home = tmp();
    const dir = await createRunDirectory(home, "run-a");
    const record = readRecord(dir.path);
    assert.equal(record.runId, "run-a");
    assert.equal(record.hostPid, process.pid);
    assert.equal(record.hostStartedAt, await startedAt(process.pid));
    assert.equal(statSync(join(dir.path, "run.pid")).mode & 0o777, 0o600);
    const child = vendor();
    await dir.trackVendor(child.pid);
    assert.equal(readRecord(dir.path).vendorPgid, child.pid);
    assert.equal(readRecord(dir.path).vendorStartedAt, await startedAt(child.pid));
    await dir.dispose();
    await dir.trackVendor(child.pid);
    assert.equal(existsSync(dir.path), false);
  });

  it("reserved_run_pid_name_is_refused", async () => {
    const dir = await createRunDirectory(tmp(), "run-a");
    await assert.rejects(dir.writeFile("run.pid", "{}"), /profile_invalid: run\.pid is reserved/);
    await assert.rejects(dir.writeFile("./run.pid", "{}"), /profile_invalid: run\.pid is reserved/);
    await dir.dispose();
  });

  it("live_host_run_is_skipped", async () => {
    const home = tmp();
    const wt = repo();
    const dir = await createRunDirectory(home, "run-live");
    await dir.overlay(wt, [{ path: ".vendor/config.json", content: "{}" }]);
    const child = vendor();
    await dir.trackVendor(child.pid);
    assert.deepEqual(await sweepDriverRuns({ profileHome: home, olderThanMs: 0 }), { stopped: 0, removed: 0, skipped: 1 });
    assert.ok(alive(child));
    assert.ok(existsSync(join(wt, ".vendor/config.json")));
    await dir.dispose();
  });

  it("dead_host_group_is_stopped", async () => {
    const home = tmp();
    const dir = await deadRun(home, "run-dead");
    const child = vendor();
    await dir.trackVendor(child.pid);
    // trackVendor rewrites the record from memory, so the dead host is set again.
    patchRecord(dir.path, { hostPid: await deadPid() });
    const exited = new Promise((done) => child.once("exit", (_code, signal) => done(signal)));
    assert.deepEqual(await sweepDriverRuns({ profileHome: home }), { stopped: 1, removed: 1, skipped: 0 });
    assert.equal(await exited, "SIGTERM");
    assert.deepEqual(readdirSync(join(home, "runs")), []);
  });

  it("reused_pid_with_other_start_time_is_not_signalled", async () => {
    const home = tmp();
    const child = vendor();
    const other = vendor();
    const dir = await createRunDirectory(home, "run-reused");
    // Both pids run, but neither is the process the record means.
    patchRecord(dir.path, {
      hostPid: other.pid,
      hostStartedAt: await startedAt(process.pid),
      vendorPgid: child.pid,
      vendorStartedAt: `${await startedAt(child.pid)}9`,
    });
    assert.deepEqual(await sweepDriverRuns({ profileHome: home }), { stopped: 0, removed: 1, skipped: 0 });
    await delay(50);
    assert.ok(alive(child));
    assert.ok(alive(other));
  });

  it.skipIf(process.platform !== "linux")("vendor_older_than_its_host_is_not_signalled", async () => {
    const home = tmp();
    const child = vendor();
    const vendorStartedAt = await startedAt(child.pid);
    const [boot, ticks] = vendorStartedAt.split(":");
    const dir = await createRunDirectory(home, "run-older");
    patchRecord(dir.path, {
      hostPid: await deadPid(),
      hostStartedAt: `${boot}:${Number(ticks) + 1}`,
      vendorPgid: child.pid,
      vendorStartedAt,
    });
    assert.deepEqual(await sweepDriverRuns({ profileHome: home }), { stopped: 0, removed: 1, skipped: 0 });
    await delay(50);
    assert.ok(alive(child));
  });

  it("own_process_group_is_never_signalled", async () => {
    const home = tmp();
    const own = await processIdentity(process.pid);
    assert.ok(typeof own !== "string");
    const dir = await deadRun(home, "run-own");
    patchRecord(dir.path, { vendorPgid: own.pgid, vendorStartedAt: own.startedAt });
    assert.deepEqual(await sweepDriverRuns({ profileHome: home }), { stopped: 0, removed: 0, skipped: 1 });
  });

  it("leader_gone_group_is_not_signalled", async () => {
    const home = tmp();
    const wt = repo();
    // The leader exits at once and leaves a child in its group.
    const leader = spawn("sh", ["-c", "sleep 600 & echo $!"], { stdio: ["ignore", "pipe", "ignore"], detached: true });
    const orphan = Number(await new Promise<string>((done) => leader.stdout.once("data", (data) => done(String(data)))));
    try {
      await new Promise((done) => (leader.exitCode === null ? leader.once("exit", done) : done(undefined)));
      const dir = await deadRun(home, "run-leaderless", wt);
      patchRecord(dir.path, { vendorPgid: leader.pid, vendorStartedAt: await startedAt(process.pid) });
      assert.deepEqual(await sweepDriverRuns({ profileHome: home }), { stopped: 0, removed: 1, skipped: 0 });
      assert.notEqual(await processIdentity(orphan), "gone");
      assert.equal(existsSync(join(wt, ".vendor/config.json")), false);
    } finally {
      process.kill(orphan, "SIGKILL");
    }
  });

  it("orphan_dir_without_pidfile_is_removed_after_age", async () => {
    const home = tmp();
    const old = join(home, "runs/old");
    const young = join(home, "runs/young");
    const malformed = join(home, "runs/malformed");
    for (const path of [old, young, malformed]) mkdirSync(path, { recursive: true });
    writeFileSync(join(malformed, "run.pid"), '{"version":1,"hostPid":1}');
    const past = new Date(Date.now() - 25 * 60 * 60 * 1000);
    utimesSync(old, past, past);
    utimesSync(malformed, past, past);
    assert.deepEqual(await sweepDriverRuns({ profileHome: home }), { stopped: 0, removed: 2, skipped: 1 });
    assert.deepEqual(readdirSync(join(home, "runs")), ["young"]);
    await delay(5);
    assert.deepEqual(await sweepDriverRuns({ profileHome: home, olderThanMs: 1 }), { stopped: 0, removed: 1, skipped: 0 });
  });

  it("missing_or_linked_runs_directory_sweeps_nothing", async () => {
    const home = tmp();
    const none = { stopped: 0, removed: 0, skipped: 0 };
    assert.deepEqual(await sweepDriverRuns({ profileHome: home }), none);
    const outside = tmp();
    mkdirSync(join(outside, "victim"));
    await nodeFs.symlink(outside, join(home, "runs"));
    assert.deepEqual(await sweepDriverRuns({ profileHome: home, olderThanMs: -1 }), none);
    const other = tmp();
    mkdirSync(join(other, "runs"));
    await nodeFs.symlink(join(outside, "victim"), join(other, "runs/linked"));
    assert.deepEqual(await sweepDriverRuns({ profileHome: other, olderThanMs: -1 }), none);
    assert.ok(existsSync(join(outside, "victim")));
  });

  it("overlay_and_exclude_block_of_dead_run_are_removed", async () => {
    const home = tmp();
    const wt = repo();
    writeFileSync(excludeOf(wt), "mine\n");
    const dir = await createRunDirectory(home, "run-dead");
    await dir.overlay(wt, [{ path: ".vendor/config.json", content: "one" }]);
    // A rewrite: the file on disk now holds the second content.
    await dir.overlay(wt, [{ path: ".vendor/config.json", content: "two" }]);
    patchRecord(dir.path, { hostPid: await deadPid() });
    assert.deepEqual(await sweepDriverRuns({ profileHome: home }), { stopped: 0, removed: 1, skipped: 0 });
    assert.equal(existsSync(join(wt, ".vendor/config.json")), false);
    assert.equal(readFileSync(excludeOf(wt), "utf8"), "mine\n");
    // The path is free again for a new run.
    const next = await createRunDirectory(home, "run-next");
    await next.overlay(wt, [{ path: ".vendor/config.json", content: "three" }]);
    await next.dispose();
  });

  it("user_changed_overlay_file_is_kept", async () => {
    const home = tmp();
    const wt = repo();
    await deadRun(home, "run-changed", wt);
    writeFileSync(join(wt, ".vendor/config.json"), "edited by the user");
    assert.deepEqual(await sweepDriverRuns({ profileHome: home }), { stopped: 0, removed: 1, skipped: 0 });
    assert.equal(readFileSync(join(wt, ".vendor/config.json"), "utf8"), "edited by the user");
    assert.ok(!readFileSync(excludeOf(wt), "utf8").includes("prism-overlay"));
  });

  it("other_scope_record_is_skipped", async () => {
    const home = tmp();
    const dir = await deadRun(home, "run-container");
    patchRecord(dir.path, { scope: "elsewhere|pid:[1]" });
    const past = new Date(0);
    utimesSync(dir.path, past, past);
    assert.deepEqual(await sweepDriverRuns({ profileHome: home, olderThanMs: 0 }), { stopped: 0, removed: 0, skipped: 1 });
  });

  it("record_of_a_pid_1_host_is_a_record", async () => {
    const home = tmp();
    assert.notEqual(await processIdentity(1), "gone");
    const past = new Date(0);
    // The host is pid 1 of another pid space: a container that shares the profile home.
    const foreign = await createRunDirectory(home, "run-container");
    patchRecord(foreign.path, { hostPid: 1, scope: "elsewhere|pid:[1]" });
    utimesSync(foreign.path, past, past);
    // The host is pid 1 of this pid space, and alive.
    const local = await createRunDirectory(home, "run-local");
    const init = await processIdentity(1);
    patchRecord(local.path, { hostPid: 1, hostStartedAt: typeof init === "string" ? undefined : init.startedAt });
    utimesSync(local.path, past, past);
    // Claimed by a sweeper that is pid 1.
    const claimed = await deadRun(home, "run-claimed");
    await nodeFs.rename(claimed.path, `${claimed.path}~1`);
    assert.deepEqual(await sweepDriverRuns({ profileHome: home, olderThanMs: 0 }), { stopped: 0, removed: 0, skipped: 3 });
  });

  it("record_that_cannot_be_read_is_skipped", async () => {
    const home = tmp();
    const past = new Date(0);
    const big = await createRunDirectory(home, "run-big");
    writeFileSync(join(big.path, "run.pid"), " ".repeat(1024 * 1024 + 1));
    utimesSync(big.path, past, past);
    let expected = 1;
    // Root reads any file.
    if (process.getuid?.() !== 0) {
      const denied = await createRunDirectory(home, "run-denied");
      await nodeFs.chmod(join(denied.path, "run.pid"), 0o000);
      utimesSync(denied.path, past, past);
      expected++;
    }
    assert.deepEqual(await sweepDriverRuns({ profileHome: home }), { stopped: 0, removed: 0, skipped: expected });
  });

  it("overlay_rewrites_do_not_grow_the_record", async () => {
    const home = tmp();
    const wt = repo();
    const dir = await createRunDirectory(home, "run-rewrites");
    await dir.overlay(wt, [
      { path: "a.json", content: "0" },
      { path: "b.json", content: "b" },
    ]);
    for (const content of ["1", "2", "2"]) await dir.overlay(wt, [{ path: "a.json", content }]);
    const files = (readRecord(dir.path).overlays as { files: Json[] }[]).flatMap((entry) => entry.files);
    assert.deepEqual(
      files.map(({ path, sha256, mtimeMs }) => ({ path, sha256, mtimeMs })),
      [
        { path: "b.json", sha256: sha("b"), mtimeMs: statSync(join(wt, "b.json")).mtimeMs },
        { path: "a.json", sha256: sha("2"), mtimeMs: statSync(join(wt, "a.json")).mtimeMs },
      ],
    );
    await dir.dispose();
  });

  it("overlay_too_large_to_record_writes_nothing", async () => {
    const wt = repo();
    const dir = await createRunDirectory(tmp(), "run-many");
    const deep = Array(4).fill("d".repeat(250)).join("/");
    const files = Array.from({ length: 1_100 }, (_, i) => ({ path: `${deep}/${i}.json`, content: "" }));
    await assert.rejects(dir.overlay(wt, files), /profile_invalid: the run's overlays list too many files/);
    assert.equal(existsSync(join(wt, "d".repeat(250))), false);
    assert.ok(!readFileSync(excludeOf(wt), "utf8").includes("prism-overlay"));
    await dir.overlay(wt, [{ path: "one.json", content: "1" }]);
    await dir.dispose();
  });

  it("file_rewritten_by_a_live_run_is_kept", async () => {
    const home = tmp();
    const wt = repo();
    await deadRun(home, "run-dead", wt, "same");
    rmSync(join(wt, ".vendor/config.json"));
    await delay(20);
    const live = await createRunDirectory(home, "run-live");
    await live.overlay(wt, [{ path: ".vendor/config.json", content: "same" }]);
    assert.deepEqual(await sweepDriverRuns({ profileHome: home }), { stopped: 0, removed: 1, skipped: 1 });
    assert.equal(readFileSync(join(wt, ".vendor/config.json"), "utf8"), "same");
    await live.dispose();
  });

  it("dead_runs_in_two_worktrees_of_one_repository_are_both_cleaned", async () => {
    const home = tmp();
    const main = repo();
    execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", "commit", "--allow-empty", "-qm", "init"], { cwd: main });
    const wt = join(real(tmp()), "wt");
    execFileSync("git", ["worktree", "add", "-q", wt], { cwd: main });
    await deadRun(home, "run-main", main);
    await deadRun(home, "run-linked", wt);
    assert.deepEqual(await sweepDriverRuns({ profileHome: home }), { stopped: 0, removed: 2, skipped: 0 });
    for (const at of [main, wt]) assert.equal(existsSync(join(at, ".vendor/config.json")), false);
    assert.ok(!readFileSync(excludeOf(main), "utf8").includes("prism-overlay"));
  });

  it("empty_file_of_an_interrupted_overlay_is_removed", async () => {
    const home = tmp();
    const wt = repo();
    const dir = await deadRun(home, "run-torn", wt);
    const finished = await deadRun(home, "run-finished");
    await finished.overlay(wt, [{ path: "emptied.json", content: "{}" }]);
    patchRecord(finished.path, { hostPid: await deadPid() });
    // As if the host died between creating the file and filling it.
    const [claim] = readRecord(dir.path).overlays as [{ files: Json[] }];
    patchRecord(dir.path, { overlays: [{ ...claim, files: claim.files.map(({ mtimeMs: _, ...file }) => file) }] });
    writeFileSync(join(wt, ".vendor/config.json"), "");
    // A finished overlay that is empty now was emptied by someone else.
    writeFileSync(join(wt, "emptied.json"), "");
    assert.deepEqual(await sweepDriverRuns({ profileHome: home }), { stopped: 0, removed: 2, skipped: 0 });
    assert.equal(existsSync(join(wt, ".vendor/config.json")), false);
    assert.equal(existsSync(join(wt, "emptied.json")), true);
  });

  it("removed_worktree_still_loses_its_block", async () => {
    const home = tmp();
    const main = repo();
    execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", "commit", "--allow-empty", "-qm", "init"], { cwd: main });
    const wt = join(real(tmp()), "wt");
    execFileSync("git", ["worktree", "add", "-q", wt], { cwd: main });
    await deadRun(home, "run-linked", wt);
    assert.match(readFileSync(excludeOf(main), "utf8"), /prism-overlay run-linked/);
    rmSync(wt, { recursive: true, force: true });
    assert.deepEqual(await sweepDriverRuns({ profileHome: home }), { stopped: 0, removed: 1, skipped: 0 });
    assert.ok(!readFileSync(excludeOf(main), "utf8").includes("prism-overlay"));
    assert.equal(existsSync(wt), false);
  });

  it("removed_repository_is_not_created_again", async () => {
    const home = tmp();
    const wt = repo();
    await deadRun(home, "run-gone", wt);
    rmSync(wt, { recursive: true, force: true });
    assert.deepEqual(await sweepDriverRuns({ profileHome: home }), { stopped: 0, removed: 1, skipped: 0 });
    assert.equal(existsSync(wt), false);
  });

  it("forged_record_does_not_delete_a_file_outside_the_block", async () => {
    const home = tmp();
    const victim = repo();
    writeFileSync(join(victim, "keep.txt"), "precious");
    const wt = repo();
    const claim = (exclude: string) => ({ worktree: victim, exclude, files: [{ path: "keep.txt", sha256: sha("precious") }] });
    // The victim repository has no block of this run.
    const plain = await deadRun(home, "run-forged");
    patchRecord(plain.path, { overlays: [claim(excludeOf(victim))] });
    // A block that lists the file exists, but in another repository than the victim's.
    const borrowed = await createRunDirectory(home, "run-borrowed");
    await borrowed.overlay(wt, [{ path: "keep.txt", content: "precious" }]);
    patchRecord(borrowed.path, { hostPid: await deadPid(), overlays: [claim(excludeOf(wt))] });
    // The victim holds a block of the run, but it does not list the file.
    const unlisted = await deadRun(home, "run-unlisted", victim);
    patchRecord(unlisted.path, { overlays: [claim(excludeOf(victim))] });
    // The record names another run than its directory.
    const renamed = await createRunDirectory(home, "run-renamed");
    patchRecord(renamed.path, { runId: "run-other", hostPid: await deadPid(), overlays: [claim(excludeOf(victim))] });
    assert.deepEqual(await sweepDriverRuns({ profileHome: home }), { stopped: 0, removed: 3, skipped: 1 });
    assert.equal(readFileSync(join(victim, "keep.txt"), "utf8"), "precious");
  });

  it("claimed_directory_is_retaken_only_after_its_sweeper_died", async () => {
    const home = tmp();
    const wt = repo();
    const dir = await deadRun(home, "run-claimed", wt);
    const sweeper = vendor();
    const claimed = `${dir.path}~${sweeper.pid}`;
    await nodeFs.rename(dir.path, claimed);
    assert.deepEqual(await sweepDriverRuns({ profileHome: home }), { stopped: 0, removed: 0, skipped: 1 });
    await nodeFs.rename(claimed, `${dir.path}~${await deadPid()}`);
    assert.deepEqual(await sweepDriverRuns({ profileHome: home }), { stopped: 0, removed: 1, skipped: 0 });
    assert.equal(existsSync(join(wt, ".vendor/config.json")), false);
  });

  it("concurrent_sweeps_remove_a_run_once", async () => {
    const home = tmp();
    const wt = repo();
    await deadRun(home, "run-one", wt);
    const [a, b] = await Promise.all([sweepDriverRuns({ profileHome: home }), sweepDriverRuns({ profileHome: home })]);
    assert.equal(a.removed + b.removed, 1);
    assert.deepEqual(readdirSync(join(home, "runs")), []);
  });

  it("overlay_is_recorded_and_excluded_before_its_files_exist", async () => {
    const home = tmp();
    const wt = repo();
    let seen: { record: unknown; exclude: string } | undefined;
    const fs: MaterializeFs = {
      ...nodeFs,
      writeFile: (async (path: string, data: string, opts: never) => {
        if (String(path).endsWith("config.json"))
          seen = { record: readRecord(join(home, "runs/run-order")).overlays, exclude: readFileSync(excludeOf(wt), "utf8") };
        return nodeFs.writeFile(path, data, opts);
      }) as MaterializeFs["writeFile"],
    };
    const dir = await createRunDirectory(home, "run-order", { fs });
    await dir.overlay(wt, [{ path: ".vendor/config.json", content: "{}" }]);
    assert.deepEqual(seen?.record, [{ worktree: wt, exclude: excludeOf(wt), files: [{ path: ".vendor/config.json", sha256: sha("{}") }] }]);
    assert.match(seen?.exclude ?? "", /^\/\.vendor\/config\.json$/m);
    await dir.dispose();
  });

  it("failed_second_overlay_keeps_the_first_one_excluded", async () => {
    const home = tmp();
    const wt = repo();
    const fs: MaterializeFs = {
      ...nodeFs,
      writeFile: (async (path: string, data: string, opts: never) => {
        if (String(path).endsWith("late.json")) writeFileSync(path, "raced");
        return nodeFs.writeFile(path, data, opts);
      }) as MaterializeFs["writeFile"],
    };
    const dir = await createRunDirectory(home, "run-twice", { fs });
    await dir.overlay(wt, [{ path: "first.json", content: "1" }]);
    await assert.rejects(dir.overlay(wt, [{ path: "late.json", content: "2" }]), /overlay_conflict/);
    assert.match(readFileSync(excludeOf(wt), "utf8"), /^\/first\.json$/m);
    assert.deepEqual(
      (readRecord(dir.path).overlays as { files: { path: string }[] }[]).flatMap((entry) => entry.files.map((file) => file.path)),
      ["first.json"],
    );
    await dir.dispose();
    assert.equal(readFileSync(join(wt, "late.json"), "utf8"), "raced");
    assert.ok(!readFileSync(excludeOf(wt), "utf8").includes("prism-overlay"));
  });
});
