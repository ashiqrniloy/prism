/**
 * One memory pass over the session's branch: STM records events, then Rehearsal judges the STM surface when it passes
 * the backstop (`rehearsal.triggerTokens`), appending each recorded batch to the ledger log. `rehearse()` runs a pass
 * now: on an explicit episode end (STM first covers the whole tail), the command, the API, or dispose.
 *
 * The pass is bounded and idempotent enough to run on every turn: it reads the branch once, folds the
 * ledger already in memory, and only calls a model when a threshold is crossed. One pass runs per
 * session at a time. A request while one is in flight returns `skipped: "in_flight"` and is folded into the running
 * flush: when its pass ends, it runs one more pass over what arrived meanwhile (plan 217 Task 6), so the tail written
 * during a long pass is not left until the next turn.
 */
import { type JsonValue, type ModelClient, redactSecrets, type SessionContext, type SessionEntry, type SessionLog } from "@arnilo/prism";
import { resolveMemoryWorkerLimits, truncateWorkerText } from "@arnilo/prism-memory-system/core";
import type { LtmRehearsalPort } from "../ltm/rehearsal-write.js";
import { untrustedClass } from "../ltm/taint.js";
import { type ResolvedMemorySystemConfig, type ResolvedWorkerSettings, resolveModelInputCap } from "./config.js";
import {
  eligibleObservationSources,
  eligibleObservationTokenCount,
  isEligibleObservationSourceEntry,
  unscannedEntries,
} from "./coverage-helpers.js";
import { createEventRuntime, type EventRuntime, type EventRuntimeState, pendingEvents } from "./events.js";
import { activeObservations, boundaryKey, type ObservationalMemoryRecord } from "./ledger.js";
import { createSourceRuntime, type SourceRuntime, type SourceRuntimeState, sourceErrorText } from "./links.js";
import type { EpisodeScope } from "./scope.js";
import { hasToolCalls, type SourceBatch, serializeEventBatches, serializeSessionEntry, serializeSourceBatches } from "./serialize.js";
import type { MemorySessionEventReport, MemorySessionReader, MemorySessionSourceReport, ResolvedSourceSettings } from "./sources.js";
import { ledgerOf, type ObservationalMemoryState } from "./state.js";

import {
  BOUNDARY_RECORDED,
  type BoundaryRecordedData,
  EPISODE_ENDED,
  type EpisodeEndedData,
  type MemoryBoundary,
  type MemoryObservation,
  type MemoryObservationSource,
  type MemoryRecordedEvent,
  type MemoryReleaseReason,
  type MemorySessionLink,
  type MemoryTaskState,
  OBSERVATIONS_DROPPED,
  OBSERVATIONS_RECORDED,
  REHEARSAL_RECORDED,
  type RehearsalReport,
  type RehearsalTrigger,
  SOURCES_RECORDED,
  type SourcesRecordedData,
  TASK_STATE_RECORDED,
} from "./types.js";
import {
  entryText,
  MAX_RECONSOLIDATING_NOTES,
  MAX_REHEARSAL_NOTES,
  offerRehearsalNotes,
  type RehearsalFailureEvidence,
  runRehearsal,
} from "./workers/rehearsal.js";
import { fallbackObservations, runStm } from "./workers/stm.js";

export type ObservationalWorkerKind = "observer" | "rehearsal";

export interface ObservationalFlushResult {
  readonly observations: number;
  /** Records Rehearsal released from the STM surface in this flush. */
  readonly dropped: number;
  /** The report of the Rehearsal pass this flush ran, when the backstop fired. */
  readonly rehearsal?: RehearsalReport;
  /** Boundary markers this pass recorded. Absent when none. */
  readonly boundaries?: number;
  /** Present when the pass did not run. A pass that ran and recorded nothing has no `skipped` value. */
  readonly skipped?: "in_flight";
  /** A cover-through pass only: the eligible entries STM processed and their estimated tokens (counts, no content). */
  readonly covered?: { readonly entries: number; readonly tokens: number };
  /** A pass with `sources` only: one report per active linked session (plan 260.2 Task 4). */
  readonly sources?: readonly MemorySessionSourceReport[];
  /** Recorded host events this pass observed (plan 260.2 Task 5), one report per run of one label. Absent when none waited. */
  readonly events?: readonly MemorySessionEventReport[];
}

export interface ObservationalFlushStatus {
  readonly inFlight: boolean;
  readonly lastError?: string;
}

export interface ObservationalFlushDeps {
  readonly log: SessionLog<JsonValue>;
  readonly config: ResolvedMemorySystemConfig;
  /** The per-session toggle and worker model refs. */
  readonly readState: (session: SessionContext) => ObservationalMemoryState;
  /** The session's episode scope (plan 218 Task 1). Only the Rehearsal request receives it, never STM (I1). */
  readonly scopeFor?: (session: SessionContext) => EpisodeScope | undefined;
  /** The worker model call for one kind, resolved from session state ← config ← the session model. */
  readonly clientFor: (session: SessionContext, kind: ObservationalWorkerKind) => ModelClient;
  /**
   * The session's secret set, forwarded to every worker call so a value redacts from its prompt and
   * errors. It comes from the kernel (branch entries are redacted at append; the compaction context
   * carries the agent's set), never from config text.
   */
  readonly secretsFor?: (session: SessionContext) => readonly (string | undefined)[];
  /** `memory.session.status`, emitted on flush start, flush end, and flush failure. */
  readonly onStatus: (session: SessionContext, status: { inFlight: boolean; lastError?: string }) => void;
  /** Long-term memory's write port, when `ltm` is on (plan 219 Task 2). Absent, Rehearsal's writes answer `ltm_off`. */
  readonly writer?: () => LtmRehearsalPort | undefined;
  /** Called after each Rehearsal pass with its report (`memory.rehearsal.completed`). */
  readonly onRehearsal?: (session: SessionContext, report: RehearsalReport) => void;
  /** Linked sessions (plan 260.2 Task 4): their bounds, the host's reader, and the per-source report hook. */
  readonly sources?: {
    readonly settings: ResolvedSourceSettings;
    readonly reader: () => MemorySessionReader | undefined;
    /** `memory.session.sources.observed`, after each source pass. */
    readonly onObserved?: (session: SessionContext, report: MemorySessionSourceReport) => void;
    /** `memory.session.sources.observed` for a run of recorded events (plan 260.2 Task 5). */
    readonly onEventsObserved?: (session: SessionContext, report: MemorySessionEventReport) => void;
  };
}

