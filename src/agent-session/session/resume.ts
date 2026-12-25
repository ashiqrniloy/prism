/** Plan 255 Task 12: `resume()` and `continue()` of a session, moved out of `session.ts`. */

import { narrowScope } from "../../agent/sessions.js";
import { pendingDecisionsOf, resolveRunDecisions } from "../../agent-approval.js";
import { restoreRunSessionState } from "../../agent-run-restore.js";
import type { StoredAgentRunState } from "../../agent-run-state.js";
import { agentFingerprint, runStateBounds, saveAgentRunState } from "../../agent-run-state.js";
import type {
  AgentEvent,
  Decision,
  OwnershipScope,
  PendingDecision,
  ResolvedRunOptions,
  RunOptions,
  RunResult,
  SessionEntry,
  SubscribeOptions,
} from "../../contracts.js";
import { AgentDecisionError, AgentRunStateError, SessionContinueError, SessionNotFoundError } from "../../contracts.js";
import { resolveRunOptions } from "../../models/ref.js";
import { ceilingsOf } from "../../run-limits.js";
import { createMemoryRunStateCell, type DurableRunStateOptions } from "../../run-state-cell.js";
import { entriesInScope } from "../../session-stores.js";
import { pendingSuspensionOf } from "../../suspended-run.js";
import { ignore } from "../../util/ignore.js";
import { assertRunOptionsShape } from "../config-shape.js";
import { continuationCheckpoint, owesModelTurn } from "../continue.js";
import { randomId, throwIfAbortedSignal } from "../helpers.js";
import type { RuntimeAgentSession } from "../session.js";
import { assertRunCanStart } from "./assemble.js";
import { runCheckpointEntry, runCheckpointValue } from "./persist.js";
import { asSessionHost } from "./types.js";

/**
 * Kernel-internal resume core, shared by `session.resume` (the store-slot `suspended_run` entry is
 * the only durable anchor): re-enters the run loop for a suspended run's stored state. Announces the
 * settled batch with `decision.resolved` first, keyed by the tool call id the pending decision
 * named (never the arguments, which a decision may have modified).
 */
export async function continueSuspendedRun(
  session: RuntimeAgentSession,
  state: StoredAgentRunState,
  runState: DurableRunStateOptions,
  ownership?: OwnershipScope,
  signal?: AbortSignal,
  decisions?: ReadonlyMap<string, Decision>,
  runOptions: ResolvedRunOptions = {},
  /** The suspension's pending decisions: the claimed state no longer carries them. */
  pending?: readonly PendingDecision[],
): Promise<RunResult> {
  session.pendingSuspendedRun = undefined;
  const pendingByApproval = new Map((pending ?? pendingDecisionsOf(state) ?? []).map((entry) => [entry.approvalId, entry]));
  // An allow on a held call checks again and approves nothing, so it is not announced.
  const announced = [...(decisions?.values() ?? [])].filter(
    ({ approvalId, outcome }) => !outcome.startsWith("allow") || pendingByApproval.get(approvalId)?.heldBy === undefined,
  );
  if (announced.length > 0) {
    const principal = runOptions.principal ?? session.agent.config.principal;
    session.pendingRunAnnouncement = {
      runId: state.runId,
      event: {
        type: "decision.resolved",
        sessionId: session.id,
        runId: state.runId,
        decisions: announced.map((decision) => ({
          toolCallId: pendingByApproval.get(decision.approvalId)?.toolCallId ?? decision.approvalId,
          outcome: decision.outcome.startsWith("allow") ? ("allow" as const) : ("deny" as const),
        })),
        via: "resume",
        ...(principal !== undefined ? { principal } : {}),
      },
    };
  } else {
    session.pendingRunAnnouncement = undefined;
  }
  return session.runInternal(state.input ?? [], { ...runOptions, ownership, signal }, state.runId, {
    options: runState,
    state,
    decisions,
  });
}

