/** main (0.2.5 plan 025 Task 1 split). Moved verbatim from run.ts; public surface unchanged behind the barrel. */

import type { JsonObject } from "@arnilo/prism";
import { runCheckpointRestoreHooks } from "../checkpoint-restore.js";
import { buildGraph } from "../define.js";
import { WorkflowCheckpointError, WorkflowRuntimeError } from "../errors.js";
import { DEFAULT_MAX_FAN_OUT, validateWorkflowLimit, WORKFLOW_CHECKPOINT_SCHEMA_VERSION } from "../limits.js";
import { LeaseConflictError } from "../memory-leases.js";
import { createWorkflowRuntime, storeCheckpoints } from "../services.js";
import type {
  RunWorkflowOptions,
  WorkflowCheckpointAdapter,
  WorkflowCheckpointValue,
  WorkflowDefinition,
  WorkflowLoopIterationRecord,
  WorkflowNodeDefinition,
  WorkflowNodeStatus,
  WorkflowResumeRecord,
  WorkflowRunResult,
  WorkflowRunStatus,
  WorkflowSuspension,
  WorkflowSuspensionDescriptor,
} from "../types.js";
import {
  childRunId,
  combineSignals,
  createRunId,
  hashWorkflowDefinition,
  nodeIdempotency,
  nowIso,
  ownershipExactlyMatches,
  redactValue,
} from "../util.js";
import { cloneState, deserializePendingActivations, parseStateHistory, resultFromRecord } from "./checkpoint.js";
import { executeScheduler } from "./scheduler.js";
import { clearOwnedSuspensions, readSuspensions, selectResumeTarget, suspensionOwner } from "./suspensions.js";

export interface RuntimeNodeState {
  nodeId: string;
  status: WorkflowNodeStatus;
  output?: unknown;
  error?: { message: string; code?: string | number };
  attempt?: number;
  sessionId?: string;
  leafId?: string;
  runId?: string;
  /** The worktree an in-flight agent node runs in. */
  worktree?: { path: string; branch: string };
  /** Set only by `resumeWorkflow`: the next agent attempt reopens `sessionId` instead of opening a session. */
  resumeSession?: boolean;
  stateVersionBefore?: number;
  iteration?: number;
  lastOutput?: unknown;
  currentIterationStateVersionBefore?: number;
  iterations?: WorkflowLoopIterationRecord[];
}

export interface SchedulerState {
  workflow: WorkflowDefinition;
  runId: string;
  definitionHash: string;
  status: WorkflowRunStatus;
  version: number;
  createdAt: string;
  workflowInput: unknown;
  nodes: Map<string, RuntimeNodeState>;
  outputs: Map<string, unknown>;
  remainingIndegree: Map<string, number>;
  successors: ReadonlyMap<string, readonly string[]>;
  predecessors: ReadonlyMap<string, readonly string[]>;
  ready: string[];
  running: Set<string>;
  skipped: Set<string>;
  completed: Set<string>;
  conditionalSkip: Map<string, Set<string>>;
  /** Pending suspensions by node id (child-qualified for a nested run), in request order. */
  suspensions: Map<string, WorkflowSuspensionDescriptor>;
  /** Agent nodes waiting on a busy profile: they hold no slot, but the run is not done while they wait. */
  pacing: Set<string>;
  /** Called whenever a node settles, so a paced node can try again. */
  progress: Set<() => void>;
  /** The scheduler's concurrency, so a paced node re-takes a slot only when one is free. */
  concurrency?: number;
  /**
   * The approval not yet used: set by a resume and cleared when the node it released settles (succeeded,
   * failed, denied, or suspended again), so a later visit of that node asks again. Persisted while set.
   */
  resume?: WorkflowResumeRecord;
  /** The resume this `resumeWorkflow` call applied, reported in the result and the `workflow_resumed` event. */
  resumed?: WorkflowResumeRecord;
  /** Plan 094 Task 3: audit of the restore hooks that ran before this scheduler took over. */
  restore?: import("@arnilo/prism").CheckpointRestoreAudit;
  resumeInput?: unknown;
  state: JsonObject;
  stateVersion: number;
  stateHistory: Map<number, JsonObject>;
  lineage?: import("../types.js").WorkflowReplayLineage;
  checkpointChain: Promise<void>;
  stateChain: Promise<void>;
  superstep?: number;
  pendingActivations?: Map<string, { from: Set<string>; round: number }>;
}

