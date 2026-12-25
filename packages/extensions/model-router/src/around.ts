import { randomUUID } from "node:crypto";
import {
  type HookContext,
  HookError,
  type ModelConfig,
  type PackageAPI,
  type ProviderEvent,
  type ProviderRequest,
  type Usage,
} from "@arnilo/prism";
import type { AgentIdentity } from "@arnilo/prism-extensions/governance";
import type { ModelRouterConfig } from "./config.js";
import { ModelRouterError } from "./router/errors.js";
import { orderCandidates } from "./router/selection.js";
import type { ModelRouter, ModelRouterResolveResult, PaidWorkKind } from "./router/types.js";

const PACKAGE_NAME = "@arnilo/prism-extensions/model-router";

export function isOutputEvent(event: ProviderEvent): boolean {
  return (
    event.type === "content_delta" ||
    event.type === "tool_call_delta" ||
    event.type === "tool_call" ||
    event.type === "message_start" ||
    event.type === "continuation_required"
  );
}

function larger(a: number | undefined, b: number | undefined): number | undefined {
  return (a ?? 0) > (b ?? 0) ? a : b;
}

function mergeUsage(existing: Usage | undefined, delta: Usage | undefined): Usage {
  if (!delta) return existing ?? {};
  if (!existing) return delta;
  const inputTokens = larger(existing.inputTokens, delta.inputTokens);
  const outputTokens = larger(existing.outputTokens, delta.outputTokens);
  const totalTokens = larger(existing.totalTokens, delta.totalTokens);
  const cost = delta.cost !== undefined ? delta.cost : existing.cost;
  return {
    ...delta,
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cost !== undefined ? { cost } : {}),
  };
}

function usageTokens(usage: Usage | undefined): number | undefined {
  if (!usage) return undefined;
  if (usage.totalTokens !== undefined) return usage.totalTokens;
  if (usage.inputTokens === undefined && usage.outputTokens === undefined) return undefined;
  return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
}

/**
 * The code of the error the kernel yields when its own token count stopped a request (`models.countTokens: "native"`):
 * no provider was called, and the kernel sends the turn once more after it compacted.
 */
const REQUEST_NOT_SENT = "request_not_sent";

type SettleOutcome = "success" | "error" | "abort" | "early_close";

/** An admission whose request was not sent, kept for the turn's next send. */
interface HeldAdmission {
  readonly runId: string | undefined;
  readonly attempt: AttemptState;
  /** The order `attemptIndex` points into; a sticky choice made since then may differ. */
  readonly candidateList: readonly ModelConfig[];
  readonly attemptIndex: number;
}

/** The model a session last got an answer from, for the identity it was chosen under. */
interface StickyChoice {
  readonly owner: string;
  readonly model: ModelConfig;
}

/** One routed turn: the request, its candidates, and what carries from one attempt to the next. */
interface RouteState {
  readonly prism: PackageAPI<ModelRouterConfig>;
  readonly router: ModelRouter;
  readonly request: ProviderRequest;
  readonly next: (req: ProviderRequest) => Promise<AsyncIterable<ProviderEvent>>;
  readonly context: HookContext;
  readonly identity: AgentIdentity;
  candidateList: readonly ModelConfig[];
  /** The first candidate is the session's sticky model: it is resolved alone, so no ranking can move it. */
  readonly stickyFirst: boolean;
  readonly taskId: string | undefined;
  readonly kind: PaidWorkKind | undefined;
  /** By session id: a session has one active run. */
  readonly held: Map<string, HeldAdmission>;
  /** By session id; absent unless the config is sticky and the request is the session's own. */
  readonly sticky: Map<string, StickyChoice> | undefined;
  attemptIndex: number;
  attemptCount: number;
  lastAttemptError: unknown;
  calledNext: boolean;
}

