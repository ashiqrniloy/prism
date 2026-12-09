import type { SessionEntry } from "@arnilo/prism";

export const OBSERVATIONS_RECORDED = "memory.session.observations.recorded";
export const OBSERVATIONS_DROPPED = "memory.session.observations.dropped";
export const TASK_STATE_RECORDED = "memory.session.task_state.recorded";
/** Habituation (plan 217 Task 3): an identical event repeated; the record carries the event's new absolute count. */
export const OBSERVATIONS_REPEATED = "memory.session.observations.repeated";
/** An event boundary (plan 217 Task 3): an outcome, a task-state change, or a user turn after an idle gap. */
export const BOUNDARY_RECORDED = "memory.session.boundary.recorded";
export const FOLDED_MEMORY = "memory.session.folded";
/** Context pin and compaction marker records the package appends beside the worker records. */
export const CONTEXT_PINNED = "memory.session.context.pinned";
export const SESSION_COMPACTED = "memory.session.compacted";
/** The ledger record each scope set or clear appends: the scope's hash and size, never its text. */
export const SCOPE_SET = "memory.session.scope.set";
/** An explicit episode end (plan 219 Task 2): written after the episode-end Rehearsal pass. */
export const EPISODE_ENDED = "memory.session.episode.ended";
/** One Rehearsal pass's report: counts only, no text (plan 219 Task 2). */
export const REHEARSAL_RECORDED = "memory.session.rehearsal.recorded";
/**
 * Long-term notes this session used (plan 219 Task 5): `cited` (the agent wrote `[id]` for a note it was shown: the
 * `recalled` event), `probation` (delivered once as an unverified candidate) or `shown` (delivered or recalled, not
 * cited). Ids only. One record per note per channel per session (habituated); Rehearsal reads them.
 */
export const NOTES_RECALLED = "memory.session.notes.recalled";

/** The record-type prefix the observational package wrote before the 2026-11-08 rename. */
export const RETIRED_LEDGER_TYPE_PREFIX = "om.";
/** The whole-log reflector's record type, retired with it by plan 218 Task 2. */
export const RETIRED_REFLECTIONS_RECORDED = "memory.session.reflections.recorded";

/**
 * A ledger record or folded-memory entry written under a retired `om.*` type. No reader is kept for
 * them: the experimental line allows the break, and the error names the way out.
 */
export class MemorySessionLedgerError extends Error {
  readonly code = "retired_ledger_type";
  constructor(readonly recordType: string) {
    super(
      recordType === RETIRED_REFLECTIONS_RECORDED || recordType === `${FOLDED_MEMORY}@1`
        ? `Session memory: ledger record type "${recordType}" was retired with the whole-log reflector (plan 218); ` +
            "Export the session with memory:session:view before upgrading, or start a new session."
        : `Session memory: ledger record type "${recordType.slice(0, 64)}" was retired with @arnilo/prism-memory-observational. ` +
            "Export the session with that package's om:view before upgrading, or start a new session; records now use memory.session.* types.",
    );
    this.name = "MemorySessionLedgerError";
  }
}

/** Throws {@link MemorySessionLedgerError} when `value` is a record (or folded memory) with a retired type. */
export function assertNotRetiredLedgerRecord(value: unknown): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  const type = (value as { readonly type?: unknown }).type;
  if (typeof type === "string" && (type.startsWith(RETIRED_LEDGER_TYPE_PREFIX) || type === RETIRED_REFLECTIONS_RECORDED))
    throw new MemorySessionLedgerError(type);
  if (type === FOLDED_MEMORY && (value as { readonly version?: unknown }).version === 1)
    throw new MemorySessionLedgerError(`${FOLDED_MEMORY}@1`);
}

export type MemoryId = string;
export type MemoryRelevance = "low" | "medium" | "high" | "critical";
export type CoverageTier = "none" | "partial" | "full";

/** What a short-term memory event records (plan 217 Task 1): what happened, not a derived fact. */
export type MemoryEventKind = "request" | "action" | "result" | "change" | "decision" | "outcome" | "error" | "statement";
export const memoryEventKindValues: readonly MemoryEventKind[] = [
  "request",
  "action",
  "result",
  "change",
  "decision",
  "outcome",
  "error",
  "statement",
];

