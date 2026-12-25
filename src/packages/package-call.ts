import type {
  AgentConfig,
  AgentEvent,
  JsonValue,
  ModelConfig,
  ModelProvider,
  ModelSpec,
  ProviderEvent,
  ProviderRequest,
  Usage,
} from "../contracts.js";
import type { DecisionCallOptions, DecisionRequest, DecisionResult, DecisionsProvider } from "../contracts-core/decisions.js";
import { type HookBus, HookError } from "../hooks/index.js";
import { servedModelOf, type UsagePricing, withCatalogCost } from "../models/cost-catalog.js";
import { normalizeStopReason } from "../models/events.js";
import { mergeRetry, retryLoop } from "../models/retry.js";
import { type PackageCallSeam, packageCallSeamOf } from "../package-call-seam.js";
import { untilAborted } from "../provider-kit/abort-race.js";
import { errorToErrorInfo, redactSecrets } from "../redaction.js";
import { RunLimitError } from "../run-limits.js";
import { ignore } from "../util/ignore.js";
import type { ModelCallOptions } from "./api.js";
import type { CallerIdentity } from "./loader-types.js";

export interface PackageCallContext {
  readonly bus: HookBus;
  readonly retry: AgentConfig["retry"];
  /** Values resolved through credentials, read live: the array grows during a run. */
  readonly secrets: readonly string[];
  /** The agent's redactor plus `secrets`. */
  readonly redactValue: <T>(value: T) => T;
  readonly generateFor: (provider: ModelProvider, request: ProviderRequest, caller: CallerIdentity) => AsyncIterable<ProviderEvent>;
  readonly resolveProvider: (model: ProviderRequest["model"]) => ModelProvider;
  readonly pricing: UsagePricing;
  readonly emitAgentEvent?: (event: AgentEvent) => void;
}

/** One finished package model call, as its kernel `model.call` event reports it. No message content. */
interface ModelCallReport {
  readonly package: string;
  readonly provider: string;
  readonly model: string;
  readonly outcome: "ok" | "error" | "aborted";
  readonly latencyMs: number;
  readonly usage?: Usage;
  /** Set for a decision call only. */
  readonly kind?: "decision";
}

/** Emits a call's kernel `model.call` event: on the session it was made for, else on the agent. */
function reportModelCall(ctx: PackageCallContext, seam: PackageCallSeam | undefined, sessionId: string, report: ModelCallReport): void {
  const data = report as unknown as JsonValue;
  if (seam) {
    seam.emit({ type: "package.event", sessionId, runId: seam.runId, package: "kernel", name: "model.call", data });
    return;
  }
  const event = {
    type: "package.event",
    sessionId,
    runId: "",
    package: "kernel",
    name: "model.call",
    data: ctx.redactValue(data),
  } as const;
  ctx.bus.observe("package.event", event);
  ctx.emitAgentEvent?.(event);
}

/** Passes `stream` through and tells `served` when it reports the turn's usage, so the call is priced as the model that answered. */
async function* noteServed(stream: AsyncIterable<ProviderEvent>, served: () => void): AsyncIterable<ProviderEvent> {
  for await (const event of stream) {
    if (event.type === "usage" || event.type === "done") served();
    yield event;
  }
}

/**
 * One `models.client` turn (plan 225 Task 5). It runs the same plane as a run turn, minus `context.build`:
 * `model.request`, the agent's redactor, then `model.call` around the provider with the agent's `retry` policy. With a
 * session the hooks run on that session's bus and the call's final usage is charged to its active run. A failure is
 * retried only before the first event reaches the caller; after that the stream cannot be unsent, so a failure
 * surfaces as a redacted `error` event. Stop reasons land on the closed taxonomy. A throwing hook fails the call with
 * `HookError`.
 */
