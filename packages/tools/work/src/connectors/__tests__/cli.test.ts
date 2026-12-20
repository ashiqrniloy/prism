import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { assertMinVersion, compareVersions } from "../cli.js";
import { type AgentIdentity } from "../identity.js";
import { createCliRunner, createMicrosoft365CliAdapter, type WorkCliExecResult, WorkToolError } from "../index.js";

// Plan 265 Task 8 (tools-work TW-8): numeric version compare and a queue instead of a rejection.

const identity: AgentIdentity = {
  tenantId: "tenant-corp",
  userId: "worker-1",
  principal: { kind: "user", id: "worker-1" },
  scopes: ["Mail.Read"],
  issuedAt: new Date().toISOString(),
  verified: true,
};

const CONFIG_DIR = "/tmp/prism-cli-queue-test";

async function failedCall(call: () => unknown): Promise<WorkToolError> {
  try {
    await call();
  } catch (error) {
    assert.ok(error instanceof WorkToolError, `expected a WorkToolError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected the call to fail");
}

/** A runner whose exec seam holds every call until `releaseAll`, recording starts and the peak. */
function gatedRunner(limits: { maxConcurrency?: number; maxQueuedCalls?: number; timeoutMs?: number }) {
  const started: string[] = [];
  const gates: Array<() => void> = [];
  const signals: AbortSignal[] = [];
  let running = 0;
  let peak = 0;
  const runner = createCliRunner({
    binary: "/usr/bin/m365",
    configDir: CONFIG_DIR,
    limits,
    exec: async (argv, opts): Promise<WorkCliExecResult> => {
      started.push(argv[0]!);
      if (opts.signal) signals.push(opts.signal);
      running += 1;
      peak = Math.max(peak, running);
      await new Promise<void>((resolve) => gates.push(resolve));
      running -= 1;
      return { exitCode: 0, stdout: `"${argv[0]}"`, stderr: "" };
    },
  });
  const releaseAll = async () => {
    while (gates.length > 0 || running > 0) {
      for (const open of gates.splice(0)) open();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
  return { runner, started, signals, releaseAll, peak: () => peak };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("compareVersions", () => {
  it("compares numerically, strips v, and sorts a pre-release before its release", () => {
    assert.equal(compareVersions("v10.2.0", "9.0.0"), 1);
    assert.equal(compareVersions("9.0.0", "v10.2.0"), -1);
    assert.equal(compareVersions("v1.2.3", "1.2.3"), 0);
    assert.equal(compareVersions("1.10.0", "1.9.9"), 1);
    assert.equal(compareVersions("2.0.0-beta.1", "2.0.0"), -1);
    assert.equal(compareVersions("2.0.0-beta.2", "2.0.0-beta.10"), -1);
    assert.equal(compareVersions("2.0.0-1", "2.0.0-alpha"), -1);
    assert.equal(compareVersions("2.0.0+build.5", "2.0.0"), 0);
    assert.equal(compareVersions("gws 0.22.5", "0.22.0"), 1);
  });

  it("an unparseable version fails ERR_PRISM_WORK_VERSION naming the value", () => {
    assert.throws(
      () => compareVersions("nightly", "1.0.0"),
      (error: unknown) => error instanceof WorkToolError && error.code === "ERR_PRISM_WORK_VERSION" && error.message.includes('"nightly"'),
    );
    assert.throws(() => assertMinVersion("10.2", "9.0.0"), /Unparseable CLI version: "10.2"/);
    assert.doesNotThrow(() => assertMinVersion("anything", undefined));
  });

  it("cli_version_ten_satisfies_nine (probe)", async () => {
    const adapter = createMicrosoft365CliAdapter({
      binary: "/usr/bin/m365",
      identity,
      configDir: CONFIG_DIR,
      minVersion: "9.0.0",
      runner: { exec: async () => ({ exitCode: 0, stdout: '"v10.2.0"', stderr: "" }) },
    });
    assert.equal(await adapter.ensureReady(), "v10.2.0");
    const old = createMicrosoft365CliAdapter({
      binary: "/usr/bin/m365",
      identity,
      configDir: CONFIG_DIR,
      minVersion: "11.0.0",
      runner: { exec: async () => ({ exitCode: 0, stdout: '"v10.2.0"', stderr: "" }) },
    });
    assert.equal((await failedCall(() => old.ensureReady())).code, "ERR_PRISM_WORK_VERSION");
  });
});

describe("CLI call queue", () => {
  it("cli_calls_past_cap_queue (probe)", async () => {
    let running = 0;
    let peak = 0;
    const runner = createCliRunner({
      binary: "/usr/bin/m365",
      configDir: CONFIG_DIR,
      limits: { maxConcurrency: 2 },
      exec: async (argv) => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running -= 1;
        if (argv[0] === "version") return { exitCode: 0, stdout: '"v11.7.0"', stderr: "" };
        return { exitCode: 0, stdout: "[]", stderr: "" };
      },
    });
    const adapter = createMicrosoft365CliAdapter({ binary: "/usr/bin/m365", identity, configDir: CONFIG_DIR, runner });
    await adapter.ensureReady();
    const results = await Promise.allSettled([1, 2, 3, 4].map(() => adapter.runOp("mail.list", {})));
    assert.deepEqual(
      results.map((r) => r.status),
      ["fulfilled", "fulfilled", "fulfilled", "fulfilled"],
    );
    assert.equal(peak, 2);
  });

  it("waiters run in FIFO order and the timeout clock starts at spawn", async () => {
    const g = gatedRunner({ maxConcurrency: 1, timeoutMs: 60_000 });
    const calls = ["a", "b", "c"].map((name) => g.runner.exec([name]));
    await tick();
    assert.deepEqual(g.started, ["a"]);
    await g.releaseAll();
    assert.deepEqual(
      (await Promise.all(calls)).map((r) => r.stdout),
      ['"a"', '"b"', '"c"'],
    );
    assert.deepEqual(g.started, ["a", "b", "c"]);
    assert.equal(g.peak(), 1);
    // Each call got its own timeout signal, created when it was spawned.
    assert.equal(new Set(g.signals).size, 3);
  });

  it("cli_queue_is_bounded", async () => {
    const g = gatedRunner({ maxConcurrency: 1, maxQueuedCalls: 1 });
    const first = g.runner.exec(["a"]);
    const queued = g.runner.exec(["b"]);
    const error = await failedCall(() => g.runner.exec(["c"]));
    assert.equal(error.code, "ERR_PRISM_WORK_BUSY");
    assert.match(error.message, /maxQueuedCalls 1/);
    await g.releaseAll();
    await Promise.all([first, queued]);
    assert.deepEqual(g.started, ["a", "b"]);
  });

  it("aborted_waiter_leaves_queue", async () => {
    const g = gatedRunner({ maxConcurrency: 1, maxQueuedCalls: 1 });
    const first = g.runner.exec(["a"]);
    const controller = new AbortController();
    const waiting = g.runner.exec(["b"], { signal: controller.signal });
    controller.abort();
    const error = await failedCall(() => waiting);
    assert.equal(error.code, "ERR_PRISM_WORK_ABORTED");
    // The aborted waiter freed its queue place: another call can queue, and it runs next.
    const next = g.runner.exec(["c"]);
    await g.releaseAll();
    await Promise.all([first, next]);
    assert.deepEqual(g.started, ["a", "c"]);
  });

  it("an already-aborted call never queues, and maxConcurrency 0 runs nothing", async () => {
    const g = gatedRunner({ maxConcurrency: 1 });
    const controller = new AbortController();
    controller.abort();
    assert.equal((await failedCall(() => g.runner.exec(["a"], { signal: controller.signal }))).code, "ERR_PRISM_WORK_ABORTED");
    const none = gatedRunner({ maxConcurrency: 0 });
    assert.equal((await failedCall(() => none.runner.exec(["a"]))).code, "ERR_PRISM_WORK_LIMIT");
    assert.deepEqual([...g.started, ...none.started], []);
  });

  it("a failing call hands its slot to the next waiter", async () => {
    let n = 0;
    const runner = createCliRunner({
      binary: "/usr/bin/m365",
      configDir: CONFIG_DIR,
      limits: { maxConcurrency: 1 },
      exec: async () => {
        n += 1;
        if (n === 1) throw new WorkToolError("ERR_PRISM_WORK_SPAWN", "spawn ENOENT");
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    });
    const [a, b] = await Promise.allSettled([runner.exec(["a"]), runner.exec(["b"])]);
    assert.equal(a.status, "rejected");
    assert.equal(b.status, "fulfilled");
  });
});
