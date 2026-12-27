import type { JsonObject, SecretRedactor } from "@arnilo/prism";
import { utf8ByteLength } from "@arnilo/prism/util";
import { WorkflowCheckpointError } from "./errors.js";

/** UTF-8 bytes of the JSON literal `null`, the serialized placeholder of an unserializable checkpoint value. */
const NULL_JSON_BYTES = 4;
import {
  DEFAULT_LIST_PAGE_SIZE,
  DEFAULT_MAX_CHECKPOINT_BYTES,
  DEFAULT_MAX_LIST_LIMIT,
  DEFAULT_MAX_NODE_OUTPUT_BYTES,
  validateWorkflowLimit,
  WORKFLOW_CHECKPOINT_MAX_SCHEMA_VERSION,
  WORKFLOW_LOOP_ITERATION_SCHEMA_VERSION,
} from "./limits.js";
import type {
  WorkflowCheckpointAdapter,
  WorkflowCheckpointAdapterOptions,
  WorkflowCheckpointRecord,
  WorkflowCheckpointSaveInput,
  WorkflowCheckpointValue,
  WorkflowLoopIterationRecord,
  WorkflowNodeCheckpoint,
  WorkflowNodeItemRecord,
  WorkflowRunStatus,
} from "./types.js";
import {
  assertWithinBytes,
  boundCheckpointValue,
  measureJsonBytes,
  nowIso,
  ownershipMatches,
  redactValue,
  tryStableStringify,
} from "./util.js";

/** One immutable, redacted, serialized checkpoint part and its exact UTF-8 canonical JSON byte length. */
export interface SerializedPart<T = unknown> {
  readonly value: T;
  readonly json: string;
  readonly bytes: number;
}

export interface CachedIterationPart {
  readonly source: WorkflowLoopIterationRecord;
  readonly record: WorkflowLoopIterationRecord;
  readonly bytes: number;
  readonly outputBytes: number;
}

export interface CachedItemPart {
  readonly source: WorkflowNodeItemRecord;
  readonly record: WorkflowNodeItemRecord;
  readonly bytes: number;
  readonly outputBytes: number;
}

export interface CachedNodePart {
  readonly checkpoint: WorkflowNodeCheckpoint;
  readonly sourceOutput?: unknown;
  readonly sourceLastOutput?: unknown;
  readonly bytes: number;
  readonly entryBytes: number;
  readonly outputBytes: number;
  readonly lastOutputBytes: number;
  readonly maxIterationOutputBytes: number;
  readonly iterationsArrayBytes?: number;
  readonly iterationCount: number;
  readonly firstIterationRef?: WorkflowLoopIterationRecord;
  readonly lastIterationRef?: WorkflowLoopIterationRecord;
  readonly sourceItems?: readonly WorkflowNodeItemRecord[];
  readonly maxItemOutputBytes: number;
}

interface AdapterRedactedNode {
  readonly source: WorkflowNodeCheckpoint;
  readonly redacted: WorkflowNodeCheckpoint;
  readonly bytes: number;
  readonly entryBytes: number;
}

interface AdapterRedactedHistory {
  readonly source: JsonObject;
  readonly redacted: JsonObject;
  readonly bytes: number;
  readonly entryBytes: number;
}

interface AdapterRedactorCache {
  readonly nodes: Map<string, AdapterRedactedNode>;
  nodesEntriesBytes: number;
  readonly history: Map<string, AdapterRedactedHistory>;
  historyEntriesBytes: number;
  stateHistorySource?: Readonly<Record<string, JsonObject>>;
  stateHistoryObject?: Readonly<Record<string, JsonObject>>;
  currentStateSource?: JsonObject;
  currentStatePart?: SerializedPart<JsonObject>;
  workflowInputSource?: unknown;
  workflowInputCached: boolean;
  workflowInput?: SerializedPart;
  metadataSource?: Readonly<Record<string, unknown>>;
  metadataPart?: SerializedPart<Readonly<Record<string, unknown>>>;
  completedSource?: readonly string[];
  completedRedacted?: readonly string[];
  completedIdsBytes: number;
}

/**
 * Per-run cache of redacted, serialized, and byte-measured checkpoint parts (plan 260 Task 6).
 * Attached to `SchedulerState`; never holds unredacted data when a run redactor is configured.
 */
