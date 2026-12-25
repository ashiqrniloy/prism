/** node-execution (0.2.5 plan 025 Task 1 split). Moved verbatim from run.ts; public surface unchanged behind the barrel. */

import type { Session } from "@arnilo/prism";
import { errorMessage, ignore } from "@arnilo/prism/util";
import {
  isSiblingFailedError,
  nodeTimeoutError,
  siblingFailedError,
  suspendTimeoutError,
  WORKFLOW_CANCELLED_CODE,
  WORKFLOW_SUSPEND_TIMEOUT_CODE,
  WorkflowAbortError,
  WorkflowCheckpointError,
  WorkflowLoopLimitError,
  WorkflowRuntimeError,
} from "../errors.js";
import {
  DEFAULT_MAX_NESTED_DEPTH,
  DEFAULT_MAX_RETRY_BACKOFF_MS,
  DEFAULT_RETRY_BACKOFF_STEP_MS,
  validateWorkflowLimit,
  WORKFLOW_LOOP_ITERATION_SCHEMA_VERSION,
} from "../limits.js";
import { executeAgentNode } from "../nodes/agent-node.js";
import { DEFAULT_MAX_PROFILE_BACKOFF_MS, FIRST_BACKOFF_MS, isProfileBusy, runFanOutPool } from "../nodes/fan-out.js";
import { executeGate, executeHumanGate, type GraphLinks, gatePassTargets } from "../nodes/gate.js";
import { executeSpeculateNode, isSpeculate } from "../nodes/speculate.js";
import { createScopedState } from "../scoped.js";
import type {
  FanOutItemNode,
  GateNodeOutput,
  RunWorkflowOptions,
  WorkflowCheckpointRecord,
  WorkflowDefinition,
  WorkflowEventInput,
  WorkflowLoopIterationRecord,
  WorkflowLoopNodeContext,
  WorkflowNodeContext,
  WorkflowNodeDefinition,
  WorkflowResumeRequest,
  WorkflowRunResult,
  WorkflowSuspension,
  WorkflowSuspensionDescriptor,
  WorkflowTransitionChannel,
} from "../types.js";
import {
  boundNodeOutput,
  changedItemRunId,
  childRunId as childRunIdFor,
  combineSignals,
  errorCode,
  isAbortError,
  type MeasuredNodeOutput,
  measureNodeOutput,
  nodeIdempotency,
  nowIso,
  redactValue,
  sleep,
  workflowLoopIterationId,
} from "../util.js";
import {
  cacheNodeLastOutput,
  cacheNodeOutput,
  cloneState,
  fitsWithUndoMarks,
  isCheckpointFailure,
  isWorkflowSuspension,
  persistCheckpoint,
  projectCheckpointBytes,
  resolveMaxCheckpointBytes,
  syncNodeCheckpoint,
} from "./checkpoint.js";
import { ERROR_TOO_LARGE, endLiveRun, recordCompletion } from "./compensation.js";
import { CHECKPOINT_BOUNDS_CODE, createFanOutItems, itemConcurrency } from "./fan-out-items.js";
import type { RuntimeNodeState, SchedulerState } from "./main.js";
import { deadlineChecked, hasDoneLoopVisit, resolveMaxFanOut, resumeWorkflow, startRun, suspend } from "./main.js";
import { runScratchpad } from "./scratchpad.js";
import { applyConditionalSkip, applyRouteSkip, releaseSuccessors } from "./skip.js";
import { clearOwnedSuspensions, readSuspensions, SUSPENSION_PATH_SEPARATOR, suspensionOwner } from "./suspensions.js";
import { applyWorkflowStateDelta, updateWorkflowState } from "./validation.js";

/** Child-run metadata: the hash of the fan-out item the child ran for. */
const ITEM_KEY_METADATA = "parentItemKey";

interface NodeExecutionResult {
  output: unknown;
  outputPart?: MeasuredNodeOutput;
  sessionId?: string;
  leafId?: string;
  runId?: string;
  /** A nested run's pending suspensions, ids relative to that run. */
  childSuspensions?: readonly WorkflowSuspensionDescriptor[];
}

export async function runNode(
  state: SchedulerState,
  nodeId: string,
  options: RunWorkflowOptions,
  bus: WorkflowTransitionChannel,
  emit: (event: WorkflowEventInput) => Promise<void>,
  activeSessions: Map<string, Session>,
): Promise<void> {
  const node = state.workflow.nodes[nodeId]!;
  const nodeState = state.nodes.get(nodeId)!;
  hydrateLoopIterations(state, nodeId, node, nodeState, options);
  const isSupersteps = state.workflow.execution === "supersteps";
  const iteration = isSupersteps ? (nodeState.iteration ?? 0) : undefined;
  nodeState.status = "running";
  nodeState.attempt = 1;
  await emit({
    type: "node_started",
    workflowId: state.workflow.id,
    runId: state.runId,
    nodeId,
    ...(iteration !== undefined ? { iteration } : {}),
    timestamp: nowIso(),
  });
  // A superstep wave checkpoints at its barrier, so a node that must not rerun records its start first.
  if (!isSupersteps || nodeIdempotency(node) === "fail") {
    await persistCheckpoint(state, options, emit);
  }

  const retries = node.retries ?? 0;
  let attempt = 0;
  let lastError: unknown;

  while (attempt <= retries) {
    attempt += 1;
    nodeState.attempt = attempt;
    nodeState.stateVersionBefore ??= state.stateVersion;
    nodeState.currentIterationStateVersionBefore = state.stateVersion;
    let result: NodeExecutionResult;
    try {
      result = await executeNodeAttempt(state, nodeId, node, nodeState, attempt, options, bus, emit, activeSessions);
    } catch (error) {
      if (isCheckpointFailure(error)) throw error;
      lastError = error;
      await handleAttemptFailure(state, nodeId, node, nodeState, error, attempt, retries, options, emit, activeSessions);
      continue;
    }

    if (isWorkflowSuspension(result.output)) {
      await suspendNode(state, nodeId, nodeState, result.output, result.childSuspensions, options, emit);
      return;
    }
    await settleNodeOutput(state, nodeId, result, options, emit, activeSessions);
    return;
  }

  throw lastError instanceof Error ? lastError : new WorkflowRuntimeError(errorMessage(lastError));
}

