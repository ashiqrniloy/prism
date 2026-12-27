/** checkpoint (0.2.5 plan 025 Task 1 split). Moved verbatim from run.ts; public surface unchanged behind the barrel. */
import type { JsonObject, SecretRedactor } from "@arnilo/prism";
import { ignore, utf8ByteLength } from "@arnilo/prism/util";
import {
  arrayByteLength,
  attachPreparedCheckpoint,
  type CachedItemPart,
  type CachedIterationPart,
  type CachedNodePart,
  type CheckpointParts,
  entryByteLength,
  getAdapterLimits,
  measureEnvelopeBytes,
  objectByteLength,
  type SerializedPart,
  serializePart,
} from "../checkpoint-core.js";
import { WorkflowCheckpointError } from "../errors.js";
import {
  DEFAULT_MAX_CHECKPOINT_BYTES,
  DEFAULT_MAX_NODE_OUTPUT_BYTES,
  WORKFLOW_CHECKPOINT_MAX_SCHEMA_VERSION,
  WORKFLOW_CHECKPOINT_SCHEMA_VERSION,
  WORKFLOW_LOOP_ITERATION_SCHEMA_VERSION,
} from "../limits.js";
import type {
  RunWorkflowOptions,
  WorkflowCheckpointRecord,
  WorkflowCheckpointValue,
  WorkflowDefinition,
  WorkflowEventInput,
  WorkflowExecutionCheckpoint,
  WorkflowExecutionPendingActivation,
  WorkflowLoopIterationRecord,
  WorkflowNodeCheckpoint,
  WorkflowNodeItemRecord,
  WorkflowRunResult,
  WorkflowSuspension,
} from "../types.js";
import { type MeasuredNodeOutput, measureJsonBytes, nowIso, redactValue, workflowLoopIterationId } from "../util.js";
import { checkCancel } from "./cancel.js";
import { compensableOf, compensationReport, declaresCompensation, openCompensation } from "./compensation.js";
import type { RuntimeNodeState, SchedulerState } from "./main.js";
import { firstSuspension, readSuspensions, suspensionOwner, suspensionsRecord } from "./suspensions.js";

/** UTF-8 bytes of the JSON literal `null`, the serialized placeholder of an unserializable iteration output. */
const NULL_JSON_BYTES = 4;

export function createCheckpointParts(redactor?: SecretRedactor): CheckpointParts {
  return {
    redactor,
    outputs: new Map(),
    lastOutputs: new Map(),
    iterations: new Map(),
    items: new Map(),
    history: new Map(),
    historyEntriesBytes: 0,
    nodes: new Map(),
    nodesEntriesBytes: 0,
    workflowInputCached: false,
    completedTracked: new Set(),
    completedIdsBytes: 0,
    completedNodeIds: [],
    adapterCaches: new WeakMap(),
  };
}

export function cacheNodeOutput(state: SchedulerState, nodeId: string, part: SerializedPart | undefined): void {
  if (part) {
    state.parts.outputs.set(nodeId, part);
  } else {
    state.parts.outputs.delete(nodeId);
  }
}

export function cacheNodeLastOutput(state: SchedulerState, nodeId: string, part: SerializedPart | undefined): void {
  if (part) {
    state.parts.lastOutputs.set(nodeId, part);
  } else {
    state.parts.lastOutputs.delete(nodeId);
  }
}

export function recordStateHistoryPart(
  parts: CheckpointParts,
  version: number,
  value: JsonObject,
  existing?: SerializedPart<JsonObject>,
): SerializedPart<JsonObject> {
  const part = existing ?? serializePart(value) ?? { value, json: "null", bytes: NULL_JSON_BYTES };
  const prev = parts.history.get(version);
  const key = String(version);
  const nextEntryBytes = entryByteLength(key, part.bytes);
  const prevEntryBytes = prev ? entryByteLength(key, prev.bytes) : 0;
  parts.history.set(version, part);
  parts.historyEntriesBytes += nextEntryBytes - prevEntryBytes;
  parts.stateHistoryObject = undefined;
  return part;
}

export function deleteStateHistoryPart(parts: CheckpointParts, version: number): void {
  const prev = parts.history.get(version);
  if (!prev) return;
  parts.historyEntriesBytes -= entryByteLength(String(version), prev.bytes);
  parts.history.delete(version);
  parts.stateHistoryObject = undefined;
}

function buildStateHistoryObject(parts: CheckpointParts): Readonly<Record<string, JsonObject>> {
  if (parts.stateHistoryObject) return parts.stateHistoryObject;
  const obj: Record<string, JsonObject> = {};
  for (const [version, part] of parts.history) {
    obj[String(version)] = part.value;
  }
  parts.stateHistoryObject = obj;
  return obj;
}

function resolveCurrentStatePart(state: SchedulerState, redactor?: SecretRedactor): SerializedPart<JsonObject> {
  const fromHistory = state.parts.history.get(state.stateVersion);
  if (fromHistory && fromHistory.value === state.state) {
    return fromHistory;
  }
  if (state.parts.currentStateSource === state.state && state.parts.currentStatePart) {
    return state.parts.currentStatePart;
  }
  const redacted = redactValue(state.state, redactor);
  const part = serializePart(redacted) ?? { value: redacted, json: "null", bytes: NULL_JSON_BYTES };
  state.parts.currentStateSource = state.state;
  state.parts.currentStatePart = part;
  return part;
}

