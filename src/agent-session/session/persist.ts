/** Finalize/persist phase of runInternal (plan 059). */

import type { PendingToolCall, RunStateBounds, StoredAgentRunState } from "../../agent-run-state.js";
import {
  boundedLoopSnapshot,
  initialAgentRunState,
  parseAgentRunState,
  publicState,
  runStateBounds,
  saveAgentRunState,
} from "../../agent-run-state.js";
import type {
  AgentRunState,
  AgentRunStatus,
  ErrorInfo,
  Message,
  ModelConfig,
  NestedRunRef,
  RunResult,
  SessionEntry,
  Usage,
  UsageRecord,
} from "../../contracts.js";
import { AgentLoopStateError, AgentRunStateError } from "../../contracts.js";
import { redactRunLedgerRecord } from "../../redaction.js";
import { isFlushableRunLedger } from "../../run-ledger.js";
import { ceilingsOf, type RunLimitTracker } from "../../run-limits.js";
import { createMemoryRunStateCell } from "../../run-state-cell.js";
import { createSessionEntry } from "../../session-stores.js";
import { snapshotLoadedSkillBodies } from "../../skill-load.js";
import { createSuspendedRunEntry } from "../../suspended-run.js";
import { isDurableLoop, randomId } from "../helpers.js";
import { isSessionScopedHookId } from "../runtime-registry.js";
import type { RunScope } from "./run-scope.js";
import type { RoundContext, SessionHost } from "./types.js";

/** Definition revision of a kernel suspension; the fingerprint binds to it on resume. */
export const KERNEL_SUSPENSION_REVISION = "kernel-suspension";

export async function persistDurable(session: SessionHost, state: StoredAgentRunState, lastEventSeq?: number): Promise<AgentRunState> {
  return (await persistDurableRaw(session, state, lastEventSeq)).publicValue;
}

/** Like {@link persistDurable}, but also returns the bounded stored state (for the store entry). */
export async function persistDurableRaw(
  session: SessionHost,
  state: StoredAgentRunState,
  lastEventSeq = session.runScope ? session.runScope.nextEventSeq - 1 : state.lastEventSeq,
): Promise<{ readonly state: StoredAgentRunState; readonly publicValue: AgentRunState }> {
  const durable = session.durable;
  if (!durable) throw new AgentRunStateError("Durable run state is not configured");
  const toolNames = session.runScope?.toolNames;
  const withTrace = session.runScope?.traceId !== undefined ? { ...state, traceId: session.runScope.traceId } : state;
  const withSequence = lastEventSeq !== undefined ? { ...withTrace, lastEventSeq } : withTrace;
  const withGrant = toolNames !== undefined ? { ...withSequence, toolNames } : withSequence;
  const persistSessionState = durable.options.persistSessionState === true;
  const bounds = runStateBounds(ceilingsOf(session.agent));
  const sessionState = {
    ...(persistSessionState
      ? {
          loadedSkillNames: session.loadedSkills.list(),
          ...(durable.options.includeSkillBodies
            ? {
                loadedSkillBodies: snapshotLoadedSkillBodies(
                  session.runScope?.skills ?? [],
                  session.loadedSkills,
                  session.restoredSkillBodies.length
                    ? new Map(session.restoredSkillBodies.map((e) => [e.name, e.instructions]))
                    : undefined,
                  { bodyBytes: bounds.skillBodyBytes, totalBytes: bounds.stateBytes },
                ),
              }
            : {}),
        }
      : {}),
  };
  const persisted = Object.keys(sessionState).length > 0 ? { ...withGrant, sessionState } : withGrant;
  const saved = await saveAgentRunState({
    cell: durable.options.cell,
    state: persisted,
    redactor: session.runScope?.redactor,
    maxStateBytes: durable.options.maxStateBytes ?? session.runScope?.limits?.limits.maxRunStateBytes,
    bounds,
  });
  durable.state = saved.state;
  return { state: saved.state, publicValue: publicState(saved.state) };
}

/**
 * The loop state to persist: a `state: "run"` loop's latest `run.checkpoint` value, else a strategy-level
 * `snapshot()`. JSON-normalized and bounded here, at persist time (plan 231 Task 4).
 */
function currentLoopState(session: SessionHost): StoredAgentRunState["loopState"] {
  const loop = session.runScope?.loop;
  if (!loop) return undefined;
  const revision = loop.revision ?? "1";
  if (loop.state === "run") {
    const recorded = session.runScope?.loopCheckpoint;
    return recorded ? boundedLoopSnapshot(loop.name, revision, recorded.value) : undefined;
  }
  return loop.snapshot ? boundedLoopSnapshot(loop.name, revision, loop.snapshot()) : undefined;
}

