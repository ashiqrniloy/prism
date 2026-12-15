import type { Message, ToolCallContent, ToolResult } from "../contracts.js";
import { toToolResultMessage } from "../input.js";
import { errorToErrorInfo } from "../redaction.js";

/** Internal dispatch seam used by {@link RunController.executeTools}. */
export interface ToolDispatchContext {
  readonly signal: AbortSignal;
  readonly toolConcurrency: number;
  chargeToolRound?(calls: readonly ToolCallContent[]): void | Promise<void>;
  dispatchToolCall(call: ToolCallContent): Promise<ToolResult>;
  isToolCallExclusive?(call: ToolCallContent): boolean;
  /** Persist one transcript row. The caller owns history insertion. */
  appendMessage(message: Message): Promise<void>;
  /** Called once for each synthetic result the seam writes, so the caller can emit its `tool.completed`. */
  settled?(result: ToolResult): void;
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Agent run aborted");
}

/** The abort codes that end a run for good: `dispose()` (plan 177 Task 5) and `session.close()` (plan 255 Task 4). */
export type TerminalAbortCode = "agent_disposed" | "session_closed";

/**
 * The terminal-abort code of an aborted signal, else `undefined`. One predicate drives the per-call deny here and
 * in `RunController`; the run keeps whichever reason came first (`AbortController` keeps the first reason).
 */
export function terminalAbortCode(signal: AbortSignal): TerminalAbortCode | undefined {
  if (!signal.aborted) return undefined;
  const code = (signal.reason as { code?: unknown } | null | undefined)?.code;
  return code === "agent_disposed" || code === "session_closed" ? code : undefined;
}

/** Calls the host must dispatch. Provider-hosted calls were executed server-side. */
export function dispatchableToolCalls(calls: readonly ToolCallContent[]): readonly ToolCallContent[] {
  return calls.filter((call) => call.authority !== "provider-hosted");
}

/** Dispatch tool calls with bounded concurrency; append transcript rows in call order. */
export async function dispatchToolCallsInOrder(
  calls: readonly ToolCallContent[],
  ctx: ToolDispatchContext,
): Promise<readonly ToolResult[]> {
  if (calls.length === 0) return [];
  try {
    await ctx.chargeToolRound?.(calls);
  } catch (error) {
    // The round charge runs before any call: nothing was dispatched, so every call is answered.
    await settleUnanswered(calls, 0, undefined, ctx, []);
    throw error;
  }
  const concurrency = calls.some((call) => ctx.isToolCallExclusive?.(call)) ? 1 : Math.max(1, Math.min(ctx.toolConcurrency, calls.length));
  if (concurrency === 1) {
    const serial: ToolResult[] = [];
    // `answered` calls have a result persisted; `running` is the call whose dispatch is in flight.
    let answered = 0;
    let running = -1;
    try {
      for (const call of calls) {
        // A terminal abort (dispose or close) is answered per call (plan 177 Task 5, plan 255 Task 4), not thrown.
        if (terminalAbortCode(ctx.signal) === undefined) throwIfAborted(ctx.signal);
        running = answered;
        const result = await ctx.dispatchToolCall(call);
        running = -1;
        serial.push(result);
        await appendToolResultMessage(result, ctx);
        answered += 1;
      }
      return serial;
    } catch (error) {
      // The call at `answered` ran when its result is already in `serial`: only its append failed.
      const ran = serial.length > answered ? serial[answered] : undefined;
      if (ran) await settleRanCall(ran, ctx);
      const from = ran ? answered + 1 : answered;
      await settleUnanswered(calls, from, running === answered ? error : undefined, ctx, serial);
      throw error;
    }
  }

  const results: (ToolResult | undefined)[] = new Array(calls.length);
  // Each call's own throw, by index: a stopped round tells each call what happened to it, not to the first failure.
  const errors = new Map<number, unknown>();
  const returned: ToolResult[] = [];
  let nextIndex = 0;
  let stopped = false;
  let firstFailure: unknown;
  const recordFailure = (error: unknown, index: number): void => {
    if (index >= 0) errors.set(index, error);
    if (stopped) return;
    stopped = true;
    firstFailure = error;
  };
  const workers = Array.from({ length: concurrency }, async () => {
    for (;;) {
      if (stopped) return;
      let index = -1;
      try {
        // A terminal abort (dispose or close) is answered per call, as on the serial path: the dispatch runs and
        // the kernel's terminal-abort deny answers it.
        if (terminalAbortCode(ctx.signal) === undefined) throwIfAborted(ctx.signal);
        index = nextIndex;
        nextIndex += 1;
        if (index >= calls.length) return;
        results[index] = await ctx.dispatchToolCall(calls[index]!);
      } catch (error) {
        recordFailure(error, index < calls.length ? index : -1);
        return;
      }
    }
  });
  await Promise.allSettled(workers);
  // Persist before rethrowing: a stopped batch must not leave the branch with `tool_call`
  // ids that never got a `tool_result` (providers reject that history on the next turn).
  let appendFailure: unknown;
  for (let index = 0; index < calls.length; index += 1) {
    const result = results[index];
    if (result) {
      returned.push(result);
      try {
        await appendToolResultMessage(result, ctx);
      } catch (error) {
        // The call ran: keep its outcome, answer the rest, then rethrow the store's error.
        appendFailure ??= error;
        await settleRanCall(result, ctx);
      }
      continue;
    }
    // A call with no result either threw (its own error) or never started (`tool_call_not_dispatched`).
    const call = calls[index];
    if (call !== undefined) await settleOneUnanswered(call, errors.get(index), ctx, returned);
  }
  if (stopped) throw firstFailure;
  if (appendFailure !== undefined) throw appendFailure;
  return returned;
}