/** Return from a workflow node to pause durably before its side effect. */
export function suspend<ResumeInput = unknown>(input: {
  readonly reason: string;
  readonly data?: unknown;
  readonly resumeSchema?: import("@arnilo/prism").JsonObject;
}): WorkflowSuspension<ResumeInput> {
  if (!input.reason.trim()) {
    throw new WorkflowRuntimeError("Suspension reason is required", "ERR_PRISM_WORKFLOW_SUSPEND");
  }
  return Object.freeze({ type: "workflow_suspend", ...input });
}

export async function runWorkflow(
  workflow: WorkflowDefinition,
  input: unknown,
  options: RunWorkflowOptions = {},
): Promise<WorkflowRunResult> {
  validateRunOptions(options);
  const checkpoints = options.checkpoints ?? storeCheckpoints(options.prism ?? options.parent?.prism);
  if (checkpoints && !options.checkpoints) options = { ...options, checkpoints };
  const runId = options.runId ?? createRunId();
  const definitionHash = hashWorkflowDefinition(workflow);
  const graph = buildGraph(workflow);
  const createdAt = nowIso();
  const initialState = redactValue(cloneState(options.initialState ?? workflow.state?.initial ?? {}), options.redactor);

  const nodes = new Map<string, RuntimeNodeState>();
  for (const nodeId of Object.keys(workflow.nodes)) {
    nodes.set(nodeId, { nodeId, status: "pending" });
  }

  const remainingIndegree = new Map(graph.indegree);
  const ready: string[] = [];
  const reachableFromSource = new Set<string>();

  for (const [nodeId, degree] of remainingIndegree) {
    if (degree === 0) {
      ready.push(nodeId);
      nodes.get(nodeId)!.status = "ready";
      const queue = [nodeId];
      while (queue.length > 0) {
        const curr = queue.shift();
        if (!curr) break;
        reachableFromSource.add(curr);
        for (const next of graph.successors.get(curr) ?? []) {
          if (!reachableFromSource.has(next)) {
            reachableFromSource.add(next);
            queue.push(next);
          }
        }
      }
    }
  }

  if (workflow.execution === "supersteps") {
    for (const [nodeId, node] of Object.entries(workflow.nodes)) {
      if (node.activation === "any" && !reachableFromSource.has(nodeId)) {
        ready.push(nodeId);
        const nodeState = nodes.get(nodeId);
        if (nodeState) nodeState.status = "ready";
      }
    }
  }
  ready.sort((a, b) => a.localeCompare(b));

  const state: SchedulerState = {
    workflow,
    runId,
    definitionHash,
    status: "running",
    version: 0,
    createdAt,
    workflowInput: input,
    nodes,
    outputs: new Map(),
    remainingIndegree,
    successors: graph.successors,
    predecessors: graph.predecessors,
    ready,
    running: new Set(),
    skipped: new Set(),
    completed: new Set(),
    conditionalSkip: new Map(),
    suspensions: new Map(),
    pacing: new Set(),
    progress: new Set(),
    state: initialState,
    stateVersion: 0,
    stateHistory: new Map([[0, initialState]]),
    checkpointChain: Promise.resolve(),
    stateChain: Promise.resolve(),
    superstep: workflow.execution === "supersteps" ? 0 : undefined,
    pendingActivations: workflow.execution === "supersteps" ? new Map() : undefined,
  };

  return executeScheduler(state, options);
}

const DEFAULT_LEASE_TTL_MS = 30_000;

/**
 * Resumes a run after a process kill or a review. With `leases` (or `prism`, which resolves the
 * registered `leases` service) one resumer claims the run; a second gets `LeaseConflictError`. The lease
 * is renewed at half its TTL, its fencing token guards every checkpoint write, and it is released at the end.
 */