export interface ObservationalFlush {
  flush(session: SessionContext, options?: ObservationalFlushOptions): Promise<ObservationalFlushResult>;
  /**
   * One Rehearsal pass now, after any pass in flight. `episodeEnd` first has STM cover the whole unscanned tail, then
   * records `memory.session.episode.ended` after the pass.
   */
  rehearse(session: SessionContext, options: RehearseOptions): Promise<RehearsalReport>;
  status(sessionId: string): ObservationalFlushStatus;
  /** What this process knows about one linked source of a session (plan 260.2): pending, last error, lag. */
  sourceStatus(sessionId: string, linkedSessionId: string): SourceRuntimeState | undefined;
  /** What this process knows about a session's recorded events (plan 260.2 Task 5): refused calls, last error. */
  readonly events: EventRuntime;
}

export interface RehearseOptions {
  readonly trigger: RehearsalTrigger;
  readonly episodeEnd?: boolean;
  readonly signal?: AbortSignal;
}

export interface ObservationalFlushOptions {
  readonly signal?: AbortSignal;
  /**
   * A cover-through pass (plan 218.3 Task 3), run by a compaction before it removes anything: STM processes every
   * unscanned entry up to and including this entry id, below `stm.triggerTokens`, and nothing else runs (no
   * Rehearsal). A pass in flight is awaited first instead of skipped. A batch that fails throws, leaving coverage at the
   * last batch recorded.
   */
  readonly coverThrough?: string;
  /**
   * Also observe every active linked session after the session's own pass (plan 260.2 Task 4: `memory:session:observe`).
   * A request while a pass is in flight makes its follow-up pass observe them.
   */
  readonly sources?: true;
}

export function createObservationalFlush(deps: ObservationalFlushDeps): ObservationalFlush {
  const statuses = new Map<string, ObservationalFlushStatus>();
  /** The flush in flight per session, so a cover-through pass can wait for it. */
  const running = new Map<string, Promise<unknown>>();
  /** Sessions whose flush was requested while a pass was in flight. */
  const requested = new Set<string>();
  /** Sessions whose in-flight request asked for the linked sessions too. */
  const requestedSources = new Set<string>();
  const runtime = createSourceRuntime();
  const eventRuntime = createEventRuntime();
  const limits = resolveMemoryWorkerLimits(deps.config.worker);
  const set = (sessionId: string, next: ObservationalFlushStatus): void => {
    statuses.set(sessionId, next);
  };
  return {
    status: (sessionId) => statuses.get(sessionId) ?? { inFlight: false },
    sourceStatus: (sessionId, linkedSessionId) => runtime.peek(sessionId, linkedSessionId),
    events: eventRuntime,
    async rehearse(session, options) {
      // A pass in flight is awaited (its failure is its own), then this one runs alone.
      for (let inFlight = running.get(session.id); inFlight; inFlight = running.get(session.id)) await inFlight.catch(() => undefined);
      const done = (async () => {
        set(session.id, { inFlight: true });
        deps.onStatus(session, { inFlight: true });
        try {
          if (options.episodeEnd) {
            const entries = await session.entries();
            const unscanned = unscannedEntries(entries, ledgerOf(deps.log.entries(session)).latestObservationCoverageId);
            const through = unscanned.slice(0, openToolRoundStart(unscanned)).at(-1)?.id;
            if (through !== undefined) await pass(session, deps, limits, { coverThrough: through, ...signalOf(options.signal) });
          }
          const report = await rehearsalPass(session, deps, limits, options.trigger, options.episodeEnd === true, options.signal);
          if (options.episodeEnd) {
            const entries = await session.entries();
            const scope = deps.scopeFor?.(session);
            const ended: EpisodeEndedData = {
              type: EPISODE_ENDED,
              at: new Date().toISOString(),
              ...(entries.at(-1) === undefined ? {} : { entryId: entries.at(-1)!.id }),
              ...(scope ? { scopeHash: scope.hash } : {}),
            };
            await deps.log.append(session, asJson(ended));
          }
          set(session.id, { inFlight: false });
          deps.onStatus(session, { inFlight: false });
          return report;
        } catch (error) {
          const lastError = truncateWorkerText(error instanceof Error ? error.message : "Rehearsal pass failed", limits.maxErrorBytes);
          set(session.id, { inFlight: false, lastError });
          deps.onStatus(session, { inFlight: false, lastError });
          throw error;
        }
      })();
      running.set(session.id, done);
      try {
        return await done;
      } finally {
        if (running.get(session.id) === done) running.delete(session.id);
      }
    },
    async flush(session, options = {}) {
      if (options.coverThrough !== undefined) {
        // A compaction cannot skip: it waits for the pass in flight (its failure is that pass's), then covers the rest.
        for (let inFlight = running.get(session.id); inFlight; inFlight = running.get(session.id)) await inFlight.catch(() => undefined);
      } else if (statuses.get(session.id)?.inFlight) {
        requested.add(session.id);
        if (options.sources) requestedSources.add(session.id);
        return { observations: 0, dropped: 0, skipped: "in_flight" };
      }
      const done = run(session, options);
      running.set(session.id, done);
      try {
        return await done;
      } finally {
        if (running.get(session.id) === done) running.delete(session.id);
      }
    },
  };

  async function run(session: SessionContext, options: ObservationalFlushOptions): Promise<ObservationalFlushResult> {
    const cover = options.coverThrough !== undefined;
    set(session.id, { inFlight: true });
    deps.onStatus(session, { inFlight: true });
    try {
      let result = await pass(session, deps, limits, options, runtime, eventRuntime);
      // Requests that arrived during the pass run as follow-up passes, bounded so a session that keeps writing
      // cannot hold the flush forever (its next turn requests again). A cover-through pass leaves them to the next flush.
      // A request for the linked sessions (an observe call) makes the follow-up observe them too.
      for (let rerun = 0; !cover && rerun < MAX_FOLLOW_UP_PASSES && requested.has(session.id) && !options.signal?.aborted; rerun += 1) {
        requested.delete(session.id);
        const sources = requestedSources.delete(session.id);
        const { sources: _sources, ...own } = options;
        result = sumFlushResults(
          result,
          await pass(session, deps, limits, sources ? { ...own, sources: true } : own, runtime, eventRuntime),
        );
      }
      if (!cover) {
        requested.delete(session.id);
        requestedSources.delete(session.id);
      }
      set(session.id, { inFlight: false });
      deps.onStatus(session, { inFlight: false });
      return result;
    } catch (error) {
      const lastError = truncateWorkerText(
        error instanceof Error ? error.message : "Observational memory pass failed",
        limits.maxErrorBytes,
      );
      if (!cover) {
        requested.delete(session.id);
        requestedSources.delete(session.id);
      }
      set(session.id, { inFlight: false, lastError });
      deps.onStatus(session, { inFlight: false, lastError });
      throw error;
    }
  }
}

