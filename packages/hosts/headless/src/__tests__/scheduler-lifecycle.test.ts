import { expect, test } from "bun:test";
import { createAgent, createMemorySessionStore, type ModelProvider } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { providerDone, providerTextDelta } from "@arnilo/prism/testing";
import { createMemoryCheckpointStore } from "@arnilo/prism-extensions/workflows";
import { createHostLifecycle } from "@arnilo/prism-hosts/kit";
import { createScheduler, type SchedulerClock, type SchedulerErrorContext } from "../index.js";

function fakeClock() {
  let now = Date.parse("2026-10-13T00:00:00Z");
  const waiters = new Set<{ at: number; resolve(): void }>();
  const clock: SchedulerClock = {
    now: () => now,
    sleep(ms, signal) {
      return new Promise<void>((resolve) => {
        const done = () => {
          waiters.delete(waiter);
          resolve();
        };
        const waiter = { at: now + ms, resolve: done };
        waiters.add(waiter);
        signal.addEventListener("abort", done, { once: true });
        if (signal.aborted) done();
      });
    },
  };
  return {
    clock,
    advance(ms: number) {
      now += ms;
      for (const waiter of [...waiters]) if (waiter.at <= now) waiter.resolve();
    },
  };
}

async function until(check: () => Promise<boolean> | boolean) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("scheduler did not settle");
}

async function slowAgent(started: () => void) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const provider: ModelProvider = {
    id: "mock",
    async *generate(request) {
      started();
      await Promise.race([
        released,
        new Promise<void>((_, reject) => {
          request.signal?.addEventListener("abort", () => reject(request.signal?.reason ?? new Error("aborted")), { once: true });
        }),
      ]);
      yield providerTextDelta("finished");
      yield providerDone();
    },
  };
  const agent = await createAgent({
    model: { provider: "mock", model: "demo" },
    slots: { store: createMemorySessionStore() },
    packages: [providerPackage("slow-scheduler", [provider])],
  });
  return { agent, release };
}

test("scheduler_drain_finishes_running_firing_and_claims_no_new", async () => {
  const time = fakeClock();
  let started!: () => void;
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const { agent, release } = await slowAgent(started);
  const lifecycle = createHostLifecycle({ drainTimeoutMs: 100 });
  const scheduler = createScheduler({
    checkpoints: createMemoryCheckpointStore(),
    leases: false,
    ownership: {},
    clock: time.clock,
    lifecycle,
    targets: { job: { kind: "agent", agent, input: "run" } },
    limits: { maxConcurrentFirings: 1 },
  });
  for (const id of ["a", "b"]) await scheduler.schedule({ id, target: "job", at: time.clock.now() + 10 });
  scheduler.start();
  time.advance(10);
  await running;
  const drained = lifecycle.drain();
  release();
  expect(await drained).toMatchObject({ finished: 1, aborted: 0 });
  await until(async () => (await scheduler.list()).find((row) => row.id === "a")?.lastFiring?.status === "completed");
  const rows = await scheduler.list();
  expect(rows.find((row) => row.id === "b")?.lastFiring).toBeUndefined();
  expect(rows.find((row) => row.id === "b")?.status).toBe("active");
  await scheduler.stop();
  await agent.dispose();
});

test("drain_aborts_firing_with_host_draining_reason", async () => {
  const time = fakeClock();
  let started!: () => void;
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const { agent, release } = await slowAgent(started);
  const lifecycle = createHostLifecycle({ drainTimeoutMs: 20 });
  const errors: [unknown, SchedulerErrorContext][] = [];
  const scheduler = createScheduler({
    checkpoints: createMemoryCheckpointStore(),
    leases: false,
    ownership: {},
    clock: time.clock,
    lifecycle,
    targets: { job: { kind: "agent", agent, input: "run" } },
    onError: (error, context) => errors.push([error, context]),
  });
  await scheduler.schedule({ id: "a", target: "job", at: time.clock.now() + 10 });
  scheduler.start();
  time.advance(10);
  await running;
  expect(await lifecycle.drain()).toMatchObject({ finished: 0, aborted: 1 });
  await until(async () => (await scheduler.list())[0]?.lastFiring?.status === "failed");
  expect((await scheduler.list())[0]?.lastFiring).toMatchObject({ status: "failed", reason: "host_draining" });
  expect(errors.some(([error]) => (error as { code?: unknown }).code === "host_draining")).toBe(true);
  release();
  await scheduler.stop();
  await agent.dispose();
});
