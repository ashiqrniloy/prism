import { ModelError } from "../agent-session/model-errors.js";
import type { RecordStep } from "../agent-session/session/run-scope.js";
import type {
  AgentEvent,
  AgentFinishReason,
  EventOrigin,
  JsonObject,
  JsonValue,
  Message,
  ModelRef,
  ProviderRequest,
  ProviderTurnResult,
  Session,
  TextContent,
  ToolCallContent,
  ToolCapabilityKind,
  ToolResult,
  ToolResultContent,
  Usage,
} from "../contracts.js";
import { packageEventFor } from "../hooks/emit.js";
import { HOOK_EXECUTE_REWRITE, HookError } from "../hooks/errors.js";
import type { HookBus, RunEndDecision, TurnBeforeDecision } from "../hooks/index.js";
import { frozenCopy, jsonEqual } from "../hooks/json.js";
import type { CombinedToolCallDecision } from "../hooks/types.js";
import type { AgentInput } from "../input.js";
import { toToolResultMessage } from "../input.js";
import { blockWithoutWire, messageWithoutWire } from "../provider-kit/server-tools.js";
import { withoutStaleCitations } from "../redaction.js";
import type { RunLimitTracker } from "../run-limits.js";
import type { ExternalStateHandle } from "../session/external-state.js";
import { keepMessageResultRef, keepResultRef } from "../tool-result-cap.js";
import {
  dispatchableToolCalls,
  dispatchToolCallsInOrder,
  isRunControlError,
  syntheticFailureResult,
  terminalAbortCode,
  throwIfAborted,
} from "./dispatch.js";
import { applyRequestTransforms } from "./request-draft.js";
import {
  EXTERNAL_ACTIVITY_EVENTS,
  type ExternalActivity,
  type ExternalAskSupport,
  type ExternalToolDecision,
  type ExternalToolRequest,
  type RunController,
  type RunEndResult,
  type RunTurnOptions,
  type RunTurnResult,
} from "./types.js";

const DEFAULT_CONTROLLER_TOOL_CONCURRENCY = 1;

/**
 * `next` without the citations a `model.response` handler copied along with a block whose text it changed: their
 * positions count characters of the old text. They are compared by value, because a handler may return a deep copy.
 * Citations the handler made itself stay.
 */
function citationsOfUnchangedText(sent: Message, next: Message): Message {
  if (next === sent) return next;
  const content = next.content.map((block) => {
    if (block.type !== "text" || !block.citations) return block;
    const citations = block.citations as unknown as JsonValue;
    const sources = sent.content.filter(
      (old): old is TextContent => old.type === "text" && jsonEqual(old.citations as unknown as JsonValue, citations),
    );
    if (sources.length === 0 || sources.some((old) => old.text === block.text)) return block;
    return withoutStaleCitations(undefined, block);
  });
  return content.some((block, index) => block !== next.content[index]) ? { ...next, content } : next;
}

/** How an `ask` decision resolved: execute, refuse, or (no UI) suspend the round. */
export type AskResolution = { readonly kind: "allow" } | { readonly kind: "deny"; readonly reason: string } | { readonly kind: "suspend" };

const settlers = new WeakMap<RunController, () => Promise<void>>();

/**
 * Kernel-internal: answer every dispatchable call of the last turn that still has no result (a loop
 * that dropped `turn.toolCalls`). The run calls it where it ends without suspending. Never throws.
 */
export function settleOutstandingToolCalls(controller: RunController): Promise<void> {
  return settlers.get(controller)?.() ?? Promise.resolve();
}

/** The session id an external call is reported under; `providerId` is the vendor's id when they differ. */
export interface ExternalCallId {
  readonly id: string;
  readonly providerId?: string;
}

/** A tool result a vendor reported in a message, bounded like a dispatched one: the cut text becomes its payload. */
function cappedReport(block: ToolResultContent, cap: (result: ToolResult) => ToolResult): ToolResultContent {
  const reported: ToolResult = {
    toolCallId: block.toolCallId,
    name: block.name,
    ...(block.result === undefined ? {} : { value: block.result }),
    ...(block.error === undefined ? {} : { error: block.error }),
  };
  const capped = cap(reported);
  if (capped === reported) return block;
  const text = capped.content?.find((part) => part.type === "text")?.text;
  const { result: _result, error: _error, ...kept } = block;
  return {
    ...kept,
    ...(text === undefined && capped.value === undefined ? {} : { result: capped.value ?? text }),
    ...(capped.error === undefined ? {} : { error: capped.error }),
  };
}

const externalInvokers = new WeakMap<RunController, (call: ToolCallContent, origin?: EventOrigin) => Promise<ToolResult | undefined>>();

/**
 * Kernel-internal (the driver-kit bridge): run one vendor call through `executeTools` under its session
 * id and return the result with the vendor's id. A controller the kernel did not build passes it as given.
 */
export async function invokeExternalTool(
  controller: RunController,
  call: ToolCallContent,
  origin?: EventOrigin,
): Promise<ToolResult | undefined> {
  const invoke = externalInvokers.get(controller);
  if (invoke) return invoke(call, origin);
  const [result] = await controller.executeTools([call], origin === undefined ? {} : { origin });
  return result;
}

