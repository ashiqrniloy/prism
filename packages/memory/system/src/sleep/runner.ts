/**
 * The Sleep runner (plan 221 Task 2, design §5.7): one offline consolidation pass over the configured long-term memory
 * scopes. It has no timer of its own: `memory:sleep`, `memory.system.sleep()` or a host scheduler starts it.
 *
 * Per scope it takes a lease (another run holding it refuses that scope with `sleep_in_progress`), reads the scope's
 * cursor, and runs each job on what changed since that job's cursor. A job's cursor advances only after its work
 * completes. The run stops at `maxModelCalls` or `maxMillis`, leaving every cursor at what completed. Sleep acts only
 * on the scopes long-term memory was configured with, as the agent: it never reads another principal's scopes.
 */
import type { HostUi, JsonObject } from "@arnilo/prism";
import type { VectorStore } from "@arnilo/prism-memory-system/core";
import { MemorySystemError } from "../components.js";
import { readSleepCursor, type SleepCursor, writeSleepCursor } from "./cursor.js";
import { createSleepBudget, SLEEP_JOBS, type SleepJob, type SleepJobName, type SleepScope, type SleepUsage } from "./jobs.js";
import { acquireSleepLease, type SleepLease, type SleepLeaseStore, sleepLeaseKey } from "./lease.js";

/** `sleep.maxModelCalls`: model calls one run may make, across jobs and scopes. */
export const DEFAULT_SLEEP_MAX_MODEL_CALLS = 40;
/** `sleep.maxMillis`: wall time one run may take. */
export const DEFAULT_SLEEP_MAX_MILLIS = 600_000;

export interface SleepOptions {
  /** Resource ids to sleep; default every configured scope. An unknown one fails with `sleep_scope_unknown`. */
  readonly scopes?: readonly string[];
  /** Jobs to run, in registry order; default every enabled job. An unknown one fails with `sleep_job_unknown`. */
  readonly jobs?: readonly string[];
  /** Narrows `sleep.maxModelCalls` for this run; never raises it. */
  readonly maxModelCalls?: number;
  /** Narrows `sleep.maxMillis` for this run; never raises it. */
  readonly maxMillis?: number;
  readonly signal?: AbortSignal;
  /**
   * The person this run may ask: the `skills` job proposes mature procedures through it (one confirm each). Absent,
   * the run asks nobody and the `skills` job only lists them. `memory:sleep` passes the session's UI.
   */
  readonly ui?: HostUi;
}

/** One job's totals across the scopes it ran on. */
export interface SleepJobReport {
  readonly read: number;
  readonly written: number;
  readonly rejected: number;
  readonly calls: number;
  readonly detail?: JsonObject;
}

export type SleepStop = "maxModelCalls" | "maxMillis" | "model_failed" | "aborted" | "lease_lost";

export interface SleepReport {
  /** Scopes this run held and slept. */
  readonly scopes: readonly string[];
  /** Scopes another run held (`sleep_in_progress`). */
  readonly refused: readonly string[];
  readonly jobs: Readonly<Partial<Record<SleepJobName, SleepJobReport>>>;
  /** Model calls and usage, counted by Sleep itself: no run limit or ledger applies outside a run. */
  readonly calls: number;
  readonly usage: SleepUsage;
  readonly millis: number;
  readonly stoppedBy?: SleepStop;
}

export interface SleepRunnerOptions {
  /** The long-term memory store: cursors, positions and the in-process lease key space. */
  readonly store: VectorStore;
  /** The configured, writable scopes, in long-term memory's order. */
  readonly scopes: readonly SleepScope[];
  /** The jobs registry, in run order. */
  readonly jobs: readonly SleepJob<unknown>[];
  /** `sleep.jobs`: the enabled jobs; default every registered job. */
  readonly enabled?: readonly SleepJobName[];
  readonly maxModelCalls?: number;
  readonly maxMillis?: number;
  /** The session store's `leases` service when the agent has one; resolved per run. */
  readonly leases?: () => SleepLeaseStore | undefined;
  readonly now?: () => number;
}

export interface SleepRunner {
  run(options?: SleepOptions): Promise<SleepReport>;
}

