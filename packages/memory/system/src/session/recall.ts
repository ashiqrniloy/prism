import type { SessionEntry } from "@arnilo/prism";
import { redactSecrets } from "@arnilo/prism";
import { analyzeLexical, lexicalCoverage, truncateWorkerText } from "@arnilo/prism-memory-system/core";
import { entriesById, isEligibleObservationSourceEntry } from "./coverage-helpers.js";
import { foldObservationalMemoryLedger, type ObservationalMemoryLedger } from "./ledger.js";
import {
  DEFAULT_MAX_RECALL_PAGE_LIMIT,
  DEFAULT_RECALL_QUERY_LIMIT,
  MIN_RECALL_PAGE_BYTES,
  resolveRecallPageBytes,
  resolveRecallPageLimit,
} from "./limits.js";
import { boundedOriginals, headerReserve, originalEntryText, originalPageHeader, originalSlice } from "./original.js";
import { renderRecentMessageWindow } from "./recent-messages.js";
import { isMemoryId, type MemoryObservation, type MemoryTaskState } from "./types.js";

export type RecallKind = "observation" | "task_state";
export type RecallPageDirection = "forward" | "backward";
export type RecallPageDetail = "summary" | "full";
/** Where an STM record stands: on the surface, or dropped (still found). */
export type RecallRecordState = "active" | "dropped";

export interface MemoryRecallResult {
  readonly found: boolean;
  readonly id: string;
  readonly kind?: RecallKind;
  readonly observation?: MemoryObservation;
  readonly taskState?: MemoryTaskState;
  readonly sourceEntries?: readonly SessionEntry[];
  readonly missingSourceEntryIds?: readonly string[];
  readonly dropped?: boolean;
  /** An STM record's state (plan 217 Task 4). */
  readonly state?: RecallRecordState;
  /** Why a dropped record left the surface (plan 219 Task 4). */
  readonly stateReason?: string;
  readonly text: string;
  readonly reason?: "invalid_id" | "unknown_id" | "revoked";
}

export interface RecallBranchPageRequest {
  readonly cursor: string;
  readonly limit?: number;
  readonly direction?: RecallPageDirection;
  readonly detail?: RecallPageDetail;
}

export interface RecallBranchPageResult {
  readonly found: boolean;
  readonly cursor: string;
  readonly direction: RecallPageDirection;
  readonly limit: number;
  readonly entries: readonly SessionEntry[];
  readonly nextCursor?: string;
  readonly prevCursor?: string;
  readonly text: string;
  readonly reason?: "invalid_cursor" | "cursor_not_found" | "cursor_not_message" | "limit_exceeded";
}

export interface RecallMemoryOptions {
  readonly invalidatedIds?: readonly string[];
  /** `full` adds the original source entries to an STM record's recall. Default `summary`. */
  readonly detail?: RecallPageDetail;
  /** The ledger, when the caller already folded it. */
  readonly ledger?: ObservationalMemoryLedger;
  /** Bytes the answer's text may take; source evidence past it names the `memory.recall { entry, offset }` to read on. Default 16_384. */
  readonly pageBytes?: number;
  /** Originals off this branch: linked-session entries and recorded events (plan 260.2 Task 6). */
  readonly originals?: RecallSourceOriginals;
}

/**
 * Originals a record with a `source` cites (plan 260.2 Task 6): linked-session entries read through the host's reader,
 * and recorded events as in-memory entries built from the ledger. Built from ledger records only, never from the caller.
 */
export interface RecallSourceOriginals {
  /** By id: the linked entries read for this call, and the session's recorded events. */
  readonly entries: ReadonlyMap<string, SessionEntry>;
  /** Linked entry ids whose original could not be read (no reader, or the read failed), with the source's label. */
  readonly unavailable: ReadonlyMap<string, string>;
}

/** The text an original that could not be read shows in place of "not found". */
export const linkedUnavailable = (label: string): string => `in linked session "${label}", unavailable`;

/** `memory.recall { entry, offset, limit }`: one page of one original entry (plan 218.3 Task 4). */
export interface RecallEntryPageRequest {
  /** A current-branch user, assistant or tool message entry id (a parent's id resolves to a fork's copy). */
  readonly entry: string;
  /** Byte offset into the entry's original content. Default 0. */
  readonly offset?: number;
  /** Bytes of content the page may carry, at most the page size. Default the page size. */
  readonly limit?: number;
}