export async function* resume(
  session: RuntimeAgentSession,
  decisions: readonly Decision[],
  options: RunOptions & SubscribeOptions = {},
): AsyncGenerator<AgentEvent> {
  session.assertOpen();
  assertRunOptionsShape(options, true);
  // `acrossRuns` has no effect here: session subscriber is the resume's own.
  const { maxQueuedEvents, overflow, acrossRuns: _acrossRuns, ...rawRunOptions } = options;
  // An already-aborted caller never claims: fail closed before the first read or write.
  throwIfAbortedSignal(rawRunOptions.signal);
  const runOptions = resolveRunOptions(rawRunOptions);
  // Everything that can reject (no suspension, bad or incomplete decisions, drift, a stale claim)
  // happens here, before a subscriber exists or a single event is emitted.
  const prepared = await prepareResume(session, decisions, runOptions);
  const subscriber = session.createSubscriber({ maxQueuedEvents, overflow });
  let settled = false;
  const runPromise = session
    .continueSuspendedRun(
      prepared.state,
      prepared.runState,
      runOptions.ownership,
      runOptions.signal,
      prepared.decisions,
      runOptions,
      prepared.pending,
    )
    .finally(() => {
      // A resumed run that failed before its claim gives the session back.
      if (session.runReservation === prepared.state.runId) session.runReservation = undefined;
      settled = true;
      subscriber.close();
    });
  try {
    for await (const event of subscriber) {
      if ("runId" in event && typeof event.runId === "string" && event.runId !== prepared.state.runId) continue;
      yield event;
    }
    await runPromise;
  } finally {
    subscriber.close();
    if (subscriber.overflowed) {
      // Plan 228 Task 3: an overflow is the consumer falling behind, not stopping. The iterator throws
      // `SubscriberOverflowError` and the run settles on its own (its messages and ledger are stored).
      void runPromise.catch(ignore("an overflowed run settles on its own; the iterator already threw the overflow"));
    } else if (!settled) {
      session.abort(new Error("resume stream consumer closed"));
      await runPromise.catch(ignore("the consumer closed the stream and aborted the run; its failure is expected"));
    }
  }
}

/**
 * Read session session's pending suspension from its branch and turn the host's decisions into a claimed,
 * resumable run. The claim lives in a private in-memory cell seeded from the stored state, because
 * the store slot's `suspended_run` entry is the durable anchor (plan 168 Task 5).
 */
export async function prepareResume(
  session: RuntimeAgentSession,
  decisions: readonly Decision[],
  runOptions: ResolvedRunOptions,
): Promise<{
  readonly state: StoredAgentRunState;
  readonly runState: DurableRunStateOptions;
  readonly decisions: ReadonlyMap<string, Decision>;
  readonly pending: readonly PendingDecision[];
}> {
  // Plan 241 Task 9: a second resume on session handle is refused before its first await; across handles the
  // durable claim below decides.
  if (session.resumeClaiming) throw new AgentDecisionError("ERR_PRISM_DECISION_STALE", "suspension already claimed by another resume");
  // Plan 255 Task 6: reserve the session before the first await, so no run claims it while the suspension is read.
  if (session.hasActiveRun()) throw new Error("Agent session already has an active run");
  const reservation = randomId("resume");
  session.resumeClaiming = true;
  session.runReservation = reservation;
  try {
    const prepared = await claimSuspension(session, decisions, runOptions);
    // Held under the run's id until `executeRun` claims the session (or the run fails first).
    session.runReservation = prepared.state.runId;
    return prepared;
  } catch (error) {
    if (session.runReservation === reservation) session.runReservation = undefined;
    throw error;
  } finally {
    session.resumeClaiming = false;
  }
}

/**
 * The state to resume with: its wall deadline moved by the time the run was suspended, so `maxWallTimeMs`
 * counts run time and not the wait for a decision. The time that was left at suspension stays the time left.
 */
function withoutWaitTime(state: StoredAgentRunState, branch: readonly SessionEntry[]): StoredAgentRunState {
  if (state.deadlineAt === undefined) return state;
  // The pending suspension is the branch's newest `suspended_run` entry (`pendingSuspensionOf`).
  const suspendedAt = branch.filter((entry) => entry.kind === "suspended_run").at(-1)?.timestamp;
  const left = Date.parse(state.deadlineAt) - Date.parse(suspendedAt ?? "");
  if (!Number.isFinite(left)) return state;
  return { ...state, deadlineAt: new Date(Date.now() + Math.max(0, left)).toISOString() };
}