export interface CheckpointParts {
  readonly redactor?: SecretRedactor;
  readonly outputs: Map<string, SerializedPart>;
  readonly lastOutputs: Map<string, SerializedPart>;
  readonly iterations: Map<string, readonly CachedIterationPart[]>;
  readonly items: Map<string, readonly CachedItemPart[]>;
  readonly history: Map<number, SerializedPart<JsonObject>>;
  historyEntriesBytes: number;
  stateHistoryObject?: Readonly<Record<string, JsonObject>>;
  currentStateSource?: JsonObject;
  currentStatePart?: SerializedPart<JsonObject>;
  readonly nodes: Map<string, CachedNodePart>;
  nodesEntriesBytes: number;
  workflowInputSource?: unknown;
  workflowInputCached: boolean;
  workflowInput?: SerializedPart;
  metadataSource?: Readonly<Record<string, unknown>>;
  metadataPart?: SerializedPart<Readonly<Record<string, unknown>>>;
  readonly completedTracked: Set<string>;
  completedIdsBytes: number;
  completedNodeIds: readonly string[];
  readonly adapterCaches: WeakMap<SecretRedactor, AdapterRedactorCache>;
}

export interface PreparedCheckpointMeta {
  readonly parts: CheckpointParts;
  readonly redactor?: SecretRedactor;
  readonly totalBytes: number;
  readonly maxNodeOutputBytes: number;
}

const preparedCheckpoints = new WeakMap<WorkflowCheckpointValue, PreparedCheckpointMeta>();

export function attachPreparedCheckpoint(value: WorkflowCheckpointValue, meta: PreparedCheckpointMeta): void {
  preparedCheckpoints.set(value, meta);
}

interface AdapterLimits {
  readonly maxCheckpointBytes: number;
  readonly maxNodeOutputBytes: number;
}

const adapterLimitsRegistry = new WeakMap<WorkflowCheckpointAdapter, AdapterLimits>();

export function registerAdapterLimits(adapter: WorkflowCheckpointAdapter, limits: AdapterLimits): void {
  adapterLimitsRegistry.set(adapter, { maxCheckpointBytes: limits.maxCheckpointBytes, maxNodeOutputBytes: limits.maxNodeOutputBytes });
}

export function getAdapterLimits(adapter: WorkflowCheckpointAdapter): AdapterLimits | undefined {
  return adapterLimitsRegistry.get(adapter);
}

export function serializePart<T>(value: T): SerializedPart<T> | undefined {
  if (value === undefined) return undefined;
  const json = tryStableStringify(value);
  if (json === undefined) return undefined;
  return { value, json, bytes: utf8ByteLength(json) };
}

export function entryByteLength(key: string, valueBytes: number): number {
  return utf8ByteLength(JSON.stringify(key)) + 1 + valueBytes;
}

export function objectByteLength(entriesBytes: number, count: number): number {
  return count === 0 ? 2 : 2 + (count - 1) + entriesBytes;
}

export function arrayByteLength(elementsBytes: number, count: number): number {
  return count === 0 ? 2 : 2 + (count - 1) + elementsBytes;
}

export interface EnvelopeCachedBytes {
  readonly nodesBytes: number;
  readonly stateHistoryBytes?: number;
  readonly stateBytes?: number;
  readonly completedNodeIdsBytes: number;
  readonly workflowInputBytes?: number;
  readonly metadataBytes?: number;
}

/**
 * Exact canonical JSON UTF-8 byte length of a `WorkflowCheckpointValue`, substituting a 1-byte
 * placeholder (`0`) for already-measured subtrees so unchanged payloads are never re-serialized.
 */
