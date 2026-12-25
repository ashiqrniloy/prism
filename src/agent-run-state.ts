import { createHash } from "node:crypto";
import { agentHookIds, agentSkillSource, agentToolList, assignedLoop } from "./agent-session/runtime-registry.js";
import type {
  Agent,
  AgentRunInterruption,
  AgentRunState,
  Decision,
  JsonValue,
  Message,
  ModelConfig,
  NestedRunRef,
  RunLimitCounters,
  SessionLimitsEntryData,
  StickyDecision,
  ToolBudgetUsage,
  ToolCallContent,
} from "./contracts.js";
import { AgentLoopStateError, AgentRunStateError } from "./contracts.js";
import type { SecretRedactor } from "./redaction.js";
import type { DurableRunStateOptions, RunStateCell, RunStateCellRecord } from "./run-state-cell.js";
import { type LoadedSkillBodiesEntry, MAX_PERSISTED_SKILL_BODY_BYTES, validateLoadedSkillBodies } from "./skill-load.js";
import { ceilingsOf, isToolBudgetUsage, isToolRoundDigestWindow, parseSessionLimitsData } from "./run-limits.js";
import { HARD_RUN_TOOL_NAMES } from "./tools.js";
import { isValidTraceId } from "./trace-id.js";

export const AGENT_RUN_STATE_SCHEMA_VERSION = 1 as const;
export const DEFAULT_MAX_AGENT_RUN_STATE_BYTES = 256 * 1024;
export const HARD_MAX_AGENT_RUN_STATE_BYTES = 1024 * 1024;
const MAX_DEPTH = 32;
const MAX_PROPERTIES = 256;

/** One gated tool call awaiting or holding a decision inside a suspended durable run. */
export interface PendingToolCall {
  readonly call: ToolCallContent;
  readonly status: "ready" | "dispatched";
  readonly approvalId: string;
  /** Decision persisted by a partial batch; applied when the run finally resumes. */
  readonly decision?: Decision;
  /** Owners whose `{ hold }` staged this call. A resumed allow then only fires `tool.call` again. */
  readonly heldBy?: readonly string[];
}

export interface StoredAgentRunState extends AgentRunState {
  readonly input?: readonly Message[];
  /** Legacy single gated call (pre-0.0.25 checkpoints). New states write `pendingCalls`. */
  readonly pending?: { readonly call: ToolCallContent; readonly status: "ready" | "dispatched" };
  /** Gated calls of the current suspension, in provider-turn order. */
  readonly pendingCalls?: readonly PendingToolCall[];
  /** Suspended nested runs (supervisor children) whose pending decisions surface at this root. */
  readonly nestedRuns?: readonly NestedRunRef[];
  /** Run-scoped sticky decisions; exact scope match, dropped at any terminal status. */
  readonly stickyDecisions?: readonly StickyDecision[];
  readonly counters: RunLimitCounters;
  /** Wall deadline; absent when the run has no wall limit. Old snapshots with a deadline still parse. */
  readonly deadlineAt?: string;
  /** Loop-local durable state captured by the strategy's snapshot hook at suspension. */
  readonly loopState?: { readonly name: string; readonly revision: string; readonly snapshot: JsonValue };
  /**
   * Opt-in session-level state (plan 015 Task 4): loaded-skill names only; bodies are
   * never persisted and reload on demand from the live registry via `load_skill`.
   * Absent by default (0.1.x checkpoints parse unchanged).
   */
  readonly sessionState?: {
    readonly loadedSkillNames?: readonly string[];
    readonly loadedSkillBodies?: readonly LoadedSkillBodiesEntry[];
  };
  /** Per-run allow-list (Task 21). Absent = full registered set (legacy checkpoints). */
  readonly toolNames?: readonly string[];
  /**
   * Set when a terminal state was written by a clean run-end stop that leaves the frontier intact:
   * a `turn.before` stop (`hook_stop`, plan 145 Task 4) or a `run.end` continuation cap
   * (`hook_limit`). Absent on every other state — a naturally finished run is never continuable.
   */
  readonly stopReason?: "hook_stop" | "hook_limit";
  /** Session-wide limit counters carried in turn checkpoints and suspensions (plan 239 Task 8). */
  readonly sessionLimits?: SessionLimitsEntryData;
  /**
   * The stall window (plan 239 Task 9): `sha256:` digests of the run's last 8 settled tool rounds, oldest
   * first. Hashes only. Absent on states saved before Task 9 and on runs with no settled round.
   */
  readonly toolRoundDigests?: readonly string[];
  /** Per-tool budget counts of the run with the cap each had, so a resume can narrow a budget but not widen it. */
  readonly toolBudgets?: readonly ToolBudgetUsage[];
  /** Last live event sequence assigned for this run; resumes continue after it. */
  readonly lastEventSeq?: number;
}