export async function claimSuspension(
  session: RuntimeAgentSession,
  decisions: readonly Decision[],
  runOptions: ResolvedRunOptions,
): Promise<{
  readonly state: StoredAgentRunState;
  readonly runState: DurableRunStateOptions;
  readonly decisions: ReadonlyMap<string, Decision>;
  readonly pending: readonly PendingDecision[];
}> {
  await session.ready();
  session.checkSessionLimitsForStart();
  const branch = await session.entries();
  // Plan 177 Task 4: fail closed before `decision.resolved` when the branch is outside the run's scope.
  const scope = narrowScope(session.scope, runOptions.ownership, "Run");
  if (scope && !entriesInScope(branch, scope)) throw new SessionNotFoundError(session.id);
  const suspension = pendingSuspensionOf(branch, runStateBounds(ceilingsOf(session.agent)));
  if (!suspension) throw new AgentDecisionError("ERR_PRISM_DECISION_STALE", "Session has no suspended run to resume");
  const stored = suspension.state;
  const resolved = await resolveRunDecisions({
    agent: session.agent,
    state: stored,
    decisions,
    signal: runOptions.signal,
  });
  if (resolved.remaining.length > 0) {
    throw new AgentDecisionError(
      "ERR_PRISM_DECISION_INVALID",
      `Missing decisions for ${resolved.remaining.length} pending approval request(s)`,
    );
  }
  // Fail closed on drift before the claim touches anything: the hook-id set, tools, model, loop and revision.
  if (stored.fingerprint !== agentFingerprint(session.agent, stored.definitionRevision)) {
    throw new AgentRunStateError("Agent definition revision or fingerprint mismatch on resume");
  }
  const runState: DurableRunStateOptions = {
    cell: createMemoryRunStateCell(),
    definitionRevision: stored.definitionRevision,
    persistSessionState: true,
  };
  // Plan 255 Task 6: every refusal the resumed run could raise (`startRun`, then `executeRun`) is checked here, after
  // the last await and before the claim entry and the restore, so a refused resume leaves the session as it was.
  session.assertRunStartable(runOptions);
  assertRunCanStart(asSessionHost(session), runOptions, session.runReservation ?? stored.runId, { options: runState, state: stored });
  // The durable claim (plan 241 Task 9): a running checkpoint for the suspended run's id, appended at the tip
  // the suspension was read from. After it, `pendingSuspensionOf` finds nothing, so the suspension resumes once.
  const bounds = runStateBounds(ceilingsOf(session.agent));
  const resumable = withoutWaitTime(stored, branch);
  const checkpoint = await saveAgentRunState({
    cell: createMemoryRunStateCell(),
    state: runCheckpointValue(resumable),
    bounds,
  });
  // Stamped with the run's scope, as the resumed run's own appends are, so its scope check still holds.
  const claim = runCheckpointEntry(session.id, session.currentLeafId, checkpoint.state);
  const stamp = ownershipStamp(scope);
  await session.appendClaim(stamp ? { ...claim, metadata: { ...claim.metadata, ...stamp } } : claim, runOptions.signal);
  restoreRunSessionState(session, stored, { persistSessionState: true, includeSkillBodies: true });
  const { version: _version, ...unversioned } = resumable;
  const claimed = await saveAgentRunState({
    cell: runState.cell,
    state: { ...unversioned, status: "running", interruption: undefined, stickyDecisions: resolved.stickyDecisions },
  });
  return { state: claimed.state, runState, decisions: resolved.decisionsById, pending: pendingDecisionsOf(stored) ?? [] };
}

/**
 * Plan 231 Task 2: a run with no new input on a branch that stopped partway. The precondition reads the
 * branch tail after the scope check; the tip's unanswered calls are settled inside the run.
 */
export async function continueSession(session: RuntimeAgentSession, options: RunOptions = {}): Promise<RunResult> {
  session.assertOpen();
  assertRunOptionsShape(options);
  const resolved = resolveRunOptions(options);
  await session.ready();
  session.checkSessionLimitsForStart();
  const scope = narrowScope(session.scope, resolved.ownership, "Run");
  const snapshot = await session.snapshot();
  if (scope && !entriesInScope(snapshot.entries, scope)) throw new SessionNotFoundError(session.id);
  if (pendingSuspensionOf(snapshot.entries, runStateBounds(ceilingsOf(session.agent)))) {
    throw new AgentDecisionError("ERR_PRISM_DECISION_STALE", "Session has a pending suspension; use resume with decisions");
  }
  if (!owesModelTurn(snapshot.messages)) throw new SessionContinueError(session.id);
  // Plan 231 Task 3: with turn checkpoints, the interrupted run continues under its own id, counters and deadline.
  const checkpoint =
    session.agent.config.durability === "turn"
      ? continuationCheckpoint(snapshot.entries, session.id, runStateBounds(ceilingsOf(session.agent)))
      : undefined;
  if (!checkpoint) return session.runInternal([], resolved, randomId("run"), undefined, true);
  if (checkpoint.fingerprint !== agentFingerprint(session.agent, checkpoint.definitionRevision)) {
    throw new AgentRunStateError("Agent definition revision or fingerprint mismatch on continue");
  }
  const runState: DurableRunStateOptions = { cell: createMemoryRunStateCell(), definitionRevision: checkpoint.definitionRevision };
  const { version: _version, ...unversioned } = checkpoint;
  const claimed = await saveAgentRunState({ cell: runState.cell, state: unversioned });
  return session.runInternal([], resolved, checkpoint.runId, { options: runState, state: claimed.state }, true);
}

export async function* continueStream(
  session: RuntimeAgentSession,
  options: RunOptions & SubscribeOptions = {},
): AsyncGenerator<AgentEvent> {
  session.assertOpen();
  assertRunOptionsShape(options, true);
  yield* session.ownedStream(options, (runOptions) => session.continue(runOptions));
}

/** The owner keys a scope stamps on an entry (`appendNow` does the same for a run's appends). */
function ownershipStamp(scope: OwnershipScope | undefined): Record<string, string> | undefined {
  const stamp: Record<string, string> = {};
  for (const key of ["tenantId", "accountId", "userId"] as const) {
    const value = scope?.[key];
    if (typeof value === "string") stamp[key] = value;
  }
  return Object.keys(stamp).length > 0 ? stamp : undefined;
}