export function measureEnvelopeBytes(value: WorkflowCheckpointValue, cached: EnvelopeCachedBytes): number {
  let delta = cached.nodesBytes - 1 + (cached.completedNodeIdsBytes - 1);
  if (cached.stateHistoryBytes !== undefined) delta += cached.stateHistoryBytes - 1;
  if (cached.stateBytes !== undefined) delta += cached.stateBytes - 1;
  if (cached.workflowInputBytes !== undefined) delta += cached.workflowInputBytes - 1;
  if (cached.metadataBytes !== undefined) delta += cached.metadataBytes - 1;

  const skeleton: Record<string, unknown> = {
    schemaVersion: value.schemaVersion,
    workflowId: value.workflowId,
    runId: value.runId,
    definitionHash: value.definitionHash,
    revision: value.revision,
    status: value.status,
    readyNodeIds: value.readyNodeIds,
    completedNodeIds: 0,
    nodes: 0,
    workflowInput: cached.workflowInputBytes !== undefined ? 0 : undefined,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    redacted: value.redacted,
    suspension: value.suspension,
    suspensions: value.suspensions,
    resume: value.resume,
    state: cached.stateBytes !== undefined ? 0 : undefined,
    stateVersion: value.stateVersion,
    stateHistory: cached.stateHistoryBytes !== undefined ? 0 : undefined,
    lineage: value.lineage,
    metadata: cached.metadataBytes !== undefined ? 0 : undefined,
    ...(value.execution !== undefined ? { execution: value.execution } : {}),
    ...(value.completions !== undefined ? { completions: value.completions } : {}),
    ...(value.compensation !== undefined ? { compensation: value.compensation } : {}),
  };
  return measureJsonBytes(skeleton) + delta;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException(String(signal.reason ?? "Aborted"), "AbortError");
  }
}

export function resolveListLimit(limit?: number, maxListLimit = DEFAULT_MAX_LIST_LIMIT): number {
  return Math.min(Math.max(1, limit ?? DEFAULT_LIST_PAGE_SIZE), maxListLimit);
}

export function normalizeStatuses(
  status: WorkflowRunStatus | readonly WorkflowRunStatus[] | undefined,
): Set<WorkflowRunStatus> | undefined {
  if (!status) return undefined;
  return new Set(Array.isArray(status) ? status : [status]);
}

export function assertOwnershipForLoad(
  expected: WorkflowCheckpointSaveInput["ownership"] | undefined,
  actual: WorkflowCheckpointRecord["ownership"] | undefined,
): void {
  if (!ownershipMatches(expected, actual)) {
    throw new WorkflowCheckpointError("Checkpoint tenant/ownership mismatch");
  }
}

export function assertOwnershipForSave(existing: WorkflowCheckpointRecord | null | undefined, input: WorkflowCheckpointSaveInput): void {
  if (existing?.ownership && input.ownership) {
    if (!ownershipMatches(existing.ownership, input.ownership)) {
      throw new WorkflowCheckpointError("Checkpoint ownership mismatch on save");
    }
  }
}

export function assertVersionAdvance(existing: WorkflowCheckpointRecord | null | undefined, version: number): void {
  if (existing && version <= existing.version) {
    throw new WorkflowCheckpointError(`Stale checkpoint version ${version} (current ${existing.version})`);
  }
}

export function prepareCheckpointRecord(
  input: WorkflowCheckpointSaveInput,
  options: {
    readonly maxCheckpointBytes: number;
    readonly maxNodeOutputBytes: number;
    readonly redactor?: SecretRedactor;
  },
): WorkflowCheckpointRecord {
  throwIfAborted(input.signal);
  if (input.value.schemaVersion < 1 || input.value.schemaVersion > WORKFLOW_CHECKPOINT_MAX_SCHEMA_VERSION) {
    throw new WorkflowCheckpointError(`Unsupported checkpoint schemaVersion ${input.value.schemaVersion}`);
  }

  const meta = preparedCheckpoints.get(input.value);
  if (meta) {
    return prepareCachedCheckpointRecord(input, meta, options);
  }

  for (const node of Object.values(input.value.nodes)) {
    validateLoopCheckpointFields(node, options.maxNodeOutputBytes);
    if (node.output !== undefined) {
      assertWithinBytes(node.output, options.maxNodeOutputBytes, `Node ${node.nodeId} output`);
    }
    if (node.lastOutput !== undefined) {
      assertWithinBytes(node.lastOutput, options.maxNodeOutputBytes, `Node ${node.nodeId} last output`);
    }
  }

  const redactedValue = boundCheckpointValue(input.value, {
    maxCheckpointBytes: options.maxCheckpointBytes,
    redactor: options.redactor,
  }) as WorkflowCheckpointValue;

  const updatedAt = nowIso();
  return {
    workflowId: input.workflowId,
    runId: input.runId,
    version: input.version,
    ownership: input.ownership,
    value: {
      ...redactedValue,
      redacted: Boolean(options.redactor) || redactedValue.redacted,
      updatedAt,
    },
    updatedAt,
  };
}

