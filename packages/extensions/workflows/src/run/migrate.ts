/** Moves a stored run of an earlier definition revision onto the current definition, in memory. */
import type { JsonObject } from "@arnilo/prism";
import { errorMessage, ignore } from "@arnilo/prism/util";
import { parseCheckpointValue } from "../checkpoint-core.js";
import { WorkflowCheckpointError } from "../errors.js";
import { DEFAULT_MAX_STATE_BYTES } from "../limits.js";
import type {
  RunWorkflowOptions,
  WorkflowCheckpointRecord,
  WorkflowCheckpointValue,
  WorkflowDefinition,
  WorkflowExecutionCheckpoint,
  WorkflowMigrationOutput,
  WorkflowNodeCheckpoint,
  WorkflowSuspensionDescriptor,
} from "../types.js";
import { assertWithinBytes, redactValue, stableStringify } from "../util.js";
import { compensableOf } from "./compensation.js";
import { neverStarted, placeInGraph } from "./migrate-graph.js";
import { readSuspensions, suspensionOwner } from "./suspensions.js";

const MIGRATION_CODE = "ERR_PRISM_WORKFLOW_MIGRATION";

export interface MigratedRecord {
  readonly record: WorkflowCheckpointRecord;
  /** A suspension's id in the migrated run. A reviewer answers under the id the stored run showed. */
  readonly currentId: (suspensionId: string) => string;
}

/**
 * The record with the definition's migrations applied, or `undefined` when none leads from its revision. Nothing is
 * written: the run's first checkpoint saves the result under the record's own version, so a failure before that
 * leaves the stored run as it was.
 */
export async function migrateRecord(
  workflow: WorkflowDefinition,
  record: WorkflowCheckpointRecord,
  definitionHash: string,
  options: RunWorkflowOptions,
): Promise<MigratedRecord | undefined> {
  const { revision } = record.value;
  if (revision === undefined || revision === workflow.revision || !migrationFrom(workflow, revision)) return undefined;
  try {
    const { value: migrated, origins } = applyMigrations(workflow, record, revision);
    assertFitsDefinition(workflow, migrated, origins);
    const ids = new Map([...origins].map(([id, stored]) => [stored, id]));
    const value = placeInGraph(workflow, migrated, (id) => ids.get(id));
    await assertStateValid(workflow, value.state ?? {}, options);
    const suspended = readSuspensions(record.value);
    return {
      record: {
        ...record,
        value: { ...parseCheckpointValue(value, Number.POSITIVE_INFINITY), definitionHash, revision: workflow.revision },
      },
      currentId: (id) => (suspended.has(id) ? (ids.get(id) ?? id) : id),
    };
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new WorkflowCheckpointError(
      redactValue(`Migration of run ${record.runId} from revision "${revision}" failed: ${errorMessage(error)}`, options.redactor),
      MIGRATION_CODE,
    );
  }
}

function migrationFrom(workflow: WorkflowDefinition, revision: string) {
  return workflow.migrations && Object.hasOwn(workflow.migrations, revision) ? workflow.migrations[revision] : undefined;
}

/** `origins` maps each remaining node id to its id in the stored run. */
function applyMigrations(
  workflow: WorkflowDefinition,
  record: WorkflowCheckpointRecord,
  stored: string,
): { readonly value: WorkflowCheckpointValue; readonly origins: ReadonlyMap<string, string> } {
  let value = record.value;
  let origins: ReadonlyMap<string, string> = new Map(Object.keys(value.nodes).map((id) => [id, id]));
  let revision = stored;
  const seen = new Set<string>();
  while (revision !== workflow.revision) {
    if (seen.has(revision)) throw new Error(`the migrations reach revision "${revision}" twice`);
    seen.add(revision);
    const migrate = migrationFrom(workflow, revision);
    if (!migrate) throw new Error(`no migration from revision "${revision}"`);
    const output: unknown = migrate({
      workflowId: record.workflowId,
      runId: record.runId,
      revision,
      ...structuredClone({ nodes: value.nodes, state: value.state ?? {}, workflowInput: value.workflowInput }),
    });
    assertOutput(output);
    const rename = nodeRenamer(value.nodes, output.nodeMap ?? {});
    const renamed = new Map<string, string>();
    for (const [id, origin] of origins) {
      const next = rename(id);
      if (next !== undefined) renamed.set(next, origin);
    }
    origins = renamed;
    value = withState(renameNodes(value, rename), output.state);
    revision = output.to ?? workflow.revision;
  }
  return { value, origins };
}

function assertOutput(output: unknown): asserts output is WorkflowMigrationOutput {
  // A promise is refused by name: it has none of the fields, so it would read as "nothing changes".
  if (output instanceof Promise) output.catch(ignore("the migration is refused below, whatever its promise does"));
  if (!isPlainRecord(output)) throw new Error("a migration must return a plain object, not a promise");
  if (output.to !== undefined && typeof output.to !== "string") throw new Error("the migration's `to` must be a revision string");
  if (output.nodeMap !== undefined && !isPlainRecord(output.nodeMap)) throw new Error("the migration's `nodeMap` must be an object");
  for (const target of Object.values(output.nodeMap ?? {})) {
    if (target !== null && typeof target !== "string") throw new Error("a `nodeMap` value must be a node id or null");
  }
  if (output.state !== undefined && !isPlainRecord(output.state)) throw new Error("the migration's `state` must be an object");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Promise);
}

/** Finished, or never started: no child run, session or item is tied to the node's id. */
function isSettled(node: WorkflowNodeCheckpoint): boolean {
  return neverStarted(node) || node.status === "succeeded" || node.status === "skipped" || node.status === "denied";
}