/**
 * Whose content a record is (plan 218 Task 4.1), derived from the roles of the entries it cites, never set by a model.
 * `mixed` is user and assistant content in one record; tool output beside one side counts as that side.
 */
export type MemoryAttribution = "user" | "assistant" | "tool" | "mixed";
export const memoryAttributionValues: readonly MemoryAttribution[] = ["user", "assistant", "tool", "mixed"];

/**
 * How an `outcome` or `result` was verified (plan 218.2 Task 2), set by the STM worker from the cited messages: the
 * check passed, failed, passed in part, or was not run or not shown. The rendered block marks it.
 */
export type MemoryEventStatus = "passed" | "failed" | "partial" | "unknown";
export const memoryEventStatusValues: readonly MemoryEventStatus[] = ["passed", "failed", "partial", "unknown"];

/**
 * A user statement or decision that binds later work (`constraint`) or says how the user wants things done
 * (`preference`), whatever the current task is (plan 218.2 Task 2). Set only on a user or mixed record.
 */
export type MemoryDurable = "constraint" | "preference";
export const memoryDurableValues: readonly MemoryDurable[] = ["constraint", "preference"];

/**
 * One short-term memory event (the type keeps its 0.13 name until plans 218–219 replace the
 * consumers). `description` is one self-contained line a later model can judge usefulness from. Its evidence is the
 * cited source entries themselves, read from the session store by `recall` (plan 218.3 Task 4): no copy is kept. A
 * record written before that may carry `chunkRefs`; they are ignored.
 */
export interface MemoryObservation {
  readonly id: MemoryId;
  readonly kind: MemoryEventKind;
  readonly description: string;
  /** Identical repeats collapsed into this event (habituation, Task 3). Absent means 1. */
  readonly count?: number;
  /** Time of the latest repeat. Absent means `observedAt ?? timestamp`. */
  readonly lastAt?: string;
  readonly timestamp: string;
  readonly observedAt?: string;
  readonly referencedAt?: string;
  readonly relevance: MemoryRelevance;
  readonly sourceEntryIds: readonly string[];
  /** Derived from the cited entries' roles (Task 4.1). Absent on records written before it. */
  readonly attribution?: MemoryAttribution;
  /** How an `outcome` or `result` was verified (plan 218.2 Task 2). Absent on records written before it. */
  readonly status?: MemoryEventStatus;
  /** The user says an earlier answer or action was wrong (plan 218.2 Task 2). Absent means not marked. */
  readonly corrects?: true;
  /** A user constraint or preference that outlives the current task (plan 218.2 Task 2); never on an assistant-only record. */
  readonly durable?: MemoryDurable;
  /** Ids of the `request` or `error` records this `outcome` closes (plan 218.2 Task 2). */
  readonly resolves?: readonly MemoryId[];
  /**
   * Present when the record was written without the STM model (plan 218.3 Task 12): `output_cap` (the model ended at
   * its output cap twice before any call), `worker_error` (a compaction's coverage pass failed). Absent on model records.
   */
  readonly fallback?: MemoryObservationFallback;
  /**
   * A user message kept word for word (plan 218.5 Task 1, fix 1): written without the model, so a constraint or a changed value
   * said in passing cannot be summarised away. `supersedes` never removes one.
   */
  readonly verbatim?: true;
  /**
   * A failed tool call (plan 220.1 Task 2): written by code from the `tool_result`'s `error`, never by the model, on a
   * `kind: "error"` record only. `signature` is the 12-hex {@link errorSignature} of the error message (the trigger
   * matcher's); the message itself is not kept here.
   */
  readonly failure?: MemoryObservationFailure;
  readonly tokenCount: number;
}

/** The structured failure of a deterministic STM `error` record (plan 220.1 Task 2). */
export interface MemoryObservationFailure {
  readonly tool: string;
  /** The error's `code` (or `name`), at most 64 characters. */
  readonly code?: string;
  readonly signature: string;
}

