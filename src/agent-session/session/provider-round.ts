/** Provider-round phase of runInternal (plan 059). */

import type {
  ContentBlock,
  ErrorInfo,
  Message,
  ModelConfig,
  ModelProvider,
  ProviderEvent,
  ProviderRequest,
  ProviderStopReason,
  ProviderTurnMetadata,
  ProviderTurnResult,
  ResolvedRunOptions,
  ToolCallContent,
  ToolCallDeltaContent,
  ToolResult,
  TurnBudgets,
  Usage,
  UsageRecord,
} from "../../contracts.js";
import { packageEventFor } from "../../hooks/emit.js";
import { type PricedUsage, requoteUsage, servedModelOf, withCatalogCost } from "../../models/cost-catalog.js";
import { estimateMessageTokens, estimateRequestExtrasTokens, resolveInputCap } from "../../models/estimate.js";
import { normalizeStopReason, providerError, providerToolCallDeltaContent } from "../../models/events.js";
import { isTransientErrorInfo, mergeRetry, type RetryProbe, retryLoop } from "../../models/retry.js";
import { createProviderTurnMetadata, readProviderHttpStatus } from "../../observability.js";
import type { PackageUsageScope } from "../../package-call-seam.js";
import { untilAborted } from "../../provider-kit/abort-race.js";
import { cacheUsageReport } from "../../provider-kit/cache-helpers.js";
import { blockWithoutWire } from "../../provider-kit/server-tools.js";
import { errorToErrorInfo, redactRunLedgerRecord, redactSecrets } from "../../redaction.js";
import { RunLimitError } from "../../run-limits.js";
import { estimateTextTokensForFamily } from "../../usage-estimation.js";
import { mergeContentBlocks } from "../coalesce.js";
import { ContextOverflowError, contextOverflowMessage, ProviderOverflowRecovery } from "../context-overflow.js";
import {
  bridgeAbort,
  isSteerSoftInterrupt,
  ProviderTurnFailure,
  providerContent,
  providerEventBytes,
  randomId,
  reconstructMissingToolCalls,
  requestBytes,
  SteerSoftInterrupt,
  throwIfAborted,
} from "../helpers.js";
import { tryAgentRuntime } from "../runtime-registry.js";
import { RunToolCallIds } from "../tool-call-ids.js";
import { NativeCounter } from "./native-count.js";
import type { RoundContext, SessionHost } from "./types.js";

/** `content` with the provider that wrote it on every part only that provider takes back. */
function stampProvider(content: ContentBlock, provider: string): ContentBlock {
  if (content.type === "thinking" || content.type === "server_tool") return { ...content, provider };
  if (content.type === "text" && content.citations?.some((citation) => citation.wire)) {
    return { ...content, citations: content.citations.map((citation) => (citation.wire ? { ...citation, provider } : citation)) };
  }
  return content;
}

/** Stamps each block with the provider that wrote it, and tells `served` when this stream reports the turn's usage. */
async function* stampServed(stream: AsyncIterable<ProviderEvent>, provider: string, served: () => void): AsyncIterable<ProviderEvent> {
  for await (const event of stream) {
    if (event.type === "usage" || event.type === "done") served();
    yield event.type === "content_delta" ? { ...event, content: stampProvider(event.content, provider) } : event;
  }
}

function pushCoalescedContent(content: ContentBlock[], block: ContentBlock): void {
  const merged = mergeContentBlocks(content.at(-1), block);
  if (merged) content[content.length - 1] = merged;
  else content.push(block);
}

/** Resolve the per-request input cap for turn-budget metadata (plan 087 T1). A model without a
 *  derivable cap omits the field instead of failing an emitting turn. */
export function resolveTurnInputCap(model: ModelConfig): number | undefined {
  try {
    return resolveInputCap({}, model);
  } catch {
    return undefined;
  }
}

