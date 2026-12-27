/**
 * Plan 221 Task 2: the Sleep runner (cursors, leases, budgets), the `forget` job (the retired `memory:maintain` pass),
 * the `memory:sleep` command, `memory.system.sleep()`, the `memory.sleep.completed` event and the retired command.
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAgent, definePackage, type JsonObject } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta } from "@arnilo/prism/testing";
import { createMemoryLeaseStore } from "@arnilo/prism-extensions/workflows";
import { createMemoryVectorStore, type VectorStore } from "@arnilo/prism-memory-system/core";
import { MemorySystemError } from "../../components.js";
import memorySystem, { MEMORY_SYSTEM_SERVICE, type MemorySystemService } from "../../index.js";
import { resolveLifecycleConfig } from "../../ltm/config.js";
import { createLongTermMemory } from "../../ltm/create.js";
import { createFabricLifecycle } from "../../ltm/lifecycle/index.js";
import { runMaintenance } from "../../ltm/lifecycle/maintain.js";
import { createMemory } from "../../ltm/memory.js";
import { readSleepCursor } from "../cursor.js";
import { createForgetJob } from "../forget.js";
import type { SleepJob, SleepScope } from "../jobs.js";
import { SLEEP_LEASE_NAMESPACE, sleepLeaseKey } from "../lease.js";
import { createSleepRunner } from "../runner.js";

/** A store whose metadata scans are counted, so a no-op run can prove it read nothing but its cursor. */
function countingStore() {
  const base = createMemoryVectorStore();
  const counts = { scans: 0 };
  const store: VectorStore & { scopeMarks: NonNullable<VectorStore["scopeMarks"]> } = {
    ...base,
    async scanMetadata(query) {
      counts.scans += 1;
      return base.scanMetadata(query);
    },
  };
  return { store, counts };
}

/** A model-calling job that counts its runs and charges one call per item. */
function fakeModelJob(): SleepJob<SleepScope> & { runs: number; selects: number } {
  const job = {
    name: "forget" as const,
    usesModel: true,
    runs: 0,
    selects: 0,
    async select(cursor: { changes?: number } | undefined, scope: SleepScope) {
      job.selects += 1;
      const changes = await storeOf
        .get(scope)
        ?.scopeCounter?.get({ tenantId: scope.tenantId, resourceId: scope.resourceId, name: "changes" });
      return { items: cursor?.changes === changes ? [] : [scope], position: { changes } };
    },
    async run(items: readonly SleepScope[], budget: import("../jobs.js").SleepBudget) {
      job.runs += 1;
      let calls = 0;
      for (const _ of items) {
        if (budget.remainingCalls() === 0) return { read: 0, written: 0, rejected: 0, calls, complete: false };
        budget.charge({ inputTokens: 10, outputTokens: 2 });
        calls += 1;
      }
      return { read: items.length, written: 0, rejected: 0, calls, complete: true };
    },
  };
  return job;
}
const storeOf = new Map<SleepScope, VectorStore>();

function scopeOn(store: VectorStore, resourceId = "r", index = 0): SleepScope {
  const scope = { tenantId: "t", resourceId, index };
  storeOf.set(scope, store);
  return scope;
}

async function write(store: VectorStore, resourceId = "r", text = "Rollback drains the canary pool") {
  const memory = createMemory({ tenantId: "t", resourceId, threadId: "s", vectorStore: store });
  const fabric = createLongTermMemory({ memory, vectorStore: store, consolidate: false, clock: () => 0 });
  return fabric.remember({ kind: "fact", content: text, key: `k.${text.length}.${Math.random()}` });
}