function syncCompletedNodeIds(state: SchedulerState): { readonly ids: readonly string[]; readonly bytes: number } {
  const { parts, completed } = state;
  if (completed.size !== parts.completedTracked.size) {
    for (const id of completed) {
      if (!parts.completedTracked.has(id)) {
        parts.completedTracked.add(id);
        parts.completedIdsBytes += utf8ByteLength(JSON.stringify(id));
      }
    }
    parts.completedNodeIds = [...completed].sort((a, b) => a.localeCompare(b));
  }
  return {
    ids: parts.completedNodeIds,
    bytes: arrayByteLength(parts.completedIdsBytes, parts.completedNodeIds.length),
  };
}

function nodeMatchesCached(node: RuntimeNodeState, prev: CachedNodePart): boolean {
  const c = prev.checkpoint;
  if (
    node.status !== c.status ||
    node.output !== prev.sourceOutput ||
    node.attempt !== c.attempt ||
    node.sessionId !== c.sessionId ||
    node.leafId !== c.leafId ||
    node.runId !== c.runId ||
    node.stateVersionBefore !== c.stateVersionBefore ||
    node.iteration !== c.iteration ||
    node.visitStart !== c.visitStart ||
    node.lastOutput !== prev.sourceLastOutput ||
    node.items !== prev.sourceItems
  ) {
    return false;
  }
  if (node.error !== c.error && (node.error?.message !== c.error?.message || node.error?.code !== c.error?.code)) {
    return false;
  }
  if (node.worktree !== c.worktree && (node.worktree?.path !== c.worktree?.path || node.worktree?.branch !== c.worktree?.branch)) {
    return false;
  }
  const iterLen = node.iterations?.length ?? -1;
  if (iterLen !== prev.iterationCount) return false;
  if (iterLen > 0) {
    if (node.iterations![0] !== prev.firstIterationRef || node.iterations![iterLen - 1] !== prev.lastIterationRef) {
      return false;
    }
  }
  return true;
}

function serializeIterationRecord(
  iteration: WorkflowLoopIterationRecord,
  redactor: SecretRedactor | undefined,
  outputPart: SerializedPart | undefined,
  sourceOutput: unknown,
  lastOutputPart: SerializedPart | undefined,
  sourceLastOutput: unknown,
): CachedIterationPart {
  if (iteration.output === undefined) {
    const record: WorkflowLoopIterationRecord = {
      ...iteration,
      ...(iteration.worktree === undefined ? {} : { worktree: redactValue(iteration.worktree, redactor) }),
    };
    return { source: iteration, record, bytes: measureJsonBytes(record), outputBytes: 0 };
  }
  let iterOutputValue: unknown;
  let iterOutputPart: SerializedPart | undefined;
  if (outputPart && (iteration.output === outputPart.value || iteration.output === sourceOutput)) {
    iterOutputPart = outputPart;
    iterOutputValue = outputPart.value;
  } else if (lastOutputPart && (iteration.output === lastOutputPart.value || iteration.output === sourceLastOutput)) {
    iterOutputPart = lastOutputPart;
    iterOutputValue = lastOutputPart.value;
  } else {
    iterOutputValue = redactValue(iteration.output, redactor);
    iterOutputPart = serializePart(iterOutputValue);
  }
  const record: WorkflowLoopIterationRecord = { ...iteration, output: iterOutputValue };
  const bytes = iterOutputPart
    ? measureJsonBytes({ ...record, output: 0 }) + (iterOutputPart.bytes - 1)
    : measureJsonBytes({ ...record, output: undefined });
  return {
    source: iteration,
    record,
    bytes,
    outputBytes: iterOutputPart?.bytes ?? NULL_JSON_BYTES,
  };
}

function syncNodeIterations(
  state: SchedulerState,
  nodeId: string,
  iterations: readonly WorkflowLoopIterationRecord[] | undefined,
  redactor: SecretRedactor | undefined,
  outputPart: SerializedPart | undefined,
  sourceOutput: unknown,
  lastOutputPart: SerializedPart | undefined,
  sourceLastOutput: unknown,
): {
  readonly records?: readonly WorkflowLoopIterationRecord[];
  readonly arrayBytes?: number;
  readonly maxOutputBytes: number;
} {
  if (iterations === undefined) {
    state.parts.iterations.delete(nodeId);
    return { maxOutputBytes: 0 };
  }
  const prev = state.parts.iterations.get(nodeId);
  let next: CachedIterationPart[];
  // Fast path: single tail append (the normal loop / cyclic iteration step).
  if (
    prev &&
    iterations.length === prev.length + 1 &&
    (prev.length === 0 || (iterations[0] === prev[0]!.source && iterations[prev.length - 1] === prev[prev.length - 1]!.source))
  ) {
    const tail = serializeIterationRecord(
      iterations[iterations.length - 1]!,
      redactor,
      outputPart,
      sourceOutput,
      lastOutputPart,
      sourceLastOutput,
    );
    next = [...prev, tail];
  } else {
    const bySource = prev ? new Map(prev.map((item) => [item.source, item])) : undefined;
    next = iterations.map(
      (item) => bySource?.get(item) ?? serializeIterationRecord(item, redactor, outputPart, sourceOutput, lastOutputPart, sourceLastOutput),
    );
  }
  state.parts.iterations.set(nodeId, next);
  let sumBytes = 0;
  let maxOutputBytes = 0;
  const records: WorkflowLoopIterationRecord[] = new Array(next.length);
  for (let i = 0; i < next.length; i += 1) {
    const item = next[i]!;
    records[i] = item.record;
    sumBytes += item.bytes;
    if (item.outputBytes > maxOutputBytes) maxOutputBytes = item.outputBytes;
  }
  return {
    records,
    arrayBytes: arrayByteLength(sumBytes, next.length),
    maxOutputBytes,
  };
}

