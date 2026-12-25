import type {
  Agent,
  AgentEvent,
  JsonObject,
  OwnershipScope,
  Principal,
  RunLedger,
  RunLimits,
  RunOptions,
  RunResult,
  SecretRedactor,
  Session,
  SubscribeOptions,
} from "@arnilo/prism";
import type { Scratchpad } from "@arnilo/prism-extensions/delegate";
import type { WORKFLOW_LOOP_ITERATION_SCHEMA_VERSION } from "./limits.js";

export type WorkflowRunStatus = "queued" | "running" | "suspended" | "succeeded" | "failed" | "denied" | "aborted" | "cancelled";

export type WorkflowNodeStatus = "pending" | "ready" | "running" | "suspended" | "succeeded" | "failed" | "denied" | "skipped" | "aborted";

/**
 * What a suspended step's passed deadline does. `"fail"`: a human gate fails with reason `timeout`, any other node
 * fails with `ERR_PRISM_WORKFLOW_SUSPEND_TIMEOUT`. `"pass"`: the step continues without an answer. `{ route }`
 * (human gates only): the gate fails to that successor.
 */
export type WorkflowOnTimeout = "fail" | "pass" | { readonly route: string };

export interface WorkflowSuspensionDescriptor {
  readonly nodeId: string;
  readonly reason: string;
  readonly data?: unknown;
  readonly resumeSchema?: JsonObject;
  readonly requestedAt: string;
  /** ISO time from which an approval no longer counts and `onTimeout` applies instead. */
  readonly deadlineAt?: string;
  readonly onTimeout?: WorkflowOnTimeout;
}

export interface WorkflowSuspension<ResumeInput = unknown> {
  readonly type: "workflow_suspend";
  readonly reason: string;
  readonly data?: unknown;
  readonly resumeSchema?: JsonObject;
  /** How long the suspension waits for an answer, ms. Unset waits forever. */
  readonly timeoutMs?: number;
  readonly onTimeout?: WorkflowOnTimeout;
  /** Compile-time marker for the expected resume input type. */
  readonly __resumeInput?: ResumeInput;
}

export interface WorkflowResumeRequest {
  /**
   * The pending suspension this resume answers: a node id, or `<workflowNode>/<child id>` for one inside a
   * nested run. Only that node is released; the others stay suspended. May be omitted when exactly one is pending.
   */
  readonly nodeId?: string;
  /** `"expire"` applies the suspension's `onTimeout`; it is refused while the deadline has not passed. */
  readonly decision: "approve" | "deny" | "expire";
  readonly input?: unknown;
  /** Version shown to the reviewer; required to claim a suspended checkpoint exactly once. */
  readonly expectedVersion: number;
}

export interface WorkflowResumeRecord extends WorkflowResumeRequest {
  readonly nodeId: string;
  readonly decision: "approve" | "deny";
  readonly resumedAt: string;
  /** Set when the deadline had passed: this outcome was applied, and any `input` was dropped. */
  readonly timedOut?: WorkflowOnTimeout;
}

export interface WorkflowResumeContext {
  readonly input?: unknown;
  readonly resumedAt: string;
  /** True when the step's deadline passed and `onTimeout: "pass"` continued it; there is no `input`. */
  readonly timedOut?: boolean;
}

export interface WorkflowResumeValidationInput {
  readonly value: unknown;
  readonly schema?: JsonObject;
  readonly suspension: WorkflowSuspensionDescriptor;
}

export type WorkflowResumeValidator = (input: WorkflowResumeValidationInput) => void | Promise<void>;

export type WorkflowNodeKind =
  | "agent"
  | "function"
  | "conditional"
  | "fan_out"
  | "speculate"
  | "join"
  | "workflow"
  | "loop"
  | "route"
  | "gate"
  | "human_gate";

export interface WorkflowStateUpdateOptions {
  readonly mode?: "merge" | "replace";
}

export interface WorkflowStateValidationInput {
  readonly value: JsonObject;
  readonly schema?: JsonObject;
  readonly signal?: AbortSignal;
}

export type WorkflowStateValidator = (input: WorkflowStateValidationInput) => void | Promise<void>;

export interface WorkflowStateConfig {
  readonly initial?: JsonObject;
  readonly schema?: JsonObject;
}

export interface WorkflowNodeContext {
  readonly workflowId: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly workflowInput: unknown;
  readonly upstream: Readonly<Record<string, unknown>>;
  readonly state: Readonly<JsonObject>;
  readonly stateVersion: number;
  updateState(patch: JsonObject, options?: WorkflowStateUpdateOptions): Promise<Readonly<JsonObject>>;
  readonly signal?: AbortSignal;
  readonly ownership?: OwnershipScope;
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** Present only while re-entering the node selected by an approved durable resume. */
  readonly resume?: WorkflowResumeContext;
  /**
   * Notes shared by every node, fan-out item, speculative attempt and nested run of this run. Present when the delegate
   * package provides the `scratchpad` service.
   */
  readonly scratchpad?: Scratchpad;
}

