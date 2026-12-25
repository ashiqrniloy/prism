/**
 * What both durable event sources share below their SQL: the host's limits, input and stored-row validation, the
 * run and tail cursors, and the errors. Nothing here knows a dialect or a connection.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  type AgentEventRecord,
  AgentEventSourceError,
  type AgentEventSourceOptions,
  type AgentEventSourceRead,
  type DurableAgentEventRecord,
  type OwnershipScope,
} from "@arnilo/prism";
import type { TenantEventTailRead } from "./event-source.js";
import type { AgentEventRow } from "./index.js";

const DEFAULT_MAX_EVENT_BYTES = 64 * 1024;
const DEFAULT_MAX_PAGE_SIZE = 100;
const DEFAULT_MAX_CURSOR_BYTES = 4 * 1024;
const DEFAULT_MAX_SUBSCRIBERS = 256;
const DEFAULT_RECONNECT_INITIAL_MS = 100;
const DEFAULT_RECONNECT_MAX_MS = 5000;
const DEFAULT_MAX_RETAINED_EVENTS_PER_RUN = 100_000;
const DEFAULT_MAX_RETENTION_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** The run cursor: it names one stored event and its exact owner, and is signed. */
type RunCursor = {
  readonly v: 1;
  readonly tenantId: string;
  readonly accountId?: string;
  readonly userId?: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly sequence: number;
  readonly id: string;
};

/** The tail cursor: a tenant and the last position read. It names no stored row, so a deleted row never breaks it. */
type TailCursor = { readonly v: 1; readonly kind: "tail"; readonly tenantId: string; readonly position: number };

/**
 * A SQL event source's limits with their defaults applied. `maxQueuedEvents` has no place here: a wake is a flag, so
 * nothing queues.
 */
export type AgentEventSourceLimits = Required<Omit<AgentEventSourceOptions, "maxQueuedEvents">>;

export type NormalizedEventRecord = Omit<DurableAgentEventRecord, "sequence"> & { readonly sequence?: number };
export type NormalizedEventRead = AgentEventSourceRead & {
  readonly ownership: Required<Pick<OwnershipScope, "tenantId">> & OwnershipScope;
  readonly limit: number;
};

/** The host's limits, each a positive safe integer with the host's value as the cap. The store sets the poll default. */
export function resolveEventSourceLimits(options: AgentEventSourceOptions, defaultPollIntervalMs: number): AgentEventSourceLimits {
  const limits = {
    maxEventBytes: bounded(options.maxEventBytes, DEFAULT_MAX_EVENT_BYTES, "maxEventBytes"),
    maxPageSize: bounded(options.maxPageSize, DEFAULT_MAX_PAGE_SIZE, "maxPageSize"),
    maxCursorBytes: bounded(options.maxCursorBytes, DEFAULT_MAX_CURSOR_BYTES, "maxCursorBytes"),
    maxSubscribers: bounded(options.maxSubscribers, DEFAULT_MAX_SUBSCRIBERS, "maxSubscribers"),
    pollIntervalMs: bounded(options.pollIntervalMs, defaultPollIntervalMs, "pollIntervalMs"),
    reconnectInitialMs: bounded(options.reconnectInitialMs, DEFAULT_RECONNECT_INITIAL_MS, "reconnectInitialMs"),
    reconnectMaxMs: bounded(options.reconnectMaxMs, DEFAULT_RECONNECT_MAX_MS, "reconnectMaxMs"),
    maxRetainedEventsPerRun: bounded(options.maxRetainedEventsPerRun, DEFAULT_MAX_RETAINED_EVENTS_PER_RUN, "maxRetainedEventsPerRun"),
    maxRetentionAgeMs: bounded(options.maxRetentionAgeMs, DEFAULT_MAX_RETENTION_AGE_MS, "maxRetentionAgeMs"),
  };
  if (limits.reconnectInitialMs > limits.reconnectMaxMs) throw inputError("reconnectInitialMs must not exceed reconnectMaxMs");
  return limits;
}