export async function* generatePackageCall(
  ctx: PackageCallContext,
  owner: string,
  model: ModelSpec,
  request: Omit<ProviderRequest, "model">,
  callOptions: ModelCallOptions | undefined,
): AsyncGenerator<ProviderEvent> {
  const { bus, secrets, redactValue, generateFor, resolveProvider } = ctx;
  const session = callOptions?.session;
  const seam = session ? packageCallSeamOf(session) : undefined;
  const hooks = seam?.hooks ?? bus;
  const identity = { sessionId: session?.id ?? "", runId: seam?.runId ?? "" };
  // The call's hooks end with the call, never with the session's live run: the call may be background work, or belong to
  // a hook that records a result after an abort. A call without a signal gets one that never aborts.
  const neverAborts = new AbortController().signal;
  const retry = mergeRetry(ctx.retry, undefined);
  const known = (): readonly string[] => [...secrets, ...((retry?.secrets ?? []) as string[])];
  // The kernel names the caller; a value the package passed, or a transform wrote, never stands.
  const stamp = (candidate: ProviderRequest): ProviderRequest => ({ ...candidate, origin: { kind: "package", package: owner } });
  let outgoing: ProviderRequest = stamp({ ...request, model });
  const requestSecrets: (string | undefined)[] = [];
  if (hooks.has("model.request")) {
    const transformed = await hooks.transform("model.request", outgoing, { ...identity, signal: request.signal ?? neverAborts });
    if (transformed && "request" in transformed) {
      requestSecrets.push(...(transformed.secrets ?? []));
      outgoing = stamp(transformed.request);
    } else if (transformed) {
      outgoing = stamp(transformed);
    }
    // A handler that spreads the model into another one copies its price along.
    outgoing = { ...outgoing, model: servedModelOf(model, outgoing.model) };
  }
  // Redaction runs last, so a transform cannot un-redact. The signal is a live object, not data to scan.
  const { signal, ...plain } = outgoing;
  const scrubbed = redactValue(plain) as Omit<ProviderRequest, "signal">;
  outgoing = { ...(seam?.redactRequest ? seam.redactRequest(scrubbed as ProviderRequest) : scrubbed), ...(signal ? { signal } : {}) };
  const caller: CallerIdentity = { sessionId: session?.id, principal: session?.principal, signal };
  const finalModel = outgoing.model;
  let servedModel: ModelConfig = finalModel;
  const callAny = (candidate: ProviderRequest): AsyncIterable<ProviderEvent> =>
    noteServed(generateFor(resolveProvider(candidate.model), candidate, caller), () => {
      servedModel = servedModelOf(finalModel, candidate.model);
    });
  const startedAt = performance.now();
  const hooked = hooks.has("model.call");
  const callIdentity = { ...identity, signal: signal ?? neverAborts };
  const open = async (): Promise<{ first: IteratorResult<ProviderEvent>; iterator: AsyncIterator<ProviderEvent> }> => {
    const stream = hooked
      ? await hooks.around("model.call", outgoing, (candidate) => Promise.resolve(callAny(candidate)), callIdentity, callAny)
      : callAny(outgoing);
    const iterator = (signal ? untilAborted(stream, signal) : stream)[Symbol.asyncIterator]();
    const first = await iterator.next();
    if (!first.done && first.value.type === "error") {
      // Release the stream (an HTTP body holds its socket) before a retry opens another; the provider error wins.
      await Promise.resolve(iterator.return?.()).catch(ignore("releasing the failed stream is best effort; the provider error wins"));
      throw Object.assign(new Error(first.value.error.message), first.value.error);
    }
    return { first, iterator };
  };

  let usage: Usage | undefined;
  let outcome: "ok" | "error" | "aborted" = "ok";
  let settled = false;
  // Price and report the call, then charge the run, once, whichever way the stream ends. Only a limit breach may throw.
  const settle = async (): Promise<void> => {
    if (settled) return;
    settled = true;
    if (signal?.aborted && outcome === "ok") outcome = "aborted";
    const latencyMs = Math.round(performance.now() - startedAt);
    const priced = usage && (await withCatalogCost(ctx.pricing, servedModel, usage));
    reportModelCall(ctx, seam, identity.sessionId, {
      package: owner,
      provider: finalModel.provider,
      model: finalModel.model,
      outcome,
      latencyMs,
      ...(priced ? { usage: priced.usage } : {}),
    });
    // A failed call owes what its provider reported, as a failed turn does; without a report there is nothing to charge.
    if (seam?.recordUsage && (outcome === "ok" || (outcome === "error" && priced))) await seam.recordUsage(servedModel, priced, outgoing);
  };

  let opened: { first: IteratorResult<ProviderEvent>; iterator: AsyncIterator<ProviderEvent> };
  try {
    opened = await retryLoop(open, {
      retry,
      sessionId: identity.sessionId,
      runId: identity.runId,
      signal: outgoing.signal,
      passthrough: (error) => error instanceof HookError,
      classify: (error) => ({
        info: errorToErrorInfo(error, [...known(), ...requestSecrets.filter((value): value is string => Boolean(value))]),
      }),
    });
  } catch (error) {
    outcome = "error";
    await settle().catch(ignore("a failed usage settle must not mask the open error"));
    throw error;
  }
  const { first, iterator } = opened;
  const next = (event: ProviderEvent): ProviderEvent => {
    if (event.type === "error") return { ...event, error: redactSecrets(event.error, known()) };
    return event.type === "done" && event.stopReason !== undefined
      ? { ...event, stopReason: normalizeStopReason(event.stopReason) }
      : event;
  };
  try {
    let step = first;
    while (!step.done) {
      const event = step.value;
      if (event.type === "usage") usage = event.usage;
      if (event.type === "error") outcome = "error";
      if (event.type === "done") {
        usage = event.usage ?? usage;
        await settle();
      }
      yield next(event);
      step = await iterator.next();
    }
    await settle();
  } catch (error) {
    if (error instanceof RunLimitError) throw error;
    outcome = "error";
    yield { type: "error", error: errorToErrorInfo(error, known()) };
  } finally {
    // A caller that stops at `done` must still close the provider stream (an early `return()` skips the loop).
    await iterator.return?.();
    // A caller that abandons the stream before it ends still owes its usage; a breach was already raised to the run.
    if (!settled) {
      outcome = outcome === "ok" ? "aborted" : outcome;
      await settle().catch(ignore("settling an abandoned stream is best effort; a breach was already raised to the run"));
    }
  }
}

