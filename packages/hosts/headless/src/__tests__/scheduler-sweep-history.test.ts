import { expect, test } from "bun:test";
import { createMemorySessionStore } from "@arnilo/prism";
import { createMemoryCheckpointStore, createMemoryLeaseStore } from "@arnilo/prism-extensions/workflows";
import {
  createScheduler,
  type SchedulerClock,
  SchedulerConfigError,
  type SchedulerErrorContext,
  type SchedulerOptions,
  type SchedulerTarget,
} from "../index.js";
import { build } from "./fixtures/agent.js";

const START = Date.parse("2026-10-13T00:00:00Z");
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(START + ms).toISOString();

function fakeClock() {
  let now = START;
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
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("scheduler did not settle");
}

/** A target whose runs wait while `control.hold` is set. */
async function setup() {
  const { agent: real } = await build({ store: createMemorySessionStore(), resumed: true });
  const control = { runs: 0, hold: undefined as Promise<void> | undefined };
  const agent = {
    ...real,
    async session(options?: Parameters<typeof real.session>[0]) {
      const session = await real.session(options);
      return {
        ...session,
        id: session.id,
        close: () => session.close(),
        async run(...args: Parameters<typeof session.run>) {
          control.runs++;
          await control.hold;
          return session.run(...args);
        },
      };
    },
  } as typeof real;
  const time = fakeClock();
  const checkpoints = createMemoryCheckpointStore();
  const errors: [unknown, SchedulerErrorContext][] = [];
  const targets: Record<string, SchedulerTarget> = { job: { kind: "agent", agent, input: "run" } };
  const make = (options: Partial<SchedulerOptions> = {}) =>
    createScheduler({
      checkpoints,
      leases: false,
      ownership: {},
      clock: time.clock,
      targets,
      onError: (error, context) => errors.push([error, context]),
      ...options,
    });
  /** Rewrites a stored schedule as a process killed after its claim leaves it: `running`, with no one to finish it. */
  const strand = async (id: string, startedAt: string) => {
    const row = await checkpoints.loadCheckpoint({ namespace: "headless.schedules", key: id });
    if (!row) throw new Error("no schedule");
    const firing = { firingId: "lost", status: "running", dueAt: startedAt, startedAt };
    await checkpoints.saveCheckpoint({
      namespace: "headless.schedules",
      key: id,
      expectedVersion: row.version,
      version: row.version + 1,
      value: { ...(row.value as object), lastFiring: firing, history: [firing] },
    });
  };
  return { real, control, checkpoints, errors, make, strand, ...time };
}

test("stuck_running_firing_is_swept_to_failed", async () => {
  const f = await setup();
  const scheduler = f.make();
  await scheduler.schedule({ id: "a", target: "job", cron: "0 5 * * *" });
  await f.strand("a", iso(0));
  scheduler.start();
  f.advance(HOUR);
  // Exactly `staleFiringMs` old is not yet stale.
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect((await scheduler.list())[0].lastFiring?.status).toBe("running");
  f.advance(60_000);
  await until(async () => (await scheduler.list())[0].lastFiring?.status === "failed");
  expect((await scheduler.list())[0]).toMatchObject({
    status: "active",
    nextRunAt: iso(5 * HOUR),
    lastFiring: { firingId: "lost", status: "failed", reason: "interrupted" },
  });
  expect(await scheduler.history("a")).toEqual([
    { firingId: "lost", dueAt: iso(0), startedAt: iso(0), finishedAt: iso(HOUR + 60_000), status: "failed", reason: "interrupted" },
  ]);
  expect(f.errors).toHaveLength(1);
  expect(f.errors[0][0]).toMatchObject({ code: "firing_interrupted" });
  expect(f.errors[0][1]).toEqual({ scheduleId: "a", phase: "sweep" });
  // Never replayed; the cron goes on.
  expect(f.control.runs).toBe(0);
  f.advance(4 * HOUR);
  await until(async () => (await scheduler.list())[0].lastFiring?.status === "completed");
  expect(f.control.runs).toBe(1);
  await scheduler.stop();
  await f.real.dispose();
});

test("stuck_firing_is_swept_at_start_and_after_a_later_firing_took_its_place", async () => {
  const f = await setup();
  const scheduler = f.make({ missed: "run-once" });
  await scheduler.schedule({ id: "a", target: "job", cron: "0 1 * * *" });
  await f.strand("a", iso(-HOUR));
  // Down past the next occurrence: on start that one fires at once, over the lost one.
  f.advance(2 * HOUR);
  scheduler.start();
  await until(
    async () => (await scheduler.history("a"))[0]?.status === "completed" && (await scheduler.history("a"))[1]?.status === "failed",
  );
  expect((await scheduler.history("a")).map(({ status, reason }) => [status, reason])).toEqual([
    ["completed", undefined],
    ["failed", "interrupted"],
  ]);
  expect((await scheduler.list())[0].lastFiring?.status).toBe("completed");
  await scheduler.stop();
  await f.real.dispose();
});

