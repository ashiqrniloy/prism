import {
  type Agent,
  type AgentEvent,
  type Decision,
  type EventOrigin,
  finalAssistantMessage,
  type ModelRef,
  type PackageAPI,
  type PendingDecision,
  type Principal,
  parseModelRef,
  type RunOptions,
  type RunResult,
  type Session,
  type SessionContext,
  type Usage,
} from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import { createActivityReporter } from "./activity.js";
import { createAgentRegistry } from "./agents.js";
import type { DelegateChildConfig, DelegateConfig } from "./config.js";
import { DEFAULT_MAX_CONCURRENT, DEFAULT_MAX_DEPTH, DEFAULT_QUEUE_TIMEOUT_MS } from "./config.js";
import { buildSeededContext, type ContextUsed, resolveChildContext } from "./context.js";
import {
  type DelegationMerge,
  type DelegationUnrecorded,
  type IsolatedWorktree,
  type IsolationWorkspace,
  mergeMessage,
} from "./isolation.js";
import { type ResolvedDelegateCeilings, resolveChildLimits, resolveDelegateCeilings, resolveResultMaxChars } from "./limits.js";
import { createSlotQueue } from "./queue.js";
import { SCRATCHPAD_TOOL, type Scratchpads } from "./scratchpad.js";
import { type DelegateStepInput, delegateStepData, MAX_DELEGATE_STEP_APPROVALS } from "./step.js";

export const DELEGATE_PACKAGE = "@arnilo/prism-extensions/delegate";

/** The `origin.agentId` the delegate reports for a child: a stable label, since the child runs on the parent's agent. */
const childAgentId = (name: string) => `delegate-${name}`;

export type DelegationStatus = RunResult["status"] | "cancelled" | "running";

export interface DelegationOutcome {
  readonly delegationId: string;
  readonly child: string;
  readonly status: DelegationStatus;
  readonly text: string;
  /** Provider turns the child completed in this leg; `0` when it never started. */
  readonly turns: number;
  /** The child's own usage. It is also charged to the parent's run, so do not add it to the parent's totals. */
  readonly usage?: Usage;
  readonly pending?: readonly PendingDecision[];
  readonly error?: string;
  /** The child session, in the agent's store: pass this id to the delegate service to resume an async child. */
  readonly sessionId?: string;
  /** The child run, for a suspended child's `AgentDelegationSuspendedError`. */
  readonly runId?: string;
  /** Present for an `isolation: "worktree"` child: what happened to its branch. */
  readonly merge?: DelegationMerge;
  /** Present when the child was seeded with the parent's conversation: how much of it it got. */
  readonly context?: ContextUsed;
}

interface Delegation {
  readonly id: string;
  readonly child: string;
  readonly parentSessionId: string;
  readonly controller: AbortController;
  readonly done: Promise<DelegationOutcome>;
  /** An async delegation the model started: the `run.end` announcement names it once. */
  readonly announce?: { announced: boolean; settled: boolean };
}

/** The `delegate`, `delegate_wait` and `delegate_cancel` tools: a child below `maxDepth` gets them on its allow-list. */
export const DELEGATE_TOOL_NAMES = ["delegate", "delegate_wait", "delegate_cancel"] as const;
/** At most this many delegations are named in one `run.end` announcement; the rest are counted. */
export const MAX_ANNOUNCED_DELEGATIONS = 8;

export interface DelegateStartInput {
  readonly child: string;
  readonly input: string;
  readonly mode: "sync" | "async";
  readonly parentSessionId: string;
  readonly parentRunId: string;
  readonly session?: SessionContext;
  readonly principal?: Principal;
  readonly signal?: AbortSignal;
  /** The calling run's interactivity (`ToolExecutionContext.interactive`); the child run inherits it. */
  readonly interactive?: boolean;
  /** Internal: the `delegate` service may start a configured hidden child; the model-facing tool may not. */
  readonly allowHidden?: boolean;
}

/** What `resumeNested` passes back: the suspended child session, the child-visible decisions, and the hosting call. */
export interface DelegateResumeInput {
  readonly childSessionId: string;
  readonly decisions: readonly Decision[];
  readonly parentSessionId: string;
  readonly session?: SessionContext;
  readonly principal?: Principal;
  readonly signal?: AbortSignal;
  readonly interactive?: boolean;
}

export class DelegateError extends Error {
  readonly code = "ERR_PRISM_DELEGATE";
  constructor(message: string) {
    super(message);
    this.name = "DelegateError";
  }
}

/** `Finish with a concise report for the parent: what you did, what you found, files changed, and open issues. The parent sees only this report.` */
export const DEFAULT_CHILD_INSTRUCTIONS =
  "Finish with a concise report for the parent: what you did, what you found, files changed, and open issues. The parent sees only this report.";