const FAILURE_TOOL = /^[\w.:-]{1,64}$/;

/** Whether `value` is a well-formed {@link MemoryObservationFailure}. */
export function isMemoryObservationFailure(value: unknown): value is MemoryObservationFailure {
  if (!isRecord(value)) return false;
  return (
    Object.keys(value).every((key) => key === "tool" || key === "code" || key === "signature") &&
    typeof value.tool === "string" &&
    FAILURE_TOOL.test(value.tool) &&
    (value.code === undefined || (typeof value.code === "string" && value.code.length > 0 && value.code.length <= 64)) &&
    typeof value.signature === "string" &&
    /^[a-f0-9]{12}$/.test(value.signature)
  );
}

export const memoryObservationFallbackValues = ["output_cap", "worker_error"] as const;
export type MemoryObservationFallback = (typeof memoryObservationFallbackValues)[number];

export interface MemoryTaskState {
  readonly id: MemoryId;
  readonly goal: string;
  readonly openQuestions?: readonly string[];
  readonly decisions?: readonly string[];
  readonly nextSteps?: readonly string[];
  readonly sourceEntryIds: readonly string[];
}

export interface ScopeSetData {
  readonly type: typeof SCOPE_SET;
  /** sha256 of the stored (redacted) text, 16 hex characters; absent on a clear. */
  readonly hash?: string;
  /** UTF-8 bytes of the stored text; 0 on a clear. */
  readonly bytes: number;
  readonly at: string;
  /** Present on `memory:scope { clear: true }`. */
  readonly cleared?: true;
}

export interface TaskStateRecordedData {
  readonly type: typeof TASK_STATE_RECORDED;
  readonly taskState: MemoryTaskState;
}

export interface ObservationsRecordedData {
  readonly type: typeof OBSERVATIONS_RECORDED;
  readonly observations: readonly unknown[];
  readonly coversUpToId?: string;
  /** Failed tool calls of the batch STM could not record as a failure (plan 220.1 Task 2): skipped and counted. */
  readonly failuresSkipped?: number;
}

/**
 * Why Rehearsal released a record from the STM surface (plan 219 Task 2): `done` (no longer needed), `written` (kept
 * in long-term memory), `superseded` (a later record replaces it), `duplicate` (another record says the same), or
 * `irrelevant` (off the episode and the project).
 */
export type MemoryReleaseReason = "done" | "written" | "superseded" | "duplicate" | "irrelevant";
export const memoryReleaseReasonValues: readonly MemoryReleaseReason[] = ["done", "written", "superseded", "duplicate", "irrelevant"];

/**
 * Records leaving the STM surface. Rehearsal's releases carry `by: "rehearsal"` and a reason; the only other writer is
 * STM's own correction, `reason: "superseded"` with `supersededBy` (a record the user corrected is replaced, not
 * released). Older ledgers' records carry neither and read as dropped.
 */
export interface ObservationsDroppedData {
  readonly reason?: MemoryReleaseReason;
  readonly supersededBy?: MemoryId;
  readonly by?: "rehearsal";
  readonly type: typeof OBSERVATIONS_DROPPED;
  readonly observationIds: readonly string[];
  readonly coversUpToId?: string;
}

/** What starts a Rehearsal pass. */
export type RehearsalTrigger = "episode_end" | "backstop" | "command" | "api" | "dispose";
export const rehearsalTriggerValues: readonly RehearsalTrigger[] = ["episode_end", "backstop", "command", "api", "dispose"];

