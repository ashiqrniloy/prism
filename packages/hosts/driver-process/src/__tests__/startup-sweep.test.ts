import { afterEach, expect, test } from "bun:test";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sweepDriverRuns } from "@arnilo/prism/driver-kit";
import { harness } from "./fixtures/harness.js";

const here = dirname(fileURLToPath(import.meta.url));
const posix = process.platform !== "win32";
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "pd-sweep-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!done()) {
    if (Date.now() >= deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(20);
  }
}

/** Starts a host with a live vendor and an overlay in `worktree`, then kills the host with SIGKILL. */
async function killedHost(worktree: string) {
  const out = join(tmp(), "pids");
  const host: ChildProcess = spawn(process.execPath, [join(here, "fixtures/host-exit/host.ts"), "wait", out, worktree], {
    stdio: "ignore",
  });
  const exited = new Promise((done) => host.once("exit", done));
  cleanups.push(() => host.kill("SIGKILL"));
  await until(() => existsSync(out) && readFileSync(out, "utf8").split(" ").length === 2, "the fixture host never reported its vendor");
  const leader = Number(readFileSync(out, "utf8").split(" ")[0]);
  cleanups.push(() => {
    if (groupAlive(leader)) process.kill(-leader, "SIGKILL");
  });
  const home = readFileSync(`${out}.home`, "utf8");
  // <harness root>/<driver>/<profile>/home
  cleanups.push(() => rmSync(resolve(home, "../../.."), { recursive: true, force: true }));
  const run = join(home, "runs", readdirSync(join(home, "runs"))[0] as string);
  await until(() => readFileSync(join(run, "run.pid"), "utf8").includes("vendorPgid"), "the vendor was never recorded");
  host.kill("SIGKILL");
  await exited;
  return { leader, home };
}

test.skipIf(!posix)(
  "sigkilled_host_leaves_group_that_the_sweep_stops",
  async () => {
    const worktree = tmp();
    execFileSync("git", ["init", "-q"], { cwd: worktree });
    const { leader, home } = await killedHost(worktree);
    const overlay = join(worktree, ".vendor/config.json");
    const exclude = join(worktree, ".git/info/exclude");
    expect(groupAlive(leader)).toBe(true);
    expect(existsSync(overlay)).toBe(true);
    expect(readFileSync(exclude, "utf8")).toContain("prism-overlay");

    expect(await sweepDriverRuns({ profileHome: home })).toEqual({ stopped: 1, removed: 1, skipped: 0 });

    expect(groupAlive(leader)).toBe(false);
    expect(existsSync(overlay)).toBe(false);
    expect(readFileSync(exclude, "utf8")).not.toContain("prism-overlay");
    expect(readdirSync(join(home, "runs"))).toEqual([]);
  },
  30_000,
);

const notices = (events: readonly unknown[]): string[] =>
  events.flatMap((event) => {
    const text = JSON.stringify(event);
    return text.includes("driver_runs_swept") || text.includes("driver_sweep_failed") ? [text] : [];
  });

test("first_run_of_a_profile_sweeps_once_and_reports_it", async () => {
  const h = await harness({ config: { graceMs: 1000 } });
  try {
    const runs = join(h.root, "test-process-driver/me/home/runs");
    const past = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const leaveOld = (name: string) => {
      mkdirSync(join(runs, name), { recursive: true });
      utimesSync(join(runs, name), past, past);
    };
    leaveOld("old-one");
    await h.session.run("go");
    expect(notices(h.events)).toHaveLength(1);
    expect(notices(h.events)[0]).toContain("stopped 0, removed 1, skipped 0");
    expect(readdirSync(runs)).toEqual([]);
    leaveOld("old-two");
    await h.session.run("go");
    expect(notices(h.events)).toHaveLength(1);
    expect(readdirSync(runs)).toEqual(["old-two"]);
  } finally {
    await h.close();
  }
});

test.skipIf(!posix)("failed_sweep_is_reported_and_the_run_completes", async () => {
  const h = await harness({ config: { graceMs: 1000 } });
  const home = join(h.root, "test-process-driver/me/home");
  try {
    // A listing that fails without breaking the run's own directory: `runs` may be entered but not read.
    mkdirSync(join(home, "runs"), { recursive: true });
    execFileSync("chmod", ["300", join(home, "runs")]);
    const result = await h.session.run("go");
    expect(result.status).toBe("completed");
    if (process.getuid?.() !== 0) expect(notices(h.events)[0]).toContain("driver_sweep_failed");
  } finally {
    execFileSync("chmod", ["700", join(home, "runs")]);
    await h.close();
  }
});