/** Session-state caps (plan 015 Task 4): bounded names charged against the run-state byte budget. */
export const MAX_PERSISTED_SKILL_NAMES = 64;
export const MAX_PERSISTED_SKILL_NAME_CHARS = 256;

/** Revision stamps of the built-in loop; custom strategies declare their own `revision`. */
export const BUILT_IN_LOOP_REVISIONS: Readonly<Record<string, string>> = {
  default: "1",
};

/** Validate a strategy snapshot as JSON-compatible and package it for the durable envelope. */
export function boundedLoopSnapshot(name: string, revision: string, snapshot: JsonValue): StoredAgentRunState["loopState"] {
  try {
    assertJsonValue(snapshot, 0);
  } catch (error) {
    if (error instanceof AgentLoopStateError) throw error;
    throw new AgentLoopStateError("ERR_PRISM_LOOP_SNAPSHOT", "Loop snapshot must be JSON-compatible", { cause: error });
  }
  return { name, revision, snapshot };
}

function assertJsonValue(value: unknown, depth: number): asserts value is JsonValue {
  if (depth > MAX_DEPTH) throw new AgentLoopStateError("ERR_PRISM_LOOP_SNAPSHOT", `Loop snapshot exceeds depth ${MAX_DEPTH}`);
  switch (typeof value) {
    case "string":
    case "boolean":
      return;
    case "number":
      if (!Number.isFinite(value)) throw new AgentLoopStateError("ERR_PRISM_LOOP_SNAPSHOT", "Loop snapshot numbers must be finite");
      return;
    case "object": {
      if (value === null) return;
      for (const item of Object.values(value)) assertJsonValue(item, depth + 1);
      return;
    }
    default:
      throw new AgentLoopStateError("ERR_PRISM_LOOP_SNAPSHOT", "Loop snapshot must be JSON-compatible");
  }
}

export function agentFingerprint(agent: Agent, revision: string): string {
  const config = agent.config;
  // Source tools change with their servers; resume intersects the checkpoint grant with what they supply now.
  const tools = agentToolList(agent, { sources: false });
  const skills = agentSkillSource(agent);
  const systemPrompt =
    config.systemPrompt === false || config.systemPrompt === undefined
      ? (config.systemPrompt ?? null)
      : (Array.isArray(config.systemPrompt) ? config.systemPrompt : [config.systemPrompt]).map((c) => ({ id: c.id, text: c.text }));
  const value = JSON.stringify({
    id: config.id ?? config.name ?? "agent",
    revision,
    model: config.model,
    // Instructions/prompt text shapes agent behavior as much as the tool set; a change
    // without a definitionRevision bump must not resume stale durable runs silently.
    instructions: config.instructions ?? null,
    systemPrompt,
    skills: skills.map((skill) => ({ name: skill.name, instructions: skill.instructions, toolNames: skill.toolNames })),
    tools: tools.map((tool) => ({
      name: tool.name,
      parameters: tool.parameters,
      exclusive: tool.exclusive,
      effect: typeof tool.effect === "function" ? "classifier" : tool.effect,
    })),
    // Hook registration ids participate so adding or removing a gate without a definitionRevision
    // bump cannot resume a run whose decisions were made under a different gate set (roadmap §2.5).
    hooks: agentHookIds(agent),
    // Loop revision participates so a loop change without a definitionRevision bump fails closed.
    loop: (() => {
      const loop = assignedLoop(agent);
      return {
        name: loop?.name ?? "default",
        revision: loop?.revision ?? BUILT_IN_LOOP_REVISIONS.default,
      };
    })(),
  });
  return createHash("sha256").update(value).digest("hex");
}

export function agentId(agent: Agent): string {
  const id = agent.config.id ?? agent.config.name;
  if (!id?.trim()) throw new AgentRunStateError("Durable agent runs require AgentConfig.id or name");
  return id;
}

/**
 * Load-side bounds of a stored run state (plan 239 Task 4), from the agent's ceilings: the whole state, and
 * each persisted skill body. Default: the shipped ceilings.
 */
export interface RunStateBounds {
  readonly stateBytes: number;
  readonly skillBodyBytes: number;
}