/** One Rehearsal pass's counts (plan 219 Task 2). No text: ids and numbers only. */
export interface RehearsalReport {
  readonly trigger: RehearsalTrigger;
  readonly policy: "model" | "lowest-relevance";
  /** Records the pass judged (the active STM surface before it). */
  readonly judged: number;
  readonly retained: number;
  readonly released: number;
  /** Records with no verdict from the model; they stay on the surface (counted in `retained`). */
  readonly undecided: number;
  /** Notes written, by kind. */
  readonly written: Readonly<Record<string, number>>;
  /** Writes the gates refused, by reason (`trust`, `secret`, `ephemeral`, `derivable`, `scope`, `ungrounded`, `invalid`, …). */
  readonly rejected: Readonly<Record<string, number>>;
  /** Stable cause codes and counts for invalid writes; absent when none were classified. */
  readonly invalidByCause?: Readonly<Record<string, number>>;
  /** Releases refused by a protection. */
  readonly protectedRefusals: number;
  /** `durable` user records the pass decided not to write (`skip`). */
  readonly durableSkipped: number;
  /** Skipped records by their last accepted reason, absent when none were skipped. */
  readonly durableSkippedByReason?: Readonly<Partial<Record<"one_off" | "already_stored" | "superseded" | "unsafe", number>>>;
  /** `durable` records with neither a write nor an accepted skip at an episode end. */
  readonly durableUndecided: number;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  /** `rehearsal.targetRatio` × `tokensBefore`, rounded down. */
  readonly targetTokens: number;
  /** The surface is still above `targetTokens` after the pass (the protections kept more). */
  readonly targetUnmet: boolean;
  readonly modelCalls: number;
  /** Estimated tokens (4 characters each) of the cues the pass's written notes carry. */
  readonly cueTokens: number;
  /**
   * Worker calls that ended on the model's output limit with no tool call (plan 219.2 Task 2); absent when none did.
   * Raise the section's `outputTokens`, or lower its `thinkingLevel`, when it is present.
   */
  readonly outputCapped?: number;
  /**
   * Present when the pass did not finish: the dispose pass timed out, a pass failed, or every model call ended on the
   * output limit before any tool call (`output_cap`: nothing judged, every record retained).
   * An episode end with no new STM records is recorded as `empty`.
   */
  readonly skipped?: "timeout" | "error" | "output_cap" | "empty";
  /** Long-term notes the pass judged (plan 219 Task 5); absent when it was offered none. */
  readonly notes?: RehearsalNotesReport;
}

/** How a long-term note reached Rehearsal (plan 219 Task 5): R1 is reported by channel. */
export type RehearsalNoteChannel = "recalled" | "probation" | "shown" | "reconsolidate";
export const rehearsalNoteChannelValues: readonly RehearsalNoteChannel[] = ["recalled", "probation", "shown", "reconsolidate"];

/** What Rehearsal did with one offered note. `used` is a citation counted as the session's use without a decision. */
export type RehearsalNoteDecision = "strengthen" | "correct" | "flag" | "used" | "none";
export const rehearsalNoteDecisionValues: readonly RehearsalNoteDecision[] = ["strengthen", "correct", "flag", "used", "none"];

/** The note side of a pass's report: counts only. */
export interface RehearsalNotesReport {
  readonly offered: number;
  /** Offered notes by channel; a note reached by two channels counts in both. */
  readonly byChannel: Readonly<Partial<Record<RehearsalNoteChannel, number>>>;
  readonly strengthened: number;
  readonly corrected: number;
  readonly flagged: number;
  /** Cited candidates no decision covered, counted as the session's use at an episode end or dispose (verify by citation). */
  readonly usedByCitation: number;
  /** Shown or delivered candidates no decision covered whose use a passed outcome naming their entities proved (plan 219.2 Task 4). Absent when 0. */
  readonly usedByOutcome?: number;
  /** Notes whose strengthen was refused because a correction or a failed outcome followed their use (plan 219.2 Task 5: per note, a retried strengthen counts once). */
  readonly contradicted: number;
  /** The same counts per note kind (plan 219.2 Task 4): where each kind's offered notes stood. */
  readonly byKind: Readonly<Record<string, RehearsalNotesKindReport>>;
}

/** One note kind's offered notes in a pass (plan 219.2 Task 4). A note in two states counts in both. */
export interface RehearsalNotesKindReport {
  readonly offered: number;
  /** The agent cited it. */
  readonly cited: number;
  /** A passed outcome after its use names one of its entities. */
  readonly passed: number;
  /** A correction or a failed outcome followed its use. */
  readonly harmed: number;
  /** Counted as this session's use: strengthened, or used by citation or by outcome. */
  readonly used: number;
  /** Notes whose strengthen was refused as contradicted. */
  readonly contradicted: number;
}

