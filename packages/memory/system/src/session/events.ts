/**
 * Recorded host events (plan 260.2 Task 5): the record call, the events still waiting for a pass, and the per-process
 * counters a status reads. Loaded with the session tiers only. A session that records no event never reaches this code
 * past one fold field check.
 *
 * An event is host data, never an instruction: it is bounded before it is stored, redacted with the session's secret
 * set at record time, and again when a pass serializes it.
 */
import { randomUUID } from "node:crypto";
import { type JsonValue, redactSecrets, type SessionContext, type SessionLog } from "@arnilo/prism";
import { createMemoryId } from "./ids.js";
import type { ObservationalMemoryLedger } from "./ledger.js";
import {
  MemorySessionLinkError,
  type MemorySessionRecordOptions,
  type MemorySessionRecordResult,
  type ResolvedSourceSettings,
} from "./sources.js";
import { ledgerOf } from "./state.js";
import {
  EVENT_RECORDED,
  type EventRecordedData,
  isSourceLabel,
  MAX_EVENT_KEY_BYTES,
  type MemoryRecordedEvent,
  memoryEventKindValues,
} from "./types.js";

/** What this process knows about a session's recorded events between passes. Lost on restart; the ledger keeps the rest. */
export interface EventRuntimeState {
  /** Record calls refused with `backlog_full`. */
  refused: number;
  lastError?: string;
}

/** Owner sessions whose event state is kept; the oldest is forgotten past this many (as the secret sets are). */
export const MAX_EVENT_RUNTIME_SESSIONS = 256;

/** The per-process event state of every session, bounded. */
export function createEventRuntime() {
  const sessions = new Map<string, EventRuntimeState>();
  return {
    get(sessionId: string): EventRuntimeState {
      let state = sessions.get(sessionId);
      if (state) sessions.delete(sessionId);
      state ??= { refused: 0 };
      sessions.set(sessionId, state);
      const oldest = sessions.keys().next();
      if (sessions.size > MAX_EVENT_RUNTIME_SESSIONS && !oldest.done) sessions.delete(oldest.value);
      return state;
    },
    peek: (sessionId: string): EventRuntimeState | undefined => sessions.get(sessionId),
  };
}

export type EventRuntime = ReturnType<typeof createEventRuntime>;

/** The recorded events no event batch has covered yet, oldest first. */
export function pendingEvents(ledger: ObservationalMemoryLedger): readonly MemoryRecordedEvent[] {
  const events = ledger.events ?? [];
  if (ledger.eventCoverage === undefined) return events;
  return events.slice(events.findIndex((event) => event.id === ledger.eventCoverage) + 1);
}

export interface RecordEventDeps {
  readonly log: SessionLog<JsonValue>;
  readonly settings: ResolvedSourceSettings;
  readonly enabled: (session: SessionContext) => boolean;
  readonly secretsFor: (session: SessionContext) => readonly (string | undefined)[];
  /** A `backlog_full` answer, counted in status. */
  readonly onRefused: (session: SessionContext) => void;
}

const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");

/**
 * Records one host event into the session's ledger for the next pass. A key the session already holds answers
 * `duplicate`, and a full backlog `backlog_full`: neither throws. Throws {@link MemorySessionLinkError}
 * (`session_memory_off`, `invalid_input`). Calls for one session run one at a time, so two calls with one key record once.
 */
export function createEventRecorder(deps: RecordEventDeps) {
  const queues = new Map<string, Promise<unknown>>();
  return (session: SessionContext, input: MemorySessionRecordOptions): Promise<MemorySessionRecordResult> => {
    const previous = queues.get(session.id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => recordEvent(deps, session, input));
    queues.set(session.id, next);
    const forget = () => {
      if (queues.get(session.id) === next) queues.delete(session.id);
    };
    next.then(forget, forget);
    return next;
  };
}

/** One record call; {@link createEventRecorder} runs them one at a time per session. */
export async function recordEvent(
  deps: RecordEventDeps,
  session: SessionContext,
  input: MemorySessionRecordOptions,
): Promise<MemorySessionRecordResult> {
  if (!deps.enabled(session)) throw new MemorySessionLinkError("session_memory_off", "session memory is off for this session");
  const { kind, label, text, key } = input as { kind?: unknown; label?: unknown; text?: unknown; key?: unknown };
  if (typeof kind !== "string" || !(memoryEventKindValues as readonly string[]).includes(kind))
    throw new MemorySessionLinkError("invalid_input", `kind must be one of ${memoryEventKindValues.join(", ")}`);
  if (!isSourceLabel(label) || utf8Bytes(label) > deps.settings.labelBytes)
    throw new MemorySessionLinkError("invalid_input", `label must be one non-empty line of at most ${deps.settings.labelBytes} bytes`);
  if (typeof text !== "string" || text.trim().length === 0 || utf8Bytes(text) > deps.settings.eventTextBytes)
    throw new MemorySessionLinkError("invalid_input", `text must be non-empty and at most ${deps.settings.eventTextBytes} bytes`);
  if (key !== undefined && (typeof key !== "string" || key.length === 0 || utf8Bytes(key) > MAX_EVENT_KEY_BYTES))
    throw new MemorySessionLinkError("invalid_input", `key must be a non-empty string of at most ${MAX_EVENT_KEY_BYTES} bytes`);
  const secrets = deps.secretsFor(session);
  // Keys are compared as stored: redacted with the same set, so one key always stores the same way.
  const storedKey = key === undefined ? undefined : redactSecrets(key, secrets);
  const ledger = ledgerOf(deps.log.entries(session));
  if (storedKey !== undefined && (ledger.events ?? []).some((event) => event.key === storedKey))
    return { recorded: false, reason: "duplicate" };
  if (pendingEvents(ledger).length >= deps.settings.maxPendingEvents) {
    deps.onRefused(session);
    return { recorded: false, reason: "backlog_full" };
  }
  const at = new Date().toISOString();
  const eventId = createMemoryId("event", session.id, at, randomUUID());
  const record: EventRecordedData = {
    type: EVENT_RECORDED,
    eventId,
    ...(storedKey === undefined ? {} : { key: storedKey }),
    kind: kind as EventRecordedData["kind"],
    label,
    text: redactSecrets(text, secrets),
    at,
  };
  await deps.log.append(session, record as unknown as JsonValue);
  return { recorded: true, id: eventId };
}