/** One attempt: the selection `resolve` made and the flags its stream sets for `settleAttempt`. */
interface AttemptState {
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly selection: ModelRouterResolveResult;
  readonly selectedModel: ModelConfig;
  /** The amounts `resolve` reserved; charged as unknown usage when a commit cannot be recorded. */
  readonly requestMaxTokens: number | undefined;
  readonly requestMaxCostUsd: number | undefined;
  readonly start: number;
  hasEmittedOutput: boolean;
  usage: Usage | undefined;
  invocationError: unknown;
  streamAborted: boolean;
  shouldFallback: boolean;
  settled: boolean;
}

/** `"returned"` ends the turn; `"fallback"` moves on to the next candidate. */
type AttemptEnd = "returned" | "fallback";

function toHookError(error: unknown): unknown {
  if (error instanceof ModelRouterError) {
    return new HookError(error.message, { owner: PACKAGE_NAME, hook: "model.call", code: error.code });
  }
  return error;
}

function isSameModel(a: ModelConfig | undefined, b: ModelConfig): boolean {
  return a?.provider === b.provider && a.model === b.model;
}

/** Everything budgets are kept by, so one principal's sticky choice never steers another's request. */
function ownerKey(identity: AgentIdentity): string {
  return JSON.stringify([identity.tenantId, identity.accountId, identity.userId, identity.principal.id]);
}

function hasNextCandidate(route: RouteState): boolean {
  return route.attemptIndex < route.candidateList.length;
}

function canFallback(route: RouteState, attempt: AttemptState): boolean {
  return !attempt.hasEmittedOutput && hasNextCandidate(route);
}

function emitAttemptError(route: RouteState, attempt: AttemptState, error: unknown): void {
  route.context.emit("router.decision", {
    candidate: { provider: attempt.selectedModel.provider, model: attempt.selectedModel.model },
    outcome: "error",
    reason: String(error),
    attempt: attempt.attemptNumber,
    attemptId: attempt.attemptId,
  });
}

/** Takes the admission a stopped send of this run left. The turn already passed the rate limit, budget and circuit with it. */
async function takeHeld(route: RouteState): Promise<AttemptState | undefined> {
  const { sessionId, runId } = route.context;
  // A compactor's own call comes between the two sends; it is another request.
  if (route.request.origin?.kind === "package") return undefined;
  const held = route.held.get(sessionId);
  route.held.delete(sessionId);
  if (held && held.runId !== runId) {
    // That run ended before its next send: give its reservation back.
    await settleAttempt(route, held.attempt, "early_close");
    return undefined;
  }
  if (!held) return undefined;
  route.candidateList = held.candidateList;
  route.attemptIndex = held.attemptIndex;
  route.attemptCount = held.attempt.attemptNumber;
  return { ...held.attempt, start: Date.now(), invocationError: undefined, usage: undefined };
}

/**
 * Resolves the next candidate: resolution, fallback list, circuit and budget admission. Returns `undefined` when the
 * candidate is denied and another remains; throws the denial when none does.
 */