function serializeItemRecord(item: WorkflowNodeItemRecord, redactor: SecretRedactor | undefined): CachedItemPart {
  const base: WorkflowNodeItemRecord = {
    ...item,
    ...(item.error === undefined ? {} : { error: redactValue(item.error, redactor) }),
    ...(item.sessionId === undefined ? {} : { sessionId: redactValue(item.sessionId, redactor) }),
    ...(item.worktree === undefined ? {} : { worktree: redactValue(item.worktree, redactor) }),
  };
  const outputPart = serializePart(redactValue(item.output, redactor));
  if (!outputPart) return { source: item, record: base, bytes: measureJsonBytes(base), outputBytes: 0 };
  return {
    source: item,
    record: { ...base, output: outputPart.value },
    bytes: measureJsonBytes({ ...base, output: 0 }) + (outputPart.bytes - 1),
    outputBytes: outputPart.bytes,
  };
}

function syncNodeItems(
  state: SchedulerState,
  nodeId: string,
  items: readonly WorkflowNodeItemRecord[] | undefined,
  redactor: SecretRedactor | undefined,
): { readonly records?: readonly WorkflowNodeItemRecord[]; readonly arrayBytes?: number; readonly maxOutputBytes: number } {
  if (items === undefined) {
    state.parts.items.delete(nodeId);
    return { maxOutputBytes: 0 };
  }
  const bySource = new Map(state.parts.items.get(nodeId)?.map((part) => [part.source, part]));
  const parts = items.map((item) => bySource.get(item) ?? serializeItemRecord(item, redactor));
  state.parts.items.set(nodeId, parts);
  let sumBytes = 0;
  let maxOutputBytes = 0;
  for (const part of parts) {
    sumBytes += part.bytes;
    maxOutputBytes = Math.max(maxOutputBytes, part.outputBytes);
  }
  return { records: parts.map((part) => part.record), arrayBytes: arrayByteLength(sumBytes, parts.length), maxOutputBytes };
}

function resolveNodeOutputPart(
  state: SchedulerState,
  nodeId: string,
  node: RuntimeNodeState,
  redactor?: SecretRedactor,
): { readonly value: unknown; readonly part?: SerializedPart; readonly bytes: number } {
  if (node.output === undefined) {
    state.parts.outputs.delete(nodeId);
    return { value: undefined, bytes: 0 };
  }
  const cached = state.parts.outputs.get(nodeId);
  if (cached && cached.value === node.output) {
    return { value: cached.value, part: cached, bytes: cached.bytes };
  }
  const redacted = redactValue(node.output, redactor);
  const part = serializePart(redacted);
  if (part) {
    state.parts.outputs.set(nodeId, part);
    node.outputBytes = part.bytes;
    return { value: part.value, part, bytes: part.bytes };
  }
  state.parts.outputs.delete(nodeId);
  return { value: redacted, bytes: NULL_JSON_BYTES };
}

function resolveNodeLastOutputPart(
  state: SchedulerState,
  nodeId: string,
  node: RuntimeNodeState,
  outputPart: SerializedPart | undefined,
  redactor?: SecretRedactor,
): { readonly value: unknown; readonly part?: SerializedPart; readonly bytes: number } {
  if (node.lastOutput === undefined) {
    state.parts.lastOutputs.delete(nodeId);
    return { value: undefined, bytes: 0 };
  }
  if (outputPart && (node.lastOutput === outputPart.value || node.lastOutput === node.output)) {
    return { value: outputPart.value, part: outputPart, bytes: outputPart.bytes };
  }
  const cached = state.parts.lastOutputs.get(nodeId);
  if (cached && cached.value === node.lastOutput) {
    return { value: cached.value, part: cached, bytes: cached.bytes };
  }
  const redacted = redactValue(node.lastOutput, redactor);
  const part = serializePart(redacted);
  if (part) {
    state.parts.lastOutputs.set(nodeId, part);
    return { value: part.value, part, bytes: part.bytes };
  }
  state.parts.lastOutputs.delete(nodeId);
  return { value: redacted, bytes: NULL_JSON_BYTES };
}