export function createSleepRunner(runner: SleepRunnerOptions): SleepRunner {
  const now = runner.now ?? Date.now;
  const capCalls = runner.maxModelCalls ?? DEFAULT_SLEEP_MAX_MODEL_CALLS;
  const capMillis = runner.maxMillis ?? DEFAULT_SLEEP_MAX_MILLIS;
  const enabled = new Set<string>(runner.enabled ?? runner.jobs.map((job) => job.name));

  return {
    async run(options = {}) {
      const started = now();
      const scopes = selectScopes(runner.scopes, options.scopes);
      const jobs = selectJobs(runner.jobs, enabled, options.jobs);
      const budget = createSleepBudget({
        maxModelCalls: narrow(capCalls, options.maxModelCalls, "maxModelCalls"),
        maxMillis: narrow(capMillis, options.maxMillis, "maxMillis"),
        now,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.ui === undefined ? {} : { ui: options.ui }),
      });
      const leases = runner.leases?.();
      const held: { scope: SleepScope; lease: SleepLease }[] = [];
      const refused: string[] = [];
      const totals = new Map<SleepJobName, { read: number; written: number; rejected: number; calls: number; detail?: JsonObject }>();
      let stoppedBy: SleepStop | undefined;
      try {
        for (const scope of scopes) {
          const lease = await acquireSleepLease({
            ...(leases === undefined ? {} : { leases }),
            store: runner.store,
            key: sleepLeaseKey(scope.tenantId, scope.resourceId),
          });
          if (lease === "in_progress") refused.push(scope.resourceId);
          else held.push({ scope, lease });
        }
        if (held.length === 0) {
          throw new MemorySystemError("sleep_in_progress", `another sleep holds ${refused.join(", ")}`);
        }
        heldScopes: for (const { scope, lease } of held) {
          let cursor: SleepCursor = await readSleepCursor(runner.store, scope, options.signal);
          for (const job of jobs) {
            if (options.signal?.aborted) {
              stoppedBy = "aborted";
              break heldScopes;
            }
            if (budget.expired()) {
              stoppedBy = "maxMillis";
              break heldScopes;
            }
            if (lease.lost()) {
              stoppedBy = "lease_lost";
              continue heldScopes;
            }
            if (job.usesModel && budget.remainingCalls() === 0) {
              stoppedBy ??= "maxModelCalls";
              continue;
            }
            const selected = await job.select(cursor[job.name], scope, options.signal);
            if (selected.items.length === 0) {
              // Nothing changed for this job: record the position (a restarted sequence included) and go on.
              if (!samePosition(cursor[job.name], selected.position)) {
                cursor = { ...cursor, [job.name]: selected.position };
                await writeSleepCursor(runner.store, scope, cursor, options.signal);
              }
              continue;
            }
            const result = await job.run(selected.items, budget, scope);
            const total = totals.get(job.name) ?? { read: 0, written: 0, rejected: 0, calls: 0 };
            total.read += result.read;
            total.written += result.written;
            total.rejected += result.rejected;
            total.calls += result.calls;
            if (result.detail !== undefined) total.detail = mergeDetail(total.detail, result.detail);
            totals.set(job.name, total);
            if (!result.complete) {
              // Calls left and time left: the model itself failed, which must not read as a spent budget.
              stoppedBy ??= options.signal?.aborted
                ? "aborted"
                : budget.expired()
                  ? "maxMillis"
                  : !job.usesModel
                    ? "aborted"
                    : budget.remainingCalls() === 0
                      ? "maxModelCalls"
                      : "model_failed";
              // The job reports how far it got: keep that, so the next sleep does not repeat the work done.
              if (result.resume !== undefined && !options.signal?.aborted) {
                cursor = { ...cursor, [job.name]: result.resume };
                await writeSleepCursor(runner.store, scope, cursor, options.signal);
              }
              continue;
            }
            // `pack` asks the store on every run and has no position: a quiet sleep then writes no mark.
            const kept = cursor[job.name];
            if (!samePosition(kept, selected.position) || kept?.at !== selected.position.at) {
              cursor = { ...cursor, [job.name]: selected.position };
              await writeSleepCursor(runner.store, scope, cursor, options.signal);
            }
          }
        }
      } finally {
        await Promise.all(held.map(({ lease }) => lease.release()));
      }
      const jobsReport: Partial<Record<SleepJobName, SleepJobReport>> = {};
      for (const job of jobs) {
        const total = totals.get(job.name) ?? { read: 0, written: 0, rejected: 0, calls: 0 };
        jobsReport[job.name] = { ...total };
      }
      return {
        scopes: held.map(({ scope }) => scope.resourceId),
        refused,
        jobs: jobsReport,
        calls: budget.calls(),
        usage: budget.usage(),
        millis: Math.max(0, now() - started),
        ...(stoppedBy === undefined ? {} : { stoppedBy }),
      };
    },
  };
}

function selectScopes(all: readonly SleepScope[], requested: readonly string[] | undefined): readonly SleepScope[] {
  if (requested === undefined) return all;
  return requested.map((resourceId) => {
    const scope = all.find((candidate) => candidate.resourceId === resourceId);
    if (scope === undefined) throw new MemorySystemError("sleep_scope_unknown", `unknown sleep scope: ${resourceId}`);
    return scope;
  });
}

function selectJobs(all: readonly SleepJob<unknown>[], enabled: ReadonlySet<string>, requested: readonly string[] | undefined) {
  if (requested !== undefined) {
    for (const name of requested) {
      if (!(SLEEP_JOBS as readonly string[]).includes(name)) throw new MemorySystemError("sleep_job_unknown", `unknown sleep job: ${name}`);
      if (!enabled.has(name)) throw new MemorySystemError("sleep_job_unknown", `sleep job ${name} is not enabled (sleep.jobs)`);
    }
  }
  return all.filter((job) => enabled.has(job.name) && (requested === undefined || requested.includes(job.name)));
}

/** A per-run value narrows the configured one; it never raises it. */
function narrow(cap: number, value: number | undefined, name: string): number {
  if (value === undefined) return cap;
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`sleep ${name} must be a non-negative integer`);
  return Math.min(cap, value);
}

/** No position kept and an empty one say the same, so `pack` never writes the cursor: not a file it just found busy either. */
function samePosition(a: { changes?: number; sessions?: number } | undefined, b: { changes?: number; sessions?: number }): boolean {
  return a?.changes === b.changes && a?.sessions === b.sessions;
}

/** Sums numeric fields and concatenates arrays, so a job's detail reads as one total across scopes. */
function mergeDetail(into: JsonObject | undefined, next: JsonObject): JsonObject {
  if (into === undefined) return { ...next };
  const merged: Record<string, JsonObject[keyof JsonObject]> = { ...into };
  for (const [key, value] of Object.entries(next)) {
    const prior = merged[key];
    if (typeof prior === "number" && typeof value === "number") merged[key] = prior + value;
    else if (Array.isArray(prior) && Array.isArray(value)) merged[key] = [...prior, ...value];
    else merged[key] = value;
  }
  return merged;
}