/** Effective budget snapshot at turn end (plan 087 T1): O(1) from the run limit tracker. */
function turnBudgets(session: SessionHost, model: ModelConfig, usage: Usage | undefined): TurnBudgets | undefined {
  const tracker = session.runScope?.limits;
  if (!tracker) return undefined;
  const snapshot = tracker.snapshot();
  const inputCap = resolveTurnInputCap(model);
  const runInputBudget = tracker.limits.maxInputTokens;
  return {
    ...(usage?.inputTokens === undefined
      ? {}
      : { inputTokens: usage.inputTokens, inputTokensSource: usage.estimated === true ? "estimated" : "reported" }),
    ...(inputCap === undefined ? {} : { inputCap }),
    ...(runInputBudget === null ? {} : { runInputBudget }),
    runInputUsed: snapshot.inputTokens,
    turns: snapshot.turns,
    maxTurns: tracker.limits.maxTurns,
  };
}

function cacheMetadata(usage: Usage | undefined) {
  const cache = cacheUsageReport(usage);
  return cache === undefined ? {} : { cache };
}

/** Native reason wins, except a generic `end_turn` on a turn that produced tool calls: protocols
 *  with one generic completion value (Google `STOP`) are tool-call turns by content (plan 087 T1). */
function normalizeTurnStopReason(native: ProviderStopReason | undefined, calls: readonly ToolCallContent[]): ProviderStopReason {
  if (native === undefined) return calls.length > 0 ? "tool_calls" : "end_turn";
  if (native === "end_turn" && calls.length > 0) return "tool_calls";
  return native;
}

/** Prices reported usage with everything `session`'s agent knows: the host's catalog, the model, its provider's catalog. */
export function priceUsage(session: Pick<SessionHost, "agent">, model: ModelConfig, usage: Usage): Promise<PricedUsage> {
  const pricing = { costCatalog: session.agent.config.costCatalog, catalogCost: tryAgentRuntime(session.agent)?.packages.catalogCost };
  return withCatalogCost(pricing, model, usage);
}

/**
 * Says once per model per run that a cost cap set to `"warn"` could not count this usage. Called after the limits
 * accepted it, so a run the usage already failed does not also warn.
 */
export function warnUnpriced(ctx: Pick<RoundContext, "session" | "limits" | "runId">, model: ModelConfig, usage: Usage): void {
  const { session, limits, runId } = ctx;
  if (usage.cost !== undefined || usage.estimated === true || !session.runScope) return;
  const caps = [limits.limits.maxCost, session.sessionLimitsTracker?.limits.maxCost];
  if (!caps.some((cap) => cap?.unpriced === "warn")) return;
  const name = `${model.provider}/${model.model}`;
  if (session.runScope.unpricedModels.has(name)) return;
  session.runScope.unpricedModels.add(name);
  session.emit(packageEventFor("kernel", session.id, runId, "usage.unpriced", { provider: model.provider, model: model.model }));
}

/** What one attempt tells the usage seam beside its usage, and what it hears back before a breach can throw. */
interface TurnUsageCall {
  /** The provider's own count of the request, for a turn that reports no usage. */
  readonly countedTokens?: number;
  /** The model whose stream reported the usage, when a `model.call` handler answered from another one. */
  readonly servedModel?: ModelConfig;
  readonly onPriced?: (usage: Usage) => void;
}

type RecordTurnUsage = (usage: Usage | undefined, turn: number, attempt: number, call?: TurnUsageCall) => Promise<Usage | undefined>;

/**
 * The steps every metered and already priced model call shares: charge the run's limits, add to the run's usage,
 * append one ledger row of `scope`, mirror it to the `chargeTo` ancestor. A breach throws from `limits.recordUsage` after aborting the run.
 */