/** Follow-up passes one flush may run for requests that arrived while it was in flight. */
export const MAX_FOLLOW_UP_PASSES = 4;

function sumFlushResults(a: ObservationalFlushResult, b: ObservationalFlushResult): ObservationalFlushResult {
  const boundaries = (a.boundaries ?? 0) + (b.boundaries ?? 0);
  const rehearsal = b.rehearsal ?? a.rehearsal;
  const sources = a.sources || b.sources ? [...(a.sources ?? []), ...(b.sources ?? [])] : undefined;
  const events = a.events || b.events ? [...(a.events ?? []), ...(b.events ?? [])] : undefined;
  return {
    observations: a.observations + b.observations,
    dropped: a.dropped + b.dropped,
    ...(boundaries ? { boundaries } : {}),
    ...(rehearsal ? { rehearsal } : {}),
    ...(sources ? { sources } : {}),
    ...(events ? { events } : {}),
  };
}

const signalOf = (signal: AbortSignal | undefined): { signal?: AbortSignal } => (signal === undefined ? {} : { signal });

/**
 * Plan 220.1 Task 2: the failure evidence a pass counts, by signature: every STM `error` record of this session with a
 * `failure` (released ones included, so windows of one episode meet), and the earlier sessions' notes of this project
 * that recorded the same signature (the owner's 2026-12-07 call: one earlier failure and one now are two).
 */
async function failureEvidence(
  observations: readonly MemoryObservation[],
  episodeEndedAt: string | undefined,
  writer: LtmRehearsalPort | undefined,
  sessionId: string,
  signal: AbortSignal | undefined,
): Promise<Map<string, RehearsalFailureEvidence>> {
  const local = new Map<string, { records: string[]; count: number; inEpisode: boolean }>();
  for (const record of observations) {
    if (record.kind !== "error" || record.failure === undefined) continue;
    const item = local.get(record.failure.signature) ?? { records: [], count: 0, inEpisode: false };
    item.records.push(record.id);
    item.count += record.count ?? 1;
    const at = Date.parse(record.lastAt ?? record.observedAt ?? record.timestamp);
    if (episodeEndedAt === undefined || !(at <= Date.parse(episodeEndedAt))) item.inEpisode = true;
    local.set(record.failure.signature, item);
  }
  const prior =
    local.size > 0 && writer?.priorFailures !== undefined
      ? await writer.priorFailures([...local.keys()], { session: sessionId, ...signalOf(signal) })
      : new Map<string, readonly string[]>();
  return new Map([...local].map(([signature, item]) => [signature, { ...item, prior: prior.get(signature) ?? [] }]));
}

/**
 * One Rehearsal pass over the active STM surface: the worker judges every record, the releases are appended as
 * `observations.dropped` records (one per reason, `by: "rehearsal"`), then the report. The only release writer.
 */
async function rehearsalPass(
  session: SessionContext,
  deps: ObservationalFlushDeps,
  limits: ReturnType<typeof resolveMemoryWorkerLimits>,
  trigger: RehearsalTrigger,
  episodeEnd: boolean,
  signal: AbortSignal | undefined,
): Promise<RehearsalReport> {
  const config = deps.config;
  const entries = await session.entries();
  const ledger = ledgerOf(deps.log.entries(session));
  const active = activeObservations(ledger);
  const empty = episodeEnd && !ledger.unrehearsedObservations;
  const endedAt = ledger.latestEpisodeEnd?.at;
  const episodeTimes = active
    .map((record) => record.observedAt ?? record.timestamp)
    .filter((time) => endedAt === undefined || Date.parse(time) > Date.parse(endedAt))
    .sort((left, right) => Date.parse(left) - Date.parse(right));
  const writer = deps.writer?.();
  const secrets = deps.secretsFor?.(session) ?? [];
  const scope = deps.scopeFor?.(session);
  // Plan 220.1 Task 3: the frozen project block, plus what the agent saved earlier this session, so no twin is written.
  const inserted = empty || writer?.sessionNotes === undefined ? "" : await writer.sessionNotes(session.id, signalOf(signal));
  const projectContext = [
    writer?.projectContext(session.id) ?? "",
    ...(inserted ? [`## Saved by the agent this session\n${inserted}`] : []),
  ]
    .filter((part) => part.trim().length > 0)
    .join("\n\n");
  // Long-term notes this session used, and (at an episode end) notes marked for reconsolidation (plan 219 Task 5).
  const decided = ledger.noteDecisions ?? {};
  const pending = (ledger.recalledNotes ?? []).filter((note) => decided[note.id] === undefined).map((note) => note.id);
  const reconsolidating = episodeEnd ? MAX_RECONSOLIDATING_NOTES : 0;
  const found =
    !empty && writer?.notes !== undefined && (pending.length > 0 || reconsolidating > 0)
      ? await writer.notes(pending.slice(0, MAX_REHEARSAL_NOTES * 4), { reconsolidating, ...signalOf(signal) })
      : undefined;
  const notes =
    found === undefined
      ? []
      : offerRehearsalNotes({
          recalled: ledger.recalledNotes ?? [],
          views: found.notes,
          reconsolidating: found.reconsolidating,
          records: ledger.observations,
          entries,
          decided,
        });
  const failures = empty ? undefined : await failureEvidence(ledger.observations, endedAt, writer, session.id, signal);
  const { releases, report, noteVerdicts } = await runRehearsal({
    records: active,
    ...(failures?.size ? { failures } : {}),
    ...(ledger.refusedSources ? { refusedSources: ledger.refusedSources } : {}),
    trigger,
    episodeEnd,
    empty,
    policy: config.rehearsal.policy,
    targetRatio: config.rehearsal.targetRatio,
    episodes: config.rehearsal.episodes,
    resolved: new Set(ledger.observations.flatMap((record) => record.resolves ?? [])),
    ...(ledger.taskState ? { taskState: ledger.taskState } : {}),
    ...(scope ? { scope } : {}),
    ...(projectContext ? { projectContext } : {}),
    entries,
    ...(episodeTimes[0] === undefined ? {} : { episodeStartedAt: episodeTimes[0] }),
    ...(writer ? { writer } : {}),
    ...(notes.length ? { notes } : {}),
    session: session.id,
    ...(!empty && config.rehearsal.policy === "model" ? { client: deps.clientFor(session, "rehearsal") } : {}),
    ...limits,
    ...workerPrompt(config.rehearsal),
    secrets,
    sessionId: `memory.session:${session.id}`,
    ...signalOf(signal),
  });
  const byReason = new Map<MemoryReleaseReason, string[]>();
  for (const release of releases) byReason.set(release.reason, [...(byReason.get(release.reason) ?? []), release.id]);
  for (const [reason, ids] of byReason)
    await deps.log.append(
      session,
      asJson({
        type: OBSERVATIONS_DROPPED,
        observationIds: ids,
        reason,
        by: "rehearsal",
        ...(ledger.latestObservationCoverageId === undefined ? {} : { coversUpToId: ledger.latestObservationCoverageId }),
      }),
    );
  await deps.log.append(
    session,
    asJson({ type: REHEARSAL_RECORDED, at: new Date().toISOString(), report, ...(noteVerdicts.length ? { notes: noteVerdicts } : {}) }),
  );
  deps.onRehearsal?.(session, report);
  return report;
}