/**
 * How code paired a correction or a failed outcome with a note (plan 219.2 Task 5): the note's `key`, one of its cue
 * entities or `appliesTo` paths, an episode's whole title, or shared terms outside the generic workflow words.
 */
export type RehearsalHarmPairing = "key" | "entity" | "title" | "terms";

/** One note decision kept in the ledger, so a note is judged once per session. */
export interface RehearsalNoteVerdict {
  readonly id: string;
  readonly decision: RehearsalNoteDecision;
  /** How the harm that followed the note's use was paired with it (plan 219.2 Task 5). Absent when no harm was paired. */
  readonly harm?: readonly RehearsalHarmPairing[];
}

export interface RehearsalRecordedData {
  readonly type: typeof REHEARSAL_RECORDED;
  readonly at: string;
  readonly report: RehearsalReport;
  /** The notes this pass decided (plan 219 Task 5); a later pass in the session does not offer them again. */
  readonly notes?: readonly RehearsalNoteVerdict[];
}

/** Which channel a {@link NOTES_RECALLED} record names. */
export type NotesRecalledVia = "cited" | "probation" | "shown";
export const notesRecalledViaValues: readonly NotesRecalledVia[] = ["cited", "probation", "shown"];

export interface NotesRecalledData {
  readonly type: typeof NOTES_RECALLED;
  readonly at: string;
  readonly via: NotesRecalledVia;
  /** 12-hex long-term note ids, at most {@link MAX_NOTES_RECALLED} per record. */
  readonly noteIds: readonly string[];
  /** The last branch entry when the event was recorded: what came after it is evidence around the use. */
  readonly entryId?: string;
}

/** Note ids one {@link NOTES_RECALLED} record names. */
export const MAX_NOTES_RECALLED = 32;

export interface EpisodeEndedData {
  readonly type: typeof EPISODE_ENDED;
  readonly at: string;
  /** The last branch entry of the episode, when the branch had one. */
  readonly entryId?: string;
  /** The episode scope's hash, when one was set. */
  readonly scopeHash?: string;
}

/**
 * An identical event seen again inside the habituation window. `count` is absolute (the event's total after this
 * repeat), so folding the same repeat twice, or beside a folded copy that already carries it, cannot over-count.
 */
export interface ObservationsRepeatedData {
  readonly type: typeof OBSERVATIONS_REPEATED;
  readonly observationId: MemoryId;
  readonly count: number;
  readonly lastAt?: string;
  readonly sourceEntryIds: readonly string[];
}

export type MemoryBoundaryReason = "outcome" | "task_state" | "idle_gap";
export const memoryBoundaryReasonValues: readonly MemoryBoundaryReason[] = ["outcome", "task_state", "idle_gap"];

/**
 * An event boundary marker. `entryId` is the branch entry at the boundary (the outcome's last source entry, the
 * task state's last source entry, or the user message after the gap); `(reason, entryId)` identifies it.
 */
export interface MemoryBoundary {
  readonly reason: MemoryBoundaryReason;
  readonly entryId: string;
  /** The outcome event or task state the boundary came from. Absent for `idle_gap`. */
  readonly recordId?: MemoryId;
  /** Minutes since the previous entry, for `idle_gap`. */
  readonly gapMinutes?: number;
  readonly at: string;
}

export interface BoundaryRecordedData extends MemoryBoundary {
  readonly type: typeof BOUNDARY_RECORDED;
}

export interface FoldedMemoryDetails {
  readonly type: typeof FOLDED_MEMORY;
  /**
   * 3 since plan 218.4 Task 3 (working memory removed, no `wmItems`). A version 2 payload still reads; its `wmItems`
   * are ignored. A version 1 payload fails as a retired type.
   */
  readonly version: 2 | 3;
  readonly fullFold: boolean;
  readonly observations: readonly unknown[];
  readonly droppedObservationIds?: readonly string[];
}

export const relevanceValues = ["low", "medium", "high", "critical"] as const;
export const coverageTierValues = ["none", "partial", "full"] as const;

