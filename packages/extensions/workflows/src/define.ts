import { WorkflowDefinitionError } from "./errors.js";
import { DEFAULT_MAX_NODES, validateWorkflowLimit, validateWorkflowLimits } from "./limits.js";
import { assertSpeculate } from "./nodes.js";
import type {
  FanOutNodeDefinition,
  HumanGateNodeDefinition,
  WorkflowDefinition,
  WorkflowLimits,
  WorkflowNodeDefinition,
  WorkflowNodeKind,
} from "./types.js";

const COMPENSABLE_KINDS: ReadonlySet<string> = new Set<WorkflowNodeKind>(["agent", "function", "workflow", "fan_out", "speculate", "loop"]);

/** Node kinds the 0.13 engine executes. `tool` was retired with `toolNode` (Phase 16). */
const WORKFLOW_NODE_KINDS: ReadonlySet<string> = new Set<WorkflowNodeKind>([
  "agent",
  "function",
  "conditional",
  "fan_out",
  "speculate",
  "join",
  "workflow",
  "loop",
  "route",
  "gate",
  "human_gate",
]);

export interface DefineWorkflowInput {
  readonly id: string;
  readonly revision: string;
  readonly nodes: Readonly<Record<string, WorkflowNodeDefinition>>;
  readonly edges?: readonly (readonly [string, string])[];
  readonly limits?: WorkflowLimits;
  readonly state?: WorkflowDefinition["state"];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly execution?: "supersteps";
  readonly migrations?: WorkflowDefinition["migrations"];
}