export interface RecallEntryPageResult {
  readonly found: boolean;
  /** The id the entry has on this branch. */
  readonly entry: string;
  readonly offset: number;
  readonly bytes: number;
  readonly totalBytes: number;
  readonly nextOffset?: number;
  /** The page's slice of the redacted original content, verbatim. */
  readonly content: string;
  readonly text: string;
  readonly reason?: "invalid_entry" | "entry_not_found" | "entry_not_message" | "invalid_offset" | "limit_exceeded";
}

export function recallObservationalMemory(
  entries: readonly SessionEntry[],
  id: string,
  secrets: readonly (string | undefined)[] = [],
  options?: RecallMemoryOptions,
): MemoryRecallResult {
  if (!isMemoryId(id)) return { found: false, id, reason: "invalid_id", text: "Invalid memory id; expected 12 lowercase hex characters." };
  const ledger = options?.ledger ?? foldObservationalMemoryLedger(entries);
  const entryById = entriesById(entries);
  const pageBytes = resolveRecallPageBytes(options?.pageBytes);
  const dropped = new Set(ledger.droppedObservationIds);
  const invalidated = new Set(options?.invalidatedIds ?? []);
  const taskState = ledger.taskState;
  if (taskState?.id === id) {
    if (invalidated.has(id) || taskState.sourceEntryIds.some((sourceId) => invalidated.has(sourceId)))
      return { found: true, id, kind: "task_state", reason: "revoked", text: `Task state [${id}] withheld (revoked).` };
    const sourceEntries = taskState.sourceEntryIds.flatMap((sourceId) => entryById.get(sourceId) ?? []);
    return {
      found: true,
      id,
      kind: "task_state",
      taskState,
      sourceEntries,
      missingSourceEntryIds: taskState.sourceEntryIds.filter((sourceId) => !entryById.has(sourceId)),
      text: withEvidence(`Task state [${id}]: ${JSON.stringify(taskState)}`, sourceEntries, secrets, pageBytes),
    };
  }
  const observation = ledger.observations.find((item) => item.id === id);
  if (observation) {
    const revoked = invalidated.has(id) || observation.sourceEntryIds.some((sourceId) => invalidated.has(sourceId));
    if (revoked) {
      return {
        found: true,
        id,
        kind: "observation",
        dropped: true,
        reason: "revoked",
        text: `Observation [${id}] withheld (revoked). sources: ${observation.sourceEntryIds.join(", ") || "none"}; time: ${observation.timestamp}.`,
      };
    }
    const state: RecallRecordState = dropped.has(id) ? "dropped" : "active";
    const stateReason = state === "dropped" ? (ledger.dropReasons?.[id] ?? "dropped") : undefined;
    if (observation.source)
      return recallSourceObservation(
        id,
        observation,
        state,
        stateReason,
        secrets,
        options?.detail === "full",
        pageBytes,
        options?.originals,
      );
    return recallObservation(id, observation, entryById, state, stateReason, secrets, options?.detail === "full", pageBytes);
  }

  return {
    found: false,
    id,
    reason: "unknown_id",
    text: `Unknown memory id ${id}: no record with this id on the current branch.`,
  };
}

/** Where a query hit stands: an STM record's state. */
export type RecallQueryHitState = RecallRecordState;

/** One query hit: a session record whose description shares terms with the query. */
export interface RecallQueryHit {
  readonly id: string;
  readonly kind: "observation";
  /** The record's kind (`request`, `error`, …). */
  readonly recordKind: string;
  readonly time: string;
  readonly state: RecallQueryHitState;
  /** The drop reason. */
  readonly stateReason?: string;
  readonly description: string;
  /** Share of the query's terms the description holds, in (0,1]. */
  readonly coverage: number;
}

export interface RecallQueryRequest {
  readonly query: string;
  readonly limit?: number;
}

