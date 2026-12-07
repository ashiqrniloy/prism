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
import { type ResolvedMemorySystemConfig, type ResolvedWorkerSettings, resolveModelInputCap } from "./config.js";
import {
  eligibleObservationSources,
  eligibleObservationTokenCount,
  isEligibleObservationSourceEntry,
  unscannedEntries,
} from "./coverage-helpers.js";
import { activeObservations, boundaryKey, type ObservationalMemoryRecord } from "./ledger.js";
import type { EpisodeScope } from "./scope.js";
import { hasToolCalls, type SourceBatch, serializeSourceBatches } from "./serialize.js";
import { ledgerOf, type ObservationalMemoryState } from "./state.js";

import {
  BOUNDARY_RECORDED,
  type BoundaryRecordedData,
  EPISODE_ENDED,
  type EpisodeEndedData,
  type MemoryBoundary,
  type MemoryObservation,
  type MemoryReleaseReason,
  type MemoryTaskState,
  OBSERVATIONS_DROPPED,
  OBSERVATIONS_RECORDED,
  REHEARSAL_RECORDED,
  type RehearsalReport,
  type RehearsalTrigger,
  TASK_STATE_RECORDED,
} from "./types.js";
import {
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
}

export interface ObservationalFlush {
  flush(session: SessionContext, options?: ObservationalFlushOptions): Promise<ObservationalFlushResult>;
  /**
   * One Rehearsal pass now, after any pass in flight. `episodeEnd` first has STM cover the whole unscanned tail, then
   * records `memory.session.episode.ended` after the pass.
   */
  rehearse(session: SessionContext, options: RehearseOptions): Promise<RehearsalReport>;
  status(sessionId: string): ObservationalFlushStatus;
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
}

export function createObservationalFlush(deps: ObservationalFlushDeps): ObservationalFlush {
  const statuses = new Map<string, ObservationalFlushStatus>();
  /** The flush in flight per session, so a cover-through pass can wait for it. */
  const running = new Map<string, Promise<unknown>>();
  /** Sessions whose flush was requested while a pass was in flight. */
  const requested = new Set<string>();
  const limits = resolveMemoryWorkerLimits(deps.config.worker);
  const set = (sessionId: string, next: ObservationalFlushStatus): void => {
    statuses.set(sessionId, next);
  };
  return {
    status: (sessionId) => statuses.get(sessionId) ?? { inFlight: false },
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
      let result = await pass(session, deps, limits, options);
      // Requests that arrived during the pass run as follow-up passes, bounded so a session that keeps writing
      // cannot hold the flush forever (its next turn requests again). A cover-through pass leaves them to the next flush.
      for (let rerun = 0; !cover && rerun < MAX_FOLLOW_UP_PASSES && requested.has(session.id) && !options.signal?.aborted; rerun += 1) {
        requested.delete(session.id);
        result = sumFlushResults(result, await pass(session, deps, limits, options));
      }
      if (!cover) requested.delete(session.id);
      set(session.id, { inFlight: false });
      deps.onStatus(session, { inFlight: false });
      return result;
    } catch (error) {
      const lastError = truncateWorkerText(
        error instanceof Error ? error.message : "Observational memory pass failed",
        limits.maxErrorBytes,
      );
      if (!cover) requested.delete(session.id);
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
  return {
    observations: a.observations + b.observations,
    dropped: a.dropped + b.dropped,
    ...(boundaries ? { boundaries } : {}),
    ...(rehearsal ? { rehearsal } : {}),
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

    // The backstop (plan 219 Task 2): a mid-episode Rehearsal pass once the active STM surface reaches the trigger.
    const active = activeObservations(ledgerOf(deps.log.entries(session)));
    const activeTokens = active.reduce((sum, item) => sum + item.tokenCount, 0);
    let rehearsal: RehearsalReport | undefined;
    if (config.rehearsal.enabled && activeTokens >= config.rehearsal.triggerTokens) {
      rehearsal = await rehearsalPass(session, deps, limits, "backstop", false, options.signal);
      dropped = rehearsal.released;
    }

    return { observations, dropped, ...(boundaries ? { boundaries } : {}), ...(rehearsal ? { rehearsal } : {}) };
  }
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
  // The request's text only, without its entry id: the batch's own entries are the ones to cite.
  const content = request.message!.content;
  const raw = typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : "")).join(" ");
  const text = truncateWorkerText(redactSecrets(raw.trim(), secrets), REQUEST_CONTEXT_BYTES);
  if (!text) return batch.text;
  return `[context, not a source: the current user request, recorded earlier] ${text}\n${batch.text}`;
}
