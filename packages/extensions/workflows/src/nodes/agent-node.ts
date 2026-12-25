import {
  AgentDecisionError,
  type AgentEvent,
  type AgentInput,
  type Decision,
  finalAssistantMessage,
  type JsonObject,
  type Message,
  type RunOptions,
  type RunResult,
  type Session,
  SessionContinueError,
} from "@arnilo/prism";
import { messageWithoutWire } from "@arnilo/prism/provider-kit";
import { ignore } from "@arnilo/prism/util";
import { WorkflowAbortError, WorkflowRuntimeError } from "../errors.js";
import { WORKFLOW_LOOP_ITERATION_SCHEMA_VERSION } from "../limits.js";
import { type RuntimeNodeState, suspend } from "../run/main.js";
import { bindScratchpad } from "../run/scratchpad.js";
import { WORKFLOWS_SERVICE, type WorkflowRuntime } from "../services.js";
import type { AgentNodeDefinition, RunWorkflowOptions, WorkflowNodeContext, WorkflowTransitionChannel } from "../types.js";
import { workflowLoopIterationId } from "../util.js";
import { toAgentInput } from "./agent-input.js";
import { baseProblem, branchNameProblem } from "./worktree-ref.js";

/** The `workspace` service members an agent node uses; structural so this package imports no tool package. */
export interface WorkspaceLike {
  readonly worktree: {
    create(request: { sessionId: string; branch?: string; base?: string }): Promise<WorktreeHandle>;
    /** The active worktree bound to the session, when this process still holds the binding. */
    bound?(sessionId: string): WorktreeHandle | undefined;
    /** Re-adopts a worktree a killed process left behind; fails closed when it is gone or not the service's. */
    rebind?(request: { path: string; sessionId: string; branch?: string }): Promise<WorktreeHandle>;
  };
  diff(path: string): Promise<{ changes: readonly object[]; truncated: boolean }>;
  merge?(
    path: string,
    request: { into: string; commit?: { message: string } },
  ): Promise<{ readonly status: "merged"; readonly commit: string } | { readonly status: "conflict"; readonly files: readonly string[] }>;
}

export interface WorktreeHandle {
  readonly path: string;
  readonly branch: string;
  /** The branch the main tree had checked out; `HEAD` when it had none. */
  readonly parentBranch?: string;
  dispose(options?: { force?: boolean }): Promise<void>;
}

/** The recorded worktree of a session, re-adopted when the process that made it is gone. Rejects as `rebind` does. */
export async function heldWorktree(
  workspace: WorkspaceLike,
  sessionId: string,
  recorded: { readonly path: string; readonly branch: string },
): Promise<WorktreeHandle | undefined> {
  const held =
    workspace.worktree.bound?.(sessionId) ??
    (await workspace.worktree.rebind?.({ path: recorded.path, sessionId, branch: recorded.branch }));
  return held?.path === recorded.path ? held : undefined;
}

/** What a durable node run gives an agent attempt: its recorded state and the "session is open" checkpoint. */
export interface AgentNodeDurability {
  readonly nodeState: RuntimeNodeState;
  readonly opened?: () => Promise<void>;
  readonly maxIterationRecords?: number;
}

export const WORKSPACE_SERVICE = "workspace";

export interface AgentNodeResult {
  output: unknown;
  sessionId?: string;
  leafId?: string;
}

/**
 * Runs one `agentNode` attempt: opens a child session linked to the workflow run, optionally binds a
 * worktree, runs the agent, and reports the diff as `agent.file` package events (`source: "diff"`).
 */
