import type { Agent, JsonObject, OwnershipScope, RunOptions, RunResult } from "@arnilo/prism";
import {
  CHECKPOINT_CONFLICT_CODE,
  type CheckpointRecord,
  type CheckpointStore,
  type WorkflowRunStatus,
} from "@arnilo/prism-extensions/workflows";
import { HeadlessError } from "../errors.js";

export type SchedulerTarget =
  | { readonly kind: "agent"; readonly agent: Agent; readonly input: string; readonly runOptions?: RunOptions }
  | { readonly kind: "workflow"; readonly agent: Agent; readonly command: string; readonly input: JsonObject }
  /** Runs one registered package command with no model turn; its arguments are the command's input. */
  | { readonly kind: "command"; readonly agent: Agent; readonly command: string; readonly input: JsonObject };

export interface SchedulerFiring {
  readonly firingId: string;
  readonly status: RunResult["status"] | WorkflowRunStatus | "skipped" | "lease_lost";
  readonly dueAt?: string;
  /** When the claim was written; absent on a manual `trigger()` result. */
  readonly startedAt?: string;
  /** When the outcome was recorded; for an `interrupted` firing, when the sweep found it. */
  readonly finishedAt?: string;
  readonly missed?: number;
  readonly policy?: "skip" | "run-once";
  readonly fencingToken?: number;
  readonly sessionId?: string;
  readonly workflowRunId?: string;
  /** Bounded reason a firing ended without completing normally (`host_draining`, or `interrupted` when its process was lost). */
  readonly reason?: string;
}

/** One firing in a schedule's history. A `skipped` firing never ran: both times are when it was recorded. */
export interface SchedulerHistoryEntry {
  readonly firingId: string;
  readonly dueAt?: string;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly status: SchedulerFiring["status"];
  readonly reason?: string;
}

export interface ScheduleState {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly target: string;
  readonly input: string | JsonObject;
  readonly cron?: string;
  readonly at?: string;
  readonly tz: string;
  readonly nextRunAt: string | null;
  /** `failed`: the schedule's target is no longer configured; it never fires again (delete it to reuse the id). */
  readonly status: "active" | "paused" | "completed" | "failed" | "deleted";
  readonly scheduleSessionId: string;
  readonly lastFiring?: SchedulerFiring;
  /** Newest first, at most `historyLimit`; absent until the first recorded firing. Read it with `scheduler.history(id)`. */
  readonly history?: readonly SchedulerHistoryEntry[];
}

export type ScheduleInput = { readonly id: string; readonly target: string } & (
  | { readonly cron: string; readonly tz?: string; readonly at?: never }
  | { readonly at: string | number | Date; readonly cron?: never; readonly tz?: never }
);

export const isConflict = (error: unknown): boolean =>
  error instanceof Error && (("code" in error && error.code === CHECKPOINT_CONFLICT_CODE) || error.name === "CheckpointConflictError");

export function validInput(target: SchedulerTarget, input: unknown): asserts input is string | JsonObject {
  if (target.kind === "agent") {
    if (typeof input !== "string") throw new HeadlessError("invalid_schedule");
  } else if (!input || typeof input !== "object" || Array.isArray(input) || Object.getPrototypeOf(input) !== Object.prototype) {
    throw new HeadlessError("invalid_schedule");
  }
  // Reject lossy/non-JSON input before opening a session or writing schedule state.
  const visit = (value: unknown, ancestors: Set<object>): void => {
    if (value === null || typeof value === "string" || typeof value === "boolean") return;
    if (typeof value === "number" && Number.isFinite(value)) return;
    if (!value || typeof value !== "object" || ancestors.has(value)) throw new HeadlessError("invalid_schedule");
    if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) throw new HeadlessError("invalid_schedule");
    ancestors.add(value);
    for (const item of Object.values(value)) visit(item, ancestors);
    ancestors.delete(value);
  };
  visit(input, new Set());
}

const date = (value: unknown): boolean => typeof value === "string" && Number.isFinite(Date.parse(value));

const validFiring = (firing: SchedulerFiring | null): boolean =>
  !!firing?.firingId &&
  typeof firing.status === "string" &&
  (firing.reason === undefined || typeof firing.reason === "string") &&
  [firing.startedAt, firing.finishedAt].every((time) => time === undefined || date(time));

