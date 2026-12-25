/** Speculative attempts: one agent node in several worktrees, one host check each, one choice by host code, one merge. */
import type { Session } from "@arnilo/prism";
import { errorMessage, ignore } from "@arnilo/prism/util";
import { WorkflowAbortError, WorkflowRuntimeError } from "../errors.js";
import { isCheckpointFailure, isWorkflowSuspension, recordNodeItem } from "../run/checkpoint.js";
import { finalFailure, isUnderWay, nestedUnderWay } from "../run/compensation.js";
import { CHECKPOINT_BOUNDS_CODE, itemConcurrency, itemKey, measureItemOutput } from "../run/fan-out-items.js";
import { loadEndedRun, type RuntimeNodeState, resolveMaxFanOut, type SchedulerState } from "../run/main.js";
import { createContext } from "../run/node-execution.js";
import type {
  FanOutNodeDefinition,
  RunWorkflowOptions,
  SpeculateAttemptResult,
  SpeculateCheckResult,
  SpeculateNodeDefinition,
  SpeculateNodeOutput,
  WorkflowDefinition,
  WorkflowNodeCheckpoint,
  WorkflowNodeContext,
  WorkflowNodeItemRecord,
  WorkflowTransitionChannel,
} from "../types.js";
import { changedItemRunId, childRunId, errorCode, isAbortError, redactValue } from "../util.js";
import { executeAgentNode, heldWorktree, WORKSPACE_SERVICE, type WorkspaceLike, type WorktreeHandle } from "./agent-node.js";
import { DEFAULT_MAX_PROFILE_BACKOFF_MS, isProfileBusy, runFanOutPool } from "./fan-out.js";

export interface SpeculateInput {
  readonly node: SpeculateNodeDefinition;
  readonly ctx: WorkflowNodeContext;
  readonly state: SchedulerState;
  readonly options: RunWorkflowOptions;
  readonly bus: WorkflowTransitionChannel;
  readonly activeSessions: Map<string, Session>;
  readonly persist: () => Promise<void>;
}

interface Speculation extends SpeculateInput {
  /** Holds the attempts under `items`. A timed-out execution shares it with its retry, so only one not aborted may write. */
  readonly nodeState: RuntimeNodeState;
  readonly workspace: WorkspaceLike;
  /** The attempts this execution started; `running` until their result is recorded. */
  readonly opened: RuntimeNodeState[];
}

type AttemptRecord = Pick<WorkflowNodeItemRecord, "sessionId" | "worktree">;

/** What a record's `output` holds: the check's verdict and, once the attempt is chosen, where its merge stands. */
interface StoredVerdict extends SpeculateCheckResult {
  readonly into?: string;
  readonly commit?: string;
}

const verdictOf = (record: WorkflowNodeItemRecord): StoredVerdict =>
  record.status === "succeeded" ? (record.output as StoredVerdict) : { pass: false };

const workspaceOf = (options: RunWorkflowOptions) =>
  (options.parent?.prism ?? options.prism)?.services.consume<WorkspaceLike>(WORKSPACE_SERVICE);

export const isSpeculate = (workflow: WorkflowDefinition, nodeId: string): boolean => workflow.nodes[nodeId]?.kind === "speculate";

