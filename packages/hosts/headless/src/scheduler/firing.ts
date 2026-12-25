import type { JsonObject, RunResultStatus } from "@arnilo/prism";
import { HeadlessError } from "../errors.js";
import type { SchedulerFiring, SchedulerTarget } from "./state.js";

/** Statuses a command may report; anything else is a completed call, and a defect is a failure. */
const COMMAND_STATUSES: readonly string[] = ["completed", "stopped", "suspended", "failed", "aborted", "succeeded", "denied", "cancelled"];

/**
 * A command reports its own outcome in the result: a `status` from the run vocabulary or `ok: false`.
 * The result itself is never persisted (it can hold note ids or text), only the status.
 */
function commandStatus(result: unknown): SchedulerFiring["status"] {
  if (result === null || typeof result !== "object" || Array.isArray(result)) return "completed";
  const value = (result as { status?: unknown; ok?: unknown }).status;
  if (typeof value === "string" && COMMAND_STATUSES.includes(value)) return value as RunResultStatus;
  return (result as { ok?: unknown }).ok === false ? "failed" : "completed";
}

function drainAborted(signal: AbortSignal | undefined): Error | undefined {
  if (signal?.aborted !== true) return undefined;
  const reason = signal.reason;
  return reason instanceof Error && (reason as { code?: unknown }).code === "host_draining" ? reason : undefined;
}

export async function runFiring(
  target: SchedulerTarget,
  input: string | JsonObject,
  parentId: string,
  firingId: string,
  /** Receives the error behind a `failed` firing; it is reported, never persisted. */
  failed: (error: unknown) => void = () => {},
  /** Optional scheduler lifecycle abort signal; a drain aborts the target run with `host_draining`. */
  signal?: AbortSignal,
): Promise<SchedulerFiring> {
  const base = { firingId };
  let session: Awaited<ReturnType<SchedulerTarget["agent"]["session"]>> | undefined;
  try {
    // Opened inside the `try`: an open that throws is a failed firing, not a scheduler failure.
    session = await target.agent.session(
      target.kind === "agent" ? { parent: { sessionId: parentId, agentId: target.agent.id } } : { id: parentId },
    );
    if (target.kind === "agent") {
      const runSignal =
        signal === undefined
          ? target.runOptions?.signal
          : target.runOptions?.signal === undefined
            ? signal
            : AbortSignal.any([target.runOptions.signal, signal]);
      const result = await session.run(input as string, {
        ...target.runOptions,
        ...(runSignal === undefined ? {} : { signal: runSignal }),
      });
      const draining = drainAborted(signal);
      if (draining !== undefined) {
        failed(draining);
        return { ...base, sessionId: session.id, status: "failed", reason: "host_draining" };
      }
      return { ...base, sessionId: session.id, status: result.status };
    }
    if (target.kind === "command") {
      // No model call: the command runs on the schedule session, which is already durable.
      const result = await target.agent.commands.run(target.command, input as JsonObject, { session });
      const draining = drainAborted(signal);
      if (draining !== undefined) {
        failed(draining);
        return { ...base, sessionId: session.id, status: "failed", reason: "host_draining" };
      }
      return { ...base, sessionId: session.id, status: commandStatus(result) };
    }
    const result = (await target.agent.commands.run(target.command, input as JsonObject, { session })) as {
      workflowRunId?: unknown;
      status?: unknown;
    };
    const draining = drainAborted(signal);
    if (draining !== undefined) {
      failed(draining);
      return { ...base, sessionId: session.id, status: "failed", reason: "host_draining" };
    }
    if (
      !result ||
      typeof result.workflowRunId !== "string" ||
      !result.workflowRunId ||
      !["succeeded", "failed", "aborted", "suspended", "denied", "cancelled"].includes(result.status as string)
    )
      throw new HeadlessError("invalid_workflow_result");
    return { ...base, workflowRunId: result.workflowRunId, status: result.status as SchedulerFiring["status"] };
  } catch (error) {
    const draining = drainAborted(signal);
    const reported = draining ?? error;
    failed(reported);
    // Persist status only; arbitrary target errors can contain secrets or input values.
    return {
      ...base,
      ...(session && (target.kind === "agent" || target.kind === "command") ? { sessionId: session.id } : {}),
      status: "failed",
      ...(draining === undefined ? {} : { reason: "host_draining" }),
    };
  } finally {
    await session?.close();
  }
}