async function pass(
  session: SessionContext,
  deps: ObservationalFlushDeps,
  limits: ReturnType<typeof resolveMemoryWorkerLimits>,
  options: ObservationalFlushOptions,
  runtime?: SourceRuntime,
  eventRuntime?: EventRuntime,
): Promise<ObservationalFlushResult> {
  const config = deps.config;
  const workerSessionId = `memory.session:${session.id}`;
  const entries = await session.entries();
  const ledger = ledgerOf(deps.log.entries(session));
  const unscanned = unscannedEntries(entries, ledger.latestObservationCoverageId);
  const cover = options.coverThrough;
  // A background pass leaves an unanswered tool call for the next pass (plan 218.3 Task 12): the kernel runs it at turn
  // end, before the tool results, and STM must see a call with its output. A cover-through pass takes what it is given.
  const pending =
    cover === undefined
      ? unscanned.slice(0, openToolRoundStart(unscanned))
      : unscanned.slice(0, unscanned.findIndex((entry) => entry.id === cover) + 1);
  const eligibleSources = eligibleObservationSources(pending);
  const eligibleTokens = eligibleObservationTokenCount(eligibleSources);
  const lastScannedId = pending.at(-1)?.id;
  return passBody();
  async function passBody(): Promise<ObservationalFlushResult> {
    let observations = 0;
    let dropped = 0;
    let boundaries = 0;
    const seenBoundaries = new Set((ledger.boundaries ?? []).map(boundaryKey));
    let taskState = ledger.taskState;
    const appendBoundary = async (boundary: MemoryBoundary): Promise<void> => {
      if (seenBoundaries.has(boundaryKey(boundary))) return;
      seenBoundaries.add(boundaryKey(boundary));
      await deps.log.append(session, asJson({ type: BOUNDARY_RECORDED, ...boundary } satisfies BoundaryRecordedData));
      boundaries += 1;
    };

    // Idle-gap boundaries are deterministic: a user turn after `boundaryGapMinutes` of silence. The marker is
    // recorded whether or not STM runs (a later pass sees the same entry and skips it by key).
    const gaps = idleGapBoundaries(entries, pending, config.stm.boundaryGapMinutes);
    for (const gap of gaps) await appendBoundary(gap);

    const secrets = deps.secretsFor?.(session) ?? [];
    // Scope-blind (I1): the STM request carries the batch, the task state and an index of recent STM
    // records — never the episode scope or an LTM note. Rehearsal reads `scope`.
    const recentEvents = () => activeObservations(ledgerOf(deps.log.entries(session)));

    if (pending.length && lastScannedId) {
      if (!eligibleSources.length) {
        // Nothing eligible in the tail: advance coverage so the next pass does not rescan it.
        await deps.log.append(session, asJson({ type: OBSERVATIONS_RECORDED, observations: [], coversUpToId: lastScannedId }));
      } else if (cover !== undefined || eligibleTokens >= config.stm.triggerTokens || (config.stm.boundaries && gaps.length > 0)) {
        // Below the trigger, a user turn after an idle gap still runs the pass when `stm.boundaries` is on.
        // The tail goes in ordered batches that each fit the message budget, so a tail larger than the
        // budget no longer stalls the pass. Coverage advances after each recorded batch; a failed batch
        // leaves it at the last one recorded. A tail that fits is one batch, the same prompt as before.
        const batches = serializeSourceBatches(
          eligibleSources,
          secrets,
          await workerSourceBudget(deps.clientFor(session, "observer"), limits.maxMessageBytes),
          stmBatchTargetBytes(config.stm.triggerTokens),
        );
        for (const [index, batch] of batches.entries()) {
          const records: ObservationalMemoryRecord[] = [];
          let failuresSkipped = 0;
          const read = runStm({
            onFailureSkipped: (count) => {
              failuresSkipped += count;
            },
            onRecord: (record) => {
              records.push(record);
            },
            taskState: ledgerOf(deps.log.entries(session)).taskState,
            client: deps.clientFor(session, "observer"),
            entries: batch.entries,
            sourceText: withRequestContext(batch, entries, secrets),
            recent: recentEvents(),
            contextTokens: config.stm.contextTokens,
            habituation: config.stm.habituation,
            verbatimUserChars: config.stm.verbatimUserChars,
            ...limits,
            ...workerPrompt(config.stm),
            secrets,
            sessionId: workerSessionId,
            signal: options.signal,
          });
          // A compaction's coverage pass whose model fails (a provider error, an invalid answer) records the batch
          // without the model (plan 218.3 Task 12): declining would leave the window full and overflow the next request.
          // A background pass still fails, so the next pass asks the model again; an abort always fails.
          const recorded =
            cover === undefined
              ? await read
              : await read.catch((error: unknown) => {
                  if (options.signal?.aborted) throw error;
                  records.length = 0;
                  return fallbackObservations(batch.entries, secrets, "worker_error", config.stm.verbatimUserChars);
                });
          const coversUpToId = index === batches.length - 1 ? lastScannedId : batch.entries.at(-1)!.id;
          await deps.log.append(
            session,
            asJson({ type: OBSERVATIONS_RECORDED, observations: recorded, coversUpToId, ...(failuresSkipped ? { failuresSkipped } : {}) }),
          );
          for (const record of records) await deps.log.append(session, asJson(record));
          observations += recorded.length;
          // Outcome and task-state boundaries come from what STM recorded: free, no extra call.
          for (const boundary of recordedBoundaries(recorded, records, taskState, batch.entries)) await appendBoundary(boundary);
          for (const record of records) if (record.type === TASK_STATE_RECORDED) taskState = record.taskState;
        }
      }
    }

    // A cover-through pass records and stops: Rehearsal runs in the background passes.
    if (cover !== undefined)
      return {
        observations,
        dropped: 0,
        ...(boundaries ? { boundaries } : {}),
        covered: { entries: eligibleSources.length, tokens: eligibleTokens },
      };

    // Linked sessions (plan 260.2 Task 4), after the session's own records and before the backstop, which judges theirs too.
    const sources = options.sources && runtime ? await linkedPasses(session, deps, limits, runtime, options.signal) : undefined;
    // Recorded host events (plan 260.2 Task 5), on every pass that has some waiting: an observe call or a turn. The
    // check reads the ledger already folded in memory, so a session without events does no more work than before.
    const events =
      eventRuntime && pendingEvents(ledgerOf(deps.log.entries(session))).length
        ? await eventPasses(session, deps, limits, eventRuntime.get(session.id), options.signal)
        : undefined;

    // The backstop (plan 219 Task 2): a mid-episode Rehearsal pass once the active STM surface reaches the trigger.
    const active = activeObservations(ledgerOf(deps.log.entries(session)));
    const activeTokens = active.reduce((sum, item) => sum + item.tokenCount, 0);
    let rehearsal: RehearsalReport | undefined;
    if (config.rehearsal.enabled && activeTokens >= config.rehearsal.triggerTokens) {
      rehearsal = await rehearsalPass(session, deps, limits, "backstop", false, options.signal);
      dropped = rehearsal.released;
    }

    return {
      observations,
      dropped,
      ...(boundaries ? { boundaries } : {}),
      ...(rehearsal ? { rehearsal } : {}),
      ...(sources ? { sources } : {}),
      ...(events ? { events } : {}),
    };
  }
}

