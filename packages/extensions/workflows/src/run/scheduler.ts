/** scheduler (0.2.5 plan 025 Task 1 split; plan 260 Task 11 shell split). */
import type { RunWorkflowOptions, WorkflowRunResult } from "../types.js";
import { isCheckpointFailure } from "./checkpoint.js";
import type { SchedulerState } from "./main.js";
import { notifyProgress, runNode } from "./node-execution.js";
import { runSchedulerShell, type SchedulerShellContext } from "./shell.js";
import { cancelRemaining, markRemaining, skipNode } from "./skip.js";
import { executeSuperstepScheduler } from "./superstep.js";

export async function executeScheduler(state: SchedulerState, options: RunWorkflowOptions): Promise<WorkflowRunResult> {
  if (state.workflow.execution === "supersteps") {
    return executeSuperstepScheduler(state, options);
  }
  return runSchedulerShell(state, options, dagReadyLoop);
}

async function dagReadyLoop(shell: SchedulerShellContext): Promise<void> {
  const { state, options, concurrency, bus, emit, activeSessions } = shell;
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
  shell.onAbort(kick);

  // A node paced on a busy profile holds no slot but is still in flight; the run waits for it.
  const inFlight = () => state.running.size + state.pacing.size;
  while ((state.ready.length > 0 || inFlight() > 0) && state.status === "running" && !shell.fatalError) {
    while (state.ready.length > 0 && state.running.size < concurrency && state.status === "running") {
      const nodeId = state.ready.shift()!;
      if (state.skipped.has(nodeId) || state.completed.has(nodeId)) continue;
      state.running.add(nodeId);
      void runNode(state, nodeId, options, bus, emit, activeSessions)
        .catch((error) => shell.recordNodeFailure(nodeId, error))
        .finally(() => {
          state.running.delete(nodeId);
          kick();
          notifyProgress(state);
        });
    }

    if (inFlight() === 0) break;
    if (options.signal?.aborted) {
      shell.abortFromSignal();
      break;
    }
    await waitForProgress();
  }

  while (inFlight() > 0) {
    await waitForProgress();
  }

  if (isCheckpointFailure(shell.fatalError)) return;
  await finalizeDagState(shell);
}

async function finalizeDagState(shell: SchedulerShellContext): Promise<void> {
  const { state, options, emit } = shell;
  if (state.status === "cancelled") {
    cancelRemaining(state);
  } else if (state.status !== "denied" && (options.signal?.aborted || state.status === "aborted")) {
    state.status = "aborted";
    markRemaining(state, "aborted");
  } else if (shell.fatalError) {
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
}
