/** Places a migrated run in its new graph: what finished before decides which waiting nodes run and which do not. */
import { buildGraph } from "../define.js";
import type { WorkflowCheckpointValue, WorkflowDefinition, WorkflowNodeCheckpoint } from "../types.js";
import { initialReadyNodes } from "./main.js";
import { activationTargets } from "./node-execution.js";

type Nodes = WorkflowCheckpointValue["nodes"];
type Graph = ReturnType<typeof buildGraph>;

/** `stateVersionBefore` is set by a node's first attempt and kept from then on; a resume clears `attempt`. */
export function neverStarted(node: WorkflowNodeCheckpoint | undefined): boolean {
  if (!node) return true;
  const waiting = node.status === "pending" || node.status === "ready" || node.status === "aborted";
  return waiting && !node.iteration && node.stateVersionBefore === undefined;
}

/** `currentId` maps a node id of the stored run to its new one, `undefined` when dropped. */
export function placeInGraph(
  workflow: WorkflowDefinition,
  value: WorkflowCheckpointValue,
  currentId: (storedId: string) => string | undefined,
): WorkflowCheckpointValue {
  const graph = buildGraph(workflow);
  if (!value.execution) return { ...value, nodes: skipUnselected(workflow, graph, value.nodes) };
  return activateWaiting(workflow, graph, value, value.execution, currentId);
}

/** The DAG scheduler runs every node whose predecessors are done, so an unselected one must be saved as skipped. */
function skipUnselected(workflow: WorkflowDefinition, graph: Graph, stored: Nodes): Nodes {
  const nodes: Record<string, WorkflowNodeCheckpoint> = { ...stored };
  const unselected = (from: string, to: string) => {
    const node = nodes[from];
    const definition = workflow.nodes[from];
    if (node?.status !== "succeeded" || definition?.kind !== "conditional") return false;
    return !activationTargets(graph, from, definition, node.output).includes(to);
  };
  for (const id of topologicalOrder(graph)) {
    if (!neverStarted(nodes[id])) continue;
    const predecessors = graph.predecessors.get(id) ?? [];
    const allSkipped = predecessors.length > 0 && predecessors.every((from) => nodes[from]?.status === "skipped");
    if (allSkipped || predecessors.some((from) => unselected(from, id))) nodes[id] = { nodeId: id, status: "skipped" };
  }
  return nodes;
}

function topologicalOrder(graph: Graph): readonly string[] {
  const remaining = new Map(graph.indegree);
  const order = [...remaining].filter(([, degree]) => degree === 0).map(([id]) => id);
  for (const id of order) {
    for (const next of graph.successors.get(id) ?? []) {
      const degree = (remaining.get(next) ?? 0) - 1;
      remaining.set(next, degree);
      if (degree === 0) order.push(next);
    }
  }
  return order;
}

/**
 * The superstep scheduler runs only what a finished node activated, so a node that has not started gets the
 * activations its predecessors in the new graph would have sent it. Without them it would wait forever and the run
 * would still end as succeeded.
 */
function activateWaiting(
  workflow: WorkflowDefinition,
  graph: Graph,
  value: WorkflowCheckpointValue,
  execution: NonNullable<WorkflowCheckpointValue["execution"]>,
  currentId: (storedId: string) => string | undefined,
): WorkflowCheckpointValue {
  const { nodes } = value;
  const ready = new Set(value.readyNodeIds);
  const pending = new Map(Object.entries(execution.pending).map(([id, entry]) => [id, { ...entry, from: new Set(entry.from) }]));
  const mayStart = (id: string) =>
    !ready.has(id) && neverStarted(nodes[id]) && (Object.hasOwn(nodes, id) || !leadsToStarted(graph, nodes, execution.pending, id));

  for (const [from, node] of Object.entries(nodes)) {
    if (node.status !== "succeeded") continue;
    for (const target of selectedTargets(workflow, graph, from, node.output, currentId)) {
      if (!mayStart(target)) continue;
      const entry = pending.get(target) ?? { from: new Set<string>(), round: execution.superstep };
      entry.from.add(from);
      pending.set(target, entry);
    }
  }
  const fresh = new Map(Object.keys(workflow.nodes).map((nodeId) => [nodeId, { nodeId, status: "pending" as const }]));
  const sources = initialReadyNodes(workflow, graph, fresh, graph.indegree).filter(mayStart);
  return {
    ...value,
    readyNodeIds: [...value.readyNodeIds, ...sources],
    execution: {
      ...execution,
      pending: Object.fromEntries([...pending].map(([id, entry]) => [id, { ...entry, from: [...entry.from].sort() }])),
    },
  };
}

function selectedTargets(
  workflow: WorkflowDefinition,
  graph: Graph,
  id: string,
  output: unknown,
  currentId: (storedId: string) => string | undefined,
): readonly string[] {
  const node = workflow.nodes[id];
  if (!node) return [];
  const current = (stored: unknown) =>
    Array.isArray(stored) ? stored.map((target) => currentId(String(target))).filter((target) => target !== undefined) : [];
  // A route's choice and a failed gate's target are ids of the stored run; any other selection follows from the graph.
  if (node.kind === "route") return current(output);
  if (node.kind === "gate" || node.kind === "human_gate") {
    const result = typeof output === "object" && output !== null ? (output as { pass?: unknown; route?: unknown }) : {};
    if (result.pass !== true) return current(result.route);
  }
  return activationTargets(graph, id, node, output);
}

/**
 * True when the new node `id` leads, through new nodes only, to a node that already started: running it now would
 * run that one again. Refused when a node still waiting needs it too, since that one would then never run.
 */
function leadsToStarted(graph: Graph, nodes: Nodes, pending: Readonly<Record<string, unknown>>, id: string): boolean {
  const seen = new Set([id]);
  let started: string | undefined;
  let waiting: string | undefined;
  for (const current of seen) {
    for (const next of graph.successors.get(current) ?? []) {
      if (!Object.hasOwn(nodes, next)) seen.add(next);
      else if (neverStarted(nodes[next]) || Object.hasOwn(pending, next)) waiting ??= next;
      else started ??= next;
    }
  }
  if (started !== undefined && waiting !== undefined) {
    throw new Error(`new node "${id}" leads to "${started}", which already started, and to "${waiting}", which has not`);
  }
  return started !== undefined;
}
