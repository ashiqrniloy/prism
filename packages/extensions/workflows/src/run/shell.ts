/** Shared scheduler lifecycle shell for DAG and superstep execution (plan 260 Task 11). */
import type { Session } from "@arnilo/prism";
import { errorMessage, ignore } from "@arnilo/prism/util";
import { isSiblingFailedError, siblingFailedError, WorkflowAbortError, WorkflowRuntimeError } from "../errors.js";
import { createWorkflowTransitionChannel } from "../events.js";
import { DEFAULT_MAX_CONCURRENCY, DEFAULT_MAX_NESTED_DEPTH, DEFAULT_MAX_NODES } from "../limits.js";
import { mergesSettled, releaseAttempts } from "../nodes/speculate.js";
import { createWorkflowEmitter } from "../parent-session.js";
import type {
  RunWorkflowOptions,
  WorkflowCompensationResult,
  WorkflowEventInput,
  WorkflowRunResult,
  WorkflowTransitionChannel,
} from "../types.js";
import { errorCode, isAbortError, nowIso } from "../util.js";
import { clearCancel, pollCancel } from "./cancel.js";
import { cloneState, isCheckpointFailure, persistCheckpoint } from "./checkpoint.js";
import {
  compensationReport,
  noteFailure,
  noteLandedMerges,
  openCompensation,
  runCompensations,
  storedFailure,
  withCompensation,
} from "./compensation.js";
import type { SchedulerState } from "./main.js";
import { notifyProgress } from "./node-execution.js";
import { restoreScratchpad, settleScratchpad, withScratchpadScope } from "./scratchpad.js";
import { firstSuspension, suspensionsRecord } from "./suspensions.js";
import { validateState } from "./validation.js";

export interface SchedulerShellContext {
  readonly state: SchedulerState;
  readonly options: RunWorkflowOptions;
  readonly concurrency: number;
  readonly bus: WorkflowTransitionChannel;
  readonly emit: (event: WorkflowEventInput) => Promise<void>;
  readonly activeSessions: Map<string, Session>;
  readonly fatalError: unknown;
  onAbort(callback: () => void): void;
  recordNodeFailure(nodeId: string, error: unknown): void;
  abortFromSignal(): void;
  failRun(error: unknown, source: string): void;
}

export type SchedulerBody = (shell: SchedulerShellContext) => Promise<void>;

export async function runSchedulerShell(
  state: SchedulerState,
  runOptions: RunWorkflowOptions,
  body: SchedulerBody,
): Promise<WorkflowRunResult> {
  const options = withScratchpadScope(state, runOptions);
  const concurrency = await prepareSchedulerRun(state, options);
  if (state.version > 0) await restoreScratchpad(state, options);

  const ownedBus = !options.transitions;
  const bus =
    options.transitions ??
    createWorkflowTransitionChannel({
      workflowId: state.workflow.id,
      runId: state.runId,
      signal: options.signal,
    });
  const emit = createWorkflowEmitter(state, options, bus);

  let fatalError: unknown;
  let abortCallback: (() => void) | undefined;
  const activeSessions = new Map<string, Session>();

  const abortAllSessions = () => {
    const reason = state.runAbort.signal.reason ?? options.signal?.reason ?? new WorkflowAbortError();
    for (const session of activeSessions.values()) {
      try {
        session.abort(reason);
      } catch (error) {
        ignore("the session may already be settled; aborting the rest still runs")(error);
      }
    }
    abortCallback?.();
    notifyProgress(state);
  };
  if (state.runAbort.signal.aborted) abortAllSessions();
  else state.runAbort.signal.addEventListener("abort", abortAllSessions, { once: true });

  const onAbort = () => {
    // A denial is a decision: a resume after an abort must not run the steps behind it.
    if (state.status !== "cancelled" && state.status !== "denied") state.status = "aborted";
    if (!state.runAbort.signal.aborted) {
      state.runAbort.abort(options.signal?.reason ?? new WorkflowAbortError());
    }
  };
  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
  }

  await emitWorkflowStart(state, emit);
  await persistCheckpoint(state, options, emit);

  const shell: SchedulerShellContext = {
    state,
    options,
    concurrency,
    bus,
    emit,
    activeSessions,
    get fatalError() {
      return fatalError;
    },
    onAbort(callback) {
      abortCallback = callback;
    },
    recordNodeFailure(nodeId, error) {
      if (state.status === "cancelled" && !isCheckpointFailure(error)) return;
      if (isSiblingFailedError(error)) return;
      if (isSiblingFailedError(state.runAbort.signal.reason) && !options.signal?.aborted && isAbortError(error)) return;
      if (!fatalError || isCheckpointFailure(error)) fatalError = error;
      const externalAbort = options.signal?.aborted || isAbortError(fatalError);
      state.status = externalAbort ? "aborted" : "failed";
      if (!state.runAbort.signal.aborted) {
        state.runAbort.abort(
          externalAbort
            ? (options.signal?.reason ?? (fatalError instanceof Error ? fatalError : new WorkflowAbortError()))
            : siblingFailedError(nodeId),
        );
      }
    },
    abortFromSignal() {
      if (state.status === "cancelled") return;
      fatalError = new WorkflowAbortError();
      state.status = "aborted";
      if (!state.runAbort.signal.aborted) {
        state.runAbort.abort(options.signal?.reason ?? fatalError);
      }
    },
    failRun(error, source) {
      fatalError = error;
      state.status = "failed";
      if (!state.runAbort.signal.aborted) {
        state.runAbort.abort(siblingFailedError(source));
      }
    },
  };

  const stopPolling = pollCancel(state, options);
  try {
    await body(shell);
    if (isCheckpointFailure(fatalError)) throw fatalError;

    await mergesSettled(state);
    noteLandedMerges(state);
    openCompensation(state, options);
    noteFailure(state, options, fatalError);
    await persistCheckpoint(state, options, emit);
    if (state.status === "denied" && !options.signal?.aborted) await state.settleDeny?.(options.scratchpadScope);
    await runCompensations(state, { ...options, transitions: bus }, emit);
    await releaseAttempts(state, options);
    await clearCancel(state, options);
    await settleScratchpad(state, options);

    if (state.status !== "suspended") {
      await emit({
        type: "workflow_finished",
        workflowId: state.workflow.id,
        runId: state.runId,
        status: state.status,
        timestamp: nowIso(),
      });
    }

    const compensation = compensationReport(state.workflow, state.runId, state, options.ownership?.tenantId);
    throwIfTerminalFailure(state, fatalError, compensation);
    return { ...formatRunResult(state), ...(compensation ? { compensation } : {}) };
  } finally {
    stopPolling();
    options.signal?.removeEventListener("abort", onAbort);
    state.runAbort.signal.removeEventListener("abort", abortAllSessions);
    if (ownedBus || !options.nestedDepth) bus.close();
  }
}

