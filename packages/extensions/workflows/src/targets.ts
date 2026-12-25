import type { JsonValue, OwnershipScope, PackageAPI } from "@arnilo/prism";
import { WorkflowRuntimeError } from "./errors.js";
import { runWorkflow } from "./run.js";
import type { WorkflowDefinition } from "./types.js";

/** The workflows and jobs a host lets other packages start by name. */
export const WORKFLOW_TARGETS_SERVICE = "workflows.targets";

export type WorkflowTarget = { readonly workflow: string } | { readonly job: string };

export interface WorkflowTargetCall {
  /** The run id of the workflow, or the job id; choose a new one for each start. */
  readonly runId: string;
  readonly input?: JsonValue;
  readonly signal: AbortSignal;
}

/** Host code that starts one job, usually `runAgentJob` with a session of its own, and resolves when it ends. */
export type WorkflowJobTarget = (call: WorkflowTargetCall) => Promise<{ readonly status: string }>;

export interface WorkflowTargetOptions {
  /** The owner every run of this target is saved under. */
  readonly ownership?: OwnershipScope;
}

export interface WorkflowTargets {
  /** A function is called at each start, so it can use agents created after setup. A taken name throws. */
  registerWorkflow(name: string, definition: WorkflowDefinition | (() => WorkflowDefinition), options?: WorkflowTargetOptions): () => void;
  /** A taken name throws. */
  registerJob(name: string, start: WorkflowJobTarget, options?: WorkflowTargetOptions): () => void;
  /** The target's options, or `undefined` when nothing is registered under that name. */
  get(target: WorkflowTarget): WorkflowTargetOptions | undefined;
  /** Starts the target and resolves when it ends or suspends. A failed or aborted workflow rejects, as `runWorkflow` does. */
  start(target: WorkflowTarget, call: WorkflowTargetCall): Promise<{ readonly status: string }>;
}

interface Entry {
  readonly options: WorkflowTargetOptions;
  readonly start: WorkflowJobTarget;
}

/** One registry per agent. Workflows run with `prism`, so they use the agent's `checkpoints` service. */
export function createWorkflowTargets(prism: PackageAPI): WorkflowTargets {
  const entries = new Map<string, Entry>();

  function register(target: WorkflowTarget, start: WorkflowJobTarget, options: WorkflowTargetOptions = {}): () => void {
    const key = targetKey(target);
    if (entries.has(key)) throw targetError(`Workflow target ${key} is already registered`);
    const { ownership } = options;
    const entry: Entry = { options: ownership ? { ownership: { ...ownership } } : {}, start };
    entries.set(key, entry);
    return () => {
      if (entries.get(key) === entry) entries.delete(key);
    };
  }

  return {
    registerWorkflow(name, definition, options) {
      const start: WorkflowJobTarget = async ({ runId, input, signal }) => {
        const workflow = typeof definition === "function" ? definition() : definition;
        const { status } = await runWorkflow(workflow, input, { prism, runId, signal, ownership: options?.ownership });
        return { status };
      };
      return register({ workflow: name }, start, options);
    },
    registerJob: (name, start, options) => register({ job: name }, start, options),
    get: (target) => entries.get(targetKey(target))?.options,
    async start(target, call) {
      const key = targetKey(target);
      const entry = entries.get(key);
      if (!entry) throw targetError(`No workflow target ${key} is registered`);
      return entry.start(call);
    },
  };
}

function targetKey(target: WorkflowTarget): string {
  const [kind, name] = "workflow" in target ? ["workflow", target.workflow] : ["job", target.job];
  if (typeof name !== "string" || name.length === 0) throw targetError(`A workflow target needs a ${kind} name`);
  return `${kind}:${name}`;
}

function targetError(message: string): WorkflowRuntimeError {
  return new WorkflowRuntimeError(message, "ERR_PRISM_WORKFLOW_TARGET");
}