describe("Sleep runner (plan 221 Task 2)", () => {
  it("sleep_reads_only_changes_since_cursor_and_noop_makes_no_call", async () => {
    const { store, counts } = countingStore();
    const memory = createMemory({ tenantId: "t", resourceId: "r", threadId: "s", vectorStore: store });
    const fabric = createLongTermMemory({ memory, vectorStore: store, consolidate: false, clock: () => 0 });
    await fabric.remember({ kind: "fact", content: "Rollback drains the canary pool", key: "rollback.order" });

    // The first sleep reads the scope (the cursor is new) and archives nothing.
    const first = await fabric.sleep();
    assert.equal(first.jobs.forget?.read, 1);
    assert.equal(first.jobs.forget?.written, 0);
    assert.equal(first.calls, 0);
    const scans = counts.scans;
    assert.ok(scans > 0);

    // Nothing changed: the second sleep reads its cursor and positions, never the notes.
    const second = await fabric.sleep();
    assert.equal(counts.scans, scans);
    assert.deepEqual(second.jobs.forget, { read: 0, written: 0, rejected: 0, calls: 0 });
    assert.equal(second.calls, 0);

    // A write moves the change sequence; the next sleep reads again.
    await fabric.remember({ kind: "fact", content: "CI runs bun with a timeout", key: "ci.runner" });
    const third = await fabric.sleep();
    assert.equal(third.jobs.forget?.read, 2);
    assert.ok(counts.scans > scans);

    // A model job on a quiet scope is never run, so it makes no call.
    const modelStore = createMemoryVectorStore();
    await write(modelStore);
    const job = fakeModelJob();
    const scope = scopeOn(modelStore);
    const runner = createSleepRunner({ store: modelStore, scopes: [scope], jobs: [job as SleepJob<unknown>] });
    assert.equal((await runner.run()).calls, 1);
    const quiet = await runner.run();
    assert.equal(quiet.calls, 0);
    assert.equal(job.runs, 1);
    assert.equal(job.selects, 2);
  });

  it("second_sleep_for_scope_refused_while_leased", async () => {
    // In-process lease (no leases service): a run holding the scope refuses a second one.
    const store = createMemoryVectorStore();
    await write(store);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: SleepJob<SleepScope> = {
      name: "forget",
      usesModel: false,
      select: async (_cursor, scope) => ({ items: [scope], position: {} }),
      run: async () => {
        await gate;
        return { read: 0, written: 0, rejected: 0, calls: 0, complete: true };
      },
    };
    const scope = scopeOn(store);
    const runner = createSleepRunner({ store, scopes: [scope], jobs: [slow as SleepJob<unknown>] });
    const held = runner.run();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await assert.rejects(runner.run(), (error: unknown) => error instanceof MemorySystemError && error.code === "sleep_in_progress");
    release();
    await held;
    // Released: the scope sleeps again.
    assert.deepEqual((await runner.run()).scopes, ["r"]);

    // A leases service: a live lease held elsewhere refuses the scope.
    const leases = createMemoryLeaseStore();
    const other = await leases.tryAcquireLease({
      namespace: SLEEP_LEASE_NAMESPACE,
      key: sleepLeaseKey("t", "r"),
      ownerId: "x",
      ttlMs: 60_000,
    });
    assert.ok(other);
    const leased = createSleepRunner({ store, scopes: [scope], jobs: [slow as SleepJob<unknown>], leases: () => leases });
    await assert.rejects(leased.run(), (error: unknown) => error instanceof MemorySystemError && error.code === "sleep_in_progress");
    await leases.releaseLease({ namespace: SLEEP_LEASE_NAMESPACE, key: sleepLeaseKey("t", "r"), ownerId: "x", token: other.token });
    const ok = leased.run();
    release();
    assert.deepEqual((await ok).scopes, ["r"]);

    // An expired lease row held under a different owner scope throws LeaseConflictError in the store: Sleep reads it as
    // sleep_in_progress, never as a crash (Task 1 constraint a).
    const foreign = createMemoryLeaseStore();
    await foreign.tryAcquireLease({
      namespace: SLEEP_LEASE_NAMESPACE,
      key: sleepLeaseKey("t", "r"),
      ownerId: "y",
      ttlMs: 1,
      tenantId: "other",
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const conflicted = createSleepRunner({ store, scopes: [scope], jobs: [slow as SleepJob<unknown>], leases: () => foreign });
    await assert.rejects(conflicted.run(), (error: unknown) => error instanceof MemorySystemError && error.code === "sleep_in_progress");

    // A partly held run sleeps the free scope and lists the held one.
    const second = scopeOn(store, "q", 1);
    await write(store, "q");
    const blocker = await leases.tryAcquireLease({
      namespace: SLEEP_LEASE_NAMESPACE,
      key: sleepLeaseKey("t", "q"),
      ownerId: "z",
      ttlMs: 60_000,
    });
    assert.ok(blocker);
    const partial = await createSleepRunner({
      store,
      scopes: [scope, second],
      jobs: [slow as SleepJob<unknown>],
      leases: () => leases,
    }).run();
    assert.deepEqual(partial.scopes, ["r"]);
    assert.deepEqual(partial.refused, ["q"]);
  });

  it("budget_stop_leaves_cursor_at_completed_work", async () => {
    const store = createMemoryVectorStore();
    await write(store, "a");
    await write(store, "b");
    const a = scopeOn(store, "a", 0);
    const b = scopeOn(store, "b", 1);

    // maxModelCalls: one call is left, so scope a completes and scope b keeps its old cursor.
    const job = fakeModelJob();
    const runner = createSleepRunner({ store, scopes: [a, b], jobs: [job as SleepJob<unknown>], maxModelCalls: 5 });
    const stopped = await runner.run({ maxModelCalls: 1 });
    assert.equal(stopped.stoppedBy, "maxModelCalls");
    assert.equal(stopped.calls, 1);
    assert.deepEqual(stopped.usage, { inputTokens: 10, outputTokens: 2 });
    assert.ok((await readSleepCursor(store, a)).forget !== undefined);
    assert.equal((await readSleepCursor(store, b)).forget, undefined);
    // A per-run value narrows the configured cap; it never raises it.
    const capped = await runner.run({ maxModelCalls: 1_000 });
    assert.equal(capped.calls, 1);
    assert.ok((await readSleepCursor(store, b)).forget !== undefined);

    // maxMillis: a fake clock passes the deadline after the first scope.
    const other = createMemoryVectorStore();
    await write(other, "a");
    await write(other, "b");
    let now = 0;
    const slowForget: SleepJob<SleepScope> = {
      name: "forget",
      usesModel: false,
      select: async (_cursor, scope) => ({ items: [scope], position: { changes: 1, sessions: 0 } }),
      run: async () => {
        now += 1_000;
        return { read: 1, written: 0, rejected: 0, calls: 0, complete: true };
      },
    };
    const timed = createSleepRunner({
      store: other,
      scopes: [scopeOn(other, "a", 0), scopeOn(other, "b", 1)],
      jobs: [slowForget as SleepJob<unknown>],
      maxMillis: 500,
      now: () => now,
    });
    const report = await timed.run();
    assert.equal(report.stoppedBy, "maxMillis");
    assert.equal(report.jobs.forget?.read, 1);
    assert.deepEqual((await readSleepCursor(other, { tenantId: "t", resourceId: "a", index: 0 })).forget, { changes: 1, sessions: 0 });
    assert.equal((await readSleepCursor(other, { tenantId: "t", resourceId: "b", index: 1 })).forget, undefined);
  });

  it("forget_job_matches_retired_maintain_behaviour", async () => {
    // Two identical stores over budget: the forget job's counts equal the retired pass's, and the same notes survive.
    const lifecycle = resolveLifecycleConfig({ capacity: { project: { notes: 2, tokens: 10_000 } } });
    const contents = ["Rollback drains the canary pool", "Rollback drains the canary pool first", "CI runs bun", "The gate reads budgets"];
    const build = async () => {
      const store = createMemoryVectorStore();
      const memory = createMemory({ tenantId: "t", resourceId: "r", threadId: "s", vectorStore: store });
      const fabric = createLongTermMemory({ memory, vectorStore: store, consolidate: false, lifecycle, clock: () => 0 });
      for (const [index, content] of contents.entries()) await fabric.remember({ kind: "fact", content, key: `k${index < 2 ? 0 : index}` });
      return { store, memory, fabric };
    };
    const retired = await build();
    const deps = {
      memories: [retired.memory],
      levels: ["project" as const],
      lifecycles: [createFabricLifecycle(retired.memory)],
      store: retired.store,
      lifecycle,
      clock: () => 0,
    };
    const { scanned, ...expected } = await runMaintenance(deps);
    const slept = await build();
    const report = await slept.fabric.sleep({ jobs: ["forget"] });
    assert.deepEqual(report.jobs.forget?.detail, expected);
    assert.equal(report.jobs.forget?.read, scanned);
    assert.equal(report.jobs.forget?.written, expected.archived + expected.merged + expected.evicted);
    assert.ok(expected.merged + expected.evicted > 0, "the fixture exercises capacity");
    const live = async (store: VectorStore) =>
      ((await store.scanMetadata?.({ scope: { tenantId: "t", resourceId: "r" }, limit: 50 }))?.rows ?? [])
        .filter((row) => row.metadata?.status !== "archived")
        .map((row) => (row.metadata as JsonObject | undefined)?.fabric && row.id).length;
    assert.equal(await live(slept.store), await live(retired.store));
    // The job is the registry's interface: it can be built directly, and makes no model call.
    const job = createForgetJob(deps);
    assert.equal(job.usesModel, false);
  });

  it("unknown_scope_and_job_fail_named", async () => {
    const store = createMemoryVectorStore();
    const memory = createMemory({ tenantId: "t", resourceId: "r", threadId: "s", vectorStore: store });
    const fabric = createLongTermMemory({ memory, vectorStore: store });
    await assert.rejects(
      fabric.sleep({ scopes: ["nope"] }),
      (error: unknown) => error instanceof MemorySystemError && error.code === "sleep_scope_unknown",
    );
    await assert.rejects(
      fabric.sleep({ jobs: ["dream"] }),
      (error: unknown) => error instanceof MemorySystemError && error.code === "sleep_job_unknown",
    );
  });
});

describe("Sleep package surface (plan 221 Task 2)", () => {
  async function agentWith(sleep: JsonObject | false) {
    const root = await mkdtemp(join(tmpdir(), "prism-sleep-"));
    let service: MemorySystemService | undefined;
    const events: { name: string; data: unknown }[] = [];
    const probe = definePackage({
      name: "sleep-probe",
      version: "0.0.0",
      requires: { api: 4 },
      setup(prism) {
        prism.hooks.on("session.opened", () => {
          service = prism.services.consume<MemorySystemService>(MEMORY_SYSTEM_SERVICE);
        });
        prism.hooks.on("package.event", (event) => {
          events.push({ name: String((event as { name?: unknown }).name), data: (event as { data?: unknown }).data });
        });
      },
    });
    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      packages: [
        mockProvider([[providerTextDelta("ok"), providerDone()]]),
        memorySystem({ stm: false, ltm: { tools: { root }, consolidate: false }, sleep }),
        probe(),
      ],
    });
    await agent.session({ id: "sleep", create: true });
    return { agent, root, events, service: () => service };
  }

  it("memory_sleep_command_service_and_completed_event", async () => {
    const { agent, root, events, service } = await agentWith({ maxModelCalls: 3 });
    try {
      const result = (await agent.commands.run("memory:sleep", { jobs: ["forget"] })) as JsonObject;
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.ok(typeof result.text === "string" && result.text.startsWith("Slept "));
      assert.deepEqual(Object.keys(result.jobs as JsonObject), ["forget"]);
      const completed = events.filter((event) => event.name.endsWith("memory.sleep.completed"));
      assert.equal(completed.length, 1, JSON.stringify(events.map((event) => event.name)));
      const data = completed[0]?.data as JsonObject;
      assert.ok(Array.isArray(data.scopes) && data.scopes.length > 0);
      assert.equal(data.calls, 0);
      // The service runs the same pass, with no session, and emits the same event.
      const system = service();
      assert.ok(system);
      const report = await system.sleep({ jobs: ["forget"] });
      assert.equal(report.calls, 0);
      assert.equal(events.filter((event) => event.name.endsWith("memory.sleep.completed")).length, 2);
      // Bad arguments and unknown scopes fail named, not as crashes.
      const unknown = (await agent.commands.run("memory:sleep", { scopes: ["nope"] })) as JsonObject;
      assert.deepEqual([unknown.ok, unknown.reason], [false, "sleep_scope_unknown"]);
    } finally {
      await agent.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("maintain_command_retired_with_hint", async () => {
    const { agent, root } = await agentWith(false);
    try {
      const result = (await agent.commands.run("memory:maintain", {})) as JsonObject;
      assert.equal(result.ok, false);
      assert.equal(result.reason, "maintain_retired");
      assert.equal(result.hint, 'memory:sleep { jobs: ["forget"] }');
      // Without the sleep component there is no memory:sleep command.
      assert.ok(!agent.commands.list().some((command) => command.name === "memory:sleep"));
    } finally {
      await agent.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Sleep example (plan 221 Task 2)", () => {
  it("sleep_example_runs_on_fake_clock", () => {
    const result = spawnSync(process.execPath, ["examples/memory-sleep.ts", "--json"], {
      cwd: resolve(import.meta.dirname, "..", "..", "..", "..", "..", ".."),
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}") as {
      nights: { read: number; calls: number }[];
      quietRead: number;
      events: number;
    };
    assert.deepEqual(
      report.nights.map((night) => night.read),
      [1, 2, 3],
    );
    assert.ok(report.nights.every((night) => night.calls === 0));
    assert.equal(report.quietRead, 0);
    assert.equal(report.events, 4);
  });
});
