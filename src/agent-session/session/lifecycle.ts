/** Plan 255 Task 12: a session's close, owned streams, run result and context meter, moved out of `session.ts`. */

import type {
  AgentEvent,
  AgentRunState,
  AgentRunStatus,
  ContextMeter,
  ErrorInfo,
  RunOptions,
  RunResult,
  SubscribeOptions,
  Usage,
} from "../../contracts.js";
import { toRunResultStatus } from "../../contracts.js";
import { estimateMessageTokens, resolveInputCap } from "../../models/estimate.js";
import { messageWithoutWire } from "../../provider-kit/server-tools.js";
import { parseStructuredOutput } from "../../provider-kit/structured-output.js";
import { resolveBackgroundSettleMs } from "../../run-limits.js";
import { tryAgentRuntime } from "../create-agent.js";
import { finalAssistantMessage } from "../transcript.js";
import type { RuntimeAgentSession } from "../session.js";
import { ignore } from "../../util/ignore.js";

/**
 * Aborts a live run (code `session_closed`) and waits for it within `limits.backgroundSettleMs`, settles
 * background tasks within the same bound and aborts the rest, closes children, then leaves the agent's open
 * sessions, tells hooks the session closed and closes every subscriber. A run that outlives its bound keeps the
 * handle registered until it settles, so `session.closed` may fire after `close()` resolved.
 */
export async function closeSession(session: RuntimeAgentSession): Promise<void> {
  const settleMs = resolveBackgroundSettleMs(session.agent.config.limits);
  const runs = [...session.liveRuns];
  let runsSettled: Promise<unknown> = Promise.resolve();
  if (runs.length > 0) {
    // `abort()` keeps the first reason, so a run `dispose()` already aborted still ends `agent_disposed`.
    session.abort(sessionClosedAbort());
    runsSettled = Promise.allSettled(runs);
    await settleWithin(runsSettled, settleMs);
  }
  try {
    // `session.opened` precedes `session.closed`.
    await session.ready().catch(ignore("a failing store must not keep the session from closing"));
    // Background settles before children close, so an async delegation (a child run tracked as session session's
    // background work) keeps its grace.
    await session.background.settle(settleMs);
  } finally {
    // Plan 232 Task 2: children close before session session leaves the registry, so none outlives the session it
    // charges and reports to.
    await Promise.allSettled([...session.children].map((child) => child.close()));
    const leave = () => {
      // Plan 177 Task 5, plan 247 Task 2: remove first, then emit only for the id's last handle, so two handles
      // closing together emit exactly once.
      const registry = tryAgentRuntime(session.agent)?.openSessions;
      const remaining = registry ? registry.delete(session) : 0;
      if (remaining === 0) session.observeOnly({ type: "session.closed", sessionId: session.id, runId: "" });
      session.closeSubscribers();
      session.openParent?.children.delete(session);
    };
    // Plan 255 Task 4: a run that outlived the bound keeps the handle registered (dispose and reload see it).
    if (session.liveRuns.size === 0) leave();
    else void runsSettled.then(leave);
  }
}

/** `stream` and `continueStream`: subscribe first, start one run, and yield only that run's events. */
export async function* ownedStream(
  session: RuntimeAgentSession,
  options: RunOptions & SubscribeOptions,
  start: (runOptions: RunOptions) => Promise<RunResult>,
): AsyncGenerator<AgentEvent> {
  // `acrossRuns` has no effect here: session subscriber is the stream's own.
  const { maxQueuedEvents, overflow, acrossRuns: _acrossRuns, ...runOptions } = options;
  const subscriber = session.createSubscriber({ maxQueuedEvents, overflow });
  let runOwnedId: string | undefined;
  let settled = false;
  // This subscription is stream()'s own, so it does not depend on the run-end close: settling the
  // run closes it too, which also unblocks the consumer loop when the run fails before it ever
  // emits (a pre-flight validation rejection returns before run-end cleanup).
  const runPromise = start(runOptions).finally(() => {
    settled = true;
    subscriber.close();
  });
  try {
    for await (const event of subscriber) {
      if ("runId" in event && typeof event.runId === "string") {
        if (runOwnedId === undefined && event.type === "run.started") runOwnedId = event.runId;
        if (runOwnedId !== undefined && event.runId !== runOwnedId) continue;
      }
      yield event;
    }
    await runPromise;
  } finally {
    subscriber.close();
    if (subscriber.overflowed) {
      // Plan 228 Task 3: an overflow is the consumer falling behind, not stopping. The iterator throws
      // `SubscriberOverflowError` and the run settles on its own (its messages and ledger are stored).
      void runPromise.catch(ignore("an overflowed run settles on its own; the iterator already threw the overflow"));
    } else if (!settled) {
      session.abort(new Error("stream consumer closed"));
      await runPromise.catch(ignore("the consumer closed the stream and aborted the run; its failure is expected"));
    }
  }
}

