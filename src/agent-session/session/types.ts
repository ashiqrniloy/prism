/** Shared host/round types for runInternal phase split (plan 059). Internal only. */

import type { ActiveDurableRun } from "../../agent-approval.js";

import type {
  Agent,
  AgentEvent,
  AgentFinishReason,
  AgentRunStatus,
  ErrorInfo,
  EventOrigin,
  Message,
  ModelConfig,
  ModelProvider,
  OwnershipScope,
  ProviderRequest,
  ResolvedRunOptions,
  RunOptions,
  RunResult,
  SessionEntry,
  SessionStore,
  Skill,
  ToolCallContent,
  ToolDefinition,
  ToolRegistry,
  ToolResult,
  Usage,
} from "../../contracts.js";
import type { HookBus } from "../../hooks/index.js";
import type { AgentInput } from "../../input.js";
import type { LoopStrategy, RunController } from "../../loop/index.js";
import type { SecretRedactor } from "../../redaction.js";
import type { RunLimitTracker } from "../../run-limits.js";
import type { SessionContextSnapshot } from "../../session-stores.js";
import type { LoadedSkillSet } from "../../skill-disclosure.js";
import type { LoadedSkillBodiesEntry } from "../../skill-load.js";
import type { SlotRegistry } from "../../slots/index.js";
import type { RequestPartSizes } from "../helpers.js";
import type { RunScope } from "./run-scope.js";

/** Live session bag phases mutate. Cast from RuntimeAgentSession (private fields). */
export type SessionHost = {
  readonly id: string;
  readonly agent: Agent;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly store: SessionStore;
  /** The ownership the session was opened with; a run may narrow it. */
  readonly scope: OwnershipScope | undefined;
  currentLeafId?: string;
  history: Message[];
  /**
   * The last main-turn request's tokens outside the branch the compaction vote estimates: system and developer
   * instructions, rendered context blocks (a memory block, a host's retrieval) and tool declarations, less the
   * carried summaries the vote already counts. The vote adds it, so a trigger sees the request it guards.
   */
  requestOverheadTokens?: () => number;
  /** The last request's part sizes, so the next `maxRequestBytes` charge reuses them by position (plan 255 Task 11). */
  readonly requestPartSizes: RequestPartSizes;
  /** Plan 255 Task 12: the run holding this session (`undefined` between runs); see `RunScope`. */
  runScope?: RunScope;
  /**
   * Plan 255 Task 6: a `resume()` holds the session from its first check until its run claims it, so no other run,
   * `checkout()` or `compact()` starts in between. A placeholder until the suspension is read, then the run id.
   */
  runReservation?: string;
  /** A resumed run's `decision.resolved`, announced inside `executeRun` after it owns the run scope. */
  pendingRunAnnouncement?: { readonly runId: string; readonly event: AgentEvent };
  /**
   * The durable state of the run that resumed (or suspended) last. Set at each run start; kept after a suspension on
   * purpose, so a history rebuild between runs leaves the suspended calls to the resume.
   */
  durable?: ActiveDurableRun;
  /** Plan 091 T2: input tokens of the latest provider turn plus whether the
   *  provider reported them. Set by the usage seam; read by `contextMeter()`; cleared by `compact`. */
  inputMeter?: { readonly tokens: number; readonly source: "reported" | "estimated" };
  /** The provider's last count that was still over the input cap when the request went out anyway: compacting again needs clear growth beyond it. */
  overCap?: { readonly tokens: number; readonly cap: number };
  /** The newest compaction entry this session object wrote. */
  lastCompactionId?: string;
  readonly loadedSkills: LoadedSkillSet;

  restoredSkillBodies: readonly LoadedSkillBodiesEntry[];
  invalidateSnapshot(): void;
  /** Host hook bus for this agent (roadmap §2.4). */
  hooks(): HookBus;
  /** Slot registry for this agent (roadmap §2.5). */
  slots(): SlotRegistry;
  resolveRunProvider(options: ResolvedRunOptions, skip?: boolean): ModelProvider | undefined;
  emit(event: AgentEvent): void;
  rebuildHistory(): Promise<readonly string[]>;
  resolveRunSkills(tools: readonly ToolDefinition[], narrow?: RunOptions["skills"]): readonly Skill[];
  runRedactor(base?: SecretRedactor): SecretRedactor | undefined;
  sessionContextFor(owner: string): import("../../session-context.js").SessionContext;
  /** Redacted, cap-checked steer queue push (plan 106 R1 uses it for stop-hook continuations). */
  steer(input: AgentInput): void;
  /** `signal` only for an entry the session can lose when the run is aborted (see `appendEntry` in `append.ts`). */
  appendEntry(entry: SessionEntry, signal?: AbortSignal): Promise<void>;
  externalState(vendor: string, key: string): import("../../session/external-state.js").ExternalStateHandle;
  redact<T>(value: T): T;
  appendMessage(message: Message, runId: string, signal?: AbortSignal): Promise<void>;
  autoCompact(runId: string, options: ResolvedRunOptions, signal: AbortSignal, inputMessages: readonly Message[]): Promise<void>;
  autoCompactTurn(runId: string, options: ResolvedRunOptions, signal: AbortSignal, turn: number): Promise<void>;
  /** Overflow recovery: compact regardless of `compaction.when`; a failure propagates (plan 194 Task 3). */
  compactOverflow(runId: string, options: ResolvedRunOptions, signal: AbortSignal, inputMessages: readonly Message[]): Promise<void>;
  applyPendingSteers(runId: string, signal: AbortSignal): Promise<boolean>;
  drainSteers(runId: string, signal: AbortSignal): Promise<readonly Message[]>;
  onSteer(listener: () => void): () => void;
  redactProviderRequest(request: ProviderRequest): ProviderRequest;
  drainLedger(): Promise<void>;
  buildRunResult(input: {
    readonly runId: string;
    readonly traceId: string;
    /** The persisted run status; the result carries the host-facing status. */
    readonly status: AgentRunStatus;
    readonly usage?: Usage;
    readonly stopReason?: AgentFinishReason;
    readonly stopDetail?: string;
    readonly limit?: import("../../contracts.js").RunLimitBreach;
    readonly attribution?: import("../../run-limits.js").BudgetExhaustionAttribution;
    readonly error?: ErrorInfo;
    readonly abortReason?: string;
    readonly runState?: import("../../contracts.js").AgentRunState;
    readonly interruption?: import("../../contracts.js").AgentRunInterruption;
    readonly structuredOutput?: import("../../contracts.js").StructuredOutputOptions;
  }): RunResult;
  /** Session teardown: close every subscriber, run-scoped and `acrossRuns` alike. */
  closeSubscribers(): void;
  /** Run end (finish, suspend, or deny): close only the subscribers that do not opt into `acrossRuns`. */
  closeRunSubscribers(): void;
  snapshot(): Promise<SessionContextSnapshot>;
  hasSessionLimits(): boolean;
  sessionLimitsSnapshot(): import("../../contracts.js").SessionLimitsEntryData | undefined;
  readonly resolvedSessionLimits: Readonly<import("../../contracts.js").ResolvedSessionLimits>;
  readonly sessionLimitsTracker: import("../../run-limits.js").SessionLimitTracker;
  checkSessionLimitsForStart(): void;
  /** Whether `close()` has started (plan 255 Task 4: a closing handle claims no run). */
  isClosing(): boolean;
  recordSessionRunCompleted(): void;
  appendSessionLimits(runId?: string): Promise<void>;
};

