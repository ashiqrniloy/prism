import type { SessionEntry } from "@arnilo/prism";
import {
  assertNotRetiredLedgerRecord,
  type BoundaryRecordedData,
  type EpisodeEndedData,
  type EventRecordedData,
  foldedMemoryFromEntry,
  isBoundaryRecordedData,
  isEpisodeEndedData,
  isEventRecordedData,
  isMemoryObservation,
  isNotesRecalledData,
  isObservationsDroppedData,
  isObservationsRecordedData,
  isObservationsRepeatedData,
  isRehearsalRecordedData,
  isSessionLinkRecordedData,
  isSourcesRecordedData,
  isTaskStateRecordedData,
  type MemoryBoundary,
  type MemoryObservation,
  type MemoryRecordedEvent,
  type MemorySessionLink,
  type MemoryTaskState,
  type NotesRecalledData,
  type NotesRecalledVia,
  type ObservationsDroppedData,
  type ObservationsRecordedData,
  type ObservationsRepeatedData,
  type RehearsalNoteDecision,
  type RehearsalRecordedData,
  type RehearsalReport,
  rehearsalNoteVerdicts,
  type ScopeSetData,
  type SessionLinkRecordedData,
  type SourcesRecordedData,
  sameObservationSource,
  type TaskStateRecordedData,
} from "./types.js";

/** A long-term note this session used, by channel (plan 219 Task 5): when, and the branch entry it was recorded after. */
export type RecalledNoteUse = { readonly at: string; readonly entryId?: string };
export interface RecalledNote {
  readonly id: string;
  readonly via: Readonly<Partial<Record<NotesRecalledVia, RecalledNoteUse>>>;
}

export interface ObservationalMemoryLedger {
  readonly taskState?: MemoryTaskState;
  readonly observations: readonly MemoryObservation[];
  readonly droppedObservationIds: readonly string[];
  /**
   * Why each record left the surface: `released: <reason>` (Rehearsal), `superseded by <id>` (an STM correction), or
   * `dropped` (an older ledger's record). Read by `recall`.
   */
  readonly dropReasons?: Readonly<Record<string, string>>;
  /** The latest explicit episode end (plan 219 Task 2). Records after it belong to the current episode. */
  readonly latestEpisodeEnd?: Omit<EpisodeEndedData, "type">;
  /** Episode ends recorded. */
  readonly episodes?: number;
  /** The latest Rehearsal pass's report, and how many passes ran. */
  readonly lastRehearsal?: RehearsalReport;
  readonly rehearsals?: number;
  /** New STM records have arrived since the last completed Rehearsal pass. */
  readonly unrehearsedObservations?: true;
  /** Rehearsal worker calls that ended on the output limit with no tool call, over every pass (plan 219.2 Task 2). */
  readonly rehearsalOutputCapped?: number;
  /** Long-term notes this session used (plan 219 Task 5), first use per channel, in ledger order. */
  readonly recalledNotes?: readonly RecalledNote[];
  /** What Rehearsal decided for a note this session; a decided note is not offered again. */
  readonly noteDecisions?: Readonly<Record<string, RehearsalNoteDecision>>;
  /** Event boundary markers in ledger order, one per `(reason, entryId)` (plan 217 Task 3). */
  readonly boundaries?: readonly MemoryBoundary[];
  readonly latestObservationCoverageId?: string;
  readonly latestDropCoverageId?: string;
  /**
   * Each linked session's own coverage (plan 260.2): the last linked entry id a `memory.session.sources.recorded` batch
   * covered, by session id. Absent when no linked batch was recorded. It never moves `latestObservationCoverageId`.
   */
  readonly sourceCoverage?: Readonly<Record<string, string>>;
  /** The last recorded event id an event batch covered (plan 260.2). */
  readonly eventCoverage?: string;
  /** Sessions linked to this one, in first-link order, each as its latest link record says (plan 260.2). */
  readonly links?: readonly MemorySessionLink[];
  /** Linked entry and event ids the memory trust scan refused, with the scan's class. Absent when there are none. */
  readonly refusedSources?: Readonly<Record<string, string>>;
  /** Host events recorded into this session, in ledger order, one per id (plan 260.2). */
  readonly events?: readonly MemoryRecordedEvent[];
}

/** The ledger records a pass appends. A package keeps them in its session log. */
export type ObservationalMemoryRecord =
  | TaskStateRecordedData
  | ObservationsRecordedData
  | ObservationsRepeatedData
  | ObservationsDroppedData
  | BoundaryRecordedData
  | EpisodeEndedData
  | RehearsalRecordedData
  | NotesRecalledData
  | ScopeSetData
  | SourcesRecordedData
  | SessionLinkRecordedData
  | EventRecordedData;

/** The key that makes a boundary marker unique: one marker per reason and branch entry. */
export function boundaryKey(boundary: Pick<MemoryBoundary, "reason" | "entryId">): string {
  return `${boundary.reason}:${boundary.entryId}`;
}