test("held_lease_is_not_swept", async () => {
  const f = await setup();
  const leases = createMemoryLeaseStore();
  const scheduler = f.make({ leases });
  await scheduler.schedule({ id: "a", target: "job", cron: "0 5 * * *" });
  await f.strand("a", iso(0));
  const key = { namespace: "headless.firing", key: `a:${iso(0)}` };
  const lease = await leases.tryAcquireLease({ ...key, ownerId: "other-process", ttlMs: 60_000 });
  if (!lease) throw new Error("no lease");
  let lookups = 0;
  const { getLease } = leases;
  leases.getLease = (input) => {
    lookups++;
    return getLease.call(leases, input);
  };
  f.advance(2 * HOUR);
  scheduler.start();
  await until(() => lookups === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect((await scheduler.list())[0].lastFiring?.status).toBe("running");
  expect(f.errors).toEqual([]);
  await leases.releaseLease({ ...key, ownerId: "other-process", token: lease.token });
  f.advance(60_000);
  await until(async () => (await scheduler.list())[0].lastFiring?.reason === "interrupted");
  await scheduler.stop();
  await f.real.dispose();
});

test("own_long_firing_is_not_swept_without_leases", async () => {
  const f = await setup();
  let release!: () => void;
  f.control.hold = new Promise((resolve) => {
    release = resolve;
  });
  const scheduler = f.make({ staleFiringMs: 1000, sweepEveryMs: 100 });
  await scheduler.schedule({ id: "a", target: "job", at: START + 10 });
  scheduler.start();
  f.advance(10);
  await until(() => f.control.runs === 1);
  f.advance(5000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect((await scheduler.list())[0].lastFiring?.status).toBe("running");
  release();
  await until(async () => (await scheduler.list())[0].lastFiring?.status === "completed");
  expect(await scheduler.history("a")).toMatchObject([{ startedAt: iso(10), finishedAt: iso(5010), status: "completed" }]);
  expect(f.errors).toEqual([]);
  await scheduler.stop();
  await f.real.dispose();
});

test("history_keeps_last_n_newest_first", async () => {
  const f = await setup();
  const scheduler = f.make({ historyLimit: 3 });
  await scheduler.schedule({ id: "a", target: "job", cron: "* * * * *" });
  expect(await scheduler.history("a")).toEqual([]);
  scheduler.start();
  for (let tick = 1; tick <= 5; tick++) {
    f.advance(60_000);
    await until(async () => {
      const [latest] = await scheduler.history("a");
      return latest?.dueAt === iso(tick * 60_000) && latest.status === "completed";
    });
  }
  const history = await scheduler.history("a");
  expect(history.map((entry) => entry.dueAt)).toEqual([5, 4, 3].map((tick) => iso(tick * 60_000)));
  expect(history.every((entry) => entry.status === "completed" && entry.finishedAt !== undefined)).toBe(true);
  await expect(scheduler.history("missing")).rejects.toMatchObject({ code: "schedule_not_found" });
  await scheduler.stop();
  await f.real.dispose();
});

test("row_without_firing_times_is_read_and_swept", async () => {
  const f = await setup();
  const scheduler = f.make();
  await scheduler.schedule({ id: "a", target: "job", cron: "0 5 * * *" });
  const row = await f.checkpoints.loadCheckpoint({ namespace: "headless.schedules", key: "a" });
  if (!row) throw new Error("no schedule");
  const saved = await f.checkpoints.saveCheckpoint({
    namespace: "headless.schedules",
    key: "a",
    expectedVersion: 1,
    version: 2,
    value: { ...(row.value as object), nextRunAt: "2100-01-01T05:00:00.000Z", lastFiring: { firingId: "old", status: "running" } },
  });
  expect(await scheduler.history("a")).toEqual([]);
  // The store stamps `updatedAt` from the system clock, so age the row relative to that.
  f.advance(Date.parse(saved.updatedAt) + 2 * HOUR - START);
  scheduler.start();
  await until(async () => (await scheduler.list())[0].lastFiring?.reason === "interrupted");
  await scheduler.stop();
  await f.real.dispose();
});

test("scheduler_without_leases_option_fails_closed", async () => {
  const base = { checkpoints: createMemoryCheckpointStore(), ownership: {}, targets: {} };
  for (const leases of [undefined, null, true]) {
    let error: unknown;
    try {
      createScheduler({ ...base, leases } as never);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(SchedulerConfigError);
    expect(error).toMatchObject({ code: "scheduler_config", option: "leases" });
    expect((error as Error).message).toMatch(/"leases".*fire the same occurrence twice/);
  }
  for (const option of ["historyLimit", "staleFiringMs", "sweepEveryMs"])
    for (const value of [0, 1.5, Number.NaN])
      expect(() => createScheduler({ ...base, leases: false, [option]: value })).toThrow("invalid_limit");
});

test("leases_false_runs_single_process", async () => {
  const f = await setup();
  const scheduler = f.make({ leases: false });
  await scheduler.schedule({ id: "a", target: "job", at: START + 10 });
  scheduler.start();
  f.advance(10);
  await until(async () => (await scheduler.list())[0].lastFiring?.status === "completed");
  expect((await scheduler.list())[0].lastFiring?.fencingToken).toBeUndefined();
  expect(f.control.runs).toBe(1);
  await scheduler.stop();
  await f.real.dispose();
});