/** The signed cursor of one run's events. Without a host secret a cursor is valid only in this source. */
export function createRunCursorCodec(secret: string | Uint8Array | undefined, maxCursorBytes: number) {
  const key = secret === undefined ? randomBytes(32) : Buffer.from(secret);
  if (key.length === 0 || key.length > 4096) throw inputError("Invalid event cursor secret");
  const sign = (body: string) => createHmac("sha256", key).update(body).digest();
  return {
    encode(record: DurableAgentEventRecord): string {
      // The cursor carries the owner, so an owner-less durable event cannot be resumed by one.
      if (record.tenantId === undefined) throw new Error("Prism durable event cursor requires a tenantId");
      const payload: RunCursor = {
        v: 1,
        tenantId: record.tenantId,
        ...(record.accountId === undefined ? {} : { accountId: record.accountId }),
        ...(record.userId === undefined ? {} : { userId: record.userId }),
        sessionId: record.sessionId,
        runId: record.runId,
        sequence: record.sequence,
        id: record.id,
      };
      const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
      const encoded = `${body}.${sign(body).toString("base64url")}`;
      if (Buffer.byteLength(encoded, "utf8") > maxCursorBytes) throw inputError();
      return encoded;
    },
    decode(encoded: string, input: NormalizedEventRead): RunCursor {
      assertCursorText(encoded, maxCursorBytes);
      const [body, signature, extra] = encoded.split(".");
      if (!body || !signature || extra !== undefined) throw cursorError();
      const expected = sign(body);
      const actual = Buffer.from(signature, "base64url");
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw cursorError();
      const value = parseCursorBody(body);
      if (!validRunCursor(value)) throw cursorError();
      if (!sameOwnership(input.ownership, value) || value.sessionId !== input.sessionId || value.runId !== input.runId) throw cursorError();
      return value;
    },
  };
}

export function encodeTailCursor(tenantId: string, position: number, maxCursorBytes: number): string {
  const payload: TailCursor = { v: 1, kind: "tail", tenantId, position };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  if (Buffer.byteLength(encoded, "utf8") > maxCursorBytes) throw inputError();
  return encoded;
}

/** The position to read after. Refuses anything {@link encodeTailCursor} did not write for this tenant. */
export function decodeTailCursor(encoded: string, tenantId: string, maxCursorBytes: number): number {
  assertCursorText(encoded, maxCursorBytes);
  const value = parseCursorBody(encoded) as Partial<TailCursor> | null;
  const position = value?.position;
  if (!Number.isSafeInteger(position) || (position as number) < 1) throw cursorError();
  // One spelling per cursor: encoding the parts again also refuses extra keys, another version and another tenant.
  if (encodeTailCursor(tenantId, position as number, maxCursorBytes) !== encoded) throw cursorError();
  return position as number;
}

export function normalizeEventRecord(input: AgentEventRecord, maxEventBytes: number): NormalizedEventRecord {
  if (!input || typeof input !== "object") throw inputError();
  const record = clone(input);
  const ownership = normalizeEventOwnership(record);
  const sessionId = requiredText(record.sessionId);
  const runId = requiredText(record.runId);
  const id = requiredText(record.id);
  if (
    record.redacted !== true ||
    record.type !== record.event?.type ||
    record.event?.sessionId !== sessionId ||
    record.event?.runId !== runId
  ) {
    throw inputError();
  }
  parseEventTimestamp(record.timestamp);
  if (record.sequence !== undefined && !positiveInteger(record.sequence)) throw inputError();
  if (Buffer.byteLength(JSON.stringify(record), "utf8") > maxEventBytes) throw inputError();
  return { ...record, ...ownership, id, sessionId, runId };
}

export function normalizeEventRead(input: AgentEventSourceRead, maxPageSize: number): NormalizedEventRead {
  if (!input || typeof input !== "object") throw inputError();
  return {
    ...input,
    ownership: normalizeEventOwnership(input.ownership),
    sessionId: requiredText(input.sessionId),
    runId: requiredText(input.runId),
    limit: pageLimit(input.limit, maxPageSize),
  };
}

export function normalizeTailRead(
  input: TenantEventTailRead,
  limits: Pick<AgentEventSourceLimits, "maxPageSize" | "maxCursorBytes">,
): { readonly tenantId: string; readonly after: number; readonly limit: number } {
  if (!input || typeof input !== "object") throw inputError();
  if (typeof input.tenantId !== "string" || input.tenantId.length === 0) throw inputError("A tenant event tail needs a tenantId");
  // A tenant whose cursor could not be written back must fail here, not after its first event.
  encodeTailCursor(input.tenantId, Number.MAX_SAFE_INTEGER, limits.maxCursorBytes);
  return {
    tenantId: input.tenantId,
    after: input.after === undefined ? 0 : decodeTailCursor(input.after, input.tenantId, limits.maxCursorBytes),
    limit: pageLimit(input.limit, limits.maxPageSize),
  };
}

/** A read's page size: the caller's `limit`, at most the host's `maxPageSize`. */
function pageLimit(value: number | undefined, maxPageSize: number): number {
  const resolved = bounded(value, maxPageSize, "page limit");
  if (resolved > maxPageSize) throw inputError("page limit is outside its allowed range");
  return resolved;
}