export interface RecallQueryResult {
  readonly found: boolean;
  readonly query: string;
  readonly limit: number;
  /** The tiers searched: always `stm`. */
  readonly tiers: readonly "stm"[];
  readonly hits: readonly RecallQueryHit[];
  readonly text: string;
  readonly reason?: "invalid_query" | "no_match" | "limit_exceeded";
}

const RECALL_QUERY_TIERS = ["stm"] as const;

/**
 * Plan 218.2 Task 7: a lexical query over this session's STM record descriptions, dropped ones included, so a record
 * stays findable without its id. Ordered by term coverage, then newest first. An in-memory scan of the folded ledger: no store read, no model call. Results never enter LTM ranking.
 */
export function recallObservationalMemoryQuery(
  entries: readonly SessionEntry[],
  request: RecallQueryRequest,
  secrets: readonly (string | undefined)[] = [],
  options?: { readonly ledger?: ObservationalMemoryLedger; readonly maxPageLimit?: number; readonly pageBytes?: number },
): RecallQueryResult {
  const query = typeof request.query === "string" ? request.query.trim() : "";
  const base = { query, tiers: RECALL_QUERY_TIERS, hits: [] as RecallQueryHit[] };
  const maxLimit = options?.maxPageLimit ?? DEFAULT_MAX_RECALL_PAGE_LIMIT;
  const limit = request.limit ?? Math.min(DEFAULT_RECALL_QUERY_LIMIT, maxLimit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit) {
    return {
      ...base,
      found: false,
      limit,
      reason: "limit_exceeded",
      text: `Query limit must be a positive safe integer at most ${maxLimit}.`,
    };
  }
  const terms = analyzeLexical(query);
  if (!terms.size) {
    return { ...base, found: false, limit, reason: "invalid_query", text: "Invalid query; expected at least one search term." };
  }
  const ledger = options?.ledger ?? foldObservationalMemoryLedger(entries);
  const dropped = new Set(ledger.droppedObservationIds);
  const candidates: RecallQueryHit[] = [];
  const consider = (hit: Omit<RecallQueryHit, "coverage">) => {
    const coverage = recordCoverage(terms, hit.description);
    if (coverage > 0) candidates.push({ ...hit, coverage });
  };
  for (const item of ledger.observations) {
    const state: RecallRecordState = dropped.has(item.id) ? "dropped" : "active";
    const stateReason = state === "dropped" ? (ledger.dropReasons?.[item.id] ?? "dropped") : undefined;
    consider({
      id: item.id,
      kind: "observation",
      recordKind: item.kind,
      time: item.observedAt ?? item.timestamp,
      state,
      ...(stateReason ? { stateReason } : {}),
      description: item.description,
    });
  }
  const hits = candidates
    .sort((a, b) => b.coverage - a.coverage || (Date.parse(b.time) || 0) - (Date.parse(a.time) || 0))
    .slice(0, limit)
    .map((hit) => ({ ...hit, description: redactSecrets(hit.description, secrets) }));
  if (!hits.length) {
    return {
      ...base,
      found: false,
      limit,
      reason: "no_match",
      text: `No session memory record matches "${redactSecrets(query, secrets)}" (searched STM records, dropped ones included).`,
    };
  }
  const line = (hit: RecallQueryHit) => {
    const state = hit.state === "active" || !hit.stateReason ? hit.state : `${hit.state}: ${hit.stateReason}`;
    const time = hit.time ? ` ${hit.time}` : "";
    return `- [${hit.id}] ${hit.recordKind}${time} (${state}): ${hit.description}`;
  };
  const answer = (shown: readonly RecallQueryHit[]): RecallQueryResult => {
    const more = hits.length - shown.length;
    const text = redactSecrets(
      [
        `${shown.length} session memory record(s) match; call memory.recall with ids for a record and its original source entries.`,
        ...shown.map(line),
        ...(more ? [`${more} more record(s) match past this page; narrow the query to see them.`] : []),
      ].join("\n"),
      secrets,
    );
    return { ...base, found: true, limit, hits: [...shown], text };
  };
  // Plan 218.3 Task 12: the answer stays within the page bytes like every other recall mode (a query over many long
  // records answered ~200K characters, over a 32K window on its own). The first hit always shows.
  const pageBytes = resolveRecallPageBytes(options?.pageBytes);
  let shown = hits.length;
  let result = answer(hits);
  while (shown > 1 && Buffer.byteLength(JSON.stringify(result), "utf8") > pageBytes) result = answer(hits.slice(0, --shown));
  return result;
}

