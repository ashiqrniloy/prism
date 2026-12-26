import { createHash, randomUUID } from "node:crypto";
import type { OwnershipScope, SecretRedactor } from "@arnilo/prism";
import { utf8ByteLength } from "@arnilo/prism/util";
import { WorkflowCheckpointError } from "./errors.js";
import { DEFAULT_MAX_CHECKPOINT_BYTES, DEFAULT_MAX_NODE_OUTPUT_BYTES, validateWorkflowLimits } from "./limits.js";
import type { NodeIdempotency, WorkflowDefinition, WorkflowNodeDefinition } from "./types.js";

export function tryStableStringify(value: unknown): string | undefined {
  return JSON.stringify(sortValue(value));
}

export function stableStringify(value: unknown): string {
  return tryStableStringify(value) ?? "null";
}

function sortValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sortValue);
  const record = value as Record<string, unknown>;
  // `fromEntries` defines every key as its own property, so a `__proto__` key is kept too.
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, sortValue(record[key])]),
  );
}

export function hashWorkflowDefinition(workflow: WorkflowDefinition): string {
  return hashWorkflow(workflow, new Set());
}

function hashWorkflow(workflow: WorkflowDefinition, active: Set<WorkflowDefinition>): string {
  if (!workflow.revision?.trim()) throw new WorkflowCheckpointError("Workflow revision is required");
  validateWorkflowLimits(workflow.limits);
  if (active.has(workflow)) throw new WorkflowCheckpointError("Nested workflow definitions contain a cycle");
  active.add(workflow);
  const nodes: Record<string, { kind: string; metadata?: unknown; workflowHash?: string }> = {};
  for (const [id, node] of Object.entries(workflow.nodes).sort(([a], [b]) => a.localeCompare(b))) {
    nodes[id] = {
      kind: node.kind,
      metadata: node.metadata,
      ...(node.activation ? { activation: node.activation } : {}),
      ...(node.kind === "workflow" ? { workflowHash: hashWorkflow(node.workflow, active) } : {}),
    };
  }
  const payload = {
    id: workflow.id,
    revision: workflow.revision,
    nodes,
    edges: workflow.edges.map(([from, to]) => [from, to]),
    limits: workflow.limits ?? {},
    ...(workflow.state ? { state: workflow.state } : {}),
  };
  const hash = createHash("sha256").update(stableStringify(payload)).digest("hex");
  active.delete(workflow);
  return hash;
}

export function measureJsonBytes(value: unknown): number {
  return utf8ByteLength(stableStringify(value));
}

export function assertWithinBytes(value: unknown, maxBytes: number, label: string): void {
  const size = measureJsonBytes(value);
  if (size > maxBytes) {
    throw new WorkflowCheckpointError(`${label} exceeds max bytes (${size} > ${maxBytes})`);
  }
}

export function redactValue<T>(value: T, redactor?: SecretRedactor): T {
  return redactor ? redactor.redact(value) : value;
}

export interface MeasuredNodeOutput {
  readonly value: unknown;
  readonly json: string;
  readonly bytes: number;
  /** True when `JSON.stringify` omits this value as an object property (e.g. `undefined`, function, symbol). */
  readonly omitted: boolean;
}

export function measureNodeOutput(
  output: unknown,
  options: { maxNodeOutputBytes?: number; redactor?: SecretRedactor } = {},
): MeasuredNodeOutput {
  const redacted = redactValue(output, options.redactor);
  const rawJson = tryStableStringify(redacted);
  const json = rawJson ?? "null";
  const bytes = utf8ByteLength(json);
  const maxBytes = options.maxNodeOutputBytes ?? DEFAULT_MAX_NODE_OUTPUT_BYTES;
  if (bytes > maxBytes) {
    throw new WorkflowCheckpointError(`Node output exceeds max bytes (${bytes} > ${maxBytes})`);
  }
  return { value: redacted, json, bytes, omitted: rawJson === undefined };
}

export function boundNodeOutput(output: unknown, options: { maxNodeOutputBytes?: number; redactor?: SecretRedactor } = {}): unknown {
  return measureNodeOutput(output, options).value;
}

