import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { harness } from "./fixtures/harness.js";

const here = dirname(fileURLToPath(import.meta.url));
const posix = process.platform !== "win32";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Waits up to `ms` for the group to empty (`kill(-pgid, 0)` still counts a zombie until init reaps it). */
async function groupGone(pgid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      process.kill(-pgid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      throw error;
    }
    if (Date.now() >= deadline) return false;
    await Bun.sleep(20);
  }
}

/** Starts the fixture host, waits for its vendor to be ready, and returns the vendor's pids. */
async function startHost(mode: "exit" | "wait") {
  const dir = mkdtempSync(join(tmpdir(), "pd-host-exit-"));
  const out = join(dir, "pids");
  const host = spawn(process.execPath, [join(here, "fixtures/host-exit/host.ts"), mode, out], { stdio: "ignore" });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    host.once("exit", (code, signal) => resolve({ code, signal })),
  );
  const deadline = Date.now() + 15_000;
  while (!existsSync(out) || readFileSync(out, "utf8").split(" ").length < 2) {
    if (Date.now() >= deadline) throw new Error("fixture host never reported its vendor");
    await Bun.sleep(20);
  }
  const [leader, sleeper] = readFileSync(out, "utf8").split(" ").map(Number) as [number, number];
  return { host, exited, leader, sleeper, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

async function killLeftovers(pgid: number): Promise<void> {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

test.skipIf(!posix)(
  "host_exit_terminates_vendor_group",
  async () => {
    const { exited, leader, sleeper, cleanup } = await startHost("exit");
    try {
      expect((await exited).code).toBe(0);
      expect(await groupGone(leader, 3000)).toBe(true);
      expect(alive(sleeper)).toBe(false);
    } finally {
      await killLeftovers(leader);
      cleanup();
    }
  },
  30_000,
);

test.skipIf(!posix)(
  "sigterm_to_host_terminates_vendor_group",
  async () => {
    const { host, exited, leader, sleeper, cleanup } = await startHost("wait");
    try {
      host.kill("SIGTERM");
      // The listener re-raises the default action: the host still stops on the signal.
      expect((await exited).signal).toBe("SIGTERM");
      expect(await groupGone(leader, 3000)).toBe(true);
      expect(alive(sleeper)).toBe(false);
    } finally {
      await killLeftovers(leader);
      cleanup();
    }
  },
  30_000,
);

test.skipIf(!posix)("host_exit_listeners_are_installed_once_and_removed_with_the_last_run", async () => {
  const before = { exit: process.listenerCount("exit"), term: process.listenerCount("SIGTERM"), hup: process.listenerCount("SIGHUP") };
  const vendor = `import {createInterface} from 'node:readline';
createInterface({input:process.stdin}).once('line',()=>console.log(JSON.stringify({kind:'notice',level:'info',code:'ready',message:'go'})));
process.stdin.on('end',()=>process.exit(0));setInterval(()=>{},30000);`;
  const ready: Array<() => void> = [];
  const make = () => {
    const started = new Promise<void>((resolve) => ready.push(resolve));
    const index = ready.length - 1;
    return {
      started,
      harness: harness({
        source: vendor,
        adapter: (base) => ({
          ...base,
          abort: [{ signal: "SIGTERM" }],
          decode(frame) {
            const decoded = base.decode(frame);
            if (decoded.activity.some((a) => a.kind === "notice" && a.code === "ready")) ready[index]?.();
            return decoded;
          },
        }),
      }),
    };
  };
  const a = make();
  const b = make();
  const [ha, hb] = await Promise.all([a.harness, b.harness]);
  const ca = new AbortController();
  const cb = new AbortController();
  try {
    const runs = [ha.session.run("go", { signal: ca.signal }), hb.session.run("go", { signal: cb.signal })];
    await Promise.all([a.started, b.started]);
    expect(process.listenerCount("exit")).toBe(before.exit + 1);
    expect(process.listenerCount("SIGTERM")).toBe(before.term + 1);
    expect(process.listenerCount("SIGHUP")).toBe(before.hup + 1);
    ca.abort("done");
    await runs[0];
    expect(process.listenerCount("SIGTERM")).toBe(before.term + 1);
    cb.abort("done");
    await runs[1];
    expect(process.listenerCount("exit")).toBe(before.exit);
    expect(process.listenerCount("SIGTERM")).toBe(before.term);
    expect(process.listenerCount("SIGHUP")).toBe(before.hup);
  } finally {
    await ha.close();
    await hb.close();
  }
});
