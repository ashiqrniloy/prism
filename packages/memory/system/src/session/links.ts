/**
 * Linked sessions (plan 260.2 Task 4): the link call, the per-process state of each linked source, and the status rows.
 * Loaded with the session tiers only. A session with no link records never reaches this code past one fold field check.
 *
 * The memory system never discovers a session: it reads only ids the host linked, through the host's reader service.
 */
import { type JsonValue, redactSecrets, type SessionContext, type SessionLog } from "@arnilo/prism";
import { truncateWorkerText } from "@arnilo/prism-memory-system/core";
import type { ObservationalMemoryLedger } from "./ledger.js";
import {
  MemorySessionLinkError,
  type MemorySessionLinkOptions,
  type MemorySessionLinkResult,
  type MemorySessionReader,
  type ResolvedSourceSettings,
} from "./sources.js";
import { ledgerOf } from "./state.js";
import {
  isMemoryObservation,
  isSourceLabel,
  isSourceSessionId,
  isSourcesRecordedData,
  SESSION_LINK_RECORDED,
  type SessionLinkRecordedData,
} from "./types.js";

/** What this process knows about one linked source between passes. Lost on restart; the ledger keeps the rest. */
export interface SourceRuntimeState {
  pending: boolean;
  lastError?: string;
  /** Milliseconds from the newest linked entry the last pass covered to that pass. */
  lagMs: number;
  lastObservedAt?: string;
  /** The newest linked `user` message seen, redacted and bounded: a later batch without one carries it as context. */
  request?: string;
}

/** Owner sessions whose source state is kept; the oldest is forgotten past this many (as the secret sets are). */
export const MAX_SOURCE_RUNTIME_SESSIONS = 256;

/** The per-process state of every linked source, by owner session, bounded. */
export function createSourceRuntime() {
  const owners = new Map<string, Map<string, SourceRuntimeState>>();
  return {
    get(ownerId: string, sessionId: string): SourceRuntimeState {
      let sources = owners.get(ownerId);
      if (sources) owners.delete(ownerId);
      sources ??= new Map();
      owners.set(ownerId, sources);
      const oldest = owners.keys().next();
      if (owners.size > MAX_SOURCE_RUNTIME_SESSIONS && !oldest.done) owners.delete(oldest.value);
      let state = sources.get(sessionId);
      if (!state) {
        state = { pending: false, lagMs: 0 };
        sources.set(sessionId, state);
      }
      return state;
    },
    peek(ownerId: string, sessionId: string): SourceRuntimeState | undefined {
      return owners.get(ownerId)?.get(sessionId);
    },
  };
}

export type SourceRuntime = ReturnType<typeof createSourceRuntime>;

/** An error as the text a status row or report carries: redacted with the session's secrets, then truncated. */
export function sourceErrorText(error: unknown, secrets: readonly (string | undefined)[], maxBytes: number): string {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "linked session pass failed";
  return truncateWorkerText(redactSecrets(text, secrets), maxBytes);
}

export interface SessionLinkDeps {
  readonly log: SessionLog<JsonValue>;
  readonly settings: ResolvedSourceSettings;
  readonly enabled: (session: SessionContext) => boolean;
  readonly reader: () => MemorySessionReader | undefined;
  readonly secretsFor: (session: SessionContext) => readonly (string | undefined)[];
  readonly maxErrorBytes: number;
}

const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");

/**
 * Links (or, with `active: false`, unlinks) a session. A link is checked with one read of the linked session, so a
 * host never silently observes nothing (A2). Re-linking takes the new label; a call that changes nothing appends no
 * record. Throws {@link MemorySessionLinkError}.
 */