export async function executeAgentNode(
  node: AgentNodeDefinition,
  ctx: WorkflowNodeContext,
  options: RunWorkflowOptions,
  bus: WorkflowTransitionChannel,
  activeSessions: Map<string, Session>,
  durable?: AgentNodeDurability,
): Promise<AgentNodeResult> {
  const prism = options.parent?.prism ?? options.prism;
  let workspace: WorkspaceLike | undefined;
  if (node.worktree) {
    workspace = prism?.services.consume<WorkspaceLike>(WORKSPACE_SERVICE);
    if (!workspace) {
      throw new WorkflowRuntimeError(
        `Agent node "${ctx.nodeId}" needs the "workspace" service for worktree: true; none is provided`,
        "missing_service",
      );
    }
  }
  // Set only by `resumeWorkflow` for a node the process died inside. A retry in one run opens a new session,
  // unless `node.session` supplies one; then the worktree that session holds is reused below.
  const priorSessionId = durable?.nodeState.resumeSession ? durable.nodeState.sessionId : undefined;
  const priorLeafId = durable?.nodeState.resumeSession ? durable.nodeState.leafId : undefined;
  const priorWorktree = durable?.nodeState.resumeSession ? durable.nodeState.worktree : undefined;
  if (durable) durable.nodeState.resumeSession = false;
  const ownedSession = !node.session;
  const session = node.session
    ? await node.session(ctx)
    : priorSessionId
      ? await node.agent.session({ id: priorSessionId, ownership: options.ownership })
      : await node.agent.session({
          ownership: options.ownership,
          parent: {
            ...(options.parent ? { sessionId: options.parent.session.id } : {}),
            agentId: node.agent.id,
            workflowRunId: ctx.runId,
          },
        });
  activeSessions.set(ctx.nodeId, session);
  const stopObserve = bus.observeAgentNode({ nodeId: ctx.nodeId, session });
  const unbindScratchpad = bindScratchpad(session, options);
  let worktree: WorktreeHandle | undefined;
  let createdHere = false;
  let worktreeDisposed = false;
  let outcome: "succeeded" | "suspended" | "failed" = "failed";
  const disposeWorktree = async (): Promise<void> => {
    if (!worktree || worktreeDisposed) return;
    worktreeDisposed = true;
    await worktree.dispose({ force: true }).catch(ignore("worktree disposal is best effort; the node outcome is already decided"));
    if (durable && durable.nodeState.worktree?.path === worktree.path) {
      durable.nodeState.worktree = undefined;
    }
  };
  try {
    if (workspace) {
      if (priorWorktree) {
        // Never fall back to the main tree: a worktree this process cannot bind again is lost.
        const bound = await heldWorktree(workspace, session.id, priorWorktree).catch(
          ignore("a failed rebind means the worktree is lost, which fails the node below"),
        );
        if (!bound) {
          throw new WorkflowRuntimeError(
            `Agent node "${ctx.nodeId}" cannot resume: its worktree ${priorWorktree.path} is gone or no longer bound to session ${session.id}`,
            "worktree_lost",
          );
        }
        worktree = bound;
      } else {
        const request = worktreeRequest(node, ctx);
        // A session that already holds a live worktree (a supplied session on a back edge or a retry) continues
        // in it, so the attempt sees the work the last one left. Only a session with none gets a new worktree.
        const held = workspace.worktree.bound?.(session.id);
        if (held) {
          if (request.branch !== undefined && held.branch !== request.branch) {
            throw new WorkflowRuntimeError(
              `Agent node "${ctx.nodeId}" session ${session.id} already works on branch ${held.branch}, not ${request.branch}`,
              "worktree_branch_mismatch",
            );
          }
          worktree = held;
        } else {
          worktree = await workspace.worktree.create({ sessionId: session.id, ...request });
          createdHere = true;
        }
      }
    }
    if (durable) {
      durable.nodeState.sessionId = session.id;
      if (!priorSessionId) durable.nodeState.leafId = session.leafId;
      if (worktree) durable.nodeState.worktree = { path: worktree.path, branch: worktree.branch };
      await durable.opened?.();
    }
    const runOptions = {
      ...node.runOptions,
      signal: ctx.signal,
      limits: node.runOptions?.limits ?? options.limits,
      ownership: options.ownership,
      principal: options.principal,
      redactor: options.redactor,
      runLedger: options.runLedger,
      metadata: { workflowId: ctx.workflowId, nodeId: ctx.nodeId, runId: ctx.runId },
    };
    const runResult =
      priorSessionId && ctx.resume
        ? await resumeChild(session, ctx, runOptions)
        : priorSessionId && session.id === priorSessionId
          ? await continueInterruptedChild(session, priorLeafId, node, ctx, runOptions)
          : await session.run(toAgentInput(node.input ? await node.input(ctx) : ctx.workflowInput), runOptions);
    if (runResult.status === "suspended") {
      outcome = "suspended";
      if (durable) durable.nodeState.leafId = session.leafId;
      return {
        output: suspend({
          reason: "child_session_suspended",
          data: { nodeId: ctx.nodeId, childSessionId: session.id },
        }),
        sessionId: session.id,
        leafId: session.leafId,
      };
    }
    if (runResult.status === "aborted") {
      const reason = ctx.signal?.aborted ? ctx.signal.reason : undefined;
      if (reason instanceof Error) throw reason;
      throw new WorkflowAbortError(runResult.abortReason ?? "Agent node aborted");
    }
    if (runResult.status === "failed") {
      // A failed child fails the node, carrying the child's error code (a driver's `profile_busy` is how `fanOut`
      // paces items). A run refused at admission did no work, so its worktree is released, not kept.
      const code = typeof runResult.error?.code === "string" ? runResult.error.code : "child_run_failed";
      if (code === "profile_busy" && worktree && createdHere) await disposeWorktree();
      throw new WorkflowRuntimeError(`Agent node "${ctx.nodeId}" child run failed: ${runResult.error?.message ?? "unknown error"}`, code);
    }
    let output = node.output
      ? await node.output(runResult, ctx)
      : runResult.text || (runResult.content.length > 0 ? runResult.content : null);
    if (worktree && workspace) {
      const { changes, truncated } = await workspace.diff(worktree.path);
      const runtime = prism?.services.consume<WorkflowRuntime>(WORKFLOWS_SERVICE);
      for (const change of changes) {
        runtime?.events.emit("agent.file", {
          ...(change as JsonObject),
          sessionId: session.id,
          workflowRunId: ctx.runId,
          nodeId: ctx.nodeId,
        });
      }
      output = { output, worktree: { path: worktree.path, branch: worktree.branch, truncated } };
    }
    outcome = "succeeded";
    return { output, sessionId: session.id, leafId: session.leafId };
  } finally {
    stopObserve();
    if (activeSessions.get(ctx.nodeId) === session) activeSessions.delete(ctx.nodeId);
    if (ownedSession) await session.close().catch(ignore("the node session may already be closed; the node outcome is settled"));
    unbindScratchpad?.();
    const dispose = typeof node.worktree === "object" ? node.worktree.dispose : "keep";
    if (outcome === "succeeded" && worktree && dispose === "dispose") {
      await disposeWorktree();
    } else if (outcome === "failed" && worktree && createdHere && !worktreeDisposed) {
      if (dispose === "dispose") {
        await disposeWorktree();
      } else if (!node.session && durable) {
        recordFailedAttemptWorktree(durable, ctx, options, worktree);
      }
    }
  }
}