/** Maps an id to its new one, `undefined` when dropped. An id inside a nested run keeps its form. */
function nodeRenamer(
  nodes: WorkflowCheckpointValue["nodes"],
  nodeMap: Readonly<Record<string, string | null>>,
): (id: string) => string | undefined {
  const names = new Map<string, string | undefined>();
  const taken = new Set<string>();
  for (const [id, node] of Object.entries(nodes)) {
    const target = Object.hasOwn(nodeMap, id) ? nodeMap[id] : id;
    if (target === null || target === undefined) {
      if (!isSettled(node)) throw new Error(`node "${id}" is ${node.status} and cannot be dropped`);
      names.set(id, undefined);
      continue;
    }
    if (taken.has(target)) throw new Error(`two nodes map to "${target}"`);
    taken.add(target);
    names.set(id, target);
  }
  return (id) => (names.has(id) ? names.get(id) : id);
}

function renameNodes(value: WorkflowCheckpointValue, rename: (id: string) => string | undefined): WorkflowCheckpointValue {
  const ids = (list: readonly string[]) => list.map(rename).filter((id) => id !== undefined);
  const keyed = <T, U>(entries: Readonly<Record<string, T>>, map: (entry: T, id: string) => U | undefined): Record<string, U> => {
    const next: Record<string, U> = {};
    for (const [oldId, entry] of Object.entries(entries)) {
      const id = rename(oldId);
      const mapped = id === undefined ? undefined : map(entry, id);
      if (id !== undefined && mapped !== undefined) next[id] = mapped;
    }
    return next;
  };
  const descriptor = (entry: WorkflowSuspensionDescriptor, nodeId: string) => ({ ...entry, nodeId });
  const single = value.suspension ? rename(value.suspension.nodeId) : undefined;
  const resumed = value.resume ? rename(value.resume.nodeId) : undefined;
  for (const [target, { from }] of Object.entries(value.execution?.pending ?? {})) {
    const lost = [target, ...from].find((id) => rename(id) === undefined);
    // A node that has not started gets its activations from the new graph; one that waits to run again cannot.
    if (lost !== undefined && !neverStarted(value.nodes[target])) {
      throw new Error(`node "${lost}" cannot be dropped: node "${target}" waits to run again`);
    }
  }
  for (const { nodeId, compensated } of value.completions ?? []) {
    if (!compensated && rename(nodeId) === undefined) throw new Error(`node "${nodeId}" cannot be dropped: its compensate() has not run`);
  }
  const completions = value.completions?.flatMap((entry) => {
    const nodeId = rename(entry.nodeId);
    return nodeId === undefined ? [] : [{ ...entry, nodeId }];
  });
  const pending = (entry: WorkflowExecutionCheckpoint["pending"][string]) => {
    const from = ids(entry.from);
    return from.length > 0 ? { ...entry, from } : undefined;
  };
  return {
    ...value,
    nodes: keyed(value.nodes, (node, nodeId) => ({ ...node, nodeId })),
    readyNodeIds: ids(value.readyNodeIds),
    completedNodeIds: ids(value.completedNodeIds),
    suspension: value.suspension && single !== undefined ? descriptor(value.suspension, single) : undefined,
    suspensions: value.suspensions && keyed(value.suspensions, descriptor),
    resume: value.resume && resumed !== undefined ? { ...value.resume, nodeId: resumed } : undefined,
    ...(value.execution ? { execution: { ...value.execution, pending: keyed(value.execution.pending, pending) } } : {}),
    ...(completions ? { completions } : {}),
  };
}

/** A changed state is one new version, so the state before the migration stays in the history. */
function withState(value: WorkflowCheckpointValue, next: JsonObject | undefined): WorkflowCheckpointValue {
  const current = value.state ?? {};
  if (next === undefined || stableStringify(next) === stableStringify(current)) return value;
  const state = structuredClone(next);
  const version = value.stateVersion ?? 0;
  const history = value.stateHistory ?? { [String(version)]: current };
  return { ...value, state, stateVersion: version + 1, stateHistory: { ...history, [String(version + 1)]: state } };
}

function assertFitsDefinition(workflow: WorkflowDefinition, value: WorkflowCheckpointValue, origins: ReadonlyMap<string, string>): void {
  for (const [id, node] of Object.entries(value.nodes)) {
    const definition = Object.hasOwn(workflow.nodes, id) ? workflow.nodes[id] : undefined;
    if (!definition) throw new Error(`node "${id}" does not exist in revision "${workflow.revision}"; map it to a new id or to null`);
    const origin = origins.get(id);
    // The ids of its child runs are built from the node's id, so a new id would start those runs again.
    if (origin !== id && (definition.kind === "workflow" || definition.kind === "fan_out") && !isSettled(node)) {
      throw new Error(`node "${origin}" is ${node.status} and cannot be renamed: its child run would be lost`);
    }
  }
  for (const id of Object.keys(value.suspensions ?? {})) {
    if (!suspensionOwner(workflow, id)) throw new Error(`suspension "${id}" names no node of revision "${workflow.revision}"`);
  }
  for (const { nodeId, compensated } of value.completions ?? []) {
    if (!compensated && !compensableOf(workflow.nodes[nodeId])) {
      throw new Error(`node "${nodeId}" completed with compensate(), and has none in revision "${workflow.revision}"`);
    }
  }
  if ((value.execution !== undefined) !== (workflow.execution === "supersteps")) {
    throw new Error("a run cannot move between the DAG and the superstep scheduler");
  }
}

async function assertStateValid(workflow: WorkflowDefinition, state: JsonObject, options: RunWorkflowOptions): Promise<void> {
  assertWithinBytes(state, workflow.limits?.maxStateBytes ?? DEFAULT_MAX_STATE_BYTES, "Workflow state");
  await options.validateState?.({ value: structuredClone(state), schema: workflow.state?.schema, signal: options.signal });
}