export function isMemoryId(value: unknown): value is MemoryId {
  return typeof value === "string" && /^[a-f0-9]{12}$/.test(value);
}

/** An absent attribution is valid: records written before Task 4.1 carry none. */
function isAttribution(value: unknown): boolean {
  return value === undefined || (memoryAttributionValues as readonly unknown[]).includes(value);
}

export function isMemoryObservation(value: unknown): value is MemoryObservation {
  if (!isRecord(value)) return false;
  return (
    isMemoryId(value.id) &&
    isEventKind(value.kind) &&
    typeof value.description === "string" &&
    value.description.length > 0 &&
    !value.description.includes("\n") &&
    (value.count === undefined || (Number.isInteger(value.count) && (value.count as number) >= 1)) &&
    (value.lastAt === undefined || isIsoTime(value.lastAt)) &&
    typeof value.timestamp === "string" &&
    (value.observedAt === undefined || isIsoTime(value.observedAt)) &&
    (value.referencedAt === undefined || isIsoDate(value.referencedAt)) &&
    isRelevance(value.relevance) &&
    isStringArray(value.sourceEntryIds) &&
    isAttribution(value.attribution) &&
    isEventSignals(value) &&
    isNonNegativeNumber(value.tokenCount)
  );
}

/** The plan 218.2 Task 2 fields: each absent, or a known value; a ledger written before them reads unchanged. */
function isEventSignals(value: Record<string, unknown>): boolean {
  return (
    (value.status === undefined || (memoryEventStatusValues as readonly unknown[]).includes(value.status)) &&
    (value.corrects === undefined || value.corrects === true) &&
    (value.durable === undefined || (memoryDurableValues as readonly unknown[]).includes(value.durable)) &&
    (value.resolves === undefined || (isStringArray(value.resolves) && value.resolves.every(isMemoryId))) &&
    (value.fallback === undefined || (memoryObservationFallbackValues as readonly unknown[]).includes(value.fallback)) &&
    (value.verbatim === undefined || value.verbatim === true) &&
    (value.failure === undefined || (value.kind === "error" && isMemoryObservationFailure(value.failure)))
  );
}

export function isObservationsRecordedData(value: unknown): value is ObservationsRecordedData {
  return (
    isRecord(value) &&
    value.type === OBSERVATIONS_RECORDED &&
    Array.isArray(value.observations) &&
    (value.coversUpToId === undefined || typeof value.coversUpToId === "string")
  );
}

export function isObservationsDroppedData(value: unknown): value is ObservationsDroppedData {
  return (
    isRecord(value) &&
    value.type === OBSERVATIONS_DROPPED &&
    isStringArray(value.observationIds) &&
    value.observationIds.every(isMemoryId) &&
    (value.reason === undefined || (memoryReleaseReasonValues as readonly unknown[]).includes(value.reason)) &&
    (value.supersededBy === undefined || isMemoryId(value.supersededBy)) &&
    (value.by === undefined || value.by === "rehearsal") &&
    (value.coversUpToId === undefined || typeof value.coversUpToId === "string")
  );
}

export function isObservationsRepeatedData(value: unknown): value is ObservationsRepeatedData {
  return (
    isRecord(value) &&
    value.type === OBSERVATIONS_REPEATED &&
    isMemoryId(value.observationId) &&
    Number.isInteger(value.count) &&
    (value.count as number) >= 2 &&
    (value.lastAt === undefined || isIsoTime(value.lastAt)) &&
    isStringArray(value.sourceEntryIds)
  );
}

export function isBoundaryRecordedData(value: unknown): value is BoundaryRecordedData {
  return (
    isRecord(value) &&
    value.type === BOUNDARY_RECORDED &&
    (memoryBoundaryReasonValues as readonly unknown[]).includes(value.reason) &&
    typeof value.entryId === "string" &&
    value.entryId.length > 0 &&
    (value.recordId === undefined || isMemoryId(value.recordId)) &&
    (value.gapMinutes === undefined || isNonNegativeNumber(value.gapMinutes)) &&
    isIsoTime(value.at)
  );
}