function hydrateLoopIterations(
  state: SchedulerState,
  nodeId: string,
  node: WorkflowNodeDefinition,
  nodeState: RuntimeNodeState,
  options: RunWorkflowOptions,
): void {
  if (node.kind !== "loop" || !nodeState.iteration || nodeState.iterations) return;
  nodeState.iterations = Array.from({ length: nodeState.iteration }, (_, iteration) => ({
    schemaVersion: WORKFLOW_LOOP_ITERATION_SCHEMA_VERSION,
    iteration,
    iterationId: workflowLoopIterationId(state.workflow.id, state.runId, nodeId, iteration, options.ownership?.tenantId),
    done: false,
    ...(iteration === nodeState.iteration! - 1 && nodeState.lastOutput !== undefined ? { output: nodeState.lastOutput } : {}),
  }));
}

async function executeNodeAttempt(
  state: SchedulerState,
  nodeId: string,
  node: WorkflowNodeDefinition,
  nodeState: RuntimeNodeState,
  attempt: number,
  options: RunWorkflowOptions,
  bus: WorkflowTransitionChannel,
  emit: (event: WorkflowEventInput) => Promise<void>,
  activeSessions: Map<string, Session>,
): Promise<NodeExecutionResult> {
  if (options.signal?.aborted) throw new WorkflowAbortError();
  if (state.runAbort.signal.aborted) {
    throw state.runAbort.signal.reason instanceof Error ? state.runAbort.signal.reason : new WorkflowAbortError();
  }

  // A human gate's `timeoutMs` is the person's deadline, which the gate itself applies.
  const timeoutMs = node.kind === "human_gate" ? undefined : node.timeoutMs;
  const timeoutAbort = timeoutMs !== undefined ? new AbortController() : undefined;
  const signal = combineSignals([options.signal, state.runAbort.signal, timeoutAbort?.signal]);
  const ctx = createContext(state, nodeId, options, signal);
  // A human gate turns the timeout into a gate result, and a nested run applies it inside the child.
  if (ctx.resume?.timedOut && state.resume?.timedOut !== "pass" && node.kind !== "human_gate" && node.kind !== "workflow") {
    throw suspendTimeoutError(nodeId);
  }
  const onLoopStart = node.kind === "loop" ? createLoopIterationStart(state, nodeId, emit) : undefined;
  const onLoopFinish = node.kind === "loop" ? createLoopIterationFinish(state, nodeId, nodeState, options, emit) : undefined;

  const runAttempt = () =>
    paced(state, nodeId, node, signal, () =>
      executeNode(
        node,
        ctx,
        state,
        options,
        bus,
        activeSessions,
        onLoopStart,
        onLoopFinish,
        // The child session and worktree are durable before the agent runs, so a kill can reopen them.
        async () => persistCheckpoint(state, options, emit),
        // Without the run signal: an abort must not turn a queued item write into a checkpoint failure.
        async () => persistCheckpoint(state, { ...options, signal: undefined }, emit),
      ),
    );

  if (timeoutMs !== undefined && timeoutAbort) {
    return raceAttemptTimeout(runAttempt, {
      nodeId,
      attempt,
      timeoutMs,
      timeoutAbort,
      state,
      options,
      activeSessions,
    });
  }
  return runAttempt();
}

function createLoopIterationStart(
  state: SchedulerState,
  nodeId: string,
  emit: (event: WorkflowEventInput) => Promise<void>,
): (iteration: number, iterationId: string) => Promise<void> {
  return async (iteration, iterationId) =>
    emit({
      type: "node_iteration_started",
      workflowId: state.workflow.id,
      runId: state.runId,
      nodeId,
      iteration,
      iterationId,
      timestamp: nowIso(),
    });
}

function createLoopIterationFinish(
  state: SchedulerState,
  nodeId: string,
  nodeState: RuntimeNodeState,
  options: RunWorkflowOptions,
  emit: (event: WorkflowEventInput) => Promise<void>,
): (iteration: number, iterationId: string, outputPart: MeasuredNodeOutput, done: boolean) => Promise<void> {
  return async (iteration, iterationId, outputPart, done) => {
    const output = outputPart.value;
    const previousIteration = nodeState.iteration;
    const previousOutput = nodeState.lastOutput;
    const previousIterations = nodeState.iterations;
    const previousLastPart = state.parts.lastOutputs.get(nodeId);
    const iterations = previousIterations ?? [];
    const nextRecord: WorkflowLoopIterationRecord = {
      schemaVersion: WORKFLOW_LOOP_ITERATION_SCHEMA_VERSION,
      iteration,
      iterationId,
      done,
      ...(output === undefined ? {} : { output }),
    };
    if (options.checkpoints) {
      const maxBytes = resolveMaxCheckpointBytes(state, options);
      const projected = projectCheckpointBytes(state, nodeId, outputPart, {}, options, { loopIteration: nextRecord });
      if (projected > maxBytes) {
        throw new WorkflowRuntimeError(
          `checkpoint would exceed maxCheckpointBytes (${projected} > ${maxBytes})`,
          "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS",
        );
      }
    }
    nodeState.iterations = iterations;
    iterations.push(nextRecord);
    nodeState.iteration = iteration + 1;
    nodeState.lastOutput = output;
    cacheNodeLastOutput(state, nodeId, outputPart.omitted ? undefined : outputPart);
    const { compensation } = state;
    const completion = recordCompletion(state, nodeId, iteration);
    try {
      await persistCheckpoint(state, options, emit);
    } catch (error) {
      iterations.pop();
      state.completions = state.completions.filter((entry) => entry !== completion);
      if (compensation?.done) state.compensation = compensation;
      nodeState.iteration = previousIteration;
      nodeState.lastOutput = previousOutput;
      nodeState.iterations = previousIterations;
      cacheNodeLastOutput(state, nodeId, previousLastPart);
      throw error;
    }
    await state.undo?.again();
    await emit({
      type: "node_iteration_finished",
      workflowId: state.workflow.id,
      runId: state.runId,
      nodeId,
      iteration,
      iterationId,
      done,
      ...(output === undefined ? {} : { output }),
      timestamp: nowIso(),
    });
  };
}