export function boundCheckpointValue(value: unknown, options: { maxCheckpointBytes?: number; redactor?: SecretRedactor } = {}): unknown {
  const redacted = redactValue(value, options.redactor);
  assertWithinBytes(redacted, options.maxCheckpointBytes ?? DEFAULT_MAX_CHECKPOINT_BYTES, "Checkpoint");
  return redacted;
}

/** The resume policy for a node the process died inside. Only an agent node has a session to reopen. */
export function nodeIdempotency(node: WorkflowNodeDefinition): NodeIdempotency {
  return node.idempotent ?? (node.kind === "agent" ? "resume-session" : "rerun");
}

export function ownershipMatches(expected: OwnershipScope | undefined, actual: OwnershipScope | undefined): boolean {
  if (!expected) return true;
  if (expected.tenantId !== undefined && expected.tenantId !== actual?.tenantId) return false;
  if (expected.accountId !== undefined && expected.accountId !== actual?.accountId) return false;
  if (expected.userId !== undefined && expected.userId !== actual?.userId) return false;
  return true;
}

export function ownershipExactlyMatches(expected: OwnershipScope | undefined, actual: OwnershipScope | undefined): boolean {
  return expected?.tenantId === actual?.tenantId && expected?.accountId === actual?.accountId && expected?.userId === actual?.userId;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function workflowLoopIterationId(workflowId: string, runId: string, nodeId: string, iteration: number, tenantId?: string): string {
  return [tenantId, workflowId, runId, nodeId, String(iteration)]
    .filter((value): value is string => value !== undefined)
    .map((value) => encodeURIComponent(value))
    .join("/");
}

/**
 * The run id of a nested workflow node's child run on one visit (plan 249 Task 2, ext-orchestration W3).
 * `visit` counts the node's runs in a cyclic workflow (its superstep `iteration`), so a revisit starts its own
 * child run instead of loading the first visit's finished one. Visit 0
 * keeps the pre-0.15 id `<runId>~<nodeId>`, so a checkpoint written before resumes its child unchanged; later
 * visits append `@<visit>` (`@` is always percent-encoded in a node id, so the ids cannot collide).
 */
export function childRunId(runId: string, nodeId: string, visit: number): string {
  const base = `${runId}~${encodeURIComponent(nodeId)}`;
  return visit > 0 ? `${base}@${visit}` : base;
}

/** The child run of a fan-out item whose first child run belongs to an older version of the item. */
export const changedItemRunId = (childId: string, itemKey: string): string => `${childId}#${itemKey}`;

export function createRunId(): string {
  return `wfr_${randomUUID()}`;
}

export function combineSignals(signals: readonly (AbortSignal | undefined)[]): AbortSignal | undefined {
  const active = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  if (typeof AbortSignal.any === "function") return AbortSignal.any(active);
  const controller = new AbortController();
  const onAbort = () => {
    controller.abort(active.find((signal) => signal.aborted)?.reason);
  };
  for (const signal of active) {
    if (signal.aborted) {
      onAbort();
      break;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }
  return controller.signal;
}

export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) throw new DOMException(String(signal.reason ?? "Aborted"), "AbortError");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException(String(signal?.reason ?? "Aborted"), "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The longest delay `setTimeout` keeps; a longer one fires at once. */
export const MAX_TIMER_MS = 2_147_483_647;

/** Calls `reached` once after `ms`, however long that is. Returns the function that cancels it. */
export function startDeadline(
  ms: number,
  reached: () => void,
  arm: (callback: () => void, ms: number) => ReturnType<typeof setTimeout> = setTimeout,
): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const next = (remaining: number): void => {
    const step = Math.min(remaining, MAX_TIMER_MS);
    timer = arm(() => (remaining > step ? next(remaining - step) : reached()), step);
  };
  next(ms);
  return () => clearTimeout(timer);
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: string }).name;
  return name === "AbortError" || name === "WorkflowAbortError";
}

export function errorCode(error: unknown): string | number | undefined {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") return code;
  }
  return undefined;
}