export function isFoldedMemoryDetails(value: unknown): value is FoldedMemoryDetails {
  return (
    isRecord(value) &&
    value.type === FOLDED_MEMORY &&
    (value.version === 2 || value.version === 3) &&
    typeof value.fullFold === "boolean" &&
    Array.isArray(value.observations) &&
    (value.droppedObservationIds === undefined || isStringArray(value.droppedObservationIds))
  );
}

export function foldedMemoryFromEntry(entry: SessionEntry): FoldedMemoryDetails | undefined {
  const data = isRecord(entry.data) ? entry.data.memory : undefined;
  assertNotRetiredLedgerRecord(data);
  return isFoldedMemoryDetails(data) ? data : undefined;
}

function isEventKind(value: unknown): value is MemoryEventKind {
  return typeof value === "string" && (memoryEventKindValues as readonly string[]).includes(value);
}

function isRelevance(value: unknown): value is MemoryRelevance {
  return typeof value === "string" && (relevanceValues as readonly string[]).includes(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isIsoDate(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  );
}

export function isIsoTime(value: unknown): value is string {
  return (
    typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && isIsoDate(value.slice(0, 10)) && Number.isFinite(Date.parse(value))
  );
}

export function isTaskStateRecordedData(value: unknown): value is TaskStateRecordedData {
  if (!isRecord(value) || value.type !== TASK_STATE_RECORDED || !isRecord(value.taskState)) return false;
  const state = value.taskState;
  return (
    isMemoryId(state.id) &&
    typeof state.goal === "string" &&
    state.goal.length > 0 &&
    isStringArray(state.sourceEntryIds) &&
    state.sourceEntryIds.length > 0 &&
    [state.openQuestions, state.decisions, state.nextSteps].every((items) => items === undefined || isStringArray(items))
  );
}

export function isScopeSetData(value: unknown): value is ScopeSetData {
  if (!isRecord(value) || value.type !== SCOPE_SET) return false;
  return (
    (value.hash === undefined || typeof value.hash === "string") &&
    isNonNegativeNumber(value.bytes) &&
    isIsoTime(value.at) &&
    (value.cleared === undefined || value.cleared === true)
  );
}

export function isEpisodeEndedData(value: unknown): value is EpisodeEndedData {
  return (
    isRecord(value) &&
    value.type === EPISODE_ENDED &&
    isIsoTime(value.at) &&
    (value.entryId === undefined || typeof value.entryId === "string") &&
    (value.scopeHash === undefined || typeof value.scopeHash === "string")
  );
}

export function isNotesRecalledData(value: unknown): value is NotesRecalledData {
  return (
    isRecord(value) &&
    value.type === NOTES_RECALLED &&
    isIsoTime(value.at) &&
    (notesRecalledViaValues as readonly unknown[]).includes(value.via) &&
    Array.isArray(value.noteIds) &&
    value.noteIds.length > 0 &&
    value.noteIds.length <= MAX_NOTES_RECALLED &&
    value.noteIds.every(isMemoryId) &&
    (value.entryId === undefined || typeof value.entryId === "string")
  );
}

/** The note verdicts of a Rehearsal record; malformed entries are dropped, not trusted. */
export function rehearsalNoteVerdicts(value: RehearsalRecordedData): readonly RehearsalNoteVerdict[] {
  const notes = (value as { notes?: unknown }).notes;
  if (!Array.isArray(notes)) return [];
  return notes.filter(
    (item): item is RehearsalNoteVerdict =>
      isRecord(item) && isMemoryId(item.id) && (rehearsalNoteDecisionValues as readonly unknown[]).includes(item.decision),
  );
}

export function isRehearsalRecordedData(value: unknown): value is RehearsalRecordedData {
  if (!isRecord(value) || value.type !== REHEARSAL_RECORDED || !isIsoTime(value.at) || !isRecord(value.report)) return false;
  const report = value.report;
  return (
    (rehearsalTriggerValues as readonly unknown[]).includes(report.trigger) &&
    ["judged", "retained", "released", "modelCalls"].every((key) => isNonNegativeNumber(report[key])) &&
    isRecord(report.written) &&
    isRecord(report.rejected)
  );
}