function prepareCachedCheckpointRecord(
  input: WorkflowCheckpointSaveInput,
  meta: PreparedCheckpointMeta,
  options: {
    readonly maxCheckpointBytes: number;
    readonly maxNodeOutputBytes: number;
    readonly redactor?: SecretRedactor;
  },
): WorkflowCheckpointRecord {
  if (meta.maxNodeOutputBytes > options.maxNodeOutputBytes) {
    for (const node of Object.values(input.value.nodes)) {
      validateLoopCheckpointFields(node, options.maxNodeOutputBytes);
      if (node.output !== undefined) {
        assertWithinBytes(node.output, options.maxNodeOutputBytes, `Node ${node.nodeId} output`);
      }
      if (node.lastOutput !== undefined) {
        assertWithinBytes(node.lastOutput, options.maxNodeOutputBytes, `Node ${node.nodeId} last output`);
      }
    }
  }

  if (!options.redactor) {
    if (meta.totalBytes > options.maxCheckpointBytes) {
      throw new WorkflowCheckpointError(`Checkpoint exceeds max bytes (${meta.totalBytes} > ${options.maxCheckpointBytes})`);
    }
    const updatedAt = nowIso();
    return {
      workflowId: input.workflowId,
      runId: input.runId,
      version: input.version,
      ownership: input.ownership,
      value: {
        ...input.value,
        updatedAt,
      },
      updatedAt,
    };
  }

  return prepareCachedWithRedactor(input, meta, options.redactor, options.maxCheckpointBytes);
}

function getAdapterRedactorCache(parts: CheckpointParts, redactor: SecretRedactor): AdapterRedactorCache {
  let cache = parts.adapterCaches.get(redactor);
  if (!cache) {
    cache = {
      nodes: new Map(),
      nodesEntriesBytes: 0,
      history: new Map(),
      historyEntriesBytes: 0,
      workflowInputCached: false,
      completedIdsBytes: 0,
    };
    parts.adapterCaches.set(redactor, cache);
  }
  return cache;
}

function syncAdapterNodes(
  cache: AdapterRedactorCache,
  valueNodes: WorkflowCheckpointValue["nodes"],
  parts: CheckpointParts,
  redactor: SecretRedactor,
  sameRedactor: boolean,
): { readonly nodes: Record<string, WorkflowNodeCheckpoint>; readonly count: number } {
  const nodes: Record<string, WorkflowNodeCheckpoint> = {};
  let count = 0;
  for (const [nodeId, node] of Object.entries(valueNodes)) {
    count += 1;
    const prev = cache.nodes.get(nodeId);
    if (prev && prev.source === node) {
      nodes[nodeId] = prev.redacted;
      continue;
    }
    const redactedNode = redactNodeForAdapter(node, redactor, sameRedactor);
    const bytes = measureRedactedNodeBytes(redactedNode, parts, nodeId, sameRedactor);
    const entryBytes = entryByteLength(nodeId, bytes);
    cache.nodesEntriesBytes += entryBytes - (prev?.entryBytes ?? 0);
    cache.nodes.set(nodeId, { source: node, redacted: redactedNode, bytes, entryBytes });
    nodes[nodeId] = redactedNode;
  }
  return { nodes, count };
}

function syncAdapterStateHistory(
  cache: AdapterRedactorCache,
  valueHistory: WorkflowCheckpointValue["stateHistory"],
  parts: CheckpointParts,
  redactor: SecretRedactor,
  sameRedactor: boolean,
): { readonly object?: Readonly<Record<string, JsonObject>>; readonly bytes?: number } {
  if (valueHistory === undefined) return {};
  if (cache.stateHistorySource === valueHistory && cache.stateHistoryObject !== undefined) {
    return { object: cache.stateHistoryObject, bytes: objectByteLength(cache.historyEntriesBytes, cache.history.size) };
  }
  const nextEntries = Object.entries(valueHistory);
  const nextKeys = new Set(nextEntries.map(([k]) => k));
  for (const [key, prev] of cache.history) {
    if (!nextKeys.has(key)) {
      cache.historyEntriesBytes -= prev.entryBytes;
      cache.history.delete(key);
    }
  }
  const nextHistory: Record<string, JsonObject> = {};
  for (const [verKey, verVal] of nextEntries) {
    const prev = cache.history.get(verKey);
    if (prev && prev.source === verVal) {
      nextHistory[verKey] = prev.redacted;
      continue;
    }
    const { redactedVal, bytes } = redactHistoryVersion(verKey, verVal, parts, redactor, sameRedactor);
    const entryBytes = entryByteLength(verKey, bytes);
    cache.historyEntriesBytes += entryBytes - (prev?.entryBytes ?? 0);
    cache.history.set(verKey, { source: verVal, redacted: redactedVal, bytes, entryBytes });
    nextHistory[verKey] = redactedVal;
  }
  cache.stateHistorySource = valueHistory;
  cache.stateHistoryObject = nextHistory;
  return { object: nextHistory, bytes: objectByteLength(cache.historyEntriesBytes, cache.history.size) };
}