export async function executeSpeculateNode(input: SpeculateInput): Promise<{ readonly output: SpeculateNodeOutput }> {
  const { node, ctx, state, options } = input;
  const limit = resolveMaxFanOut(state.workflow, node);
  if (node.attempts > limit) {
    throw new WorkflowRuntimeError(
      `Speculate node "${ctx.nodeId}" exceeds maxFanOut (${node.attempts} > ${limit})`,
      "ERR_PRISM_WORKFLOW_FANOUT",
    );
  }
  const workspace = workspaceOf(options);
  if (!workspace || (node.merge !== false && !workspace.merge)) {
    throw new WorkflowRuntimeError(
      `Speculate node "${ctx.nodeId}" needs the "workspace" service${workspace ? " with merge()" : ""}; none is provided`,
      "missing_service",
    );
  }
  const nodeState = state.nodes.get(ctx.nodeId);
  if (!nodeState) throw new WorkflowRuntimeError(`Speculate node "${ctx.nodeId}" has no node state`);
  const run: Speculation = { ...input, nodeState, workspace, opened: [] };
  const chosen = await takeTurn(nodeState, () => reuseAttempts(run));
  if (chosen) return { output: await takeTurn(nodeState, () => settle(run, chosen)) };
  const results = await runAttempts(run);
  const winner = await pick(run, results);
  return { output: await takeTurn(nodeState, () => settle(run, winner, results)) };
}

const turns = new WeakMap<RuntimeNodeState, Promise<unknown>>();

/** Worktree work on one node takes turns: a timed-out execution may still merge or clean up when its retry starts. */
function takeTurn<T>(nodeState: RuntimeNodeState, work: () => Promise<T>): Promise<T> {
  const turn = (turns.get(nodeState) ?? Promise.resolve()).then(work, work);
  turns.set(nodeState, turn);
  return turn;
}

const throwIfAborted = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new WorkflowAbortError();
};

/** Undefined when the worktree is gone. Another failure, such as the workspace's limit, may pass: it must not cost the attempt. */
async function held(workspace: WorkspaceLike, { sessionId, worktree }: AttemptRecord): Promise<WorktreeHandle | undefined> {
  if (!sessionId || !worktree) return undefined;
  try {
    return await heldWorktree(workspace, sessionId, worktree);
  } catch (error) {
    if (errorCode(error) === "workspace_unknown") return undefined;
    throw error;
  }
}

async function dispose(workspace: WorkspaceLike, records: Iterable<AttemptRecord>): Promise<void> {
  for (const record of records) {
    await held(workspace, record)
      .then((handle) => handle?.dispose({ force: true }))
      .catch(ignore("removing an attempt's worktree is best effort; the outcome is already decided"));
  }
}

/** Forgets every attempt and removes its worktree. */
async function discard(run: Speculation): Promise<void> {
  const { nodeState, workspace, ctx } = run;
  const records = nodeState.items ?? [];
  if (!ctx.signal?.aborted) nodeState.items = undefined;
  await dispose(workspace, new Map([...run.opened, ...records].map((record) => [record.sessionId, record])).values());
}

/** Keeps the attempts an earlier execution finished, removes the others; returns the one it had already chosen. */
async function reuseAttempts(run: Speculation): Promise<WorkflowNodeItemRecord | undefined> {
  const { node, ctx, nodeState, workspace } = run;
  throwIfAborted(ctx.signal);
  const chosen = nodeState.items?.find((record) => record.chosen);
  if (chosen) return chosen;
  const kept: WorkflowNodeItemRecord[] = [];
  for (const record of nodeState.items ?? []) {
    const usable =
      record.status !== "running" && record.index < node.attempts && (!verdictOf(record).pass || (await held(workspace, record)));
    if (usable) kept.push(record);
    // Before a new attempt starts: an old worktree counts against the workspace's limit.
    else await dispose(workspace, [record]);
  }
  throwIfAborted(ctx.signal);
  nodeState.items = kept.length > 0 ? kept : undefined;
  return undefined;
}

async function runAttempts(run: Speculation): Promise<SpeculateAttemptResult[]> {
  const { node, ctx, state, options, nodeState, workspace } = run;
  try {
    return await runFanOutPool(node.attempts, (index, signal) => runAttempt(run, index, signal), {
      concurrency: itemConcurrency(node, state, options),
      maxBackoffMs: node.maxProfileBackoffMs ?? DEFAULT_MAX_PROFILE_BACKOFF_MS,
      signal: ctx.signal,
      nodeId: ctx.nodeId,
    });
  } catch (error) {
    // Without the claim on the run, another process may already work in these worktrees.
    if (isCheckpointFailure(error) || options.checkpointGuard?.() === false) throw error;
    await takeTurn(nodeState, async () => {
      if (!ctx.signal?.aborted && !isAbortError(error)) return discard(run);
      // Finished attempts stay for a resume or a retry; the end of a run that has neither removes them.
      return dispose(
        workspace,
        run.opened.filter((attempt) => attempt.status === "running"),
      );
    });
    throw error;
  }
}