export async function resumeWorkflow(
  workflow: WorkflowDefinition,
  ref: string | { readonly runId: string; readonly workflowId?: string },
  options: RunWorkflowOptions,
): Promise<WorkflowRunResult> {
  const target = typeof ref === "string" ? { runId: ref } : ref;
  const runtime = options.prism ? createWorkflowRuntime(options.prism) : undefined;
  const checkpoints = options.checkpoints ?? runtime?.checkpoints;
  if (!checkpoints) {
    throw new WorkflowCheckpointError("resumeWorkflow needs `checkpoints` or a `prism` package API that provides them");
  }
  const resolved = { ...options, checkpoints };
  const leases = options.leases ?? (options.nestedDepth ? undefined : runtime?.leases);
  if (!leases) return resumeUnleased(workflow, target, resolved);
  validateRunOptions(options);
  const workflowId = target.workflowId ?? workflow.id;
  const ttlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const key = { namespace: "workflow-run", key: `${workflowId}/${target.runId}`, ...options.ownership };
  const ownerId = options.ownerId ?? createRunId();
  const lease = await leases.tryAcquireLease({ ...key, ownerId, ttlMs, signal: options.signal });
  if (!lease) throw new LeaseConflictError(`Workflow run ${target.runId} is already claimed by another resumer`);
  let lost = false;
  const lostRun = new AbortController();
  const renew = setInterval(
    () => {
      void leases
        .renewLease({ ...key, ownerId, token: lease.token, ttlMs })
        .then((renewed) => renewed ?? Promise.reject(new Error("lease lost")))
        .catch(() => {
          lost = true;
          lostRun.abort(new WorkflowCheckpointError("Workflow lease lost; the run stopped"));
        });
    },
    Math.max(1, Math.floor(ttlMs / 2)),
  );
  renew.unref?.();
  try {
    return await resumeUnleased(workflow, target, {
      ...resolved,
      signal: combineSignals([options.signal, lostRun.signal]),
      fencingToken: lease.fencingToken,
      checkpointGuard: () => !lost && (options.checkpointGuard?.() ?? true),
    });
  } finally {
    clearInterval(renew);
    await leases.releaseLease({ ...key, ownerId, token: lease.token }).catch(() => undefined);
  }
}