export function syncNodeCheckpoint(
  state: SchedulerState,
  nodeId: string,
  node: RuntimeNodeState,
  redactor?: SecretRedactor,
): CachedNodePart {
  const prev = state.parts.nodes.get(nodeId);
  if (prev && nodeMatchesCached(node, prev)) {
    return prev;
  }

  const resolvedOutput = resolveNodeOutputPart(state, nodeId, node, redactor);
  const resolvedLast = resolveNodeLastOutputPart(state, nodeId, node, resolvedOutput.part, redactor);
  const syncedIterations = syncNodeIterations(
    state,
    nodeId,
    node.iterations,
    redactor,
    resolvedOutput.part,
    node.output,
    resolvedLast.part,
    node.lastOutput,
  );
  const syncedItems = syncNodeItems(state, nodeId, node.items, redactor);

  const checkpoint: WorkflowNodeCheckpoint = {
    nodeId,
    status: node.status,
    output: resolvedOutput.value,
    error: node.error,
    attempt: node.attempt,
    sessionId: node.sessionId,
    leafId: node.leafId,
    runId: node.runId,
    ...(node.worktree ? { worktree: node.worktree } : {}),
    stateVersionBefore: node.stateVersionBefore,
    iteration: node.iteration,
    ...(node.visitStart !== undefined ? { visitStart: node.visitStart } : {}),
    lastOutput: resolvedLast.value,
    iterations: syncedIterations.records,
    ...(syncedItems.records ? { items: syncedItems.records } : {}),
  };

  let delta = 0;
  if (resolvedOutput.part) delta += resolvedOutput.part.bytes - 1;
  if (resolvedLast.part) delta += resolvedLast.part.bytes - 1;
  if (syncedIterations.arrayBytes !== undefined) delta += syncedIterations.arrayBytes - 1;
  if (syncedItems.arrayBytes !== undefined) delta += syncedItems.arrayBytes - 1;

  const nodeSkeleton: Record<string, unknown> = {
    nodeId,
    status: node.status,
    output: resolvedOutput.part ? 0 : undefined,
    error: node.error,
    attempt: node.attempt,
    sessionId: node.sessionId,
    leafId: node.leafId,
    runId: node.runId,
    ...(node.worktree ? { worktree: node.worktree } : {}),
    stateVersionBefore: node.stateVersionBefore,
    iteration: node.iteration,
    ...(node.visitStart !== undefined ? { visitStart: node.visitStart } : {}),
    lastOutput: resolvedLast.part ? 0 : undefined,
    iterations: syncedIterations.arrayBytes !== undefined ? 0 : undefined,
    ...(syncedItems.records ? { items: 0 } : {}),
  };
  const bytes = measureJsonBytes(nodeSkeleton) + delta;
  const entryBytes = entryByteLength(nodeId, bytes);
  state.parts.nodesEntriesBytes += entryBytes - (prev?.entryBytes ?? 0);

  const iterLen = node.iterations?.length ?? -1;
  const nextCached: CachedNodePart = {
    checkpoint,
    sourceOutput: node.output,
    sourceLastOutput: node.lastOutput,
    bytes,
    entryBytes,
    outputBytes: resolvedOutput.bytes,
    lastOutputBytes: resolvedLast.bytes,
    maxIterationOutputBytes: syncedIterations.maxOutputBytes,
    iterationsArrayBytes: syncedIterations.arrayBytes,
    iterationCount: iterLen,
    firstIterationRef: iterLen > 0 ? node.iterations![0] : undefined,
    lastIterationRef: iterLen > 0 ? node.iterations![iterLen - 1] : undefined,
    sourceItems: node.items,
    maxItemOutputBytes: syncedItems.maxOutputBytes,
  };
  state.parts.nodes.set(nodeId, nextCached);
  return nextCached;
}

function syncAllNodes(
  state: SchedulerState,
  redactor?: SecretRedactor,
): { readonly nodes: Record<string, WorkflowNodeCheckpoint>; readonly maxNodeOutputBytes: number } {
  const nodes: Record<string, WorkflowNodeCheckpoint> = {};
  let maxNodeOutputBytes = 0;
  for (const [nodeId, node] of state.nodes) {
    const cached = syncNodeCheckpoint(state, nodeId, node, redactor);
    nodes[nodeId] = cached.checkpoint;
    maxNodeOutputBytes = Math.max(
      maxNodeOutputBytes,
      cached.outputBytes,
      cached.lastOutputBytes,
      cached.maxIterationOutputBytes,
      cached.maxItemOutputBytes,
    );
  }
  return { nodes, maxNodeOutputBytes };
}

function syncStaticParts(state: SchedulerState, options: RunWorkflowOptions): void {
  if (!state.parts.workflowInputCached || state.parts.workflowInputSource !== state.workflowInput) {
    state.parts.workflowInputSource = state.workflowInput;
    state.parts.workflowInputCached = true;
    state.parts.workflowInput =
      state.workflowInput === undefined ? undefined : serializePart(redactValue(state.workflowInput, options.redactor));
  }
  if (state.parts.metadataSource !== options.metadata) {
    state.parts.metadataSource = options.metadata;
    state.parts.metadataPart = options.metadata === undefined ? undefined : serializePart(redactValue(options.metadata, options.redactor));
  }
}

function buildExecutionCheckpoint(state: SchedulerState): WorkflowExecutionCheckpoint | undefined {
  if (state.workflow.execution !== "supersteps" && state.superstep === undefined) return undefined;
  return {
    mode: "supersteps",
    superstep: state.superstep ?? 0,
    ...(typeof state.workflow.limits?.maxSupersteps === "number" ? { maxSupersteps: state.workflow.limits.maxSupersteps } : {}),
    pending: serializePendingActivations(state.pendingActivations),
  };
}