function redactHistoryVersion(
  verKey: string,
  verVal: JsonObject,
  parts: CheckpointParts,
  redactor: SecretRedactor,
  sameRedactor: boolean,
): { readonly redactedVal: JsonObject; readonly bytes: number } {
  const existingPart = sameRedactor ? parts.history.get(Number(verKey)) : undefined;
  if (existingPart && existingPart.value === verVal) {
    return { redactedVal: existingPart.value, bytes: existingPart.bytes };
  }
  const redactedVal = redactValue(verVal, redactor);
  return { redactedVal, bytes: serializePart(redactedVal)?.bytes ?? NULL_JSON_BYTES };
}

function syncAdapterCurrentState(
  cache: AdapterRedactorCache,
  value: WorkflowCheckpointValue,
  parts: CheckpointParts,
  redactor: SecretRedactor,
  sameRedactor: boolean,
): { readonly state?: JsonObject; readonly bytes?: number } {
  if (value.state === undefined) return {};
  const versionKey = value.stateVersion !== undefined ? String(value.stateVersion) : undefined;
  const fromHistory = versionKey !== undefined ? cache.history.get(versionKey) : undefined;
  if (fromHistory && fromHistory.source === value.state) {
    return { state: fromHistory.redacted, bytes: fromHistory.bytes };
  }
  if (cache.currentStateSource === value.state && cache.currentStatePart) {
    return { state: cache.currentStatePart.value, bytes: cache.currentStatePart.bytes };
  }
  const part =
    sameRedactor && parts.currentStatePart && parts.currentStatePart.value === value.state
      ? parts.currentStatePart
      : (() => {
          const redacted = redactValue(value.state, redactor);
          return serializePart(redacted) ?? { value: redacted, json: "null", bytes: NULL_JSON_BYTES };
        })();
  cache.currentStateSource = value.state;
  cache.currentStatePart = part;
  return { state: part.value, bytes: part.bytes };
}

function syncAdapterStaticParts(
  cache: AdapterRedactorCache,
  value: WorkflowCheckpointValue,
  parts: CheckpointParts,
  redactor: SecretRedactor,
  sameRedactor: boolean,
): readonly string[] {
  if (!cache.workflowInputCached || cache.workflowInputSource !== value.workflowInput) {
    cache.workflowInputSource = value.workflowInput;
    cache.workflowInputCached = true;
    cache.workflowInput =
      value.workflowInput === undefined
        ? undefined
        : sameRedactor && parts.workflowInput && parts.workflowInput.value === value.workflowInput
          ? parts.workflowInput
          : serializePart(redactValue(value.workflowInput, redactor));
  }
  if (cache.metadataSource !== value.metadata) {
    cache.metadataSource = value.metadata;
    cache.metadataPart =
      value.metadata === undefined
        ? undefined
        : sameRedactor && parts.metadataPart && parts.metadataPart.value === value.metadata
          ? parts.metadataPart
          : serializePart(redactValue(value.metadata, redactor));
  }
  if (cache.completedSource !== value.completedNodeIds || !cache.completedRedacted) {
    const redactedIds = redactValue(value.completedNodeIds, redactor);
    let idsBytes = 0;
    for (const id of redactedIds) idsBytes += utf8ByteLength(JSON.stringify(id));
    cache.completedSource = value.completedNodeIds;
    cache.completedRedacted = redactedIds;
    cache.completedIdsBytes = idsBytes;
  }
  return cache.completedRedacted;
}

