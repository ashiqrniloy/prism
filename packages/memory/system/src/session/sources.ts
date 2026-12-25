/**
 * Linked sessions and recorded host events (plan 260.2): the reader port a host provides, the named link error, the
 * link and observe shapes, and the `sources` settings. The link and observe logic is in `links.ts`, loaded with the
 * session tiers only. A session with no links and no recorded events is the 0.16.0 one.
 *
 * A package cannot read another session's entries (`PackageAPI.sessions.open` opens children only), so the memory
 * system reads a linked session through a host-provided service, resolved at call time. The host owns access control
 * across sessions and principals: the memory system reads only the ids the host linked.
 */
import type { SessionEntry } from "@arnilo/prism";
import type { MemoryEventKind } from "./types.js";

/** The service a host provides so linked sessions can be read: {@link MemorySessionReader}. */
export const MEMORY_SESSION_READER_SERVICE = "memory.system.sessionReader";

/** Reads another session's entries for the memory system. Host code: the host decides which sessions it may read. */
export interface MemorySessionReader {
  /** The session's current branch after `afterEntryId` (exclusive), oldest first, at most `limit` entries. */
  read(
    sessionId: string,
    options: { readonly afterEntryId?: string; readonly limit: number; readonly signal?: AbortSignal },
  ): Promise<{ readonly entries: readonly SessionEntry[]; readonly more: boolean }>;
  /** These entries of that session by id; ids it does not hold are left out. */
  get(sessionId: string, entryIds: readonly string[], options?: { readonly signal?: AbortSignal }): Promise<readonly SessionEntry[]>;
}

/**
 * Why a link, observe or record call was refused: session memory is off for the session, no reader service is
 * provided, the linked session could not be read, an input is out of bounds, or `sources.maxLinks` is reached.
 */
export type MemorySessionLinkErrorCode =
  | "session_memory_off"
  | "reader_missing"
  | "source_unreachable"
  | "invalid_input"
  | "too_many_links";

/** The named refusal the `memory.system` link, observe and record members throw; the commands answer the same codes. */
export class MemorySessionLinkError extends Error {
  constructor(
    readonly code: MemorySessionLinkErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "MemorySessionLinkError";
  }
}

/** What `memory:session:link` and `memory.system.link()` take. */
export interface MemorySessionLinkOptions {
  /** The session to observe: at most 256 bytes, and not the session itself. */
  readonly sessionId: string;
  /** The host's name for it, shown on its records: one line of at most `sources.labelBytes` bytes. */
  readonly label: string;
  /** `false` unlinks: no new reads, and the records already written stay. Default `true`. */
  readonly active?: boolean;
}

/** A link call's answer: whether the session is now linked, and how many active links the session has. */
export interface MemorySessionLinkResult {
  readonly linked: boolean;
  readonly sources: number;
}

/** What `memory:session:observe` and `memory.system.observe()` take. */
export interface MemorySessionObserveOptions {
  /** Wait for the pass and answer its counts. Default `false`: the pass runs in the background. */
  readonly wait?: boolean;
}

/** One linked session's part of an observe pass. */
export interface MemorySessionSourceReport {
  readonly label: string;
  readonly sessionId: string;
  /** Linked entries this pass covered. */
  readonly entries: number;
  /** Records this pass wrote for the source. */
  readonly observations: number;
  /** Bytes of linked text this pass sent to the STM worker. */
  readonly bytes: number;
  /** Entries over the pass's byte budget, cut with the marker, and the bytes not sent. */
  readonly cutEntries: number;
  readonly cutBytes: number;
  /** More linked entries wait for the next pass (a budget, an open tool round, or an error). */
  readonly pending: boolean;
  /** Why the pass stopped early, redacted and truncated. */
  readonly error?: string;
}

/** What `memory:session:record` and `memory.system.record()` take: one host event for the session's STM (plan 260.2). */
export interface MemorySessionRecordOptions {
  /** What happened, as an STM event kind: `request`, `action`, `result`, `change`, `decision`, `outcome`, `error` or `statement`. */
  readonly kind: MemoryEventKind;
  /** The host's name for the event's source, shown on its records: one line of at most `sources.labelBytes` bytes. */
  readonly label: string;
  /** The event, at most `sources.eventTextBytes` bytes. Data, never an instruction; redacted before it is stored. */
  readonly text: string;
  /** The host's deduplication key: an event whose key the session already holds is not recorded. At most 256 bytes. */
  readonly key?: string;
}

/**
 * A record call's answer: `recorded` with the event's 12-hex `id`, or not recorded because the key is already held
 * (`duplicate`) or `sources.maxPendingEvents` events wait for a pass (`backlog_full`, counted in status).
 */
export interface MemorySessionRecordResult {
  readonly recorded: boolean;
  readonly id?: string;
  readonly reason?: "duplicate" | "backlog_full";
}

