import { expect, test } from "bun:test";
import { createMemorySessionStore } from "@arnilo/prism";
import { createMemoryCheckpointStore } from "@arnilo/prism-extensions/workflows";
import { createScheduler, type SchedulerClock, type SchedulerErrorContext, type SchedulerTarget } from "../index.js";
import { build } from "./fixtures/agent.js";

// HP-02: one failed firing, a removed target, or one bad row must not halt every other schedule.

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
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error("scheduler did not settle");
}

/** An agent whose next `failParentOpens` firing opens (or `failTriggerOpens` trigger parents) throw. */
async function setup() {
  const { agent: real } = await build({ store: createMemorySessionStore(), resumed: true });
  const control = { failParentOpens: 0, failTriggerOpens: 0, runs: 0 };
  const agent = {
    ...real,
    async session(options?: Parameters<typeof real.session>[0]) {
      if (options?.parent && control.failParentOpens > 0) {
        control.failParentOpens--;
        throw new Error("store briefly unavailable");
      }
      if (options?.create && control.failTriggerOpens > 0) {
        control.failTriggerOpens--;
        throw new Error("trigger parent unavailable");
      }
      const session = await real.session(options);
      return {
        ...session,
        id: session.id,
        close: () => session.close(),
        run(...args: Parameters<typeof session.run>) {
          control.runs++;
          return session.run(...args);
        },
      };
    },
  } as typeof real;
  const errors: [unknown, SchedulerErrorContext][] = [];
  const time = fakeClock();
  const checkpoints = createMemoryCheckpointStore();
  const make = (
    targets: Record<string, SchedulerTarget> = { job: { kind: "agent", agent, input: "run" } },
    onError: (error: unknown, context: SchedulerErrorContext) => void = (error, context) => errors.push([error, context]),
    maxConcurrentFirings = 1,
  ) =>
    createScheduler({ checkpoints, leases: false, ownership: {}, clock: time.clock, targets, limits: { maxConcurrentFirings }, onError });
  return { agent, real, control, errors, checkpoints, make, ...time };
}

const status = async (scheduler: ReturnType<Awaited<ReturnType<typeof setup>>["make"]>) =>
  Object.fromEntries((await scheduler.list()).map((s) => [s.id, [s.status, s.lastFiring?.status]]));

test("failed_open_does_not_halt_other_schedules", async () => {
  const f = await setup();
  const scheduler = f.make();
  for (const id of ["a", "b", "c"]) await scheduler.schedule({ id, target: "job", at: f.clock.now() + 10 });
  f.control.failParentOpens = 1;
  scheduler.start();
  f.advance(10);
  await until(async () => Object.values(await status(scheduler)).every(([, last]) => last !== undefined && last !== "running"));
  expect(await status(scheduler)).toEqual({ a: ["completed", "failed"], b: ["completed", "completed"], c: ["completed", "completed"] });
  expect(f.control.runs).toBe(2);
  expect(f.errors).toHaveLength(1);
  expect(f.errors[0][0]).toMatchObject({ message: "store briefly unavailable" });
  expect(f.errors[0][1]).toEqual({ scheduleId: "a", phase: "firing" });
  await scheduler.stop();
  await f.real.dispose();
});

test("removed_target_marks_schedule_failed", async () => {
  const f = await setup();
  const before = f.make({ job: { kind: "agent", agent: f.agent, input: "run" }, gone: { kind: "agent", agent: f.agent, input: "run" } });
  await before.schedule({ id: "a", target: "gone", cron: "* * * * *" });
  await before.schedule({ id: "b", target: "job", at: f.clock.now() + 60000 });
  const scheduler = f.make();
  scheduler.start();
  f.advance(60000);
  await until(async () => (await status(scheduler)).b[1] === "completed");
  const a = (await scheduler.list()).find((s) => s.id === "a");
  expect(a).toMatchObject({ status: "failed", nextRunAt: null, lastFiring: { status: "failed" } });
  expect(f.errors).toHaveLength(1);
  expect(f.errors[0][0]).toMatchObject({ code: "unknown_target" });
  expect(f.errors[0][1]).toEqual({ scheduleId: "a", phase: "firing" });
  // A failed schedule never fires again; it can only be deleted.
  await expect(scheduler.resume("a")).rejects.toMatchObject({ code: "invalid_schedule" });
  await scheduler.delete("a");
  await scheduler.stop();
  await f.real.dispose();
});

test("undecodable_row_is_skipped_and_reported", async () => {
  const f = await setup();
  const scheduler = f.make();
  await f.checkpoints.saveCheckpoint({ namespace: "headless.schedules", key: "bad", version: 1, value: { schemaVersion: 2 } });
  await scheduler.schedule({ id: "good", target: "job", at: f.clock.now() + 10 });
  expect((await scheduler.list()).map((s) => s.id)).toEqual(["good"]);
  scheduler.start();
  f.advance(10);
  await until(async () => (await status(scheduler)).good[1] === "completed");
  await scheduler.stop();
  // Reported once per row version, not on every loop pass or list().
  expect(f.errors).toHaveLength(1);
  expect(f.errors[0][0]).toMatchObject({ code: "invalid_schedule_state" });
  expect(f.errors[0][1]).toEqual({ scheduleId: "bad", phase: "decode" });
  await f.real.dispose();
});

test("failed_trigger_rejects_caller_only", async () => {
  const f = await setup();
  // Two slots: the schedule's firing leaves its slot just after its record is written.
  const scheduler = f.make(undefined, undefined, 2);
  await scheduler.schedule({ id: "a", target: "job", at: f.clock.now() + 10 });
  scheduler.start();
  f.control.failTriggerOpens = 1;
  await expect(scheduler.trigger("job")).rejects.toThrow("trigger parent unavailable");
  // The loop is still running: the schedule fires, and a later trigger works.
  f.advance(10);
  await until(async () => (await status(scheduler)).a[1] === "completed");
  expect(await scheduler.trigger("job")).toMatchObject({ status: "completed" });
  // A failed firing inside a trigger is reported without a schedule id.
  f.control.failParentOpens = 1;
  expect(await scheduler.trigger("job")).toMatchObject({ status: "failed" });
  expect(f.errors.map(([, context]) => context)).toEqual([{ phase: "firing" }]);
  await scheduler.stop();
  await f.real.dispose();
});

test("throwing_on_error_is_ignored", async () => {
  const f = await setup();
  let calls = 0;
  const scheduler = f.make(undefined, () => {
    calls++;
    throw new Error("reporter broke");
  });
  for (const id of ["a", "b"]) await scheduler.schedule({ id, target: "job", at: f.clock.now() + 10 });
  f.control.failParentOpens = 1;
  scheduler.start();
  f.advance(10);
  await until(async () => (await status(scheduler)).b[1] === "completed");
  expect(await status(scheduler)).toEqual({ a: ["completed", "failed"], b: ["completed", "completed"] });
  expect(calls).toBe(1);
  await scheduler.stop();
  expect(() => f.make(undefined, "nope" as never)).toThrow();
  await f.real.dispose();
});