function prepareCachedWithRedactor(
  input: WorkflowCheckpointSaveInput,
  meta: PreparedCheckpointMeta,
  redactor: SecretRedactor,
  maxCheckpointBytes: number,
): WorkflowCheckpointRecord {
  const cache = getAdapterRedactorCache(meta.parts, redactor);
  const sameRedactor = redactor === meta.redactor;
  const value = input.value;

  const { nodes, count: nodeCount } = syncAdapterNodes(cache, value.nodes, meta.parts, redactor, sameRedactor);
  const history = syncAdapterStateHistory(cache, value.stateHistory, meta.parts, redactor, sameRedactor);
  const currentState = syncAdapterCurrentState(cache, value, meta.parts, redactor, sameRedactor);
  const completedNodeIds = syncAdapterStaticParts(cache, value, meta.parts, redactor, sameRedactor);

  const redactedValue: WorkflowCheckpointValue = {
    schemaVersion: value.schemaVersion,
    workflowId: redactValue(value.workflowId, redactor),
    runId: redactValue(value.runId, redactor),
    definitionHash: redactValue(value.definitionHash, redactor),
    revision: value.revision,
    status: value.status,
    readyNodeIds: redactValue(value.readyNodeIds, redactor),
    completedNodeIds,
    nodes,
    workflowInput: cache.workflowInput?.value,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    redacted: value.redacted,
    suspension: redactValue(value.suspension, redactor),
    suspensions: redactValue(value.suspensions, redactor),
    resume: sameRedactor ? value.resume : redactValue(value.resume, redactor),
    state: currentState.state,
    stateVersion: value.stateVersion,
    stateHistory: history.object,
    lineage: redactValue(value.lineage, redactor),
    metadata: cache.metadataPart?.value,
    ...(value.execution !== undefined ? { execution: redactValue(value.execution, redactor) } : {}),
    ...(value.completions !== undefined ? { completions: redactValue(value.completions, redactor) } : {}),
    ...(value.compensation !== undefined ? { compensation: redactValue(value.compensation, redactor) } : {}),
  };

  const totalBytes = measureEnvelopeBytes(redactedValue, {
    nodesBytes: objectByteLength(cache.nodesEntriesBytes, nodeCount),
    stateHistoryBytes: history.bytes,
    stateBytes: currentState.bytes,
    completedNodeIdsBytes: arrayByteLength(cache.completedIdsBytes, completedNodeIds.length),
    workflowInputBytes: cache.workflowInput?.bytes,
    metadataBytes: cache.metadataPart?.bytes,
  });

  if (totalBytes > maxCheckpointBytes) {
    throw new WorkflowCheckpointError(`Checkpoint exceeds max bytes (${totalBytes} > ${maxCheckpointBytes})`);
  }

  const updatedAt = nowIso();
  return {
    workflowId: input.workflowId,
    runId: input.runId,
    version: input.version,
    ownership: input.ownership,
    value: {
      ...redactedValue,
      redacted: true,
      updatedAt,
    },
    updatedAt,
  };
}

function redactNodeForAdapter(node: WorkflowNodeCheckpoint, redactor: SecretRedactor, sameRedactor: boolean): WorkflowNodeCheckpoint {
  if (!sameRedactor) {
    return redactValue(node, redactor);
  }
  return {
    nodeId: redactValue(node.nodeId, redactor),
    status: node.status,
    output: node.output,
    error: redactValue(node.error, redactor),
    attempt: node.attempt,
    sessionId: redactValue(node.sessionId, redactor),
    leafId: redactValue(node.leafId, redactor),
    runId: redactValue(node.runId, redactor),
    ...(node.worktree ? { worktree: redactValue(node.worktree, redactor) } : {}),
    stateVersionBefore: node.stateVersionBefore,
    iteration: node.iteration,
    ...(node.visitStart !== undefined ? { visitStart: node.visitStart } : {}),
    lastOutput: node.lastOutput,
    iterations: node.iterations,
    ...(node.items ? { items: node.items } : {}),
  };
}

