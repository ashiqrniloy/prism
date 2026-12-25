/**
 * superstep (Plan 130 Task 3; plan 260 Task 11 shell split).
 * Wave-based superstep execution engine for cyclic workflow graphs and dynamic routing.
 */

import { WorkflowSuperstepLimitError } from "../errors.js";
import type { RunWorkflowOptions, WorkflowRunResult, WorkflowRunStatus } from "../types.js";
import { nowIso } from "../util.js";
import { isCheckpointFailure, persistCheckpoint } from "./checkpoint.js";
import type { SchedulerState } from "./main.js";
import { runNode } from "./node-execution.js";
import { runSchedulerShell, type SchedulerShellContext } from "./shell.js";
import { cancelRemaining, markRemaining, skipNode } from "./skip.js";

export async function executeSuperstepScheduler(state: SchedulerState, options: RunWorkflowOptions): Promise<WorkflowRunResult> {
  state.superstep ??= 0;
  state.pendingActivations ??= new Map();
  return runSchedulerShell(state, options, superstepWaves);
}

async function superstepWaves(shell: SchedulerShellContext): Promise<void> {
  const { state, options, emit } = shell;
  const maxSupersteps = state.workflow.limits?.maxSupersteps;

  while (state.status === "running" && !shell.fatalError) {
    if (options.signal?.aborted) {
      shell.abortFromSignal();
      break;
    }

    // If no nodes are ready for this wave, check if pending activations can trigger nodes.
    if (state.ready.length === 0) {
      resolvePendingActivations(state);
    }

    // If still empty: idle drain completion.
    if (state.ready.length === 0) {
      await finishIdleSuperstep(shell);
      break;
    }

    // Check budget before scheduling this wave.
    if (maxSupersteps !== undefined && maxSupersteps !== null && (state.superstep ?? 0) >= maxSupersteps) {
      shell.failRun(new WorkflowSuperstepLimitError(state.superstep ?? 0, maxSupersteps), "maxSupersteps");
      abortRemaining(state);
      break;
    }

    const currentWave = [...state.ready];
    state.ready = [];

    await runSuperstepWave(shell, currentWave);
    if (isCheckpointFailure(shell.fatalError)) throw shell.fatalError;

    // A wave whose other nodes finished while one suspended stops at its barrier, suspended.
    if (state.status === "running" && !shell.fatalError && !options.signal?.aborted && state.suspensions.size > 0) {
      state.status = "suspended";
      await persistCheckpoint(state, options, emit);
    }

    const currentStatus = state.status as WorkflowRunStatus;
    if (currentStatus === "suspended" || currentStatus === "denied" || currentStatus === "cancelled") break;
    if (options.signal?.aborted || currentStatus === "aborted") {
      state.status = "aborted";
      abortRemaining(state);
      break;
    }
    if (shell.fatalError) {
      state.status = "failed";
      abortRemaining(state);
      break;
    }

    state.superstep = (state.superstep ?? 0) + 1;
    resolvePendingActivations(state);

    // Wave barrier: persist checkpoint before reporting node completion.
    await persistCheckpoint(state, options, emit);
    await emitWaveFinished(shell, currentWave);
  }

  if (state.status === "cancelled") {
    cancelRemaining(state);
  } else if (state.status !== "denied" && (options.signal?.aborted || state.status === "aborted")) {
    state.status = "aborted";
    abortRemaining(state);
  } else if (shell.fatalError) {
    state.status = "failed";
    abortRemaining(state);
  }
}

async function finishIdleSuperstep(shell: SchedulerShellContext): Promise<void> {
  const { state, emit } = shell;
  for (const [nodeId, node] of state.nodes) {
    if (node.status === "pending" || node.status === "ready") {
      await skipNode(state, nodeId, "unmet dependencies", emit);
    }
  }
  state.ready = [];
  state.status = [...state.nodes.values()].some((node) => node.status === "failed") ? "failed" : "succeeded";
}

async function runSuperstepWave(shell: SchedulerShellContext, currentWave: readonly string[]): Promise<void> {
  const { state, options, concurrency, bus, emit, activeSessions } = shell;
  let waveIndex = 0;
  const workerCount = Math.min(concurrency, currentWave.length);
  const workers: Promise<void>[] = [];

  const worker = async (): Promise<void> => {
    while (waveIndex < currentWave.length && state.status === "running" && !shell.fatalError) {
      if (options.signal?.aborted) {
        shell.abortFromSignal();
        return;
      }
      const nodeId = currentWave[waveIndex++];
      if (!nodeId) break;
      state.running.add(nodeId);
      try {
        await runNode(state, nodeId, options, bus, emit, activeSessions);
      } catch (error) {
        shell.recordNodeFailure(nodeId, error);
      } finally {
        state.running.delete(nodeId);
      }
    }
  };

  for (let i = 0; i < workerCount; i++) {
    workers.push(worker());
  }
  await Promise.all(workers);
}

async function emitWaveFinished(shell: SchedulerShellContext, currentWave: readonly string[]): Promise<void> {
  const { state, emit } = shell;
  for (const nodeId of currentWave) {
    const node = state.nodes.get(nodeId);
    if (node?.status === "succeeded") {
      await emit({
        type: "node_finished",
        workflowId: state.workflow.id,
        runId: state.runId,
        nodeId,
        iteration: state.workflow.nodes[nodeId]?.kind === "loop" ? (node.iteration ?? 0) : (node.iteration ?? 1) - 1,
        timestamp: nowIso(),
      });
    }
  }
}

/**
 * Marks the unfinished nodes "aborted" but keeps the ones the run had selected (ready, or running) in
 * `state.ready`, so the final checkpoint's `readyNodeIds` still names them and a resume runs exactly those:
 * superstep mode records no `skipped` for an unselected successor, so the checkpoint is the only record of
 * the selection.
 */
function abortRemaining(state: SchedulerState): void {
  const selected = new Set(state.ready);
  for (const [nodeId, node] of state.nodes) {
    if (node.status === "ready" || node.status === "running") selected.add(nodeId);
  }
  markRemaining(state, "aborted");
  state.ready = [...selected].sort((a, b) => a.localeCompare(b));
}

function resolvePendingActivations(state: SchedulerState): void {
  if (!state.pendingActivations) return;
  const nextReady: string[] = [];

  for (const [targetId, pending] of state.pendingActivations) {
    const targetNode = state.workflow.nodes[targetId];
    if (!targetNode) continue;
    const activation = targetNode.activation ?? "all";

    if (activation === "any") {
      if (pending.from.size > 0) {
        nextReady.push(targetId);
        pending.from.clear();
      }
    } else {
      const predecessors = state.predecessors.get(targetId) ?? [];
      if (predecessors.length > 0 && predecessors.every((p) => pending.from.has(p))) {
        nextReady.push(targetId);
        pending.from.clear();
      }
    }
  }

  for (const [targetId, pending] of state.pendingActivations) {
    if (pending.from.size === 0) {
      state.pendingActivations.delete(targetId);
    }
  }

  if (nextReady.length > 0) {
    nextReady.sort((a, b) => a.localeCompare(b));
    for (const id of nextReady) {
      const nodeState = state.nodes.get(id);
      if (nodeState) {
        if (state.workflow.nodes[id]?.kind === "loop" && nodeState.status === "succeeded") {
          nodeState.visitStart = nodeState.iteration ?? nodeState.iterations?.length ?? 0;
        }
        nodeState.status = "ready";
      }
    }
    state.ready.push(...nextReady);
  }
}