async function selectCandidate(route: RouteState): Promise<AttemptState | undefined> {
  const { request, candidateList } = route;
  const primaryCandidate = candidateList[route.attemptIndex]!;
  const remainingFallbacks = route.stickyFirst && route.attemptIndex === 0 ? [] : candidateList.slice(route.attemptIndex + 1);
  route.attemptIndex++;
  route.attemptCount++;
  const attemptNumber = route.attemptCount;
  const attemptId = randomUUID();
  request.signal?.throwIfAborted();
  const requestMaxTokens = (request.options?.extra?.maxTokens as number | undefined) ?? primaryCandidate.limits?.maxOutputTokens;
  const requestMaxCostUsd = request.options?.extra?.maxCostUsd as number | undefined;

  let selection: ModelRouterResolveResult;
  try {
    selection = await route.router.resolve({
      model: primaryCandidate,
      identity: route.identity,
      fallbacks: remainingFallbacks,
      residency: route.prism.config.residency,
      maxTokens: requestMaxTokens,
      maxCostUsd: requestMaxCostUsd,
      taskId: route.taskId,
      kind: route.kind,
      attemptId,
      signal: request.signal,
    });
  } catch (resolveError) {
    route.lastAttemptError = resolveError;
    route.context.emit("router.decision", {
      candidate: { provider: primaryCandidate.provider, model: primaryCandidate.model },
      outcome: "denied",
      reason: resolveError instanceof ModelRouterError ? resolveError.code : String(resolveError),
      attempt: attemptNumber,
      attemptId,
    });
    if (hasNextCandidate(route)) return undefined;
    throw toHookError(resolveError);
  }

  const selectedModel = selection.model;
  const selectedIdx = candidateList.findIndex((c) => isSameModel(c, selectedModel));
  if (selectedIdx >= route.attemptIndex) {
    route.attemptIndex = selectedIdx + 1;
  }

  route.context.emit("router.decision", {
    candidate: { provider: selectedModel.provider, model: selectedModel.model },
    outcome: "selected",
    attempt: attemptNumber,
    attemptId,
  });

  return {
    attemptId,
    attemptNumber,
    selection,
    selectedModel,
    requestMaxTokens,
    requestMaxCostUsd,
    start: Date.now(),
    hasEmittedOutput: false,
    usage: undefined,
    invocationError: undefined,
    streamAborted: false,
    shouldFallback: false,
    settled: false,
  };
}

function noteUsageFailure(route: RouteState, attempt: AttemptState, error: unknown): void {
  const code = error instanceof ModelRouterError ? error.code : "ERR_PRISM_MODEL_ROUTER_STATE";
  route.prism.status.note(
    "warn",
    `model router could not record usage for ${attempt.selectedModel.provider}/${attempt.selectedModel.model}: ${code}`,
  );
}

async function recordCircuitOutcome(route: RouteState, attempt: AttemptState, outcome: SettleOutcome): Promise<void> {
  if (attempt.selection.circuitProbeToken) {
    route.context.emit("router.decision", {
      candidate: { provider: attempt.selectedModel.provider, model: attempt.selectedModel.model },
      probe: true,
      outcome,
      attempt: attempt.attemptNumber,
      attemptId: attempt.attemptId,
    });
  }
  // A caller's abort and an early close say nothing about the provider: no circuit outcome, no
  // latency sample. A half-open probe token left unsettled expires after `cooldownMs`.
  const success = { success: true, error: false, abort: undefined, early_close: undefined }[outcome];
  if (success === undefined) return;
  const { selection, selectedModel } = attempt;
  try {
    await route.router.recordOutcome({
      identity: route.identity,
      provider: selectedModel.provider,
      model: selectedModel.model,
      success,
      ...(selection.circuitProbeToken ? { circuitProbeToken: selection.circuitProbeToken } : {}),
      latencyMs: Math.max(0, Date.now() - attempt.start),
    });
  } catch {
    // best-effort outcome recording
  }
}

async function settleReserved(route: RouteState, attempt: AttemptState, outcome: SettleOutcome): Promise<void> {
  const { router, identity, taskId, kind } = route;
  const { selectedModel, attemptId } = attempt;
  const budgetReservation = attempt.selection.budgetReservation!;
  const model = { identity, provider: selectedModel.provider, model: selectedModel.model, taskId, kind };
  if (!attempt.hasEmittedOutput && outcome !== "success") {
    try {
      await router.releaseBudget({ ...model, budgetReservation });
    } catch {
      // best-effort budget release
    }
    return;
  }
  const tokens = usageTokens(attempt.usage);
  const costUsd = attempt.usage?.cost;
  try {
    await router.recordUsage({ ...model, tokens, costUsd, budgetReservation, attemptId });
  } catch (usageErr) {
    // The provider served (and billed) this response: failing the turn would hide it and
    // un-spend nothing. Charge the reserved amount as unknown usage, best effort, and say so.
    try {
      await router.recordUsage({
        ...model,
        tokens: attempt.requestMaxTokens ?? tokens,
        costUsd: attempt.requestMaxCostUsd ?? costUsd,
        attemptId,
      });
    } catch {
      // the note below reports the lost usage
    }
    noteUsageFailure(route, attempt, usageErr);
  }
}