/**
 * The request a decision call is estimated from when its provider reports no usage: its state and question
 * instructions as one user message. Only the run's usage estimator reads it; it is never sent.
 */
function decisionEstimateRequest(model: ModelConfig, request: DecisionRequest): ProviderRequest {
  const parts = [request.state, ...Object.values(request.questions).map((question) => question.instructions)];
  const text = parts.map((part) => (part === undefined ? "" : typeof part === "string" ? part : JSON.stringify(part))).join("\n");
  return { model, messages: [{ id: "decision", role: "user", content: [{ type: "text", text }] }] };
}

/**
 * One `models.decisions` call: decided, priced, reported and charged like a package `generate` call. No
 * `model.request` or `model.call` hook runs, because their payloads are a `ProviderRequest` and a stream. A missing
 * usage report falls back to the run's estimate of the state the call sent.
 */
export async function decidePackageCall(
  ctx: PackageCallContext,
  owner: string,
  model: ModelSpec,
  adapter: DecisionsProvider,
  request: DecisionRequest,
  callOptions: DecisionCallOptions | undefined,
): Promise<DecisionResult> {
  const session = callOptions?.session;
  const seam = session ? packageCallSeamOf(session) : undefined;
  const startedAt = performance.now();
  const result = await adapter.decide(request);
  const latencyMs = Math.round(performance.now() - startedAt);
  const priced = result.usage && (await withCatalogCost(ctx.pricing, model, result.usage));
  reportModelCall(ctx, seam, session?.id ?? "", {
    package: owner,
    kind: "decision",
    provider: model.provider,
    model: model.model,
    outcome: "ok",
    latencyMs,
    ...(priced ? { usage: priced.usage } : {}),
  });
  if (seam?.recordUsage) await seam.recordUsage(model, priced, decisionEstimateRequest(model, request));
  return result;
}