export function defineWorkflow(input: DefineWorkflowInput): WorkflowDefinition {
  const id = input.id?.trim();
  if (!id) throw new WorkflowDefinitionError("Workflow id is required");
  const revision = input.revision?.trim();
  if (!revision) throw new WorkflowDefinitionError("Workflow revision is required");

  validateWorkflowLimits(input.limits);
  validateMigrations(input.migrations, revision);
  const nodeIds = Object.keys(input.nodes);
  if (nodeIds.length === 0) throw new WorkflowDefinitionError("Workflow must declare at least one node");

  const maxNodes = input.limits?.maxNodes ?? DEFAULT_MAX_NODES;
  if (nodeIds.length > maxNodes) {
    throw new WorkflowDefinitionError(`Workflow exceeds maxNodes (${nodeIds.length} > ${maxNodes})`);
  }

  const nodeSet = new Set(nodeIds);
  const edges = input.edges ?? [];
  const predecessors = new Map<string, string[]>();
  for (const id of nodeIds) {
    predecessors.set(id, []);
  }
  for (const [from, to] of edges) {
    if (!nodeSet.has(from)) throw new WorkflowDefinitionError(`Edge references unknown node "${from}"`);
    if (!nodeSet.has(to)) throw new WorkflowDefinitionError(`Edge references unknown node "${to}"`);
    if (from === to) throw new WorkflowDefinitionError(`Self-edge is not allowed on node "${from}"`);
    predecessors.get(to)!.push(from);
  }

  const cyclic = hasCycle(nodeIds, edges);
  if (cyclic && input.limits?.maxSupersteps === undefined) {
    throw new WorkflowDefinitionError("Workflow graph contains a cycle");
  }

  for (const [nodeId, node] of Object.entries(input.nodes)) {
    if (!WORKFLOW_NODE_KINDS.has(node.kind)) {
      throw new WorkflowDefinitionError(`Node "${nodeId}" has unknown kind "${node.kind}"`);
    }
    if (node.activation !== undefined && node.activation !== "all" && node.activation !== "any") {
      throw new WorkflowDefinitionError(`Node "${nodeId}" activation must be "all" or "any"`);
    }
    if (node.activation === "any" && (predecessors.get(nodeId)?.length ?? 0) === 0) {
      throw new WorkflowDefinitionError(`Node "${nodeId}" has activation "any" but has zero predecessors`);
    }
    if (node.kind === "route") {
      if (typeof node.select !== "function") {
        throw new WorkflowDefinitionError(`Route node "${nodeId}" requires select()`);
      }
    }
    if ((node.kind === "gate" && typeof node.check !== "function") || (node.kind === "human_gate" && !node.request)) {
      throw new WorkflowDefinitionError(`Gate node "${nodeId}" requires ${node.kind === "gate" ? "check()" : "request"}`);
    }
    if (node.kind === "gate" || node.kind === "human_gate") {
      if (node.onFail !== undefined && !nodeSet.has(node.onFail)) {
        throw new WorkflowDefinitionError(`Gate node "${nodeId}" onFail references unknown node "${node.onFail}"`);
      }
      if (node.maxIterations !== undefined) {
        validateWorkflowLimit(`Node "${nodeId}" maxIterations`, node.maxIterations);
      }
    }
    if (node.kind === "human_gate") validateHumanDeadline(nodeId, node, edges);
    if (node.kind === "conditional") {
      for (const target of [...(node.then ?? []), ...(node.else ?? [])]) {
        if (!nodeSet.has(target)) {
          throw new WorkflowDefinitionError(`Conditional node "${nodeId}" references unknown node "${target}"`);
        }
      }
    }
    if (node.kind === "join" && node.from && !nodeSet.has(node.from)) {
      throw new WorkflowDefinitionError(`Join node "${nodeId}" references unknown node "${node.from}"`);
    }
    if (node.idempotent !== undefined) {
      if (node.idempotent !== "rerun" && node.idempotent !== "resume-session" && node.idempotent !== "fail") {
        throw new WorkflowDefinitionError(`Node "${nodeId}" idempotent must be "rerun", "resume-session", or "fail"`);
      }
      if (node.idempotent === "resume-session" && node.kind !== "agent") {
        throw new WorkflowDefinitionError(`Node "${nodeId}" idempotent "resume-session" is only valid on an agent node`);
      }
    }
    if (node.retries !== undefined && (!Number.isSafeInteger(node.retries) || node.retries < 0)) {
      throw new WorkflowDefinitionError(`Node "${nodeId}" retries must be a non-negative safe integer`);
    }
    for (const key of ["stepMs", "maxMs"] as const) {
      const value = node.retryBackoff?.[key];
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        throw new WorkflowDefinitionError(`Node "${nodeId}" retryBackoff.${key} must be a non-negative safe integer`);
      }
    }
    if (node.timeoutMs !== undefined) {
      validateWorkflowLimit(`Node "${nodeId}" timeoutMs`, node.timeoutMs);
    }
    if (node.kind === "fan_out" && node.maxFanOut !== undefined) {
      validateWorkflowLimit(`Node "${nodeId}" maxFanOut`, node.maxFanOut);
    }
    if (node.kind === "fan_out") validateFanOutPolicy(nodeId, node);
    if (node.kind === "speculate") assertSpeculate(`Node "${nodeId}"`, node);
    validateCompensate(nodeId, node, input.limits);
    if (node.kind === "loop") {
      if (node.maxIterations === undefined) {
        throw new WorkflowDefinitionError(`Loop node "${nodeId}" maxIterations is required`);
      }
      validateWorkflowLimit(`Node "${nodeId}" maxIterations`, node.maxIterations);
      if (typeof node.until !== "function") {
        throw new WorkflowDefinitionError(`Loop node "${nodeId}" requires until()`);
      }
      const hasExecute = typeof node.execute === "function";
      const hasBody = node.body !== undefined;
      if (hasExecute === hasBody) {
        throw new WorkflowDefinitionError(`Loop node "${nodeId}" requires exactly one of execute or body`);
      }
      if (hasBody) {
        if (node.body?.kind !== "function" || typeof node.body.execute !== "function") {
          throw new WorkflowDefinitionError(`Loop node "${nodeId}" body requires execute()`);
        }
      }
    }
  }

  const hasRoute = Object.values(input.nodes).some((n) => n.kind === "route" || n.kind === "gate" || n.kind === "human_gate");
  const execution = cyclic || input.limits?.maxSupersteps !== undefined || hasRoute ? ("supersteps" as const) : undefined;

  return Object.freeze({
    id,
    revision,
    nodes: Object.freeze({ ...input.nodes }),
    edges: Object.freeze(edges.map(([from, to]) => Object.freeze([from, to] as const))),
    limits: input.limits ? Object.freeze({ ...input.limits }) : undefined,
    state: input.state
      ? Object.freeze({
          ...input.state,
          initial: input.state.initial ? Object.freeze({ ...input.state.initial }) : undefined,
          schema: input.state.schema ? Object.freeze({ ...input.state.schema }) : undefined,
        })
      : undefined,
    metadata: input.metadata ? Object.freeze({ ...input.metadata }) : undefined,
    ...(execution ? { execution } : {}),
    ...(input.migrations ? { migrations: Object.freeze({ ...input.migrations }) } : {}),
  });
}

function hasCycle(nodeIds: readonly string[], edges: readonly (readonly [string, string])[]): boolean {
  const successors = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const id of nodeIds) {
    successors.set(id, []);
    indegree.set(id, 0);
  }
  for (const [from, to] of edges) {
    successors.get(from)!.push(to);
    indegree.set(to, (indegree.get(to) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const [id, degree] of indegree) {
    if (degree === 0) queue.push(id);
  }

  let visited = 0;
  while (queue.length > 0) {
    const id = queue.shift()!;
    visited += 1;
    for (const next of successors.get(id) ?? []) {
      const nextDegree = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, nextDegree);
      if (nextDegree === 0) queue.push(next);
    }
  }

  return visited !== nodeIds.length;
}