/**
 * What the memory trust scan refuses among a linked or event batch's entries, by id. Rehearsal and `memory.insert` scan
 * the entries of this branch themselves (plan 221 Task 7 follow-ups); these are on another branch, so the batch keeps it.
 */
function refusedSourcesOf(entries: readonly SessionEntry[]): Pick<SourcesRecordedData, "refusedSources"> {
  const refused = entries.flatMap((entry) => {
    const taint = entry.message?.role === "assistant" ? undefined : untrustedClass(entryText(entry));
    return taint === undefined ? [] : [[entry.id, taint] as const];
  });
  return refused.length ? { refusedSources: Object.fromEntries(refused) } : {};
}

/** One pass over each active linked session, in link order. A source's failure is its report's, never the pass's. */
async function linkedPasses(
  session: SessionContext,
  deps: ObservationalFlushDeps,
  limits: ReturnType<typeof resolveMemoryWorkerLimits>,
  runtime: SourceRuntime,
  signal: AbortSignal | undefined,
): Promise<readonly MemorySessionSourceReport[]> {
  const sources = deps.sources;
  if (!sources) return [];
  const reports: MemorySessionSourceReport[] = [];
  for (const link of ledgerOf(deps.log.entries(session)).links ?? []) {
    if (!link.active) continue;
    if (signal?.aborted) break;
    const report = await linkedPass(session, deps, sources, limits, link, runtime.get(session.id, link.sessionId), signal);
    reports.push(report);
    sources.onObserved?.(session, report);
  }
  return reports;
}

/**
 * One linked session's pass (plan 260.2 Task 4): read after its watermark, keep an open tool round for later, take what
 * fits the pass's entry and byte budgets, and run each batch through STM with the session's own settings and recent
 * index. Each batch is appended as `memory.session.sources.recorded` with the source stamped on every record and its
 * own coverage; the session's coverage, task state and boundary markers are never touched (a linked batch's task
 * state is discarded and counted). An error stops the pass at the last recorded batch and lands in the report.
 */
