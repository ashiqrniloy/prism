/**
 * `@arnilo/prism-extensions/workflows` — typed graph workflows (DAG and cyclic) that orchestrate any set of
 * `Agent`s from outside their sessions (roadmap §2.12.13).
 *
 * ```ts
 * import workflows, { defineWorkflow, functionNode, routeNode, runWorkflow } from "@arnilo/prism-extensions/workflows";
 * const wf = defineWorkflow({ id: "triage", revision: "1", nodes: {
 *   classify: functionNode({ execute: (ctx) => classify(ctx.input) }),
 *   route: routeNode({ routes: { bug: "fix", other: "done" }, select: (ctx) => ctx.outputs.classify.kind }),
 * }, edges: [["classify", "route"]] });
 * const result = await runWorkflow(wf, { text: "…" });
 * ```
 */

import { definePackage, type PackageAPI } from "@arnilo/prism";
import manifest from "../../package.json" with { type: "json" };
import { CHECKPOINTS_SERVICE, createWorkflowRuntime, WORKFLOWS_SERVICE } from "./services.js";
import { createWorkflowTargets, WORKFLOW_TARGETS_SERVICE } from "./targets.js";

export type {
  CheckpointRestoreCompensation,
  CheckpointRestoreHandler,
  CheckpointRestoreHook,
  RunCheckpointRestoreHooksOptions,
} from "./checkpoint-restore.js";
export {
  CheckpointRestoreError,
  DEFAULT_CHECKPOINT_RESTORE_TIMEOUT_MS,
  runCheckpointRestoreHooks,
} from "./checkpoint-restore.js";
export {
  createMemoryWorkflowCheckpoints,
  createWorkflowCheckpoints,
  type GenericWorkflowCheckpointOptions,
  redactCheckpointOutputs,
} from "./checkpoints.js";
export { type WorkflowCommandOptions, type WorkflowCommandResult, workflowCommand } from "./command.js";
export type {
  CheckpointKey,
  CheckpointQuery,
  CheckpointRecord,
  CheckpointSaveInput,
  CheckpointStore,
  LeaseAcquireInput,
  LeaseClaimInput,
  LeaseKey,
  LeaseRecord,
  LeaseStore,
  OwnershipScope,
  PersistencePage,
  PersistenceQuery,
} from "./contracts.js";
export type { DefineWorkflowInput } from "./define.js";
export { buildGraph, defineWorkflow } from "./define.js";
export {
  WorkflowAbortError,
  WorkflowCancelledError,
  WorkflowCheckpointError,
  WorkflowDefinitionError,
  WorkflowLoopLimitError,
  WorkflowRuntimeError,
  WorkflowSuperstepLimitError,
} from "./errors.js";
export type {
  EventMultiplexer,
  EventMultiplexerOptions,
  EventOverflowInfo,
  EventOverflowPolicy,
} from "./event-multiplexer.js";
export {
  createEventMultiplexer,
  EVENT_MULTIPLEXER_SINGLE_CONSUMER_CODE,
  EventMultiplexerError,
} from "./event-multiplexer.js";
export { createWorkflowTransitionChannel } from "./events.js";
export {
  collectWorkflowGraphs,
  createWorkflowGraphRunFolder,
  projectWorkflowGraphRun,
  serializeWorkflowGraph,
  type WorkflowGraphEdge,
  type WorkflowGraphNode,
  type WorkflowGraphNodeRunState,
  type WorkflowGraphRunFolder,
  type WorkflowGraphRunNode,
  type WorkflowGraphRunView,
  type WorkflowGraphView,
  type WorkflowRunTimelineSource,
} from "./graph.js";
export {
  DEFAULT_MAX_EXPORT_NODES,
  type DotExportOptions,
  type MermaidExportOptions,
  workflowGraphToDot,
  workflowGraphToMermaid,
} from "./graph-export.js";
export {
  type ExpiredHumanStep,
  type ExpireHumanStepsInput,
  type ExpireHumanStepsResult,
  expireHumanSteps,
  type HumanStepQuery,
  listPendingHumanSteps,
  type PendingHumanStep,
  type PendingHumanStepPage,
  type SkippedHumanStep,
} from "./human-steps.js";
export {
  AGENT_JOB_EVENTS,
  AGENT_JOB_WORKFLOW_ID,
  type AgentJobResult,
  type AgentJobRunSummary,
  type AgentJobSpec,
  type AgentJobState,
  type AgentJobStatus,
  type AgentJobStopReason,
  type AgentJobUsage,
  type AgentJobView,
  DEFAULT_JOB_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_JOB_MAX_IDENTICAL_OUTCOMES,
  DEFAULT_JOB_MAX_RUNS,
  DEFAULT_JOB_RETRY_BASE_MS,
  DEFAULT_JOB_RETRY_MAX_MS,
  type ResumeAgentJobOptions,
  resumeAgentJob,
  runAgentJob,
} from "./job.js";
export {
  DEFAULT_EVENT_BUFFER,
  DEFAULT_LIST_PAGE_SIZE,
  DEFAULT_MAX_CHECKPOINT_BYTES,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MAX_FAN_OUT,
  DEFAULT_MAX_GATE_ITERATIONS,
  DEFAULT_MAX_LIST_LIMIT,
  DEFAULT_MAX_NESTED_DEPTH,
  DEFAULT_MAX_NODE_OUTPUT_BYTES,
  DEFAULT_MAX_NODES,
  DEFAULT_MAX_REPLAY_DEPTH,
  DEFAULT_MAX_RETRY_BACKOFF_MS,
  DEFAULT_MAX_STATE_BYTES,
  DEFAULT_MAX_STATE_HISTORY,
  DEFAULT_RETRY_BACKOFF_STEP_MS,
  WORKFLOW_CHECKPOINT_SCHEMA_VERSION,
  WORKFLOW_LOOP_ITERATION_SCHEMA_VERSION,
} from "./limits.js";
export {
  DEFAULT_MAX_TOOL_ROUNDS,
  type LoopAgentStepConfig,
  loopAgentNode,
  type WorkflowLoopOptions,
  workflowLoop,
  workflowLoopStrategy,
} from "./loop.js";
export {
  CHECKPOINT_CONFLICT_CODE,
  CheckpointConflictError,
  createMemoryCheckpointStore,
  type MemoryCheckpointStoreOptions,
} from "./memory-checkpoints.js";
export { createMemoryLeaseStore, LEASE_CONFLICT_CODE, LeaseConflictError } from "./memory-leases.js";
export {
  agentNode,
  conditionalNode,
  fanOut,
  functionNode,
  gateNode,
  humanGate,
  joinNode,
  loopNode,
  routeNode,
  speculate,
  workflowNode,
} from "./nodes.js";
export {
  type StartWorkflowOptions,
  startWorkflow,
  WORKFLOW_EVENTS,
  type WorkflowPackageEvent,
  type WorkflowParentSession,
  type WorkflowRun,
  type WorkflowStreamEvent,
} from "./parent-session.js";
export {
  type ReplayWorkflowInput,
  type ReplayWorkflowOptions,
  replayWorkflow,
} from "./replay.js";
export { type CancelWorkflowInput, type CancelWorkflowResult, cancelWorkflow } from "./run/cancel.js";
export { resolveMaxFanOut, resumeWorkflow, runWorkflow, suspend } from "./run.js";
export {
  createScopedContext,
  createScopedState,
  type ScopedSubgraphConfig,
  type ScopedWorkflowNodeContext,
  scopedSubgraphNode,
  validateScopeKey,
  withNodeScope,
} from "./scoped.js";
export {
  CHECKPOINTS_SERVICE,
  createWorkflowRuntime,
  LEASES_SERVICE,
  WORKFLOWS_SERVICE,
  type WorkflowRuntime,
} from "./services.js";
export {
  createWorkflowTargets,
  WORKFLOW_TARGETS_SERVICE,
  type WorkflowJobTarget,
  type WorkflowTarget,
  type WorkflowTargetCall,
  type WorkflowTargetOptions,
  type WorkflowTargets,
} from "./targets.js";
export type {
  AgentNodeDefinition,
  AgentNodeWorktree,
  AgentNodeWorktreeOutput,
  ConditionalNodeDefinition,
  FanOutItemNode,
  FanOutItemOutcome,
  FanOutNodeDefinition,
  FunctionNodeDefinition,
  GateCheckResult,
  GateNodeDefinition,
  GateNodeOutput,
  HumanGateNodeDefinition,
  HumanGateRequest,
  JoinNodeDefinition,
  LoopNodeConfig,
  LoopNodeDefinition,
  NestedWorkflowNodeDefinition,
  NodeIdempotency,
  RouteNodeConfig,
  RouteNodeDefinition,
  RunWorkflowOptions,
  SpeculateAttempt,
  SpeculateAttemptResult,
  SpeculateCheckResult,
  SpeculateNodeDefinition,
  SpeculateNodeOutput,
  WorkflowCheckpointAdapter,
  WorkflowCheckpointAdapterOptions,
  WorkflowCheckpointListInput,
  WorkflowCheckpointListPage,
  WorkflowCheckpointLoadInput,
  WorkflowCheckpointRecord,
  WorkflowCheckpointSaveInput,
  WorkflowCheckpointValue,
  WorkflowCompensable,
  WorkflowCompensationContext,
  WorkflowCompensationRecord,
  WorkflowCompensationResult,
  WorkflowCompletionRecord,
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowEventInput,
  WorkflowEventMergeOptions,
  WorkflowExecutionCheckpoint,
  WorkflowExecutionPendingActivation,
  WorkflowLimits,
  WorkflowLoopBodyDefinition,
  WorkflowLoopIterationRecord,
  WorkflowLoopNodeContext,
  WorkflowMigration,
  WorkflowMigrationInput,
  WorkflowMigrationOutput,
  WorkflowNodeBase,
  WorkflowNodeCheckpoint,
  WorkflowNodeContext,
  WorkflowNodeDefinition,
  WorkflowNodeItemRecord,
  WorkflowNodeKind,
  WorkflowNodeStatus,
  WorkflowOnTimeout,
  WorkflowReplayLineage,
  WorkflowResumeContext,
  WorkflowResumeRecord,
  WorkflowResumeRequest,
  WorkflowResumeValidationInput,
  WorkflowResumeValidator,
  WorkflowRunHandle,
  WorkflowRunResult,
  WorkflowRunStatus,
  WorkflowStateConfig,
  WorkflowStateUpdateOptions,
  WorkflowStateValidationInput,
  WorkflowStateValidator,
  WorkflowSuspension,
  WorkflowSuspensionDescriptor,
  WorkflowTransitionChannel,
} from "./types.js";

const PACKAGE = "@arnilo/prism-extensions/workflows";

function setup(prism: PackageAPI): void {
  prism.services.provide(WORKFLOWS_SERVICE, createWorkflowRuntime(prism));
  prism.services.provide(WORKFLOW_TARGETS_SERVICE, createWorkflowTargets(prism));
  if (prism.services.consume(CHECKPOINTS_SERVICE) === undefined) {
    prism.status.note("info", "no checkpoints service; workflow runs are not durable across processes");
  }
}

/** The package definition. Test seam so a host can register it under its own name. */
export function createWorkflowPackageDefinition() {
  return definePackage({
    name: PACKAGE,
    version: manifest.version,
    description:
      "Typed graph workflows (DAG and cyclic) that orchestrate any set of agents from outside their sessions: checkpoints, suspend/resume, replay, graph export.",
    capabilities: ["session-state", "host-ui"],
    requires: { api: 3 },
    setup,
  });
}

export default createWorkflowPackageDefinition();

export const packageName = PACKAGE;