/** The run-state bounds an agent's resolved ceilings imply. */
export function runStateBounds(ceilings: { readonly runStateBytes: number; readonly skillInstructionBytes: number }): RunStateBounds {
  return { stateBytes: ceilings.runStateBytes, skillBodyBytes: ceilings.skillInstructionBytes };
}

const SHIPPED_RUN_STATE_BOUNDS: RunStateBounds = {
  stateBytes: HARD_MAX_AGENT_RUN_STATE_BYTES,
  skillBodyBytes: MAX_PERSISTED_SKILL_BODY_BYTES,
};

/** `ceiling` is the agent's `ceilings.runStateBytes` (default {@link HARD_MAX_AGENT_RUN_STATE_BYTES}). */
export function validateRunStateOptions(options: DurableRunStateOptions, ceiling = HARD_MAX_AGENT_RUN_STATE_BYTES): void {
  if (!options.definitionRevision.trim()) throw new AgentRunStateError("Durable agent runs require definitionRevision");
  const bytes = options.maxStateBytes ?? Math.min(DEFAULT_MAX_AGENT_RUN_STATE_BYTES, ceiling);
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > ceiling) {
    throw new AgentRunStateError(`maxStateBytes must be a positive safe integer at most ceilings.runStateBytes (${ceiling})`);
  }
}

export async function saveAgentRunState(input: {
  readonly cell: RunStateCell;
  readonly state: StoredAgentRunState;
  readonly redactor?: SecretRedactor;
  readonly maxStateBytes?: number;
  /** The agent's ceilings for the skill bodies in `sessionState`; default the shipped ceilings. */
  readonly bounds?: RunStateBounds;
}): Promise<{ readonly record: RunStateCellRecord; readonly state: StoredAgentRunState }> {
  const bounded = boundState(
    input.redactor?.redact(input.state) ?? input.state,
    input.maxStateBytes ?? DEFAULT_MAX_AGENT_RUN_STATE_BYTES,
    input.bounds ?? SHIPPED_RUN_STATE_BOUNDS,
  );
  const record = await input.cell.save({ key: bounded.runId, value: bounded });
  return { record, state: { ...bounded, version: record.version } };
}

export function publicState(state: StoredAgentRunState): AgentRunState {
  const {
    input: _input,
    pending: _pending,
    pendingCalls: _pendingCalls,
    nestedRuns: _nestedRuns,
    counters: _counters,
    deadlineAt: _deadlineAt,
    toolNames: _toolNames,
    stopReason: _stopReason,
    sessionLimits: _sessionLimits,
    toolRoundDigests: _toolRoundDigests,
    toolBudgets: _toolBudgets,
    lastEventSeq: _lastEventSeq,
    ...publicValue
  } = state;
  return publicValue;
}

export function initialAgentRunState(input: {
  readonly agent: Agent;
  readonly options: DurableRunStateOptions;
  readonly runId: string;
  readonly traceId?: string;
  readonly sessionId: string;
  readonly leafId?: string;
  readonly model: ModelConfig | undefined;
  readonly counters: RunLimitCounters;
  readonly deadlineAt?: string;
  readonly status: "suspended" | "running";
  readonly interruption?: AgentRunInterruption;
  readonly messages?: readonly Message[];
  readonly pending?: StoredAgentRunState["pending"];
  readonly pendingCalls?: StoredAgentRunState["pendingCalls"];
  /** Label for an agent with no id or name: a suspension still persists one full state. */
  readonly fallbackAgentId?: string;
}): StoredAgentRunState {
  validateRunStateOptions(input.options, ceilingsOf(input.agent).runStateBytes);
  return {
    schemaVersion: AGENT_RUN_STATE_SCHEMA_VERSION,
    agentId:
      input.fallbackAgentId !== undefined && !(input.agent.config.id ?? input.agent.config.name)?.trim()
        ? input.fallbackAgentId
        : agentId(input.agent),
    definitionRevision: input.options.definitionRevision,
    fingerprint: agentFingerprint(input.agent, input.options.definitionRevision),
    runId: input.runId,
    ...(input.traceId !== undefined ? { traceId: input.traceId } : {}),
    sessionId: input.sessionId,
    ...(input.leafId ? { leafId: input.leafId } : {}),
    model: input.model,
    status: input.status,
    interruption: input.interruption,
    input: input.messages,
    pending: input.pending,
    pendingCalls: input.pendingCalls,
    counters: input.counters,
    deadlineAt: input.deadlineAt,
  };
}