/** A `tool.call` decision that carries replacement arguments. */
function isRewrite(decision: CombinedToolCallDecision | undefined): decision is { readonly rewrite: JsonObject } {
  return typeof decision === "object" && decision !== null && "rewrite" in decision;
}

/** One call whose `tool.call` decision combined to `{ ask }` or `{ hold }`. */
export interface AskRequest {
  readonly call: ToolCallContent;
  /** The ask reason, or the hold reason when `heldBy` is set. */
  readonly reason: string;
  /** Owners that hold the call. A held call is staged or denied, never allowed. */
  readonly heldBy?: readonly string[];
}

/** The pending request a decision needs, or `undefined`. */
function pendingRequest(call: ToolCallContent, decision: CombinedToolCallDecision | undefined): AskRequest | undefined {
  if (typeof decision !== "object") return undefined;
  if ("hold" in decision) return { call, reason: decision.hold, heldBy: decision.heldBy };
  return "ask" in decision ? { call, reason: decision.ask } : undefined;
}

/** Internal seams the kernel assembles a {@link RunController} from. Not public. */
export interface RunControllerInternals {
  readonly session: Session;
  readonly input: AgentInput;
  readonly signal: AbortSignal;
  /** Dispatches a hook that records what already happened, with a grace after `signal`. Default: no grace. */
  readonly record?: RecordStep;
  readonly limits: RunLimitTracker;
  /** The run's model: `RunOptions.model`, else the agent's. Absent on a model-less agent. */
  readonly model?: ModelRef;
  /** `RunOptions.external`: a driver's per-run narrowing of its configured spec. */
  readonly external?: import("../contracts.js").RunOptions["external"];
  readonly hooks: HookBus;
  readonly sessionId: string;
  readonly runId: string;
  /** Owner of the loop slot (`"kernel"` for the default loop); owns the loop's `package.event`s. */
  readonly loopOwner: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly history: Message[];
  readonly inputMessages: readonly Message[];
  readonly maxToolRounds: number;
  readonly maxContinuations: number | null;
  /** The run's resolved round concurrency; only the default loop reads it (see {@link runToolConcurrency}). */
  readonly toolConcurrency?: number;
  readonly restoredLoopState?: JsonValue;
  /** `run.checkpoint(value)`: keep the latest loop state by reference for the kernel to persist. */
  recordLoopState?(value: JsonValue): void;
  /** Provider turns already completed in this run (resume). */
  readonly startTurn?: number;
  emit(event: AgentEvent): void;
  /** The loop's own turn counter advanced; the provider attempt emits the catalog's `turn.started`. */
  onTurnStart?(turn: number): void;
  assemble(nextInput: AgentInput, turn: number, options: RunTurnOptions): Promise<ProviderRequest>;
  generate(request: ProviderRequest, requestSecrets?: readonly (string | undefined)[]): Promise<ProviderTurnResult>;
  chargeToolRound?(calls: readonly ToolCallContent[]): void | Promise<void>;
  /**
   * A tool round settled with these results (plan 239 Task 9: the stall axis). Runs inside `executeTools`
   * before `onToolRoundComplete`, so every loop is charged and the turn checkpoint carries the window. A
   * throw (a `maxRepeatedToolRounds` breach) fails the run.
   */
  onToolRoundSettled?(calls: readonly ToolCallContent[], results: readonly ToolResult[]): void;
  /** A tool round's results are all appended (plan 231 Task 3: the kernel's turn checkpoint). A throw fails the run. */
  onToolRoundComplete?(): Promise<void>;
  dispatchToolCall(call: ToolCallContent, origin?: EventOrigin): Promise<ToolResult>;
  isToolCallExclusive?(call: ToolCallContent): boolean;
  /** Bounds a result dispatch did not produce as its last step (`limits.maxToolResultBytes`). Default: unchanged. */
  capToolResult?(result: ToolResult): ToolResult;
  /** Capabilities reported to `tool.call` for a call's tool. */
  effectsFor(call: ToolCallContent): readonly ToolCapabilityKind[];
  /** Whether the call's tool declares `endsRun: true`, so its result may end the run. */
  endsRun?(call: ToolCallContent): boolean;
  /**
   * Resolve the `{ ask }` calls of one tool round: inline `host.ui` confirms, or a `suspend`
   * resolution for each call that no UI answered. The kernel owns this so a loop cannot skip it.
   * `consume`: an allow spends a resumed run's pending entry (the driver path, which has no kernel dispatch).
   */
  ask?(
    requests: readonly AskRequest[],
    options?: { readonly suspend?: boolean; readonly consume?: boolean },
  ): Promise<ReadonlyMap<string, AskResolution>>;
  /**
   * Plan 243 Task 3: the session id for an external agent's call id, by the provider rule over the
   * run's id set; a re-ask of a resumed suspension's ready call gets its stored id. Absent: ids pass as given.
   */
  externalCallId?(vendorId: string): ExternalCallId;
  /** Whether the loop can resume a suspended run (`snapshot` and `restore`, or the default loop). */
  readonly resumable?: boolean;
  /** Fold externally reported usage into the run's usage and limits. */
  addUsage?(usage: Usage): void | Promise<void>;
  /** Whether `session.steer()` input is waiting. */
  hasPendingSteers?(): boolean;
  /** Drain the steer queue through the `run.input` gate; resolves the messages that survived it. */
  drainSteers?(): Promise<readonly Message[]>;
  /** Register a listener for `session.steer()`; returns its unsubscribe. */
  onSteer?(listener: () => void): () => void;
  appendMessage(message: Message): Promise<void>;
  /** The `external_state` log for `key`, under the running loop's `name`. */
  externalState(key: string): ExternalStateHandle;
  applyPendingSteers?(): Promise<boolean>;
  /** Queue a `run.end` continuation through the steer path. */
  queueContinuation(decision: { readonly reason: string; readonly steer?: string | Message }): void;
  /**
   * Structured-output repair (plan 235 Task 3): after `run.end` declined to continue, the violation
   * message for an invalid final reply while repairs remain, else `undefined`. The kernel owns the
   * count, apart from `maxContinuations`.
   */
  structuredOutputRepair?(): string | undefined;
  setFinishReason(reason: AgentFinishReason | undefined, detail?: string): void;
  finishReason(): AgentFinishReason | undefined;
  usage(): Usage | undefined;
}