export async function suspendDurable(
  session: SessionHost,
  input: {
    readonly runId: string;
    readonly model: ModelConfig | undefined;
    readonly limits: RunLimitTracker;
    readonly interruption: import("../../contracts.js").AgentRunInterruption;
    readonly messages?: readonly Message[];
    readonly pending?: StoredAgentRunState["pending"];
    readonly pendingCalls?: readonly PendingToolCall[];
    /** Full replacement when provided; otherwise the recorded nested runs are preserved. */
    readonly nestedRuns?: readonly NestedRunRef[];
  },
): Promise<AgentRunState> {
  const loop = session.runScope?.loop;
  // Suspension needs no store: the `suspended_run` entry below is the durable anchor and carries the
  // whole redacted state. The run gets a private in-memory cell for the bounded, versioned value, and a
  // custom loop must be snapshot/restore capable to suspend.
  if (!session.durable) {
    if (loop && !isDurableLoop(loop)) {
      throw new AgentLoopStateError(
        "ERR_PRISM_LOOP_NOT_DURABLE",
        'Custom LoopStrategy on a suspendable run requires state: "run" or snapshot and restore hooks',
      );
    }
    session.durable = {
      options: { cell: createMemoryRunStateCell(), definitionRevision: KERNEL_SUSPENSION_REVISION, persistSessionState: true },
    };
  }
  const durable = session.durable;
  const loopState = currentLoopState(session);
  const state =
    durable.state ??
    initialAgentRunState({
      agent: session.agent,
      options: durable.options,
      runId: input.runId,
      traceId: session.runScope?.traceId,
      sessionId: session.id,
      leafId: session.currentLeafId,
      model: input.model,
      counters: input.limits.snapshot(),
      deadlineAt: input.limits.deadlineAt,
      status: "suspended",
      interruption: input.interruption,
      messages: input.messages,
      pending: input.pending,
      pendingCalls: input.pendingCalls,
      fallbackAgentId: "agent",
    });
  const sessionLimits = session.sessionLimitsSnapshot();
  const saved = await persistDurableRaw(
    session,
    {
      ...state,
      leafId: session.currentLeafId,
      status: "suspended",
      interruption: input.interruption,
      ...(input.messages ? { input: input.messages } : {}),
      // A resumed run's legacy single `pending` was replayed (run, denied, or staged again into
      // `pendingCalls`); a re-suspension must not carry it forward to run a second time (plan 255 Task 8).
      pending: input.pending,
      ...(input.pendingCalls ? { pendingCalls: input.pendingCalls } : {}),
      nestedRuns: input.nestedRuns ?? state.nestedRuns,
      ...(loopState ? { loopState } : {}),
      counters: input.limits.snapshot(),
      ...trackerState(input.limits),
      ...(sessionLimits ? { sessionLimits } : {}),
    },
    session.runScope?.nextEventSeq ?? state.lastEventSeq,
  );
  // Store-slot anchor (roadmap §2.4 ask path): one self-contained entry so a new process over the
  // same session store can find and resume the suspension with no other read.
  await session.appendEntry(
    createSuspendedRunEntry({
      id: randomId("entry"),
      sessionId: session.id,
      parentId: session.currentLeafId,
      runId: input.runId,
      loop: { name: loop?.name ?? "default", revision: loop?.revision ?? "1", ...(loopState ? { snapshot: loopState.snapshot } : {}) },
      hookIds: session
        .hooks()
        .registrations()
        .filter((registration) => !isSessionScopedHookId(registration.id))
        .map((registration) => registration.id),
      state: saved.state,
    }),
  );
  return saved.publicValue;
}

/** Tracker state beside the counters: the stall window and the tool budgets, each omitted while empty. */
function trackerState(limits: RunLimitTracker): Pick<StoredAgentRunState, "toolRoundDigests" | "toolBudgets"> {
  const { toolRoundDigests, toolBudgetUsage } = limits;
  return {
    ...(toolRoundDigests.length > 0 ? { toolRoundDigests } : {}),
    ...(toolBudgetUsage.length > 0 ? { toolBudgets: toolBudgetUsage } : {}),
  };
}

/**
 * Plan 231 Task 3: one `run_checkpoint` entry after a completed tool round (`AgentConfig.durability: "turn"`).
 * The data is a running `StoredAgentRunState` holding only the run id, counters, wall deadline, tool grant and
 * loop state, saved through `saveAgentRunState` so it is redacted and byte-bounded like a suspension. A write
 * failure throws, which fails the run before its next turn.
 */
