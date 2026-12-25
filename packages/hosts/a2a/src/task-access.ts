import { createHash } from "node:crypto";
import type { Message, RunStateBounds, SessionEntry } from "@arnilo/prism";
import { pendingFromSuspension } from "@arnilo/prism-hosts/kit";
import { decodeTaskId, encodeTaskId, pendingParts } from "./codec.js";
import { type A2AContexts, type Caller, newRecord, notFound, type TaskRecord, type TaskTable } from "./registry.js";
import type { TaskRunner } from "./task-runner.js";

/** What finding a caller's task needs. */
export interface TaskAccess {
  readonly contexts: A2AContexts;
  readonly tasks: TaskTable;
  readonly runner: TaskRunner;
  readonly bounds: RunStateBounds;
}

/** Names, in a task's stored input message, the principal that started it. A digest: the id itself is not stored. */
const STARTED_BY = "a2aStartedBy";

function starterOf(principalKey: string): string {
  return createHash("sha256").update(principalKey).digest("hex");
}

/** The input message with its starter recorded, so the task can be given back to that principal after a restart. */
export function withStarter(input: Message, caller: Caller): Message {
  return { ...input, metadata: { ...input.metadata, [STARTED_BY]: starterOf(caller.principalKey) } };
}

/**
 * Whether a stored run was started by the caller. Several principals may share an ownership scope, so opening the
 * session proves nothing. A run without the record counts only in the scope derived from this one principal.
 */
function startedBy(entries: readonly SessionEntry[], runId: string, caller: Caller): boolean {
  const starter = recordedStarter(entries, runId);
  return starter === undefined ? inDerivedScope(caller) : starter === starterOf(caller.principalKey);
}

function recordedStarter(entries: readonly SessionEntry[], runId: string): unknown {
  return entries
    .filter((entry) => entry.kind === "message" && entry.runId === runId && entry.message?.role === "user")
    .map((entry) => entry.message?.metadata?.[STARTED_BY])
    .find((value) => value !== undefined);
}

function inDerivedScope(caller: Caller): boolean {
  return caller.ownership?.userId === caller.principalKey;
}

/**
 * Whether a task of this context still waits for a decision that someone can send. A stored run that names no starter
 * can be answered by nobody in a shared scope, so it must not hold the context: a new message drops it, tool unrun.
 */
export function awaitsDecision(access: TaskAccess, contextId: string, entries: readonly SessionEntry[], caller: Caller): boolean {
  const suspension = pendingFromSuspension(entries, access.bounds);
  if (!suspension) return false;
  if (access.tasks.get(encodeTaskId(contextId, suspension.runId))) return true;
  return recordedStarter(entries, suspension.runId) !== undefined || inDerivedScope(caller);
}

/** Whether the task belongs to the caller: the same principal, under the same ownership scope. */
export function ownsTask(record: TaskRecord, caller: Caller): boolean {
  return record.principalKey === caller.principalKey && record.scopeKey === caller.scopeKey;
}

/**
 * The caller's task a context waits on, read back from its session; not registered. `undefined` when there is none.
 * Its timestamp is the suspension's own, so two reads of one suspension agree.
 */
export async function suspendedTask(access: TaskAccess, contextId: string, caller: Caller): Promise<TaskRecord | undefined> {
  const context = await access.contexts.contextFor(contextId, caller, false);
  const entries = await context.session.entries();
  const suspension = pendingFromSuspension(entries, access.bounds);
  if (!suspension || !startedBy(entries, suspension.runId, caller)) return undefined;
  const record = newRecord(contextId, suspension.runId, caller, "TASK_STATE_INPUT_REQUIRED");
  const stored = Date.parse(entries.filter((entry) => entry.kind === "suspended_run").at(-1)?.timestamp ?? "");
  if (Number.isFinite(stored)) record.timestamp = new Date(stored).toISOString();
  record.pending = suspension.pending;
  record.statusMessage = access.runner.statusMessage(record, pendingParts(suspension.pending));
  return record;
}

/** A task the caller owns: from the registry, else recovered from its session when it is still suspended. */
export async function lookupTask(access: TaskAccess, taskId: string, caller: Caller): Promise<TaskRecord> {
  const known = access.tasks.get(taskId);
  if (known) {
    if (!ownsTask(known, caller)) throw notFound();
    return known;
  }
  const decoded = decodeTaskId(taskId);
  if (!decoded) throw notFound();
  const record = await suspendedTask(access, decoded.contextId, caller);
  if (record?.runId !== decoded.runId) throw notFound();
  // Another request may have recovered it while this one read the session.
  const raced = access.tasks.get(taskId);
  if (raced) {
    if (!ownsTask(raced, caller)) throw notFound();
    return raced;
  }
  access.tasks.register(record);
  return record;
}