/** The child's system instructions: the report contract, then the host's own text. */
function childInstructions(instructions: string | undefined): string {
  return instructions === undefined ? DEFAULT_CHILD_INSTRUCTIONS : `${DEFAULT_CHILD_INSTRUCTIONS}\n\n${instructions}`;
}

/** The model the summary seed is written with: the child's, else the parent session's. */
function seedModel(ref: ModelRef | undefined): { provider: string; model: string } {
  if (ref === undefined) throw new DelegateError("No model for the child: set the child's model");
  return typeof ref === "string" || !("provider" in ref) ? parseModelRef(ref) : ref;
}

/** A suspended child, recorded on the parent session so a parent resumed in a new process can find its config. */
type SuspendedChild = {
  readonly mode?: "sync" | "async";
  readonly worktree?: Pick<IsolatedWorktree, "path" | "branch" | "parentBranch">;
  readonly child: string;
  readonly delegationId: string;
  /** The first line of the brief: the merge commit's subject, nothing more. */
  readonly brief: string;
};
type SuspendedChildren = Record<string, SuspendedChild>;

/** An isolated child's worktree, held while the child is suspended so its resume runs in the same tree. */
interface HeldWorktree {
  readonly resumable: boolean;
  readonly parentSessionId: string;
  readonly child: string;
  readonly brief: string;
  readonly workspace: IsolationWorkspace;
  readonly worktree: IsolatedWorktree;
}

/** Binds one worktree to the child's session; a sandboxed service refuses, and that is `isolation_unavailable`. */
async function createWorktree(workspace: IsolationWorkspace, sessionId: string): Promise<IsolatedWorktree> {
  try {
    return await workspace.worktree.create({ sessionId });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const code = (error as { code?: unknown }).code;
    throw new DelegateError(
      code === "workspace_sandbox_unsupported"
        ? `isolation_unavailable: ${detail}`
        : `The child's worktree could not be created: ${detail}`,
    );
  }
}

/**
 * A completed child's branch is merged into the parent's branch; anything else keeps the branch and
 * merges nothing. Conflicts and refusals keep the branch too, so a person can finish the work: the
 * delegate never resolves a conflict, never pushes, and never deletes an unmerged branch.
 */