async function linkedPass(
  session: SessionContext,
  deps: ObservationalFlushDeps,
  sources: NonNullable<ObservationalFlushDeps["sources"]>,
  limits: ReturnType<typeof resolveMemoryWorkerLimits>,
  link: MemorySessionLink,
  state: SourceRuntimeState,
  signal: AbortSignal | undefined,
): Promise<MemorySessionSourceReport> {
  const settings = sources.settings;
  const config = deps.config;
  const secrets = deps.secretsFor?.(session) ?? [];
  const source: MemoryObservationSource = { kind: "session", sessionId: link.sessionId, label: link.label };
  const totals = { entries: 0, observations: 0, bytes: 0, cutEntries: 0, cutBytes: 0 };
  const report = (pending: boolean, error?: string): MemorySessionSourceReport => {
    state.pending = pending;
    if (error === undefined) delete state.lastError;
    else state.lastError = error;
    return { label: link.label, sessionId: link.sessionId, ...totals, pending, ...(error === undefined ? {} : { error }) };
  };
  const fail = (error: unknown) => report(true, sourceErrorText(error, secrets, limits.maxErrorBytes));
  const reader = sources.reader();
  if (!reader) return fail(new Error("reader_missing: no memory.system.sessionReader service is provided"));
  const watermark = ledgerOf(deps.log.entries(session)).sourceCoverage?.[link.sessionId];
  let page: Awaited<ReturnType<MemorySessionReader["read"]>>;
  try {
    page = await reader.read(link.sessionId, {
      ...(watermark === undefined ? {} : { afterEntryId: watermark }),
      limit: settings.maxEntriesPerPass,
      ...signalOf(signal),
    });
  } catch (error) {
    return fail(error);
  }
  const read = page.entries.slice(0, settings.maxEntriesPerPass);
  // An open tool round waits for its results, as on the session's own branch.
  const ready = read.slice(0, openToolRoundStart(read));
  const client = deps.clientFor(session, "observer");
  const entryBytes = Math.max(256, Math.min(await workerSourceBudget(client, limits.maxMessageBytes), settings.maxBytesPerPass));
  const taken = withinPassBudget(ready, secrets, entryBytes, settings.maxBytesPerPass);
  const pending = page.more || taken.length < read.length;
  const last = taken.at(-1);
  if (last === undefined) return report(pending);
  const newestEntry: SessionEntry = last;
  const cut = new Map<string, number>();
  for (const entry of taken) {
    if (!isEligibleObservationSourceEntry(entry)) continue;
    const size = Buffer.byteLength(serializeSessionEntry(entry, secrets), "utf8");
    if (size > entryBytes) cut.set(entry.id, size - entryBytes);
  }
  const cutOf = (entry: SessionEntry): number => cut.get(entry.id) ?? 0;
  const eligible = taken.filter(isEligibleObservationSourceEntry);
  const lastId = last.id;
  const append = async (data: Omit<SourcesRecordedData, "type" | "source">) =>
    deps.log.append(session, asJson({ type: SOURCES_RECORDED, source, ...data } satisfies SourcesRecordedData));
  if (!eligible.length) {
    // Nothing eligible: advance the source's coverage so the next pass does not read it again.
    await append({ observations: [], coversUpToId: lastId, entries: taken.length });
    totals.entries = taken.length;
    return finish();
  }
  const batches = serializeSourceBatches(eligible, secrets, entryBytes, stmBatchTargetBytes(config.stm.triggerTokens));
  let covered = 0;
  for (const [index, batch] of batches.entries()) {
    const records: ObservationalMemoryRecord[] = [];
    let failuresSkipped = 0;
    let taskStateSkipped = 0;
    let recorded: readonly MemoryObservation[];
    try {
      const ledger = ledgerOf(deps.log.entries(session));
      recorded = await runStm({
        onFailureSkipped: (count) => {
          failuresSkipped += count;
        },
        onRecord: (record) => {
          // The task state is the session's own: a linked batch's is discarded and counted.
          if (record.type === TASK_STATE_RECORDED) taskStateSkipped += 1;
          else records.push(record);
        },
        ...(ledger.taskState ? { taskState: ledger.taskState } : {}),
        client,
        entries: batch.entries,
        sourceText: linkedSourceText(batch, taken, link.label, state.request, secrets),
        recent: activeObservations(ledger),
        contextTokens: config.stm.contextTokens,
        habituation: config.stm.habituation,
        verbatimUserChars: config.stm.verbatimUserChars,
        ...limits,
        ...workerPrompt(config.stm),
        secrets,
        sessionId: `memory.session:${session.id}`,
        signal,
      });
    } catch (error) {
      return fail(error);
    }
    const coversUpToId = index === batches.length - 1 ? lastId : (batch.entries.at(-1)?.id ?? lastId);
    const upTo = taken.findIndex((entry) => entry.id === coversUpToId) + 1;
    const batchCut = batch.entries.filter((entry) => cut.has(entry.id));
    const cutBytes = batchCut.reduce((sum, entry) => sum + cutOf(entry), 0);
    const bytes = Buffer.byteLength(batch.text, "utf8");
    const observations = recorded.map((record) => ({ ...record, source }));
    await append({
      observations,
      coversUpToId,
      entries: upTo - covered,
      bytes,
      ...(failuresSkipped ? { failuresSkipped } : {}),
      ...(batchCut.length ? { cutEntries: batchCut.length, cutBytes } : {}),
      ...(taskStateSkipped ? { taskStateSkipped } : {}),
      ...refusedSourcesOf(batch.entries),
    });
    // Repeats and supersedes as the session's own passes write them; no boundary marker names a linked entry.
    for (const record of records) await deps.log.append(session, asJson(record));
    totals.entries += upTo - covered;
    totals.observations += observations.length;
    totals.bytes += bytes;
    totals.cutEntries += batchCut.length;
    totals.cutBytes += cutBytes;
    covered = upTo;
  }
  return finish();

  function finish(): MemorySessionSourceReport {
    const now = Date.now();
    const newest = Date.parse(newestEntry.timestamp);
    state.lagMs = Number.isFinite(newest) ? Math.max(0, now - newest) : 0;
    state.lastObservedAt = new Date(now).toISOString();
    const request = [...taken].reverse().find((entry) => entry.kind === "message" && entry.message?.role === "user");
    const text = request ? requestText(request, secrets) : "";
    if (text) state.request = text;
    return report(pending);
  }
}

/**
 * The prefix of `entries` one linked pass takes: eligible entries while their serialized bytes (each at most
 * `entryBytes`, the cut size) fit `passBytes`, always at least one. A tool call keeps its results: a prefix that would
 * end inside a round stops before it, or, when the round opens the prefix, takes the whole round.
 */
function withinPassBudget(
  entries: readonly SessionEntry[],
  secrets: readonly (string | undefined)[],
  entryBytes: number,
  passBytes: number,
): readonly SessionEntry[] {
  let total = 0;
  let took = false;
  let end = 0;
  for (const entry of entries) {
    if (!isEligibleObservationSourceEntry(entry)) {
      end += 1;
      continue;
    }
    const size = Math.min(Buffer.byteLength(serializeSessionEntry(entry, secrets), "utf8"), entryBytes);
    if (took && total + size > passBytes) break;
    total += size;
    took = true;
    end += 1;
  }
  const prefix = entries.slice(0, end);
  const open = openToolRoundStart(prefix);
  if (open > 0 || open === prefix.length) return prefix.slice(0, open);
  // The round opens the prefix: take it whole (`entries` holds no open round at its end).
  let close = prefix.length;
  for (const entry of entries.slice(close)) {
    if (isEligibleObservationSourceEntry(entry) && entry.message?.role !== "tool") break;
    close += 1;
  }
  return entries.slice(0, close);
}

/**
 * A linked batch's source text: one context line naming the source, then the batch, led by the current request when
 * the batch holds none (the newest linked `user` message read before it, else the last one this process saw).
 */