/** Build adjacency helpers used by the Kahn scheduler. */
export function buildGraph(workflow: WorkflowDefinition): {
  readonly successors: ReadonlyMap<string, readonly string[]>;
  readonly predecessors: ReadonlyMap<string, readonly string[]>;
  readonly indegree: ReadonlyMap<string, number>;
} {
  const successors = new Map<string, string[]>();
  const predecessors = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const id of Object.keys(workflow.nodes)) {
    successors.set(id, []);
    predecessors.set(id, []);
    indegree.set(id, 0);
  }
  for (const [from, to] of workflow.edges) {
    successors.get(from)!.push(to);
    predecessors.get(to)?.push(from);
    indegree.set(to, (indegree.get(to) ?? 0) + 1);
  }
  // Deterministic successor order for joins / event ordering.
  for (const [id, list] of successors) {
    list.sort((a, b) => a.localeCompare(b));
    successors.set(id, list);
  }
  for (const [id, list] of predecessors) {
    list.sort((a, b) => a.localeCompare(b));
    predecessors.set(id, list);
  }
  return { successors, predecessors, indegree };
}

function validateFanOutPolicy(nodeId: string, node: FanOutNodeDefinition): void {
  if (node.settle !== undefined && node.settle !== "failFast" && node.settle !== "all") {
    throw new WorkflowDefinitionError(`Node "${nodeId}" settle must be "failFast" or "all"`);
  }
  if (node.itemRetries !== undefined && (!Number.isSafeInteger(node.itemRetries) || node.itemRetries < 0)) {
    throw new WorkflowDefinitionError(`Node "${nodeId}" itemRetries must be a non-negative safe integer`);
  }
  if (node.checkpointItems !== undefined && typeof node.checkpointItems !== "boolean") {
    throw new WorkflowDefinitionError(`Node "${nodeId}" checkpointItems must be a boolean`);
  }
}

function validateCompensate(nodeId: string, node: WorkflowNodeDefinition, limits: WorkflowLimits | undefined): void {
  const own: unknown = (node as { compensate?: unknown }).compensate;
  const body: unknown = node.kind === "loop" ? node.body?.compensate : undefined;
  if (own === undefined && body === undefined) return;
  if (!COMPENSABLE_KINDS.has(node.kind))
    throw new WorkflowDefinitionError(`Node "${nodeId}" of kind "${node.kind}" cannot have compensate()`);
  if (node.kind === "loop" && node.body && own !== undefined) {
    throw new WorkflowDefinitionError(`Loop node "${nodeId}" has a body: set compensate() on the body`);
  }
  if (typeof (own ?? body) !== "function") throw new WorkflowDefinitionError(`Node "${nodeId}" compensate must be a function`);
  if (limits?.maxIterationRecords !== undefined) {
    throw new WorkflowDefinitionError(`Node "${nodeId}" compensate() needs every output, so limits.maxIterationRecords cannot be set`);
  }
}

function validateHumanDeadline(nodeId: string, node: HumanGateNodeDefinition, edges: readonly (readonly [string, string])[]): void {
  const { onTimeout } = node;
  if (onTimeout === undefined) return;
  if (node.timeoutMs === undefined) throw new WorkflowDefinitionError(`Gate node "${nodeId}" onTimeout requires timeoutMs`);
  if (onTimeout === "fail" || onTimeout === "pass") return;
  if (typeof onTimeout !== "object" || onTimeout === null || typeof onTimeout.route !== "string") {
    throw new WorkflowDefinitionError(`Gate node "${nodeId}" onTimeout must be "fail", "pass", or { route }`);
  }
  if (!edges.some(([from, to]) => from === nodeId && to === onTimeout.route)) {
    throw new WorkflowDefinitionError(`Gate node "${nodeId}" onTimeout route "${onTimeout.route}" is not a declared successor`);
  }
}

function validateMigrations(migrations: WorkflowDefinition["migrations"], revision: string): void {
  for (const [from, migrate] of Object.entries(migrations ?? {})) {
    if (!from || from !== from.trim()) throw new WorkflowDefinitionError(`Migration revision "${from}" is empty or has outer spaces`);
    if (from === revision) throw new WorkflowDefinitionError(`Migration from "${from}" is the current revision`);
    if (typeof migrate !== "function") throw new WorkflowDefinitionError(`Migration from "${from}" must be a function`);
  }
}
