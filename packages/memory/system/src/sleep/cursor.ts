/**
 * Sleep's per-scope cursors (plan 221 Task 2): one mark per resource in the long-term memory store
 * (`scopeMarks`, name `memory.sleep`), holding each job's last position. A store without marks keeps the cursor in
 * process memory for the store's lifetime, so a restart costs one full read, never a lost change.
 *
 * The change sequence may restart (a rebuilt derived index), so a position is compared for equality: any difference
 * from the cursor reads as "changed".
 */
import type { JsonObject, JsonValue } from "@arnilo/prism";
import type { VectorStore } from "@arnilo/prism-memory-system/core";
import { SLEEP_JOBS, type SleepCursorPosition, type SleepJobName, type SleepScope } from "./jobs.js";

export const SLEEP_CURSOR_MARK = "memory.sleep";
const CURSOR_VERSION = 1;

export type SleepCursor = Readonly<Partial<Record<SleepJobName, SleepCursorPosition>>>;

/** In-process cursors for stores without `scopeMarks`, keyed by the store object. */
const fallback = new WeakMap<object, Map<string, JsonValue>>();

function fallbackMap(store: VectorStore): Map<string, JsonValue> {
  let map = fallback.get(store);
  if (map === undefined) {
    map = new Map();
    fallback.set(store, map);
  }
  return map;
}

const key = (scope: SleepScope) => ({ tenantId: scope.tenantId, resourceId: scope.resourceId, name: SLEEP_CURSOR_MARK });

function position(value: unknown): SleepCursorPosition | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const count = (field: unknown) => (Number.isSafeInteger(field) && (field as number) >= 0 ? (field as number) : undefined);
  const changes = count(record.changes);
  const sessions = count(record.sessions);
  const at = count(record.at);
  return {
    ...(changes === undefined ? {} : { changes }),
    ...(sessions === undefined ? {} : { sessions }),
    ...(at === undefined ? {} : { at }),
  };
}

/** A stored cursor; an unreadable or newer-version mark reads as no cursor (a full read), never as an error. */
export function parseSleepCursor(value: JsonValue | undefined): SleepCursor {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  if (value.v !== CURSOR_VERSION || typeof value.jobs !== "object" || value.jobs === null || Array.isArray(value.jobs)) return {};
  const jobs = value.jobs as JsonObject;
  const cursor: Partial<Record<SleepJobName, SleepCursorPosition>> = {};
  for (const name of SLEEP_JOBS) {
    const parsed = position(jobs[name]);
    if (parsed !== undefined) cursor[name] = parsed;
  }
  return cursor;
}

export async function readSleepCursor(store: VectorStore, scope: SleepScope, signal?: AbortSignal): Promise<SleepCursor> {
  const value =
    store.scopeMarks === undefined
      ? fallbackMap(store).get(`${scope.tenantId}\u0000${scope.resourceId}`)
      : await store.scopeMarks.get(key(scope), signal === undefined ? {} : { signal });
  return parseSleepCursor(value);
}

export async function writeSleepCursor(store: VectorStore, scope: SleepScope, cursor: SleepCursor, signal?: AbortSignal): Promise<void> {
  const jobs: Record<string, JsonValue> = {};
  for (const name of SLEEP_JOBS) {
    const entry = cursor[name];
    if (entry !== undefined) jobs[name] = { ...entry };
  }
  const value: JsonObject = { v: CURSOR_VERSION, jobs };
  if (store.scopeMarks === undefined) fallbackMap(store).set(`${scope.tenantId}\u0000${scope.resourceId}`, value);
  else await store.scopeMarks.set(key(scope), value, signal === undefined ? {} : { signal });
}

/** The store's position for one scope now: its change sequence and scope clock, each when the store keeps one. */
export async function readSleepPosition(store: VectorStore, scope: SleepScope, signal?: AbortSignal): Promise<SleepCursorPosition> {
  const counter = store.scopeCounter;
  if (counter === undefined) return {};
  const options = signal === undefined ? {} : { signal };
  const identity = { tenantId: scope.tenantId, resourceId: scope.resourceId };
  const [changes, sessions] = await Promise.all([
    counter.get({ ...identity, name: "changes" }, options),
    counter.get({ ...identity, name: "sessions" }, options),
  ]);
  return { changes, sessions };
}

/**
 * True when nothing changed since `cursor`. A store without a change sequence never answers unchanged: the job then
 * reads the whole scope (the full-scan fallback), which still makes no model call when nothing is new.
 */
export function unchangedSince(cursor: SleepCursorPosition | undefined, now: SleepCursorPosition): boolean {
  if (cursor === undefined || now.changes === undefined || cursor.changes === undefined) return false;
  return cursor.changes === now.changes && cursor.sessions === now.sessions;
}
