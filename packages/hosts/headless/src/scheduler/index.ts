import { createHash } from "node:crypto";
import type { OwnershipScope } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import type { CheckpointRecord, CheckpointStore, LeaseStore } from "@arnilo/prism-extensions/workflows";
import type { HostLifecycle } from "@arnilo/prism-hosts/kit";
import { HeadlessError, SchedulerConfigError } from "../errors.js";
import { DEFAULT_HISTORY_LIMIT, DEFAULT_STALE_FIRING_MS, DEFAULT_SWEEP_EVERY_MS } from "../limits.js";
import { type SchedulerClock, systemClock } from "./clock.js";
import { nextCron } from "./cron.js";
import { runFiring } from "./firing.js";
import { addFiring, firingLeaseHeld, firingLeaseKey, settleFiring, staleFirings } from "./history.js";
import { holdFiringLease } from "./lease.js";
import { missedOccurrences } from "./missed.js";
import {
  isConflict,
  type ScheduleInput,
  type SchedulerFiring,
  type SchedulerHistoryEntry,
  type SchedulerTarget,
  type ScheduleState,
  scheduleStore,
  validInput,
} from "./state.js";

export type { SchedulerClock } from "./clock.js";
export type { ScheduleInput, SchedulerFiring, SchedulerHistoryEntry, SchedulerTarget, ScheduleState } from "./state.js";

export interface SchedulerOptions {
  readonly checkpoints: CheckpointStore;
  /**
   * The store's leases: one process fires each occurrence, and a firing whose lease is held is never swept.
   * `false` declines them, for a store that only this one process schedules on.
   */
  readonly leases: LeaseStore | false;
  readonly missed?: "skip" | "run-once";
  readonly targets: Readonly<Record<string, SchedulerTarget>>;
  readonly ownership: OwnershipScope;
  readonly clock?: SchedulerClock;
  /** Shared host lifecycle: stops claiming new firings and aborts tracked firings after its drain bound. */
  readonly lifecycle?: HostLifecycle;
  /** Firings kept per schedule for `history(id)` (default 20). */
  readonly historyLimit?: number;
  /** A firing still `running` this long after its start is swept to `failed`, unless its lease is held (default 3,600,000). */
  readonly staleFiringMs?: number;
  /** How often the running scheduler looks for such firings, besides at `start()` (default 60,000). */
  readonly sweepEveryMs?: number;
  readonly limits?: { readonly maxSchedules?: number; readonly maxConcurrentFirings?: number; readonly firingLeaseMs?: number };
  /**
   * Called for each failure the scheduler records and keeps running past: a firing that failed
   * (`firing`), a firing found `running` after its process was lost (`sweep`), a schedule row that does not decode and is skipped (`decode`), or a failed write of
   * that record (`storage`). A throwing callback is ignored. The error is never persisted.
   */
  readonly onError?: (error: unknown, context: SchedulerErrorContext) => void;
}

export interface SchedulerErrorContext {
  readonly scheduleId?: string;
  readonly phase: "firing" | "decode" | "storage" | "sweep";
}

export interface Scheduler {
  schedule(input: ScheduleInput): Promise<ScheduleState>;
  list(): Promise<readonly ScheduleState[]>;
  /** The schedule's last `historyLimit` firings, newest first. */
  history(id: string): Promise<readonly SchedulerHistoryEntry[]>;
  pause(id: string): Promise<void>;
  resume(id: string): Promise<void>;
  delete(id: string): Promise<void>;
  trigger(target: string, options?: { readonly input?: unknown }): Promise<SchedulerFiring>;
  start(): void;
  /** Cancels the timer, drains active firings, and surfaces background storage/clock failures. */
  stop(): Promise<void>;
}

const OPTIONS = [
  "checkpoints",
  "targets",
  "ownership",
  "clock",
  "limits",
  "leases",
  "missed",
  "onError",
  "lifecycle",
  "historyLimit",
  "staleFiringMs",
  "sweepEveryMs",
];