export async function linkSession(
  deps: SessionLinkDeps,
  session: SessionContext,
  input: MemorySessionLinkOptions,
): Promise<MemorySessionLinkResult> {
  if (!deps.enabled(session)) throw new MemorySessionLinkError("session_memory_off", "session memory is off for this session");
  const { sessionId, label } = input as { sessionId?: unknown; label?: unknown };
  const active = (input as { active?: unknown }).active ?? true;
  if (!isSourceSessionId(sessionId) || sessionId === session.id)
    throw new MemorySessionLinkError("invalid_input", "sessionId must name another session in at most 256 bytes");
  if (!isSourceLabel(label) || utf8Bytes(label) > deps.settings.labelBytes)
    throw new MemorySessionLinkError("invalid_input", `label must be one non-empty line of at most ${deps.settings.labelBytes} bytes`);
  if (typeof active !== "boolean") throw new MemorySessionLinkError("invalid_input", "active must be a boolean");
  const links = ledgerOf(deps.log.entries(session)).links ?? [];
  const existing = links.find((link) => link.sessionId === sessionId);
  const activeCount = links.filter((link) => link.active).length;
  if (active) {
    if (!existing?.active && activeCount >= deps.settings.maxLinks)
      throw new MemorySessionLinkError(
        "too_many_links",
        `this session already links sources.maxLinks (${deps.settings.maxLinks}) sessions`,
      );
    const reader = deps.reader();
    if (!reader) throw new MemorySessionLinkError("reader_missing", "no memory.system.sessionReader service is provided");
    try {
      await reader.read(sessionId, { limit: 1 });
    } catch (error) {
      throw new MemorySessionLinkError("source_unreachable", sourceErrorText(error, deps.secretsFor(session), deps.maxErrorBytes));
    }
  }
  if (existing?.label !== label || existing.active !== active) {
    const record: SessionLinkRecordedData = { type: SESSION_LINK_RECORDED, sessionId, label, active, at: new Date().toISOString() };
    await deps.log.append(session, record as unknown as JsonValue);
  }
  const sources = activeCount + (active && !existing?.active ? 1 : 0) - (!active && existing?.active ? 1 : 0);
  return { linked: active, sources };
}

/** Totals the ledger holds for one linked session, over every batch recorded for it. */
interface SourceTotals {
  entries: number;
  observations: number;
  bytes: number;
  cutEntries: number;
  cutBytes: number;
}

/**
 * `memory:session:status`'s `sources` rows: one per link, in first-link order. Totals come from the ledger (so they
 * survive a restart); `pending`, `lastError`, `lagMs` and `lastObservedAt` from this process.
 */
export function sourceStatusRows(
  records: readonly JsonValue[],
  ledger: ObservationalMemoryLedger,
  runtime: (sessionId: string) => SourceRuntimeState | undefined,
): JsonValue[] {
  const totals = new Map<string, SourceTotals>();
  for (const record of records) {
    if (!isSourcesRecordedData(record) || record.source.kind !== "session") continue;
    const total = totals.get(record.source.sessionId) ?? { entries: 0, observations: 0, bytes: 0, cutEntries: 0, cutBytes: 0 };
    total.entries += record.entries ?? 0;
    total.observations += record.observations.filter(isMemoryObservation).length;
    total.bytes += record.bytes ?? 0;
    total.cutEntries += record.cutEntries ?? 0;
    total.cutBytes += record.cutBytes ?? 0;
    totals.set(record.source.sessionId, total);
  }
  return (ledger.links ?? []).map((link) => {
    const total = totals.get(link.sessionId) ?? { entries: 0, observations: 0, bytes: 0, cutEntries: 0, cutBytes: 0 };
    const state = runtime(link.sessionId);
    return {
      label: link.label,
      sessionId: link.sessionId,
      active: link.active,
      observedEntries: total.entries,
      observations: total.observations,
      bytes: total.bytes,
      cutEntries: total.cutEntries,
      cutBytes: total.cutBytes,
      pending: state?.pending ?? false,
      ...(state?.lastError === undefined ? {} : { lastError: state.lastError }),
      lagMs: state?.lagMs ?? 0,
      ...(state?.lastObservedAt === undefined ? {} : { lastObservedAt: state.lastObservedAt }),
    };
  });
}