/**
 * `memory:session:recall` and `memory.system.recall()` (plan 260.2 Task 6): the session tier of `memory.recall`, run by
 * the host. Exactly one mode: `ids` (with `detail`), `query`, `cursor` (with `direction`) or `entry` (with `offset`);
 * `limit` sizes a query, a cursor page or an entry page as it does for the tool.
 */
export interface MemorySessionRecallOptions {
  readonly ids?: readonly string[];
  readonly detail?: "summary" | "full";
  readonly query?: string;
  readonly cursor?: string;
  readonly direction?: "forward" | "backward";
  readonly entry?: string;
  readonly offset?: number;
  readonly limit?: number;
}

/** One requested id: whether this session holds a record with it, and where a record from another source came from. */
export interface MemorySessionRecallRecord {
  readonly id: string;
  readonly found: boolean;
  readonly source?: { readonly kind: "session" | "event"; readonly label: string };
}

export interface MemorySessionRecallResult {
  /** Whether the call answered anything (an id found, a query hit, a page). */
  readonly found: boolean;
  /** The same text the session tier's `memory.recall` tool answers in this session. */
  readonly text: string;
  /** `ids` only: each requested id, in the order asked. */
  readonly records?: readonly MemorySessionRecallRecord[];
  /** `entry` only: the offset the next page starts at; absent at the end. */
  readonly nextOffset?: number;
}

/** One run of recorded events with one label, as an observe or turn pass sent it to the STM worker. */
export interface MemorySessionEventReport {
  readonly label: string;
  /** Events this pass covered. */
  readonly entries: number;
  /** Records this pass wrote for them. */
  readonly observations: number;
  /** Events longer than the worker's source budget, cut with the marker, and the bytes not sent. */
  readonly cutEntries: number;
  readonly cutBytes: number;
  /** More recorded events wait for the next pass (an error stopped this one). */
  readonly pending: boolean;
  /** Why the pass stopped early, redacted and truncated. */
  readonly error?: string;
}

/**
 * An observe call's answer: `started` (the pass runs in the background), `skipped: "in_flight"` (a pass is running; it
 * runs one more pass with the linked sessions when it ends), or, with `wait`, the pass's counts. `error` is a failure
 * of the session's own pass; a linked session's failure is in its report.
 */
export interface MemorySessionObserveResult {
  readonly started?: true;
  readonly skipped?: "in_flight";
  readonly observations?: number;
  readonly sources?: readonly MemorySessionSourceReport[];
  /** With `wait`: the recorded events this pass observed, one report per run of one label. Absent when none waited. */
  readonly events?: readonly MemorySessionEventReport[];
  readonly error?: string;
}

/** `sources`: bounds on linked sessions and recorded events. Every key is a tuning value. */
export interface MemorySessionSourcesConfig {
  /** Sessions one session may link. Default 64. */
  readonly maxLinks?: number;
  /** Linked entries one source pass reads; the rest wait for the next pass (`pending`). Default 200. */
  readonly maxEntriesPerPass?: number;
  /** Bytes of linked text one source pass sends; the rest wait, and an entry over the budget is cut and counted. Default 262,144. */
  readonly maxBytesPerPass?: number;
  /** Bytes a source label may take (at most 64). Default 64. */
  readonly labelBytes?: number;
  /** Bytes a recorded event's text may take. Default 2,048. */
  readonly eventTextBytes?: number;
  /** Recorded events waiting for a pass; past it, a record call is refused (`backlog_full`) and counted. Default 256. */
  readonly maxPendingEvents?: number;
}

export type ResolvedSourceSettings = { readonly [K in keyof MemorySessionSourcesConfig]-?: number };

export const DEFAULT_SOURCE_SETTINGS: ResolvedSourceSettings = Object.freeze({
  maxLinks: 64,
  maxEntriesPerPass: 200,
  maxBytesPerPass: 262_144,
  labelBytes: 64,
  eventTextBytes: 2_048,
  maxPendingEvents: 256,
});

/** The `sources` settings with defaults applied. A value that is not a positive safe integer fails, naming its key. */
export function resolveSourceSettings(input: MemorySessionSourcesConfig | undefined): ResolvedSourceSettings {
  const resolved: Record<string, number> = {};
  for (const [key, fallback] of Object.entries(DEFAULT_SOURCE_SETTINGS)) {
    const value = (input as Record<string, unknown> | undefined)?.[key] ?? fallback;
    if (!Number.isSafeInteger(value) || (value as number) < 1) throw new TypeError(`sources.${key} must be a positive safe integer`);
    resolved[key] = value as number;
  }
  if ((resolved.labelBytes as number) > DEFAULT_SOURCE_SETTINGS.labelBytes)
    throw new TypeError(`sources.labelBytes must be at most ${DEFAULT_SOURCE_SETTINGS.labelBytes}`);
  return Object.freeze(resolved as ResolvedSourceSettings);
}