export function serializePendingActivations(
  activations?: Map<string, { from: Set<string>; round: number }>,
): Record<string, WorkflowExecutionPendingActivation> {
  const pending: Record<string, WorkflowExecutionPendingActivation> = {};
  if (!activations) return pending;
  for (const [nodeId, item] of activations) {
    if (item.from.size > 0) {
      pending[nodeId] = {
        from: [...item.from].sort((a, b) => a.localeCompare(b)),
        round: item.round,
      };
    }
  }
  return pending;
}

export function deserializePendingActivations(
  pending?: Readonly<Record<string, WorkflowExecutionPendingActivation>>,
): Map<string, { from: Set<string>; round: number }> {
  const result = new Map<string, { from: Set<string>; round: number }>();
  if (!pending) return result;
  for (const [nodeId, item] of Object.entries(pending)) {
    result.set(nodeId, {
      from: new Set(item.from),
      round: item.round,
    });
  }
  return result;
}

const checkpointFailures = new WeakSet<object>();

export function isCheckpointFailure(error: unknown): boolean {
  return typeof error === "object" && error !== null && checkpointFailures.has(error);
}

export async function persistCheckpoint(
  state: SchedulerState,
  options: RunWorkflowOptions,
  emit: (event: WorkflowEventInput) => Promise<void>,
): Promise<void> {
  if (!options.checkpoints) return openCompensation(state, options);
  await checkCancel(state, options);
  openCompensation(state, options);
  try {
    await saveCheckpoint(state, options, emit);
  } catch (error) {
    const failure = typeof error === "object" && error !== null ? error : new WorkflowCheckpointError(String(error));
    checkpointFailures.add(failure);
    throw failure;
  }
}

export function resolveMaxCheckpointBytes(state: SchedulerState, options: RunWorkflowOptions): number {
  return resolveByteLimit("maxCheckpointBytes", DEFAULT_MAX_CHECKPOINT_BYTES, state, options);
}

export function resolveMaxNodeOutputBytes(state: SchedulerState, options: RunWorkflowOptions): number {
  return resolveByteLimit("maxNodeOutputBytes", DEFAULT_MAX_NODE_OUTPUT_BYTES, state, options);
}

/** The lower of the workflow's limit and the checkpoint adapter's own. */
function resolveByteLimit(
  name: "maxCheckpointBytes" | "maxNodeOutputBytes",
  fallback: number,
  state: SchedulerState,
  options: RunWorkflowOptions,
): number {
  const wfLimit = state.workflow.limits?.[name];
  const adapterLimit = options.checkpoints ? getAdapterLimits(options.checkpoints)?.[name] : undefined;
  if (wfLimit !== undefined && adapterLimit !== undefined) return Math.min(wfLimit, adapterLimit);
  return wfLimit ?? adapterLimit ?? fallback;
}

function measureCandidateIterationBytes(record: WorkflowLoopIterationRecord, outputPart?: SerializedPart): number {
  return outputPart
    ? measureJsonBytes({ ...record, output: 0 }) + (outputPart.bytes - 1)
    : measureJsonBytes({ ...record, output: undefined });
}

function projectAppendedIterationsBytes(
  existing: readonly CachedIterationPart[] | undefined,
  nextItemBytes: number,
  keep?: number,
): number {
  const base = existing ?? [];
  const drop = keep !== undefined && base.length + 1 > keep ? base.length + 1 - keep : 0;
  let sumBytes = nextItemBytes;
  for (let i = drop; i < base.length; i += 1) {
    sumBytes += base[i]!.bytes;
  }
  return arrayByteLength(sumBytes, base.length - drop + 1);
}

function projectNodeIterationsBytes(
  state: SchedulerState,
  nodeId: string,
  nodeState: RuntimeNodeState,
  prev: CachedNodePart,
  measured: MeasuredNodeOutput,
  outputPart: SerializedPart | undefined,
  options: RunWorkflowOptions,
  isSuperstepsNonLoop: boolean,
  loopIteration?: WorkflowLoopIterationRecord,
): number | undefined {
  if (loopIteration) {
    const itemBytes = measureCandidateIterationBytes(loopIteration, outputPart);
    return projectAppendedIterationsBytes(state.parts.iterations.get(nodeId), itemBytes);
  }
  if (!isSuperstepsNonLoop) return prev.iterationsArrayBytes;
  const iterIndex = nodeState.iteration ?? 0;
  const record: WorkflowLoopIterationRecord = {
    schemaVersion: WORKFLOW_LOOP_ITERATION_SCHEMA_VERSION,
    iteration: iterIndex,
    iterationId: workflowLoopIterationId(state.workflow.id, state.runId, nodeId, iterIndex, options.ownership?.tenantId),
    done: false,
    ...(measured.value === undefined ? {} : { output: measured.value }),
    ...(nodeState.currentIterationStateVersionBefore !== undefined
      ? { stateVersionBefore: nodeState.currentIterationStateVersionBefore }
      : {}),
  };
  const itemBytes = measureCandidateIterationBytes(record, outputPart);
  return projectAppendedIterationsBytes(state.parts.iterations.get(nodeId), itemBytes, state.workflow.limits?.maxIterationRecords);
}