const REQUIRED_RUN_COUNTERS = [
  "turns",
  "providerAttempts",
  "toolRounds",
  "toolCalls",
  "wallTimeMs",
  "requestBytes",
  "responseBytes",
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "cost",
] as const satisfies readonly (keyof RunLimitCounters)[];

/** Every required counter present; every member finite, non-negative, and (except `cost`) a safe integer. */
function isRunCounters(value: unknown): value is RunLimitCounters {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const counters = value as Record<string, unknown>;
  if (REQUIRED_RUN_COUNTERS.some((key) => !(key in counters))) return false;
  return Object.entries(counters).every(
    ([key, count]) => typeof count === "number" && Number.isFinite(count) && count >= 0 && (key === "cost" || Number.isSafeInteger(count)),
  );
}

/**
 * Fail-closed parse of a stored run state. `bounds` comes from the agent's ceilings (default the shipped ones):
 * a state larger than a lowered `ceilings.runStateBytes` throws `AgentRunStateError`.
 */
export function parseAgentRunState(
  value: unknown,
  version?: number,
  bounds: RunStateBounds = SHIPPED_RUN_STATE_BOUNDS,
): StoredAgentRunState {
  if (!value || typeof value !== "object") throw new AgentRunStateError("Agent run state must be an object");
  const state = value as Partial<StoredAgentRunState>;
  if (state.schemaVersion !== AGENT_RUN_STATE_SCHEMA_VERSION)
    throw new AgentRunStateError(`Unsupported agent run state schemaVersion ${String(state.schemaVersion)}`);
  if (
    !state.agentId ||
    !state.definitionRevision ||
    !state.fingerprint ||
    !state.runId ||
    !state.sessionId ||
    !state.status ||
    !state.counters
  ) {
    throw new AgentRunStateError("Malformed agent run state");
  }
  // Plan 255 Task 3: a corrupt counter or deadline fails here, before a resume claims the session or
  // spends the suspension, never later inside `RunLimitTracker`.
  if (!isRunCounters(state.counters)) throw new AgentRunStateError("Malformed agent run counters");
  if (state.traceId !== undefined && !isValidTraceId(state.traceId)) throw new AgentRunStateError("Malformed agent run traceId");
  if (state.deadlineAt !== undefined && (typeof state.deadlineAt !== "string" || !Number.isFinite(Date.parse(state.deadlineAt)))) {
    throw new AgentRunStateError("Malformed agent run deadline");
  }
  if (
    state.pendingCalls !== undefined &&
    (!Array.isArray(state.pendingCalls) ||
      state.pendingCalls.some(
        (entry) =>
          !entry ||
          typeof entry !== "object" ||
          !(entry as PendingToolCall).call ||
          typeof (entry as PendingToolCall).approvalId !== "string" ||
          ((entry as PendingToolCall).status !== "ready" && (entry as PendingToolCall).status !== "dispatched"),
      ))
  ) {
    throw new AgentRunStateError("Malformed agent run pending calls");
  }
  if (
    state.stickyDecisions !== undefined &&
    (!Array.isArray(state.stickyDecisions) ||
      state.stickyDecisions.some(
        (entry) =>
          !entry ||
          typeof entry !== "object" ||
          !(entry as StickyDecision).scope ||
          ((entry as StickyDecision).outcome !== "allow_for_run" && (entry as StickyDecision).outcome !== "reject_for_run"),
      ))
  ) {
    throw new AgentRunStateError("Malformed agent run sticky decisions");
  }
  if (
    state.nestedRuns !== undefined &&
    (!Array.isArray(state.nestedRuns) ||
      state.nestedRuns.some(
        (entry) =>
          !entry ||
          typeof entry !== "object" ||
          typeof (entry as NestedRunRef).runId !== "string" ||
          typeof (entry as NestedRunRef).toolCallId !== "string" ||
          typeof (entry as NestedRunRef).toolName !== "string" ||
          !Array.isArray((entry as NestedRunRef).path) ||
          (entry as NestedRunRef).path.some((part) => typeof part !== "string") ||
          !Array.isArray((entry as NestedRunRef).approvals) ||
          (entry as NestedRunRef).approvals.some(
            (approval) => typeof approval?.id !== "string" || typeof approval?.childApprovalId !== "string",
          ),
      ))
  ) {
    throw new AgentRunStateError("Malformed agent run nested runs");
  }
  if (
    state.loopState !== undefined &&
    (typeof state.loopState !== "object" ||
      typeof state.loopState.name !== "string" ||
      typeof state.loopState.revision !== "string" ||
      !("snapshot" in state.loopState))
  ) {
    throw new AgentRunStateError("Malformed agent run loop state");
  }
  if (state.toolNames !== undefined) {
    if (!Array.isArray(state.toolNames) || state.toolNames.length > HARD_RUN_TOOL_NAMES) {
      throw new AgentRunStateError(`Run toolNames exceed ${HARD_RUN_TOOL_NAMES} entries`);
    }
    for (const name of state.toolNames) {
      if (typeof name !== "string" || name.length === 0 || name.length > MAX_PERSISTED_SKILL_NAME_CHARS) {
        throw new AgentRunStateError("Malformed agent run toolNames");
      }
    }
  }
  if (state.stopReason !== undefined && state.stopReason !== "hook_stop" && state.stopReason !== "hook_limit") {
    throw new AgentRunStateError("Malformed agent run stop reason");
  }
  if (state.sessionLimits !== undefined) {
    parseSessionLimitsData(state.sessionLimits);
  }
  if (state.toolRoundDigests !== undefined && !isToolRoundDigestWindow(state.toolRoundDigests)) {
    throw new AgentRunStateError("Malformed agent run tool-round window");
  }
  if (state.toolBudgets !== undefined && !isToolBudgetUsage(state.toolBudgets)) {
    throw new AgentRunStateError("Malformed agent run tool budgets");
  }
  if (state.lastEventSeq !== undefined && (!Number.isSafeInteger(state.lastEventSeq) || state.lastEventSeq < 0)) {
    throw new AgentRunStateError("Malformed agent run event sequence");
  }
  // Load bounds against the ceiling, not the save bound: `limits.maxRunStateBytes` is a save-side policy
  // knob, while the load-side bound is only a DoS ceiling. States saved with a raised save bound must
  // remain resumable; a state above a lowered ceiling fails closed.
  return boundState({ ...state, version } as StoredAgentRunState, bounds.stateBytes, bounds);
}

