import { afterEach, describe, it, setSystemTime } from "bun:test";
import assert from "node:assert/strict";
import { type Agent, createAgent, definePackage, type JsonValue, type PackageAPI } from "@arnilo/prism";
import { packageConformance } from "@arnilo/prism/testing";
import workflows, {
  createMemoryLeaseStore,
  defineWorkflow,
  functionNode,
  LEASES_SERVICE,
  type LeaseAcquireInput,
  type LeaseStore,
  WORKFLOW_TARGETS_SERVICE,
  type WorkflowTargetCall,
  type WorkflowTargetOptions,
  type WorkflowTargets,
} from "@arnilo/prism-extensions/workflows";
import schedules, { type ScheduleConfig, type SchedulesConfig } from "../index.js";
import { installSchedules, type ScheduleClock } from "../runner.js";

const MINUTE = 60_000;
const start = Date.UTC(2027, 0, 1);
const everyMinute: ScheduleConfig = { id: "s", cron: "* * * * *", target: { job: "j" } };

/** One clock for every agent of a test. It also moves `Date.now`, which the memory lease store reads. */
class FakeClock implements ScheduleClock {
  private readonly timers = new Set<{ at: number; fn: () => void }>();
  readonly delays: number[] = [];
  constructor() {
    setSystemTime(start);
  }
  now = () => Date.now();
  after(ms: number, fn: () => void): () => void {
    this.delays.push(ms);
    const timer = { at: Date.now() + ms, fn };
    this.timers.add(timer);
    return () => this.timers.delete(timer);
  }
  get armed(): number {
    return this.timers.size;
  }
  /** Moves to `at` in steps, ringing each timer at its time. */
  async runTo(at: number): Promise<void> {
    for (;;) {
      const due = [...this.timers].filter((timer) => timer.at <= at).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      setSystemTime(Math.max(due.at, Date.now()));
      this.timers.delete(due);
      due.fn();
      await settle();
    }
    setSystemTime(at);
  }
  /** Suspends the machine for `ms`: the date moves on, but the timers do not count the time. */
  suspend(ms: number): void {
    setSystemTime(Date.now() + ms);
    for (const timer of this.timers) timer.at += ms;
  }
  /** Jumps to `at`, as a blocked process does, and rings what is overdue. */
  async wakeAt(at: number): Promise<void> {
    setSystemTime(at);
    const due = [...this.timers].filter((timer) => timer.at <= at);
    for (const timer of due) {
      this.timers.delete(timer);
      timer.fn();
    }
    await settle();
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

interface Setup {
  readonly schedules: readonly ScheduleConfig[];
  readonly clock?: ScheduleClock;
  readonly leases?: LeaseStore;
  readonly register?: (targets: WorkflowTargets) => void;
  readonly targets?: boolean;
}

const agents: Agent[] = [];
afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.dispose();
  setSystemTime();
});

/** An agent as one process would run it. `events` holds the events of the schedules package. */
async function host(setup: Setup) {
  const events: { name: string; data?: JsonValue }[] = [];
  let api: PackageAPI | undefined;
  const testHost = definePackage({
    name: "test-host",
    version: "1.0.0",
    requires: { api: 4 },
    setup(prism: PackageAPI) {
      api = prism;
      if (setup.leases) prism.services.provide(LEASES_SERVICE, setup.leases);
      if (setup.targets !== false) setup.register?.(prism.services.require<WorkflowTargets>(WORKFLOW_TARGETS_SERVICE));
      prism.hooks.on("package.event", (event) => {
        if (event.package === schedules.name) events.push({ name: event.name, data: event.data });
      });
    },
  });
  const timed = definePackage<SchedulesConfig>({
    name: schedules.name,
    version: schedules.version,
    requires: { api: 4 },
    config: schedules.config,
    setup: (prism) => installSchedules(prism, setup.clock),
  });
  const agent = await createAgent({
    model: { provider: "openai-compatible", model: "test" },
    packages: [...(setup.targets === false ? [] : [workflows]), testHost, timed({ schedules: setup.schedules })],
  });
  agents.push(agent);
  assert.ok(api);
  return { agent, events, api, warnings: () => agent.inspect().statusNotes.filter((note) => note.level === "warn") };
}