export interface WorkflowLoopNodeContext extends WorkflowNodeContext {
  /** Zero-based iteration index. */
  readonly iteration: number;
  /** Stable compensation key; includes tenantId when ownership is supplied. */
  readonly iterationId: string;
  /** Previous body output; for `until`, this is the current body output. */
  readonly previousOutput?: unknown;
}

export interface WorkflowNodeBase {
  readonly kind: WorkflowNodeKind;
  readonly retries?: number;
  /**
   * Wait between retries: `stepMs × attempt`, at most `maxMs`. Defaults 25 ms and 1,000 ms
   * (`DEFAULT_RETRY_BACKOFF_STEP_MS`, `DEFAULT_MAX_RETRY_BACKOFF_MS`).
   */
  readonly retryBackoff?: { readonly stepMs?: number; readonly maxMs?: number };
  readonly timeoutMs?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly activation?: "all" | "any";
  readonly scope?: string;
  /**
   * What `resumeWorkflow` does with this node when the process died while it ran. `"rerun"` (default
   * for every kind but `agent`) runs it again; `"resume-session"` (default for `agent`, valid only
   * there) reopens the same child session; `"fail"` fails the run with code `not_idempotent`.
   */
  readonly idempotent?: NodeIdempotency;
}

export interface WorkflowCompensationContext extends WorkflowNodeContext {
  /** Which completion of the node is undone: 0-based, more than one in a loop or a cycle. */
  readonly iteration: number;
  /** Idempotency key of this completion. A compensation repeated after a crash gets the same one. */
  readonly iterationId: string;
}

/** A node whose completed work can be undone. */
export interface WorkflowCompensable {
  /**
   * Undoes one completion, given its stored (redacted) output. Runs when the run ends `failed`, `denied` or
   * `cancelled`, newest completion first. Must be idempotent for `ctx.iterationId`. A throw is recorded and the
   * next one still runs.
   */
  compensate?(ctx: WorkflowCompensationContext, output: unknown): void | Promise<void>;
}

export type NodeIdempotency = "rerun" | "resume-session" | "fail";

/**
 * Worktree policy of an `agentNode`: `true` is `{ dispose: "keep" }`. A node whose session already holds a live worktree (a supplied
 * `session` on a back edge or a retry, or a durable resume) continues in that worktree; only a session with
 * none gets a new one, created from `base` on `branch`.
 */
export type AgentNodeWorktree =
  | boolean
  | {
      /** `"keep"` (default) leaves the worktree for the next attempt or a merge; `"dispose"` removes it after every execution. */
      readonly dispose?: "keep" | "dispose";
      /** Branch for a new worktree; default `prism/<short id>`. Checked as a git branch name (`invalid_worktree_branch`). */
      readonly branch?: string | ((ctx: WorkflowNodeContext) => string);
      /** Commit-ish a new worktree starts at; default `HEAD`. */
      readonly base?: string | ((ctx: WorkflowNodeContext) => string);
    };

/** Where an `agentNode` worktree is recorded for the merge gate. */
export interface AgentNodeWorktreeOutput {
  readonly path: string;
  readonly branch: string;
}

export interface AgentNodeDefinition extends WorkflowNodeBase, WorkflowCompensable {
  readonly kind: "agent";
  /** Any `Agent`, including a driver agent. The node uses only its public session API. */
  readonly agent: Agent;
  /** Supplies the child session; default is a new one linked to the workflow run. */
  readonly session?: (ctx: WorkflowNodeContext) => Session | Promise<Session>;
  readonly input?: (ctx: WorkflowNodeContext) => unknown | Promise<unknown>;
  readonly runOptions?: Omit<RunOptions, "signal" | "metadata">;
  /** Run in a disposable git worktree from the `workspace` service; fails closed without that service. */
  readonly worktree?: AgentNodeWorktree;
  /** Maps the child's `RunResult` to the node output; default is the final assistant text. */
  readonly output?: (result: RunResult, ctx: WorkflowNodeContext) => unknown | Promise<unknown>;
  /**
   * `false`: a driver's `profile_busy` fails the node. By default (`true`) the node releases its scheduler
   * slot, waits until another node finishes or a bounded backoff passes, and starts again; the wait is never
   * a failure and never counts as a retry. Fan-out items are paced by their fan-out node instead.
   */
  readonly profilePacing?: boolean;
  /** Longest wait between starts on a busy profile, ms. Default 2000. */
  readonly maxProfileBackoffMs?: number;
}

export interface FunctionNodeDefinition extends WorkflowNodeBase, WorkflowCompensable {
  readonly kind: "function";
  readonly execute: (ctx: WorkflowNodeContext) => unknown | Promise<unknown>;
}

export interface WorkflowLoopBodyDefinition extends Omit<FunctionNodeDefinition, "execute"> {
  readonly execute: (ctx: WorkflowLoopNodeContext) => unknown | Promise<unknown>;
}