async function abortNode(
  state: SchedulerState,
  nodeId: string,
  nodeState: RuntimeNodeState,
  error: unknown,
  emit: (event: WorkflowEventInput) => Promise<void>,
): Promise<void> {
  nodeState.status = "aborted";
  nodeState.error = { message: errorMessage(error), code: errorCode(error) };
  await emit({
    type: "node_failed",
    workflowId: state.workflow.id,
    runId: state.runId,
    nodeId,
    error: nodeState.error,
    timestamp: nowIso(),
  });
}

async function handleAttemptFailure(
  state: SchedulerState,
  nodeId: string,
  node: WorkflowNodeDefinition,
  nodeState: RuntimeNodeState,
  error: unknown,
  attempt: number,
  retries: number,
  options: RunWorkflowOptions,
  emit: (event: WorkflowEventInput) => Promise<void>,
  activeSessions: Map<string, Session>,
): Promise<void> {
  activeSessions.delete(nodeId);
  if (state.status === "cancelled") {
    await abortNode(state, nodeId, nodeState, error, emit);
    throw error;
  }
  const siblingReason = isSiblingFailedError(state.runAbort.signal.reason) ? state.runAbort.signal.reason : undefined;
  const stoppedBySibling =
    !options.signal?.aborted && (isSiblingFailedError(error) || (siblingReason !== undefined && isAbortError(error)));
  if (stoppedBySibling) {
    const abortErr = isSiblingFailedError(error) ? error : siblingReason!;
    await abortNode(state, nodeId, nodeState, abortErr, emit);
    throw abortErr;
  }
  if (isAbortError(error) || options.signal?.aborted) {
    await abortNode(state, nodeId, nodeState, error, emit);
    state.status = "aborted";
    throw error;
  }
  const isFinal =
    error instanceof WorkflowRuntimeError && (error.code === CHECKPOINT_BOUNDS_CODE || error.code === WORKFLOW_SUSPEND_TIMEOUT_CODE);
  if (attempt <= retries && !isFinal && !state.runAbort.signal.aborted) {
    await waitForRetryBackoff(state, nodeId, node, nodeState, attempt, options, emit);
    return;
  }
  await failNode(state, nodeId, error, options, emit);
}

function retryDelayMs(node: WorkflowNodeDefinition, attempt: number): number {
  const stepMs = node.retryBackoff?.stepMs ?? DEFAULT_RETRY_BACKOFF_STEP_MS;
  return Math.min(node.retryBackoff?.maxMs ?? DEFAULT_MAX_RETRY_BACKOFF_MS, stepMs * attempt);
}

async function waitForRetryBackoff(
  state: SchedulerState,
  nodeId: string,
  node: WorkflowNodeDefinition,
  nodeState: RuntimeNodeState,
  attempt: number,
  options: RunWorkflowOptions,
  emit: (event: WorkflowEventInput) => Promise<void>,
): Promise<void> {
  try {
    await sleep(retryDelayMs(node, attempt), combineSignals([options.signal, state.runAbort.signal]));
  } catch (sleepError) {
    const siblingAfterSleep = isSiblingFailedError(state.runAbort.signal.reason) ? state.runAbort.signal.reason : undefined;
    const abortErr = !options.signal?.aborted && siblingAfterSleep ? siblingAfterSleep : sleepError;
    await abortNode(state, nodeId, nodeState, abortErr, emit);
    if (state.status !== "cancelled" && (options.signal?.aborted || !siblingAfterSleep)) state.status = "aborted";
    throw abortErr;
  }
}

async function suspendNode(
  state: SchedulerState,
  nodeId: string,
  nodeState: RuntimeNodeState,
  suspension: WorkflowSuspension,
  childSuspensions: readonly WorkflowSuspensionDescriptor[] | undefined,
  options: RunWorkflowOptions,
  emit: (event: WorkflowEventInput) => Promise<void>,
): Promise<void> {
  if (!options.checkpoints) {
    throw new WorkflowRuntimeError("Durable workflow suspension requires checkpoints", "ERR_PRISM_WORKFLOW_SUSPEND");
  }
  const requestedAt = nowIso();
  const bound = (data: unknown) =>
    data === undefined
      ? undefined
      : boundNodeOutput(data, { maxNodeOutputBytes: state.workflow.limits?.maxNodeOutputBytes, redactor: options.redactor });
  // A nested run's own suspensions surface one by one, under `<node>/<child id>`; any other node holds one.
  const descriptors: WorkflowSuspensionDescriptor[] = childSuspensions?.length
    ? childSuspensions.map((child) => ({
        ...child,
        nodeId: `${nodeId}${SUSPENSION_PATH_SEPARATOR}${child.nodeId}`,
        data: bound(child.data),
      }))
    : [
        {
          nodeId,
          reason: suspension.reason,
          data: bound(suspension.data),
          resumeSchema: suspension.resumeSchema,
          requestedAt,
          ...suspensionDeadline(suspension, options),
        },
      ];
  // A suspended node blocks only its own successors: the run keeps scheduling every other ready node and
  // becomes "suspended" only when nothing else can run.
  nodeState.status = "suspended";
  nodeState.error = undefined;
  clearOwnedSuspensions(state.workflow, state.suspensions, nodeId);
  consumeResume(state, nodeId);
  for (const descriptor of descriptors) state.suspensions.set(descriptor.nodeId, descriptor);
  await persistCheckpoint(state, options, emit);
  // Nobody has to answer for a run that is being cancelled.
  if (state.status === "cancelled") return;
  for (const descriptor of descriptors) {
    await emit({
      type: "workflow_suspended",
      workflowId: state.workflow.id,
      runId: state.runId,
      suspension: descriptor,
      timestamp: descriptor.requestedAt,
    });
  }
}

function suspensionDeadline(
  suspension: WorkflowSuspension,
  options: RunWorkflowOptions,
): Pick<WorkflowSuspensionDescriptor, "deadlineAt" | "onTimeout"> {
  if (suspension.timeoutMs === undefined) return {};
  const deadline = new Date((options.now?.() ?? Date.now()) + suspension.timeoutMs);
  if (Number.isNaN(deadline.getTime())) {
    throw new WorkflowRuntimeError("Suspension timeoutMs is out of range", "ERR_PRISM_WORKFLOW_SUSPEND");
  }
  return { deadlineAt: deadline.toISOString(), ...(suspension.onTimeout ? { onTimeout: suspension.onTimeout } : {}) };
}