async function runAttempt(run: Speculation, index: number, signal: AbortSignal): Promise<SpeculateAttemptResult> {
  const { node, ctx, state, options, nodeState, workspace } = run;
  const finished = nodeState.items?.find((record) => record.index === index && record.status !== "running");
  if (finished) return toResult(finished);

  const attempt: RuntimeNodeState = { nodeId: `${ctx.nodeId}[${index}]`, status: "running" };
  const itemCtx: WorkflowNodeContext = { ...ctx, nodeId: attempt.nodeId, signal };
  const where = () => ({ index, sessionId: attempt.sessionId, worktree: attempt.worktree });
  const failed = (error: unknown): WorkflowNodeItemRecord => {
    const code = errorCode(error);
    const failure = { message: errorMessage(error), ...(code === undefined ? {} : { code }) };
    return { ...where(), status: "failed", error: redactValue(failure, options.redactor) };
  };
  run.opened.push(attempt);
  let ready = false;
  let output: unknown;
  try {
    const result = await executeAgentNode(node.node, itemCtx, options, run.bus, run.activeSessions, {
      nodeState: attempt,
      // Stored before the agent works, so that a resume after a kill finds the worktree.
      opened: async () => {
        throwIfAborted(signal);
        if (attempt.sessionId && node.merge !== false) mergeTarget(run, workspace.worktree.bound?.(attempt.sessionId));
        if (!recordNodeItem(state, nodeState, { ...where(), status: "running" }, options)) throw tooLarge(attempt.nodeId);
        await run.persist();
        ready = true;
      },
    });
    output = result.output;
  } catch (error) {
    if (isProfileBusy(error) && !signal.aborted) nodeState.items = nodeState.items?.filter((record) => record.index !== index);
    // Before the agent started, the cause is the node's set-up and not this attempt.
    if (!ready || isCheckpointFailure(error) || isAbortError(error) || signal.aborted || isProfileBusy(error)) throw error;
    return finish(run, failed(error));
  }
  throwIfAborted(signal);
  if (isWorkflowSuspension(output)) {
    const message = "The attempt's child run suspended; an attempt cannot wait for an answer";
    return finish(run, failed(new WorkflowRuntimeError(message, "child_session_suspended")));
  }
  let record: WorkflowNodeItemRecord;
  try {
    const { sessionId = "", worktree = { path: "", branch: "" } } = attempt;
    const checked = await node.check(itemCtx, { index, sessionId, worktree, output: (output as { output: unknown }).output });
    record = { ...where(), status: "succeeded", output: readVerdict(checked) };
  } catch (error) {
    throwIfAborted(signal);
    record = failed(new WorkflowRuntimeError(errorMessage(error), "check_threw"));
  }
  throwIfAborted(signal);
  return finish(run, record);
}

function readVerdict(value: SpeculateCheckResult): SpeculateCheckResult {
  const { pass, score, output } = value ?? {};
  if (typeof pass !== "boolean" || (score !== undefined && !Number.isFinite(score))) {
    throw new TypeError("check() must return { pass: boolean, score?: number, output? }");
  }
  return { pass, ...(score === undefined ? {} : { score }), ...(output === undefined ? {} : { output }) };
}

const tooLarge = (label: string) =>
  new WorkflowRuntimeError(`${label}: checkpoint would exceed maxCheckpointBytes`, CHECKPOINT_BOUNDS_CODE);