async function settleUnreserved(route: RouteState, attempt: AttemptState, outcome: SettleOutcome): Promise<void> {
  if (outcome !== "success" && !attempt.hasEmittedOutput) return;
  const tokens = usageTokens(attempt.usage);
  const costUsd = attempt.usage?.cost;
  if (tokens === undefined && costUsd === undefined) return;
  try {
    await route.router.recordUsage({
      identity: route.identity,
      provider: attempt.selectedModel.provider,
      model: attempt.selectedModel.model,
      tokens,
      costUsd,
      taskId: route.taskId,
      kind: route.kind,
      attemptId: attempt.attemptId,
    });
  } catch (usageErr) {
    noteUsageFailure(route, attempt, usageErr);
  }
}

/** An answer makes its model the session's; a provider error forgets it. An abort or early close says nothing. */
function rememberChoice(route: RouteState, attempt: AttemptState, outcome: SettleOutcome): void {
  const { sessionId } = route.context;
  if (outcome === "success") {
    route.sticky?.set(sessionId, { owner: ownerKey(route.identity), model: attempt.selectedModel });
  } else if (outcome === "error" && isSameModel(route.sticky?.get(sessionId)?.model, attempt.selectedModel)) {
    route.sticky?.delete(sessionId);
  }
}

/**
 * Settles an attempt once: the circuit outcome (success and error only), then the budget — a reservation with no
 * output on a non-success is released, otherwise usage is committed; a commit that fails never fails the turn.
 */
async function settleAttempt(route: RouteState, attempt: AttemptState, outcome: SettleOutcome): Promise<void> {
  if (attempt.settled) return;
  attempt.settled = true;
  rememberChoice(route, attempt, outcome);
  await recordCircuitOutcome(route, attempt, outcome);
  if (attempt.selection.budgetReservation) {
    await settleReserved(route, attempt, outcome);
  } else {
    await settleUnreserved(route, attempt, outcome);
  }
}

/** Calls the selected model. Returns `"fallback"` when the call fails and another candidate remains. */
async function openAttemptStream(route: RouteState, attempt: AttemptState): Promise<AsyncIterable<ProviderEvent> | "fallback"> {
  const { request, context } = route;
  const adaptedRequest: ProviderRequest = { ...request, model: attempt.selectedModel };
  const transform = attempt.selection.modelRequestTransform;
  const finalRequest = transform ? await transform(adaptedRequest) : adaptedRequest;
  try {
    if (attempt.selectedModel.provider === request.model.provider && !route.calledNext) {
      route.calledNext = true;
      return await route.next(finalRequest);
    }
    // The terminal for any model: unhooked and unmetered, so routing never re-enters `model.call`.
    if (!context.call) throw new Error("model-router: the hook context carries no onward call");
    return context.call(finalRequest);
  } catch (callErr) {
    attempt.invocationError = callErr;
    if (request.signal?.aborted) {
      await settleAttempt(route, attempt, "abort");
      throw callErr;
    }
    await settleAttempt(route, attempt, "error");
    emitAttemptError(route, attempt, callErr);
    route.lastAttemptError = callErr;
    if (hasNextCandidate(route)) return "fallback";
    throw callErr;
  }
}

function throwIfStreamAborted(route: RouteState, attempt: AttemptState): void {
  const signal = route.request.signal;
  if (!signal?.aborted) return;
  attempt.streamAborted = true;
  throw signal.reason ?? new Error("aborted");
}