export function scheduleStore(
  checkpoints: CheckpointStore,
  ownership: OwnershipScope,
  /** Called once per undecodable row version that `rows()` skips. */
  skipped: (error: unknown, scheduleId: string) => void = () => {},
) {
  const scope = { tenantId: ownership.tenantId, accountId: ownership.accountId, userId: ownership.userId };
  const namespace = "headless.schedules";
  const scoped = (row: CheckpointRecord) =>
    row.tenantId === scope.tenantId && row.accountId === scope.accountId && row.userId === scope.userId;
  const validate = (row: CheckpointRecord): ScheduleState => {
    const s = row.value as ScheduleState;
    if (
      s?.schemaVersion !== 1 ||
      row.namespace !== namespace ||
      s.id !== row.key ||
      !s.id ||
      !Number.isSafeInteger(row.version) ||
      row.version < 1 ||
      (typeof s.input !== "string" && (!s.input || typeof s.input !== "object" || Array.isArray(s.input))) ||
      typeof s.target !== "string" ||
      !s.target ||
      typeof s.scheduleSessionId !== "string" ||
      !s.scheduleSessionId ||
      typeof s.tz !== "string" ||
      !["active", "paused", "completed", "failed", "deleted"].includes(s.status) ||
      (s.nextRunAt !== null && !date(s.nextRunAt)) ||
      (s.status === "active" && s.nextRunAt === null) ||
      (s.cron === undefined ? !date(s.at) : typeof s.cron !== "string" || s.at !== undefined) ||
      (s.lastFiring !== undefined && !validFiring(s.lastFiring)) ||
      (s.history !== undefined && !(Array.isArray(s.history) && s.history.every((entry) => validFiring(entry) && date(entry.startedAt))))
    ) {
      throw new HeadlessError("invalid_schedule_state");
    }
    return structuredClone(s);
  };
  // Decoded rows by schedule id, valid while the row's `(version, updatedAt)` is unchanged: a wake that
  // lists, filters and claims reads each row's state once, and an unchanged row is not decoded again.
  // Callers treat a decoded state as read-only and copy what they hand out. Each `rows()` scan drops the ids it no longer sees, so the cache holds at most the listed schedules.
  const decoded = new Map<string, { readonly version: number; readonly updatedAt: string; readonly state: ScheduleState }>();
  const decode = (row: CheckpointRecord): ScheduleState => {
    const hit = decoded.get(row.key);
    if (hit && hit.version === row.version && hit.updatedAt === row.updatedAt && row.namespace === namespace) return hit.state;
    const state = validate(row);
    decoded.set(row.key, { version: row.version, updatedAt: row.updatedAt, state });
    return state;
  };
  // A bad row stays bad until rewritten: report it once per version, not on every loop pass.
  const reported = new Set<string>();
  return {
    decode,
    async load(id: string) {
      const row = await checkpoints.loadCheckpoint({ ...scope, namespace, key: id });
      if (row && !scoped(row)) throw new HeadlessError("invalid_schedule_state");
      if (row) decode(row);
      return row;
    },
    async rows() {
      const rows: CheckpointRecord[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await checkpoints.listCheckpoints({ ...scope, namespace, limit: 1000, ...(cursor === undefined ? {} : { cursor }) });
        for (const row of page.items) {
          if (!scoped(row)) continue;
          seen.add(row.key);
          try {
            decode(row);
          } catch (error) {
            // One undecodable row must not stop every other schedule: skip it and report it.
            const seen = `${row.key}\u0000${row.version}`;
            if (!reported.has(seen)) {
              reported.add(seen);
              skipped(error, row.key);
            }
            continue;
          }
          rows.push(row);
        }
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      for (const id of decoded.keys()) if (!seen.has(id)) decoded.delete(id);
      return rows;
    },
    /** Schedules that are not deleted. One scan; each row's state comes from the decode cache. */
    async count() {
      let count = 0;
      for (const row of await this.rows()) if (decode(row).status !== "deleted") count += 1;
      return count;
    },
    save(state: ScheduleState, version: number) {
      return checkpoints.saveCheckpoint({
        ...scope,
        namespace,
        key: state.id,
        value: state,
        expectedVersion: version,
        version: version + 1,
      });
    },
  };
}