/** The node's `branch` and `base` for a new worktree, resolved and checked; fails closed on a bad name. */
function worktreeRequest(node: AgentNodeDefinition, ctx: WorkflowNodeContext): { branch?: string; base?: string } {
  if (typeof node.worktree !== "object") return {};
  const pick = (value: string | ((ctx: WorkflowNodeContext) => string) | undefined) => (typeof value === "function" ? value(ctx) : value);
  const branch = pick(node.worktree.branch);
  const base = pick(node.worktree.base);
  const branchProblem = branch === undefined ? undefined : branchNameProblem(branch);
  if (branchProblem !== undefined) {
    throw new WorkflowRuntimeError(`Agent node "${ctx.nodeId}" worktree.branch ${branchProblem}`, "invalid_worktree_branch");
  }
  const baseIssue = base === undefined ? undefined : baseProblem(base);
  if (baseIssue !== undefined) {
    throw new WorkflowRuntimeError(`Agent node "${ctx.nodeId}" worktree.base ${baseIssue}`, "invalid_worktree_base");
  }
  return { ...(branch === undefined ? {} : { branch }), ...(base === undefined ? {} : { base }) };
}

/**
 * Continues the child's suspended run with the reviewer's complete decision batch (`resume.input`).
 * `session.resume` rejects a partial, unknown, or duplicated batch, so the workflow never guesses.
 */
export async function resumeChild(session: Session, ctx: WorkflowNodeContext, runOptions: object): Promise<RunResult> {
  const decisions = ctx.resume?.input;
  if (!Array.isArray(decisions)) {
    throw new WorkflowRuntimeError(
      `Agent node "${ctx.nodeId}" resumes a suspended child session; resume.input must be the complete Decision[] batch`,
      "invalid_resume",
    );
  }
  let status: RunResult["status"] = "completed";
  let runId = "";
  // A refusal without text adds no message, so the branch's last answer is not this run's.
  let answered = true;
  for await (const event of session.resume(decisions as Decision[], runOptions) as AsyncIterable<AgentEvent>) {
    if ("runId" in event && typeof event.runId === "string") runId = event.runId;
    if (event.type === "turn.completed") answered = event.metadata.stopReason !== "refusal";
    else if (event.type === "message.completed" && event.message.role === "assistant") answered = true;
    if (event.type === "run.suspended") status = "suspended";
    else if (event.type === "run.failed") status = "failed";
    else if (event.type === "run.completed") status = event.status;
  }
  return branchRunResult(session, status, runId, answered ? undefined : []);
}

