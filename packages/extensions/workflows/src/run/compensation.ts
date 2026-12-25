/** Saga compensation: undoes the completed steps of a run that failed, was denied or was cancelled. */
import { ignore } from "@arnilo/prism/util";
import { compensationReason } from "../checkpoint-restore.js";
import type { WorkflowRuntimeError } from "../errors.js";
import { landedOutput } from "../nodes/speculate.js";
import type {
  RunWorkflowOptions,
  WorkflowCheckpointValue,
  WorkflowCompensable,
  WorkflowCompensationResult,
  WorkflowCompletionRecord,
  WorkflowDefinition,
  WorkflowEventInput,
  WorkflowNodeCheckpoint,
  WorkflowNodeDefinition,
} from "../types.js";
import { childRunId, errorCode, workflowLoopIterationId } from "../util.js";
import { fitsWithUndoMarks, persistCheckpoint } from "./checkpoint.js";
import { endUnfinishedRun, type RuntimeNodeState, type SchedulerState } from "./main.js";
import { neverStarted } from "./migrate-graph.js";
import { createContext } from "./node-execution.js";
import { SUSPENSION_PATH_SEPARATOR } from "./suspensions.js";

type Failures = WorkflowCompensationResult["failed"];

/** Stands in for a message that would leave no room to store that the steps were undone. */
export const ERROR_TOO_LARGE = "error too large to store";

/** The step that undoes `node`: its own, or the body's of a loop with a body. */
export function compensableOf(node: WorkflowNodeDefinition | undefined): WorkflowCompensable | undefined {
  const step = node?.kind === "loop" && node.body ? node.body : node;
  return step && "compensate" in step && step.compensate ? step : undefined;
}

/** True when nothing is left to do for a run: no node to run and no step to undo. A failed run may be retried. */
export function isFinished(run: Pick<WorkflowCheckpointValue, "status" | "compensation">): boolean {
  if (run.compensation) return run.compensation.done;
  return run.status === "succeeded" || run.status === "denied" || run.status === "cancelled";
}

/** Notes a completion to undo later; undefined for a node without `compensate`. */
export function recordCompletion(state: SchedulerState, nodeId: string, iteration: number): WorkflowCompletionRecord | undefined {
  if (!compensableOf(state.workflow.nodes[nodeId])) return undefined;
  const entry: WorkflowCompletionRecord = { nodeId, iteration };
  state.completions = [...state.completions, entry];
  // A loop iteration can end after its node timed out and the other steps were undone.
  if (state.compensation?.done) state.compensation = { ...state.compensation, done: false };
  return entry;
}

/** A merge that landed although its `speculate` node did not settle (a timeout, or a kill) is a completed step too. */
export function noteLandedMerges(state: SchedulerState): void {
  // An aborted run can be resumed; the node then settles with that merge.
  if (state.status !== "failed" && state.status !== "denied" && state.status !== "cancelled") return;
  for (const node of landedMerges(state.workflow, state.nodes.values())) {
    const iteration = node.iteration ?? 0;
    const noted = state.completions.some((entry) => entry.nodeId === node.nodeId && entry.iteration === iteration);
    if (!noted) recordCompletion(state, node.nodeId, iteration);
  }
}

function landedMerges<Node extends RuntimeNodeState | WorkflowNodeCheckpoint>(
  workflow: WorkflowDefinition,
  nodes: Iterable<Node>,
): readonly Node[] {
  return [...nodes].filter((node) => compensableOf(workflow.nodes[node.nodeId]) && landedOutput(node) !== undefined);
}

/** The failed node whose failure every resume repeats: such a run is over, although it can be resumed. */
export function finalFailure<Node extends RuntimeNodeState | WorkflowNodeCheckpoint>(nodes: Iterable<Node>): Node | undefined {
  return [...nodes].find(
    ({ status, error }) =>
      status === "failed" && (error?.code === "not_idempotent" || error?.code === "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS"),
  );
}

