import { type A2ATask, type A2ATaskState, isA2AId, parseHistoryLength, TASK_STATES } from "./codec.js";
import { A2AError } from "./errors.js";
import type { ResolvedA2ALimits } from "./limits.js";
import type { PageTokens } from "./page-token.js";
import type { Caller, TaskRecord } from "./registry.js";
import { ownsTask, suspendedTask, type TaskAccess } from "./task-access.js";

/** Page sizes from the A2A 1.0.1 `ListTasksRequest`. */
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
/** Room for the response's envelope beside its tasks. */
const ENVELOPE_BYTES = 8 * 1024;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/i;

export interface ListTasksResult {
  readonly tasks: readonly A2ATask[];
  /** `""` on the last page. */
  readonly nextPageToken: string;
  readonly pageSize: number;
  readonly totalSize: number;
}

interface ListTasksQuery {
  readonly contextId?: string;
  readonly status?: A2ATaskState;
  /** Epoch milliseconds, inclusive. */
  readonly updatedAfter?: number;
  readonly pageSize: number;
  readonly pageToken?: string;
  readonly historyLength?: number;
  readonly includeArtifacts: boolean;
}

function invalid(message: string): A2AError {
  return new A2AError("invalidParams", message);
}

/** A set value; `null` and `""` mean "not set", as ProtoJSON reads them. */
function present(value: unknown): unknown {
  return value === null || value === "" ? undefined : value;
}

/** A `pageSize` param: an integer from 1 to 100. */
export function parsePageSize(value: unknown): number {
  const pageSize = present(value) ?? DEFAULT_PAGE_SIZE;
  if (typeof pageSize !== "number" || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    throw invalid(`pageSize must be an integer from 1 to ${MAX_PAGE_SIZE}`);
  }
  return pageSize;
}

export function parsePageToken(value: unknown): string | undefined {
  const token = present(value);
  if (token !== undefined && typeof token !== "string") throw invalid("pageToken must be a string");
  return token;
}

function parseQuery(params: Readonly<Record<string, unknown>>): ListTasksQuery {
  const contextId = present(params.contextId);
  if (contextId !== undefined && !isA2AId(contextId)) throw invalid("contextId is invalid");
  const status = params.status === "TASK_STATE_UNSPECIFIED" ? undefined : present(params.status);
  if (status !== undefined && (typeof status !== "string" || !TASK_STATES.has(status))) throw invalid("status is not a task state");
  const after = present(params.statusTimestampAfter);
  const updatedAfter = typeof after === "string" && TIMESTAMP.test(after) ? Date.parse(after) : Number.NaN;
  if (after !== undefined && !Number.isFinite(updatedAfter)) throw invalid("statusTimestampAfter must be an ISO 8601 timestamp");
  const includeArtifacts = params.includeArtifacts ?? false;
  if (typeof includeArtifacts !== "boolean") throw invalid("includeArtifacts must be a boolean");
  const pageToken = parsePageToken(params.pageToken);
  const historyLength = parseHistoryLength(params.historyLength);
  return {
    ...(contextId === undefined ? {} : { contextId }),
    ...(status === undefined ? {} : { status: status as A2ATaskState }),
    ...(after === undefined ? {} : { updatedAfter }),
    pageSize: parsePageSize(params.pageSize),
    ...(pageToken === undefined ? {} : { pageToken }),
    ...(historyLength === undefined ? {} : { historyLength }),
    includeArtifacts,
  };
}

/** Newest status first, then by id. Timestamps are all `Date.toISOString()` text, so they compare as strings. */
function compare(a: { timestamp: string; id: string }, b: { timestamp: string; id: string }): number {
  if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? 1 : -1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The caller's registered tasks, plus the one a named context still waits on when it is no longer registered. */
async function ownTasks(access: TaskAccess, contextId: string | undefined, caller: Caller): Promise<TaskRecord[]> {
  let stored: TaskRecord | undefined;
  if (contextId !== undefined) {
    try {
      stored = await suspendedTask(access, contextId, caller);
    } catch (error) {
      // An unknown context, or another owner's, answers like one with no tasks.
      if (!(error instanceof A2AError && error.errorName === "taskNotFound")) throw error;
    }
  }
  const own = [...access.tasks.values()].filter((record) => ownsTask(record, caller));
  if (stored && !access.tasks.get(stored.id)) own.push(stored);
  return own;
}

function sizeOf(task: A2ATask): number {
  return Buffer.byteLength(JSON.stringify(task));
}

/** A task without history and artifacts, and without its status message when that alone is too large. */
function shortened(task: A2ATask, room: number): A2ATask {
  if (sizeOf(task) <= room) return task;
  const { message: _dropped, ...status } = task.status;
  return { ...task, status };
}

async function historyOf(access: TaskAccess, record: TaskRecord, caller: Caller, length: number | undefined) {
  if (!length) return undefined;
  try {
    await access.contexts.contextFor(record.contextId, caller, false);
  } catch (error) {
    // The task outlived its session: it is listed without history.
    if (error instanceof A2AError && error.errorName === "taskNotFound") return undefined;
    throw error;
  }
  return access.runner.history(record, length);
}

/**
 * Answers `ListTasks`: the caller's own tasks, newest status first. A page ends early, with a token for the rest,
 * when its next task would take the response past `maxResponseBytes`. A task that does not fit a page of its own is
 * listed shortened, so it never keeps the caller from the tasks behind it.
 */
export async function listTasks(
  access: TaskAccess,
  limits: ResolvedA2ALimits,
  pageTokens: PageTokens,
  params: Readonly<Record<string, unknown>>,
  caller: Caller,
): Promise<ListTasksResult> {
  const query = parseQuery(params);
  const { contextId, status, updatedAfter } = query;
  const binding = ["ListTasks", caller.principalKey, caller.scopeKey, contextId ?? null, status ?? null, updatedAfter ?? null];
  const after = query.pageToken === undefined ? undefined : pageTokens.read(query.pageToken, binding);
  const matching = (await ownTasks(access, contextId, caller))
    .filter(
      (record) =>
        (contextId === undefined || record.contextId === contextId) &&
        (status === undefined || record.state === status) &&
        (updatedAfter === undefined || Date.parse(record.timestamp) >= updatedAfter),
    )
    // A copy of the sort keys: a task may change state while the page is built.
    .map((record) => ({ record, id: record.id, timestamp: record.timestamp }))
    .sort(compare);
  const position = after && { timestamp: String(after.timestamp), id: String(after.id) };
  const rest = position ? matching.filter((item) => compare(item, position) > 0) : matching;

  const tasks: A2ATask[] = [];
  let last: (typeof rest)[number] | undefined;
  let room = limits.maxResponseBytes - ENVELOPE_BYTES;
  for (const item of rest.slice(0, query.pageSize)) {
    const history = await historyOf(access, item.record, caller, query.historyLength);
    let task = access.runner.snapshot(item.record, history, query.includeArtifacts);
    if (sizeOf(task) > room) {
      if (tasks.length > 0) break;
      task = shortened(access.runner.snapshot(item.record, undefined, false), room);
    }
    room -= sizeOf(task);
    tasks.push(task);
    last = item;
  }
  const more = last !== undefined && tasks.length < rest.length;
  return {
    tasks,
    nextPageToken: more && last ? pageTokens.issue({ timestamp: last.timestamp, id: last.id }, binding) : "",
    pageSize: query.pageSize,
    totalSize: matching.length,
  };
}