async function prepareSchedulerRun(state: SchedulerState, options: RunWorkflowOptions): Promise<number> {
  const workflowConcurrency = state.workflow.limits?.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
  const concurrency = Math.min(options.concurrency ?? workflowConcurrency, workflowConcurrency);
  state.concurrency = concurrency;
  const maxNodes = state.workflow.limits?.maxNodes ?? DEFAULT_MAX_NODES;
  const nestedDepth = options.nestedDepth ?? 0;
  const maxNestedDepth = Math.min(
    options.nestedDepthLimit ?? DEFAULT_MAX_NESTED_DEPTH,
    state.workflow.limits?.maxNestedDepth ?? DEFAULT_MAX_NESTED_DEPTH,
  );
  if (nestedDepth > maxNestedDepth) {
    throw new WorkflowRuntimeError(
      `Workflow exceeds maxNestedDepth (${nestedDepth} > ${maxNestedDepth})`,
      "ERR_PRISM_WORKFLOW_NESTED_DEPTH",
    );
  }
  await validateState(state, options);
  const nodeCount = Object.keys(state.workflow.nodes).length;
  if (nodeCount > maxNodes) {
    throw new WorkflowRuntimeError(`Workflow exceeds maxNodes (${nodeCount} > ${maxNodes})`);
  }
  return concurrency;
}

async function emitWorkflowStart(state: SchedulerState, emit: (event: WorkflowEventInput) => Promise<void>): Promise<void> {
  await emit({
    type: "workflow_started",
    workflowId: state.workflow.id,
    runId: state.runId,
    timestamp: nowIso(),
  });
  if (state.resumed) {
    await emit({
      type: "workflow_resumed",
      workflowId: state.workflow.id,
      runId: state.runId,
      resume: state.resumed,
      ...(state.restore ? { restore: state.restore } : {}),
      timestamp: nowIso(),
    });
  }
}

function throwIfTerminalFailure(state: SchedulerState, fatalError: unknown, compensation: WorkflowCompensationResult | undefined): void {
  if (state.status === "aborted") {
    if (fatalError instanceof WorkflowAbortError) throw fatalError;
    throw new WorkflowAbortError(fatalError instanceof Error ? fatalError.message : "Workflow aborted");
  }
  if (state.status === "failed") {
    // Loop-limit and superstep-limit errors keep their class.
    if (fatalError instanceof WorkflowRuntimeError) throw withCompensation(fatalError, compensation);
    const stored = storedFailure(state, state.nodes.values());
    const message = fatalError !== undefined ? errorMessage(fatalError) : stored.message;
    const code = (fatalError !== undefined ? errorCode(fatalError) : undefined) ?? stored.code;
    throw withCompensation(new WorkflowRuntimeError(message, code ?? "ERR_PRISM_WORKFLOW_FAILED"), compensation);
  }
}

function formatRunResult(state: SchedulerState): WorkflowRunResult {
  const outputs: Record<string, unknown> = {};
  for (const [nodeId, output] of state.outputs) outputs[nodeId] = output;
  return {
    workflowId: state.workflow.id,
    runId: state.runId,
    status: state.status,
    version: state.version,
    outputs,
    suspension: firstSuspension(state.suspensions),
    suspensions: suspensionsRecord(state.suspensions),
    resume: state.resumed,
    state: cloneState(state.state),
    lineage: state.lineage,
  };
}