async function meterUsage(
  ctx: RoundContext,
  model: ModelConfig,
  priced: PricedUsage | undefined,
  scope: "provider_turn" | PackageUsageScope,
  row: { readonly turn?: number; readonly attempt?: number } = {},
): Promise<Usage | undefined> {
  const { session, limits, runUsage, runId } = ctx;
  limits.recordUsage(priced?.usage);
  if (!priced) return undefined;
  const effective = priced.usage;
  warnUnpriced(ctx, model, effective);
  if (scope === "provider_turn" && effective.inputTokens !== undefined) {
    session.inputMeter = { tokens: effective.inputTokens, source: effective.estimated === true ? "estimated" : "reported" };
  }
  runUsage.add(effective);
  if (!session.runScope?.ledger) {
    await chargeAncestor(session, model, priced);
    return effective;
  }
  const usageRecord: UsageRecord = {
    id: randomId("usage"),
    sessionId: session.id,
    runId,
    traceId: session.runScope?.traceId,
    scope,
    ...row,
    usage: effective,
    recordedAt: new Date().toISOString(),
    ...session.runScope?.ownership,
  };
  await session.runScope?.ledger.appendUsage(redactRunLedgerRecord(usageRecord, session.runScope?.redactor));
  await chargeAncestor(session, model, priced);
  return effective;
}

/**
 * Plan 232 Task 2: mirrors a usage this run recorded onto the `RunOptions.chargeTo` ancestor's active run, as a
 * `child_run` row. That run's own `chargeTo` mirrors it on, so each level costs one call. When the ancestor has no
 * active run (an async child outliving its parent's run), no `child_run` ledger row is written while its session
 * limits (if any) are still charged (plan 239 Task 8). A breach aborts the ancestor's run and throws here.
 */
export async function chargeAncestor(session: RoundContext["session"], model: ModelConfig, usage: PricedUsage): Promise<void> {
  const seam = session.runScope?.chargeTo;
  if (!seam) return;
  if (seam.recordUsage) await seam.recordUsage(model, usage, undefined, "child_run");
  else if (seam.recordSessionUsage) await seam.recordSessionUsage(model, usage);
}

export async function recordProviderUsage(
  ctx: RoundContext,
  turnUsage: Usage | undefined,
  turn: number,
  attempt: number,
  request?: ProviderRequest,
  call: TurnUsageCall = {},
): Promise<Usage | undefined> {
  const estimate = turnUsage ? undefined : estimateTurnUsage(ctx.session, ctx.model, request);
  const counted = estimate && call.countedTokens;
  const usage = turnUsage ?? (counted === undefined ? estimate : { inputTokens: counted, estimated: true, confidence: "high" as const });
  const model = call.servedModel ?? ctx.model;
  const priced = usage && (await priceUsage(ctx.session, model, usage));
  if (priced) call.onPriced?.(priced.usage);
  const effective = await meterUsage(ctx, model, priced, "provider_turn", { turn, attempt });
  // The usage is an estimate of the turn, but the provider did report this count of its input.
  if (counted !== undefined) ctx.session.inputMeter = { tokens: counted, source: "reported" };
  return effective;
}

/**
 * Plan 225 Task 5: charges one finished package model call, or a child run's usage, to the active run. The caller has
 * priced it; only a price no host set may still be replaced, by this agent's own `costCatalog`. A call whose provider reported no usage is estimated
 * like a run turn, so a `maxCost` run fails closed on it the same way.
 */
export async function recordPackageCallUsage(
  ctx: RoundContext,
  model: ModelConfig,
  priced: PricedUsage | undefined,
  request: ProviderRequest | undefined,
  scope: PackageUsageScope = "package_call",
): Promise<Usage | undefined> {
  if (priced) return meterUsage(ctx, model, await requoteUsage(ctx.session.agent.config.costCatalog, model, priced), scope);
  const estimate = estimateTurnUsage(ctx.session, model, request);
  return meterUsage(ctx, model, estimate && { usage: estimate }, scope);
}

/**
 * Plan 091 T2 missing-usage fallback: when the provider reported nothing and the agent did not
 * turn estimation off, label one estimate of the turn's own request — the plan-091 family
 * heuristic for messages plus the assembler's own text shapes for tools and context (no
 * `JSON.stringify` of the schemas, so no drift from what the assembler measured). The count is
 * always an estimate (`Usage.estimated`, never `"reported"`), and its confidence is the family
 * table's. Returns `undefined` when estimation is not the fallback (`"off"` / `"strict"`) or the
 * request is unavailable — absent stays absent.
 */
