import type { OwnershipScope, PackageAPI } from "@arnilo/prism";
import { errorMessage } from "@arnilo/prism/util";
import { WorkflowCheckpointError } from "./errors.js";
import { validateWorkflowLimit } from "./limits.js";
import { LeaseConflictError } from "./memory-leases.js";
import { readSuspensions } from "./run/suspensions.js";
import { resumeWorkflow } from "./run.js";
import { storeCheckpoints } from "./services.js";
import type {
  RunWorkflowOptions,
  WorkflowCheckpointAdapter,
  WorkflowCheckpointRecord,
  WorkflowDefinition,
  WorkflowRunStatus,
  WorkflowSuspensionDescriptor,
} from "./types.js";
import { errorCode, ownershipExactlyMatches, redactValue } from "./util.js";

/** Runs one `expireHumanSteps` call reads and may resume; its `limit`. */
const EXPIRE_PAGE_RUNS = 20;

export interface HumanStepQuery {
  /** Resolves the `checkpoints` service a store package provides. One of `prism` and `checkpoints` is required. */
  readonly prism?: PackageAPI;
  readonly checkpoints?: WorkflowCheckpointAdapter;
  /** Matched exactly: a field left out means runs saved without it, not every value. */
  readonly ownership?: OwnershipScope;
  readonly workflowId?: string;
  /** The `nextCursor` of the previous page. */
  readonly cursor?: string;
  /** Suspended runs read per page; default and maximum are the checkpoint adapter's. */
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export interface PendingHumanStep {
  readonly workflowId: string;
  readonly runId: string;
  /** The suspension to name in `resume.nodeId`: a node id, or `<workflowNode>/<child id>` inside a nested run. */
  readonly nodeId: string;
  /** The `resume.expectedVersion` this step was read at. */
  readonly version: number;
  readonly reason: string;
  /** The `kind` in the suspension's data: a `humanGate`'s request kind. */
  readonly kind?: string;
  readonly requestedAt: string;
  readonly deadlineAt?: string;
}

export interface PendingHumanStepPage {
  readonly items: readonly PendingHumanStep[];
  readonly nextCursor?: string;
}

export interface ExpireHumanStepsInput
  extends Omit<
    RunWorkflowOptions,
    | "resume"
    | "validateResume"
    | "runId"
    | "initialState"
    | "metadata"
    | "parent"
    | "transitions"
    | "nestedDepth"
    | "nestedDepthLimit"
    | "fencingToken"
    | "checkpointGuard"
  > {
  /** The definitions a resume needs. A run whose definition is missing is skipped. */
  readonly workflows: readonly WorkflowDefinition[] | ((workflowId: string) => WorkflowDefinition | undefined);
  readonly workflowId?: string;
  readonly cursor?: string;
  /** Suspended runs read, and so at most resumed, per call. Default 20. */
  readonly limit?: number;
}

export interface ExpiredHumanStep {
  readonly workflowId: string;
  readonly runId: string;
  readonly nodeId: string;
  /** The run's status after the resume; still `suspended` when another step waits or the resume was refused. */
  readonly status: WorkflowRunStatus;
  readonly error?: { readonly message: string; readonly code?: string | number };
}

export interface SkippedHumanStep {
  readonly workflowId: string;
  readonly runId: string;
  /** `claimed`: another process holds the run's lease. `changed`: the run moved on after the page was read. */
  readonly reason: "no_definition" | "claimed" | "changed";
}

export interface ExpireHumanStepsResult {
  readonly expired: readonly ExpiredHumanStep[];
  readonly skipped: readonly SkippedHumanStep[];
  readonly nextCursor?: string;
}

/** One page of the steps that suspended runs wait on, newest run first. Call again with `nextCursor` for the rest. */
export async function listPendingHumanSteps(
  input: HumanStepQuery & {
    /** Only steps whose deadline is at or before this time. */
    readonly before?: string | Date;
  },
): Promise<PendingHumanStepPage> {
  const before = input.before === undefined ? undefined : new Date(input.before).getTime();
  if (Number.isNaN(before)) throw new WorkflowCheckpointError("`before` is not a valid date");
  const { records, nextCursor } = await suspendedRuns(input, resolveCheckpoints(input));
  const items = records.flatMap((record) =>
    [...readSuspensions(record.value).values()]
      .filter((step) => before === undefined || isPastDeadline(step, before))
      .map((step) => toPendingStep(record, step)),
  );
  return { items, ...(nextCursor === undefined ? {} : { nextCursor }) };
}

/**
 * Resumes the steps past their deadline on one page of suspended runs, each with its own `onTimeout`. One failing run
 * does not stop the others. Call again with `nextCursor` until it is undefined.
 */
export async function expireHumanSteps(input: ExpireHumanStepsInput): Promise<ExpireHumanStepsResult> {
  const { workflows, workflowId, cursor, limit = EXPIRE_PAGE_RUNS, ...options } = input;
  const checkpoints = resolveCheckpoints(options);
  const find =
    typeof workflows === "function"
      ? workflows
      : (id: string): WorkflowDefinition | undefined => workflows.find((entry) => entry.id === id);
  const { records, nextCursor } = await suspendedRuns({ ...options, workflowId, cursor, limit }, checkpoints);
  const expired: ExpiredHumanStep[] = [];
  const skipped: SkippedHumanStep[] = [];
  for (const record of records) {
    const now = options.now?.() ?? Date.now();
    const steps = [...readSuspensions(record.value).values()].filter((step) => isPastDeadline(step, now));
    if (steps.length === 0) continue;
    const run = { workflowId: record.workflowId, runId: record.runId };
    const workflow = find(record.workflowId);
    if (!workflow) {
      skipped.push({ ...run, reason: "no_definition" });
      continue;
    }
    const outcome = await expireRun(workflow, record, steps, { ...options, checkpoints });
    expired.push(...outcome.expired);
    if (outcome.skipped) skipped.push({ ...run, reason: outcome.skipped });
  }
  return { expired, skipped, ...(nextCursor === undefined ? {} : { nextCursor }) };
}

/** Each step read is tried once, so a node that suspends again with a short deadline cannot hold the sweep. */
async function expireRun(
  workflow: WorkflowDefinition,
  record: WorkflowCheckpointRecord,
  steps: readonly WorkflowSuspensionDescriptor[],
  options: RunWorkflowOptions & { readonly checkpoints: WorkflowCheckpointAdapter },
): Promise<{ readonly expired: readonly ExpiredHumanStep[]; readonly skipped?: "claimed" | "changed" }> {
  const run = { workflowId: record.workflowId, runId: record.runId };
  const expired: ExpiredHumanStep[] = [];
  let version = record.version;
  let pending = readSuspensions(record.value);
  for (const { nodeId, requestedAt } of steps) {
    if (pending.get(nodeId)?.requestedAt !== requestedAt) continue;
    try {
      const result = await resumeWorkflow(workflow, run, { ...options, resume: { nodeId, decision: "expire", expectedVersion: version } });
      expired.push({ ...run, nodeId, status: result.status });
      if (result.status !== "suspended") break;
      version = result.version;
      pending = readSuspensions(result);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (error instanceof LeaseConflictError) return { expired, skipped: "claimed" };
      const current = await options.checkpoints.load({ ...run, ownership: options.ownership, signal: options.signal });
      if (error instanceof WorkflowCheckpointError && error.code === "ERR_PRISM_WORKFLOW_CHECKPOINT" && current?.version !== version) {
        return { expired, skipped: "changed" };
      }
      const code = errorCode(error);
      expired.push({
        ...run,
        nodeId,
        status: current?.value.status ?? "failed",
        error: { message: redactValue(errorMessage(error), options.redactor), ...(code === undefined ? {} : { code }) },
      });
      break;
    }
  }
  return { expired };
}

function resolveCheckpoints(input: Pick<HumanStepQuery, "prism" | "checkpoints">): WorkflowCheckpointAdapter {
  const checkpoints = input.checkpoints ?? storeCheckpoints(input.prism);
  if (!checkpoints) throw new WorkflowCheckpointError("Human steps need `checkpoints` or a `prism` package API that provides them");
  return checkpoints;
}

async function suspendedRuns(
  query: HumanStepQuery,
  checkpoints: WorkflowCheckpointAdapter,
): Promise<{ readonly records: readonly WorkflowCheckpointRecord[]; readonly nextCursor?: string }> {
  if (!checkpoints.list) throw new WorkflowCheckpointError("Human steps need a checkpoint adapter with list()");
  if (query.limit !== undefined) validateWorkflowLimit("limit", query.limit);
  const { workflowId, ownership, cursor, limit, signal } = query;
  const page = await checkpoints.list({ workflowId, ownership, status: "suspended", cursor, limit, signal });
  // `list` reads a missing ownership field as "any", which here would hand out another tenant's runs.
  const records = page.items.filter((record) => ownershipExactlyMatches(ownership, record.ownership) && !isNestedRun(record));
  return { records, nextCursor: page.nextCursor };
}

/** A child run is a record of its own, but its parent's record already holds its steps. */
function isNestedRun(record: WorkflowCheckpointRecord): boolean {
  const parentRunId = record.value.metadata?.parentRunId;
  return typeof parentRunId === "string" && record.runId.startsWith(`${parentRunId}~`);
}

function isPastDeadline(step: WorkflowSuspensionDescriptor, now: number): boolean {
  return step.deadlineAt !== undefined && Date.parse(step.deadlineAt) <= now;
}

function toPendingStep(record: WorkflowCheckpointRecord, step: WorkflowSuspensionDescriptor): PendingHumanStep {
  const kind = (step.data as { kind?: unknown } | null | undefined)?.kind;
  return {
    workflowId: record.workflowId,
    runId: record.runId,
    nodeId: step.nodeId,
    version: record.version,
    reason: step.reason,
    ...(typeof kind === "string" ? { kind } : {}),
    requestedAt: step.requestedAt,
    ...(step.deadlineAt === undefined ? {} : { deadlineAt: step.deadlineAt }),
  };
}