async function resumeUnleased(
  workflow: WorkflowDefinition,
  ref: { readonly runId: string; readonly workflowId?: string },
  options: RunWorkflowOptions & { readonly checkpoints: WorkflowCheckpointAdapter },
): Promise<WorkflowRunResult> {
  validateRunOptions(options);
  const workflowId = ref.workflowId ?? workflow.id;
  const record = await options.checkpoints.load({
    workflowId,
    runId: ref.runId,
    ownership: options.ownership,
    signal: options.signal,
  });
  if (!record) {
    throw new WorkflowCheckpointError(`No checkpoint for workflow ${workflowId} run ${ref.runId}`);
  }
  if (!ownershipExactlyMatches(options.ownership, record.ownership)) {
    throw new WorkflowCheckpointError("Checkpoint tenant/ownership mismatch on resume");
  }
  if (record.value.schemaVersion < 1 || record.value.schemaVersion > WORKFLOW_CHECKPOINT_SCHEMA_VERSION) {
    throw new WorkflowCheckpointError(`Unsupported checkpoint schemaVersion ${record.value.schemaVersion}`);
  }
  const definitionHash = hashWorkflowDefinition(workflow);
  if (record.value.definitionHash !== definitionHash) {
    throw new WorkflowCheckpointError("Workflow definition hash mismatch on resume");
  }
  if (record.value.status === "succeeded" || record.value.status === "denied") {
    if (options.resume) {
      throw new WorkflowCheckpointError(`Workflow run is already ${record.value.status}`);
    }
    return resultFromRecord(workflow.id, record);
  }
  // A node left "running" means the process died inside it: its own policy decides what happens.
  const interrupted = Object.entries(record.value.nodes).filter(
    ([nodeId, node]) =>
      node.status === "running" &&
      workflow.nodes[nodeId] !== undefined &&
      !(workflow.nodes[nodeId]?.kind === "loop" && node.iterations?.at(-1)?.done && node.iteration === node.iterations.length),
  );
  const refusedBefore = Object.entries(record.value.nodes).find(
    ([, node]) => node.status === "failed" && node.error?.code === "not_idempotent",
  );
  if (refusedBefore) {
    throw new WorkflowRuntimeError(refusedBefore[1].error!.message, "not_idempotent");
  }
  const refused = interrupted.find(([nodeId]) => nodeIdempotency(workflow.nodes[nodeId]!) === "fail");
  if (refused) {
    const [nodeId, node] = refused;
    const error = { message: `Node "${nodeId}" was interrupted and is not idempotent`, code: "not_idempotent" };
    await options.checkpoints.save({
      workflowId,
      runId: record.runId,
      version: record.version + 1,
      expectedVersion: record.version,
      fencingToken: options.fencingToken ?? record.fencingToken,
      ownership: options.ownership,
      value: {
        ...record.value,
        status: "failed",
        updatedAt: nowIso(),
        nodes: { ...record.value.nodes, [nodeId]: { ...node, status: "failed", error } },
      },
      signal: options.signal,
    });
    throw new WorkflowRuntimeError(error.message, "not_idempotent");
  }

  let resumeRecord: WorkflowResumeRecord | undefined;
  const pending = readSuspensions(record.value);
  if (record.value.status === "suspended" && pending.size === 0) {
    throw new WorkflowCheckpointError("Suspended checkpoint has no suspension descriptor");
  }
  // A run killed while other branches still ran holds suspensions under status "running": it resumes without
  // input, and those nodes stay suspended. A "suspended" run needs input for one of them.
  if (record.value.status === "suspended" && !options.resume) {
    throw new WorkflowCheckpointError("Suspended workflow requires resume input");
  }
  if (options.resume && pending.size > 0) {
    const suspension = selectResumeTarget(pending, options.resume.nodeId);
    if (options.resume.expectedVersion !== record.version) {
      throw new WorkflowCheckpointError(`Stale resume version ${options.resume.expectedVersion} (current ${record.version})`);
    }
    if (suspension.resumeSchema && !options.validateResume) {
      throw new WorkflowCheckpointError("Suspension resumeSchema requires validateResume");
    }
    await options.validateResume?.({
      value: options.resume.input,
      schema: suspension.resumeSchema,
      suspension,
    });
    resumeRecord = {
      ...options.resume,
      nodeId: suspension.nodeId,
      resumedAt: nowIso(),
    };
  } else if (options.resume) {
    throw new WorkflowCheckpointError("Resume input is only valid for a suspended workflow");
  }

  // The node the resume releases: the suspended node itself, or the workflowNode whose child run holds it.
  const owner = resumeRecord ? suspensionOwner(workflow, resumeRecord.nodeId) : undefined;
  // A resume without input reloads the saved approval only while its node has not settled (the process died
  // between the resume and the node's end); a settled node used it, and a revisit must ask again.
  const savedResume = record.value.resume;
  const savedOwner = savedResume ? suspensionOwner(workflow, savedResume.nodeId)?.nodeId : undefined;
  const savedStatus = savedOwner === undefined ? undefined : record.value.nodes[savedOwner]?.status;
  const resumed =
    resumeRecord ??
    (savedResume?.decision === "approve" && (savedStatus === "ready" || savedStatus === "running" || savedStatus === "aborted")
      ? savedResume
      : undefined);
  if (resumeRecord && !owner) throw new WorkflowCheckpointError(`Suspension "${resumeRecord.nodeId}" names no node of this workflow`);
  const suspensions = new Map(pending);
  if (owner && resumeRecord?.decision === "approve") clearOwnedSuspensions(workflow, suspensions, owner.nodeId);
  if (resumeRecord?.decision === "deny") suspensions.delete(resumeRecord.nodeId);

  const graph = buildGraph(workflow);
  const nodes = new Map<string, RuntimeNodeState>();
  const outputs = new Map<string, unknown>();
  const completed = new Set<string>();
  const skipped = new Set<string>();
  const remainingIndegree = new Map(graph.indegree);
  const interruptedFresh = new Set<string>();

  for (const nodeId of Object.keys(workflow.nodes)) {
    const saved = record.value.nodes[nodeId];
    let status = saved?.status ?? "pending";
    const wasInterrupted = interrupted.some(([id]) => id === nodeId);
    // Only the resumed node leaves "suspended"; every other suspended node keeps waiting for its own answer.
    const released = owner?.nodeId === nodeId;
    // Resume retries failed/aborted/interrupted nodes; succeeded/skipped stay terminal.
    if (status === "running" || status === "failed" || status === "aborted") {
      status = "ready";
    }
    // An interrupted agent node continues its own session (and worktree) unless it is marked "rerun";
    // an approved suspended one continues the child's suspended run.
    const sameSession =
      workflow.nodes[nodeId]?.kind === "agent" &&
      saved?.sessionId !== undefined &&
      ((wasInterrupted && nodeIdempotency(workflow.nodes[nodeId]!) === "resume-session") ||
        (saved.status === "suspended" && released && resumeRecord?.decision === "approve"));
    if (wasInterrupted && !sameSession && workflow.nodes[nodeId]?.kind === "agent") interruptedFresh.add(nodeId);
    if (status === "suspended" && released && resumeRecord?.decision === "approve") status = "ready";
    if (status === "suspended" && released && resumeRecord?.decision === "deny") status = "denied";
    nodes.set(nodeId, {
      nodeId,
      status,
      output: status === "ready" ? undefined : saved?.output,
      error: status === "ready" ? undefined : saved?.error,
      attempt: status === "ready" ? undefined : saved?.attempt,
      sessionId: interruptedFresh.has(nodeId) ? undefined : saved?.sessionId,
      leafId: interruptedFresh.has(nodeId) ? undefined : saved?.leafId,
      runId: saved?.runId,
      ...(saved?.worktree && !interruptedFresh.has(nodeId) ? { worktree: { ...saved.worktree } } : {}),
      ...(sameSession ? { resumeSession: true } : {}),
      stateVersionBefore: saved?.stateVersionBefore,
      iteration: saved?.iteration,
      lastOutput: saved?.lastOutput ?? saved?.iterations?.at(-1)?.output,
      iterations: saved?.iterations?.map((iteration) => ({ ...iteration })),
    });
    if (status === "succeeded" && saved?.output !== undefined) outputs.set(nodeId, saved.output);
    if (status === "succeeded" || status === "skipped" || status === "denied") {
      completed.add(nodeId);
      if (status === "skipped") skipped.add(nodeId);
      for (const next of graph.successors.get(nodeId) ?? []) {
        remainingIndegree.set(next, Math.max(0, (remainingIndegree.get(next) ?? 0) - 1));
      }
    }
  }

  const ready = resumeReadySet({
    mode: workflow.execution === "supersteps" ? "supersteps" : "dag",
    readyNodeIds: record.value.readyNodeIds,
    saved: record.value.nodes,
    nodes,
    remainingIndegree,
    completed,
    interrupted: interrupted.map(([nodeId]) => nodeId),
    ...(resumeRecord?.decision === "approve" && owner ? { owner: owner.nodeId } : {}),
  });
  ready.sort((a, b) => a.localeCompare(b));

  // Plan 094 Task 3: restore external state (git commit, document versions) before the scheduler
  // writes anything. Hooks see the checkpoint's sidecar map and must all succeed; a failure throws
  // and leaves the checkpoint untouched, resumable, and never half-applied.
  const restoreHooks = options.restoreHooks ?? [];
  const restore = restoreHooks.length
    ? await runCheckpointRestoreHooks(
        restoreHooks,
        {
          workflowId,
          runId: record.runId,
          version: record.version,
          status: record.value.status,
          ...(record.value.metadata ? { metadata: record.value.metadata } : {}),
          checkpoint: record,
        },
        { timeoutMs: options.restoreHookTimeoutMs, signal: options.signal, redactor: options.redactor },
      )
    : undefined;

  const state: SchedulerState = {
    workflow,
    runId: record.runId,
    definitionHash,
    status: resumeRecord?.decision === "deny" ? "denied" : "running",
    version: record.version,
    createdAt: record.value.createdAt,
    workflowInput: record.value.workflowInput,
    nodes,
    outputs,
    remainingIndegree,
    successors: graph.successors,
    predecessors: graph.predecessors,
    ready,
    running: new Set(),
    skipped,
    completed,
    conditionalSkip: new Map(),
    suspensions,
    pacing: new Set(),
    progress: new Set(),
    // A deny settles its node now; an approval stays live until the released node settles.
    resume: resumeRecord?.decision === "deny" ? undefined : redactValue(resumed, options.redactor),
    resumed: redactValue(resumed, options.redactor),
    ...(restore ? { restore } : {}),
    resumeInput: resumed?.input,
    state: cloneState(record.value.state ?? {}),
    stateVersion: record.value.stateVersion ?? 0,
    stateHistory: parseStateHistory(record.value.stateHistory, record.value.state ?? {}),
    lineage: record.value.lineage,
    superstep: record.value.execution?.superstep ?? (workflow.execution === "supersteps" ? 0 : undefined),
    pendingActivations: record.value.execution?.pending
      ? deserializePendingActivations(record.value.execution.pending)
      : workflow.execution === "supersteps"
        ? new Map()
        : undefined,
    checkpointChain: Promise.resolve(),
    stateChain: Promise.resolve(),
  };

  const result = await executeScheduler(state, {
    ...options,
    // Plan 094 Task 2: the sidecar map survives a resume the host does not re-state, mirroring
    // agent-run records (checkpoint writes would otherwise drop it).
    metadata: options.metadata ?? record.value.metadata,
    fencingToken: options.fencingToken ?? record.fencingToken,
  });
  if (resumeRecord?.decision === "deny" && owner) {
    const nested = workflow.nodes[owner.nodeId];
    if (nested?.kind === "workflow") {
      // The visit the suspended node was on: a suspension does not advance its iteration.
      const childId = childRunId(record.runId, owner.nodeId, record.value.nodes[owner.nodeId]?.iteration ?? 0);
      const child = await options.checkpoints.load({
        workflowId: nested.workflow.id,
        runId: childId,
        ownership: options.ownership,
        signal: options.signal,
      });
      if (child?.value.status === "suspended") {
        await resumeWorkflow(
          nested.workflow,
          { workflowId: nested.workflow.id, runId: childId },
          {
            ...options,
            checkpoints: options.checkpoints,
            resume: {
              ...(owner.child === undefined ? {} : { nodeId: owner.child }),
              decision: "deny",
              expectedVersion: child.version,
            },
            nestedDepth: (options.nestedDepth ?? 0) + 1,
          },
        );
      }
    }
  }
  return result;
}