/** Records a finished attempt. A verdict that does not fit the checkpoint fails the attempt. */
async function finish(run: Speculation, record: WorkflowNodeItemRecord): Promise<SpeculateAttemptResult> {
  const { ctx, state, options, nodeState } = run;
  const label = `${ctx.nodeId}[${record.index}]`;
  let saved = record;
  try {
    if (record.status === "succeeded") saved = { ...record, output: measureItemOutput(label, record.output, state, options).value };
    if (!recordNodeItem(state, nodeState, saved, options)) throw tooLarge(label);
  } catch (error) {
    if (errorCode(error) !== CHECKPOINT_BOUNDS_CODE) throw error;
    const { index, sessionId, worktree } = record;
    saved = { index, sessionId, worktree, status: "failed", error: { message: errorMessage(error), code: CHECKPOINT_BOUNDS_CODE } };
    // Without room for this either, the "running" record stays and a resume runs the attempt again.
    if (!recordNodeItem(state, nodeState, saved, options)) return toResult(saved);
  }
  // Its record now decides about the worktree, also when a retry has taken that record over.
  const attempt = run.opened.find((entry) => entry.sessionId === record.sessionId);
  if (attempt) attempt.status = "succeeded";
  await run.persist();
  return toResult(saved);
}

function toResult(record: WorkflowNodeItemRecord): SpeculateAttemptResult {
  const { pass, score, output } = verdictOf(record);
  return {
    index: record.index,
    pass,
    ...(score === undefined ? {} : { score }),
    ...(output === undefined ? {} : { output }),
    ...(record.error ? { error: record.error } : {}),
    ...(record.worktree ? { worktree: record.worktree } : {}),
  };
}

/** The attempt host code picks; only one that passed its check counts. */
async function pick(run: Speculation, results: readonly SpeculateAttemptResult[]): Promise<WorkflowNodeItemRecord> {
  const { node, ctx, nodeState } = run;
  const passed = results.filter((result) => result.pass).map((result) => result.index);
  const index = node.select ? await node.select(results) : passed[0];
  throwIfAborted(ctx.signal);
  const winner = index !== undefined && passed.includes(index) ? nodeState.items?.find((record) => record.index === index) : undefined;
  if (winner) return winner;
  const reasons = results.flatMap((result) => (result.error ? [`attempt ${result.index}: ${result.error.message.slice(0, 200)}`] : []));
  const problem =
    passed.length === 0
      ? `none of its ${results.length} attempts passed`
      : `select() returned ${index === undefined ? "no attempt" : `${index}, which is no attempt that passed`}`;
  const kept = node.keepFailed ? results.flatMap(({ worktree }) => (worktree ? [worktree.path] : [])) : [];
  if (node.keepFailed) nodeState.items = undefined;
  else await takeTurn(nodeState, () => discard(run));
  throw new WorkflowRuntimeError(
    [`Speculate node "${ctx.nodeId}": ${problem}`, ...reasons, ...(kept.length > 0 ? [`kept worktrees: ${kept.join(", ")}`] : [])].join(
      "; ",
    ),
    "ERR_PRISM_WORKFLOW_NO_ATTEMPT_PASSED",
  );
}

/** The branch the chosen attempt is merged into. */
function mergeTarget(run: Speculation, handle: WorktreeHandle | undefined): string | undefined {
  const { merge } = run.node;
  const into = (typeof merge === "object" ? merge.into : undefined) ?? handle?.parentBranch;
  if (into === "HEAD") {
    throw new WorkflowRuntimeError(
      `Speculate node "${run.ctx.nodeId}" has no branch to merge into: the main tree is on no branch. Set merge.into`,
      "merge_target_missing",
    );
  }
  return into;
}