function requireLeases(leases: LeaseStore | false | undefined): LeaseStore | false {
  if (leases === false || (typeof leases === "object" && leases !== null)) return leases;
  throw new SchedulerConfigError(
    "leases",
    "pass the store's LeaseStore, or false when only one process schedules on this store; without leases two processes on one store can fire the same occurrence twice",
  );
}

/** Host-set: the host's value is the cap (plan 239). */
function positive(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new HeadlessError("invalid_limit");
  return value;
}

export function createScheduler(options: SchedulerOptions): Scheduler {
  if (Object.keys(options).some((key) => !OPTIONS.includes(key))) throw new HeadlessError("invalid_schedule");
  const leases = requireLeases(options.leases);
  const historyLimit = positive(options.historyLimit ?? DEFAULT_HISTORY_LIMIT);
  const staleFiringMs = positive(options.staleFiringMs ?? DEFAULT_STALE_FIRING_MS);
  const sweepEveryMs = positive(options.sweepEveryMs ?? DEFAULT_SWEEP_EVERY_MS);
  if (options.onError !== undefined && typeof options.onError !== "function") throw new HeadlessError("invalid_schedule");
  if (Object.keys(options.limits ?? {}).some((key) => !["maxSchedules", "maxConcurrentFirings", "firingLeaseMs"].includes(key)))
    throw new HeadlessError("invalid_limit");
  if (options.missed !== undefined && !["skip", "run-once"].includes(options.missed)) throw new HeadlessError("invalid_missed_policy");
  const ownerId = crypto.randomUUID();
  const missedPolicy = options.missed ?? "skip";
  const lifecycle = options.lifecycle;
  const admitting = () => lifecycle === undefined || lifecycle.admit();
  const clock = options.clock ?? systemClock;
  const ownership = Object.freeze({ ...options.ownership });
  const onError = options.onError;
  const report = (error: unknown, context: SchedulerErrorContext) => {
    if (!onError) return;
    try {
      const returned: unknown = onError(error, context);
      if (returned instanceof Promise) returned.catch(ignore("a rejecting host reporter must not stop the scheduler"));
    } catch {
      // The host's reporter must not stop the scheduler.
    }
  };
  const hostDraining = (): Error => Object.assign(new Error("host draining"), { code: "host_draining", name: "HostDrainingError" });
  const trackFiring = (work: Promise<unknown>, controller: AbortController): void => {
    lifecycle?.track(work, () => controller.abort(hostDraining()));
  };
  const store = scheduleStore(options.checkpoints, ownership, (error, scheduleId) => report(error, { scheduleId, phase: "decode" }));
  const limit = (value: number | undefined, fallback: number, hard: number) => {
    const n = value ?? fallback;
    if (!Number.isSafeInteger(n) || n < 1 || n > hard) throw new HeadlessError("invalid_limit");
    return n;
  };
  const firingLeaseMs = limit(options.limits?.firingLeaseMs, 30000, 86400000);
  const maxSchedules = limit(options.limits?.maxSchedules, 1000, 10000);
  const maxConcurrent = limit(options.limits?.maxConcurrentFirings, 4, 1000);
  const targets = new Map(Object.entries(options.targets).map(([name, target]) => [name, { ...target }]));
  for (const target of targets.values()) {
    if (!["agent", "workflow", "command"].includes(target.kind)) throw new HeadlessError("invalid_schedule");
    const scope = target.agent.config.ownership;
    if (["tenantId", "accountId", "userId"].some((k) => scope?.[k as keyof OwnershipScope] !== ownership[k as keyof OwnershipScope])) {
      throw new HeadlessError("scheduler_ownership");
    }
    validInput(target, target.input);
    target.input = structuredClone(target.input);
    if (target.kind !== "agent") {
      if (typeof target.command !== "string" || !target.command.trim()) throw new HeadlessError("invalid_schedule");
      const missing = !target.agent.commands.list().some((c) => c.name === target.command);
      if (missing) throw new HeadlessError(target.kind === "workflow" ? "unknown_workflow_command" : "unknown_command");
    }
  }
  const targetOf = (name: string) => {
    const target = targets.get(name);
    if (!target) throw new HeadlessError("unknown_target");
    return target;
  };
  let running = false;
  let stopping = false;
  let loop: Promise<void> | undefined;
  let failure: unknown;
  let sleeper: AbortController | undefined;
  let revision = 0;
  const active = new Set<Promise<void>>();
  const activeSchedules = new Set<string>();
  /** Firings this process is running: the sweep leaves them alone however long they take, with or without leases. */
  const activeFirings = new Set<string>();
  const isoNow = () => new Date(clock.now()).toISOString();
  const wake = () => {
    revision++;
    sleeper?.abort();
  };
  // Serialize local admission so concurrent schedule() calls cannot bypass the capacity check.
  let admission = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = admission.then(fn);
    admission = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  // Decoded states are shared with the store's cache: hand out copies.
  const list = async () =>
    (await store.rows())
      .map(store.decode)
      .filter((s) => s.status !== "deleted")
      .map((s) => structuredClone(s));
  const change = async (id: string, status: "paused" | "active" | "deleted") => {
    for (;;) {
      const row = await store.load(id);
      if (!row || store.decode(row).status === "deleted") throw new HeadlessError("schedule_not_found");
      const state = store.decode(row);
      if ((state.status === "completed" || state.status === "failed") && status !== "deleted") throw new HeadlessError("invalid_schedule");
      try {
        await store.save({ ...state, status }, row.version);
        wake();
        return;
      } catch (error) {
        if (!isConflict(error)) throw error;
      }
    }
  };
  const finish = async (id: string, result: SchedulerFiring) => {
    for (;;) {
      const row = await store.load(id);
      if (!row) return;
      const settled = settleFiring(store.decode(row), result);
      if (!settled) return;
      try {
        await store.save(settled, row.version);
        return;
      } catch (error) {
        if (!isConflict(error)) throw error;
      }
    }
  };
  /** Records a failure on the schedule; a failed record is reported, never fatal to the loop. */
  const record = async (id: string, write: () => Promise<void>) => {
    try {
      await write();
    } catch (error) {
      report(error, { scheduleId: id, phase: "storage" });
    }
  };
  /**
   * Marks firings whose process was lost `failed` / `interrupted`; never replays one, since the target may not be
   * idempotent. Returns whether it met any, in which case the caller's rows are out of date.
   */
  const sweep = async (rows: readonly CheckpointRecord[], now: number): Promise<boolean> => {
    let met = false;
    for (const row of rows) {
      const state = store.decode(row);
      if (state.status === "deleted") continue;
      const stale = staleFirings(state, row.updatedAt, now - staleFiringMs).filter((firing) => !activeFirings.has(firing.firingId));
      if (stale.length === 0) continue;
      met = true;
      try {
        let next = state;
        let swept = 0;
        for (const firing of stale) {
          if (await firingLeaseHeld(leases, ownership, state.id, firing)) continue;
          const finishedAt = new Date(now).toISOString();
          next = settleFiring(next, { ...firing, status: "failed", reason: "interrupted", finishedAt }) ?? next;
          swept++;
        }
        if (swept === 0) continue;
        await store.save(next, row.version);
        for (; swept > 0; swept--) report(new HeadlessError("firing_interrupted"), { scheduleId: state.id, phase: "sweep" });
      } catch (error) {
        // A conflict means the row moved on (the firing finished, or another scheduler swept it): the next sweep looks again.
        if (!isConflict(error)) report(error, { scheduleId: state.id, phase: "sweep" });
      }
    }
    return met;
  };
  const failUnfit = async (state: ScheduleState, dueAt: string, version: number, error: unknown) => {
    // The target was removed from (or changed in) this scheduler's configuration: the schedule
    // can never fire here, so it is marked failed instead of halting every other schedule.
    const at = isoNow();
    const firing = { firingId: crypto.randomUUID(), status: "failed" as const, dueAt, startedAt: at, finishedAt: at };
    await record(state.id, async () => {
      try {
        await store.save(addFiring({ ...state, nextRunAt: null, status: "failed" }, firing, historyLimit), version);
      } catch (saveError) {
        // Another scheduler moved the row on: it owns the outcome.
        if (isConflict(saveError)) return wake();
        throw saveError;
      }
      report(error, { scheduleId: state.id, phase: "firing" });
    });
  };
  const claim = async (row: CheckpointRecord, missed?: number) => {
    if (!admitting()) return;
    const state = store.decode(row);
    if (state.status !== "active" || state.nextRunAt === null) return;
    let target: SchedulerTarget;
    try {
      target = targetOf(state.target);
      validInput(target, state.input);
    } catch (error) {
      await failUnfit(state, state.nextRunAt, row.version, error);
      return;
    }
    const held = leases
      ? await holdFiringLease(leases, {
          ...ownership,
          ...firingLeaseKey(state.id, state.nextRunAt),
          ownerId,
          ttlMs: firingLeaseMs,
        })
      : undefined;
    if (leases && !held) {
      await systemClock.sleep(Math.min(firingLeaseMs / 3, 1000), new AbortController().signal);
      return;
    }
    if (!admitting()) {
      await held?.release();
      return;
    }
    let completeFiring: (() => void) | undefined;
    const firingId = crypto.randomUUID();
    activeFirings.add(firingId);
    try {
      const metadata = {
        dueAt: state.nextRunAt,
        startedAt: isoNow(),
        ...(missed === undefined ? {} : { missed, policy: missedPolicy }),
        ...(held ? { fencingToken: held.fencingToken } : {}),
      };
      const nextRunAt = state.cron ? nextCron(state.cron, clock.now(), state.tz) : null;
      try {
        await store.save(
          addFiring(
            { ...state, nextRunAt, status: nextRunAt === null ? "completed" : "active" },
            { firingId, status: "running", ...metadata },
            historyLimit,
          ),
          row.version,
        );
      } catch (error) {
        if (isConflict(error)) {
          wake();
          return;
        }
        throw error;
      }
      let result: SchedulerFiring;
      const controller = new AbortController();
      let settleTracked!: () => void;
      const tracked = new Promise<void>((resolve) => {
        settleTracked = resolve;
      });
      completeFiring = settleTracked;
      trackFiring(tracked, controller);
      try {
        const work = runFiring(
          target,
          structuredClone(state.input),
          state.scheduleSessionId,
          firingId,
          (error) => report(error, { scheduleId: state.id, phase: "firing" }),
          controller.signal,
        );
        result = await work;
        await held?.stop();
      } catch (error) {
        // Past the claim the firing owns its failure: record it on this schedule and keep looping.
        report(error, { scheduleId: state.id, phase: "firing" });
        await record(state.id, () => finish(state.id, { firingId, status: "failed", ...metadata, finishedAt: isoNow() }));
        return;
      }
      await record(state.id, () =>
        finish(state.id, { ...result, ...metadata, finishedAt: isoNow(), ...(held?.lost ? { status: "lease_lost" as const } : {}) }),
      );
    } finally {
      activeFirings.delete(firingId);
      completeFiring?.();
      await held?.release();
    }
  };
  const launch = (fn: () => Promise<void>) => {
    const task = Promise.resolve()
      .then(fn)
      .catch((error) => {
        failure = error;
        running = false;
      })
      .finally(() => {
        active.delete(task);
        wake();
      });
    active.add(task);
  };
  const wait = async (ms: number, seen: number) => {
    if (!running || seen !== revision) return;
    const controller = new AbortController();
    sleeper = controller;
    try {
      // Re-check after installing the sleeper: a `wake()` that lands between the check above and
      // this line would otherwise be lost, and the loop would sleep until the next unrelated wake
      // (observed as `scheduler did not settle` in the concurrency tests).
      if (!running || seen !== revision) return;
      await clock.sleep(Math.max(0, ms), controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      controller.abort();
      if (sleeper === controller) sleeper = undefined;
    }
  };
  /** Applies the missed policy at start; returns the missed count of each occurrence `run-once` still has to fire. */
  const settleMissed = async (startedAt: number) => {
    const overdue = new Map<string, number>();
    for (const row of await store.rows()) {
      const state = store.decode(row);
      if (state.status !== "active" || state.nextRunAt === null || Date.parse(state.nextRunAt) >= startedAt) continue;
      const missed = missedOccurrences(state, startedAt);
      if (missedPolicy === "run-once") overdue.set(`${state.id}:${state.nextRunAt}`, missed.count);
      else {
        try {
          await store.save(
            addFiring(
              { ...state, nextRunAt: missed.nextRunAt, status: missed.nextRunAt === null ? "completed" : "active" },
              {
                firingId: crypto.randomUUID(),
                status: "skipped",
                dueAt: state.nextRunAt,
                startedAt: new Date(startedAt).toISOString(),
                finishedAt: new Date(startedAt).toISOString(),
                missed: missed.count,
                policy: missedPolicy,
              },
              historyLimit,
            ),
            row.version,
          );
        } catch (error) {
          if (!isConflict(error)) throw error;
        }
      }
    }
    return overdue;
  };
  const runLoop = async (startedAt: number) => {
    if (!admitting()) return;
    const overdue = await settleMissed(startedAt);
    let nextSweepAt = startedAt;
    while (running && admitting()) {
      const seen = revision;
      const stored = await store.rows();
      // One clock reading per iteration: the launch decision and the wait decision must agree. Read
      // twice and a schedule that becomes due between the two readings is neither fired nor waited
      // on (the loop parks on an unrelated wake instead), which a clock that jumps makes reachable.
      const now = clock.now();
      if (now >= nextSweepAt) {
        nextSweepAt = now + sweepEveryMs;
        if (await sweep(stored, now)) continue;
      }
      const rows = stored
        .map((row) => ({ row, state: store.decode(row) }))
        .filter(({ state }) => state.status === "active" && !activeSchedules.has(state.id))
        .map(({ row, state }) => ({ row, id: state.id, dueAt: Date.parse(state.nextRunAt ?? "") }))
        // Ties break by id, not by store order: two schedules with the same `nextRunAt` must fire in
        // the same order on every run, and a store that returns rows in another order (a Map keyed
        // by id, a SQLite scan) otherwise decides which one wins the concurrency slot.
        .sort((a, b) => a.dueAt - b.dueAt || a.id.localeCompare(b.id));
      for (const candidate of rows) {
        if (!running || !admitting() || active.size >= maxConcurrent || candidate.dueAt > now) break;
        activeSchedules.add(candidate.id);
        launch(async () => {
          try {
            await claim(candidate.row, overdue.get(`${candidate.id}:${store.decode(candidate.row).nextRunAt}`));
            overdue.delete(`${candidate.id}:${store.decode(candidate.row).nextRunAt}`);
          } finally {
            activeSchedules.delete(candidate.id);
          }
        });
      }
      if (!running) break;
      const next = rows.find((candidate) => !activeSchedules.has(candidate.id) && candidate.dueAt > now);
      const wakeAt = active.size >= maxConcurrent || !next ? nextSweepAt : Math.min(next.dueAt, nextSweepAt);
      await wait(wakeAt - now, seen);
    }
  };
  return {
    list,
    async history(id) {
      const row = await store.load(id);
      const state = row && store.decode(row);
      if (!state || state.status === "deleted") throw new HeadlessError("schedule_not_found");
      return structuredClone(state.history ?? []);
    },
    schedule(input) {
      return serial(async () => {
        const target = targetOf(input.target);
        if (
          typeof input.id !== "string" ||
          !input.id.trim() ||
          input.id.length > 256 ||
          (input.cron === undefined) === (input.at === undefined)
        )
          throw new HeadlessError("invalid_schedule");
        const previous = await store.load(input.id);
        if (previous && store.decode(previous).status !== "deleted") throw new HeadlessError("duplicate_schedule");
        if ((await store.count()) >= maxSchedules) throw new HeadlessError("schedule_limit");
        const tz = input.tz ?? "UTC";
        let nextRunAt: string;
        if (input.cron !== undefined) {
          if (typeof input.cron !== "string" || typeof tz !== "string") throw new HeadlessError("invalid_schedule");
          nextRunAt = nextCron(input.cron, clock.now(), tz);
        } else {
          if (input.tz !== undefined) throw new HeadlessError("invalid_schedule");
          const at =
            input.at instanceof Date
              ? input.at.getTime()
              : typeof input.at === "number"
                ? input.at
                : typeof input.at === "string"
                  ? Date.parse(input.at)
                  : NaN;
          if (!Number.isFinite(new Date(at).getTime())) throw new HeadlessError("invalid_schedule");
          if (at < clock.now()) throw new HeadlessError("past_one_off");
          nextRunAt = new Date(at).toISOString();
        }
        const session = await target.agent.session({ actor: { kind: "prism", agent: target.agent.id } });
        try {
          const state: ScheduleState = {
            schemaVersion: 1,
            id: input.id,
            target: input.target,
            input: structuredClone(target.input),
            tz,
            ...(input.cron === undefined ? { at: nextRunAt } : { cron: input.cron }),
            nextRunAt,
            status: "active",
            scheduleSessionId: session.id,
          };
          try {
            await store.save(state, previous?.version ?? 0);
          } catch (error) {
            if (isConflict(error)) throw new HeadlessError("duplicate_schedule");
            throw error;
          }
          wake();
          return structuredClone(state);
        } finally {
          await session.close();
        }
      });
    },
    pause: (id) => change(id, "paused"),
    resume: (id) => change(id, "active"),
    delete: (id) => change(id, "deleted"),
    async trigger(name, triggerOptions = {}) {
      if (stopping || !admitting() || active.size >= maxConcurrent) throw new HeadlessError("firing_limit");
      const target = targetOf(name);
      const input = triggerOptions.input === undefined ? target.input : triggerOptions.input;
      validInput(target, input);
      const snapshot = structuredClone(input);
      let resolve!: (result: SchedulerFiring) => void;
      let reject!: (error: unknown) => void;
      const result = new Promise<SchedulerFiring>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      launch(async () => {
        try {
          // Deterministic ids give every trigger of this target one durable parent, including after restart.
          const id = `headless-triggers:${createHash("sha256")
            .update(JSON.stringify([ownership.tenantId, ownership.accountId, ownership.userId, target.agent.id, name]))
            .digest("hex")}`;
          const parent = await target.agent.session({ id, create: true, actor: { kind: "prism", agent: target.agent.id } });
          let firing: SchedulerFiring;
          const controller = new AbortController();
          try {
            const work = runFiring(
              target,
              snapshot,
              parent.id,
              crypto.randomUUID(),
              (error) => report(error, { phase: "firing" }),
              controller.signal,
            );
            trackFiring(work, controller);
            firing = await work;
          } finally {
            await parent.close();
          }
          resolve(firing);
        } catch (error) {
          // The caller owns a manual trigger's failure; it does not stop the loop.
          reject(error);
        }
      });
      wake();
      return result;
    },
    start() {
      if (running) return;
      if (stopping) throw new HeadlessError("scheduler_stopping");
      if (failure !== undefined) throw failure;
      running = true;
      loop = runLoop(clock.now()).catch((error) => {
        failure = error;
        running = false;
        wake();
      });
    },
    async stop() {
      stopping = true;
      running = false;
      wake();
      try {
        await loop;
        await Promise.all([...active]);
        await admission;
        if (failure !== undefined) throw failure;
      } finally {
        stopping = false;
      }
    },
  };
}