/**
 * A branch entry (0.12 attach path, folded memory on a compaction entry) or a bare ledger record (a
 * package's session log). The fold reads both, so one ledger shape serves either storage. Anything
 * else is skipped, records of working memory (removed by plan 218.4) included: an old ledger's
 * `memory.session.wm.recorded`, `memory.session.observations.tombstoned` and `memory.session.scope.step` records are
 * ignored, so a record working memory tombstoned is back on the STM surface.
 */
export type ObservationalMemoryLedgerSource = SessionEntry | ObservationalMemoryRecord;

export function foldObservationalMemoryLedger(sources: readonly unknown[]): ObservationalMemoryLedger {
  const observations = new Map<string, MemoryObservation>();
  const dropped = new Set<string>();
  const repeats = new Map<string, { count: number; lastAt?: string }>();
  const boundaries = new Map<string, MemoryBoundary>();
  const dropReasons: Record<string, string> = {};
  let taskState: MemoryTaskState | undefined;
  let latestObservationCoverageId: string | undefined;
  let latestDropCoverageId: string | undefined;
  let latestEpisodeEnd: Omit<EpisodeEndedData, "type"> | undefined;
  let episodes = 0;
  let lastRehearsal: RehearsalReport | undefined;
  let rehearsals = 0;
  let unrehearsedObservations = false;
  let rehearsalOutputCapped = 0;
  const recalled = new Map<string, Partial<Record<NotesRecalledVia, RecalledNoteUse>>>();
  const noteDecisions: Record<string, RehearsalNoteDecision> = {};
  const sourceCoverage: Record<string, string> = {};
  let eventCoverage: string | undefined;
  const refusedSources: Record<string, string> = {};
  const links = new Map<string, MemorySessionLink>();
  const events = new Map<string, MemoryRecordedEvent>();
  const addObservation = (observation: unknown): void => {
    if (!isMemoryObservation(observation) || observations.has(observation.id)) return;
    observations.set(observation.id, observation);
    unrehearsedObservations = true;
  };
  // Plan 260.2: the record type is the discriminator. An owner batch never carries a source record, so its coverage,
  // task state and boundaries never see one; a source batch carries only records of its own source.
  const addOwnObservation = (observation: unknown): void => {
    // One key read before the one validation `addObservation` runs: the fold stays as cheap as 0.16.0's.
    if (typeof observation === "object" && observation !== null && (observation as { source?: unknown }).source !== undefined) return;
    addObservation(observation);
  };

  for (const source of sources) {
    if (isSessionEntry(source)) {
      const folded = foldedMemoryFromEntry(source);
      if (folded) {
        for (const observation of folded.observations) addObservation(observation);
        for (const id of folded.droppedObservationIds ?? []) dropped.add(id);
      }
    }
    const data = recordData(source);
    assertNotRetiredLedgerRecord(data);
    if (isTaskStateRecordedData(data)) {
      taskState = data.taskState;
    } else if (isObservationsRecordedData(data)) {
      for (const observation of data.observations) addOwnObservation(observation);
      latestObservationCoverageId = data.coversUpToId ?? latestObservationCoverageId;
    } else if (isObservationsDroppedData(data)) {
      for (const id of data.observationIds) {
        dropped.add(id);
        dropReasons[id] ??=
          data.by === "rehearsal" && data.reason !== undefined
            ? `released: ${data.reason}`
            : data.reason === "superseded" && data.supersededBy
              ? `superseded by ${data.supersededBy}`
              : "dropped";
      }
      latestDropCoverageId = data.coversUpToId ?? latestDropCoverageId;
    } else if (isObservationsRepeatedData(data)) {
      const seen = repeats.get(data.observationId);
      repeats.set(data.observationId, {
        count: Math.max(seen?.count ?? 1, data.count),
        lastAt: laterTime(seen?.lastAt, data.lastAt),
      });
    } else if (isEpisodeEndedData(data)) {
      const { type: _type, ...ended } = data;
      latestEpisodeEnd = ended;
      episodes += 1;
    } else if (isRehearsalRecordedData(data)) {
      lastRehearsal = data.report;
      rehearsals += 1;
      if (data.report.skipped === undefined) unrehearsedObservations = false;
      const capped = data.report.outputCapped;
      if (typeof capped === "number" && Number.isSafeInteger(capped) && capped > 0) rehearsalOutputCapped += capped;
      for (const verdict of rehearsalNoteVerdicts(data)) noteDecisions[verdict.id] = verdict.decision;
    } else if (isNotesRecalledData(data)) {
      for (const id of data.noteIds) {
        const via = recalled.get(id) ?? {};
        via[data.via] ??= { at: data.at, ...(data.entryId === undefined ? {} : { entryId: data.entryId }) };
        recalled.set(id, via);
      }
    } else if (isBoundaryRecordedData(data)) {
      const { type: _type, ...boundary } = data;
      if (!boundaries.has(boundaryKey(boundary))) boundaries.set(boundaryKey(boundary), boundary);
    } else if (isSourcesRecordedData(data)) {
      // Plan 260.2 records last: a 0.16.0 record takes the same checks it always did.
      const source = data.source;
      for (const observation of data.observations)
        if (isMemoryObservation(observation) && observation.source && sameObservationSource(observation.source, source))
          addObservation(observation);
      if (data.coversUpToId !== undefined) {
        if (source.kind === "session") sourceCoverage[source.sessionId] = data.coversUpToId;
        else eventCoverage = data.coversUpToId;
      }
      Object.assign(refusedSources, data.refusedSources);
    } else if (isSessionLinkRecordedData(data)) {
      const { type: _type, ...link } = data;
      // Re-linking keeps the session's first-link position and takes the latest label and state.
      links.set(link.sessionId, link);
    } else if (isEventRecordedData(data)) {
      const { type: _type, eventId: id, ...event } = data;
      if (!events.has(id)) events.set(id, { id, ...event });
    }
  }

  // Habituation: a repeat carries the event's absolute count, so the fold takes the largest one seen.
  for (const [id, repeat] of repeats) {
    const observation = observations.get(id);
    if (!observation) continue;
    const lastAt = laterTime(observation.lastAt ?? observation.observedAt, repeat.lastAt);
    observations.set(id, {
      ...observation,
      count: Math.max(observation.count ?? 1, repeat.count),
      ...(lastAt === undefined ? {} : { lastAt }),
    });
  }

  return {
    observations: [...observations.values()],
    ...(boundaries.size ? { boundaries: [...boundaries.values()] } : {}),
    droppedObservationIds: [...dropped],
    ...(Object.keys(dropReasons).length ? { dropReasons } : {}),
    ...(taskState ? { taskState } : {}),
    ...(latestEpisodeEnd ? { latestEpisodeEnd, episodes } : {}),
    ...(lastRehearsal ? { lastRehearsal, rehearsals } : {}),
    ...(unrehearsedObservations ? { unrehearsedObservations: true } : {}),
    ...(rehearsalOutputCapped ? { rehearsalOutputCapped } : {}),
    ...(recalled.size ? { recalledNotes: [...recalled].map(([id, via]) => ({ id, via })) } : {}),
    ...(Object.keys(noteDecisions).length ? { noteDecisions } : {}),
    latestObservationCoverageId,
    latestDropCoverageId,
    ...(Object.keys(sourceCoverage).length ? { sourceCoverage } : {}),
    ...(eventCoverage === undefined ? {} : { eventCoverage }),
    ...(Object.keys(refusedSources).length ? { refusedSources } : {}),
    ...(links.size ? { links: [...links.values()] } : {}),
    ...(events.size ? { events: [...events.values()] } : {}),
  };
}