/** A `RunResult` read back from the branch: the final assistant message, for a run whose own result was not kept. */
export async function branchRunResult(
  session: Session,
  status: RunResult["status"],
  runId: string,
  prefetchedMessages?: readonly Message[],
): Promise<RunResult> {
  const final = finalAssistantMessage(prefetchedMessages ?? (await session.messages()));
  // As in a live `RunResult`: the raw vendor blocks (`wire`) stay in the session, and out of the workflow's checkpoint.
  const message = final.message && messageWithoutWire(final.message);
  const { text } = final;
  const content = message?.content ?? [];
  return {
    sessionId: session.id,
    runId,
    status,
    leafId: session.leafId,
    text,
    content,
    ...(message ? { message } : {}),
    messages: [],
  } as RunResult;
}

export type ContinueOrRunOutcome =
  | { readonly kind: "result"; readonly result: RunResult }
  | { readonly kind: "suspended" }
  | { readonly kind: "nothing_to_continue" };

/**
 * Shared continue-or-run rule for interrupted `agentNode` resumes and `job.ts`:
 * continues the session when its branch owes a turn; reports `"suspended"` when a pending approval exists;
 * on `SessionContinueError`, reads the branch result if the leaf advanced since `priorLeafId` (and holds messages
 * when `priorLeafId` was unset), otherwise runs `nextInput()` (or reports `"nothing_to_continue"` when `undefined`).
 */
export async function continueOrRunSession(input: {
  readonly session: Session;
  readonly priorLeafId?: string;
  readonly runOptions: RunOptions;
  readonly nextInput: () => AgentInput | undefined | Promise<AgentInput | undefined>;
}): Promise<ContinueOrRunOutcome> {
  const { session, priorLeafId, runOptions, nextInput } = input;
  const leafMoved = session.leafId !== priorLeafId;
  try {
    return { kind: "result", result: await session.continue(runOptions) };
  } catch (error) {
    if (error instanceof AgentDecisionError) {
      return { kind: "suspended" };
    }
    if (!(error instanceof SessionContinueError)) throw error;
  }
  if (leafMoved) {
    const messages = await session.messages();
    if (priorLeafId !== undefined || messages.length > 0) {
      return { kind: "result", result: await branchRunResult(session, "completed", "", messages) };
    }
  }
  const message = await nextInput();
  if (message === undefined) return { kind: "nothing_to_continue" };
  return { kind: "result", result: await session.run(message, runOptions) };
}

async function continueInterruptedChild(
  session: Session,
  priorLeafId: string | undefined,
  node: AgentNodeDefinition,
  ctx: WorkflowNodeContext,
  runOptions: RunOptions,
): Promise<RunResult> {
  const outcome = await continueOrRunSession({
    session,
    priorLeafId,
    runOptions,
    nextInput: async () => toAgentInput(node.input ? await node.input(ctx) : ctx.workflowInput),
  });
  if (outcome.kind === "suspended") return branchRunResult(session, "suspended", "");
  if (outcome.kind === "result") return outcome.result;
  return branchRunResult(session, "completed", "");
}

function recordFailedAttemptWorktree(
  durable: AgentNodeDurability,
  ctx: WorkflowNodeContext,
  options: RunWorkflowOptions,
  worktree: WorktreeHandle,
): void {
  const iteration = durable.nodeState.iteration ?? 0;
  const iterations = durable.nodeState.iterations ?? [];
  durable.nodeState.iterations = iterations;
  iterations.push({
    schemaVersion: WORKFLOW_LOOP_ITERATION_SCHEMA_VERSION,
    iteration,
    iterationId: workflowLoopIterationId(ctx.workflowId, ctx.runId, ctx.nodeId, iteration, options.ownership?.tenantId),
    done: false,
    worktree: { path: worktree.path, branch: worktree.branch },
    ...(durable.nodeState.currentIterationStateVersionBefore !== undefined
      ? { stateVersionBefore: durable.nodeState.currentIterationStateVersionBefore }
      : {}),
  });
  if (durable.maxIterationRecords !== undefined && iterations.length > durable.maxIterationRecords) {
    iterations.splice(0, iterations.length - durable.maxIterationRecords);
  }
  durable.nodeState.iteration = iteration + 1;
}