export async function writeRunCheckpoint(
  session: SessionHost,
  input: { readonly runId: string; readonly model: ModelConfig | undefined; readonly limits: RunLimitTracker },
): Promise<void> {
  const loopState = currentLoopState(session);
  const options = {
    cell: createMemoryRunStateCell(),
    definitionRevision: session.durable?.options.definitionRevision ?? KERNEL_SUSPENSION_REVISION,
  };
  const base = initialAgentRunState({
    agent: session.agent,
    options,
    runId: input.runId,
    traceId: session.runScope?.traceId,
    sessionId: session.id,
    model: input.model,
    counters: input.limits.snapshot(),
    deadlineAt: input.limits.deadlineAt,
    status: "running",
    fallbackAgentId: "agent",
  });
  const sessionLimits = session.sessionLimitsSnapshot();
  const saved = await saveAgentRunState({
    cell: options.cell,
    state: {
      ...base,
      ...(session.runScope?.toolNames !== undefined ? { toolNames: session.runScope?.toolNames } : {}),
      ...(session.runScope ? { lastEventSeq: session.runScope.nextEventSeq - 1 } : {}),
      ...(loopState ? { loopState } : {}),
      ...trackerState(input.limits),
      ...(sessionLimits ? { sessionLimits } : {}),
    },
    redactor: session.runScope?.redactor,
    maxStateBytes: input.limits.limits.maxRunStateBytes,
    bounds: runStateBounds(ceilingsOf(session.agent)),
  });
  await session.appendEntry(runCheckpointEntry(session.id, session.currentLeafId, saved.state));
}

/** A `run_checkpoint` entry holding a saved (redacted, bounded) running state. */
export function runCheckpointEntry(
  sessionId: string,
  parentId: string | undefined,
  saved: StoredAgentRunState & { readonly version?: number },
): SessionEntry {
  const { version: _version, ...state } = saved;
  return createSessionEntry({
    sessionId,
    parentId,
    runId: state.runId,
    kind: "run_checkpoint",
    data: state as unknown as SessionEntry["data"],
  });
}

/**
 * Plan 241 Task 9: the running checkpoint a resume claims a suspension with, built from the stored suspension
 * state alone (pure): the run id, counters, wall deadline, tool grant, loop state, stall window, tool budgets
 * and session limits, as `writeRunCheckpoint` writes them. The pending calls, input and decisions stay on the suspension.
 */
export function runCheckpointValue(stored: StoredAgentRunState): StoredAgentRunState {
  return {
    schemaVersion: stored.schemaVersion,
    agentId: stored.agentId,
    definitionRevision: stored.definitionRevision,
    fingerprint: stored.fingerprint,
    runId: stored.runId,
    ...(stored.traceId !== undefined ? { traceId: stored.traceId } : {}),
    sessionId: stored.sessionId,
    model: stored.model,
    status: "running",
    counters: stored.counters,
    ...(stored.deadlineAt !== undefined ? { deadlineAt: stored.deadlineAt } : {}),
    ...(stored.toolNames !== undefined ? { toolNames: stored.toolNames } : {}),
    ...(stored.loopState !== undefined ? { loopState: stored.loopState } : {}),
    ...(stored.toolRoundDigests !== undefined ? { toolRoundDigests: stored.toolRoundDigests } : {}),
    ...(stored.toolBudgets !== undefined ? { toolBudgets: stored.toolBudgets } : {}),
    ...(stored.sessionLimits !== undefined ? { sessionLimits: stored.sessionLimits } : {}),
    ...(stored.lastEventSeq !== undefined ? { lastEventSeq: stored.lastEventSeq } : {}),
  };
}

/** Plan 231 Task 3: the checkpoint `session.continue()` restores, read from a `run_checkpoint` entry (fail closed). */
export function parseRunCheckpoint(entry: SessionEntry, bounds?: RunStateBounds): StoredAgentRunState {
  if (entry.kind !== "run_checkpoint") throw new AgentRunStateError("Not a run_checkpoint session entry");
  const state = parseAgentRunState(entry.data, undefined, bounds);
  if (state.runId !== entry.runId || state.status !== "running") throw new AgentRunStateError("Malformed run_checkpoint session entry");
  return state;
}