async function settle(
  workspace: IsolationWorkspace,
  child: string,
  input: string,
  worktree: IsolatedWorktree,
  status: DelegationStatus,
): Promise<DelegationMerge> {
  const record = async (): Promise<{ unrecorded?: DelegationUnrecorded }> => {
    // A kept branch that has none of the child's work is useless, and a skipped child would lose its
    // uncommitted edits with the worktree; record them on the branch first. A failed record keeps the
    // worktree, which then holds the only copy of the edits (plan 267 Task 6).
    try {
      await workspace.commit?.(worktree.path, { message: mergeMessage(child, input) });
      return {};
    } catch (error) {
      return { unrecorded: { error: error instanceof Error ? error.message : String(error), worktree: worktree.path } };
    }
  };
  if (status !== "completed") return { status: "skipped", branch: worktree.branch, ...(await record()) };
  if (worktree.parentBranch === "HEAD") {
    return { status: "refused", reason: "the parent repository is on a detached HEAD", branch: worktree.branch, ...(await record()) };
  }
  const files = await workspace
    .diff?.(worktree.path)
    .then((diff) => diff.changes.map((change) => change.path))
    .catch(() => [] as readonly string[]);
  try {
    const merged = await workspace.merge(worktree.path, {
      into: worktree.parentBranch,
      commit: { message: mergeMessage(child, input) },
    });
    if (merged.status === "merged" && merged.commit !== undefined) {
      return { status: "merged", commit: merged.commit, files: files ?? [] };
    }
    return { status: "conflict", files: merged.files ?? [], branch: worktree.branch, ...(await record()) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { status: "refused", reason, branch: worktree.branch, ...(await record()) };
  }
}

/** One description line per child, from config: the explicit `description`, else the first sentence of `instructions`. */
function describeChild(_name: string, child: DelegateChildConfig): { line: string; missing: boolean } {
  const explicit = child.description?.trim();
  if (explicit) return { line: explicit, missing: false };
  const first = child.instructions
    ?.trim()
    .split(/(?<=[.!?])\s/)[0]
    ?.trim();
  return first ? { line: first, missing: false } : { line: "(no description)", missing: true };
}

/** How a child session's run ended, from a `run` result or a `resume` stream. */
interface ChildEnd {
  readonly status: RunResult["status"];
  readonly runId?: string;
  readonly usage?: Usage;
  readonly pending?: readonly PendingDecision[];
  readonly error?: string;
}

/** One child per delegation: a session linked to the parent's, on the parent's own agent. */
export function createDelegateRuntime(
  prism: PackageAPI<DelegateConfig>,
  resolved?: Readonly<Record<string, DelegateChildConfig>>,
  ceilings: ResolvedDelegateCeilings = resolveDelegateCeilings(prism.config.ceilings),
  agents: ReturnType<typeof createAgentRegistry> = createAgentRegistry((message) => new DelegateError(message)),
  scratchpads?: Pick<Scratchpads, "track">,
) {
  const config = prism.config;
  const children = resolved ?? config.children ?? {};
  const maxDepth = config.maxDepth ?? DEFAULT_MAX_DEPTH;
  /** A root session is depth 0; a hand-built context without `depth` counts as a root. */
  const depthOf = (session: SessionContext | undefined): number => session?.depth ?? 0;
  const suspendedState = prism.state.session<SuspendedChildren>("suspended-children", {});
  // Notes about dropped tool names are setup facts once seen; a child's allow-list is still read per delegation.
  const notedDrops = new Set<string>();
  /**
   * The child's allow-list: the tools registered by its inherited packages, narrowed by `tools.only`. Never `undefined`,
   * which would mean every tool. A name no inherited package registers is dropped with one note (an agent file may list
   * a tool this agent does not have); an inherited package that is not loaded fails the delegation.
   */
  const allowListFor = (name: string, child: DelegateChildConfig, childDepth: number): readonly string[] => {
    const inherit = child.inherit ?? [];
    prism.packages.instances(inherit);
    // This package is never inherited, so its own tools are added here: the scratchpad for every child, the delegate
    // tools only for a child that may delegate again.
    const granted: readonly string[] = childDepth < maxDepth ? [SCRATCHPAD_TOOL, ...DELEGATE_TOOL_NAMES] : [SCRATCHPAD_TOOL];
    const packageTools = prism.tools
      .list()
      .filter((tool) => tool.package === DELEGATE_PACKAGE && granted.includes(tool.name))
      .map((tool) => tool.name);
    const inherited = new Set(inherit);
    const own = prism.tools
      .list()
      .filter((tool) => inherited.has(tool.package))
      .map((tool) => tool.name);
    const only = child.tools?.only;
    if (only === undefined) return [...own, ...packageTools];
    const available = new Set(own);
    const kept = only.filter((tool) => available.has(tool));
    const dropped = only.filter((tool) => !available.has(tool));
    if (dropped.length > 0 && !notedDrops.has(name)) {
      notedDrops.add(name);
      prism.status.note(
        kept.length === 0 ? "warn" : "info",
        `Delegate child ${name} asks for tools its inherited packages do not register and they were dropped: ${dropped.join(", ")}.`,
      );
    }
    return [...kept, ...packageTools];
  };
  /**
   * The parent's skills the child gets. `inherit` keeps every skill whose `requiresTools` the child's allow-list holds
   * (so the `delegate` skill never reaches a child); an unknown name is a configuration error, not a silent drop.
   */
  const skillsFor = (request: DelegateChildConfig["skills"], tools: readonly string[]): RunOptions["skills"] => {
    if (request === "none") return false;
    const all = prism.skills.list();
    if (request === undefined || request === "inherit") {
      const allowed = new Set(tools);
      const kept = all.filter((skill) => (skill.requiresTools ?? []).every((tool) => allowed.has(tool)));
      if (kept.length === all.length) return undefined;
      return kept.length === 0 ? false : { only: kept.map((skill) => skill.name) };
    }
    const known = new Set(all.map((skill) => skill.name));
    for (const skill of request) if (!known.has(skill)) throw new DelegateError(`Unknown skill for the child: ${skill}`);
    return request.length === 0 ? false : { only: request };
  };
  /** Every per-run option a child gets, assembled in one place for both `run` and `resume`. */
  const childRunOptions = (
    name: string,
    child: DelegateChildConfig,
    input: { session?: SessionContext; principal?: Principal; interactive?: boolean },
    signal: AbortSignal,
    leg: "run" | "resume",
  ): RunOptions => {
    // A durable resume refuses `RunOptions.model` (the agent's model is part of the suspended run's fingerprint).
    const model: ModelRef | undefined = leg === "resume" ? undefined : (child.model ?? input.session?.model);
    const only = allowListFor(name, child, depthOf(input.session) + 1);
    const skills = skillsFor(child.skills, only);
    return {
      signal,
      ...(model === undefined ? {} : { model }),
      systemPrompt: { id: "delegate-child", source: "run", mode: "replace", text: childInstructions(child.instructions) },
      tools: { only },
      ...(skills === undefined ? {} : { skills }),
      limits: resolveChildLimits(child.limits, ceilings),
      // A headless parent gets a child whose asks suspend, so they reach the parent's host through `session.resume`.
      interactive: input.interactive ?? true,
      ...(input.principal === undefined ? {} : { principal: input.principal }),
      // The child's turns count against the parent's run (and through it, its ancestors').
      ...(input.session === undefined ? {} : { chargeTo: input.session }),
    };
  };
  /**
   * The per-run options of a child on a host-supplied agent. A model-less agent is a driver: its instructions, model
   * and tool allow-list narrow its configured spec (`RunOptions.external`); `tools.only` names the agent does not
   * register are the driver's built-in tools. A native agent takes them as ordinary run options.
   */
  const agentRunOptions = (
    child: DelegateChildConfig,
    agent: Agent,
    input: { session?: SessionContext; principal?: Principal; interactive?: boolean },
    signal: AbortSignal,
    leg: "run" | "resume",
  ): RunOptions => {
    const driver = agent.config.model === undefined;
    const registered = new Set(agent.tools.map((tool) => tool.name));
    const only = child.tools?.only;
    const prismTools = only?.filter((name) => registered.has(name));
    const builtin = only?.filter((name) => !registered.has(name));
    const instructions = childInstructions(child.instructions);
    // A durable resume refuses `RunOptions.model`; a driver takes its model through the spec instead.
    const model = child.model;
    const skills =
      child.skills === "none"
        ? false
        : Array.isArray(child.skills)
          ? child.skills.length === 0
            ? false
            : { only: child.skills }
          : undefined;
    const maxTurns = child.limits?.maxTurns ?? undefined;
    return {
      signal,
      ...(prismTools === undefined ? {} : { tools: { only: prismTools } }),
      ...(skills === undefined ? {} : { skills }),
      limits: resolveChildLimits(child.limits, ceilings),
      interactive: input.interactive ?? true,
      // A non-interactive parent denies what the child asks: an external child cannot be resumed through the parent.
      ...(input.interactive === false ? { approvals: "deny" as const } : {}),
      ...(input.principal === undefined ? {} : { principal: input.principal }),
      // The child's usage counts against the parent's run: the kernel accepts the linked parent of another agent.
      ...(input.session === undefined ? {} : { chargeTo: input.session }),
      ...(driver
        ? {
            external: {
              systemPrompt: { replace: instructions },
              ...(model === undefined ? {} : { model: typeof model === "string" ? model : model.model }),
              ...(prismTools === undefined ? {} : { prismTools }),
              ...(builtin === undefined ? {} : { builtinTools: { allow: builtin } }),
              ...(maxTurns === undefined ? {} : { limits: { maxTurns } }),
            },
          }
        : {
            systemPrompt: { id: "delegate-child", source: "run", mode: "replace", text: instructions },
            ...(model === undefined || leg === "resume" ? {} : { model }),
          }),
    };
  };
  /** The origin a child on a host-supplied agent reports: `external` when the agent is a driver. */
  const agentOrigin = (name: string, id: string, depth: number, agent: Agent): EventOrigin => {
    const external = agent.config.model === undefined;
    return {
      kind: external ? "external" : "prism",
      agent: name,
      agentId: agent.id,
      delegationId: id,
      depth,
      executedBy: external ? "external" : "prism",
    };
  };
  const maxConcurrent = config.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  // One queue per agent: every depth's delegations share it, so `maxConcurrent` bounds the whole tree.
  const slots = createSlotQueue({
    limit: maxConcurrent,
    timeoutMs: config.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS,
    onRefused: (reason) =>
      new DelegateError(
        reason === "aborted"
          ? "The delegation was aborted while it waited for a slot"
          : reason === "timeout"
            ? `At most ${maxConcurrent} delegations may run at once, and no slot freed within ${config.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS} ms`
            : `At most ${maxConcurrent} delegations may run at once`,
      ),
  });
  const delegations = new Map<string, Delegation>();
  const heldWorktrees = new Map<string, HeldWorktree>();
  // Merges advance one ref each; two children finishing together must not race on the same compare-and-swap.
  let mergeQueue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(task: () => Promise<T>): Promise<T> => {
    const next = mergeQueue.then(task, task);
    mergeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  let sequence = 0;
  // Built once: the tool description and the missing-description notes are setup-time facts.
  const isHidden = (child: DelegateChildConfig): boolean => child.hidden === true;
  const described = Object.entries(children)
    .filter(([, child]) => !isHidden(child))
    .map(([name, child]) => ({ name, ...describeChild(name, child), context: resolveChildContext(child.context) }));
  const contextSuffix = (context: ReturnType<typeof resolveChildContext>): string => {
    if (context.mode === "none") return "";
    if (context.mode === "summary") return " (sees a summary of this conversation)";
    return ` (sees the last ${context.lastTurns} turns of this conversation)`;
  };
  const description = [
    "Run a child agent on a task. The child sees only your input unless its line says it sees this conversation. Children:",
    ...described.map((entry) => `- ${entry.name}: ${entry.line}${contextSuffix(entry.context)}`),
  ].join("\n");
  for (const entry of described) {
    if (entry.missing) prism.status.note("info", `Delegate child ${entry.name} has no description; add one so the model can choose it.`);
  }
  const resultMaxChars: Record<string, number> = Object.fromEntries(
    Object.entries(children).map(([name, child]) => [name, resolveResultMaxChars(child.resultMaxChars, ceilings)]),
  );

  const emit = (input: DelegateStepInput): void => {
    try {
      prism.events.emit("delegate.step", delegateStepData(input));
    } catch {
      // Reporting is advisory and never fails a delegation.
    }
  };

  /**
   * Counts the child's turns and reports milestones while one leg (a run or a resume) is in flight. Under `stream`, the
   * child's tool starts and finishes and its text also go out as bounded `delegate.activity` events.
   */
  const watch = (session: Session, origin: EventOrigin, report: DelegateChildConfig["report"], parentSessionId: string) => {
    let turns = 0;
    const activity =
      report === "stream"
        ? createActivityReporter({
            origin,
            parentSessionId,
            ...(config.activityFlushMs === undefined ? {} : { flushMs: config.activityFlushMs }),
            emit: (data) => prism.events.emit("delegate.activity", data),
          })
        : undefined;
    const events = session.subscribe({ acrossRuns: true });
    const pump = (async () => {
      for await (const event of events as AsyncIterable<AgentEvent>) {
        activity?.onEvent(event);
        if (event.type === "turn.completed") {
          turns += 1;
          if (report !== "on-complete") emit({ origin, phase: "milestone", turn: turns });
        } else if (event.type === "tool.completed" && report === "stream") {
          emit({ origin, phase: "milestone", turn: turns });
        }
      }
    })()
      .catch(ignore("the activity watcher only counts turns; the child run reports its own failure"))
      .finally(() => activity?.end());
    return {
      get turns() {
        return turns;
      },
      /** The session's close ends the subscription. */
      done: pump,
    };
  };

  const recordSuspended = async (session: SessionContext | undefined, childSessionId: string, entry: SuspendedChild | undefined) => {
    if (session === undefined) return;
    const current = suspendedState.get(session);
    if (entry === undefined && !Object.hasOwn(current, childSessionId)) return;
    const { [childSessionId]: _dropped, ...rest } = current;
    await suspendedState.set(session, entry === undefined ? rest : { ...rest, [childSessionId]: entry });
  };

  /**
   * After one leg ends: settle an isolated child's branch (or hold its worktree while it is suspended), report, and
   * build the outcome. The parent records suspensions for nested or service resume.
   */
  const finishLeg = async (leg: {
    readonly id: string;
    readonly name: string;
    readonly brief: string;
    readonly parentSessionId: string;
    readonly parentSession?: SessionContext;
    readonly mode: "sync" | "async";
    readonly session: Session;
    readonly end: ChildEnd;
    readonly text: string;
    readonly turns: number;
    readonly controller: AbortController;
    readonly origin: EventOrigin;
    readonly isolation?: { readonly workspace: IsolationWorkspace; readonly worktree: IsolatedWorktree };
    readonly context?: ContextUsed;
  }): Promise<DelegationOutcome> => {
    const { end, session } = leg;
    const status: DelegationStatus = leg.controller.signal.aborted && end.status !== "suspended" ? "cancelled" : end.status;
    let merge: DelegationMerge | undefined;
    let recordedTree: SuspendedChild["worktree"];
    heldWorktrees.delete(session.id);
    if (leg.isolation !== undefined) {
      const { workspace, worktree } = leg.isolation;
      if (status === "suspended") {
        const { path, branch, parentBranch } = worktree;
        recordedTree = { path, branch, parentBranch };
        heldWorktrees.set(session.id, {
          resumable: leg.mode === "sync" && !!workspace.worktree.rebind,
          parentSessionId: leg.parentSessionId,
          child: leg.name,
          brief: leg.brief,
          workspace,
          worktree,
        });
      } else {
        merge = await serialized(() => settle(workspace, leg.name, leg.brief, worktree, status));
        if (merge.status === "merged" || merge.unrecorded === undefined) {
          await worktree.dispose({ force: true }).catch(ignore("a merged or recorded worktree holds nothing the branch lacks"));
        }
      }
    }
    await recordSuspended(
      leg.parentSession,
      session.id,
      status === "suspended"
        ? { mode: leg.mode, child: leg.name, delegationId: leg.id, brief: leg.brief, ...(recordedTree && { worktree: recordedTree }) }
        : undefined,
    );
    emit({
      origin: leg.origin,
      phase: "finished",
      status,
      ...(end.usage?.totalTokens === undefined ? {} : { totalTokens: end.usage.totalTokens }),
      sessionId: session.id,
      ...(status === "suspended" && end.pending !== undefined
        ? { approvalIds: end.pending.slice(0, MAX_DELEGATE_STEP_APPROVALS).map((decision) => decision.approvalId) }
        : {}),
    });
    return {
      delegationId: leg.id,
      child: leg.name,
      status,
      // Retained for paging; the tools cap what the parent's context sees.
      text: leg.text.slice(0, ceilings.retainedResultChars),
      turns: leg.turns,
      sessionId: session.id,
      ...(end.runId === undefined ? {} : { runId: end.runId }),
      ...(end.usage === undefined ? {} : { usage: end.usage }),
      ...(end.pending === undefined ? {} : { pending: end.pending }),
      ...(end.error === undefined ? {} : { error: end.error }),
      ...(merge === undefined ? {} : { merge }),
      ...(leg.context === undefined ? {} : { context: leg.context }),
    };
  };

  const originFor = (name: string, id: string, depth: number): EventOrigin => ({
    kind: "prism",
    agent: name,
    agentId: childAgentId(name),
    delegationId: id,
    depth,
  });

  const failedOutcome = (id: string, name: string, controller: AbortController, turns: number, error: unknown): DelegationOutcome => ({
    delegationId: id,
    child: name,
    status: controller.signal.aborted ? "cancelled" : "failed",
    text: "",
    turns,
    error: error instanceof Error ? error.message : "Delegation failed",
  });

  const prepareChild = async (name: string, child: DelegateChildConfig, input: DelegateStartInput) => {
    const context = resolveChildContext(child.context);
    // A child that is configured to see the conversation never runs blind: without a session it fails.
    if (context.mode !== "none" && input.session === undefined) {
      throw new DelegateError(
        `context_unavailable: child ${name} is configured with context ${JSON.stringify(context.mode)} but the delegation has no session`,
      );
    }
    const seeded =
      context.mode === "none" || input.session === undefined
        ? undefined
        : await buildSeededContext({
            prism,
            session: input.session,
            model: seedModel(child.model ?? input.session.model),
            context,
          }).catch((error: unknown) => {
            throw new DelegateError(`context_unavailable: ${error instanceof Error ? error.message : String(error)}`);
          });
    const workspace = child.isolation === "worktree" ? prism.services.consume<IsolationWorkspace>("workspace") : undefined;
    if (child.isolation === "worktree" && workspace === undefined) {
      throw new DelegateError(
        `isolation_unavailable: child ${name} has no "workspace" service; load a package that provides one, for example @arnilo/prism-tools/coding with workspace.enabled`,
      );
    }
    return { seeded, workspace };
  };

  const runLeg = async (leg: {
    id: string;
    name: string;
    child: DelegateChildConfig;
    input: DelegateStartInput | DelegateResumeInput;
    controller: AbortController;
    brief: string;
    mode: "sync" | "async";
    held?: Pick<HeldWorktree, "workspace" | "worktree">;
  }): Promise<DelegationOutcome> => {
    const { id, name, child, input, controller, held } = leg;
    let session: Session | undefined;
    let isolation = held;
    let context: ContextUsed | undefined;
    let settled = false;
    let watcher: ReturnType<typeof watch> | undefined;
    const depth = depthOf(input.session) + 1;
    let origin = originFor(name, id, depth);
    try {
      const agent = child.agent === undefined ? undefined : await agents.resolve(child.agent);
      if (agent) origin = agentOrigin(name, id, depth, agent);
      const kind = "decisions" in input ? "resume" : "run";
      if (kind === "run") emit({ origin, phase: "started" });
      const options = agent
        ? agentRunOptions(child, agent, input, controller.signal, kind)
        : childRunOptions(name, child, input, controller.signal, kind);
      const parent = { sessionId: input.parentSessionId, delegationId: id };
      // No hook reported a parent that opened while the agent reloaded.
      if (input.session) scratchpads?.track(input.session);
      if ("decisions" in input) {
        session = agent
          ? await agent.session({ id: input.childSessionId })
          : await prism.sessions.open({ parent: { sessionId: input.parentSessionId }, id: input.childSessionId });
      } else if (agent) {
        session = await agent.session({ parent });
      } else {
        const { seeded, workspace } = await prepareChild(name, child, input);
        context = seeded?.used;
        session = await prism.sessions.open({ parent, ...(seeded && { seed: seeded.seed }) });
        if (workspace) isolation = { workspace, worktree: await createWorktree(workspace, session.id) };
      }
      watcher = watch(session, origin, child.report ?? "on-complete", input.parentSessionId);
      let end: ChildEnd;
      let text = "";
      if ("decisions" in input) {
        end = { status: "failed", error: "The child's resume ended without a result" };
        let answered = true;
        for await (const event of session.resume(input.decisions, options)) {
          // A refusal without text adds no message, so the last one in the session is not this leg's answer.
          if (event.type === "turn.completed") answered = event.metadata.stopReason !== "refusal";
          else if (event.type === "message.completed" && event.message.role === "assistant") answered = true;
          else if (event.type === "run.completed")
            end = { status: event.status, runId: event.runId, ...(event.usage === undefined ? {} : { usage: event.usage }) };
          else if (event.type === "run.suspended")
            end = { status: "suspended", runId: event.runId, pending: event.interruption.pendingDecisions ?? [] };
          else if (event.type === "run.failed")
            end = { status: "failed", ...(event.runId === undefined ? {} : { runId: event.runId }), error: event.error.message };
        }
        if (answered) text = finalAssistantMessage(await session.messages()).text;
      } else {
        const result = await session.run(input.input, options);
        text = result.text;
        end = {
          status: result.status,
          runId: result.runId,
          ...(result.usage && { usage: result.usage }),
          ...(result.pending && { pending: result.pending }),
          ...(result.error && { error: result.error.message }),
        };
      }
      if (end.status === "suspended") text = "";
      await session.close();
      await watcher.done;
      settled = true;
      return await finishLeg({
        id,
        name,
        brief: leg.brief,
        mode: leg.mode,
        parentSessionId: input.parentSessionId,
        ...(input.session && { parentSession: input.session }),
        session,
        end,
        text,
        turns: watcher.turns,
        controller,
        origin,
        ...(isolation && { isolation }),
        ...(context && { context }),
      });
    } catch (error) {
      emit({ origin, phase: "error" });
      if (!settled && !held && isolation)
        await isolation.worktree
          .dispose({ force: true })
          .catch(ignore("the child already failed; its outcome carries that error, worktree cleanup is secondary"));
      return failedOutcome(id, name, controller, watcher?.turns ?? 0, error);
    } finally {
      slots.release();
      await session?.close().catch(ignore("the child session may already be closed; its outcome is settled"));
    }
  };

  const resuming = new Set<string>();
  const resume = async (input: DelegateResumeInput, mode: "sync" | "async" = "sync"): Promise<DelegationOutcome> => {
    const records = input.session && suspendedState.get(input.session);
    const record = records && Object.hasOwn(records, input.childSessionId) ? records[input.childSessionId] : undefined;
    if (!record || (record.mode ?? "sync") !== mode) throw new DelegateError(`Unknown suspended child session ${input.childSessionId}`);
    const name = record.child;
    const child = Object.hasOwn(children, name) ? children[name] : undefined;
    if (child === undefined) throw new DelegateError(`Child ${name} is no longer configured`);
    // A second resume could replace the first leg's answer or settle its worktree twice.
    if (resuming.has(record.delegationId)) throw new DelegateError("Delegation already resuming");
    resuming.add(record.delegationId);
    try {
      let isolation: Pick<HeldWorktree, "workspace" | "worktree"> | undefined = heldWorktrees.get(input.childSessionId);
      if (!isolation && (child.isolation === "worktree" || record.worktree)) {
        const saved = record.worktree;
        const workspace = prism.services.consume<IsolationWorkspace>("workspace");
        const unavailable = new DelegateError(
          `isolation_unavailable: child ${name}'s worktree did not survive; its branch is kept, and the child cannot resume outside it`,
        );
        if (!saved || !workspace?.worktree.rebind || child.isolation !== "worktree") throw unavailable;
        let worktree: IsolatedWorktree;
        try {
          worktree = await workspace.worktree.rebind({ path: saved.path, sessionId: input.childSessionId, branch: saved.branch });
        } catch {
          throw unavailable;
        }
        // A different main checkout must never redirect the merge to another branch.
        if (worktree?.path !== saved.path || worktree.branch !== saved.branch || worktree.parentBranch !== saved.parentBranch)
          throw unavailable;
        isolation = { workspace, worktree };
      }
      const controller = new AbortController();
      if (input.signal) {
        if (input.signal.aborted) controller.abort(input.signal.reason);
        else input.signal.addEventListener("abort", () => controller.abort(input.signal?.reason), { once: true });
      }
      slots.force();
      const done = runLeg({
        id: record.delegationId,
        name,
        child,
        input,
        controller,
        brief: record.brief,
        mode,
        ...(isolation && { held: isolation }),
      });
      delegations.set(record.delegationId, {
        id: record.delegationId,
        child: name,
        parentSessionId: input.parentSessionId,
        controller,
        done,
      });
      return await done;
    } finally {
      resuming.delete(record.delegationId);
    }
  };

  // The parent session's end releases its delegations: a map entry is only useful while it can be waited on. A held
  // worktree must survive parent close when the next agent can rebind it.
  prism.hooks.on("session.closed", async (event) => {
    for (const [id, delegation] of delegations) if (delegation.parentSessionId === event.sessionId) delegations.delete(id);
    for (const [childSessionId, held] of heldWorktrees) {
      if (held.parentSessionId !== event.sessionId) continue;
      heldWorktrees.delete(childSessionId);
      if (held.resumable) continue;
      const settled = await serialized(() => settle(held.workspace, held.child, held.brief, held.worktree, "suspended"));
      if (settled.status !== "merged" && settled.unrecorded !== undefined) {
        prism.status.note(
          "warn",
          `Delegate child ${held.child}'s uncommitted edits could not be recorded on ${held.worktree.branch} (${settled.unrecorded.error}); its worktree ${held.worktree.path} was kept.`,
        );
        continue;
      }
      await held.worktree.dispose({ force: true }).catch(ignore("a recorded worktree holds nothing the branch lacks"));
    }
  });

  return {
    /** The `delegate.agents` registry: the host-supplied agents `children.<name>.agent` names. */
    agents: agents.registry,
    /** Visible children only: a hidden child is absent from the tool's `child` enum. */
    childNames: Object.keys(children).filter((name) => !isHidden(children[name] as DelegateChildConfig)),
    description,
    resultMaxChars,
    /**
     * Starts one delegation once a slot is free. A call over `maxConcurrent` waits up to `queueTimeoutMs` in call order;
     * an async call returns `running` only after it holds its slot.
     */
    async start(
      input: DelegateStartInput,
    ): Promise<DelegationOutcome | { readonly delegationId: string; readonly status: "running"; readonly child: string }> {
      const child = Object.hasOwn(children, input.child) ? children[input.child] : undefined;
      if (!child || (isHidden(child) && input.allowHidden !== true)) throw new DelegateError("Unknown child");
      // Fail closed even when a `when` predicate was bypassed: the caller's session is already as deep as allowed.
      const parentDepth = depthOf(input.session);
      if (parentDepth >= maxDepth) {
        throw new DelegateError(`depth_exceeded: this session is at depth ${parentDepth} and maxDepth is ${maxDepth}`);
      }
      await slots.acquire(input.signal === undefined ? {} : { signal: input.signal });
      const id = `dlg_${++sequence}_${crypto.randomUUID().slice(0, 8)}`;
      const controller = new AbortController();
      // A sync delegation is part of the calling tool call, so that call's abort cancels it. An async one
      // outlives the call and ends with the parent session, tracked as that session's background work.
      const detached = input.mode === "async";
      if (!detached && input.signal) {
        if (input.signal.aborted) controller.abort(input.signal.reason);
        else input.signal.addEventListener("abort", () => controller.abort(input.signal?.reason), { once: true });
      }
      const announce = detached && input.allowHidden !== true ? { announced: false, settled: false } : undefined;
      const done = runLeg({
        id,
        name: input.child,
        child,
        input,
        controller,
        brief: input.input.trim().split("\n")[0]?.trim() ?? "",
        mode: input.mode,
      });
      if (announce !== undefined)
        void done.then(() => {
          announce.settled = true;
        });
      delegations.set(id, {
        id,
        child: input.child,
        parentSessionId: input.parentSessionId,
        controller,
        done,
        ...(announce === undefined ? {} : { announce }),
      });
      if (detached)
        input.session?.background(`delegate:${id}`, async (signal) => {
          signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
          await done;
        });
      if (detached) return { delegationId: id, status: "running", child: input.child };
      return done;
    },
    resume,
    async wait(id: string, parentSessionId: string, signal?: AbortSignal): Promise<DelegationOutcome> {
      const delegation = delegations.get(id);
      if (!delegation || delegation.parentSessionId !== parentSessionId) throw new DelegateError("Unknown delegation");
      const outcome = await new Promise<DelegationOutcome>((resolve, reject) => {
        if (signal?.aborted) return reject(new DelegateError("Wait aborted"));
        signal?.addEventListener("abort", () => reject(new DelegateError("Wait aborted")), { once: true });
        delegation.done.then(resolve, reject);
      });
      return outcome;
    },
    cancel(id: string, parentSessionId: string): "cancelling" | "terminal" {
      const delegation = delegations.get(id);
      if (!delegation || delegation.parentSessionId !== parentSessionId) throw new DelegateError("Unknown delegation");
      // The model chose to stop it: the `run.end` announcement never names it.
      if (delegation.announce !== undefined) delegation.announce.announced = true;
      if (delegation.controller.signal.aborted) return "terminal";
      delegation.controller.abort(new DelegateError("Delegation cancelled"));
      return "cancelling";
    },
    abortAll(): void {
      for (const delegation of delegations.values()) delegation.controller.abort(new DelegateError("Delegate package disposed"));
    },
    /** Drops a delegation whose answer is fully served; its text is the only reason the entry existed. */
    release(id: string, parentSessionId: string): void {
      const delegation = delegations.get(id);
      if (delegation?.parentSessionId === parentSessionId) delegations.delete(id);
    },
    get active(): number {
      return slots.active;
    },
    /** The configured `maxDepth`; a session at this depth or deeper never sees `delegate`. */
    maxDepth,
    /**
     * The async delegations of this session the model has not been told about since they started: still running, or
     * finished and unread. Each is returned once.
     */
    takeUnannounced(parentSessionId: string): readonly { readonly id: string; readonly child: string; readonly settled: boolean }[] {
      const out: { id: string; child: string; settled: boolean }[] = [];
      for (const delegation of delegations.values()) {
        const announce = delegation.announce;
        if (delegation.parentSessionId !== parentSessionId || announce === undefined || announce.announced) continue;
        announce.announced = true;
        out.push({ id: delegation.id, child: delegation.child, settled: announce.settled });
      }
      return out;
    },
  };
}

export type DelegateRuntime = ReturnType<typeof createDelegateRuntime>;