async function settleNodeOutput(
  state: SchedulerState,
  nodeId: string,
  result: NodeExecutionResult,
  options: RunWorkflowOptions,
  emit: (event: WorkflowEventInput) => Promise<void>,
  activeSessions: Map<string, Session>,
): Promise<void> {
  const measured =
    result.outputPart ??
    measureNodeOutput(result.output, {
      maxNodeOutputBytes: state.workflow.limits?.maxNodeOutputBytes,
      redactor: options.redactor,
    });
  if (options.checkpoints) {
    const maxBytes = resolveMaxCheckpointBytes(state, options);
    const projected = projectCheckpointBytes(state, nodeId, measured, result, options);
    if (projected > maxBytes) {
      activeSessions.delete(nodeId);
      return await failNode(
        state,
        nodeId,
        new WorkflowRuntimeError(
          `checkpoint would exceed maxCheckpointBytes (${projected} > ${maxBytes})`,
          "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS",
        ),
        options,
        emit,
      );
    }
  }
  await onNodeSucceeded(state, nodeId, measured, result, options, emit);
}

function raceAttemptTimeout<T>(
  runAttempt: () => Promise<T>,
  input: {
    readonly nodeId: string;
    readonly attempt: number;
    readonly timeoutMs: number;
    readonly timeoutAbort: AbortController;
    readonly state: SchedulerState;
    readonly options: RunWorkflowOptions;
    readonly activeSessions: Map<string, Session>;
  },
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let loggedLate = false;
    const logLate = (outcome: "resolved" | "rejected", lateError?: unknown) => {
      if (loggedLate) return;
      loggedLate = true;
      const logger = (input.options.parent?.prism ?? input.options.prism)?.log;
      if (!logger) return;
      const details: Record<string, unknown> = {
        workflowId: input.state.workflow.id,
        runId: input.state.runId,
        nodeId: input.nodeId,
        attempt: input.attempt,
        timeoutMs: input.timeoutMs,
        outcome,
      };
      if (outcome === "rejected") {
        details.error = redactValue(errorMessage(lateError), input.options.redactor);
        const code = errorCode(lateError);
        if (code !== undefined) details.code = code;
      }
      logger.debug(`detached workflow node attempt settled after timeout`, details);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const err = nodeTimeoutError(input.nodeId, input.timeoutMs);
      input.timeoutAbort.abort(err);
      const active = input.activeSessions.get(input.nodeId);
      if (active) {
        try {
          active.abort(err);
        } catch (error) {
          ignore("the timed-out session may already be settled; the timeout rejects below")(error);
        }
      }
      reject(err);
    }, input.timeoutMs);

    let attemptPromise: Promise<T>;
    try {
      attemptPromise = runAttempt();
    } catch (error) {
      attemptPromise = Promise.reject(error);
    }

    attemptPromise.then(
      (value) => {
        if (settled) {
          logLate("resolved");
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) {
          logLate("rejected", error);
          return;
        }
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function failNode(
  state: SchedulerState,
  nodeId: string,
  error: unknown,
  options: RunWorkflowOptions,
  emit: (event: WorkflowEventInput) => Promise<void>,
): Promise<never> {
  const nodeState = state.nodes.get(nodeId)!;
  if (state.status === "cancelled") {
    await abortNode(state, nodeId, nodeState, error, emit);
    throw error;
  }
  nodeState.status = "failed";
  nodeState.error = { message: errorMessage(error), code: errorCode(error) };
  state.completed.add(nodeId);
  consumeResume(state, nodeId);
  // This failure refuses every later resume, so no record is of use again, and they may leave no room to save it.
  if (nodeState.error.code === CHECKPOINT_BOUNDS_CODE) {
    for (const [id, other] of state.nodes) {
      if (isSpeculate(state.workflow, id)) state.abandonedAttempts.push(...(other.items ?? []));
      other.items = undefined;
    }
  }
  // fail-fast: abort sibling work before awaiting event/checkpoint I/O.
  state.status = "failed";
  if (!state.runAbort.signal.aborted) {
    state.runAbort.abort(siblingFailedError(nodeId));
  }
  await emit({
    type: "node_failed",
    workflowId: state.workflow.id,
    runId: state.runId,
    nodeId,
    error: nodeState.error,
    timestamp: nowIso(),
  });
  if (state.completions.length > 0 && !fitsWithUndoMarks(state, options, "record")) {
    nodeState.error = { ...nodeState.error, message: ERROR_TOO_LARGE };
  }
  await persistCheckpoint(state, options, emit);
  throw error instanceof Error ? error : new WorkflowRuntimeError(errorMessage(error));
}

export async function onNodeSucceeded(
  state: SchedulerState,
  nodeId: string,
  measured: MeasuredNodeOutput,
  result: { sessionId?: string; leafId?: string; runId?: string },
  options: RunWorkflowOptions,
  emit: (event: WorkflowEventInput) => Promise<void>,
): Promise<void> {
  const node = state.workflow.nodes[nodeId];
  const nodeState = state.nodes.get(nodeId);
  if (!node || !nodeState) return;
  const output = measured.value;
  const outputPart = measured.omitted ? undefined : measured;
  const isSupersteps = state.workflow.execution === "supersteps";
  const iteration = nodeState.iteration ?? 0;

  nodeState.status = "succeeded";
  nodeState.items = undefined;
  consumeResume(state, nodeId);
  nodeState.output = output;
  nodeState.outputBytes = output === undefined ? undefined : measured.bytes;
  cacheNodeOutput(state, nodeId, outputPart);
  nodeState.lastOutput = undefined;
  cacheNodeLastOutput(state, nodeId, undefined);
  nodeState.error = undefined;
  if (result.sessionId) nodeState.sessionId = result.sessionId;
  if (result.leafId) nodeState.leafId = result.leafId;
  if (result.runId) nodeState.runId = result.runId;
  state.outputs.set(nodeId, output);
  state.completed.add(nodeId);
  if (node.kind !== "loop") recordCompletion(state, nodeId, iteration);
  await state.undo?.again();

  if (isSupersteps) {
    if (node.kind !== "loop") {
      const iterations = nodeState.iterations ?? [];
      nodeState.iterations = iterations;
      iterations.push({
        schemaVersion: WORKFLOW_LOOP_ITERATION_SCHEMA_VERSION,
        iteration,
        iterationId: workflowLoopIterationId(state.workflow.id, state.runId, nodeId, iteration, options.ownership?.tenantId),
        done: false,
        ...(output === undefined ? {} : { output }),
        ...(nodeState.currentIterationStateVersionBefore !== undefined
          ? { stateVersionBefore: nodeState.currentIterationStateVersionBefore }
          : {}),
      });
      // A long-lived cycle keeps only the newest records, so its checkpoint stays bounded (plan 239 Task 10).
      const keep = state.workflow.limits?.maxIterationRecords;
      if (keep !== undefined && iterations.length > keep) iterations.splice(0, iterations.length - keep);
      nodeState.iteration = iteration + 1;
      nodeState.lastOutput = output;
      cacheNodeLastOutput(state, nodeId, outputPart);
    }

    if (options.checkpoints) syncNodeCheckpoint(state, nodeId, nodeState, options.redactor);
    postSuperstepActivations(state, nodeId, node, output);
  } else {
    if (options.checkpoints) syncNodeCheckpoint(state, nodeId, nodeState, options.redactor);
    if (node.kind === "conditional") {
      await applyConditionalSkip(state, nodeId, Boolean(output), emit);
    } else if (node.kind === "route") {
      await applyRouteSkip(state, nodeId, (output as readonly string[]) ?? [], emit);
    }
    await persistCheckpoint(state, options, emit);
    await emit({
      type: "node_finished",
      workflowId: state.workflow.id,
      runId: state.runId,
      nodeId,
      timestamp: nowIso(),
    });
    releaseSuccessors(state, nodeId);
  }
}

/** The nodes a finished node activates. */
export function activationTargets(graph: GraphLinks, nodeId: string, node: WorkflowNodeDefinition, output: unknown): readonly string[] {
  const successors = graph.successors.get(nodeId) ?? [];
  if (node.kind === "gate" || node.kind === "human_gate") {
    const result = output as GateNodeOutput;
    return result.pass ? gatePassTargets(graph, nodeId, node) : result.route;
  }
  if (node.kind === "route") return Array.isArray(output) ? (output as readonly string[]) : [];
  if (node.kind === "conditional") return output ? (node.then ?? successors) : (node.else ?? []);
  return successors;
}

function postSuperstepActivations(state: SchedulerState, nodeId: string, node: WorkflowNodeDefinition, output: unknown): void {
  for (const target of activationTargets(state, nodeId, node, output)) {
    let pending = state.pendingActivations?.get(target);
    if (!pending) {
      pending = { from: new Set(), round: state.superstep ?? 0 };
      state.pendingActivations?.set(target, pending);
    }
    pending.from.add(nodeId);
  }
}

/**
 * The node a resume released has settled (succeeded, failed, or suspended again): its approval is used. Clearing
 * it here keeps it out of later checkpoints and contexts, so a revisit of the node asks again; retries inside the
 * same visit still see it, since they settle only once.
 */
function consumeResume(state: SchedulerState, nodeId: string): void {
  if (!state.resume || suspensionOwner(state.workflow, state.resume.nodeId)?.nodeId !== nodeId) return;
  state.resume = undefined;
  state.resumeInput = undefined;
}

/** The fan-out visit and the item hash behind an item context; an item id is not a node id. */
const fanOutItemRuns = new WeakMap<WorkflowNodeContext, { readonly visit: number; readonly key: string | undefined }>();

/**
 * Which run of its node a context belongs to, for nested child run ids: the node's superstep `iteration`, which
 * `onNodeSucceeded` advances per visit and a suspension or abort leaves as is, or a fan-out item's parent visit.
 * DAG runs stay at visit 0. A loop body is a function sub-step by type, so it never runs a nested workflow.
 */
function nodeVisit(state: SchedulerState, ctx: WorkflowNodeContext): number {
  return fanOutItemRuns.get(ctx)?.visit ?? state.nodes.get(ctx.nodeId)?.iteration ?? 0;
}

export function createContext(
  state: SchedulerState,
  nodeId: string,
  options: RunWorkflowOptions,
  signal?: AbortSignal,
): WorkflowNodeContext {
  const upstream: Record<string, unknown> = {};
  for (const pred of state.predecessors.get(nodeId) ?? []) {
    if (state.outputs.has(pred)) upstream[pred] = state.outputs.get(pred);
  }
  return {
    workflowId: state.workflow.id,
    runId: state.runId,
    nodeId,
    workflowInput: state.workflowInput,
    upstream,
    state: cloneState(state.state),
    stateVersion: state.stateVersion,
    updateState: (patch, updateOptions) => updateWorkflowState(state, patch, updateOptions, options),
    signal,
    ownership: options.ownership,
    metadata: options.metadata,
    resume: resumeContext(state, nodeId),
    ...runScratchpad(options),
  };
}

function resumeContext(state: SchedulerState, nodeId: string): WorkflowNodeContext["resume"] {
  const { resume } = state;
  if (resume?.decision !== "approve" || suspensionOwner(state.workflow, resume.nodeId)?.nodeId !== nodeId) return undefined;
  if (resume.timedOut !== undefined) return { resumedAt: resume.resumedAt, timedOut: true };
  return { input: state.resumeInput, resumedAt: resume.resumedAt };
}

/**
 * Runs one agent-node attempt, pacing it on a driver's `profile_busy` (unless `profilePacing: false`): the node
 * gives its scheduler slot back, waits for another node to settle or a bounded backoff, then takes a free slot
 * and starts again. The wait is not a failure and not a retry. Only a top-level node is paced here.
 */
async function paced<T>(
  state: SchedulerState,
  nodeId: string,
  node: WorkflowNodeDefinition,
  signal: AbortSignal | undefined,
  attempt: () => Promise<T>,
): Promise<T> {
  if (node.kind !== "agent" || node.profilePacing === false) return attempt();
  const maxBackoff = node.maxProfileBackoffMs ?? DEFAULT_MAX_PROFILE_BACKOFF_MS;
  let backoff = FIRST_BACKOFF_MS;
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      // A run that is already ending (a sibling failed) does not keep waiting on the profile.
      if (!isProfileBusy(error) || isAbortError(error) || signal?.aborted || state.status !== "running") throw error;
    }
    state.running.delete(nodeId);
    state.pacing.add(nodeId);
    notifyProgress(state);
    try {
      const settled = await waitForProgress(state, backoff, signal);
      backoff = settled ? FIRST_BACKOFF_MS : Math.min(backoff * 2, maxBackoff);
      while (state.concurrency !== undefined && state.running.size >= state.concurrency) {
        if (signal?.aborted) break;
        await waitForProgress(state, maxBackoff, signal);
      }
    } finally {
      state.pacing.delete(nodeId);
      state.running.add(nodeId);
    }
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new WorkflowAbortError();
  }
}