export async function persistSucceeded(ctx: RoundContext, loopUsage: Usage | undefined): Promise<RunResult> {
  const { session, runId, runUsage } = ctx;
  const usage = runUsage.value() ?? loopUsage;
  if (usage && session.runScope?.ledger) {
    const usageRecord: UsageRecord = {
      id: randomId("usage"),
      sessionId: session.id,
      runId,
      traceId: session.runScope?.traceId,
      scope: "run_total",
      usage,
      recordedAt: new Date().toISOString(),
      ...session.runScope?.ownership,
    };
    await session.runScope?.ledger.appendUsage(redactRunLedgerRecord(usageRecord, session.runScope?.redactor));
  }
  await session.drainLedger();
  // A clean run-end stop keeps the frontier and marks the state continuable — a `turn.before`
  // stop (`hook_stop`) or a `run.end` continuation cap (`hook_limit`). Every other succeeded
  // state drops its loop state and is final.
  const continuableStop = ctx.loopFinishReason === "hook_stop" || ctx.loopFinishReason === "hook_limit" ? ctx.loopFinishReason : undefined;
  const runState = session.durable?.state
    ? await persistDurable(
        session,
        {
          ...session.durable.state,
          status: "succeeded",
          ...(continuableStop ? { stopReason: continuableStop, leafId: session.currentLeafId } : {}),
          pending: undefined,
          pendingCalls: undefined,
          nestedRuns: undefined,
          stickyDecisions: undefined,
          interruption: undefined,
          ...(continuableStop ? {} : { loopState: undefined }),
        },
        session.runScope?.nextEventSeq,
      )
    : undefined;
  const stopReason = ctx.loopFinishReason;
  const result = session.buildRunResult({
    runId,
    traceId: ctx.scope.traceId,
    status: "succeeded",
    usage,
    runState,
    ...(stopReason ? { stopReason } : {}),
    ...(ctx.loopStopDetail ? { stopDetail: ctx.loopStopDetail } : {}),
    ...(ctx.providerOptions?.structuredOutput ? { structuredOutput: ctx.providerOptions.structuredOutput } : {}),
  });
  session.emit({
    type: "run.completed",
    sessionId: session.id,
    runId,
    status: ctx.loopFinishReason ? "stopped" : "completed",
    usage,
    ...(ctx.loopFinishReason ? { stopReason: ctx.loopFinishReason } : {}),
    ...(ctx.loopStopDetail ? { stopDetail: ctx.loopStopDetail } : {}),
    ...("output" in result ? { output: result.output } : {}),
    ...(result.outputError ? { outputError: result.outputError } : {}),
  });
  return result;
}

export async function cleanupRun(input: {
  session: SessionHost;
  scope: RunScope;
  cleanupSignal: () => void;
  model: ModelConfig | undefined;
  startedAt: string;
  runStatus: AgentRunStatus;
  runError: ErrorInfo | undefined;
  /** Clean stop taxonomy for the finish record; only written for a succeeded run (plan 084 Task 2). */
  stopReason?: import("../../contracts.js").AgentFinishReason;
  stopDetail?: string;
}): Promise<void> {
  const { session, scope, cleanupSignal, model, startedAt, runStatus, runError } = input;
  const { id: runId, controller, ledger } = scope;
  // The run no longer holds the session; its redactor, ledger and ownership still serve the records below.
  scope.settling = true;
  try {
    await session.drainLedger();
    if (ledger) {
      const finishRecord = {
        id: runId,
        sessionId: session.id,
        traceId: scope.traceId,
        branchId: session.currentLeafId,
        model,
        ...(model ? { provider: model.provider } : {}),
        idempotencyKey: scope.idempotencyKey,
        status: runStatus,
        startedAt,
        finishedAt: new Date().toISOString(),
        ...(input.runStatus === "succeeded" && input.stopReason ? { stopReason: input.stopReason } : {}),
        ...(input.runStatus === "succeeded" && input.stopDetail ? { stopDetail: input.stopDetail } : {}),
        abortReason: controller.signal.aborted ? String(controller.signal.reason) : undefined,
        error: runError,
        ...(scope.promptVersion ? { promptVersion: scope.promptVersion } : {}),
        ...scope.ownership,
      };
      await ledger.appendRun(redactRunLedgerRecord(finishRecord, scope.redactor));
      if (isFlushableRunLedger(ledger) && ledger.durability === "flush_on_terminal") await ledger.flush();
    }
    // A failed or aborted run's usage counts toward the session budget as much as a succeeded run's,
    // so a store that refuses the record fails the settle for every status (plan 267 Task 6): a
    // dropped record would let a restarted session undercount its budget.
    if (runStatus !== "suspended" && session.hasSessionLimits()) await session.appendSessionLimits(runId);
  } finally {
    scope.limits.dispose();
    // The whole run goes at once. A run that claimed the session while this one settled keeps its own state.
    if (session.runScope === scope) {
      session.runScope = undefined;
      session.sessionLimitsTracker.setRunExceededHandler(undefined);
      if (runStatus !== "suspended") session.durable = undefined;
    }
    cleanupSignal();
    session.closeRunSubscribers();
  }
}