function laterTime(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

/**
 * A session entry carries its payload under `data`; a log record is the payload.
 *
 * A package keeps its ledger in `state.log`, so a branch fold meets those records as `package_state`
 * entries whose payload is `data.value`. Reading the payload is what lets a consumer that only has the
 * branch (the memory fabric, a host's own projection) see the same ledger `SessionLog.entries` returns.
 */
export function recordData(source: unknown): unknown {
  if (!isSessionEntry(source)) return source;
  return isAppendedStateData(source.data) ? source.data.value : source.data;
}

/** True for the `data` of a `package_state` entry written by `SessionLog.append`. */
function isAppendedStateData(data: unknown): data is { readonly value: unknown } {
  if (typeof data !== "object" || data === null) return false;
  return (data as { readonly op?: unknown }).op === "append" && "value" in data;
}

function isSessionEntry(source: unknown): source is SessionEntry {
  if (typeof source !== "object" || source === null) return false;
  return typeof (source as SessionEntry).kind === "string" && typeof (source as SessionEntry).id === "string";
}

/** The STM surface: records not dropped. */
export function activeObservations(ledger: ObservationalMemoryLedger): readonly MemoryObservation[] {
  const dropped = new Set(ledger.droppedObservationIds);
  return ledger.observations.filter((observation) => !dropped.has(observation.id));
}

/**
 * The active records of the owner's own branch: no linked-session or event record (plan 260.2). Serves
 * `memory:session:view`'s `"own"` filter; every other reader takes {@link activeObservations} (all sources, owner
 * decision 2026-12-20).
 */
export function ownObservations(ledger: ObservationalMemoryLedger): readonly MemoryObservation[] {
  return activeObservations(ledger).filter((observation) => observation.source === undefined);
}

export function observationBlockedByInvalidation(
  observation: Pick<MemoryObservation, "id" | "sourceEntryIds">,
  invalidated: ReadonlySet<string>,
): boolean {
  if (invalidated.has(observation.id)) return true;
  return observation.sourceEntryIds.some((id) => invalidated.has(id));
}