/** `compensate` undoes one iteration. */
export interface InlineLoopNodeDefinition extends WorkflowNodeBase, WorkflowCompensable {
  readonly kind: "loop";
  readonly execute: (ctx: WorkflowLoopNodeContext) => unknown | Promise<unknown>;
  readonly body?: never;
  readonly until: (ctx: WorkflowLoopNodeContext) => boolean | Promise<boolean>;
  readonly maxIterations: number;
}

export interface NodeLoopNodeDefinition extends WorkflowNodeBase {
  readonly kind: "loop";
  readonly execute?: never;
  /** Set it on `body`. */
  readonly compensate?: never;
  /** Interior function/tool sub-step; graph edges still see one loop node. */
  readonly body: WorkflowLoopBodyDefinition;
  readonly until: (ctx: WorkflowLoopNodeContext) => boolean | Promise<boolean>;
  readonly maxIterations: number;
}

export type LoopNodeDefinition = InlineLoopNodeDefinition | NodeLoopNodeDefinition;
export type LoopNodeConfig = Omit<InlineLoopNodeDefinition, "kind"> | Omit<NodeLoopNodeDefinition, "kind">;

export interface ConditionalNodeDefinition extends WorkflowNodeBase {
  readonly kind: "conditional";
  readonly when: (ctx: WorkflowNodeContext) => boolean | Promise<boolean>;
  /** When true, only these successors remain eligible (others skipped). */
  readonly then?: readonly string[];
  /** When false, only these successors remain eligible (others skipped). */
  readonly else?: readonly string[];
}

/** A node a `fanOut` item may route to: one that runs to a value without graph edges. */
export type FanOutItemNode = AgentNodeDefinition | FunctionNodeDefinition | NestedWorkflowNodeDefinition;

/** `compensate` gets the outputs of all items. An item's own node cannot have one. */
export interface FanOutNodeDefinition extends WorkflowNodeBase, WorkflowCompensable {
  readonly kind: "fan_out";
  readonly items: (ctx: WorkflowNodeContext) => readonly unknown[] | Promise<readonly unknown[]>;
  /** Picks the node that runs one item. Called once per item, in item order, before it starts. */
  readonly route: (item: unknown, index: number, ctx: WorkflowNodeContext) => FanOutItemNode;
  /** Most items running at once; also capped by the workflow's `maxConcurrency`. */
  readonly maxConcurrency?: number;
  readonly maxFanOut?: number;
  /** Longest wait before an item that met a busy profile is tried again, ms. Default 2000. */
  readonly maxProfileBackoffMs?: number;
  /**
   * `"failFast"` (default): the first failed item stops the others and fails the node; the output is the item values.
   * `"all"`: every item runs and the output is one `FanOutItemOutcome` per item.
   */
  readonly settle?: "failFast" | "all";
  /** Further attempts of a failed item, in its own slot and with the node's `retryBackoff`. Default 0. */
  readonly itemRetries?: number;
  /** Records each finished item in the checkpoint, so a resume or a node retry runs only the rest. Default true. */
  readonly checkpointItems?: boolean;
}

/** A finished attempt, given to `check` while its worktree is still in place. */
export interface SpeculateAttempt {
  readonly index: number;
  readonly sessionId: string;
  readonly worktree: AgentNodeWorktreeOutput;
  /** The agent node's output. It is not stored; return from `check` what `select` needs. */
  readonly output: unknown;
}

export interface SpeculateCheckResult {
  readonly pass: boolean;
  readonly score?: number;
  /** Data for `select`; it is stored with the attempt and is not part of the node's output. */
  readonly output?: unknown;
}

export interface SpeculateAttemptResult extends SpeculateCheckResult {
  readonly index: number;
  /** Why an attempt failed without a verdict: its run failed or suspended, or `check` threw. */
  readonly error?: { readonly message: string; readonly code?: string | number };
  readonly worktree?: AgentNodeWorktreeOutput;
}

/** Runs one agent node several times, each in a worktree of its own; host code picks the attempt that is merged. */
export interface SpeculateNodeDefinition extends WorkflowNodeBase, WorkflowCompensable {
  readonly kind: "speculate";
  /** How often `node` runs: at least 2, at most the workflow's `maxFanOut`. */
  readonly attempts: number;
  /** An agent node with `worktree` set, without a literal branch, a `session` or `dispose: "dispose"`. */
  readonly node: AgentNodeDefinition;
  /** Runs once per finished attempt. `ctx.nodeId` is `<node>[<index>]`. A throw fails that attempt. */
  readonly check: (ctx: WorkflowNodeContext, attempt: SpeculateAttempt) => SpeculateCheckResult | Promise<SpeculateCheckResult>;
  /** Picks one attempt that passed, from all results in attempt order. Default: the first that passed. */
  readonly select?: (results: readonly SpeculateAttemptResult[]) => number | undefined | Promise<number | undefined>;
  /**
   * `true` (default) merges the chosen worktree into the branch the main tree had checked out. `false` keeps the
   * worktree and leaves the merge to a later step.
   */
  readonly merge?: boolean | { readonly into?: string; readonly message?: string };
  /** Keeps the worktrees when no attempt was chosen; the error names them. Default false. */
  readonly keepFailed?: boolean;
  /** Most attempts running at once; also capped by the workflow's `maxConcurrency`. */
  readonly maxConcurrency?: number;
  /** Longest wait before an attempt that met a busy profile is tried again, ms. Default 2000. */
  readonly maxProfileBackoffMs?: number;
}