/** Removes the other attempts and merges the chosen one. Each step is stored first, so a resume never picks again. */
async function settle(
  run: Speculation,
  record: WorkflowNodeItemRecord,
  results: readonly SpeculateAttemptResult[] = (run.nodeState.items ?? []).map(toResult),
): Promise<SpeculateNodeOutput> {
  const { node, ctx, nodeState, workspace } = run;
  throwIfAborted(ctx.signal);
  let { commit, into } = verdictOf(record);
  const handle = commit === undefined ? await held(workspace, record) : undefined;
  if (!handle && commit === undefined) {
    await discard(run);
    throw new WorkflowRuntimeError(`Speculate node "${ctx.nodeId}": the worktree of attempt ${record.index} is gone`, "worktree_lost");
  }
  if (node.merge !== false && commit === undefined) into ??= mergeTarget(run, handle);
  throwIfAborted(ctx.signal);
  if (!record.chosen) await choose(run, record, { into });
  await dispose(workspace, nodeState.items?.filter((item) => item.index !== record.index) ?? []);
  if (node.merge !== false) {
    if (commit === undefined) {
      throwIfAborted(ctx.signal);
      commit = await merge(run, record, into);
      // Also when the node timed out meanwhile: its retry must not merge again.
      await choose(run, record, { into, commit });
    }
    await dispose(workspace, [record]);
  }
  return toOutput(record, commit, results);
}

const toOutput = (
  record: WorkflowNodeItemRecord,
  commit: string | undefined,
  results: readonly SpeculateAttemptResult[],
): SpeculateNodeOutput => ({
  chosen: record.index,
  ...(commit === undefined ? {} : { commit }),
  attempts: results.map(({ output: _output, ...result }) => result),
});

/** The output of a node that did not settle although its merge landed. */
export function landedOutput(node: RuntimeNodeState | WorkflowNodeCheckpoint | undefined): SpeculateNodeOutput | undefined {
  const items = node?.items ?? [];
  const record = items.find((item) => item.chosen);
  const commit = record && verdictOf(record).commit;
  return record === undefined || commit === undefined ? undefined : toOutput(record, commit, items.map(toResult));
}

/** A timed-out node can still be merging: nothing stops a merge, and the end of the run depends on it. */
export async function mergesSettled(state: SchedulerState): Promise<void> {
  for (const nodeState of state.nodes.values()) {
    await turns.get(nodeState)?.catch(ignore("the node has its own failure already"));
  }
}

/** Marks the record. The checks' data is dropped: nothing reads it after the choice, and the mark needs room. */
async function choose(run: Speculation, record: WorkflowNodeItemRecord, step: { into?: string; commit?: string }): Promise<void> {
  const { state, options, nodeState } = run;
  const { into, commit } = step;
  const bare = (item: WorkflowNodeItemRecord): WorkflowNodeItemRecord => {
    if (item.status !== "succeeded") return item;
    const { output: _output, ...verdict } = verdictOf(item);
    return { ...item, output: verdict };
  };
  nodeState.items = nodeState.items?.map(bare);
  const output = {
    ...(bare(record).output as object),
    ...(into === undefined ? {} : { into }),
    ...(commit === undefined ? {} : { commit }),
  };
  if (recordNodeItem(state, nodeState, { ...record, chosen: true, output }, options)) return run.persist();
  // The merge is done; without its mark, a crash before the node settles repeats it as an empty merge.
  if (commit === undefined) throw tooLarge(run.ctx.nodeId);
}

async function merge(run: Speculation, record: WorkflowNodeItemRecord, into: string | undefined): Promise<string> {
  const { node, ctx, workspace } = run;
  if (!record.worktree || !workspace.merge || into === undefined) {
    throw new WorkflowRuntimeError(`Speculate node "${ctx.nodeId}" has no branch to merge into. Set merge.into`, "merge_target_missing");
  }
  const { path } = record.worktree;
  const message = (typeof node.merge === "object" ? node.merge.message : undefined) ?? `speculate(${ctx.nodeId}): attempt ${record.index}`;
  const result = await workspace.merge(path, { into, commit: { message } });
  if (result.status === "merged") return result.commit;
  const files = [...result.files.slice(0, 20), ...(result.files.length > 20 ? [`${result.files.length - 20} more`] : [])].join(", ");
  throw new WorkflowRuntimeError(
    `Speculate node "${ctx.nodeId}": attempt ${record.index} conflicts with ${into} in ${files} (worktree ${path})`,
    "ERR_PRISM_WORKFLOW_ATTEMPT_CONFLICT",
  );
}