function boundState(state: StoredAgentRunState, maxBytes: number, bounds: RunStateBounds): StoredAgentRunState {
  validateSessionState(state.sessionState, bounds);
  checkShape(state, 0);
  let text: string;
  try {
    text = JSON.stringify(state);
  } catch {
    throw new AgentRunStateError("Agent run state must be JSON serializable");
  }
  if (Buffer.byteLength(text) > maxBytes) throw new AgentRunStateError(`Agent run state exceeds ${maxBytes} bytes`);
  return JSON.parse(text) as StoredAgentRunState;
}

function checkShape(value: unknown, depth: number): void {
  if (depth > MAX_DEPTH) throw new AgentRunStateError(`Agent run state exceeds depth ${MAX_DEPTH}`);
  if (!value || typeof value !== "object") return;
  const entries = Array.isArray(value) ? value : Object.values(value);
  if (!Array.isArray(value) && entries.length > MAX_PROPERTIES)
    throw new AgentRunStateError(`Agent run state exceeds ${MAX_PROPERTIES} properties`);
  for (const item of entries) checkShape(item, depth + 1);
}

/** Fail-closed validation of the opt-in session-state block (load and save sides). */
function validateSessionState(sessionState: StoredAgentRunState["sessionState"], bounds: RunStateBounds): void {
  if (sessionState === undefined) return;
  if (!sessionState || typeof sessionState !== "object") {
    throw new AgentRunStateError("Malformed agent run session state");
  }
  const bodies = sessionState.loadedSkillBodies;
  if (bodies !== undefined) {
    try {
      validateLoadedSkillBodies(bodies, { bodyBytes: bounds.skillBodyBytes, totalBytes: bounds.stateBytes });
    } catch (error) {
      throw new AgentRunStateError(error instanceof Error ? error.message : String(error));
    }
  }
  const names = sessionState.loadedSkillNames;
  if (names !== undefined) {
    if (!Array.isArray(names) || names.length > MAX_PERSISTED_SKILL_NAMES) {
      throw new AgentRunStateError(`Loaded-skill names exceed ${MAX_PERSISTED_SKILL_NAMES} entries`);
    }
    for (const name of names) {
      if (typeof name !== "string" || name.length > MAX_PERSISTED_SKILL_NAME_CHARS) {
        throw new AgentRunStateError(`Loaded-skill name exceeds ${MAX_PERSISTED_SKILL_NAME_CHARS} chars`);
      }
    }
  }
}
