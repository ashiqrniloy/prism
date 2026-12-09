/** scheduler (0.2.5 plan 025 Task 1 split). Moved verbatim from run.ts; public surface unchanged behind the barrel. */
import type { Session } from "@arnilo/prism";
import { WorkflowAbortError, WorkflowLoopLimitError, WorkflowRuntimeError, WorkflowSuperstepLimitError } from "../errors.js";
import { createWorkflowTransitionChannel } from "../events.js";
import { DEFAULT_MAX_CONCURRENCY, DEFAULT_MAX_NESTED_DEPTH, DEFAULT_MAX_NODES } from "../limits.js";
import { createWorkflowEmitter } from "../parent-session.js";
import type { RunWorkflowOptions, WorkflowRunResult } from "../types.js";
import { errorCode, errorMessage, isAbortError, nowIso } from "../util.js";
import { cloneState, isCheckpointFailure, persistCheckpoint } from "./checkpoint.js";
import type { SchedulerState } from "./main.js";
import { notifyProgress, runNode } from "./node-execution.js";
import { markRemaining, skipNode } from "./skip.js";
import { executeSuperstepScheduler } from "./superstep.js";
import { firstSuspension, suspensionsRecord } from "./suspensions.js";
import { validateState } from "./validation.js";

export async function executeScheduler(state: SchedulerState, options: RunWorkflowOptions): Promise<WorkflowRunResult> {
  if (state.workflow.execution === "supersteps") {
    return executeSuperstepScheduler(state, options);
  }
  return executeSchedulerBody(state, options);
}

async function executeSchedulerBody(state: SchedulerState, options: RunWorkflowOptions): Promise<WorkflowRunResult> {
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
  if (Object.keys(state.workflow.nodes).length > maxNodes) {
    throw new WorkflowRuntimeError(`Workflow exceeds maxNodes (${Object.keys(state.workflow.nodes).length} > ${maxNodes})`);
  }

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
  const activeSessions = new Map<string, Session>();
  let settle: (() => void) | undefined;
  let pendingKick = false;
  const kick = () => {
    if (settle) {
      settle();
      settle = undefined;
      pendingKick = false;
      return;
    }
    pendingKick = true;
  };
  const waitForProgress = () => {
    if (pendingKick) {
      pendingKick = false;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      settle = resolve;
    });
  };

  const abortAllSessions = () => {
    for (const session of activeSessions.values()) {
      try {
        session.abort(options.signal?.reason ?? new WorkflowAbortError());
      } catch {
        // ignore
      }
    }
    kick();
    notifyProgress(state);
  };

  const onAbort = () => {
    state.status = "aborted";
    abortAllSessions();
  };
  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
  }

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

  await persistCheckpoint(state, options, emit);

  try {
    // A node paced on a busy profile holds no slot but is still in flight; the run waits for it.
    const inFlight = () => state.running.size + state.pacing.size;
    while ((state.ready.length > 0 || inFlight() > 0) && state.status === "running" && !fatalError) {
      while (state.ready.length > 0 && state.running.size < concurrency && state.status === "running") {
        const nodeId = state.ready.shift()!;
        if (state.skipped.has(nodeId) || state.completed.has(nodeId)) continue;
        state.running.add(nodeId);
        void runNode(state, nodeId, options, bus, emit, activeSessions)
          .catch((error) => {
            if (!fatalError || isCheckpointFailure(error)) fatalError = error;
            state.status = isAbortError(fatalError) || options.signal?.aborted ? "aborted" : "failed";
            abortAllSessions();
          })
          .finally(() => {
            state.running.delete(nodeId);
            kick();
            notifyProgress(state);
          });
      }

      if (inFlight() === 0) break;
      if (options.signal?.aborted) {
        fatalError = new WorkflowAbortError();
        state.status = "aborted";
        abortAllSessions();
        break;
      }
      await waitForProgress();
    }

    while (inFlight() > 0) {
      await waitForProgress();
    }

    if (isCheckpointFailure(fatalError)) throw fatalError;

    if (options.signal?.aborted || state.status === "aborted") {
      state.status = "aborted";
      markRemaining(state, "aborted");
    } else if (fatalError) {
      state.status = "failed";
      markRemaining(state, "aborted");
    } else if (state.status === "suspended" || state.status === "denied") {
      // Suspension and denial are already fully represented in the checkpoint.
    } else if (state.suspensions.size > 0) {
      // Every branch that could run has run; what is left waits on a pending suspension.
      state.status = "suspended";
    } else if ([...state.nodes.values()].some((node) => node.status === "failed")) {
      state.status = "failed";
    } else if ([...state.nodes.values()].every((node) => node.status === "succeeded" || node.status === "skipped")) {
      state.status = "succeeded";
    } else if (state.ready.length === 0 && state.running.size === 0) {
      // Stuck pending nodes imply unmet deps from skips — treat unresolved as skipped if all preds skipped/succeeded.
      for (const [nodeId, node] of state.nodes) {
        if (node.status === "pending" || node.status === "ready") {
          await skipNode(state, nodeId, "unmet dependencies", emit);
        }
      }
      state.status = [...state.nodes.values()].some((node) => node.status === "failed") ? "failed" : "succeeded";
    }

    await persistCheckpoint(state, options, emit);

    if (state.status !== "suspended") {
      await emit({
        type: "workflow_finished",
        workflowId: state.workflow.id,
        runId: state.runId,
        status: state.status,
        timestamp: nowIso(),
      });
    }

    if (state.status === "aborted") {
      if (fatalError instanceof WorkflowAbortError) throw fatalError;
      throw new WorkflowAbortError(fatalError instanceof Error ? fatalError.message : "Workflow aborted");
    }
    if (state.status === "failed") {
      if (fatalError instanceof WorkflowLoopLimitError) throw fatalError;
      if (fatalError instanceof WorkflowSuperstepLimitError) throw fatalError;
      const failed = [...state.nodes.values()].find((node) => node.status === "failed");
      throw new WorkflowRuntimeError(
        failed?.error?.message ?? errorMessage(fatalError) ?? "Workflow failed",
        failed?.error?.code ?? errorCode(fatalError) ?? "ERR_PRISM_WORKFLOW_FAILED",
      );
    }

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
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    if (ownedBus || !options.nestedDepth) bus.close();
  }
}