/** The next inner event, or `undefined` when the stream failed before output and the attempt falls back. */
async function nextInnerEvent(
  route: RouteState,
  attempt: AttemptState,
  iterator: AsyncIterator<ProviderEvent>,
): Promise<IteratorResult<ProviderEvent> | undefined> {
  try {
    return await iterator.next();
  } catch (nextErr) {
    attempt.invocationError = nextErr;
    // The caller's signal fired: a provider surfacing that abort as an error is not a failure.
    if (route.request.signal?.aborted) {
      attempt.streamAborted = true;
      throw nextErr;
    }
    if (canFallback(route, attempt)) {
      attempt.shouldFallback = true;
      return undefined;
    }
    throw nextErr;
  }
}

async function observeEvent(route: RouteState, attempt: AttemptState, event: ProviderEvent): Promise<void> {
  if (event.type === "usage") {
    attempt.usage = mergeUsage(attempt.usage, event.usage);
  } else if (event.type === "done") {
    if (event.usage) attempt.usage = mergeUsage(attempt.usage, event.usage);
    await settleAttempt(route, attempt, "success");
  }
  if (isOutputEvent(event)) {
    attempt.hasEmittedOutput = true;
  }
}

/** Relays the inner stream until it ends, errors, or (before any output) sets `shouldFallback`. */
async function* pumpAttempt(
  route: RouteState,
  attempt: AttemptState,
  iterator: AsyncIterator<ProviderEvent>,
): AsyncGenerator<ProviderEvent, void> {
  while (true) {
    throwIfStreamAborted(route, attempt);
    const result = await nextInnerEvent(route, attempt, iterator);
    if (result === undefined) return;
    throwIfStreamAborted(route, attempt);
    if (result.done) return;
    const event = result.value;
    if (event.type === "error" && event.error.code === REQUEST_NOT_SENT) {
      // Not a provider failure: no circuit outcome and no fallback. The admission waits for the kernel's next send.
      attempt.settled = true;
      const { sessionId, runId } = route.context;
      route.held.set(sessionId, {
        runId,
        attempt: { ...attempt, settled: false },
        candidateList: route.candidateList,
        attemptIndex: route.attemptIndex,
      });
      yield event;
      return;
    }
    if (event.type === "error") {
      attempt.invocationError = event.error;
      if (canFallback(route, attempt)) {
        attempt.shouldFallback = true;
        return;
      }
      // Settled here: the consumer stops reading at an error event. A request over the model's window says nothing
      // about the provider's health, and the kernel compacts and sends it again.
      await settleAttempt(route, attempt, event.error.failureClass === "context_overflow" ? "early_close" : "error");
      yield event;
      return;
    }
    await observeEvent(route, attempt, event);
    yield event;
  }
}

async function finishAttempt(route: RouteState, attempt: AttemptState): Promise<AttemptEnd> {
  if (attempt.shouldFallback) {
    await settleAttempt(route, attempt, "error");
    emitAttemptError(route, attempt, attempt.invocationError);
    route.lastAttemptError = attempt.invocationError;
    return "fallback";
  }
  await settleAttempt(route, attempt, attempt.invocationError ? "error" : "success");
  return "returned";
}

async function failAttempt(route: RouteState, attempt: AttemptState, error: unknown): Promise<AttemptEnd> {
  const signal = route.request.signal;
  if (attempt.streamAborted || (signal?.aborted && error === signal.reason)) {
    await settleAttempt(route, attempt, "abort");
  } else if (attempt.shouldFallback) {
    await settleAttempt(route, attempt, "error");
    return "fallback";
  } else {
    await settleAttempt(route, attempt, "error");
  }
  throw error;
}

/** One attempt's stream. A consumer that stops early settles it as `early_close`; the inner iterator is always closed. */
async function* streamAttempt(route: RouteState, attempt: AttemptState): AsyncGenerator<ProviderEvent, AttemptEnd> {
  const stream = await openAttemptStream(route, attempt);
  if (stream === "fallback") return "fallback";
  const iterator = stream[Symbol.asyncIterator]();
  try {
    yield* pumpAttempt(route, attempt, iterator);
    return await finishAttempt(route, attempt);
  } catch (iterErr) {
    return await failAttempt(route, attempt, iterErr);
  } finally {
    if (!attempt.settled) {
      await settleAttempt(route, attempt, "early_close");
    }
    try {
      await iterator.return?.();
    } catch {
      // ignore iterator close error
    }
  }
}