function estimateTurnUsage(session: SessionHost, model: ModelConfig, request: ProviderRequest | undefined): Usage | undefined {
  // Omitted is the documented default (`"fallback"`), not a reason to skip estimation.
  const mode = session.agent.config.usageEstimation ?? "fallback";
  if (!request || mode !== "fallback") return undefined;
  const estimate = estimateRequestInput(request, model.model);
  return { inputTokens: estimate.tokens, estimated: true, confidence: estimate.confidence };
}

/** The whole request's input estimate: messages, tools and context. */
function estimateRequestInput(request: ProviderRequest, family: string): ReturnType<typeof estimateMessageTokens> {
  const estimate = estimateMessagesMemoized(request.messages, family);
  const extras = estimateRequestExtrasTokens(request.tools, request.context, (text) => estimateTextTokensForFamily(text, family));
  return { ...estimate, tokens: estimate.tokens + extras };
}

/**
 * Plan 210 Task 0.3: `estimateMessageTokens(messages, family)` with each message's share
 * (per-message overhead plus its text estimate, all integers) memoized by message object and
 * model, so a turn re-estimates only the messages it has not seen. The sum is the same value.
 */
const messageEstimateMemo = new Map<string, WeakMap<Message, number>>();

function estimateMessagesMemoized(messages: readonly Message[], family: string): ReturnType<typeof estimateMessageTokens> {
  const empty = estimateMessageTokens([], family);
  let memo = messageEstimateMemo.get(family);
  if (!memo) {
    memo = new WeakMap();
    messageEstimateMemo.set(family, memo);
  }
  let tokens = 0;
  for (const message of messages) {
    let share = memo.get(message);
    if (share === undefined) {
      share = estimateMessageTokens([message], family).tokens;
      memo.set(message, share);
    }
    tokens += share;
  }
  return { ...empty, tokens };
}

/**
 * Plan 103 T5: the refusal `usageEstimation: "strict"` gives a completed turn that reported no
 * usage. It rides the existing observable-failure path (one attempt, terminal `error` event) and
 * stamps no `failureClass` — a harness refusal is not a provider failure, so `name`/`code` are
 * what a host matches on. The info carries the turn number and mode only, never request content.
 */
function usageMissingFailure(turn: number): ProviderTurnFailure {
  return new ProviderTurnFailure(
    {
      name: "UsageMissingError",
      code: "usage_missing",
      message: `provider reported no usage on turn ${turn} and usageEstimation is "strict"`,
    },
    true,
  );
}

/** Statuses a provider may answer when the request is bigger than the model's window. */
const OVERFLOW_STATUSES = new Set([400, 413, 422]);

/**
 * Overflow evidence for one failed attempt: the route's body already classified it, or (for a route
 * whose body is not distinguishable, plan 194 Task 1) a 400/413/422 while our own estimate exceeds
 * the model's declared window. Estimates are advisory, exactly like usage estimates; a provider's own count replaces one.
 */
function contextOverflowEvidence(
  request: ProviderRequest,
  info: import("../../contracts.js").ErrorInfo,
  countedTokens: number | undefined,
): { estimatedTokens: number; windowTokens?: number } | undefined {
  const estimate = () => countedTokens ?? estimateRequestInput(request, request.model.model).tokens;
  const windowTokens = resolveTurnInputCap(request.model);
  if (info.failureClass === "context_overflow")
    return { estimatedTokens: estimate(), ...(windowTokens === undefined ? {} : { windowTokens }) };
  const status = readProviderHttpStatus(info);
  if (windowTokens === undefined || status === undefined || !OVERFLOW_STATUSES.has(status)) return undefined;
  const estimatedTokens = estimate();
  return estimatedTokens > windowTokens ? { estimatedTokens, windowTokens } : undefined;
}