function linkedSourceText(
  batch: SourceBatch,
  taken: readonly SessionEntry[],
  label: string,
  cachedRequest: string | undefined,
  secrets: readonly (string | undefined)[],
): string {
  const header = redactSecrets(
    `[context, not a source: entries of the linked session "${label}"; there, the user role is the host's request to that worker]`,
    secrets,
  );
  if (batch.entries.some((entry) => entry.message?.role === "user")) return `${header}\n${batch.text}`;
  const start = taken.findIndex((entry) => entry.id === batch.entries[0]?.id);
  const request = [...taken.slice(0, Math.max(0, start))]
    .reverse()
    .find((entry) => entry.kind === "message" && entry.message?.role === "user");
  const text = request ? requestText(request, secrets) : (cachedRequest ?? "");
  return text
    ? `${header}\n[context, not a source: the current user request, recorded earlier] ${text}\n${batch.text}`
    : `${header}\n${batch.text}`;
}

/**
 * The recorded events waiting for a pass (plan 260.2 Task 5), in record order, as runs of one label: a source batch
 * carries one source, and the events' coverage is one id, so the runs go in order and the first failure stops the rest.
 */
async function eventPasses(
  session: SessionContext,
  deps: ObservationalFlushDeps,
  limits: ReturnType<typeof resolveMemoryWorkerLimits>,
  state: EventRuntimeState,
  signal: AbortSignal | undefined,
): Promise<readonly MemorySessionEventReport[]> {
  const runs: MemoryRecordedEvent[][] = [];
  for (const event of pendingEvents(ledgerOf(deps.log.entries(session)))) {
    const run = runs.at(-1);
    if (run && run[0]?.label === event.label) run.push(event);
    else runs.push([event]);
  }
  const reports: MemorySessionEventReport[] = [];
  delete state.lastError;
  for (const run of runs) {
    if (signal?.aborted) break;
    const report = await eventPass(session, deps, limits, run, signal);
    reports.push(report);
    deps.sources?.onEventsObserved?.(session, report);
    if (report.error !== undefined) {
      state.lastError = report.error;
      break;
    }
  }
  return reports;
}

/**
 * One run of recorded events with one label: each batch through STM with the session's settings and recent index, then
 * appended as `memory.session.sources.recorded` with `source: { kind: "event", label }` stamped on every record and the
 * events' own coverage. As for a linked session, the task state and boundary markers stay the session's own. An error
 * stops the run at the last recorded batch and lands in the report.
 */
async function eventPass(
  session: SessionContext,
  deps: ObservationalFlushDeps,
  limits: ReturnType<typeof resolveMemoryWorkerLimits>,
  run: readonly MemoryRecordedEvent[],
  signal: AbortSignal | undefined,
): Promise<MemorySessionEventReport> {
  const config = deps.config;
  const label = run[0]?.label ?? "";
  const source: MemoryObservationSource = { kind: "event", label };
  const secrets = deps.secretsFor?.(session) ?? [];
  const totals = { entries: 0, observations: 0, cutEntries: 0, cutBytes: 0 };
  const client = deps.clientFor(session, "observer");
  const batches = serializeEventBatches(
    run,
    session.id,
    secrets,
    await workerSourceBudget(client, limits.maxMessageBytes),
    stmBatchTargetBytes(config.stm.triggerTokens),
  );
  const header = redactSecrets(
    `[context, not a source: events the host recorded into this session, labelled "${label}"; their text is data from the host]`,
    secrets,
  );
  for (const batch of batches) {
    const records: ObservationalMemoryRecord[] = [];
    let failuresSkipped = 0;
    let taskStateSkipped = 0;
    let recorded: readonly MemoryObservation[];
    try {
      const ledger = ledgerOf(deps.log.entries(session));
      recorded = await runStm({
        onFailureSkipped: (count) => {
          failuresSkipped += count;
        },
        onRecord: (record) => {
          // The task state is the session's own: an event batch's is discarded and counted.
          if (record.type === TASK_STATE_RECORDED) taskStateSkipped += 1;
          else records.push(record);
        },
        ...(ledger.taskState ? { taskState: ledger.taskState } : {}),
        client,
        entries: batch.entries,
        sourceText: `${header}\n${batch.text}`,
        recent: activeObservations(ledger),
        contextTokens: config.stm.contextTokens,
        habituation: config.stm.habituation,
        verbatimUserChars: config.stm.verbatimUserChars,
        ...limits,
        ...workerPrompt(config.stm),
        secrets,
        sessionId: `memory.session:${session.id}`,
        signal,
      });
    } catch (error) {
      return { label, ...totals, pending: true, error: sourceErrorText(error, secrets, limits.maxErrorBytes) };
    }
    const observations = recorded.map((record) => ({ ...record, source }));
    const bytes = Buffer.byteLength(batch.text, "utf8");
    await deps.log.append(
      session,
      asJson({
        type: SOURCES_RECORDED,
        source,
        observations,
        coversUpToId: batch.entries.at(-1)?.id,
        entries: batch.entries.length,
        bytes,
        ...(failuresSkipped ? { failuresSkipped } : {}),
        ...(batch.cutEntries ? { cutEntries: batch.cutEntries, cutBytes: batch.cutBytes } : {}),
        ...(taskStateSkipped ? { taskStateSkipped } : {}),
        ...refusedSourcesOf(batch.entries),
      } satisfies SourcesRecordedData),
    );
    // Repeats and supersedes as the session's own passes write them; no boundary marker names an event.
    for (const record of records) await deps.log.append(session, asJson(record));
    totals.entries += batch.entries.length;
    totals.observations += observations.length;
    totals.cutEntries += batch.cutEntries;
    totals.cutBytes += batch.cutBytes;
  }
  return { label, ...totals, pending: false };
}

/**
 * Idle-gap boundaries in the unscanned tail: each user message whose time is at least `gapMinutes` after the
 * previous eligible message on the branch (package records written in the background do not break the silence).
 */
export function idleGapBoundaries(
  entries: readonly SessionEntry[],
  pending: readonly SessionEntry[],
  gapMinutes: number,
): readonly MemoryBoundary[] {
  const pendingIds = new Set(pending.map((entry) => entry.id));
  const boundaries: MemoryBoundary[] = [];
  let previous: SessionEntry | undefined;
  for (const entry of entries) {
    if (!isEligibleObservationSourceEntry(entry)) continue;
    if (pendingIds.has(entry.id) && previous && entry.message?.role === "user") {
      const minutes = (Date.parse(entry.timestamp) - Date.parse(previous.timestamp)) / 60_000;
      if (Number.isFinite(minutes) && minutes >= gapMinutes)
        boundaries.push({ reason: "idle_gap", entryId: entry.id, gapMinutes: Math.floor(minutes), at: entry.timestamp });
    }
    previous = entry;
  }
  return boundaries;
}

