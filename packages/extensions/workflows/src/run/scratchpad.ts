/** The run's scratchpad: one scope of the `scratchpad` service, shared by its nodes, items, attempts and nested runs. */
import type { Session } from "@arnilo/prism";
import { errorMessage, ignore } from "@arnilo/prism/util";
import type { ScratchpadService } from "@arnilo/prism-extensions/delegate";
import type { RunWorkflowOptions, WorkflowNodeContext } from "../types.js";
import type { SchedulerState } from "./main.js";

/** Looked up at each use: `agent.reload()` replaces the service. */
const hostOf = (options: RunWorkflowOptions) => options.parent?.prism ?? options.prism;
const serviceOf = (options: RunWorkflowOptions) => hostOf(options)?.services.consume<ScratchpadService>("scratchpad");

/** Sets the scope every node and nested run of a top-level run uses. The owner is part of it: run ids are the host's to choose. */
export function withScratchpadScope(run: Pick<SchedulerState, "workflow" | "runId">, options: RunWorkflowOptions): RunWorkflowOptions {
  if (options.scratchpadScope !== undefined) return options;
  const { tenantId, accountId, userId } = options.ownership ?? {};
  const parts = [tenantId, accountId, userId, run.workflow.id, run.runId];
  return { ...options, scratchpadScope: `workflow:${parts.map((part) => encodeURIComponent(part ?? "")).join("/")}` };
}

export function runScratchpad(options: RunWorkflowOptions): Pick<WorkflowNodeContext, "scratchpad"> {
  const { scratchpadScope } = options;
  const service = scratchpadScope === undefined ? undefined : serviceOf(options);
  return service && scratchpadScope !== undefined ? { scratchpad: service.scope(scratchpadScope) } : {};
}

/** Gives the `scratchpad` tool of an agent node's session the run's scope. Returns the unbind function. */
export function bindScratchpad(session: Session, options: RunWorkflowOptions): (() => void) | undefined {
  if (options.scratchpadScope === undefined) return undefined;
  return serviceOf(options)?.bind({ id: session.id, ownership: options.ownership }, options.scratchpadScope);
}

/** Reads back what the run saved when it was suspended. */
export async function restoreScratchpad(state: SchedulerState, options: RunWorkflowOptions): Promise<void> {
  if (options.nestedDepth || options.scratchpadScope === undefined) return;
  const restoring = serviceOf(options)?.restore(options.scratchpadScope, { ownership: options.ownership });
  // A run that only ends must end without its notes too.
  await (state.status === "running" ? restoring : restoring?.catch(ignore("the notes are not needed to run a node")));
}

/** The end of a top-level run in this process: a suspended one keeps and saves its scratchpad, any other drops it. */
export async function settleScratchpad(state: SchedulerState, options: RunWorkflowOptions): Promise<void> {
  const { scratchpadScope, ownership, redactor } = options;
  if (options.nestedDepth || scratchpadScope === undefined) return;
  const service = serviceOf(options);
  if (state.status !== "suspended") return dropScratchpad(state, options);
  // The run is already stored as suspended, so a failure here must not look like a failed run.
  await service?.save(scratchpadScope, { ownership, redactor }).catch((error: unknown) => {
    const reason = redactor?.redact(errorMessage(error)) ?? errorMessage(error);
    hostOf(options)?.status.note("warn", `The scratchpad of suspended workflow run ${state.runId} was not saved: ${reason}`);
  });
}

/** Drops the scratchpad of a top-level run that has ended, also when it ended before `runSchedulerShell`. */
export async function dropScratchpad(run: Pick<SchedulerState, "workflow" | "runId">, options: RunWorkflowOptions): Promise<void> {
  const { nestedDepth, ownership, scratchpadScope } = withScratchpadScope(run, options);
  if (nestedDepth || scratchpadScope === undefined) return;
  await serviceOf(options)?.drop(scratchpadScope, { ownership }).catch(ignore("the run has ended; a record that stays is not read again"));
}
