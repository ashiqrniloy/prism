import type { WorkflowCompensationResult } from "./types.js";

export class WorkflowDefinitionError extends Error {
  readonly code = "ERR_PRISM_WORKFLOW_DEFINITION";
  constructor(message: string) {
    super(message);
    this.name = "WorkflowDefinitionError";
  }
}

export class WorkflowRuntimeError extends Error {
  readonly code: string | number;
  /** Which completed steps were undone, when the run that failed had steps with `compensate`. */
  declare readonly compensation?: WorkflowCompensationResult;
  constructor(message: string, code: string | number = "ERR_PRISM_WORKFLOW_RUNTIME") {
    super(message);
    this.name = "WorkflowRuntimeError";
    this.code = code;
  }
}

export class WorkflowLoopLimitError extends WorkflowRuntimeError {
  readonly nodeId: string;
  readonly iterations: number;
  readonly lastOutput: unknown;

  constructor(nodeId: string, iterations: number, lastOutput: unknown) {
    super(`Loop node "${nodeId}" exceeded maxIterations (${iterations})`, "ERR_PRISM_WORKFLOW_LOOP_LIMIT");
    this.name = "WorkflowLoopLimitError";
    this.nodeId = nodeId;
    this.iterations = iterations;
    this.lastOutput = lastOutput;
  }
}

export class WorkflowSuperstepLimitError extends WorkflowRuntimeError {
  readonly supersteps: number;
  readonly maxSupersteps: number;

  constructor(supersteps: number, maxSupersteps: number) {
    super(`Workflow exceeded maxSupersteps (${supersteps} >= ${maxSupersteps})`, "ERR_PRISM_WORKFLOW_SUPERSTEP_LIMIT");
    this.name = "WorkflowSuperstepLimitError";
    this.supersteps = supersteps;
    this.maxSupersteps = maxSupersteps;
  }
}

export class WorkflowCheckpointError extends Error {
  readonly code: string;
  constructor(message: string, code = "ERR_PRISM_WORKFLOW_CHECKPOINT") {
    super(message);
    this.code = code;
    this.name = "WorkflowCheckpointError";
  }
}

export class WorkflowAbortError extends Error {
  readonly code = "ERR_PRISM_WORKFLOW_ABORTED";
  constructor(message = "Workflow aborted") {
    super(message);
    this.name = "WorkflowAbortError";
  }
}

export const WORKFLOW_CANCELLED_CODE = "ERR_PRISM_WORKFLOW_CANCELLED";

/** The `ctx.signal` reason of a node whose run `cancelWorkflow` ended. The run itself returns status `cancelled`. */
export class WorkflowCancelledError extends WorkflowRuntimeError {
  constructor(message = "Workflow cancelled") {
    super(message, WORKFLOW_CANCELLED_CODE);
    this.name = "WorkflowCancelledError";
  }
}

export const WORKFLOW_SIBLING_FAILED_CODE = "ERR_PRISM_WORKFLOW_SIBLING_FAILED";
export const WORKFLOW_NODE_TIMEOUT_CODE = "ERR_PRISM_WORKFLOW_NODE_TIMEOUT";

export function siblingFailedError(source: string): WorkflowRuntimeError {
  return new WorkflowRuntimeError(`sibling failed: ${source}`, WORKFLOW_SIBLING_FAILED_CODE);
}

export function nodeTimeoutError(nodeId: string, timeoutMs: number): WorkflowRuntimeError {
  return new WorkflowRuntimeError(`node ${nodeId} timed out after ${timeoutMs} ms`, WORKFLOW_NODE_TIMEOUT_CODE);
}

export const WORKFLOW_SUSPEND_TIMEOUT_CODE = "ERR_PRISM_WORKFLOW_SUSPEND_TIMEOUT";

export function suspendTimeoutError(nodeId: string): WorkflowRuntimeError {
  return new WorkflowRuntimeError(`Suspension "${nodeId}" passed its deadline without an answer`, WORKFLOW_SUSPEND_TIMEOUT_CODE);
}

export function isSiblingFailedError(error: unknown): error is WorkflowRuntimeError {
  return error instanceof WorkflowRuntimeError && error.code === WORKFLOW_SIBLING_FAILED_CODE;
}