export function normalizeEventOwnership(input: OwnershipScope | undefined): Required<Pick<OwnershipScope, "tenantId">> & OwnershipScope {
  if (!input || typeof input.tenantId !== "string" || input.tenantId.length === 0) throw inputError();
  if (input.accountId !== undefined && (typeof input.accountId !== "string" || input.accountId.length === 0)) throw inputError();
  if (input.userId !== undefined && (typeof input.userId !== "string" || input.userId.length === 0)) throw inputError();
  return {
    tenantId: input.tenantId,
    ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
    ...(input.userId === undefined ? {} : { userId: input.userId }),
  };
}

/**
 * A stored row as a durable event. `maxEventBytes` applies the append rules to it again; without it only the parts a
 * reader needs are checked, for rows a run ledger wrote under its own, wider rules.
 */
export function storedEvent<R>(
  toRecord: (row: AgentEventRow<R>) => AgentEventRecord,
  row: AgentEventRow<R>,
  maxEventBytes: number | undefined,
): DurableAgentEventRecord {
  try {
    const record = toRecord(row);
    const { runId, sequence } = record;
    if (!runId || !positiveInteger(sequence)) throw inputError();
    if (maxEventBytes !== undefined) normalizeEventRecord(record, maxEventBytes);
    return { ...record, runId, sequence: sequence as number };
  } catch {
    throw inputError("Invalid stored agent event");
  }
}

/** The two records are equal apart from the sequence the store assigned. */
export function sameEventRecord(existing: DurableAgentEventRecord, input: NormalizedEventRecord): boolean {
  const { sequence: _existingSequence, ...existingWithoutSequence } = existing;
  const { sequence: _inputSequence, ...inputWithoutSequence } = input;
  return stableJson(existingWithoutSequence) === stableJson(inputWithoutSequence);
}

export function parseEventTimestamp(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) throw inputError();
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== value) throw inputError();
  return parsed;
}

/** A host-set event-source limit: a positive safe integer. The host's value is the cap (plan 239 Task 5). */
export function bounded(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!positiveInteger(resolved)) throw inputError(`${name} is outside its allowed range`);
  return resolved;
}

function positiveInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

function assertCursorText(encoded: unknown, maxCursorBytes: number): void {
  if (typeof encoded !== "string" || encoded.length === 0 || Buffer.byteLength(encoded, "utf8") > maxCursorBytes) throw cursorError();
}

function parseCursorBody(body: string): unknown {
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    throw cursorError();
  }
}

function validRunCursor(value: unknown): value is RunCursor {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const cursor = value as Record<string, unknown>;
  const text = (field: unknown) => typeof field === "string" && field.length > 0;
  return (
    cursor.v === 1 &&
    text(cursor.tenantId) &&
    (cursor.accountId === undefined || text(cursor.accountId)) &&
    (cursor.userId === undefined || text(cursor.userId)) &&
    text(cursor.sessionId) &&
    text(cursor.runId) &&
    positiveInteger(cursor.sequence) &&
    text(cursor.id)
  );
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
    .join(",")}}`;
}

function clone<T>(value: T): T {
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new Error();
    return JSON.parse(encoded) as T;
  } catch {
    throw inputError();
  }
}

function sameOwnership(left: OwnershipScope, right: OwnershipScope): boolean {
  return left.tenantId === right.tenantId && left.accountId === right.accountId && left.userId === right.userId;
}

function requiredText(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw inputError();
  return value;
}

export function throwIfEventReadAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
}

export function inputError(message = "Invalid agent event source input"): AgentEventSourceError {
  return new AgentEventSourceError("ERR_PRISM_AGENT_EVENT_SOURCE_INPUT", message);
}

function cursorError(): AgentEventSourceError {
  return new AgentEventSourceError("ERR_PRISM_AGENT_EVENT_SOURCE_CURSOR", "Invalid agent event cursor");
}

export function retentionError(): AgentEventSourceError {
  return new AgentEventSourceError("ERR_PRISM_AGENT_EVENT_SOURCE_RETENTION", "Agent event history is unavailable");
}

export function overflowError(): AgentEventSourceError {
  return new AgentEventSourceError("ERR_PRISM_AGENT_EVENT_SOURCE_OVERFLOW", "Agent event subscription overflow");
}

export function closedError(): AgentEventSourceError {
  return new AgentEventSourceError("ERR_PRISM_AGENT_EVENT_SOURCE_CLOSED", "Agent event source is closed");
}