/**
 * The query scorer of `memory.recall { query }`: the share of the query's terms a description holds. `memory:session:view`
 * ranks with it too (plan 260.2 Task 7).
 */
export function recordCoverage(queryTerms: ReadonlySet<string>, description: string): number {
  return lexicalCoverage(queryTerms, analyzeLexical(description));
}

export function recallObservationalMemoryBranchPage(
  entries: readonly SessionEntry[],
  request: RecallBranchPageRequest,
  secrets: readonly (string | undefined)[] = [],
  options?: { readonly pageBytes?: number; readonly maxPageLimit?: number },
): RecallBranchPageResult {
  const cursor = typeof request.cursor === "string" ? request.cursor.trim() : "";
  const direction: RecallPageDirection = request.direction === "forward" ? "forward" : "backward";
  const detail: RecallPageDetail = request.detail === "full" ? "full" : "summary";
  if (!cursor) {
    return {
      found: false,
      cursor,
      direction,
      limit: 0,
      entries: [],
      reason: "invalid_cursor",
      text: "Invalid cursor; expected a non-empty current-branch entry id.",
    };
  }
  let limit: number;
  try {
    limit = resolveRecallPageLimit(request.limit, options?.maxPageLimit);
  } catch {
    return {
      found: false,
      cursor,
      direction,
      limit: request.limit ?? 0,
      entries: [],
      reason: "limit_exceeded",
      text: `Page limit must be a positive safe integer at most ${options?.maxPageLimit ?? DEFAULT_MAX_RECALL_PAGE_LIMIT}.`,
    };
  }

  const cursorEntry = entriesById(entries).get(cursor);
  if (!cursorEntry) {
    return {
      found: false,
      cursor,
      direction,
      limit,
      entries: [],
      reason: "cursor_not_found",
      text: `Cursor entry ${cursor} was not found on the current branch.`,
    };
  }
  if (!isEligibleObservationSourceEntry(cursorEntry)) {
    return {
      found: false,
      cursor,
      direction,
      limit,
      entries: [],
      reason: "cursor_not_message",
      text: `Cursor entry ${cursor} is not an eligible user/assistant/tool message on the current branch.`,
    };
  }

  const messages = entries.filter(isEligibleObservationSourceEntry);
  const index = messages.indexOf(cursorEntry);
  const start = direction === "backward" ? Math.max(0, index - limit + 1) : index;
  const end = direction === "backward" ? index + 1 : Math.min(messages.length, index + limit);
  const page = messages.slice(start, end);
  // `full` pages the original entries within the page bytes; an entry past them names the `memory.recall { entry }` to read it.
  const text =
    detail === "full"
      ? boundedOriginals(page, secrets, resolveRecallPageBytes(options?.pageBytes)) || "none"
      : // Plan 218.3 Task 12: the summary page stays within the page bytes too (it rendered every message whole).
        boundedSummary(renderRecentMessageWindow(page, secrets), resolveRecallPageBytes(options?.pageBytes)) || "none";
  return {
    found: true,
    cursor,
    direction,
    limit,
    entries: page,
    nextCursor: direction === "backward" && start > 0 ? messages[start - 1]?.id : messages[end]?.id,
    prevCursor: direction === "forward" && end < messages.length ? messages[end]?.id : messages[start - 1]?.id,
    text,
  };
}

/**
 * `memory.recall { entry, offset, limit }` (plan 218.3 Task 4): one page of one current-branch message entry's original content,
 * read from the session store and redacted, header included within `pageBytes`. The page names the offset to read on.
 * A parent's entry id resolves to a fork's copy; an entry after the fork point is not on the fork's branch.
 */