/** True when a run that is over has a step to undo, its own or one of a nested run under way. */
export function hasStepsToUndo(
  workflow: WorkflowDefinition,
  completions: WorkflowCheckpointValue["completions"],
  nodes: Iterable<RuntimeNodeState | WorkflowNodeCheckpoint>,
): boolean {
  if (completions?.some((entry) => !entry.compensated)) return true;
  const saved = [...nodes];
  if (landedMerges(workflow, saved).length > 0) return true;
  return nestedUnderWay(workflow, saved).some(({ node }) => declaresCompensation(node.workflow));
}

/** The write that first stores the run's end also stores that its steps are to be undone, so a crash cannot lose that. */
export function openCompensation(state: SchedulerState, options: Pick<RunWorkflowOptions, "checkpoints">): void {
  const { status, workflow, completions } = state;
  if (state.compensation || (status !== "failed" && status !== "denied" && status !== "cancelled")) return;
  const nodes = [...state.nodes.values()];
  // A failed run that can be retried needs its unfinished nested runs.
  const retryable = status === "failed" && options.checkpoints !== undefined && !finalFailure(nodes);
  const undo =
    completions.length > 0 ||
    (!retryable && hasStepsToUndo(workflow, completions, nodes)) ||
    (status === "cancelled" && nestedUnderWay(workflow, nodes).length > 0);
  if (undo) state.compensation = { cause: status, done: false };
}

/** Stores the failure of the run with its compensation record, unless a failed node holds it already. */
export function noteFailure(state: SchedulerState, options: RunWorkflowOptions, error: unknown): void {
  const { compensation, status } = state;
  if (!compensation || compensation.done || status !== "failed" || error === undefined) return;
  if ([...state.nodes.values()].some((node) => node.status === "failed")) return;
  const code = errorCode(error);
  const store = (message: string) => {
    state.compensation = { ...compensation, error: { message, ...(code === undefined ? {} : { code }) } };
  };
  store(compensationReason(error, options.redactor));
  if (!fitsWithUndoMarks(state, options, "record")) store(ERROR_TOO_LARGE);
}

export function declaresCompensation(workflow: WorkflowDefinition): boolean {
  return Object.values(workflow.nodes).some(
    (node) => compensableOf(node) || (node.kind === "workflow" && declaresCompensation(node.workflow)),
  );
}

/** True for a node that started and has not succeeded, so a nested run of its own may be unfinished. */
export const isUnderWay = (saved: RuntimeNodeState | WorkflowNodeCheckpoint): boolean =>
  saved.status !== "succeeded" && saved.status !== "skipped" && !neverStarted(saved);

export function nestedUnderWay(workflow: WorkflowDefinition, nodes: Iterable<RuntimeNodeState | WorkflowNodeCheckpoint>) {
  return [...nodes].flatMap((saved) => {
    const node = workflow.nodes[saved.nodeId];
    return node?.kind === "workflow" && isUnderWay(saved) ? [{ nodeId: saved.nodeId, node, visit: saved.iteration ?? 0 }] : [];
  });
}

/**
 * Ends the nested runs that `nodes` left unfinished; each undoes its own steps. Returns what could not be undone or
 * ended, under `<node>/<id>`.
 */
async function endNestedRuns(
  workflow: WorkflowDefinition,
  runId: string,
  nodes: Iterable<RuntimeNodeState | WorkflowNodeCheckpoint>,
  options: RunWorkflowOptions,
): Promise<Failures> {
  const { checkpoints, ownership } = options;
  const failed: Failures[number][] = [];
  if (!checkpoints) return failed;
  for (const { nodeId, node, visit } of nestedUnderWay(workflow, nodes)) {
    if (options.signal?.aborted) break;
    const childId = childRunId(runId, nodeId, visit);
    // The parent's metadata, resume and run id are not the child's.
    const childOptions = {
      ...options,
      checkpoints,
      metadata: undefined,
      resume: undefined,
      runId: undefined,
      nestedDepth: (options.nestedDepth ?? 0) + 1,
    };
    const load = () => checkpoints.load({ workflowId: node.workflow.id, runId: childId, ownership });
    try {
      let child = await load();
      if (!child) continue;
      let nested: Failures = [];
      if (child.value.status === "failed" && !child.value.compensation) {
        // It has no step to undo, but a run nested in it may.
        nested = await endNestedRuns(node.workflow, childId, Object.values(child.value.nodes), childOptions);
      } else {
        if (!isFinished(child.value)) {
          // A run that failed throws its failure again; what counts is whether the store says it is finished.
          const [ended] = await Promise.allSettled([endUnfinishedRun(node.workflow, childId, childOptions)]);
          child = (await load()) ?? child;
          if (!isFinished(child.value)) throw ended.status === "rejected" ? ended.reason : new Error("the nested run did not end");
        }
        nested = compensationReport(node.workflow, childId, child.value, ownership?.tenantId)?.failed ?? [];
      }
      failed.push(...underNode(nodeId, nested));
    } catch (error) {
      failed.push({ nodeId, message: compensationReason(error, options.redactor) });
    }
  }
  return failed;
}