export async function generateWithRetry(
  session: SessionHost,
  request: ProviderRequest,
  runId: string,
  options: ResolvedRunOptions,
  signal: AbortSignal,
  requestSecrets: readonly (string | undefined)[] = [],
  turn = 1,
  recordUsage?: RecordTurnUsage,
  toolResults: readonly ToolResult[] = [],
  sendContext: TurnSendContext = {},
): Promise<ProviderTurnResult> {
  const retry = mergeRetry(session.agent.config.retry, options.retry);
  const secrets = [...requestSecrets, ...(retry?.secrets ?? [])];
  // Plan 227 Task 4: a failure after output began is final only when `afterOutput` is off or the failure is
  // not transient. The failed attempt appended nothing; consumers discard its deltas (docs/events.md).
  const afterOutput = retry?.afterOutput !== false;
  const isFinal = (info: ErrorInfo, observable: boolean) => observable && (!afterOutput || !isTransientErrorInfo(info));
  let opening: TurnRetry | undefined;
  const attemptTurn = (attempt: number, willRetry: RetryProbe) => {
    const retried = opening;
    opening = undefined;
    return generateProviderTurn(session, request, runId, signal, secrets, turn, attempt, recordUsage, toolResults, {
      ...(attempt === 1 ? sendContext : {}),
      ...(retried ? { retry: retried } : {}),
      willRetry: (info, observable) => willRetry(info, isFinal(info, observable)),
    });
  };
  return retryLoop(attemptTurn, {
    retry,
    sessionId: session.id,
    runId,
    signal,
    passthrough: (error) =>
      isSteerSoftInterrupt(error) ||
      error instanceof RunLimitError ||
      error instanceof ProviderOverflowRecovery ||
      error instanceof ContextOverflowError,
    classify(error) {
      const failure = error instanceof ProviderTurnFailure ? error : undefined;
      const info = failure ? redactSecrets(failure.info, secrets) : errorToErrorInfo(error, secrets);
      return { info, final: failure ? isFinal(info, failure.observable) : undefined };
    },
    // A retry re-opens the turn: the next attempt's own `turn.started` carries `attempt` and the redacted cause.
    onRetry: (info, delayMs) => {
      opening = { delayMs, error: info };
    },
  });
}

/** The retry decision that opened an attempt, as `turn.started.retry` carries it. */
interface TurnRetry {
  readonly delayMs: number;
  readonly error: ErrorInfo;
}

/** How a turn's first attempt is sent; a retry of it gets neither. */
export interface TurnSendContext {
  /** `true`: a native token count over the model's input cap stops the send. `false`: it is only noted. Absent: the cap is not read. */
  readonly enforceCap?: boolean;
  /** A send that a token count stopped already charged this attempt. */
  readonly charged?: boolean;
}

/** What `generateWithRetry` tells one attempt: why it was opened, and how to ask whether its failure will be retried. */
interface TurnAttemptContext extends TurnSendContext {
  readonly retry?: TurnRetry;
  readonly willRetry?: (info: ErrorInfo, observable: boolean) => Promise<boolean>;
}