export interface SpeculateNodeOutput {
  readonly chosen: number;
  /** The merge commit; absent with `merge: false`. */
  readonly commit?: string;
  /** Only the chosen worktree of a `merge: false` node still exists. */
  readonly attempts: readonly Omit<SpeculateAttemptResult, "output">[];
}

/** One entry of a `fanOut({ settle: "all" })` output. */
export type FanOutItemOutcome<T = unknown> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly message: string; readonly code?: string | number } };

export interface JoinNodeDefinition extends WorkflowNodeBase {
  readonly kind: "join";
  /** Upstream fan-out (or array-producing) node id; defaults to sole predecessor. */
  readonly from?: string;
  readonly reduce?: (items: readonly unknown[], ctx: WorkflowNodeContext) => unknown | Promise<unknown>;
}

/** `compensate` undoes a child run that succeeded; one that did not undoes its own steps. */
export interface NestedWorkflowNodeDefinition extends WorkflowNodeBase, WorkflowCompensable {
  readonly kind: "workflow";
  readonly workflow: WorkflowDefinition;
  readonly input?: (ctx: WorkflowNodeContext) => unknown | Promise<unknown>;
  readonly output?: (result: WorkflowRunResult, ctx: WorkflowNodeContext) => unknown | Promise<unknown>;
}

export interface RouteNodeDefinition extends WorkflowNodeBase {
  readonly kind: "route";
  readonly select: (
    ctx: WorkflowNodeContext,
  ) => readonly string[] | WorkflowSuspension<unknown> | Promise<readonly string[] | WorkflowSuspension<unknown>>;
}

export type RouteNodeConfig = Omit<RouteNodeDefinition, "kind">;

/** Result of a deterministic gate check. A failure routes to `route`, or by default to the gate's predecessor. */
export type GateCheckResult =
  | { readonly pass: true; readonly output?: unknown }
  | { readonly pass: false; readonly reason: string; readonly route?: string };

export interface GateNodeDefinition extends WorkflowNodeBase {
  readonly kind: "gate";
  /** Deterministic. The context has no model client; a throw is a failed gate (`check_threw`). */
  readonly check: (ctx: WorkflowNodeContext) => GateCheckResult | Promise<GateCheckResult>;
  /** Failure routing target when `check` does not name one. Must be a declared successor. */
  readonly onFail?: string;
  /** Bound on executions of this gate; default `DEFAULT_MAX_GATE_ITERATIONS` (64). */
  readonly maxIterations?: number;
}

/** Every `HostUi` request kind a human gate may send: not `terminal`, and never `secret`. */
export type HumanGateRequest = Exclude<import("@arnilo/prism").HostUiRequest, { kind: "terminal" | "secret" }>;

export interface HumanGateNodeDefinition extends WorkflowNodeBase {
  readonly kind: "human_gate";
  /** Sent through `host.ui` as the workflows package; `package` and `sessionId` are kernel-set. */
  readonly request: HumanGateRequest extends infer R ? (R extends unknown ? Omit<R, "package" | "sessionId"> : never) : never;
  /** Failure routing target for a dismissed or declined request; default is the predecessor. */
  readonly onFail?: string;
  readonly maxIterations?: number;
  /**
   * How long the person has to answer, ms; unset waits forever. Unlike other kinds, this is not an attempt timeout:
   * it covers the UI request, then the durable suspension, and a passed deadline applies `onTimeout`.
   */
  readonly timeoutMs?: number;
  /**
   * Default `"fail"`: a failed gate with reason `timeout`. A `{ route }` target must be a declared successor, and
   * that edge is taken only on a timeout, never on a pass.
   */
  readonly onTimeout?: WorkflowOnTimeout;
}

/** What a gate node stores as its output. */
export type GateNodeOutput =
  | { readonly pass: true; readonly output?: unknown }
  | { readonly pass: false; readonly reason: string; readonly route: readonly string[] };

export type WorkflowNodeDefinition =
  | GateNodeDefinition
  | HumanGateNodeDefinition
  | AgentNodeDefinition
  | FunctionNodeDefinition
  | LoopNodeDefinition
  | ConditionalNodeDefinition
  | FanOutNodeDefinition
  | SpeculateNodeDefinition
  | JoinNodeDefinition
  | NestedWorkflowNodeDefinition
  | RouteNodeDefinition;