/** Wakes every node waiting on a busy profile; the scheduler calls it whenever a node settles. */
export function notifyProgress(state: SchedulerState): void {
  for (const wake of [...state.progress]) wake();
}

/** True when a node settled before `ms` passed; false on the timer or an abort. Leaves no timer behind. */
function waitForProgress(state: SchedulerState, ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const done = (settled: boolean) => {
      clearTimeout(timer);
      state.progress.delete(wake);
      signal?.removeEventListener("abort", aborted);
      resolve(settled);
    };
    const wake = () => done(true);
    const aborted = () => done(false);
    const timer = setTimeout(() => done(false), ms);
    state.progress.add(wake);
    signal?.addEventListener("abort", aborted, { once: true });
  });
}

async function executeNode(
  node: WorkflowNodeDefinition,
  ctx: WorkflowNodeContext,
  state: SchedulerState,
  options: RunWorkflowOptions,
  bus: WorkflowTransitionChannel,
  activeSessions: Map<string, Session>,
  onLoopIterationStart?: (iteration: number, iterationId: string) => Promise<void>,
  onLoopIteration?: (iteration: number, iterationId: string, outputPart: MeasuredNodeOutput, done: boolean) => Promise<void>,
  onAgentOpened?: () => Promise<void>,
  persistItems: () => Promise<void> = async () => undefined,
): Promise<NodeExecutionResult> {
  switch (node.kind) {
    case "function":
      return { output: await node.execute(ctx) };
    case "conditional":
      return { output: await node.when(ctx) };
    case "route":
      return executeRouteNode(node, ctx, state);
    case "fan_out":
      return executeFanOutNode(node, ctx, state, options, bus, activeSessions, persistItems);
    case "speculate":
      return executeSpeculateNode({ node, ctx, state, options, bus, activeSessions, persist: persistItems });
    case "join":
      return executeJoinNode(node, ctx);
    case "loop":
      return executeLoopNode(node, ctx, state, options, bus, activeSessions, onLoopIterationStart, onLoopIteration);
    case "workflow":
      return executeNestedWorkflowNode(node, ctx, state, options, bus);
    case "gate":
      return { output: await executeGate(node, ctx, state) };
    case "human_gate":
      return { output: await executeHumanGate(node, ctx, state, options) };
    case "agent":
      // Only a top-level agent node is durable by id; fan-out items and loop bodies run under derived ids.
      return executeAgentNode(
        node,
        ctx,
        options,
        bus,
        activeSessions,
        state.workflow.nodes[ctx.nodeId] === node
          ? {
              nodeState: state.nodes.get(ctx.nodeId)!,
              opened: onAgentOpened,
              maxIterationRecords: state.workflow.limits?.maxIterationRecords,
            }
          : undefined,
      );
    default: {
      const _exhaustive: never = node;
      throw new WorkflowRuntimeError(`Unknown node kind ${(_exhaustive as WorkflowNodeDefinition).kind}`);
    }
  }
}