export function asSessionHost(session: unknown): SessionHost {
  return session as SessionHost;
}

export type RoundContext = {
  session: SessionHost;
  /** The run's own state (plan 255 Task 12); the same object as `session.runScope` while the run holds the session. */
  scope: RunScope;
  input: AgentInput;
  options: ResolvedRunOptions;
  runId: string;
  resumed: ActiveDurableRun | undefined;
  /** Plan 241 Task 9: resumed pending entries the driver path's `ask` already spent (approval id, or call id for legacy). */
  consumedResumed: Set<string>;
  controller: AbortController;
  model: ModelConfig;
  metadata: Readonly<Record<string, unknown>>;
  limits: RunLimitTracker;
  registry: ToolRegistry;
  tools: readonly ToolDefinition[];
  activeSkills: readonly Skill[];
  inputMessages: Message[];
  maxToolRounds: number | undefined;
  systemInstructions: string | undefined;
  providerOptions: import("../../contracts.js").ProviderRequestOptions | undefined;
  validate: RunOptions["validate"];
  /** `AgentConfig.tools.validation`: the built-in argument check (default `"schema"`). */
  validation: import("../../tools.js").ToolArgumentValidation;
  inputLayout: RunOptions["inputLayout"];
  loop: LoopStrategy;
  /** The loop's only handle; the default loop reaches the kernel through it. */
  runController: RunController;
  /** Bound tool dispatch (approval/sticky-aware); the run loop reaches tools only through it. */
  dispatchToolCall(call: ToolCallContent, origin?: EventOrigin): Promise<ToolResult>;
  /** Why the loop stopped, when a ceiling or a hook ended it cleanly (F4). */
  loopFinishReason?: AgentFinishReason;
  /** Redacted, byte-capped reason a `turn.before` handler returned with its `{ stop }`. */
  loopStopDetail?: string;

  /** Per-turn dispatch overlay; set when `RunOptions.tools` scopes the turn. */
  turnAllow?: readonly string[];
  assembledTurn: boolean;
  /** Host tool calls dispatched in this run; the turn-boundary context's `toolCalls` (plan 084 Task 2). */
  toolCalls: number;
  /** Completed host tool results from this run, for output evidence guardrails (plan 084 Task 5). */
  toolResults: ToolResult[];
  runUsage: { add(usage: Usage): void; value(): Usage | undefined };
};
