import { WorkflowDefinitionError } from "./errors.js";
import { validateWorkflowLimit } from "./limits.js";
import { baseProblem, branchNameProblem } from "./nodes/worktree-ref.js";
import type {
  AgentNodeDefinition,
  ConditionalNodeDefinition,
  FanOutNodeDefinition,
  FunctionNodeDefinition,
  GateNodeDefinition,
  HumanGateNodeDefinition,
  JoinNodeDefinition,
  LoopNodeConfig,
  LoopNodeDefinition,
  NestedWorkflowNodeDefinition,
  RouteNodeConfig,
  RouteNodeDefinition,
  SpeculateNodeDefinition,
} from "./types.js";

export function agentNode(config: Omit<AgentNodeDefinition, "kind">): AgentNodeDefinition {
  const worktree = config?.worktree;
  if (typeof worktree === "object" && worktree !== null) {
    // A literal branch or base is checked now; a function's result is checked when the node starts.
    const branch = typeof worktree.branch === "string" ? branchNameProblem(worktree.branch) : undefined;
    if (branch !== undefined) throw new WorkflowDefinitionError(`agentNode worktree.branch ${branch}`);
    const base = typeof worktree.base === "string" ? baseProblem(worktree.base) : undefined;
    if (base !== undefined) throw new WorkflowDefinitionError(`agentNode worktree.base ${base}`);
    for (const key of ["branch", "base"] as const) {
      const value = worktree[key];
      if (value !== undefined && typeof value !== "string" && typeof value !== "function") {
        throw new WorkflowDefinitionError(`agentNode worktree.${key} must be a string or a function`);
      }
    }
  }
  return { ...config, kind: "agent" };
}

export function functionNode(config: Omit<FunctionNodeDefinition, "kind">): FunctionNodeDefinition {
  return { ...config, kind: "function" };
}

export function loopNode(config: LoopNodeConfig): LoopNodeDefinition {
  return { ...config, kind: "loop" };
}

export function conditionalNode(config: Omit<ConditionalNodeDefinition, "kind">): ConditionalNodeDefinition {
  return { ...config, kind: "conditional" };
}

/**
 * Runs each item through the node `route` picks, at most `maxConcurrency` at once; the output is the item
 * results in item order. An item whose profile is busy waits instead of failing.
 */
export function fanOut(config: Omit<FanOutNodeDefinition, "kind">): FanOutNodeDefinition {
  if (typeof config?.items !== "function") throw new WorkflowDefinitionError("fanOut requires items()");
  if (typeof config.route !== "function") throw new WorkflowDefinitionError("fanOut requires route()");
  return { ...config, kind: "fan_out" };
}

/** Runs `node` in `attempts` worktrees at once, checks each, and merges the one host code picks. */
export function speculate(config: Omit<SpeculateNodeDefinition, "kind">): SpeculateNodeDefinition {
  const node: SpeculateNodeDefinition = { ...config, kind: "speculate" };
  assertSpeculate("speculate", node);
  return node;
}

export function assertSpeculate(name: string, spec: SpeculateNodeDefinition): void {
  const fail = (problem: string): never => {
    throw new WorkflowDefinitionError(`${name} ${problem}`);
  };
  const { attempts, node, check, select, merge, keepFailed, maxConcurrency, maxProfileBackoffMs } = spec;
  if (!Number.isSafeInteger(attempts) || attempts < 2) fail("attempts must be a safe integer of 2 or more");
  if (node?.kind !== "agent" || !node.worktree) fail("node must be an agentNode with a worktree");
  if (node.session !== undefined) fail("node cannot have a session: every attempt opens its own");
  if (node.compensate !== undefined) fail("node cannot have compensate(); set it on speculate");
  if (typeof node.worktree === "object") {
    if (node.worktree.dispose === "dispose") fail('node cannot use worktree.dispose "dispose": check() needs the worktree');
    if (typeof node.worktree.branch === "string") fail("node needs a worktree.branch function: attempts cannot share one branch");
  }
  if (typeof check !== "function") fail("requires check()");
  if (select !== undefined && typeof select !== "function") fail("select must be a function");
  if (keepFailed !== undefined && typeof keepFailed !== "boolean") fail("keepFailed must be a boolean");
  if (maxConcurrency !== undefined) validateWorkflowLimit(`${name} maxConcurrency`, maxConcurrency);
  if (maxProfileBackoffMs !== undefined) validateWorkflowLimit(`${name} maxProfileBackoffMs`, maxProfileBackoffMs);
  if (merge === undefined || typeof merge === "boolean") return;
  if (typeof merge !== "object" || merge === null) return fail("merge must be a boolean or { into?, message? }");
  if (merge.message !== undefined && (typeof merge.message !== "string" || !merge.message.trim())) fail("merge.message must be a text");
  if (merge.into === undefined) return;
  const problem = typeof merge.into === "string" ? branchNameProblem(merge.into) : "must be a branch name";
  if (problem !== undefined) fail(`merge.into ${problem}`);
}

export function joinNode(config: Omit<JoinNodeDefinition, "kind"> = {}): JoinNodeDefinition {
  return { ...config, kind: "join" };
}

export function workflowNode(config: Omit<NestedWorkflowNodeDefinition, "kind">): NestedWorkflowNodeDefinition {
  return { ...config, kind: "workflow" };
}

export function routeNode(config: RouteNodeConfig): RouteNodeDefinition {
  if (typeof config?.select !== "function") {
    throw new WorkflowDefinitionError("Route node requires select()");
  }
  return { ...config, kind: "route" };
}

/** A deterministic gate. It never calls a model; a failure routes back, bounded by `maxSupersteps`. */
export function gateNode(config: Omit<GateNodeDefinition, "kind">): GateNodeDefinition {
  if (typeof config?.check !== "function") throw new WorkflowDefinitionError("Gate node requires check()");
  return { ...config, kind: "gate" };
}

/** A gate that asks a person through `host.ui`, or suspends durably when no UI answers. */
export function humanGate(config: Omit<HumanGateNodeDefinition, "kind">): HumanGateNodeDefinition {
  const kind = (config?.request as { kind?: string } | undefined)?.kind;
  if (!kind) throw new WorkflowDefinitionError("Human gate requires a request");
  if (kind === "terminal" || kind === "secret") {
    throw new WorkflowDefinitionError(`Human gate cannot send a "${kind}" request: a gate never runs a terminal or collects secrets`);
  }
  return { ...config, kind: "human_gate" };
}