export interface WorkflowLimits {
  readonly maxNodes?: number;
  readonly maxFanOut?: number;
  readonly maxConcurrency?: number;
  /**
   * Superstep cap of a cyclic (or routed) workflow; required when the graph has a cycle. `null` leaves it unbounded:
   * the host's explicit choice for a job that ends on its own condition or on abort.
   */
  readonly maxSupersteps?: number | null;
  readonly maxNodeOutputBytes?: number;
  /**
   * Maximum serialized checkpoint payload size in bytes (default 8 MiB, `DEFAULT_MAX_CHECKPOINT_BYTES`).
   * Checked against the projected checkpoint before a node is recorded as succeeded; exceeding it fails the node
   * with `ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS`.
   */
  readonly maxCheckpointBytes?: number;
  readonly maxNestedDepth?: number;
  readonly maxStateBytes?: number;
  /**
   * State versions kept: version 0 (the run's initial state) and the newest `maxStateHistory` versions. An update
   * past the window drops the oldest kept version (never version 0); replay from a dropped version fails with
   * `ERR_PRISM_WORKFLOW_STATE_EVICTED`. Default 32.
   */
  readonly maxStateHistory?: number;
  readonly maxReplayDepth?: number;
  /**
   * Newest per-execution records a cyclic workflow keeps for each non-loop node (the replay ledger). Unset keeps
   * every record; a long-lived cycle sets it so its checkpoint stays bounded. Replay reaches only kept records.
   */
  readonly maxIterationRecords?: number;
}

export interface WorkflowDefinition {
  readonly id: string;
  readonly revision: string;
  readonly nodes: Readonly<Record<string, WorkflowNodeDefinition>>;
  readonly edges: readonly (readonly [string, string])[];
  readonly limits?: WorkflowLimits;
  readonly state?: WorkflowStateConfig;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly execution?: "supersteps";
  /** By the earlier `revision` each one migrates from: lets `resumeWorkflow` continue a run of that revision. */
  readonly migrations?: Readonly<Record<string, WorkflowMigration>>;
}

/** A copy of the stored run, given to a migration. Changing it changes nothing; only the returned value counts. */
export interface WorkflowMigrationInput {
  readonly workflowId: string;
  readonly runId: string;
  readonly revision: string;
  readonly nodes: Readonly<Record<string, WorkflowNodeCheckpoint>>;
  readonly state: JsonObject;
  readonly workflowInput?: unknown;
}

export interface WorkflowMigrationOutput {
  /** The revision this migration leads to; default the definition's own. */
  readonly to?: string;
  /** Old node id to new node id; `null` drops the node. An id not named keeps its id. */
  readonly nodeMap?: Readonly<Record<string, string | null>>;
  /** Replaces the workflow state. */
  readonly state?: JsonObject;
}

/** Synchronous and side-effect free: it runs again on every resume until the migrated run is saved. */
export type WorkflowMigration = (record: WorkflowMigrationInput) => WorkflowMigrationOutput;

export interface WorkflowLoopIterationRecord {
  readonly schemaVersion: typeof WORKFLOW_LOOP_ITERATION_SCHEMA_VERSION;
  readonly iteration: number;
  /** Stable host/saga compensation key; tenant-prefixed when ownership is supplied. */
  readonly iterationId: string;
  /** True when this record satisfied `until` and terminalized the loop. */
  readonly done: boolean;
  readonly output?: unknown;
  /** State version captured before this iteration executed. */
  readonly stateVersionBefore?: number;
  /** Kept worktree from a failed `agentNode` attempt whose session is not reused on retry. */
  readonly worktree?: AgentNodeWorktreeOutput;
}

export interface WorkflowNodeCheckpoint {
  readonly nodeId: string;
  readonly status: WorkflowNodeStatus;
  readonly output?: unknown;
  readonly error?: { readonly message: string; readonly code?: string | number };
  readonly attempt?: number;
  readonly sessionId?: string;
  readonly leafId?: string;
  readonly runId?: string;
  readonly stateVersionBefore?: number;
  /** The worktree an in-flight `agentNode` runs in, so a resume rebinds it or fails with `worktree_lost`. */
  readonly worktree?: { readonly path: string; readonly branch: string };
  /** Number of completed loop body iterations (zero-based context starts at this value). */
  readonly iteration?: number;
  /** Iteration index where the current visit of a `loop` node began (defaults to 0 when omitted). */
  readonly visitStart?: number;
  /** Bounded last body output retained while a loop is running or failed. */
  readonly lastOutput?: unknown;
  /** Additive durable ledger of completed loop body iterations. */
  readonly iterations?: readonly WorkflowLoopIterationRecord[];
  /** Items or speculative attempts of an unfinished visit, sorted by index; dropped when the node succeeds. */
  readonly items?: readonly WorkflowNodeItemRecord[];
}

export interface WorkflowNodeItemRecord {
  readonly index: number;
  /** Hash of the item this record belongs to; it is reused only while the item is unchanged. */
  readonly key?: string;
  readonly status: "running" | "succeeded" | "failed";
  readonly output?: unknown;
  readonly error?: { readonly message: string; readonly code?: string | number };
  readonly sessionId?: string;
  readonly worktree?: { readonly path: string; readonly branch: string };
  /** The attempt a `speculate` node picked: a resume goes on with its merge. */
  readonly chosen?: boolean;
}