/**
 * A call that ran but whose result row failed to append: retry the real result once, else write an
 * outcome-unknown row. Never `tool_call_not_dispatched`, which would tell the model a call that ran never
 * did. Best-effort and never throws; no extra `tool.completed`, because the real one was already emitted.
 */
async function settleRanCall(result: ToolResult, ctx: ToolDispatchContext): Promise<void> {
  try {
    await appendToolResultMessage(result, ctx);
    return;
  } catch {
    // Fall through to the outcome-unknown row.
  }
  try {
    await appendToolResultMessage(outcomeUnknownSynthetic(result), ctx);
  } catch {
    // A failing store cannot be repaired here; the read-time repair covers the branch.
  }
}

/** The row for a call that ran but whose result could not be recorded (`tool_call_outcome_unknown`). */
function outcomeUnknownSynthetic(result: ToolResult): ToolResult {
  return {
    toolCallId: result.toolCallId,
    name: result.name,
    error: {
      code: "tool_call_outcome_unknown",
      message:
        "The outcome of this tool call is unknown: it ran, but its result could not be recorded. Verify its effect before repeating it.",
    },
  };
}

/**
 * Answer calls `from..` of a stopped round, in call order, and never throw: the round's own error
 * is what the caller rethrows. `failure` belongs to call `from` (it was dispatching when it threw);
 * every later call, and `from` itself when `failure` is undefined, never started.
 */
async function settleUnanswered(
  calls: readonly ToolCallContent[],
  from: number,
  failure: unknown,
  ctx: ToolDispatchContext,
  returned: ToolResult[],
): Promise<void> {
  for (let index = from; index < calls.length; index += 1) {
    const call = calls[index];
    if (call !== undefined) await settleOneUnanswered(call, index === from ? failure : undefined, ctx, returned);
  }
}

/**
 * Answer one call of a stopped round with its own outcome: `own` is the error that call threw, or `undefined`
 * when it never started. Shared by the serial and parallel paths; never throws.
 */
async function settleOneUnanswered(call: ToolCallContent, own: unknown, ctx: ToolDispatchContext, returned: ToolResult[]): Promise<void> {
  // Suspension and loop-state errors are not tool outcomes: their machinery appends the real result on resume,
  // so a synthetic row here would duplicate it.
  if (own !== undefined && isRunControlError(own)) return;
  const synthetic = syntheticFailureResult(call, own);
  try {
    await appendToolResultMessage(synthetic, ctx);
    returned.push(synthetic);
    ctx.settled?.(synthetic);
  } catch {
    // A failing store cannot be repaired here; the read-time repair covers the branch.
  }
}

/** Run-level control errors that `dispatchToolCall` rethrows: a suspension, a nested-run suspension, or a loop-state error. */
export function isRunControlError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return (
    typeof code === "string" &&
    (code === "ERR_PRISM_AGENT_RUN_SUSPENDED" || code === "ERR_PRISM_DELEGATION_SUSPENDED" || code.startsWith("ERR_PRISM_LOOP_"))
  );
}

export function syntheticFailureResult(call: ToolCallContent, failure: unknown): ToolResult {
  if (failure === undefined) {
    return {
      toolCallId: call.id,
      name: call.name,
      error: {
        code: "tool_call_not_dispatched",
        message: "Tool call was not dispatched: the batch stopped after an earlier call failed or the run was aborted.",
      },
    };
  }
  const info = errorToErrorInfo(failure);
  return { toolCallId: call.id, name: call.name, error: { name: info.name, message: info.message, code: info.code } };
}

export async function appendToolResultMessage(result: ToolResult, ctx: ToolDispatchContext): Promise<void> {
  // Approval-gated calls return a marker instead of a real result; the transcript must not
  // record a phantom tool_result for a call that never dispatched.
  if ((result.metadata as { approvalPending?: unknown } | undefined)?.approvalPending === true) return;
  const message = toToolResultMessage(result);
  await ctx.appendMessage(message);
}