function measureRedactedNodeBytes(node: WorkflowNodeCheckpoint, parts: CheckpointParts, nodeId: string, sameRedactor: boolean): number {
  if (!sameRedactor) return measureJsonBytes(node);
  const cached = parts.nodes.get(nodeId);
  if (cached && cached.checkpoint === node) return cached.bytes;
  const outputPart = parts.outputs.get(nodeId);
  const lastPart = parts.lastOutputs.get(nodeId);
  const iterParts = parts.iterations.get(nodeId);

  const outputMatched = outputPart !== undefined && node.output === outputPart.value;
  const matchedLast =
    lastPart !== undefined && node.lastOutput === lastPart.value
      ? lastPart
      : outputPart !== undefined && node.lastOutput === outputPart.value
        ? outputPart
        : undefined;
  const iterMatched = iterParts !== undefined && node.iterations !== undefined && iterParts.length === node.iterations.length;

  let delta = 0;
  if (outputMatched) delta += outputPart.bytes - 1;
  if (matchedLast) delta += matchedLast.bytes - 1;
  if (iterMatched) {
    let sum = 0;
    for (const item of iterParts) sum += item.bytes;
    delta += arrayByteLength(sum, iterParts.length) - 1;
  }
  const skeleton: Record<string, unknown> = {
    nodeId: node.nodeId,
    status: node.status,
    output: outputMatched ? 0 : node.output,
    error: node.error,
    attempt: node.attempt,
    sessionId: node.sessionId,
    leafId: node.leafId,
    runId: node.runId,
    ...(node.worktree ? { worktree: node.worktree } : {}),
    stateVersionBefore: node.stateVersionBefore,
    iteration: node.iteration,
    ...(node.visitStart !== undefined ? { visitStart: node.visitStart } : {}),
    lastOutput: matchedLast ? 0 : node.lastOutput,
    iterations: iterMatched ? 0 : node.iterations,
    ...(node.items ? { items: node.items } : {}),
  };
  return measureJsonBytes(skeleton) + delta;
}

export function adapterByteLimits(options: WorkflowCheckpointAdapterOptions = {}): {
  readonly maxCheckpointBytes: number;
  readonly maxNodeOutputBytes: number;
  readonly maxListLimit: number;
} {
  return {
    maxCheckpointBytes: validateWorkflowLimit("maxCheckpointBytes", options.maxCheckpointBytes ?? DEFAULT_MAX_CHECKPOINT_BYTES),
    maxNodeOutputBytes: validateWorkflowLimit("maxNodeOutputBytes", options.maxNodeOutputBytes ?? DEFAULT_MAX_NODE_OUTPUT_BYTES),
    maxListLimit: validateWorkflowLimit("maxListLimit", options.maxListLimit ?? DEFAULT_MAX_LIST_LIMIT),
  };
}

export function parseCheckpointValue(raw: unknown, maxNodeOutputBytes = DEFAULT_MAX_NODE_OUTPUT_BYTES): WorkflowCheckpointValue {
  const value =
    typeof raw === "string"
      ? (JSON.parse(raw) as WorkflowCheckpointValue)
      : raw && typeof raw === "object"
        ? (raw as WorkflowCheckpointValue)
        : undefined;
  if (!value?.nodes || typeof value.nodes !== "object" || Array.isArray(value.nodes)) {
    throw new WorkflowCheckpointError("Invalid checkpoint value payload");
  }
  // A resume takes its ready set from this list; without it the run cannot know which nodes it had selected.
  if (!Array.isArray(value.readyNodeIds) || value.readyNodeIds.some((nodeId) => typeof nodeId !== "string")) {
    throw new WorkflowCheckpointError("Checkpoint value has no readyNodeIds array");
  }
  if (value.schemaVersion !== undefined) {
    if (value.schemaVersion < 1 || value.schemaVersion > WORKFLOW_CHECKPOINT_MAX_SCHEMA_VERSION) {
      throw new WorkflowCheckpointError(`Unsupported checkpoint schemaVersion ${value.schemaVersion}`);
    }
  }
  if (value.revision !== undefined && typeof value.revision !== "string") {
    throw new WorkflowCheckpointError("Checkpoint value has a malformed revision");
  }
  if (!hasCompensationShape(value)) throw new WorkflowCheckpointError("Checkpoint value has malformed compensation records");
  for (const node of Object.values(value.nodes)) {
    validateLoopCheckpointFields(node, maxNodeOutputBytes);
  }
  return value;
}