export function recallObservationalMemoryEntryPage(
  entries: readonly SessionEntry[],
  request: RecallEntryPageRequest,
  secrets: readonly (string | undefined)[] = [],
  options?: { readonly pageBytes?: number; readonly originals?: RecallSourceOriginals },
): RecallEntryPageResult {
  const requested = typeof request.entry === "string" ? request.entry.trim() : "";
  const offset = request.offset ?? 0;
  const empty = { entry: requested, offset, bytes: 0, totalBytes: 0, content: "" };
  if (!requested) return { ...empty, found: false, reason: "invalid_entry", text: "Invalid entry; expected a current-branch entry id." };
  if (!Number.isSafeInteger(offset) || offset < 0)
    return { ...empty, found: false, reason: "invalid_offset", text: "Offset must be a non-negative safe integer." };
  const pageBytes = resolveRecallPageBytes(options?.pageBytes);
  const limit = request.limit ?? pageBytes;
  if (!Number.isSafeInteger(limit) || limit < MIN_RECALL_PAGE_BYTES || limit > pageBytes) {
    return {
      ...empty,
      found: false,
      reason: "limit_exceeded",
      text: `Entry page limit must be a safe integer from ${MIN_RECALL_PAGE_BYTES} to ${pageBytes} bytes.`,
    };
  }
  const own = entriesById(entries).get(requested);
  // Off the branch: a linked entry or a recorded event a ledger record cites (plan 260.2 Task 6).
  const entry = own ?? options?.originals?.entries.get(requested);
  const unavailable = options?.originals?.unavailable.get(requested);
  if (!entry && unavailable !== undefined)
    return { ...empty, found: false, reason: "entry_not_found", text: `Entry ${requested} ${linkedUnavailable(unavailable)}.` };
  if (!entry) return { ...empty, found: false, reason: "entry_not_found", text: `Entry ${requested} was not found on the current branch.` };
  if (own && !isEligibleObservationSourceEntry(own)) {
    return {
      ...empty,
      found: false,
      reason: "entry_not_message",
      text: `Entry ${requested} is not a user/assistant/tool message on the current branch.`,
    };
  }
  const totalBytes = Buffer.byteLength(redactSecrets(originalEntryText(entry), secrets), "utf8");
  if (offset > totalBytes) {
    return {
      ...empty,
      entry: entry.id,
      totalBytes,
      found: false,
      reason: "invalid_offset",
      text: `Offset ${offset} is past the end of entry ${entry.id} (${totalBytes} bytes).`,
    };
  }
  const slice = originalSlice(entry, offset, Math.min(limit, pageBytes - headerReserve(entry, totalBytes)), secrets);
  return {
    found: true,
    entry: entry.id,
    offset: slice.offset,
    bytes: slice.bytes,
    totalBytes: slice.totalBytes,
    ...(slice.nextOffset === undefined ? {} : { nextOffset: slice.nextOffset }),
    content: slice.content,
    text: `${originalPageHeader(entry, slice)}\n${slice.content}`,
  };
}

/** A record's lines, then its source entries' original content in the room the page has left. */
function withEvidence(
  head: string,
  sourceEntries: readonly SessionEntry[],
  secrets: readonly (string | undefined)[],
  pageBytes: number,
): string {
  const top = redactSecrets(`${head}\n\nSource evidence:`, secrets);
  const room = Math.max(MIN_RECALL_PAGE_BYTES, pageBytes - Buffer.byteLength(top, "utf8") - 1);
  return `${top}\n${boundedOriginals(sourceEntries, secrets, room) || "none"}`;
}

function recallObservation(
  id: string,
  observation: MemoryObservation,
  entryById: ReadonlyMap<string, SessionEntry>,
  state: RecallRecordState,
  stateReason: string | undefined,
  secrets: readonly (string | undefined)[],
  full: boolean,
  pageBytes: number,
): MemoryRecallResult {
  const sourceEntries = observation.sourceEntryIds.flatMap((sourceId) => entryById.get(sourceId) ?? []);
  const missingSourceEntryIds = observation.sourceEntryIds.filter((sourceId) => !entryById.has(sourceId));
  const count = observation.count ?? 1;
  // A released record names why it left the surface (plan 219 Task 4).
  const stateLabel = state === "dropped" ? ` (dropped${stateReason && stateReason !== "dropped" ? `: ${stateReason}` : ""})` : "";
  const head = [
    `Observation [${id}]${stateLabel}: ${observation.kind}${count > 1 ? ` ×${count}` : ""}: ${observation.description}`,
    `time: ${observation.observedAt ?? observation.timestamp}${count > 1 && observation.lastAt ? `; last seen ${observation.lastAt}` : ""}${observation.referencedAt ? `; refers to ${observation.referencedAt}` : ""}`,
    `sources: ${sourceEntries.map((entry) => entry.id).join(", ") || "none"}${missingSourceEntryIds.length ? `; not on this branch: ${missingSourceEntryIds.join(", ")}` : ""}`,
  ].join("\n");
  return {
    found: true,
    id,
    kind: "observation",
    observation,
    state,
    ...(stateReason === undefined ? {} : { stateReason }),
    ...(full ? { sourceEntries } : {}),
    missingSourceEntryIds,
    dropped: state === "dropped",
    text: full ? withEvidence(head, sourceEntries, secrets, pageBytes) : redactSecrets(head, secrets),
  };
}