/**
 * The nodes a resume schedules first, marked "ready" in `nodes`.
 *
 * DAG mode rebuilds the set from the remaining indegrees: there an unselected `conditional` branch is recorded
 * `skipped`, so every node whose predecessors are all done was selected. Superstep mode (routes, gates, cycles)
 * records no `skipped` for an unselected successor, so an indegree rebuild would run branches the run never
 * selected; there the checkpoint's own ready set is authoritative (an aborted wave keeps its selected nodes in
 * it), plus the interrupted nodes, the failed nodes (resume retries them), and the released owner. Pending
 * activations are restored separately and scheduled by the superstep scheduler.
 */
export function resumeReadySet(input: {
  readonly mode: "dag" | "supersteps";
  readonly readyNodeIds: readonly string[];
  readonly saved: WorkflowCheckpointValue["nodes"];
  readonly nodes: Map<string, RuntimeNodeState>;
  readonly remainingIndegree: ReadonlyMap<string, number>;
  readonly completed: ReadonlySet<string>;
  readonly interrupted: readonly string[];
  readonly owner?: string;
}): string[] {
  const { nodes } = input;
  const schedulable = (nodeId: string): boolean => {
    const status = nodes.get(nodeId)?.status;
    return status === "ready" || status === "pending";
  };
  const ready = new Set(input.readyNodeIds.filter(schedulable));
  if (input.mode === "dag") {
    for (const [nodeId, degree] of input.remainingIndegree) {
      if (degree === 0 && schedulable(nodeId) && !input.completed.has(nodeId)) ready.add(nodeId);
    }
  } else {
    for (const [nodeId, saved] of Object.entries(input.saved)) {
      if (saved.status === "failed" && schedulable(nodeId)) {
        ready.add(nodeId);
      }
    }
  }
  for (const nodeId of input.interrupted) {
    if (nodes.get(nodeId)?.status === "ready") ready.add(nodeId);
  }
  if (input.owner !== undefined) ready.add(input.owner);
  for (const nodeId of ready) {
    const node = nodes.get(nodeId);
    if (node) node.status = "ready";
  }
  return [...ready].sort((a, b) => a.localeCompare(b));
}

export function resolveMaxFanOut(workflow: WorkflowDefinition, node: WorkflowNodeDefinition): number {
  if (node.kind !== "fan_out") return DEFAULT_MAX_FAN_OUT;
  const workflowLimit = workflow.limits?.maxFanOut ?? DEFAULT_MAX_FAN_OUT;
  return Math.min(node.maxFanOut ?? workflowLimit, workflowLimit);
}

function validateRunOptions(options: RunWorkflowOptions): void {
  if (options.concurrency !== undefined) {
    validateWorkflowLimit("concurrency", options.concurrency);
  }
  if (options.nestedDepth !== undefined && (!Number.isSafeInteger(options.nestedDepth) || options.nestedDepth < 0)) {
    throw new WorkflowRuntimeError("nestedDepth must be a non-negative safe integer");
  }
  if (options.nestedDepthLimit !== undefined) {
    validateWorkflowLimit("nestedDepthLimit", options.nestedDepthLimit);
  }
}