/** A record read wrongly here would undo a step twice, or run the nodes of a run that was undone. */
function hasCompensationShape(value: WorkflowCheckpointValue): boolean {
  const { completions, compensation } = value;
  const entries =
    completions === undefined ||
    (Array.isArray(completions) &&
      completions.every(
        (entry) =>
          typeof entry?.nodeId === "string" &&
          Number.isSafeInteger(entry.iteration) &&
          entry.iteration >= 0 &&
          (entry.compensated === undefined || entry.compensated === true),
      ));
  if (!entries || compensation === undefined) return entries;
  return typeof compensation?.done === "boolean" && ["failed", "denied", "cancelled"].includes(compensation.cause);
}

function validateLoopCheckpointFields(node: WorkflowNodeCheckpoint, maxNodeOutputBytes: number): void {
  if (!node || typeof node !== "object") throw new WorkflowCheckpointError("Malformed workflow node checkpoint");
  if (node.iteration !== undefined && (!Number.isSafeInteger(node.iteration) || node.iteration < 0)) {
    throw new WorkflowCheckpointError(`Node ${node.nodeId} has an invalid loop iteration count`);
  }
  if (node.visitStart !== undefined && (!Number.isSafeInteger(node.visitStart) || node.visitStart < 0)) {
    throw new WorkflowCheckpointError(`Node ${node.nodeId} has an invalid loop visitStart`);
  }
  if (node.visitStart !== undefined && node.visitStart > (node.iteration ?? 0)) {
    throw new WorkflowCheckpointError(`Node ${node.nodeId} loop visitStart exceeds its iteration count`);
  }
  validateItemRecords(node, maxNodeOutputBytes);
  if (node.iterations === undefined) return;
  // The record count follows the node's own `maxIterations`; the checkpoint as a whole is bounded by `maxCheckpointBytes`.
  if (!Array.isArray(node.iterations)) {
    throw new WorkflowCheckpointError(`Node ${node.nodeId} has malformed loop iteration records`);
  }
  // `WorkflowLimits.maxIterationRecords` keeps only the newest records, so the ledger may start past 0.
  const first = (node.iteration ?? node.iterations.length) - node.iterations.length;
  for (const [index, iteration] of node.iterations.entries()) {
    if (
      !iteration ||
      typeof iteration !== "object" ||
      iteration.schemaVersion !== WORKFLOW_LOOP_ITERATION_SCHEMA_VERSION ||
      typeof iteration.iterationId !== "string" ||
      typeof iteration.done !== "boolean" ||
      iteration.iterationId.length === 0
    ) {
      throw new WorkflowCheckpointError(`Node ${node.nodeId} has malformed loop iteration record`);
    }
    if (iteration.iteration !== first + index) {
      throw new WorkflowCheckpointError(`Node ${node.nodeId} loop iteration count does not match its records`);
    }
    if (iteration.output !== undefined) {
      assertWithinBytes(iteration.output, maxNodeOutputBytes, `Node ${node.nodeId} iteration ${index} output`);
    }
  }
  if (node.iteration === undefined || first < 0) {
    throw new WorkflowCheckpointError(`Node ${node.nodeId} loop iteration count does not match its records`);
  }
}

function validateItemRecords(node: WorkflowNodeCheckpoint, maxNodeOutputBytes: number): void {
  if (node.items === undefined) return;
  if (!Array.isArray(node.items)) throw new WorkflowCheckpointError(`Node ${node.nodeId} has malformed item records`);
  let previous = -1;
  for (const item of node.items as readonly WorkflowNodeItemRecord[]) {
    if (!item || typeof item !== "object" || !Number.isSafeInteger(item.index) || item.index <= previous || !hasItemRecordShape(item)) {
      throw new WorkflowCheckpointError(`Node ${node.nodeId} has a malformed item record`);
    }
    previous = item.index;
    if (item.output !== undefined) {
      assertWithinBytes(item.output, maxNodeOutputBytes, `Node ${node.nodeId} item ${item.index} output`);
    }
  }
}

function hasItemRecordShape(item: WorkflowNodeItemRecord): boolean {
  const optionalString = (value: unknown) => value === undefined || typeof value === "string";
  if (item.status === "failed" ? typeof item.error?.message !== "string" : item.status !== "succeeded" && item.status !== "running") {
    return false;
  }
  return (
    optionalString(item.key) &&
    optionalString(item.sessionId) &&
    (item.worktree === undefined || (typeof item.worktree?.path === "string" && typeof item.worktree.branch === "string"))
  );
}