/**
 * Without a store, the only record of a nested run is the state in this process. Undoes the steps of `child` when it
 * stopped before its end; returns what could not be undone.
 */
export async function endLiveRun(child: SchedulerState, options: RunWorkflowOptions): Promise<Failures> {
  if (!child.compensation && !isFinished(child) && hasStepsToUndo(child.workflow, child.completions, child.nodes.values())) {
    child.compensation = { cause: "cancelled", done: false };
  }
  const childOptions = {
    ...options,
    metadata: undefined,
    resume: undefined,
    runId: undefined,
    nestedDepth: (options.nestedDepth ?? 0) + 1,
  };
  await runCompensations(child, childOptions, async () => undefined);
  return compensationReport(child.workflow, child.runId, child, options.ownership?.tenantId)?.failed ?? [];
}

async function endLiveRuns(state: SchedulerState, options: RunWorkflowOptions): Promise<Failures> {
  const underWay = new Set(nestedUnderWay(state.workflow, state.nodes.values()).map(({ nodeId }) => nodeId));
  const failed: Failures[number][] = [];
  for (const { nodeId, child } of state.liveRuns) {
    if (options.signal?.aborted) break;
    if (underWay.has(nodeId)) failed.push(...underNode(nodeId, await endLiveRun(child, options)));
  }
  return failed;
}

function underNode(nodeId: string, failed: Failures): Failures {
  return failed.map((entry) => ({ ...entry, nodeId: `${nodeId}${SUSPENSION_PATH_SEPARATOR}${entry.nodeId}` }));
}

/**
 * Undoes every completion not yet undone, newest first, with one checkpoint write after each. An abort of the
 * caller's signal stops it before the next one; a resume continues there. Passes over one run never overlap.
 */
export function runCompensations(
  state: SchedulerState,
  options: RunWorkflowOptions,
  emit: (event: WorkflowEventInput) => Promise<void>,
): Promise<void> {
  const pass = (state.undo?.last ?? Promise.resolve()).then(() => undoCompletions(state, options, emit));
  state.undo = {
    last: pass.catch(ignore("the caller of the pass gets its error; a later pass still runs")),
    again: () => runCompensations(state, options, emit),
  };
  return pass;
}

async function undoCompletions(
  state: SchedulerState,
  options: RunWorkflowOptions,
  emit: (event: WorkflowEventInput) => Promise<void>,
): Promise<void> {
  if (!state.compensation || state.compensation.done || options.signal?.aborted) return;
  const nestedFailed = options.checkpoints
    ? await endNestedRuns(state.workflow, state.runId, state.nodes.values(), options)
    : await endLiveRuns(state, options);
  if (options.signal?.aborted) return;
  noteNestedFailures(state, options, nestedFailed);
  // Looked up again each time: a timed-out loop attempt can still add an iteration.
  for (let entry = newestOpen(state); entry; entry = newestOpen(state)) {
    if (options.signal?.aborted) return;
    const undone = await compensateEntry(state, entry, options);
    if (!undone) return;
    replaceEntry(state, entry, undone);
    if (!newestOpen(state)) state.compensation = { ...state.compensation, done: true };
    if (undone.error && !fitsWithUndoMarks(state, options)) {
      replaceEntry(state, undone, { ...undone, error: { message: ERROR_TOO_LARGE } });
    }
    await persistCheckpoint(state, options, emit);
  }
  if (state.compensation.done) return;
  state.compensation = { ...state.compensation, done: true };
  await persistCheckpoint(state, options, emit);
}