async function executeRouteNode(
  node: Extract<WorkflowNodeDefinition, { kind: "route" }>,
  ctx: WorkflowNodeContext,
  state: SchedulerState,
): Promise<NodeExecutionResult> {
  const selected = await node.select(ctx);
  if (isWorkflowSuspension(selected)) return { output: selected };
  if (!Array.isArray(selected)) {
    throw new WorkflowRuntimeError(
      `Route node "${ctx.nodeId}" select() must return an array of target node ids`,
      "ERR_PRISM_WORKFLOW_ROUTE_TARGET",
    );
  }
  const declaredSuccessors = new Set(state.successors.get(ctx.nodeId) ?? []);
  for (const target of selected) {
    if (typeof target !== "string" || !declaredSuccessors.has(target)) {
      throw new WorkflowRuntimeError(
        `Route node "${ctx.nodeId}" selected undeclared successor "${target}"`,
        "ERR_PRISM_WORKFLOW_ROUTE_TARGET",
      );
    }
  }
  return { output: [...new Set(selected)] };
}

async function executeFanOutNode(
  node: Extract<WorkflowNodeDefinition, { kind: "fan_out" }>,
  ctx: WorkflowNodeContext,
  state: SchedulerState,
  options: RunWorkflowOptions,
  bus: WorkflowTransitionChannel,
  activeSessions: Map<string, Session>,
  persistItems: () => Promise<void>,
): Promise<NodeExecutionResult> {
  const items = await node.items(ctx);
  const effectiveLimit = resolveMaxFanOut(state.workflow, node);
  if (items.length > effectiveLimit) {
    throw new WorkflowRuntimeError(`Fan-out exceeded maxFanOut (${items.length} > ${effectiveLimit})`, "ERR_PRISM_WORKFLOW_FANOUT");
  }
  const routed = items.map((item, index) => {
    const target = node.route(item, index, ctx);
    if (target === null || typeof target !== "object" || !["agent", "function", "workflow"].includes(target.kind)) {
      throw new WorkflowRuntimeError(
        `Fan-out "${ctx.nodeId}" route() must return an agent, function, or workflow node (item ${index})`,
        "ERR_PRISM_WORKFLOW_FANOUT",
      );
    }
    if (target.compensate !== undefined) {
      throw new WorkflowRuntimeError(
        `Fan-out "${ctx.nodeId}" item ${index} routes to a node with compensate(); set it on the fan-out`,
        "ERR_PRISM_WORKFLOW_FANOUT",
      );
    }
    return target;
  });
  const nodeState = state.nodes.get(ctx.nodeId);
  if (!nodeState) throw new WorkflowRuntimeError(`Fan-out "${ctx.nodeId}" has no node state`, "ERR_PRISM_WORKFLOW_FANOUT");
  const ledger = createFanOutItems({ node, ctx, items, state, nodeState, options, persist: persistItems });
  const runItem = async (target: FanOutItemNode, index: number, itemSignal: AbortSignal): Promise<unknown> => {
    const itemCtx: WorkflowNodeContext = { ...ctx, nodeId: `${ctx.nodeId}[${index}]`, signal: itemSignal };
    fanOutItemRuns.set(itemCtx, { visit: nodeVisit(state, ctx), key: ledger.key(index) });
    const result = await executeNode(target, itemCtx, state, options, bus, activeSessions);
    if (isWorkflowSuspension(result.output)) {
      throw new WorkflowRuntimeError(`Fan-out "${ctx.nodeId}" item ${index} suspended; items cannot suspend`, "ERR_PRISM_WORKFLOW_FANOUT");
    }
    return result.output;
  };
  // Kept outside the pool callback: an item re-queued on a busy profile keeps its count.
  const retried = new Array<number>(items.length).fill(0);
  const outputs = await runFanOutPool(
    items.length,
    async (index, itemSignal) => {
      const finished = ledger.finished(index);
      if (finished) return finished.result;
      for (;;) {
        let output: unknown;
        try {
          output = await runItem(routed[index]!, index, itemSignal);
        } catch (error) {
          // A failed checkpoint write or an abort ends the node under both policies.
          if (isCheckpointFailure(error) || isAbortError(error) || itemSignal.aborted || isProfileBusy(error)) throw error;
          const used = retried[index] ?? 0;
          if (errorCode(error) === CHECKPOINT_BOUNDS_CODE || used >= (node.itemRetries ?? 0)) return ledger.fail(index, error);
          retried[index] = used + 1;
          await sleep(retryDelayMs(node, used + 1), itemSignal);
          continue;
        }
        return ledger.succeed(index, output);
      }
    },
    {
      concurrency: itemConcurrency(node, state, options),
      maxBackoffMs: node.maxProfileBackoffMs ?? DEFAULT_MAX_PROFILE_BACKOFF_MS,
      signal: ctx.signal,
      nodeId: ctx.nodeId,
    },
  );
  return { output: outputs };
}