function projectNodeEntryBytes(
  state: SchedulerState,
  nodeId: string,
  measured: MeasuredNodeOutput,
  result: { sessionId?: string; leafId?: string; runId?: string },
  options: RunWorkflowOptions,
  loopIteration?: WorkflowLoopIterationRecord,
): { readonly prevEntryBytes: number; readonly nextEntryBytes: number } {
  const node = state.workflow.nodes[nodeId]!;
  const nodeState = state.nodes.get(nodeId)!;
  const prev = state.parts.nodes.get(nodeId) ?? syncNodeCheckpoint(state, nodeId, nodeState, options.redactor);
  const outputPart = measured.omitted ? undefined : measured;
  const isLoopStep = loopIteration !== undefined;
  const isSuperstepsNonLoop = !isLoopStep && state.workflow.execution === "supersteps" && node.kind !== "loop";

  const nextOutputPart = isLoopStep ? state.parts.outputs.get(nodeId) : outputPart;
  const nextLastOutputPart = isLoopStep || isSuperstepsNonLoop ? outputPart : undefined;
  const nextIteration = isLoopStep
    ? loopIteration.iteration + 1
    : isSuperstepsNonLoop
      ? (nodeState.iteration ?? 0) + 1
      : nodeState.iteration;
  const nextIterationsArrayBytes = projectNodeIterationsBytes(
    state,
    nodeId,
    nodeState,
    prev,
    measured,
    outputPart,
    options,
    isSuperstepsNonLoop,
    loopIteration,
  );
  const projectedNodeBytes = measureProjectedNodeBytes({
    nodeId,
    nodeState,
    result,
    isLoopStep,
    nextIteration,
    outputBytes: nextOutputPart?.bytes,
    lastOutputBytes: nextLastOutputPart?.bytes,
    iterationsArrayBytes: nextIterationsArrayBytes,
  });
  return { prevEntryBytes: prev.entryBytes, nextEntryBytes: entryByteLength(nodeId, projectedNodeBytes) };
}

function measureProjectedNodeBytes(input: {
  readonly nodeId: string;
  readonly nodeState: RuntimeNodeState;
  readonly result: { sessionId?: string; leafId?: string; runId?: string };
  readonly isLoopStep: boolean;
  readonly nextIteration?: number;
  readonly outputBytes?: number;
  readonly lastOutputBytes?: number;
  readonly iterationsArrayBytes?: number;
}): number {
  const { nodeId, nodeState, result, isLoopStep, nextIteration, outputBytes, lastOutputBytes, iterationsArrayBytes } = input;
  const delta =
    (outputBytes !== undefined ? outputBytes - 1 : 0) +
    (lastOutputBytes !== undefined ? lastOutputBytes - 1 : 0) +
    (iterationsArrayBytes !== undefined ? iterationsArrayBytes - 1 : 0);
  const nodeSkeleton: Record<string, unknown> = {
    nodeId,
    status: isLoopStep ? nodeState.status : "succeeded",
    output: outputBytes !== undefined ? 0 : undefined,
    error: isLoopStep ? nodeState.error : undefined,
    attempt: nodeState.attempt,
    sessionId: result.sessionId ?? nodeState.sessionId,
    leafId: result.leafId ?? nodeState.leafId,
    runId: result.runId ?? nodeState.runId,
    ...(nodeState.worktree ? { worktree: nodeState.worktree } : {}),
    stateVersionBefore: nodeState.stateVersionBefore,
    iteration: nextIteration,
    ...(nodeState.visitStart !== undefined ? { visitStart: nodeState.visitStart } : {}),
    lastOutput: lastOutputBytes !== undefined ? 0 : undefined,
    iterations: iterationsArrayBytes !== undefined ? 0 : undefined,
  };
  return measureJsonBytes(nodeSkeleton) + delta;
}

/**
 * Projects the exact serialized checkpoint size (in UTF-8 bytes) if `nodeId` were recorded with
 * `measured` (or with `extra.loopIteration`), using Task 6's cached byte counts in `state.parts`.
 */
