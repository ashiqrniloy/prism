import { createHash } from "node:crypto";
import type { HookPayload, JsonObject, JsonValue, PackageAPI } from "@arnilo/prism";
import {
  LEASES_SERVICE,
  type LeaseStore,
  WORKFLOW_TARGETS_SERVICE,
  type WorkflowTarget,
  type WorkflowTargetOptions,
  type WorkflowTargets,
} from "@arnilo/prism-extensions/workflows";
import type { ScheduleConfig, SchedulesConfig } from "./config.js";
import { nextTick } from "./cron.js";

export const SCHEDULES_PACKAGE = "@arnilo/prism-extensions/schedules";

/** A timer does not count the time the machine sleeps, so a longer wait is made of parts that each read the clock again. */
const LONGEST_WAIT_MS = 10_000;

/** Time for the timers; tests pass their own. */
export interface ScheduleClock {
  now(): number;
  /** Calls `fn` after `ms` and answers the function that cancels it. */
  after(ms: number, fn: () => void): () => void;
}

const systemClock: ScheduleClock = {
  now: Date.now,
  after(ms, fn) {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

type CronSchedule = ScheduleConfig & { readonly cron: string };
type EventSchedule = ScheduleConfig & { readonly event: NonNullable<ScheduleConfig["event"]> };
type PackageEvent = HookPayload<"package.event">;

/** Checks every schedule first, then arms one timer per cron schedule and one handler for the event schedules. */
export function installSchedules(prism: PackageAPI<SchedulesConfig>, clock: ScheduleClock = systemClock): void {
  const schedules = prism.config.schedules ?? [];
  if (schedules.length === 0) {
    prism.status.note("info", "no schedules configured");
    return;
  }
  const seen = new Set<string>();
  const first = new Map<CronSchedule, number>();
  const triggers: EventSchedule[] = [];
  for (const schedule of schedules) {
    validate(schedule, seen);
    if (isCron(schedule)) first.set(schedule, firstTick(schedule, clock.now()));
    else if (isEvent(schedule)) triggers.push(schedule);
  }

  const starter = createStarter(prism, clock);
  const cancels = new Map<string, () => void>();
  prism.onDispose(() => {
    starter.stop();
    for (const cancel of cancels.values()) cancel();
    cancels.clear();
  });

  const arm = (schedule: CronSchedule, tick: number): void => {
    const wait = Math.max(0, tick - clock.now());
    const ring = (): void => {
      const now = clock.now();
      if (now < tick) return arm(schedule, tick);
      // From now, not from the tick: ticks that passed during a sleep of the machine are not replayed.
      const next = nextTick(schedule.id, schedule.cron, schedule.timezone, now);
      if (next === undefined) {
        cancels.delete(schedule.id);
        prism.status.note("warn", `schedule "${schedule.id}" has no further tick`);
      } else arm(schedule, next);
      void starter.tick(schedule, tick);
    };
    cancels.set(schedule.id, clock.after(Math.min(wait, LONGEST_WAIT_MS), ring));
  };
  for (const [schedule, tick] of first) arm(schedule, tick);

  if (triggers.length > 0) {
    prism.hooks.on("package.event", (event) => {
      if (event.package === SCHEDULES_PACKAGE) return;
      for (const schedule of triggers) {
        const { name, package: owner } = schedule.event;
        if (event.name === name && (owner === undefined || owner === event.package)) starter.trigger(schedule, event);
      }
    });
  }
}

function createStarter(prism: PackageAPI<SchedulesConfig>, clock: ScheduleClock) {
  const ownerId = crypto.randomUUID();
  const abort = new AbortController();
  const { signal } = abort;
  const active = new Set<string>();
  const warned = new Set<string>();

  const warnOnce = (key: string, message: string): void => {
    if (warned.has(key)) return;
    warned.add(key);
    prism.status.note("warn", message);
  };
  const skipped = (id: string, reason: "busy" | "late"): void => prism.events.emit("schedules.skipped", { id, reason });

  /** The registered target, or `undefined` after reporting that it is missing. */
  const lookup = ({ id, target }: ScheduleConfig): { targets: WorkflowTargets; options: WorkflowTargetOptions } | undefined => {
    const targets = prism.services.consume<WorkflowTargets>(WORKFLOW_TARGETS_SERVICE);
    const options = targets?.get(target);
    if (targets && options) return { targets, options };
    warnOnce(
      `target:${id}`,
      targets
        ? `schedule "${id}": no ${describeTarget(target)} is registered`
        : `schedule "${id}": @arnilo/prism-extensions/workflows is not loaded, so there is nothing to start`,
    );
    prism.events.emit("schedules.failed", { id, code: "target_not_registered" });
    return undefined;
  };

  /** Whether this agent may start the tick. The lease is left to expire, so a slower agent still finds it held. */
  const claim = async (id: string, ttlMs: number, { ownership }: WorkflowTargetOptions): Promise<boolean> => {
    const leases = prism.services.consume<LeaseStore>(LEASES_SERVICE);
    if (!leases) {
      warnOnce("leases", "no leases service: every agent with these schedules starts every tick");
      return true;
    }
    try {
      return (
        (await leases.tryAcquireLease({ ...ownership, namespace: "schedules", key: leaseKey(id, ownership), ownerId, ttlMs, signal })) !==
        null
      );
    } catch (error) {
      if (signal.aborted) return false;
      warnOnce(`lease:${id}`, `schedule "${id}": a tick was not started because its lease failed (${errorCode(error)})`);
      prism.events.emit("schedules.failed", { id, code: errorCode(error) });
      return false;
    }
  };

  /** Never rejects: a failed or aborted workflow makes `start` reject, and no caller waits for this. */
  const run = async ({ id, target }: ScheduleConfig, targets: WorkflowTargets, input: JsonValue | undefined): Promise<void> => {
    const runId = crypto.randomUUID();
    prism.events.emit("schedules.fired", { id, runId, target: { ...target } });
    try {
      // A copy: the config is frozen and the event is shared with other observers.
      await targets.start(target, { runId, input: structuredClone(input), signal });
    } catch (error) {
      if (!signal.aborted) prism.events.emit("schedules.failed", { id, runId, code: errorCode(error) });
    }
  };

  /** One start at a time per schedule, so a schedule that hears its own target's events cannot loop. */
  const exclusive = async (id: string, work: () => Promise<void>): Promise<void> => {
    if (signal.aborted) return;
    if (active.has(id)) return skipped(id, "busy");
    active.add(id);
    try {
      await work();
    } finally {
      active.delete(id);
    }
  };

  return {
    stop: () => abort.abort(),
    tick: (schedule: CronSchedule, tick: number): Promise<void> =>
      exclusive(schedule.id, async () => {
        const next = nextTick(schedule.id, schedule.cron, schedule.timezone, tick) ?? Number.POSITIVE_INFINITY;
        const holdMs = Math.min(600_000, Math.floor(0.9 * (next - tick)));
        const late = Math.max(0, clock.now() - tick);
        if (late > Math.min(60_000, holdMs / 2)) return skipped(schedule.id, "late");
        const found = lookup(schedule);
        if (!found) return;
        // Counted from the tick, not from now: a late start must not hold the lease over the next tick.
        if (!(await claim(schedule.id, holdMs - late, found.options)) || signal.aborted) return;
        await run(schedule, found.targets, schedule.input);
      }),
    trigger(schedule: EventSchedule, event: PackageEvent): void {
      void exclusive(schedule.id, async () => {
        const found = lookup(schedule);
        if (found) await run(schedule, found.targets, schedule.input === "event" ? eventInput(event) : schedule.input);
      });
    },
  };
}

function validate(schedule: ScheduleConfig, seen: Set<string>): void {
  const { id, cron, event, target, timezone, input } = schedule;
  const fail = (message: string): never => {
    throw new Error(`schedule "${id}": ${message}`);
  };
  if (seen.has(id)) fail("the id is used twice");
  seen.add(id);
  if ((cron === undefined) === (event === undefined)) fail("set exactly one of cron and event");
  if ("workflow" in target === "job" in target) fail("target needs exactly one of workflow and job");
  if (cron === undefined && timezone !== undefined) fail("timezone needs cron");
  if (cron !== undefined && input === "event") fail('input "event" needs an event trigger');
  if (event?.package === SCHEDULES_PACKAGE) fail("an event of this package cannot be a trigger");
}

/** A store refuses a key that another owner used, even after the lease expired, so each owner has a key of its own. */
function leaseKey(id: string, { tenantId, accountId, userId }: NonNullable<WorkflowTargetOptions["ownership"]> = {}): string {
  if (tenantId === undefined && accountId === undefined && userId === undefined) return id;
  const owner = createHash("sha256")
    .update(JSON.stringify([tenantId, accountId, userId]))
    .digest("hex");
  return `${id}:${owner.slice(0, 16)}`;
}

function firstTick({ id, cron, timezone }: CronSchedule, now: number): number {
  const tick = nextTick(id, cron, timezone, now);
  if (tick === undefined) throw new Error(`schedule "${id}": cron "${cron}" never fires`);
  return tick;
}

const isCron = (schedule: ScheduleConfig): schedule is CronSchedule => schedule.cron !== undefined;
const isEvent = (schedule: ScheduleConfig): schedule is EventSchedule => schedule.event !== undefined;

function describeTarget(target: WorkflowTarget): string {
  return "workflow" in target ? `workflow "${target.workflow}"` : `job "${target.job}"`;
}

function eventInput({ package: owner, name, sessionId, runId, data }: PackageEvent): JsonObject {
  return { package: owner, name, sessionId, runId, ...(data === undefined ? {} : { data }) };
}

/** The error's code when it looks like one. The message can carry run data, so it stays out of the event. */
function errorCode(error: unknown): string {
  const code = (error as { readonly code?: unknown } | undefined)?.code;
  return typeof code === "string" && /^[\w.-]{1,64}$/.test(code) ? code : "error";
}