function noteNestedFailures(state: SchedulerState, options: RunWorkflowOptions, failed: Failures): void {
  if (!state.compensation) return;
  const { nestedFailed: _previous, ...record } = state.compensation;
  state.compensation = record;
  const [first] = failed;
  if (!first) return;
  const shorter: Failures[] = [
    failed,
    failed.map(({ nodeId }) => ({ nodeId, message: ERROR_TOO_LARGE })),
    [{ nodeId: first.nodeId, message: `${failed.length} errors too large to store` }],
  ];
  for (const nestedFailed of shorter) {
    state.compensation = { ...record, nestedFailed };
    if (fitsWithUndoMarks(state, options)) return;
  }
}

function newestOpen(state: SchedulerState): WorkflowCompletionRecord | undefined {
  return state.completions.filter((entry) => !entry.compensated).at(-1);
}

function replaceEntry(state: SchedulerState, entry: WorkflowCompletionRecord, next: WorkflowCompletionRecord): void {
  state.completions = state.completions.map((other) => (other === entry ? next : other));
}

/** The entry marked as undone; undefined when the caller aborted, so its outcome is unknown and it runs again. */
async function compensateEntry(
  state: SchedulerState,
  entry: WorkflowCompletionRecord,
  options: RunWorkflowOptions,
): Promise<WorkflowCompletionRecord | undefined> {
  const { nodeId, iteration } = entry;
  const nodeState = state.nodes.get(nodeId);
  const record = nodeState?.iterations?.find((item) => item.iteration === iteration);
  const step = compensableOf(state.workflow.nodes[nodeId]);
  const ctx = {
    ...createContext(state, nodeId, options, options.signal),
    resume: undefined,
    iteration,
    iterationId: workflowLoopIterationId(state.workflow.id, state.runId, nodeId, iteration, options.ownership?.tenantId),
  };
  try {
    if (!step?.compensate) throw new Error(`Node "${nodeId}" no longer has compensate()`);
    // Only a loop or a cycle keeps a record per completion.
    await step.compensate(ctx, record ? record.output : (landedOutput(nodeState) ?? nodeState?.output));
    return { ...entry, compensated: true };
  } catch (error) {
    if (options.signal?.aborted) return undefined;
    return { ...entry, compensated: true, error: { message: compensationReason(error, options.redactor) } };
  }
}

/** What the run result, or the error of a failed run, reports. */
export function compensationReport(
  workflow: WorkflowDefinition,
  runId: string,
  run: Pick<WorkflowCheckpointValue, "completions" | "compensation">,
  tenantId: string | undefined,
): WorkflowCompensationResult | undefined {
  if (!run.compensation) return undefined;
  const ran: string[] = [];
  const failed: Failures[number][] = [];
  for (const { nodeId, iteration, compensated, error } of [...(run.completions ?? [])].reverse()) {
    if (!compensated) continue;
    const id = workflow.nodes[nodeId]?.kind === "loop" ? workflowLoopIterationId(workflow.id, runId, nodeId, iteration, tenantId) : nodeId;
    if (error) failed.push({ nodeId: id, message: error.message });
    else ran.push(id);
  }
  return { ran, failed: [...(run.compensation.nestedFailed ?? []), ...failed] };
}

/** The failure that ended a run, as its nodes or its compensation record hold it. */
export function storedFailure(
  run: Pick<WorkflowCheckpointValue, "compensation">,
  nodes: Iterable<RuntimeNodeState | WorkflowNodeCheckpoint>,
): { readonly message: string; readonly code?: string | number } {
  return [...nodes].find((node) => node.status === "failed")?.error ?? run.compensation?.error ?? { message: "Workflow failed" };
}

/** The error of a nested run keeps that run's report unless this run has something to report itself. */
export function withCompensation(error: WorkflowRuntimeError, compensation: WorkflowCompensationResult | undefined): WorkflowRuntimeError {
  if (!compensation || (error.compensation && compensation.ran.length + compensation.failed.length === 0)) return error;
  return Object.assign(error, { compensation });
}