export function projectCheckpointBytes(
  state: SchedulerState,
  nodeId: string,
  measured: MeasuredNodeOutput,
  result: { sessionId?: string; leafId?: string; runId?: string },
  options: RunWorkflowOptions,
  extra?: { readonly loopIteration?: WorkflowLoopIterationRecord },
): number {
  if (state.parts.nodes.size < state.nodes.size) {
    syncAllNodes(state, options.redactor);
  }
  const isLoopStep = extra?.loopIteration !== undefined;
  const { prevEntryBytes, nextEntryBytes } = projectNodeEntryBytes(state, nodeId, measured, result, options, extra?.loopIteration);
  const projectedNodesBytes = objectByteLength(state.parts.nodesEntriesBytes - prevEntryBytes + nextEntryBytes, state.nodes.size);

  const completed = syncCompletedNodeIds(state);
  const addingCompleted = !isLoopStep && !state.parts.completedTracked.has(nodeId);
  const projectedCompletedBytes = addingCompleted
    ? arrayByteLength(state.parts.completedIdsBytes + utf8ByteLength(JSON.stringify(nodeId)), state.parts.completedNodeIds.length + 1)
    : completed.bytes;

  syncStaticParts(state, options);
  const currentStatePart = resolveCurrentStatePart(state, options.redactor);
  const stateHistoryBytes = objectByteLength(state.parts.historyEntriesBytes, state.parts.history.size);
  const execution = buildExecutionCheckpoint(state);
  const node = state.workflow.nodes[nodeId];
  const completions = [...state.completions];
  if (compensableOf(node) && (isLoopStep || node?.kind !== "loop")) {
    completions.push({ nodeId, iteration: extra?.loopIteration?.iteration ?? state.nodes.get(nodeId)?.iteration ?? 0 });
  }
  const projectedResume =
    !isLoopStep && state.resume && suspensionOwner(state.workflow, state.resume.nodeId)?.nodeId === nodeId ? undefined : state.resume;

  const envelope: WorkflowCheckpointValue = {
    schemaVersion: checkpointSchemaVersion(state),
    workflowId: state.workflow.id,
    runId: state.runId,
    definitionHash: state.definitionHash,
    revision: state.workflow.revision,
    status: state.status,
    readyNodeIds: [...new Set([...state.ready, ...[...state.nodes].filter(([, n]) => n.status === "ready").map(([id]) => id)])].sort(
      (a, b) => a.localeCompare(b),
    ),
    completedNodeIds: completed.ids,
    nodes: {},
    workflowInput: state.parts.workflowInput?.value,
    createdAt: state.createdAt,
    updatedAt: nowIso(),
    redacted: Boolean(options.redactor),
    suspension: firstSuspension(state.suspensions),
    suspensions: suspensionsRecord(state.suspensions),
    resume: projectedResume,
    state: currentStatePart.value,
    stateVersion: state.stateVersion,
    stateHistory: {},
    lineage: state.lineage,
    metadata: state.parts.metadataPart?.value,
    ...(execution ? { execution } : {}),
    ...(completions.length > 0 ? { completions } : {}),
    ...(state.compensation ? { compensation: state.compensation } : {}),
  };

  const bytes = measureEnvelopeBytes(envelope, {
    nodesBytes: projectedNodesBytes,
    stateHistoryBytes,
    stateBytes: currentStatePart.bytes,
    completedNodeIdsBytes: projectedCompletedBytes,
    workflowInputBytes: state.parts.workflowInput?.bytes,
    metadataBytes: state.parts.metadataPart?.bytes,
  });
  return bytes + compensationRoom(state, completions.length);
}

/** Room for one completion's mark, with a short error. */
const UNDO_MARK_BYTES = 80;
/** Room for the compensation record, and as much again for the failure that ends the run. */
const UNDO_RECORD_BYTES = 256;

/** Bytes kept free so that a full checkpoint can still store the run's failure and that `count` completions were undone. */
function compensationRoom(state: SchedulerState, count: number): number {
  return declaresCompensation(state.workflow) ? 2 * UNDO_RECORD_BYTES + UNDO_MARK_BYTES * count : 0;
}

/** Whether the checkpoint as it stands leaves room to mark every step still to undo, and for the record if asked. */
export function fitsWithUndoMarks(state: SchedulerState, options: RunWorkflowOptions, room?: "record"): boolean {
  const open = state.completions.filter((entry) => !entry.compensated).length;
  return checkpointFits(state, options, UNDO_MARK_BYTES * open + (room ? UNDO_RECORD_BYTES : 0));
}

function checkpointSchemaVersion(state: SchedulerState): number {
  return state.status === "cancelled" || state.compensation ? WORKFLOW_CHECKPOINT_MAX_SCHEMA_VERSION : WORKFLOW_CHECKPOINT_SCHEMA_VERSION;
}

function buildCheckpointValue(
  state: SchedulerState,
  options: RunWorkflowOptions,
): { readonly value: WorkflowCheckpointValue; readonly totalBytes: number; readonly maxNodeOutputBytes: number } {
  const { nodes, maxNodeOutputBytes } = syncAllNodes(state, options.redactor);
  const execution = buildExecutionCheckpoint(state);
  syncStaticParts(state, options);

  const completed = syncCompletedNodeIds(state);
  const currentStatePart = resolveCurrentStatePart(state, options.redactor);
  const stateHistoryObject = buildStateHistoryObject(state.parts);
  const nodesBytes = objectByteLength(state.parts.nodesEntriesBytes, state.nodes.size);
  const stateHistoryBytes = objectByteLength(state.parts.historyEntriesBytes, state.parts.history.size);

  const value: WorkflowCheckpointValue = {
    schemaVersion: checkpointSchemaVersion(state),
    workflowId: state.workflow.id,
    runId: state.runId,
    definitionHash: state.definitionHash,
    revision: state.workflow.revision,
    status: state.status,
    // A superstep wave empties `state.ready` while its nodes wait for a worker; they stay "ready" until started.
    readyNodeIds: [...new Set([...state.ready, ...[...state.nodes].filter(([, node]) => node.status === "ready").map(([id]) => id)])].sort(
      (a, b) => a.localeCompare(b),
    ),
    completedNodeIds: completed.ids,
    nodes,
    workflowInput: state.parts.workflowInput?.value,
    createdAt: state.createdAt,
    updatedAt: nowIso(),
    redacted: Boolean(options.redactor),
    suspension: firstSuspension(state.suspensions),
    suspensions: suspensionsRecord(state.suspensions),
    resume: state.resume,
    state: currentStatePart.value,
    stateVersion: state.stateVersion,
    stateHistory: stateHistoryObject,
    lineage: state.lineage,
    metadata: state.parts.metadataPart?.value,
    ...(execution ? { execution } : {}),
    ...(state.completions.length > 0 ? { completions: state.completions } : {}),
    ...(state.compensation ? { compensation: state.compensation } : {}),
  };

  const totalBytes = measureEnvelopeBytes(value, {
    nodesBytes,
    stateHistoryBytes,
    stateBytes: currentStatePart.bytes,
    completedNodeIdsBytes: completed.bytes,
    workflowInputBytes: state.parts.workflowInput?.bytes,
    metadataBytes: state.parts.metadataPart?.bytes,
  });
  return { value, totalBytes, maxNodeOutputBytes };
}

