/** Cross-process cancel: a stored request that the process running the workflow reads. */
import type { OwnershipScope, PackageAPI } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import { WorkflowCancelledError, WorkflowCheckpointError } from "../errors.js";
import { DEFAULT_LEASE_TTL_MS } from "../limits.js";
import { storeCheckpoints } from "../services.js";
import type { RunWorkflowOptions, WorkflowCheckpointAdapter, WorkflowRunStatus } from "../types.js";
import { MAX_TIMER_MS, ownershipExactlyMatches } from "../util.js";
import { isFinished } from "./compensation.js";
import type { SchedulerState } from "./main.js";

export interface CancelWorkflowInput {
  /** Resolves the `checkpoints` service a store package provides. One of `prism` and `checkpoints` is required. */
  readonly prism?: PackageAPI;
  readonly checkpoints?: WorkflowCheckpointAdapter;
  readonly workflowId: string;
  readonly runId: string;
  /** Matched exactly: another owner's run is not found. */
  readonly ownership?: OwnershipScope;
  readonly signal?: AbortSignal;
}

export interface CancelWorkflowResult {
  /** False when the run had already ended for good; nothing was written. */
  readonly requested: boolean;
  /** The run's stored status when the request was made. */
  readonly status: WorkflowRunStatus;
}

/**
 * Asks a run to stop, from any process that shares its store. A run in progress ends `cancelled` at its next
 * checkpoint write or poll; a suspended, failed or interrupted one ends `cancelled` when it is resumed.
 */
export async function cancelWorkflow(input: CancelWorkflowInput): Promise<CancelWorkflowResult> {
  const { workflowId, runId, ownership, signal } = input;
  const checkpoints = input.checkpoints ?? storeCheckpoints(input.prism);
  if (!checkpoints) throw new WorkflowCheckpointError("cancelWorkflow needs `checkpoints` or a `prism` package API that provides them");
  if (!checkpoints.requestCancel || !checkpoints.isCancelRequested) {
    throw new WorkflowCheckpointError("The checkpoint adapter cannot store a cancel request", "ERR_PRISM_WORKFLOW_CANCEL_UNSUPPORTED");
  }
  const key = { workflowId, runId, ownership, signal };
  // The request's own key has no owner in it, so writing one for a run that is not the caller's would block its owner.
  const record = await checkpoints.load(key);
  if (!record || !ownershipExactlyMatches(ownership, record.ownership)) {
    throw new WorkflowCheckpointError(`No checkpoint for workflow ${workflowId} run ${runId}`);
  }
  const { status, compensation } = record.value;
  if (compensation || isFinished(record.value)) return { requested: false, status };
  await checkpoints.requestCancel(key);
  return { requested: true, status };
}

/**
 * Reads the stored request and stops the run when there is one. It never throws, so the write that finds the request
 * still records the node that just finished.
 */
export async function checkCancel(state: SchedulerState, options: RunWorkflowOptions): Promise<void> {
  if (!options.checkpoints?.isCancelRequested || state.status !== "running") return;
  const requested = await options.checkpoints
    .isCancelRequested({ workflowId: state.workflow.id, runId: state.runId, ownership: options.ownership, signal: options.signal })
    .catch(ignore("the next write or poll asks again"));
  if (!requested) return;
  state.cancelRequested = true;
  if (state.status !== "running") return;
  state.status = "cancelled";
  if (!state.runAbort.signal.aborted) state.runAbort.abort(new WorkflowCancelledError(`Workflow run ${state.runId} was cancelled`));
}

/** A node can run for hours between two checkpoint writes, so the run also asks on a timer. Returns the stop function. */
export function pollCancel(state: SchedulerState, options: RunWorkflowOptions): () => void {
  if (options.nestedDepth || !options.checkpoints?.isCancelRequested) return () => undefined;
  let asking = false;
  const timer = setInterval(
    () => {
      if (asking) return;
      asking = true;
      void checkCancel(state, options).finally(() => {
        asking = false;
      });
    },
    Math.min(MAX_TIMER_MS, Math.max(1, Math.floor((options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS) / 2))),
  );
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Deletes a request the run has read once no resume needs it any more. */
export async function clearCancel(state: SchedulerState, options: RunWorkflowOptions): Promise<void> {
  if (!state.cancelRequested || !isFinished(state)) return;
  await options.checkpoints
    ?.clearCancelRequest?.({ workflowId: state.workflow.id, runId: state.runId, ownership: options.ownership })
    .catch(ignore("the stored end of the run counts, with or without the request"));
}