export function buildRunResult(
  session: RuntimeAgentSession,
  input: {
    readonly runId: string;
    readonly traceId: string;
    /** The persisted run status; the result carries the host-facing {@link RunResultStatus}. */
    readonly status: AgentRunStatus;
    readonly usage?: Usage;
    readonly limit?: import("../../contracts.js").RunLimitBreach;
    readonly attribution?: import("../../run-limits.js").BudgetExhaustionAttribution;
    readonly error?: ErrorInfo;
    readonly abortReason?: string;
    readonly stopReason?: import("../../contracts.js").AgentFinishReason;
    readonly stopDetail?: string;
    readonly runState?: AgentRunState;
    readonly interruption?: import("../../contracts.js").AgentRunInterruption;
    /** Succeeded runs only: parse and validate the final reply against session schema (plan 235 Task 2). */
    readonly structuredOutput?: import("../../contracts.js").StructuredOutputOptions;
  },
): RunResult {
  // A refusal without a word leaves no message; the reply before it is not this run's answer.
  const last = finalAssistantMessage(session.runScope?.refusal === "empty" ? [] : session.history);
  const message = last.message && messageWithoutWire(last.message);
  const final = { ...last, message, content: message?.content ?? last.content };
  // `final.text` comes from the stored (redacted) history, so `output` is redacted like `text`.
  const toolBudgets = session.runScope?.limits.toolBudgetUsage ?? [];
  const structured = input.structuredOutput ? parseStructuredOutput(final.text, input.structuredOutput) : undefined;
  return {
    sessionId: session.id,
    runId: input.runId,
    traceId: input.traceId,
    status: toRunResultStatus(input.status, input.stopReason),
    leafId: session.currentLeafId,
    text: final.text,
    content: final.content,
    message: final.message,
    messages: (session.runScope?.messages ?? []).map(messageWithoutWire),
    usage: input.usage,
    limit: input.limit,
    attribution: input.attribution,
    ...(toolBudgets.length > 0 ? { toolBudgets } : {}),
    error: input.error,
    abortReason: input.abortReason,
    stopReason: input.stopReason,
    stopDetail: input.stopDetail,
    pending: input.interruption?.pendingDecisions,
    runState: input.runState,
    ...structured,
  };
}

/**
 * Context-fill read (plan 091 T2): the latest provider turn's input tokens —
 * provider-reported when it reported, else a labeled estimate — plus the
 * per-request cap and cumulative run input budget, resolved exactly as
 * `provider_turn_finished.budgets` resolves them. Before any provider turn in
 * session session it estimates stored history, so a non-reporting model still
 * shows a working meter instead of zero. Never billing; estimates are labeled.
 *
 * Plan 103 T4: reads are cached until the history generation, leaf, history
 * length, or active-run identity changes, so a per-frame poll pays one estimate
 * per mutation instead of one per read. The cached value is frozen and is
 * identical (`===`) to the previous read while nothing changed.
 */
export function contextMeter(session: RuntimeAgentSession): ContextMeter {
  const cached = session.meterCache;
  if (
    cached &&
    cached.leafId === session.currentLeafId &&
    cached.generation === session.snapshotGeneration &&
    cached.meter === session.inputMeter &&
    cached.limits === session.runScope?.limits &&
    cached.history === session.history &&
    cached.historyLength === session.history.length
  ) {
    return cached.value;
  }
  const value = Object.freeze(measureContextMeter(session));
  session.meterCache = {
    leafId: session.currentLeafId,
    generation: session.snapshotGeneration,
    meter: session.inputMeter,
    limits: session.runScope?.limits,
    history: session.history,
    historyLength: session.history.length,
    value,
  };
  return value;
}

/** Cold path of `contextMeter()`: one estimate over stored history plus cap/budget resolution. */
export function measureContextMeter(session: RuntimeAgentSession): ContextMeter {
  const model = session.agent.config.model;
  const inputTokens = session.inputMeter?.tokens ?? estimateMessageTokens(session.history, model?.model).tokens;
  const source = session.inputMeter?.source ?? "estimated";
  let inputCap: number | undefined;
  try {
    inputCap = model ? resolveInputCap({}, model) : undefined;
  } catch {
    inputCap = undefined; // undialed model: omit instead of throwing a state read
  }
  const runInputBudget = session.runScope?.limits?.limits.maxInputTokens ?? undefined;
  return {
    inputTokens,
    source,
    ...(inputCap === undefined ? {} : { inputCap }),
    ...(runInputBudget == null ? {} : { runInputBudget }),
    ...(inputCap === undefined ? {} : { usedRatio: inputTokens / inputCap }),
  };
}

/** Plan 255 Task 4: the abort reason `close()` gives a live run; its code is the run's failure code. */
function sessionClosedAbort(): Error {
  return Object.assign(new Error("Session closed"), { code: "session_closed", name: "SessionClosedError" });
}

/** Resolves when `work` settles or after `ms`, whichever is first; the timer never holds the process open. */
async function settleWithin(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    await Promise.race([work, bound]);
  } finally {
    clearTimeout(timer);
  }
}