/** Whether the checkpoint as it stands, plus `reserve` bytes, is within its size limit. */
export function checkpointFits(state: SchedulerState, options: RunWorkflowOptions, reserve = 0): boolean {
  if (!options.checkpoints) return true;
  return buildCheckpointValue(state, options).totalBytes + reserve <= resolveMaxCheckpointBytes(state, options);
}

/**
 * Adds or replaces the record of one item on its node. False, with the node unchanged, when the checkpoint would
 * then be over its size limit. The caller writes the checkpoint.
 */
export function recordNodeItem(
  state: SchedulerState,
  nodeState: RuntimeNodeState,
  record: WorkflowNodeItemRecord,
  options: RunWorkflowOptions,
): boolean {
  const previous = nodeState.items;
  nodeState.items = [...(previous ?? []).filter((item) => item.index !== record.index), record].sort((a, b) => a.index - b.index);
  if (checkpointFits(state, options, compensationRoom(state, state.completions.length))) return true;
  nodeState.items = previous;
  syncNodeCheckpoint(state, nodeState.nodeId, nodeState, options.redactor);
  return false;
}

async function saveCheckpoint(
  state: SchedulerState,
  options: RunWorkflowOptions,
  emit: (event: WorkflowEventInput) => Promise<void>,
): Promise<void> {
  if (options.checkpointGuard && !options.checkpointGuard()) {
    throw new WorkflowCheckpointError("Workflow lease lost; checkpoint write fenced");
  }
  const { value, totalBytes, maxNodeOutputBytes } = buildCheckpointValue(state, options);
  const wfMaxCheckpointBytes = state.workflow.limits?.maxCheckpointBytes;
  if (wfMaxCheckpointBytes !== undefined && totalBytes > wfMaxCheckpointBytes) {
    throw new WorkflowCheckpointError(`Checkpoint exceeds max bytes (${totalBytes} > ${wfMaxCheckpointBytes})`);
  }
  const expectedVersion = state.version;
  state.version += 1;
  const version = state.version;
  attachPreparedCheckpoint(value, {
    parts: state.parts,
    redactor: options.redactor,
    totalBytes,
    maxNodeOutputBytes,
  });
  // Terminal writes must land even when the run signal is already aborted
  // (cancel finalization / durable aborted status for resume).
  const terminal = state.status !== "running" && state.status !== "suspended" && state.status !== "queued";
  const operation = state.checkpointChain
    .catch(ignore("an earlier checkpoint save rejected its own caller; this save still runs"))
    .then(async () => {
      try {
        await options.checkpoints!.save({
          workflowId: state.workflow.id,
          runId: state.runId,
          version,
          expectedVersion,
          fencingToken: options.fencingToken,
          ownership: options.ownership,
          value,
          signal: terminal ? undefined : options.signal,
        });
      } catch (error) {
        state.version = expectedVersion;
        throw error;
      }
      await emit({
        type: "checkpoint_saved",
        workflowId: state.workflow.id,
        runId: state.runId,
        version,
        timestamp: nowIso(),
      });
    });
  state.checkpointChain = operation.catch(ignore("the caller awaits the save itself; this tail only keeps the chain alive"));
  await operation;
}

export function isWorkflowSuspension(value: unknown): value is WorkflowSuspension {
  return Boolean(
    value &&
      typeof value === "object" &&
      "type" in value &&
      value.type === "workflow_suspend" &&
      "reason" in value &&
      typeof value.reason === "string",
  );
}

export function resultFromRecord(workflow: WorkflowDefinition, record: WorkflowCheckpointRecord): WorkflowRunResult {
  const outputs: Record<string, unknown> = {};
  for (const [nodeId, node] of Object.entries(record.value.nodes)) {
    if (node.status === "succeeded" && node.output !== undefined) outputs[nodeId] = node.output;
  }
  const compensation = compensationReport(workflow, record.runId, record.value, record.ownership?.tenantId);
  return {
    workflowId: workflow.id,
    runId: record.runId,
    // An abort while the steps were undone stores `aborted`; the cause is how the run ended.
    status: record.value.compensation?.cause ?? record.value.status,
    version: record.version,
    outputs,
    suspension: firstSuspension(readSuspensions(record.value)),
    suspensions: suspensionsRecord(readSuspensions(record.value)),
    resume: record.value.resume,
    state: cloneState(record.value.state ?? {}),
    lineage: record.value.lineage,
    ...(compensation ? { compensation } : {}),
  };
}

export function cloneState(value: JsonObject): JsonObject {
  return structuredClone(value);
}

export function parseStateHistory(history: Readonly<Record<string, JsonObject>> | undefined, current: JsonObject): Map<number, JsonObject> {
  const parsed = new Map<number, JsonObject>();
  for (const [key, value] of Object.entries(history ?? {})) {
    const version = Number(key);
    if (Number.isSafeInteger(version) && version >= 0) parsed.set(version, cloneState(value));
  }
  if (parsed.size === 0) parsed.set(0, cloneState(current));
  return parsed;
}