/** A record from a linked session or a recorded event: its sources live off this branch (plan 260.2 Task 6). */
function recallSourceObservation(
  id: string,
  observation: MemoryObservation,
  state: RecallRecordState,
  stateReason: string | undefined,
  secrets: readonly (string | undefined)[],
  full: boolean,
  pageBytes: number,
  originals: RecallSourceOriginals | undefined,
): MemoryRecallResult {
  const source = observation.source;
  const label = source?.label ?? "";
  const where = source?.kind === "event" ? `recorded event "${label}"` : `linked session "${label}"`;
  const ids = observation.sourceEntryIds;
  const sourceEntries = ids.flatMap((sourceId) => originals?.entries.get(sourceId) ?? []);
  const unavailable = ids.filter((sourceId) => originals?.unavailable.has(sourceId) === true);
  // A summary reads no linked original, so only `full` knows which ones are missing.
  const missing = full ? ids.filter((sourceId) => !originals?.entries.has(sourceId) && !originals?.unavailable.has(sourceId)) : [];
  const count = observation.count ?? 1;
  const stateLabel = state === "dropped" ? ` (dropped${stateReason && stateReason !== "dropped" ? `: ${stateReason}` : ""})` : "";
  const head = [
    `Observation [${id}]${stateLabel}: ${observation.kind}${count > 1 ? ` ×${count}` : ""}: [${label}] ${observation.description}`,
    `time: ${observation.observedAt ?? observation.timestamp}${count > 1 && observation.lastAt ? `; last seen ${observation.lastAt}` : ""}${observation.referencedAt ? `; refers to ${observation.referencedAt}` : ""}`,
    `sources (${where}): ${ids.join(", ") || "none"}${unavailable.length ? `; ${linkedUnavailable(label)}: ${unavailable.join(", ")}` : ""}${missing.length ? `; not found: ${missing.join(", ")}` : ""}`,
  ].join("\n");
  let text = redactSecrets(head, secrets);
  if (full) {
    const top = redactSecrets(`${head}\n\nSource evidence:`, secrets);
    const room = Math.max(MIN_RECALL_PAGE_BYTES, pageBytes - Buffer.byteLength(top, "utf8") - 1);
    const evidence = boundedOriginals(sourceEntries, secrets, room) || (unavailable.length ? linkedUnavailable(label) : "none");
    text = `${top}\n${evidence}`;
  }
  return {
    found: true,
    id,
    kind: "observation",
    observation,
    state,
    ...(stateReason === undefined ? {} : { stateReason }),
    ...(full ? { sourceEntries } : {}),
    missingSourceEntryIds: [...unavailable, ...missing],
    dropped: state === "dropped",
    text,
  };
}

/** The marker a cut summary page ends with: the entry ids on the page read whole through `memory.recall { entry }`. */
export const RECALL_PAGE_CUT_MARKER =
  "\n[page cut at the page bytes: read one entry whole with memory.recall { entry: <entry id>, offset }]";

/** A summary page within `pageBytes`; a cut page says how to read an entry whole (plan 218.3 Task 12). */
function boundedSummary(text: string, pageBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= pageBytes) return text;
  return `${truncateWorkerText(text, pageBytes - Buffer.byteLength(RECALL_PAGE_CUT_MARKER, "utf8"))}${RECALL_PAGE_CUT_MARKER}`;
}