/**
 * Build the public {@link RunController} from the kernel's internal seams. The returned object's
 * own keys are exactly the primitives — no registry, provider, or dispatch handle leaks — while
 * kernel code reaches the loop's own bookkeeping through {@link RUN_CONTROLLER_INTERNALS}.
 */
const toolConcurrencies = new WeakMap<RunController, number>();

/** The run's resolved `tools.concurrency`, for the default loop. A custom loop passes its own `concurrency`. */
export function runToolConcurrency(controller: RunController): number {
  return toolConcurrencies.get(controller) ?? 1;
}

export function createRunController(internals: RunControllerInternals): RunController {
  const record: RecordStep = internals.record ?? ((dispatch) => dispatch(internals.signal));
  const cap = (result: ToolResult): ToolResult => internals.capToolResult?.(result) ?? result;
  let turnCount = internals.startTurn ?? 0;
  let nextInput = internals.input;
  let toolRounds = 0;
  let continuations = 0;
  let pushedInput = false;
  /** Dispatchable calls of the last turn that no result has answered and no suspension owns yet. */
  const outstanding = new Map<string, ToolCallContent>();
  /** Set once a declared tool's result asked to end the run: no further turn or tool call runs. */
  let endedByTool: string | undefined;
  const runEndedResult = (call: ToolCallContent): ToolResult => ({
    toolCallId: call.id,
    name: call.name,
    error: { code: "run_ended", message: "a tool ended this run; no further tool calls run" },
  });

  /**
   * Honours `endRun` on the round's results from tools that declare `endsRun`, and drops it (with a note) from
   * any other. The first declared reason wins; the run ends after this round.
   */
  const applyEndRun = (calls: readonly ToolCallContent[], results: readonly ToolResult[]): ToolResult[] =>
    results.map((result) => {
      if (result.endRun === undefined) return result;
      const call = calls.find((entry) => entry.id === result.toolCallId);
      const reason = typeof result.endRun?.reason === "string" ? result.endRun.reason : "";
      if (call !== undefined && internals.endsRun?.(call) === true) {
        if (endedByTool === undefined) {
          endedByTool = reason;
          internals.setFinishReason("tool_end_run", reason);
        }
        return result;
      }
      const { endRun: _ignored, ...kept } = result;
      internals.emit(
        packageEventFor("kernel", internals.sessionId, internals.runId, "tool.end_run_ignored", {
          toolCallId: result.toolCallId,
          name: result.name,
          reason: "the tool does not declare endsRun",
        }),
      );
      return kept;
    });

  const append = async (message: Message): Promise<Message> => {
    const { sessionId, runId } = internals;
    const transformed = keepMessageResultRef(
      message,
      await record((signal) => internals.hooks.transform("message.append", message, { sessionId, runId, signal })),
    );
    internals.history.push(transformed);
    await internals.appendMessage(transformed);
    return transformed;
  };

  /** One `tool.completed { status: "blocked" }` per synthetic result, so events and transcript agree. */
  const emitSettled = (result: ToolResult): void => {
    const error = result.error ?? { code: "tool_call_not_dispatched", message: "" };
    const reason = typeof error.code === "string" ? error.code : (error.name ?? "tool_call_failed");
    internals.emit({
      type: "tool.completed",
      sessionId: internals.sessionId,
      runId: internals.runId,
      toolCallId: result.toolCallId,
      name: result.name,
      result,
      metadata: { durationMs: 0, status: "blocked" },
      status: "blocked",
      reason,
      error,
    });
  };

  /** Write one result per call through the transcript path. Best-effort: the caller's own error wins. */
  const settleCalls = async (calls: readonly ToolCallContent[], make: (call: ToolCallContent) => ToolResult): Promise<ToolResult[]> => {
    const results: ToolResult[] = [];
    for (const call of calls) {
      const result = make(call);
      try {
        await append(toToolResultMessage(result));
        results.push(result);
        emitSettled(result);
      } catch {
        // A failing store cannot be repaired here; the read-time repair covers the branch.
      }
    }
    return results;
  };

  const settleOutstanding = async (): Promise<void> => {
    if (outstanding.size === 0) return;
    const calls = [...outstanding.values()];
    outstanding.clear();
    await settleCalls(calls, (call) => syntheticFailureResult(call, undefined));
  };

  const turn = async (options: RunTurnOptions = {}): Promise<RunTurnResult> => {
    // A loop that dropped the last round's calls and asks for another turn: answer them first, so
    // the next request never carries a call without its result.
    await settleOutstanding();
    // A declared tool ended the run: no further provider turn.
    if (endedByTool !== undefined) return { stopped: true, toolCalls: [], finishReason: "tool_end_run" };
    turnCount += 1;
    const currentTurn = turnCount;
    throwIfAborted(internals.signal);
    if (!internals.model) throw new ModelError("no_model", "run.turn() needs a model, and this agent was created without one");
    internals.onTurnStart?.(currentTurn);
    await internals.applyPendingSteers?.();
    const usage = internals.usage();
    const before = (await internals.hooks.decide("turn.before", {
      sessionId: internals.sessionId,
      runId: internals.runId,
      turn: currentTurn,
      ...(usage ? { usage } : {}),
    })) as TurnBeforeDecision | undefined;
    if (before && typeof before.stop === "string") {
      // The host's reason rides `stopDetail` on the run result; the session redacts and
      // byte-caps it there, since only it can redact.
      internals.setFinishReason("hook_stop", before.stop);
      return { stopped: true, toolCalls: [], finishReason: "hook_stop" };
    }

    const request = await internals.assemble(nextInput, currentTurn, options);
    throwIfAborted(internals.signal);
    const { request: outgoing, secrets: requestSecrets } = await applyRequestTransforms(
      internals.hooks,
      { sessionId: internals.sessionId, runId: internals.runId },
      request,
    );

    const result = await internals.generate(outgoing, requestSecrets);
    nextInput = [];
    if (!pushedInput) {
      pushedInput = true;
      internals.history.push(...internals.inputMessages);
    }
    if (result.started) {
      const message: Message = {
        id: result.messageId,
        role: "assistant",
        content: result.content,
        ...(result.metadata ? { metadata: result.metadata } : {}),
      };
      const transformed = citationsOfUnchangedText(
        message,
        await internals.hooks.transform("model.response", message, { sessionId: internals.sessionId, runId: internals.runId }),
      );
      await append(transformed);
      internals.emit({
        type: "message.completed",
        sessionId: internals.sessionId,
        runId: internals.runId,
        message: messageWithoutWire(transformed),
      });
    }

    const dispatchable = dispatchableToolCalls(result.calls);
    for (const call of dispatchable) outstanding.set(call.id, call);
    if (dispatchable.length > 0 && toolRounds >= internals.maxToolRounds) {
      internals.setFinishReason("turn_limit");
      await settleOutstanding();
      return { stopped: true, toolCalls: dispatchable, finishReason: "turn_limit", ...(result.usage ? { usage: result.usage } : {}) };
    }
    // Soft-interrupt / late steer: a call-free turn keeps the run going when the queue has text.
    if (dispatchable.length === 0) {
      const steered = (await internals.applyPendingSteers?.()) ?? false;
      if (steered) return { stopped: false, toolCalls: [], steered: true, ...(result.usage ? { usage: result.usage } : {}) };
    }
    const refused = result.metadata?.refusal === true && !result.started;
    return { stopped: false, toolCalls: dispatchable, ...(refused ? { refused } : {}), ...(result.usage ? { usage: result.usage } : {}) };
  };

  /**
   * The `tool.call` payload for one round. Args are a deep-frozen copy, so an in-place mutation by a
   * handler throws in strict mode and never reaches execution.
   */
  const gatePayload = (
    call: ToolCallContent,
    args: JsonObject,
    effects: readonly ToolCapabilityKind[],
    origin: EventOrigin | undefined,
  ) => ({
    name: call.name,
    args: frozenCopy(args),
    effects: Object.freeze([...effects]),
    callId: call.id,
    sessionId: internals.sessionId,
    runId: internals.runId,
    ...(origin ? { origin } : {}),
  });

  /**
   * Two-round `tool.call` gate (plan 177 Task 2): a rewrite becomes the call's arguments and the gate
   * then runs again on the arguments that will execute. A round-2 rewrite that changes them again is
   * `rewrite_unstable` (fail closed, no third round); a round-2 rewrite equal to its input is dropped
   * by `combine`, so the round's `hold`/`ask`/`respond` applies to the rewritten call. A handler may
   * therefore run twice for a rewritten call.
   */
  const gateCall = async (
    call: ToolCallContent,
    effects: readonly ToolCapabilityKind[],
    origin: EventOrigin | undefined,
  ): Promise<{ readonly decision: CombinedToolCallDecision | undefined; readonly call: ToolCallContent }> => {
    const first = (await internals.hooks.decide("tool.call", gatePayload(call, call.arguments, effects, origin), {
      signal: internals.signal,
    })) as CombinedToolCallDecision | undefined;
    if (!isRewrite(first)) return { decision: first, call };
    const rewritten: ToolCallContent = { ...call, arguments: first.rewrite };
    const second = (await internals.hooks.decide("tool.call", gatePayload(call, rewritten.arguments, effects, origin), {
      signal: internals.signal,
    })) as CombinedToolCallDecision | undefined;
    if (isRewrite(second)) return { decision: { deny: "rewrite_unstable" }, call: rewritten };
    return { decision: second, call: rewritten };
  };

  /**
   * Plan 177 Task 5, plan 255 Task 4: whether `dispose()` or `session.close()` aborted this run. Only those aborts
   * deny here: a plain `session.abort()` keeps its existing behaviour, and the deny exists so a loop that ignores
   * the signal cannot execute a tool after `dispose()` or `close()` began. Each denies with its own code.
   */
  const terminalAbort = (): boolean => terminalAbortCode(internals.signal) !== undefined;
  const terminalAbortResult = (call: ToolCallContent): ToolResult => ({
    toolCallId: call.id,
    name: call.name,
    error: {
      code: terminalAbortCode(internals.signal) ?? "agent_disposed",
      message: internals.signal.reason instanceof Error ? internals.signal.reason.message : String(internals.signal.reason),
    },
  });

  /** Answers a whole round without running it: none of its calls is outstanding afterwards. */
  const answerAll = (calls: readonly ToolCallContent[], resultFor: (call: ToolCallContent) => ToolResult) => {
    for (const call of calls) outstanding.delete(call.id);
    return settleCalls(calls, resultFor);
  };

  const executeTools = async (
    calls: readonly ToolCallContent[],
    options?: { readonly concurrency?: number; readonly origin?: EventOrigin },
  ): Promise<readonly ToolResult[]> => {
    if (calls.length === 0) return [];
    // Plan 177 Task 5, plan 255 Task 4: a loop that ignores the signal must not execute tools after `dispose()` or `close()`.
    // The disposed results are written, not only returned, so the branch never keeps the calls unanswered.
    if (terminalAbort()) {
      return answerAll(calls, terminalAbortResult);
    }
    // A tool already ended this run (a driver's vendor may keep calling): refuse, and record the refusal.
    if (endedByTool !== undefined) {
      return answerAll(calls, runEndedResult);
    }
    const origin = options?.origin;
    toolRounds += 1;
    // Evaluate `tool.call` for the whole round before dispatching, so several asks collect into
    // one suspension instead of stopping at the first one.
    const decisions = new Map<string, CombinedToolCallDecision | undefined>();
    const gatedCalls = new Map<string, ToolCallContent>();
    let askResolutions: ReadonlyMap<string, AskResolution>;
    try {
      const asks: AskRequest[] = [];
      for (const call of calls) {
        const gated = await gateCall(call, internals.effectsFor(call), origin);
        decisions.set(call.id, gated.decision);
        gatedCalls.set(call.id, gated.call);
        // An `ask` or `hold` carries the call that will execute (the rewritten one), so its pending hash matches.
        const request = pendingRequest(gated.call, gated.decision);
        if (request) asks.push(request);
      }
      askResolutions =
        asks.length > 0 && internals.ask
          ? await internals.ask(asks)
          : new Map<string, AskResolution>(asks.map((entry) => [entry.call.id, { kind: "deny" as const, reason: entry.reason }]));
    } catch (error) {
      // A throwing gate handler (or ask) ends the round before any call runs: answer every call,
      // unless the error is a suspension, whose machinery owns the calls.
      for (const call of calls) outstanding.delete(call.id);
      // `dispose()` or `close()` cut the gate: deny each call with its own code, as before the round started.
      if (terminalAbort()) return settleCalls(calls, terminalAbortResult);
      if (!isRunControlError(error)) await settleCalls(calls, (call) => syntheticFailureResult(call, undefined));
      throw error;
    }
    try {
      const results = await dispatchToolCallsInOrder(calls, {
        signal: internals.signal,
        toolConcurrency: options?.concurrency ?? DEFAULT_CONTROLLER_TOOL_CONCURRENCY,
        ...(internals.chargeToolRound ? { chargeToolRound: internals.chargeToolRound } : {}),
        dispatchToolCall: async (call) => {
          // An unresolved ask is not dispatched: it is staged as a pending decision and the run
          // suspends at the next turn boundary / loop end, after the round's allowed calls run.
          if (askResolutions.get(call.id)?.kind === "suspend") {
            return { toolCallId: call.id, name: call.name, metadata: { approvalPending: true } };
          }
          // A `respond` decision never reached dispatch, and `tool.execute` or `tool.result` can enlarge a result.
          return cap(await dispatchOne(call, gatedCalls.get(call.id) ?? call, decisions.get(call.id), askResolutions, origin));
        },
        ...(internals.isToolCallExclusive ? { isToolCallExclusive: internals.isToolCallExclusive } : {}),
        appendMessage: async (message) => {
          await append(message);
        },
        settled: emitSettled,
      });
      for (const call of calls) outstanding.delete(call.id);
      internals.onToolRoundSettled?.(calls, results);
      await internals.onToolRoundComplete?.();
      return applyEndRun(calls, results);
    } finally {
      // The dispatch seam answered this round, or left a call to its suspension: none is outstanding.
      for (const call of calls) outstanding.delete(call.id);
    }
  };

  /**
   * A `tool.call` deny (or an ask the host refused) never runs the tool, but it still settles as one
   * `tool.completed { status: "blocked" }` (docs/events.md), on a fresh run and on a resumed one alike.
   * Found by the plan 215 Task 32 live journey: the result reached the transcript with no event.
   */
  const blocked = (call: ToolCallContent, reason: string): ToolResult => {
    const result: ToolResult = { toolCallId: call.id, name: call.name, error: { code: "hook_denied", message: reason } };
    internals.emit({
      type: "tool.completed",
      sessionId: internals.sessionId,
      runId: internals.runId,
      toolCallId: call.id,
      name: call.name,
      result,
      metadata: { durationMs: 0, status: "blocked" },
      status: "blocked",
      reason,
      error: result.error!,
    });
    return result;
  };

  const dispatchOne = async (
    call: ToolCallContent,
    effective: ToolCallContent,
    decision: CombinedToolCallDecision | undefined,
    askResolutions: ReadonlyMap<string, AskResolution>,
    origin: EventOrigin | undefined,
  ): Promise<ToolResult> => {
    // A dispose or close can land while the round is gated: the check runs again per call, before execution.
    if (terminalAbort()) return terminalAbortResult(call);
    if (decision !== undefined && decision !== "allow") {
      if (typeof decision === "object" && "deny" in decision) return blocked(call, decision.deny);
      if (typeof decision === "object" && "hold" in decision) {
        // A hold never falls through to execution, whatever the resolution says (plan 271 Task 6).
        const resolution = askResolutions.get(call.id);
        return blocked(call, resolution?.kind === "deny" ? resolution.reason : decision.hold);
      }
      if (typeof decision === "object" && "ask" in decision) {
        const resolution = askResolutions.get(call.id) ?? { kind: "deny" as const, reason: decision.ask };
        if (resolution.kind === "deny") return blocked(call, resolution.reason);
      }
      if (typeof decision === "object" && "respond" in decision) return decision.respond;
    }
    let executed: ToolResult;
    let dispatched: ToolResult | undefined;
    try {
      executed = await record((signal) =>
        internals.hooks.around(
          "tool.execute",
          {
            name: effective.name,
            args: frozenCopy(effective.arguments),
            callId: effective.id,
            sessionId: internals.sessionId,
            runId: internals.runId,
          },
          async (payload) => {
            // Wrap-only: a handler may observe or wrap the call, never replace its name or arguments.
            if (payload.name !== effective.name || !jsonEqual(payload.args, effective.arguments)) {
              throw new HookError("tool.execute may not replace the call's name or arguments", {
                owner: internals.loopOwner,
                hook: "tool.execute",
                code: HOOK_EXECUTE_REWRITE,
              });
            }
            dispatched = await internals.dispatchToolCall(effective, origin);
            return dispatched;
          },
          { signal },
        ),
      );
    } catch (error) {
      if (error instanceof HookError && error.code === HOOK_EXECUTE_REWRITE) {
        return { toolCallId: call.id, name: call.name, error: { code: "hook_execute_rewrite", message: error.message } };
      }
      throw error;
    }
    const transformed = await record((signal) =>
      internals.hooks.transform(
        "tool.result",
        {
          ...executed,
          sessionId: internals.sessionId,
          runId: internals.runId,
        },
        { signal },
      ),
    );
    // The stamp is dispatch context only: never leak it into the stored result.
    const {
      sessionId: _sessionId,
      runId: _runId,
      ...result
    } = transformed as typeof transformed & {
      readonly sessionId?: string;
      readonly runId?: string;
    };
    return keepResultRef(dispatched, result);
  };

  const end = async (): Promise<RunEndResult> => {
    const usage = internals.usage();
    const decision = await internals.hooks.decide(
      "run.end",
      {
        sessionId: internals.sessionId,
        runId: internals.runId,
        ...(internals.finishReason() ? { finishReason: internals.finishReason()! } : {}),
        ...(usage ? { usage } : {}),
        history: internals.history,
        turn: turnCount,
        continuations,
      },
      { signal: internals.signal },
    );
    const asked = (decision as RunEndDecision | undefined)?.continue;
    if (!asked || typeof asked.reason !== "string" || asked.reason.length === 0) {
      // The hook declined: an invalid structured-output reply gets a bounded repair turn. In the
      // primitive, so every loop that calls `run.end()` gets it; it never touches `continuations`.
      const repair = internals.structuredOutputRepair?.();
      if (repair === undefined) return { continue: false };
      internals.queueContinuation({ reason: repair });
      nextInput = [];
      return { continue: true, reason: repair };
    }
    if (internals.maxContinuations !== null && continuations >= internals.maxContinuations) {
      internals.setFinishReason("hook_limit");
      return { continue: false };
    }
    continuations += 1;
    internals.queueContinuation(asked);
    nextInput = [];
    return { continue: true, reason: asked.reason };
  };

  // --- driver primitives (external agents) -------------------------------------------------
  const baseOrigin: EventOrigin = {
    kind: "external",
    agent: internals.loopOwner,
    agentId: internals.loopOwner,
    depth: 0,
    executedBy: "external",
  };
  // `subagent` activity opens a nested scope that later activity inherits until it completes.
  const scopes: EventOrigin[] = [];
  const currentOrigin = (): EventOrigin => scopes.at(-1) ?? baseOrigin;
  /** Keyed by session id. */
  const startedTools = new Map<string, { readonly name: string; readonly at: number }>();
  // Plan 243 Task 3: vendor id → session id. `live` holds a call from its first report until it
  // completes, so a vendor that reuses the id later gets a new session id; `settled` keeps the last
  // completed mapping so a `message` that reports the call or its result afterwards still matches it.
  const liveIds = new Map<string, ExternalCallId>();
  const settledIds = new Map<string, { readonly assigned: ExternalCallId; callSeen: boolean }>();
  const assignExternal = (vendorId: string): ExternalCallId => {
    let assigned = liveIds.get(vendorId);
    if (!assigned) {
      assigned = internals.externalCallId?.(vendorId) ?? { id: vendorId };
      liveIds.set(vendorId, assigned);
    }
    return assigned;
  };
  const settleExternal = (vendorId: string): ExternalCallId | undefined => {
    const assigned = liveIds.get(vendorId);
    if (!assigned) return settledIds.get(vendorId)?.assigned;
    liveIds.delete(vendorId);
    settledIds.set(vendorId, { assigned, callSeen: false });
    return assigned;
  };
  const externalMessage = (message: Message): Message => {
    let changed = false;
    const content = message.content.map((block) => {
      if (block.type === "tool_call") {
        let assigned = liveIds.get(block.id);
        const settled = assigned ? undefined : settledIds.get(block.id);
        if (settled && !settled.callSeen) {
          settled.callSeen = true;
          assigned = settled.assigned;
        }
        assigned ??= assignExternal(block.id);
        if (assigned.id === block.id) return block;
        changed = true;
        return { ...block, id: assigned.id, ...(assigned.providerId === undefined ? {} : { providerId: assigned.providerId }) };
      }
      if (block.type === "tool_result") {
        const assigned = liveIds.get(block.toolCallId) ?? settledIds.get(block.toolCallId)?.assigned;
        const bounded = cappedReport(block, cap);
        if (bounded === block && (!assigned || assigned.id === block.toolCallId)) return block;
        changed = true;
        return { ...bounded, toolCallId: assigned?.id ?? block.toolCallId };
      }
      return block;
    });
    return changed ? { ...message, content } : message;
  };
  const withExternalId = (call: ToolCallContent, assigned: ExternalCallId): ToolCallContent =>
    assigned.id === call.id
      ? call
      : { ...call, id: assigned.id, ...(assigned.providerId === undefined ? {} : { providerId: assigned.providerId }) };

  const stamped = (event: AgentEvent): AgentEvent => ({ ...event, origin: currentOrigin() });

  const observe = async (activity: ExternalActivity): Promise<void> => {
    throwIfAborted(internals.signal);
    const { sessionId, runId } = internals;
    switch (activity.kind) {
      case "message.delta":
        internals.emit(stamped({ type: "message.delta", sessionId, runId, content: blockWithoutWire(activity.content) }));
        return;
      case "message": {
        const reported = externalMessage(activity.message);
        const message: Message = { ...reported, metadata: { ...reported.metadata, origin: currentOrigin() } };
        const transformed = await append(message);
        internals.emit(stamped({ type: "message.completed", sessionId, runId, message: messageWithoutWire(transformed) }));
        return;
      }
      case "tool.started": {
        internals.limits.charge("maxToolCalls");
        const assigned = assignExternal(activity.call.id);
        startedTools.set(assigned.id, { name: activity.call.name, at: Date.now() });
        const call: ToolCallContent = {
          type: "tool_call",
          id: assigned.id,
          ...(assigned.providerId === undefined ? {} : { providerId: assigned.providerId }),
          name: activity.call.name,
          arguments: (activity.call.args !== null && typeof activity.call.args === "object" && !Array.isArray(activity.call.args)
            ? activity.call.args
            : {}) as ToolCallContent["arguments"],
        };
        internals.emit(stamped({ type: "tool.started", sessionId, runId, call }));
        return;
      }
      case "tool.progress": {
        const toolCallId = liveIds.get(activity.toolCallId)?.id ?? activity.toolCallId;
        const name = startedTools.get(toolCallId)?.name ?? "";
        internals.emit(stamped({ type: "tool.progress", sessionId, runId, toolCallId, name, progress: activity.progress }));
        return;
      }
      case "tool.completed": {
        const toolCallId = (liveIds.has(activity.toolCallId) ? settleExternal(activity.toolCallId)?.id : undefined) ?? activity.toolCallId;
        const started = startedTools.get(toolCallId);
        startedTools.delete(toolCallId);
        const name = started?.name ?? "";
        const failed = activity.status !== "finished";
        const result = cap({
          toolCallId,
          name,
          ...(activity.result !== undefined ? { value: activity.result } : {}),
          ...(failed ? { error: { message: activity.error ?? activity.status } } : {}),
        });
        internals.emit(
          stamped({
            type: "tool.completed",
            sessionId,
            runId,
            toolCallId,
            name,
            result,
            metadata: { durationMs: started ? Date.now() - started.at : 0, status: activity.status },
            status: activity.status,
            ...(activity.status === "error" && result.error ? { error: result.error } : {}),
            ...(activity.status === "blocked" ? { reason: result.error?.message ?? "blocked" } : {}),
          }),
        );
        return;
      }
      case "usage":
        await internals.addUsage?.(activity.usage);
        return;
      default: {
        const { kind, ...data } = activity;
        if (kind === "subagent") {
          const parent = currentOrigin();
          if (activity.phase === "started") {
            scopes.push({
              ...parent,
              depth: parent.depth + 1,
              subagentId: activity.id,
              ...(activity.parentToolCallId ? { parentToolCallId: activity.parentToolCallId } : {}),
            });
          }
        }
        // The event describes the subagent from the scope it was reported in; popping happens after.
        const event = stamped(
          packageEventFor(internals.loopOwner, sessionId, runId, EXTERNAL_ACTIVITY_EVENTS[kind], data as unknown as JsonValue),
        );
        internals.emit(event);
        if (kind === "subagent" && activity.kind === "subagent" && activity.phase === "completed") {
          const at = scopes.map((scope) => scope.subagentId).lastIndexOf(activity.id);
          if (at !== -1) scopes.length = at;
        }
      }
    }
  };

  const denied = (reason: string): ExternalToolDecision => ({ allow: false, reason });

  const ask = async (request: ExternalToolRequest, support: ExternalAskSupport = {}): Promise<ExternalToolDecision> => {
    const raw: unknown = request.args;
    if (raw !== null && raw !== undefined && (typeof raw !== "object" || Array.isArray(raw))) return denied("invalid_arguments");
    const args = (raw === null || raw === undefined ? {} : raw) as ToolCallContent["arguments"];
    const call = withExternalId(
      { type: "tool_call", id: request.toolCallId, name: request.name, arguments: args },
      assignExternal(request.toolCallId),
    );
    // The driver-kit gate shares the two-round rule, so an external loop cannot bypass the fix.
    let gated: { readonly decision: CombinedToolCallDecision | undefined; readonly call: ToolCallContent };
    try {
      gated = await gateCall(call, request.effects, currentOrigin());
    } catch {
      return denied("tool_call_gate_failed");
    }
    const decision = gated.decision;
    if (decision !== undefined && decision !== "allow") {
      if ("deny" in decision) return denied(decision.deny);
      if ("respond" in decision) {
        if (!support.respond) return denied("respond_unsupported");
        return { respond: (decision.respond.value ?? null) as JsonValue };
      }
    }
    // A rewrite is already applied: every allow reports the effective args, so the vendor runs what the gate
    // (and an approver) saw. A vendor that cannot take them is refused before anybody is asked.
    const rewritten = !jsonEqual(gated.call.arguments, call.arguments);
    if (rewritten && !support.rewrite) return denied("rewrite_unsupported");
    const allowed: ExternalToolDecision = rewritten ? { allow: true, args: gated.call.arguments } : { allow: true };
    if (decision === undefined || decision === "allow") return allowed;
    const resumable = internals.resumable === true;
    if (!internals.ask) return denied("non_interactive");
    let resolution: AskResolution | undefined;
    try {
      resolution = (await internals.ask([pendingRequest(gated.call, decision)!], { suspend: resumable, consume: true })).get(call.id);
    } catch {
      return denied("tool_call_gate_failed");
    }
    // A held call stays pending on the driver path too: no resolution releases it (plan 271 Task 6).
    if (resolution?.kind === "allow") return "hold" in decision ? denied(decision.hold) : allowed;
    if (resolution?.kind === "suspend") return denied(resumable ? "approval_pending" : "non_interactive");
    return denied(resolution?.reason ?? "non_interactive");
  };

  const steers = (): AsyncIterable<Message> => ({
    [Symbol.asyncIterator](): AsyncIterator<Message> {
      const buffer: Message[] = [];
      let finished = false;
      let wake: (() => void) | undefined;
      const unsubscribe = internals.onSteer?.(() => wake?.());
      const onAbort = (): void => wake?.();
      internals.signal.addEventListener("abort", onAbort, { once: true });
      const finish = (): void => {
        finished = true;
        unsubscribe?.();
        internals.signal.removeEventListener("abort", onAbort);
        wake?.();
      };
      return {
        async next(): Promise<IteratorResult<Message>> {
          while (!finished) {
            if (buffer.length > 0) return { done: false, value: buffer.shift()! };
            if (internals.signal.aborted) break;
            if (internals.hasPendingSteers?.()) {
              buffer.push(...((await internals.drainSteers?.()) ?? []));
              continue;
            }
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
            wake = undefined;
          }
          finish();
          return { done: true, value: undefined };
        },
        async return(): Promise<IteratorResult<Message>> {
          finish();
          return { done: true, value: undefined };
        },
      };
    },
  });

  const controller: RunController = {
    session: internals.session,
    input: internals.input,
    signal: internals.signal,
    limits: internals.limits,
    model: internals.model,
    ...(internals.external === undefined ? {} : { external: internals.external }),
    turn,
    executeTools,
    append: async (message) => {
      await append(message);
    },
    state: (key) => internals.externalState(key),
    end,
    observe,
    ask,
    steers,
    emit: (name, data) => internals.emit(packageEventFor(internals.loopOwner, internals.sessionId, internals.runId, name, data)),
    checkpoint: (value) => {
      internals.recordLoopState?.(value);
    },
    restored: internals.restoredLoopState,
  };
  settlers.set(controller, settleOutstanding);
  externalInvokers.set(controller, async (call, origin) => {
    const vendorId = call.id;
    try {
      const [result] = await executeTools([withExternalId(call, assignExternal(vendorId))], origin === undefined ? {} : { origin });
      // The vendor sees its own id; `tool.*` events, hooks and the ledger saw the session id.
      return result === undefined ? undefined : { ...result, toolCallId: vendorId };
    } finally {
      // `executeTools` emitted `tool.completed` itself; no `observe` follows on this path.
      settleExternal(vendorId);
    }
  });
  toolConcurrencies.set(controller, internals.toolConcurrency ?? DEFAULT_CONTROLLER_TOOL_CONCURRENCY);
  return controller;
}
