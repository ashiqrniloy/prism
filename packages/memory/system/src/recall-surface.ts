/**
 * One recall surface (plan 219 Task 4): what long-term memory's `memory.recall` and the session tier's share. The
 * session tier implements {@link SessionRecall} (`session/recall-tool.ts`); long-term memory's tools read it. This
 * module holds no session runtime, so an `ltm`-only profile loads no session code.
 */
import type { JsonObject, JsonValue, SessionContext } from "@arnilo/prism";
import type { MemoryRecallResult, RecallQueryResult } from "./session/recall.js";

/** STM lines a query shows beside long-term hits: its own section, never ranked with them. */
export const SESSION_QUERY_SECTION_LIMIT = 3;
/** Ids one `memory.recall { ids }` call resolves. */
export const MAX_RECALL_IDS = 8;

/** One STM id's answer: the record (no source entries; their ids instead). */
export type SessionIdRecall = Omit<MemoryRecallResult, "sourceEntries"> & { readonly sourceEntryIds?: readonly string[] };

/** The session tier `memory.recall` reads through. */
export interface SessionRecall {
  enabled(session: SessionContext): boolean;
  /** The ids this session's ledger holds, answered; the rest are `unknown` for the next tier. */
  ids(
    session: SessionContext,
    ids: readonly string[],
    detail: "summary" | "full",
  ): Promise<{ readonly records: readonly SessionIdRecall[]; readonly unknown: readonly string[] }>;
  /** A lexical query over this session's STM record descriptions, released records included. */
  query(session: SessionContext, query: string, limit?: number): Promise<RecallQueryResult>;
  /** `cursor` (a branch page) or `entry` (one original entry by byte offset). */
  page(session: SessionContext, args: JsonObject): Promise<{ readonly text: string } & Record<string, unknown>>;
  /**
   * Record long-term notes this session used (plan 219 Task 5): `cited` is STM's `recalled` event. Habituated: a note
   * already recorded on a channel this session is skipped. A no-op while the session tier is off.
   */
  recordNotes?(session: SessionContext, via: "cited" | "probation" | "shown", noteIds: readonly string[]): Promise<void>;
  /**
   * The session's episode scope text (redacted when set), or none. Long-term recall reads it as data for the context
   * cue (plan 219.1 Task 5); it never becomes an instruction.
   */
  scope?(session: SessionContext): string | undefined;
  /**
   * The trust scan's class of a linked entry or recorded event of this session that it refused, or none. Their text is
   * not on this branch, so `memory.insert`'s own scan cannot see it.
   */
  refusedSource?(session: SessionContext): Promise<string | undefined>;
  /** True when Rehearsal judges this session's cited candidates, so their use waits for its pass (plan 219 Task 5). */
  defersCandidateUse?(session: SessionContext): boolean;
}

/** The session tier's own `memory.recall` arguments; long-term memory's tool adds them beside `query` and `ids`. */
export const SESSION_RECALL_PARAMETERS: Readonly<Record<string, JsonObject>> = {
  cursor: { type: "string", description: "A current-branch message entry id: page this session's user/assistant/tool messages around it." },
  entry: {
    type: "string",
    description: "A message entry id (from sources, a cursor page or a page header): its original content, verbatim, one page at a time.",
  },
  offset: { type: "integer", description: "With entry: the byte offset to read from (a page names the next one). Default 0." },
  limit: { type: "integer", description: "With cursor: page size in messages. With entry: page bytes." },
  direction: { type: "string", enum: ["forward", "backward"] },
  detail: {
    type: "string",
    enum: ["summary", "full"],
    description: "With ids: full adds a session record's original source entries. With cursor: full shows the original entries.",
  },
};

/** The text block of an ids answer's session records. */
export function renderSessionIdRecalls(records: readonly SessionIdRecall[]): string[] {
  return records.map((record) => record.text);
}

/** The "this session" section a query shows after the long-term hits (empty when nothing matches). */
export function renderSessionQuerySection(result: RecallQueryResult): string[] {
  if (!result.found || result.hits.length === 0) return [];
  const lines = result.text.split("\n").filter((line) => line.startsWith("- ["));
  return ["This session (short-term records, not ranked with long-term notes; call memory.recall with ids for one):", ...lines];
}

/** Numeric arguments where 0 is not a value (each must be at least 1), so a 0 means the model left it unset. */
const RECALL_POSITIVE_ARGS = new Set(["topK", "budget", "limit"]);

/**
 * `memory.recall`'s arguments without the placeholders some models put in every optional field: `null`, an empty or
 * blank string, an empty array, or 0 for a count that must be positive. They mean "unset", never a filter: a model that
 * sent `asOf: ""`, `cursor: ""` and `limit: 0` beside its query got an error or an empty answer (gate M-T, gpt-6-luna,
 * 2026-12-04). Real values pass unchanged, so two real modes in one call still fail closed.
 */
export function withoutEmptyRecallArgs(args: JsonObject): JsonObject {
  const kept: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === null || value === undefined) continue;
    if (typeof value === "string" && value.trim().length === 0) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (value === 0 && RECALL_POSITIVE_ARGS.has(key)) continue;
    kept[key] = value;
  }
  return kept;
}

/** Whether `args[key]` is a non-empty string. */
export const hasText = (args: JsonObject, key: string): boolean => typeof args[key] === "string" && (args[key] as string).trim().length > 0;

/** Reads `ids` (1-{@link MAX_RECALL_IDS} non-empty strings, deduplicated); `undefined` when the call has none. */
export function readRecallIds(args: JsonObject): readonly string[] | undefined {
  if (args.ids === undefined) return undefined;
  if (!Array.isArray(args.ids) || args.ids.length === 0) throw new TypeError("ids must be a non-empty array of ids");
  const ids = [...new Set(args.ids.map((id: JsonValue) => (typeof id === "string" ? id.trim() : "")))];
  if (ids.some((id) => id.length === 0)) throw new TypeError("each id must be a non-empty string");
  if (ids.length > MAX_RECALL_IDS) throw new TypeError(`ids accepts at most ${MAX_RECALL_IDS} ids`);
  return ids;
}

/** Which session-only mode a call asks for (`cursor` or `entry`), or `undefined`. */
export function sessionPageMode(args: JsonObject): "cursor" | "entry" | undefined {
  const modes = (["cursor", "entry"] as const).filter((key) => hasText(args, key));
  return modes[0];
}