/** The end of a run in this process. A run that never runs a node again keeps no attempt. */
export async function releaseAttempts(state: SchedulerState, options: RunWorkflowOptions): Promise<void> {
  const over =
    state.status === "cancelled" ||
    state.status === "denied" ||
    state.compensation !== undefined ||
    finalFailure(state.nodes.values()) !== undefined;
  if (over) return releaseRun(state, options);
  // Without a store there is no resume; a chosen attempt that could not be merged stays for the person who merges it.
  const workspace = options.checkpoints ? undefined : workspaceOf(options);
  if (workspace)
    await dispose(
      workspace,
      attemptsOf(state).filter((record) => !record.chosen),
    );
}

const attemptsOf = (state: SchedulerState): readonly WorkflowNodeItemRecord[] => [
  ...state.abandonedAttempts,
  ...[...state.nodes.values()].flatMap((node) => (isSpeculate(state.workflow, node.nodeId) ? (node.items ?? []) : [])),
];

/** Removes every attempt of a run that is over, and those of the nested runs it left unfinished. */
export async function releaseRun(state: SchedulerState, options: RunWorkflowOptions): Promise<void> {
  const workspace = workspaceOf(options);
  if (!workspace) return;
  await dispose(workspace, attemptsOf(state));
  for (const { child } of state.liveRuns) await releaseRun(child, options);
  const { checkpoints } = options;
  if (!checkpoints) return;
  // The end of a run does not depend on its signal.
  const stored = { ...options, checkpoints, signal: undefined };
  for (const { workflow, runId } of await unfinishedRuns(state, stored)) {
    const child = await loadEndedRun(workflow, runId, stored).catch(ignore("a nested run that cannot be read has no attempt to find"));
    if (child) await releaseRun(child, stored);
  }
}

interface NestedRun {
  readonly workflow: WorkflowDefinition;
  readonly runId: string;
}

async function unfinishedRuns(state: SchedulerState, options: RunWorkflowOptions): Promise<readonly NestedRun[]> {
  const runs: NestedRun[] = nestedUnderWay(state.workflow, state.nodes.values()).map(({ nodeId, node, visit }) => ({
    workflow: node.workflow,
    runId: childRunId(state.runId, nodeId, visit),
  }));
  for (const saved of state.nodes.values()) {
    const node = state.workflow.nodes[saved.nodeId];
    if (node?.kind !== "fan_out" || !isUnderWay(saved)) continue;
    const found = await itemRuns(node, saved, state, options).catch(ignore("items() and route() may be what failed the node"));
    runs.push(...(found ?? []));
  }
  return runs;
}

/** The child runs a fan-out may have started. Its checkpoint does not name them, so its items are routed again. */
async function itemRuns(
  node: FanOutNodeDefinition,
  { nodeId, iteration = 0 }: RuntimeNodeState,
  state: SchedulerState,
  options: RunWorkflowOptions,
): Promise<readonly NestedRun[]> {
  const ctx = createContext(state, nodeId, options);
  const items = await node.items(ctx);
  if (items.length > resolveMaxFanOut(state.workflow, node)) return [];
  return items.flatMap((item, index) => {
    const target = node.route(item, index, ctx);
    if (target.kind !== "workflow") return [];
    const runId = childRunId(state.runId, `${nodeId}[${index}]`, iteration);
    const key = redactValue(itemKey(item, options.redactor), options.redactor);
    return [runId, ...(key === undefined ? [] : [changedItemRunId(runId, key)])].map((id) => ({ workflow: target.workflow, runId: id }));
  });
}