export interface WorkflowReplayLineage {
  readonly sourceRunId: string;
  readonly fromNodeId: string;
  readonly rootRunId: string;
  readonly depth: number;
  readonly createdAt: string;
}

export interface WorkflowExecutionPendingActivation {
  readonly from: readonly string[];
  readonly round: number;
}

export interface WorkflowExecutionCheckpoint {
  readonly mode: "supersteps";
  readonly superstep: number;
  readonly maxSupersteps?: number;
  readonly pending: Readonly<Record<string, WorkflowExecutionPendingActivation>>;
}

/** One completion of a node with `compensate`. */
export interface WorkflowCompletionRecord {
  readonly nodeId: string;
  readonly iteration: number;
  /** Its compensation ran, and failed when `error` is set. It never runs again. */
  readonly compensated?: true;
  readonly error?: { readonly message: string };
}

/** Present once a run started to undo its steps. Such a run never runs a node again. */
export interface WorkflowCompensationRecord {
  readonly cause: "failed" | "denied" | "cancelled";
  readonly done: boolean;
  /** The run's failure, when no node holds it. */
  readonly error?: { readonly message: string; readonly code?: string | number };
  /** Failed compensations of nested runs, as `<node>/<id>`, and nested runs that could not be ended. */
  readonly nestedFailed?: WorkflowCompensationResult["failed"];
}

export interface WorkflowCompensationResult {
  /** The completions undone, newest first: a node id, or the `iterationId` of a loop iteration. */
  readonly ran: readonly string[];
  readonly failed: readonly { readonly nodeId: string; readonly message: string }[];
}

export interface WorkflowCheckpointValue {
  readonly schemaVersion: number;
  readonly workflowId: string;
  readonly runId: string;
  readonly definitionHash: string;
  /** The definition's `revision` when this was saved; absent in checkpoints of older versions. */
  readonly revision?: string;
  readonly status: WorkflowRunStatus;
  readonly readyNodeIds: readonly string[];
  readonly completedNodeIds: readonly string[];
  readonly nodes: Readonly<Record<string, WorkflowNodeCheckpoint>>;
  readonly workflowInput?: unknown;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly redacted: boolean;
  /** @deprecated The first entry of `suspensions`; kept for hosts that read one descriptor. */
  readonly suspension?: WorkflowSuspensionDescriptor;
  /** Every pending suspension, by node id (child-qualified for a nested run), in request order. */
  readonly suspensions?: Readonly<Record<string, WorkflowSuspensionDescriptor>>;
  readonly resume?: WorkflowResumeRecord;
  readonly state?: JsonObject;
  readonly stateVersion?: number;
  readonly stateHistory?: Readonly<Record<string, JsonObject>>;
  readonly lineage?: WorkflowReplayLineage;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly execution?: WorkflowExecutionCheckpoint;
  /** Completions of nodes with `compensate`, in completion order. */
  readonly completions?: readonly WorkflowCompletionRecord[];
  readonly compensation?: WorkflowCompensationRecord;
}

export interface WorkflowCheckpointSaveInput {
  readonly workflowId: string;
  readonly runId: string;
  readonly version: number;
  readonly expectedVersion?: number;
  readonly fencingToken?: number;
  readonly ownership?: OwnershipScope;
  readonly value: WorkflowCheckpointValue;
  readonly signal?: AbortSignal;
}

export interface WorkflowCheckpointRecord {
  readonly workflowId: string;
  readonly runId: string;
  readonly version: number;
  readonly fencingToken?: number;
  readonly ownership?: OwnershipScope;
  readonly value: WorkflowCheckpointValue;
  readonly updatedAt: string;
}

export interface WorkflowCheckpointLoadInput {
  readonly workflowId: string;
  readonly runId: string;
  readonly ownership?: OwnershipScope;
  readonly signal?: AbortSignal;
}