async function executeJoinNode(
  node: Extract<WorkflowNodeDefinition, { kind: "join" }>,
  ctx: WorkflowNodeContext,
): Promise<NodeExecutionResult> {
  const from = node.from ?? (Object.keys(ctx.upstream).length === 1 ? Object.keys(ctx.upstream)[0] : undefined);
  if (!from) {
    throw new WorkflowRuntimeError(`Join node "${ctx.nodeId}" requires a single upstream or explicit from`);
  }
  const items = ctx.upstream[from];
  if (!Array.isArray(items)) {
    throw new WorkflowRuntimeError(`Join node "${ctx.nodeId}" upstream "${from}" is not an array`);
  }
  const output = node.reduce ? await node.reduce(items, ctx) : items;
  return { output };
}

async function executeLoopNode(
  node: Extract<WorkflowNodeDefinition, { kind: "loop" }>,
  ctx: WorkflowNodeContext,
  state: SchedulerState,
  options: RunWorkflowOptions,
  bus: WorkflowTransitionChannel,
  activeSessions: Map<string, Session>,
  onLoopIterationStart?: (iteration: number, iterationId: string) => Promise<void>,
  onLoopIteration?: (iteration: number, iterationId: string, outputPart: MeasuredNodeOutput, done: boolean) => Promise<void>,
): Promise<NodeExecutionResult> {
  const maxIterations = validateWorkflowLimit(`Node "${ctx.nodeId}" maxIterations`, node.maxIterations);
  const nodeState = state.nodes.get(ctx.nodeId);
  const visitStart = nodeState?.visitStart ?? 0;
  const firstIteration = nodeState?.iteration ?? 0;
  const lastIteration = nodeState?.iterations?.at(-1);
  if (nodeState && hasDoneLoopVisit(nodeState)) {
    return { output: lastIteration!.output };
  }
  let previousOutput = firstIteration > visitStart ? nodeState?.lastOutput : undefined;
  for (let iteration = firstIteration; iteration - visitStart < maxIterations; iteration += 1) {
    if (ctx.signal?.aborted) throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new WorkflowAbortError();
    const iterationId = workflowLoopIterationId(ctx.workflowId, ctx.runId, ctx.nodeId, iteration, ctx.ownership?.tenantId);
    await onLoopIterationStart?.(iteration, iterationId);
    const loopContext: WorkflowLoopNodeContext = {
      ...createContext(state, ctx.nodeId, options, ctx.signal),
      iteration,
      iterationId,
      previousOutput,
      ...(iteration === firstIteration ? {} : { resume: undefined }),
    };
    const bodyResult = node.execute
      ? { output: await node.execute(loopContext) }
      : await executeNode(node.body as WorkflowNodeDefinition, loopContext, state, options, bus, activeSessions);
    if (isWorkflowSuspension(bodyResult.output)) return bodyResult;
    const outputPart = measureNodeOutput(bodyResult.output, {
      maxNodeOutputBytes: state.workflow.limits?.maxNodeOutputBytes,
      redactor: options.redactor,
    });
    const output = outputPart.value;
    const predicateContext: WorkflowLoopNodeContext = {
      ...createContext(state, ctx.nodeId, options, ctx.signal),
      iteration,
      iterationId,
      previousOutput: output,
      ...(iteration === firstIteration ? {} : { resume: undefined }),
    };
    const done = await node.until(predicateContext);
    previousOutput = output;
    await onLoopIteration?.(iteration, iterationId, outputPart, done);
    if (done) return { output, outputPart };
  }
  throw new WorkflowLoopLimitError(ctx.nodeId, maxIterations, previousOutput);
}

