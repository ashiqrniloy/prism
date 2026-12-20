/**
 * Linked sessions and recorded host events (plan 260.2): the reader port a host provides, the named link error, and the
 * `sources` settings. Nothing calls them until Task 4: a session with no links and no recorded events is the 0.16.0 one.
 *
 * A package cannot read another session's entries (`PackageAPI.sessions.open` opens children only), so the memory
 * system reads a linked session through a host-provided service, resolved at call time. The host owns access control
 * across sessions and principals: the memory system reads only the ids the host linked.
 */
import type { SessionEntry } from "@arnilo/prism";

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