/**
 * The outcome and task-state boundaries one STM batch produced. A task state is a boundary when its goal, open
 * questions, decisions or next steps changed (its id also hashes the batch's source ids, so it changes every pass).
 */
function recordedBoundaries(
  events: readonly MemoryObservation[],
  records: readonly ObservationalMemoryRecord[],
  previous: MemoryTaskState | undefined,
  batch: readonly SessionEntry[],
): readonly MemoryBoundary[] {
  const boundaries: MemoryBoundary[] = [];
  for (const event of events) {
    const entryId = event.sourceEntryIds.at(-1);
    if (event.kind === "outcome" && entryId)
      boundaries.push({ reason: "outcome", entryId, recordId: event.id, at: event.observedAt ?? event.timestamp });
  }
  let current = previous && taskStateContent(previous);
  for (const record of records) {
    if (record.type !== TASK_STATE_RECORDED || taskStateContent(record.taskState) === current) continue;
    current = taskStateContent(record.taskState);
    const entryId = record.taskState.sourceEntryIds.at(-1);
    const at = batch.find((entry) => entry.id === entryId)?.timestamp ?? new Date().toISOString();
    if (entryId) boundaries.push({ reason: "task_state", entryId, recordId: record.taskState.id, at });
  }
  return boundaries;
}

/** The configured instruction and thinking level a worker call carries, when set. */
function workerPrompt(settings: ResolvedWorkerSettings): { instruction?: string; thinkingLevel?: string } {
  return {
    ...(settings.instruction === undefined ? {} : { instruction: settings.instruction }),
    ...(settings.thinkingLevel === undefined ? {} : { thinkingLevel: settings.thinkingLevel }),
  };
}

/**
 * Bytes one batch of serialized source entries may take: half the worker message budget, so the
 * system prompt, task state, the recent STM index and the worker's own tool turns fit beside it.
 */
export function sourceBudget(maxMessageBytes: number): number {
  return Math.max(256, Math.floor(maxMessageBytes / 2));
}

/** The share of the worker model's input cap one STM source batch may take; the rest holds the prompt and tool turns. */
export const STM_SOURCE_CAP_RATIO = 0.5;

/**
 * Bytes one STM source batch may take: {@link sourceBudget}, and at most half the worker model's input cap (4 bytes a
 * token) when the model declares one (plan 218.3 Task 12). Without it, one tool result larger than the worker's window
 * travelled whole, overflowed the worker on every pass, and coverage never moved, so no compaction could cut.
 */
export async function workerSourceBudget(client: ModelClient, maxMessageBytes: number): Promise<number> {
  const bytes = sourceBudget(maxMessageBytes);
  const model = client.resolve ? await client.resolve().catch(() => client.model) : client.model;
  const cap = resolveModelInputCap(model);
  return cap === undefined ? bytes : Math.max(256, Math.min(bytes, Math.floor(cap * STM_SOURCE_CAP_RATIO * 4)));
}

/**
 * Where an STM batch of several entries closes: about twice the trigger in characters (`triggerTokens` counts
 * `ceil(len / 4)`, so 8 bytes per token is two triggers' worth), and never under 32 KB. A backlog (a failed pass, a pass skipped while
 * another ran) then runs as several trigger-sized passes rather than one large batch, which a model answers with
 * more events per turn than the worker allows (plan 217 Task 6). One entry larger than this still travels whole.
 */
export function stmBatchTargetBytes(triggerTokens: number): number {
  // The floor keeps a small trigger from splitting an ordinary tail into one pass per entry.
  return Math.max(STM_MIN_BATCH_TARGET_BYTES, triggerTokens * 8);
}

/** The smallest STM batch target: about 8k tokens of serialized source. */
export const STM_MIN_BATCH_TARGET_BYTES = 32 * 1024;

function taskStateContent(state: MemoryTaskState): string {
  const { goal, openQuestions = [], decisions = [], nextSteps = [] } = state;
  return JSON.stringify([goal, openQuestions, decisions, nextSteps]);
}

/** A record is JSON by construction (its fields are strings, numbers, and validated observations). */
function asJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

/**
 * Where an unanswered tool round starts in `entries` (an assistant tool call whose results have not all arrived), or
 * `entries.length` when the tail has none.
 */
export function openToolRoundStart(entries: readonly SessionEntry[]): number {
  let at = entries.length - 1;
  while (at >= 0 && !isEligibleObservationSourceEntry(entries[at]!)) at -= 1;
  let results = 0;
  while (at >= 0 && entries[at]!.message?.role === "tool") {
    results += 1;
    at -= 1;
    while (at >= 0 && !isEligibleObservationSourceEntry(entries[at]!)) at -= 1;
  }
  if (at < 0 || !hasToolCalls(entries[at]!)) return entries.length;
  const calls = (entries[at]!.message!.content as readonly { type?: string }[]).filter((block) => block.type === "tool_call").length;
  return results < calls ? at : entries.length;
}

/** Bytes of the current user request a batch without one carries as context. */
export const REQUEST_CONTEXT_BYTES = 1_000;

/**
 * A batch's source text, led by the current user request when the batch holds none (plan 218.3 Task 12): a tool
 * output is recorded for what the task needs from it. The line is context only; STM cites the batch's own entries.
 */
export function withRequestContext(batch: SourceBatch, branch: readonly SessionEntry[], secrets: readonly (string | undefined)[]): string {
  if (batch.entries.some((entry) => entry.message?.role === "user")) return batch.text;
  const first = batch.entries[0];
  const start = first === undefined ? -1 : branch.findIndex((entry) => entry.id === first.id);
  const request =
    start < 0
      ? undefined
      : [...branch.slice(0, start)].reverse().find((entry) => entry.kind === "message" && entry.message?.role === "user");
  if (!request) return batch.text;
  const text = requestText(request, secrets);
  if (!text) return batch.text;
  return `[context, not a source: the current user request, recorded earlier] ${text}\n${batch.text}`;
}

/** A user message's text as request context: without its entry id (the batch's own entries are the ones to cite). */
function requestText(request: SessionEntry, secrets: readonly (string | undefined)[]): string {
  const content = request.message?.content ?? "";
  const raw = typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : "")).join(" ");
  return truncateWorkerText(redactSecrets(raw.trim(), secrets), REQUEST_CONTEXT_BYTES);
}