/**
 * The child run a nested workflow node starts or continues. A fan-out item whose saved child ran for an older
 * version of the item gets a run of its own; the id carries the item's hash, so a later resume finds it again.
 */
async function resolveChildRun(
  node: Extract<WorkflowNodeDefinition, { kind: "workflow" }>,
  ctx: WorkflowNodeContext,
  state: SchedulerState,
  options: RunWorkflowOptions,
): Promise<{ readonly childRunId: string; readonly itemKey?: string; readonly existing: WorkflowCheckpointRecord | null }> {
  const childRunId = childRunIdFor(ctx.runId, ctx.nodeId, nodeVisit(state, ctx));
  const { checkpoints } = options;
  if (!checkpoints) return { childRunId, existing: null };
  const load = (runId: string) =>
    checkpoints.load({ workflowId: node.workflow.id, runId, ownership: options.ownership, signal: ctx.signal });
  const itemKey = redactValue(fanOutItemRuns.get(ctx)?.key, options.redactor);
  const existing = await load(childRunId);
  const savedKey = existing?.value.metadata?.[ITEM_KEY_METADATA];
  if (itemKey === undefined || savedKey === undefined || savedKey === itemKey) return { childRunId, itemKey, existing };
  const changedRunId = changedItemRunId(childRunId, itemKey);
  return { childRunId: changedRunId, itemKey, existing: await load(changedRunId) };
}

/** Starts a child run. Without a store its state is kept until it succeeded: a stopped child cannot be resumed. */
async function runNested(
  workflow: WorkflowDefinition,
  input: unknown,
  childOptions: RunWorkflowOptions,
  state: SchedulerState,
  nodeId: string,
  options: RunWorkflowOptions,
): Promise<WorkflowRunResult> {
  if (options.checkpoints || state.workflow.nodes[nodeId]?.kind !== "workflow") return startRun(workflow, input, childOptions);
  // An attempt that timed out left its steps; this one runs them again.
  for (const live of state.liveRuns) if (live.nodeId === nodeId) await endLiveRun(live.child, options);
  let child: SchedulerState | undefined;
  const result = await startRun(workflow, input, childOptions, (started) => {
    child = started;
    state.liveRuns.push({ nodeId, child: started });
  });
  if (result.status === "succeeded") state.liveRuns = state.liveRuns.filter((live) => live.child !== child);
  return result;
}

async function executeNestedWorkflowNode(
  node: Extract<WorkflowNodeDefinition, { kind: "workflow" }>,
  ctx: WorkflowNodeContext,
  state: SchedulerState,
  options: RunWorkflowOptions,
  bus: WorkflowTransitionChannel,
): Promise<NodeExecutionResult> {
  const { childRunId, itemKey, existing } = await resolveChildRun(node, ctx, state, options);
  const childInput = node.input ? await node.input(ctx) : ctx.workflowInput;
  const childOptions: RunWorkflowOptions = {
    ...options,
    signal: ctx.signal,
    runId: childRunId,
    nestedDepth: (options.nestedDepth ?? 0) + 1,
    nestedDepthLimit: Math.min(
      options.nestedDepthLimit ?? DEFAULT_MAX_NESTED_DEPTH,
      state.workflow.limits?.maxNestedDepth ?? DEFAULT_MAX_NESTED_DEPTH,
    ),
    initialState: node.scope ? createScopedState(state.state, node.scope) : cloneState(state.state),
    transitions: bus,
    metadata: {
      ...options.metadata,
      parentWorkflowId: ctx.workflowId,
      parentRunId: ctx.runId,
      parentNodeId: ctx.nodeId,
      [ITEM_KEY_METADATA]: itemKey,
    },
  };
  if (existing?.value.status === "suspended" && !ctx.resume) {
    const pending = [...readSuspensions(existing.value).values()];
    const childSuspension = pending[0];
    if (!childSuspension) throw new WorkflowCheckpointError("Nested suspended workflow has no descriptor");
    return {
      output: suspend({
        reason: childSuspension.reason,
        data: childSuspension.data,
        resumeSchema: childSuspension.resumeSchema,
      }),
      childSuspensions: pending,
    };
  }
  const childTarget = ctx.resume && state.resume ? suspensionOwner(state.workflow, state.resume.nodeId)?.child : undefined;
  const childResume: WorkflowResumeRequest | undefined =
    existing?.value.status === "suspended" && ctx.resume
      ? {
          ...(childTarget === undefined ? {} : { nodeId: childTarget }),
          decision: ctx.resume.timedOut ? "expire" : "approve",
          input: ctx.resume.input,
          expectedVersion: existing.version,
        }
      : undefined;
  if (childResume) deadlineChecked.add(childResume);
  const result =
    existing && options.checkpoints
      ? await resumeWorkflow(
          node.workflow,
          { workflowId: node.workflow.id, runId: childRunId },
          {
            ...childOptions,
            checkpoints: options.checkpoints,
            resume: childResume,
          },
        )
      : await runNested(node.workflow, childInput, childOptions, state, ctx.nodeId, options);
  if (result.status === "suspended") {
    return {
      output: suspend({
        reason: result.suspension?.reason ?? "Nested workflow suspended",
        data: result.suspension?.data,
        resumeSchema: result.suspension?.resumeSchema,
      }),
      childSuspensions: [...readSuspensions(result).values()],
    };
  }
  if (result.status === "cancelled") {
    throw new WorkflowRuntimeError(`Nested workflow "${node.workflow.id}" run ${childRunId} was cancelled`, WORKFLOW_CANCELLED_CODE);
  }
  if (node.scope) {
    await ctx.updateState({ [node.scope]: result.state }, { mode: "merge" });
  } else {
    // A fresh child starts from initialState; a resumed one from its own saved version 0.
    const childBase = existing ? (existing.value.stateHistory?.["0"] ?? childOptions.initialState) : childOptions.initialState;
    await applyWorkflowStateDelta(state, childBase ?? {}, result.state, options);
  }
  return { output: node.output ? await node.output(result, ctx) : result.outputs, runId: result.runId };
}