export async function generateProviderTurn(
  session: SessionHost,
  request: ProviderRequest,
  runId: string,
  signal: AbortSignal,
  secrets: readonly (string | undefined)[] = [],
  turn = 1,
  attempt = 1,
  recordUsage?: RecordTurnUsage,
  // biome-ignore lint/correctness/noUnusedFunctionParameters: the name is part of the published declaration surface (scripts/compat-baseline/arnilo__prism.txt).
  toolResults: readonly ToolResult[] = [],
  attemptContext: TurnAttemptContext = {},
): Promise<ProviderTurnResult> {
  const run = session.runScope!;
  if (!attemptContext.charged) run.limits.charge("maxProviderAttempts");
  run.limits.charge("maxRequestBytes", requestBytes(request, session.requestPartSizes));
  const startedAt = performance.now();
  const providerId = run.provider?.id ?? request.model.provider;
  const buildMetadata = (extra: Omit<ProviderTurnMetadata, "providerId" | "model"> = {}) =>
    createProviderTurnMetadata(request, providerId, { attempt, ...extra });
  session.emit({
    type: "turn.started",
    sessionId: session.id,
    runId,
    turn,
    metadata: buildMetadata(),
    ...(attemptContext.retry ? { attempt, retry: attemptContext.retry } : {}),
  });
  const content: ContentBlock[] = [];
  const calls: ToolCallContent[] = [];
  const toolDeltas: ToolCallDeltaContent[] = [];
  const callIds = (session.runScope?.toolCallIds ?? new RunToolCallIds()).turn();
  let messageId: string | undefined;
  let started = false;
  let usage: Usage | undefined;
  let nativeStopReason: ProviderStopReason | undefined;
  let usageRecorded = false;
  let effectiveUsage: Usage | undefined;
  let servedModel: ModelConfig | undefined;
  let counter: NativeCounter | undefined;
  let answered: Pick<ProviderTurnMetadata, "response" | "responseModel"> = {};
  // `limits.bufferOutput` (plan 228 Task 2): held until usage is charged; otherwise each delta goes out live.
  const bufferedOutput: import("../../contracts.js").AgentEvent[] | undefined = session.runScope?.limitOutputBuffer ? [] : undefined;
  const emitOutput = (event: import("../../contracts.js").AgentEvent) => {
    if (bufferedOutput) bufferedOutput.push(event);
    else session.emit(event);
  };
  const recordTurnUsage = async (): Promise<Usage | undefined> => {
    if (usageRecorded) return effectiveUsage;
    usageRecorded = true;
    // The seam may return a labeled estimate (plan 091 T2); without a callback the reported value stands.
    effectiveUsage = usage;
    const call: TurnUsageCall = {
      ...(servedModel ? { servedModel } : {}),
      ...(counter?.tokens === undefined ? {} : { countedTokens: counter.tokens }),
      onPriced: (priced) => {
        effectiveUsage = priced;
      },
    };
    effectiveUsage = (await recordUsage?.(usage, turn, attempt, call)) ?? usage;
    return effectiveUsage;
  };
  // On a turn that already ended badly: the breach is answered after `turn.completed`, so the event still goes out.
  const settleTurnUsage = async (): Promise<RunLimitError | undefined> => {
    try {
      await recordTurnUsage();
      return undefined;
    } catch (error) {
      if (error instanceof RunLimitError) return error;
      throw error;
    }
  };
  const turnAbort = new AbortController();
  const cleanupTurn = bridgeAbort(signal, turnAbort);
  run.providerTurnAbort = turnAbort;
  if (run.softInterrupt) {
    run.softInterrupt = false;
    turnAbort.abort(new SteerSoftInterrupt());
  }
  const turnRequest = { ...request, signal: turnAbort.signal };
  let failed = false;
  try {
    throwIfAborted(turnAbort.signal);
    const provider = run.provider!;
    const runtime = tryAgentRuntime(session.agent);
    // The object each provider receives is bound to this run's session and principal, so a credential resolve that
    // passes it on learns who the call is for (`CredentialContext`). Bound at the call, after every `model.call` copy,
    // and revoked when the stream settles.
    const caller = {
      sessionId: session.id,
      principal: session.runScope?.principal ?? session.agent.config.principal,
      signal: turnAbort.signal,
    };
    if (session.agent.config.models?.countTokens === "native") {
      counter = new NativeCounter(
        session,
        caller,
        (request) => estimateRequestInput(request, request.model.model).tokens,
        // Once output has started, a stop could not be recovered from.
        () => (started ? undefined : attemptContext.enforceCap),
      );
    }
    const open = (target: ModelProvider, request: ProviderRequest) =>
      runtime ? runtime.packages.generateFor(target, request, caller) : target.generate(request);
    // Every thinking and server-tool block is stamped with the provider of the request that produced it — this inner
    // request, not the outer one, since a `model.call` handler may answer from another model. The same request names
    // the model to price: a handler can open several streams, and the last one to report usage is the one billed.
    const call = (target: ModelProvider, request: ProviderRequest) => {
      // A `model.call` handler the turn gave up on may still get here: it opens no stream.
      throwIfAborted(turnAbort.signal);
      return stampServed(
        // Counted here, so `model.request`, redaction and every `model.call` handler have already run.
        counter ? counter.stream(target, request, () => open(target, request)) : open(target, request),
        request.model.provider,
        () => {
          servedModel = servedModelOf(turnRequest.model, request.model);
        },
      );
    };
    const stream = await session.hooks().around(
      "model.call",
      turnRequest,
      (request) => Promise.resolve(call(provider, request)),
      // The turn's signal, so a soft-interrupt steer also ends a handler that never returns its stream.
      { sessionId: session.id, runId, signal: turnAbort.signal },
      // The onward path for a handler that picks another model: the registry, no hooks, no metering.
      runtime ? (request) => call(runtime.packages.resolveProvider(request.model), request) : undefined,
    );
    for await (const event of untilAborted(stream, turnAbort.signal)) {
      throwIfAborted(turnAbort.signal);
      run.limits.charge("maxResponseBytes", providerEventBytes(event));
      if (event.type === "error") throw new ProviderTurnFailure(event.error, started);
      if (event.type === "usage") usage = event.usage;
      if (event.type === "done") {
        usage = event.usage ?? usage;
        answered = {
          ...(event.response ? { response: event.response } : {}),
          ...(event.responseModel ? { responseModel: event.responseModel } : {}),
        };
        nativeStopReason = normalizeStopReason(event.stopReason);
        break;
      }
      if (event.type === "message_start") {
        started = true;
        messageId = event.messageId;
        continue;
      }
      if (event.type === "content_delta" || event.type === "tool_call" || event.type === "tool_call_delta") {
        if (!started) {
          started = true;
        }
        if (event.type === "tool_call_delta") {
          // Plan 243 Task 2: session-unique ids before any `message.delta` shows the call.
          const delta = callIds.delta(providerToolCallDeltaContent(event));
          toolDeltas.push(delta);
          emitOutput({ type: "message.delta", sessionId: session.id, runId, content: delta });
          continue;
        }
        const block = event.type === "tool_call" ? callIds.call(event.call) : providerContent(event);
        pushCoalescedContent(content, block);
        if (block.type === "tool_call") calls.push(block);
        emitOutput({ type: "message.delta", sessionId: session.id, runId, content: blockWithoutWire(block) });
      }
    }
    const refused = nativeStopReason === "refusal";
    if (refused) {
      // The vendor may cut a refused reply anywhere, also after a complete call: none of its calls may run.
      calls.length = 0;
      const kept = content.filter((block) => block.type !== "tool_call");
      content.splice(0, content.length, ...kept);
    }
    run.refusal = refused ? (content.length > 0 ? "message" : "empty") : undefined;
    for (const call of refused ? [] : reconstructMissingToolCalls(toolDeltas, calls)) {
      content.push(call);
      calls.push(call);
      emitOutput({ type: "message.delta", sessionId: session.id, runId, content: call });
    }
    callIds.commit();
    // Plan 103 T5: strict refuses a completed turn that reported no usage *before* the usage seam
    // runs, so no estimate is projected, the cost catalog is not consulted, and the fail-closed
    // `recordUsage(undefined)` maxCost breach cannot preempt the refusal. Marking the seam
    // consulted keeps the catch below from re-entering it with the same missing usage.
    if (usage === undefined && session.agent.config.usageEstimation === "strict") {
      usageRecorded = true;
      throw usageMissingFailure(turn);
    }
    await recordTurnUsage();
    if (bufferedOutput) for (const event of bufferedOutput) session.emit(event);
    const latencyMs = Math.round(performance.now() - startedAt);
    session.emit({
      type: "turn.completed",
      sessionId: session.id,
      runId,
      turn,
      metadata: buildMetadata({
        latencyMs,
        ...answered,
        stopReason: normalizeTurnStopReason(nativeStopReason, calls),
        budgets: turnBudgets(session, request.model, effectiveUsage),
        ...cacheMetadata(effectiveUsage),
      }),
      usage: effectiveUsage,
    });
    if (refused) return { content, calls, messageId, started: content.length > 0, usage: effectiveUsage, metadata: { refusal: true } };
    return { content, calls, messageId, started, usage: effectiveUsage };
  } catch (error) {
    failed = true;
    // Ended while its tokens were counted: nothing reached a provider, so there is no usage to estimate.
    if (counter && !counter.sent && usage === undefined) usageRecorded = true;
    if (isSteerSoftInterrupt(error) || isSteerSoftInterrupt(turnAbort.signal.reason)) {
      const breach = await settleTurnUsage();
      const latencyMs = Math.round(performance.now() - startedAt);
      session.emit({
        type: "turn.completed",
        sessionId: session.id,
        runId,
        turn,
        metadata: buildMetadata({
          latencyMs,
          ...answered,
          stopReason: "abort",
          budgets: turnBudgets(session, request.model, effectiveUsage),
          ...cacheMetadata(effectiveUsage),
        }),
        usage: effectiveUsage,
      });
      throw breach ?? new SteerSoftInterrupt();
    }
    const latencyMs = Math.round(performance.now() - startedAt);
    const info = error instanceof ProviderTurnFailure ? redactSecrets(error.info, secrets) : providerError(error, secrets).error;
    const overflow = contextOverflowEvidence(request, info, counter?.tokens);
    // A rejected request was never processed: do not project (or bill) an estimate for it. The retry
    // records the call that actually ran; a provider that did report usage keeps it.
    if (overflow && usage === undefined) usageRecorded = true;
    // Plan 227 Task 4: an attempt the loop will retry projects no estimate either; the retry is the
    // call that gets metered. Usage the provider did report is recorded once, and a final failure
    // keeps its estimate. The policy is asked once; the loop reuses the answer.
    const observable = error instanceof ProviderTurnFailure ? error.observable : started;
    if (usage === undefined && !usageRecorded && (await attemptContext.willRetry?.(info, observable).catch(() => false)))
      usageRecorded = true;
    const breach = await settleTurnUsage();
    session.emit({
      type: "turn.completed",
      sessionId: session.id,
      runId,
      turn,
      metadata: buildMetadata({
        latencyMs,
        httpStatus: readProviderHttpStatus(info),
        ...(info.details?.response ? { response: info.details.response } : {}),
        ...answered,
        stopReason: signal.aborted || turnAbort.signal.aborted ? "abort" : "provider_error",
        budgets: turnBudgets(session, request.model, effectiveUsage),
        ...cacheMetadata(effectiveUsage),
      }),
      usage: effectiveUsage,
      error: info,
    });
    if (breach) throw breach;
    if (overflow) {
      const counts = { ...overflow, ...(started ? { started: true } : {}) };
      if (started) throw new ContextOverflowError(contextOverflowMessage(counts), counts, info);
      throw new ProviderOverflowRecovery(info, counts, counter?.stopped);
    }
    if (error instanceof RunLimitError) throw error;
    if (error instanceof ProviderTurnFailure) throw error;
    throw new ProviderTurnFailure(info, started);
  } finally {
    cleanupTurn();
    // A handler that timed out may have left a stream open: stop it. Here, not in the `catch`, which reads
    // `turnAbort.signal.aborted` to tell an abort from a failure.
    if (failed && !turnAbort.signal.aborted) turnAbort.abort(new Error("Provider turn failed"));
    if (run.providerTurnAbort === turnAbort) run.providerTurnAbort = undefined;
  }
}