/** Registers job `j`, which records its calls and ends at once. */
function job(calls: WorkflowTargetCall[], options?: WorkflowTargetOptions) {
  return (targets: WorkflowTargets) => {
    targets.registerJob(
      "j",
      async (call) => {
        calls.push(call);
        return { status: "done" };
      },
      options,
    );
  };
}

const idOf = (event: { data?: JsonValue } | undefined) => (event?.data as { runId?: string } | undefined)?.runId;

describe("@arnilo/prism-extensions/schedules", () => {
  it("passes_package_conformance", async () => {
    const config = { schedules: [everyMinute, { id: "e", event: { name: "x" }, target: { workflow: "w" }, input: { a: [1, null] } }] };
    for (const options of [{}, { config }]) {
      const result = await packageConformance(schedules, options);
      assert.deepEqual(
        result.checks.filter((check) => !check.ok),
        [],
      );
    }
  });

  it("not_loaded_unless_listed", async () => {
    const agent = await createAgent({ model: { provider: "openai-compatible", model: "test" }, packages: [workflows] });
    agents.push(agent);
    assert.equal(
      agent.inspect().packages.some((view) => view.name === schedules.name),
      false,
    );
    const empty = await host({ schedules: [], clock: { now: Date.now, after: () => assert.fail("a timer without a schedule") } });
    assert.ok(empty.agent.inspect().statusNotes.some((note) => note.message === "no schedules configured"));
  });

  it("an_invalid_schedule_fails_the_load_and_names_it", async () => {
    const target = { workflow: "w" };
    const cron = "0 2 * * *";
    const table: readonly (readonly [unknown[], RegExp])[] = [
      [[{ id: "bad", cron: "0 2 * *", target }], /schedule "bad": cron needs five fields/],
      [[{ id: "bad", cron, timezone: "Mars/Base", target }], /schedule "bad": .*time zone/],
      [[{ id: "bad", cron: "0 0 31 2 *", target }], /schedule "bad": .*never fires/],
      [[{ id: "bad", target }], /schedule "bad": set exactly one of cron and event/],
      [[{ id: "bad", cron, event: { name: "x" }, target }], /schedule "bad": set exactly one of cron and event/],
      [[{ id: "bad", cron, target: {} }], /schedule "bad": target needs exactly one/],
      [[{ id: "bad", cron, target: { workflow: "w", job: "j" } }], /schedule "bad": target needs exactly one/],
      [[{ id: "bad", event: { name: "x" }, timezone: "UTC", target }], /schedule "bad": timezone needs cron/],
      [[{ id: "bad", cron, input: "event", target }], /schedule "bad": input "event" needs an event trigger/],
      [[{ id: "bad", event: { package: schedules.name, name: "schedules.fired" }, target }], /schedule "bad": an event of this package/],
      [
        [
          { id: "bad", cron, target },
          { id: "bad", cron, target },
        ],
        /schedule "bad": the id is used twice/,
      ],
    ];
    const clock = new FakeClock();
    for (const [list, message] of table) {
      await assert.rejects(host({ schedules: [everyMinute, ...(list as ScheduleConfig[])], clock }), message);
    }
    assert.equal(clock.armed, 0);
  });

  it("tick_starts_the_workflow_once_across_two_processes", async () => {
    const clock = new FakeClock();
    const leases = createMemoryLeaseStore();
    const inputs: unknown[] = [];
    const register = (targets: WorkflowTargets) => {
      const triage = defineWorkflow({
        id: "triage",
        revision: "1",
        nodes: { a: functionNode({ execute: (ctx) => void inputs.push(ctx.workflowInput) }) },
      });
      targets.registerWorkflow("triage", triage, { ownership: { tenantId: "t1" } });
    };
    const list = [{ ...everyMinute, target: { workflow: "triage" }, input: { scope: "all" } }];
    const one = await host({ schedules: list, clock, leases, register });
    const two = await host({ schedules: list, clock, leases, register });
    for (let minute = 1; minute <= 3; minute++) {
      await clock.runTo(start + minute * MINUTE);
      assert.deepEqual(inputs, Array(minute).fill({ scope: "all" }));
    }
    const fired = [...one.events, ...two.events];
    assert.deepEqual(new Set(fired.map((event) => event.name)), new Set(["schedules.fired"]));
    assert.equal(new Set(fired.map(idOf)).size, 3);
    assert.deepEqual(one.warnings(), []);
  });

  it("one_lease_key_per_schedule_expires_before_the_next_tick", async () => {
    const clock = new FakeClock();
    const memory = createMemoryLeaseStore();
    const acquired: LeaseAcquireInput[] = [];
    const leases: LeaseStore = {
      ...memory,
      tryAcquireLease: (input) => {
        acquired.push(input);
        return memory.tryAcquireLease(input);
      },
      renewLease: () => assert.fail("renewed"),
      releaseLease: () => assert.fail("released"),
    };
    const calls: WorkflowTargetCall[] = [];
    const list = [everyMinute, { ...everyMinute, id: "h", cron: "0 * * * *" }];
    await host({ schedules: list, clock, leases, register: job(calls, { ownership: { userId: "u" } }) });
    await clock.runTo(start + MINUTE);
    // 25 s late is still started, and must not take the tick after it away.
    await clock.wakeAt(start + 2 * MINUTE + 25_000);
    await clock.runTo(start + 3 * MINUTE);
    assert.equal(calls.length, 3);
    assert.deepEqual(
      acquired.map(({ ttlMs }) => ttlMs),
      [54_000, 29_000, 54_000],
    );
    assert.equal(new Set(acquired.map(({ key }) => key)).size, 1);
    assert.match(acquired[0]?.key ?? "", /^s:[0-9a-f]{16}$/);
    assert.deepEqual([acquired[0]?.namespace, acquired[0]?.userId], ["schedules", "u"]);
    acquired.length = 0;
    await clock.runTo(start + 60 * MINUTE);
    assert.equal(acquired.find(({ key }) => key.startsWith("h:"))?.ttlMs, 600_000);
  });

  it("missed_ticks_are_not_replayed", async () => {
    const clock = new FakeClock();
    const calls: WorkflowTargetCall[] = [];
    const { events } = await host({ schedules: [everyMinute], clock, leases: createMemoryLeaseStore(), register: job(calls) });
    await clock.wakeAt(start + 10 * MINUTE + 5_000);
    assert.equal(calls.length, 0);
    assert.deepEqual(events, [{ name: "schedules.skipped", data: { id: "s", reason: "late" } }]);
    await clock.runTo(start + 11 * MINUTE);
    assert.equal(calls.length, 1);
  });

  it("a_sleep_that_ends_before_the_tick_does_not_delay_it", async () => {
    const clock = new FakeClock();
    const calls: WorkflowTargetCall[] = [];
    const { events } = await host({ schedules: [{ ...everyMinute, cron: "0 1 * * *" }], clock, register: job(calls) });
    const tick = start + 60 * MINUTE;
    await clock.runTo(start + 10 * MINUTE);
    clock.suspend(20 * MINUTE);
    await clock.runTo(tick - 1);
    assert.equal(calls.length, 0);
    assert.ok(clock.delays.every((ms) => ms <= 10_000));
    await clock.runTo(tick);
    assert.equal(calls.length, 1);
    // The worst case: awake again just before the tick, with the longest wait still to run.
    const next = tick + 24 * 60 * MINUTE;
    clock.suspend(next - 1 - clock.now());
    await clock.runTo(next + 10_000);
    assert.equal(calls.length, 2);
    assert.deepEqual(
      events.map((event) => event.name),
      ["schedules.fired", "schedules.fired"],
    );
  });

  it("a_new_owner_of_the_target_does_not_stop_the_schedule", async () => {
    const clock = new FakeClock();
    const leases = createMemoryLeaseStore();
    const calls: WorkflowTargetCall[] = [];
    const owners = [undefined, { tenantId: "ops" }, { userId: "ops" }];
    for (const [index, ownership] of owners.entries()) {
      const { agent, events } = await host({ schedules: [everyMinute], clock, leases, register: job(calls, { ownership }) });
      await clock.runTo(start + (index + 1) * MINUTE);
      assert.deepEqual(
        events.map((event) => event.name),
        ["schedules.fired"],
      );
      await agent.dispose();
    }
    assert.equal(calls.length, 3);
  });

  it("a_tick_or_event_during_a_running_start_is_skipped", async () => {
    const clock = new FakeClock();
    const ends: (() => void)[] = [];
    const register = (targets: WorkflowTargets) => {
      targets.registerJob("j", () => new Promise((resolve) => ends.push(() => resolve({ status: "done" }))));
    };
    const { events, api } = await host({
      schedules: [everyMinute, { id: "e", event: { package: "test-host", name: "ping" }, target: { job: "j" } }],
      clock,
      register,
    });
    await clock.runTo(start + 2 * MINUTE);
    api.events.emit("ping", null);
    api.events.emit("ping", null);
    await settle();
    assert.deepEqual(
      events.filter((event) => event.name === "schedules.skipped").map((event) => event.data),
      [
        { id: "s", reason: "busy" },
        { id: "e", reason: "busy" },
      ],
    );
    assert.equal(ends.length, 2);
    for (const end of ends) end();
    await settle();
    await clock.runTo(start + 3 * MINUTE);
    assert.equal(ends.length, 3);
  });

  it("event_trigger_starts_the_job", async () => {
    const calls: WorkflowTargetCall[] = [];
    const leases = { tryAcquireLease: () => assert.fail("an event exists in one process, so it takes no lease") } as unknown as LeaseStore;
    const { api, events } = await host({
      schedules: [
        { id: "all", event: { package: "test-host", name: "deploy" }, target: { job: "j" }, input: "event" },
        { id: "any", event: { name: "deploy" }, target: { job: "j" }, input: { fixed: true } },
        { id: "other", event: { package: "someone-else", name: "deploy" }, target: { job: "j" } },
      ],
      leases,
      register: job(calls),
    });
    api.events.emit("unrelated", {});
    api.events.emit("deploy", { sha: "abc" });
    await settle();
    assert.deepEqual(
      calls.map((call) => call.input),
      [{ package: "test-host", name: "deploy", sessionId: "", runId: "", data: { sha: "abc" } }, { fixed: true }],
    );
    assert.deepEqual(
      events,
      calls.map((call, i) => ({ name: "schedules.fired", data: { id: ["all", "any"][i], runId: call.runId, target: { job: "j" } } })),
    );
  });

  it("a_missing_target_fails_and_warns_once", async () => {
    const clock = new FakeClock();
    const acquired: unknown[] = [];
    const leases = { tryAcquireLease: async (input: unknown) => void acquired.push(input) } as unknown as LeaseStore;
    const { events, warnings } = await host({ schedules: [everyMinute], clock, leases });
    await clock.runTo(start + 2 * MINUTE);
    const failed = { name: "schedules.failed", data: { id: "s", code: "target_not_registered" } };
    assert.deepEqual(events, [failed, failed]);
    assert.deepEqual(
      warnings().map((note) => note.message),
      ['schedule "s": no job "j" is registered'],
    );
    // This process cannot start it, so another one must be able to.
    assert.deepEqual(acquired, []);

    const alone = await host({ schedules: [everyMinute], clock, targets: false });
    await clock.runTo(start + 3 * MINUTE);
    assert.deepEqual(alone.events, [failed]);
    assert.match(alone.warnings()[0]?.message ?? "", /workflows is not loaded/);
  });

  it("without_leases_every_agent_fires_and_says_so", async () => {
    const clock = new FakeClock();
    const calls: WorkflowTargetCall[] = [];
    const list = [everyMinute, { ...everyMinute, id: "t" }];
    const one = await host({ schedules: list, clock, register: job(calls) });
    await host({ schedules: [everyMinute], clock, register: job(calls) });
    await clock.runTo(start + 2 * MINUTE);
    assert.equal(calls.length, 6);
    assert.deepEqual(
      one.warnings().map((note) => note.message),
      ["no leases service: every agent with these schedules starts every tick"],
    );
  });

  it("a_lease_error_starts_nothing", async () => {
    const clock = new FakeClock();
    const calls: WorkflowTargetCall[] = [];
    const broken = Object.assign(new Error("postgres://user:hunter2@db"), { code: "ECONNREFUSED" });
    const leases = { tryAcquireLease: () => Promise.reject(broken) } as unknown as LeaseStore;
    const { events, warnings } = await host({ schedules: [everyMinute], clock, leases, register: job(calls) });
    await clock.runTo(start + 2 * MINUTE);
    assert.equal(calls.length, 0);
    assert.deepEqual(events[0], { name: "schedules.failed", data: { id: "s", code: "ECONNREFUSED" } });
    assert.equal(warnings().length, 1);
    assert.equal(JSON.stringify([events, warnings()]).includes("hunter2"), false);
  });

  it("a_failed_start_is_reported_without_its_message_and_the_schedule_goes_on", async () => {
    const clock = new FakeClock();
    const register = (targets: WorkflowTargets) => {
      targets.registerJob("j", () => Promise.reject(new Error("private text")));
      const failing = defineWorkflow({
        id: "w",
        revision: "1",
        nodes: {
          a: functionNode({
            execute: () => {
              throw new Error("private text");
            },
          }),
        },
      });
      targets.registerWorkflow("w", failing);
    };
    const list = [everyMinute, { ...everyMinute, id: "w", target: { workflow: "w" } }];
    const { events } = await host({ schedules: list, clock, register });
    await clock.runTo(start + 2 * MINUTE);
    const failed = events.filter((event) => event.name === "schedules.failed");
    assert.equal(failed.length, 4);
    assert.ok(failed.every((event) => events.some((other) => other.name === "schedules.fired" && idOf(other) === idOf(event))));
    assert.equal(JSON.stringify(events).includes("private"), false);
  });

  it("timers_cleared_on_dispose", async () => {
    const clock = new FakeClock();
    const calls: WorkflowTargetCall[] = [];
    let grant: (() => void) | undefined;
    const memory = createMemoryLeaseStore();
    const leases: LeaseStore = {
      ...memory,
      tryAcquireLease: async (input) => {
        if (input.key === "slow") await new Promise<void>((resolve) => (grant = resolve));
        return memory.tryAcquireLease({ ...input, signal: undefined });
      },
    };
    const { agent, api } = await host({
      schedules: [everyMinute, { ...everyMinute, id: "slow" }, { id: "e", event: { name: "ping" }, target: { job: "j" } }],
      clock,
      leases,
      register: job(calls),
    });
    assert.equal(clock.armed, 2);
    await clock.runTo(start + MINUTE);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.signal.aborted, false);
    await agent.dispose();
    assert.equal(clock.armed, 0);
    assert.equal(calls[0]?.signal.aborted, true);
    // Neither a lease that arrives late nor an event starts anything now.
    grant?.();
    api.events.emit("ping", null);
    await settle();
    assert.equal(calls.length, 1);
  });

  it("system_timers_start_a_due_tick", async () => {
    const calls: WorkflowTargetCall[] = [];
    setSystemTime(start + MINUTE - 200);
    await host({ schedules: [everyMinute], register: job(calls) });
    const deadline = performance.now() + 30_000;
    setSystemTime(start + MINUTE);
    while (calls.length === 0 && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(calls.length, 1);
  });
});