export interface WorkflowCheckpointListInput {
  readonly workflowId?: string;
  readonly ownership?: OwnershipScope;
  readonly status?: WorkflowRunStatus | readonly WorkflowRunStatus[];
  readonly cursor?: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export interface WorkflowCheckpointListPage {
  readonly items: readonly WorkflowCheckpointRecord[];
  readonly nextCursor?: string;
}

export interface WorkflowCheckpointAdapter {
  save(input: WorkflowCheckpointSaveInput): Promise<void>;
  load(input: WorkflowCheckpointLoadInput): Promise<WorkflowCheckpointRecord | null>;
  list?(input: WorkflowCheckpointListInput): Promise<WorkflowCheckpointListPage>;
  delete?(input: WorkflowCheckpointLoadInput): Promise<boolean>;
  requestCancel?(input: WorkflowCheckpointLoadInput): Promise<void>;
  isCancelRequested?(input: WorkflowCheckpointLoadInput): Promise<boolean>;
  /** Housekeeping: a request kept by a legal hold stays, without an error, and still reads as requested. */
  clearCancelRequest?(input: WorkflowCheckpointLoadInput): Promise<void>;
}

export interface WorkflowCheckpointAdapterOptions {
  readonly maxCheckpointBytes?: number;
  readonly maxNodeOutputBytes?: number;
  /** Largest page `list({ limit })` returns. Default 500 (`DEFAULT_MAX_LIST_LIMIT`). */
  readonly maxListLimit?: number;
  readonly redactor?: SecretRedactor;
  readonly secrets?: readonly (string | undefined)[];
}

export type WorkflowEvent =
  | {
      readonly type: "workflow_started";
      readonly workflowId: string;
      readonly runId: string;
      readonly timestamp: string;
      readonly sequence: number;
    }
  | {
      readonly type: "workflow_finished";
      readonly workflowId: string;
      readonly runId: string;
      readonly status: WorkflowRunStatus;
      readonly timestamp: string;
      readonly sequence: number;
    }
  | {
      readonly type: "workflow_suspended";
      readonly workflowId: string;
      readonly runId: string;
      readonly suspension: WorkflowSuspensionDescriptor;
      readonly timestamp: string;
      readonly sequence: number;
    }
  | {
      readonly type: "workflow_resumed";
      readonly workflowId: string;
      readonly runId: string;
      readonly resume: WorkflowResumeRecord;
      /** Plan 094 Task 3: audit of the restore hooks that ran before this resume. */
      readonly restore?: import("@arnilo/prism").CheckpointRestoreAudit;
      readonly timestamp: string;
      readonly sequence: number;
    }
  | {
      readonly type: "node_started";
      readonly workflowId: string;
      readonly runId: string;
      readonly nodeId: string;
      readonly iteration?: number;
      readonly timestamp: string;
      readonly sequence: number;
    }
  | {
      readonly type: "node_finished";
      readonly workflowId: string;
      readonly runId: string;
      readonly nodeId: string;
      readonly iteration?: number;
      readonly timestamp: string;
      readonly sequence: number;
    }
  | {
      readonly type: "node_iteration_started";
      readonly workflowId: string;
      readonly runId: string;
      readonly nodeId: string;
      readonly iteration: number;
      readonly iterationId: string;
      readonly timestamp: string;
      readonly sequence: number;
    }
  | {
      readonly type: "node_iteration_finished";
      readonly workflowId: string;
      readonly runId: string;
      readonly nodeId: string;
      readonly iteration: number;
      readonly iterationId: string;
      readonly done: boolean;
      readonly output?: unknown;
      readonly timestamp: string;
      readonly sequence: number;
    }
  | {
      readonly type: "node_failed";
      readonly workflowId: string;
      readonly runId: string;
      readonly nodeId: string;
      readonly error: { readonly message: string; readonly code?: string | number };
      readonly timestamp: string;
      readonly sequence: number;
    }
  | {
      readonly type: "node_skipped";
      readonly workflowId: string;
      readonly runId: string;
      readonly nodeId: string;
      readonly reason?: string;
      readonly timestamp: string;
      readonly sequence: number;
    }
  | {
      readonly type: "checkpoint_saved";
      readonly workflowId: string;
      readonly runId: string;
      readonly version: number;
      readonly timestamp: string;
      readonly sequence: number;
    }
  | {
      readonly type: "agent_event";
      readonly workflowId: string;
      readonly runId: string;
      readonly nodeId: string;
      readonly sequence: number;
      readonly event: AgentEvent;
      readonly timestamp: string;
    }
  | {
      readonly type: "workflow_event_overflow";
      readonly workflowId: string;
      readonly runId: string;
      readonly droppedEvents: number;
      readonly maxQueuedEvents: number;
      readonly timestamp: string;
      readonly sequence: number;
    };

/** Distributive omit so emit() accepts any concrete WorkflowEvent variant without sequence. */
export type WorkflowEventInput = WorkflowEvent extends infer Event
  ? Event extends WorkflowEvent
    ? Omit<Event, "sequence"> & { readonly sequence?: number }
    : never
  : never;

export interface WorkflowEventMergeOptions {
  readonly workflowId: string;
  readonly runId: string;
  /** Parent session id stamped on stream-only notices. */
  readonly parentSessionId?: string;
  readonly maxQueuedEvents?: number;
  readonly overflow?: "close" | "drop_oldest" | "drop_newest";
  readonly subscribeOptions?: SubscribeOptions;
  readonly signal?: AbortSignal;
}

export interface WorkflowTransitionChannel {
  /** Redacted package transitions, published only after the parent log append succeeds. */
  stream(): AsyncIterable<import("./parent-session.js").WorkflowStreamEvent>;
  publish(event: import("./parent-session.js").WorkflowPackageEvent): void;
  /** Steers every active child session of `nodeId`; false when none could be steered. */
  steer(nodeId: string, input: string): boolean;
  /** Aborts every active child session. */
  abort(reason?: unknown): void;
  emit(event: WorkflowEventInput): void;
  subscribe(): AsyncIterable<WorkflowEvent>;
  observeAgentNode(input: { readonly nodeId: string; readonly session: Session }): () => void;
  close(): void;
  readonly sequence: number;
}

export interface WorkflowRunHandle {
  readonly workflowId: string;
  readonly runId: string;
  readonly status: WorkflowRunStatus;
  readonly version: number;
}

export interface WorkflowRunResult extends WorkflowRunHandle {
  readonly outputs: Readonly<Record<string, unknown>>;
  readonly state: Readonly<JsonObject>;
  /** @deprecated The first entry of `suspensions`; kept for hosts that read one descriptor. */
  readonly suspension?: WorkflowSuspensionDescriptor;
  /**
   * Every pending suspension, by node id, in request order. A suspended node blocks only its own successors,
   * so a run reaches `suspended` only when nothing else can run. A nested run's entries are `<node>/<child id>`.
   */
  readonly suspensions?: Readonly<Record<string, WorkflowSuspensionDescriptor>>;
  readonly resume?: WorkflowResumeRecord;
  readonly lineage?: WorkflowReplayLineage;
  /** On a `denied` or `cancelled` run that undid its steps. A failed run has it on the error it throws. */
  readonly compensation?: WorkflowCompensationResult;
}

/**
 * Checkpoint handed to a workflow restore hook (plan 094 Task 3). `metadata` is the checkpoint's
 * sidecar map (`WorkflowCheckpointValue.metadata`), written by the host on start/resume.
 */
export interface WorkflowCheckpointRestoreContext {
  readonly workflowId: string;
  readonly runId: string;
  readonly version: number;
  readonly status: WorkflowCheckpointValue["status"];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly checkpoint: WorkflowCheckpointRecord;
}

/** Host code restoring or compensating one external layer before a workflow resume applies. */
export type WorkflowCheckpointRestoreHook = import("./checkpoint-restore.js").CheckpointRestoreHandler<WorkflowCheckpointRestoreContext>;

export interface RunWorkflowOptions {
  readonly parent?: import("./parent-session.js").WorkflowParentSession;
  /**
   * The package API whose services (`checkpoints`, `leases`, `workspace`) a headless resume uses.
   * With it, `resumeWorkflow` defaults `checkpoints` and `leases` to the registered services.
   */
  readonly prism?: import("@arnilo/prism").PackageAPI;
  /** Claims the run for one resumer. A second claim fails with `LeaseConflictError`. */
  readonly leases?: import("./contracts.js").LeaseStore;
  /** Lease time to live; it is renewed every half, and a run looks for a cancel request as often. Default 30 s. */
  readonly leaseTtlMs?: number;
  /** Lease owner id; default a random id per resume. */
  readonly ownerId?: string;
  readonly concurrency?: number;
  readonly checkpoints?: WorkflowCheckpointAdapter;
  readonly runLedger?: RunLedger;
  readonly ownership?: OwnershipScope;
  /** Host-verified principal propagated into agent nodes without silent widening. */
  readonly principal?: Principal;
  readonly redactor?: SecretRedactor;
  /** Passed to every agent node; child agent config can only be narrowed. */
  readonly limits?: RunLimits;
  readonly signal?: AbortSignal;
  readonly transitions?: WorkflowTransitionChannel;
  readonly runId?: string;
  /** Lease fencing token supplied by a distributed coordinator. */
  readonly fencingToken?: number;
  /** Internal ownership guard used to stop writes immediately after lease loss. */
  readonly checkpointGuard?: () => boolean;
  /** Required when resuming a suspended run. */
  readonly resume?: WorkflowResumeRequest;
  /** Host-selected validator; required when a suspension declares resumeSchema. */
  readonly validateResume?: WorkflowResumeValidator;
  /** Host-selected validator; required when the workflow declares a state schema. */
  readonly validateState?: WorkflowStateValidator;
  readonly initialState?: JsonObject;
  /** Internal nesting cursor; hosts normally leave this unset. */
  readonly nestedDepth?: number;
  /** Internal inherited nesting ceiling; hosts normally leave this unset. */
  readonly nestedDepthLimit?: number;
  /** Internal: the top-level run's scratchpad, which its nested runs share. */
  readonly scratchpadScope?: string;
  readonly failurePolicy?: "fail-fast";
  readonly metadata?: Readonly<Record<string, unknown>>;
  /**
   * Plan 094 Task 3: external-state restore hooks, run once per resume (including crash
   * recovery) before the scheduler touches the checkpoint. The first failing or timing-out hook
   * throws `CheckpointRestoreError`; nothing is written and the checkpoint stays resumable.
   * Plan 109 Task 2: an entry may be `{ id?, restore, compensate? }`, and on failure the applied
   * layers are compensated in reverse order (best-effort) before the throw.
   */
  readonly restoreHooks?: readonly WorkflowCheckpointRestoreHook[];
  /** Per-hook restore ceiling in ms; defaults to `DEFAULT_CHECKPOINT_RESTORE_TIMEOUT_MS`. */
  readonly restoreHookTimeoutMs?: number;
  /** The clock (epoch ms) that sets and checks suspension deadlines, nested runs included. Default `Date.now`. */
  readonly now?: () => number;
}