function resolveIdentity(prism: PackageAPI<ModelRouterConfig>, context: HookContext): AgentIdentity {
  const governanceIdentity = prism.services.consume<{ get(sessionId: string): AgentIdentity | undefined }>("governance.identity");
  const verifiedIdentity = governanceIdentity?.get(context.sessionId);
  return (
    verifiedIdentity ?? {
      tenantId: context.session?.principal?.id ?? "__default__",
      principal: {
        id: context.session?.principal?.id ?? "__default__",
        kind: context.session?.principal?.kind ?? "agent",
      },
      scopes: ["model:route"],
      verified: true,
      issuedAt: new Date().toISOString(),
    }
  );
}

function buildCandidateList(request: ProviderRequest, candidateConfigs: readonly ModelConfig[]): ModelConfig[] {
  // A package's side call (a compactor's summary, a classifier) keeps the model its package chose: the router meters
  // it (budgets, rate limits, circuit state) but never reselects or falls back to another model for it.
  if (request.origin?.kind === "package") return [request.model as ModelConfig];
  const candidateList = [...candidateConfigs];
  const rawFallbacks = request.options?.extra?.fallbacks as readonly ModelConfig[] | undefined;
  for (const fb of rawFallbacks ?? []) {
    if (!candidateList.some((c) => c.provider === fb.provider && c.model === fb.model)) {
      candidateList.push(fb);
    }
  }
  return candidateList;
}

export function createModelCallAroundHandler(
  prism: PackageAPI<ModelRouterConfig>,
  router: ModelRouter,
  candidateConfigs: readonly ModelConfig[],
  /** By `provider/model`; given only when candidates are tried by tier. */
  tiers?: ReadonlyMap<string, number>,
) {
  const held = new Map<string, HeldAdmission>();
  const stickyChoices = prism.config.sticky ? new Map<string, StickyChoice>() : undefined;
  if (stickyChoices) prism.hooks.on("session.closed", (event) => void stickyChoices.delete(event.sessionId));
  return async (
    request: ProviderRequest,
    next: (req: ProviderRequest) => Promise<AsyncIterable<ProviderEvent>>,
    context: HookContext,
  ): Promise<AsyncIterable<ProviderEvent>> => {
    request.signal?.throwIfAborted();
    const identity = resolveIdentity(prism, context);
    // A package's side call keeps its own model, so it neither reads nor moves the session's.
    const sticky = request.origin?.kind === "package" ? undefined : stickyChoices;
    const remembered = sticky?.get(context.sessionId);
    const preferred = remembered?.owner === ownerKey(identity) ? remembered.model : undefined;
    const candidateList = orderCandidates(buildCandidateList(request, candidateConfigs), { tiers, first: preferred });
    const route: RouteState = {
      prism,
      router,
      request,
      next,
      context,
      identity,
      candidateList,
      stickyFirst: candidateList[0] !== undefined && isSameModel(preferred, candidateList[0]),
      taskId: typeof request.metadata?.taskId === "string" ? request.metadata.taskId : undefined,
      kind: request.metadata?.kind as PaidWorkKind | undefined,
      held,
      sticky,
      attemptIndex: 0,
      attemptCount: 0,
      lastAttemptError: undefined,
      calledNext: false,
    };

    return (async function* generateRoutedTurn(): AsyncIterable<ProviderEvent> {
      const admitted = await takeHeld(route);
      if (admitted && (yield* streamAttempt(route, admitted)) === "returned") return;
      while (hasNextCandidate(route)) {
        const attempt = await selectCandidate(route);
        if (!attempt) continue;
        if ((yield* streamAttempt(route, attempt)) === "returned") return;
      }
      if (route.lastAttemptError) throw toHookError(route.lastAttemptError);
    })();
  };
}
