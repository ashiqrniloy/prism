import type { AgentEvent, EventOrigin, JsonObject, JsonValue, Message, Session, Usage } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import { boundContent, boundMessages, messageContent, storedToolResult, toolResultContent } from "./content.js";
import { originAttributes } from "./origin.js";

export type PrismSpanStatus = "ok" | "error";
export type PrismSpanKind = "internal" | "client";
export type PrismContext = unknown;

/**
 * A span attribute value: a scalar, a string array (OpenTelemetry `string[]`, e.g. `gen_ai.response.finish_reasons`),
 * or, for exported content on an SDK that takes it, a JSON object or array.
 */
export type PrismAttributeValue = string | number | boolean | readonly JsonValue[] | JsonObject;

export interface PrismSpan {
  setAttribute(key: string, value: PrismAttributeValue): void;
  setStatus(code: PrismSpanStatus, message?: string): void;
  addEvent?(name: string, attributes?: Readonly<Record<string, string | number | boolean>>): void;
  spanContext?(): { readonly traceId: string; readonly spanId: string };
  /** `endTime` (epoch milliseconds) is set when the span ended before this call. */
  end(endTime?: number): void;
}

export interface PrismTracer {
  startSpan(
    name: string,
    options?: {
      readonly attributes?: Readonly<Record<string, string | number | boolean>>;
      readonly kind?: PrismSpanKind;
      readonly parent?: PrismSpan;
      readonly parentContext?: PrismContext;
      /** A W3C trace id (32 lowercase hex, not all zeros) for the new root span. */
      readonly traceId?: string;
    },
  ): PrismSpan;
}

export interface PrismCounter {
  add(value: number, attributes?: Readonly<Record<string, string>>): void;
}
export interface PrismHistogram {
  record(value: number, attributes?: Readonly<Record<string, string>>): void;
}
export interface PrismMeter {
  createCounter(name: string, options?: { readonly description?: string; readonly unit?: string }): PrismCounter;
  createHistogram(name: string, options?: { readonly description?: string; readonly unit?: string }): PrismHistogram;
}

export interface TraceReference {
  readonly runId: string;
  readonly traceId: string;
}
export interface TelemetryFieldPolicyInput {
  readonly path: string;
  readonly label?: string;
  readonly kind: "string" | "number" | "boolean" | "null" | "array" | "object";
  readonly destination: string;
  readonly direction: "inbound" | "outbound";
  readonly tenantId?: string;
  readonly purpose?: string;
}

export interface TelemetryFieldPolicyDecision {
  readonly action: "allow" | "redact" | "tokenize" | "deny";
  readonly reason?: string;
}

/** Structural match for the root package's `FieldPolicy` (no package dependency). */
export type TelemetryFieldPolicy = (input: TelemetryFieldPolicyInput) => TelemetryFieldPolicyDecision;

export interface OpenTelemetryInstrumentationOptions {
  readonly enabled?: boolean;
  readonly tracer?: PrismTracer;
  readonly meter?: PrismMeter;
  readonly parentContext?: PrismContext | ((event: Extract<AgentEvent, { type: "run.started" }>) => PrismContext | undefined);
  readonly onTraceReference?: (reference: TraceReference) => void;
  readonly maxTraceReferences?: number;
  readonly onExporterError?: (error: unknown) => void;
  /** Field policy applied to exported span attributes/events; deny drops, redact masks, tokenize hashes. */
  readonly fieldPolicy?: TelemetryFieldPolicy;
  /** Adds token counts, cost, the stop reason, and what the provider's response named to chat spans. Never message text. */
  readonly includeUsage?: boolean;
  /**
   * Exports the run's input, its last assistant message, and tool arguments and results as span attributes. The caller
   * hands over events that are already redacted. Input and tool results need {@link AgentEventContext.runMessages}. Off
   * when absent.
   */
  readonly content?: InstrumentationContentOptions;
  /** Opt-in labels of the `prism.cost` metric. */
  readonly metricLabels?: { readonly tenant?: boolean };
  /** Dotted `Usage.metadata` paths exported as `prism.usage.<path>` (allowlist, plan 214 Task 4). */
  readonly usageMetadata?: readonly string[];
}

export interface InstrumentationContentOptions {
  /** The most JSON bytes one content attribute carries. */
  readonly maxBytes: number;
  /** Sends objects and arrays as they are, for an SDK that accepts them; otherwise as a JSON string. Default `false`. */
  readonly structured?: boolean;
}

/** What the caller knows about an event besides the event. */
export interface AgentEventContext {
  readonly tenantId?: string;
  /** The messages the run has stored so far, redacted. Read only when `content` is on: at the first turn, and after each tool round. */
  readonly runMessages?: () => Promise<readonly Message[]>;
}

export interface RunFeedbackTelemetry {
  readonly runId: string;
  readonly rating?: number;
  readonly hasComment: boolean;
  readonly tagCount: number;
  readonly scorerCount: number;
  readonly evaluationCount: number;
}
export interface EvaluationTelemetry {
  readonly runId: string;
  readonly name?: string;
  readonly status: "scored" | "skipped" | "failed";
  readonly score?: number;
  readonly hasReason: boolean;
}
// Plan 174 Task 9: the 0.12 supervisor that produced `child` is gone, so the delegation seam carries the
// child's `origin` (K3) instead — the same record every catalog event uses, not a bespoke child id.
export type DelegationTelemetry =
  | { readonly type: "started"; readonly runId: string; readonly delegationId: string; readonly origin: EventOrigin }
  | {
      readonly type: "finished" | "error" | "rejected";
      readonly runId: string;
      readonly delegationId: string;
      readonly origin: EventOrigin;
      readonly message?: string;
    };

export interface OpenTelemetryInstrumentation {
  readonly enabled: boolean;
  handleAgentEvent(event: AgentEvent, context?: AgentEventContext): void;
  handleDelegation(event: DelegationTelemetry): void;
  handleRunFeedback(feedback: RunFeedbackTelemetry): void;
  handleEvaluation(evaluation: EvaluationTelemetry): void;
  traceId(runId: string): string | undefined;
  attachSession(session: Pick<Session, "id" | "subscribe">): () => void;
}

export interface RecordedSpan {
  readonly name: string;
  readonly kind?: PrismSpanKind;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly attributes: Record<string, PrismAttributeValue>;
  readonly status?: { readonly code: PrismSpanStatus; readonly message?: string };
  readonly ended: boolean;
  readonly events: readonly { readonly name: string; readonly attributes: Record<string, string | number | boolean> }[];
}
interface MutableRecordedSpan extends Omit<RecordedSpan, "events"> {
  attributes: Record<string, PrismAttributeValue>;
  status?: { code: PrismSpanStatus; message?: string };
  ended: boolean;
  events: { name: string; attributes: Record<string, string | number | boolean> }[];
}
export interface RecordedMetric {
  readonly name: string;
  readonly kind: "counter" | "histogram";
  readonly value: number;
  readonly attributes: Record<string, string>;
}
export interface InMemoryTelemetry {
  readonly tracer: PrismTracer;
  readonly meter: PrismMeter;
  readonly spans: readonly RecordedSpan[];
  readonly metrics: readonly RecordedMetric[];
  clear(): void;
}

let memoryId = 0;
const hex = (length: number) => (++memoryId).toString(16).padStart(length, "0").slice(-length);
const W3C_TRACE_ID = /^[0-9a-f]{32}$/;
const ZERO_TRACE_ID = "00000000000000000000000000000000";
const isW3cTraceId = (value: string | undefined): value is string =>
  value !== undefined && W3C_TRACE_ID.test(value) && value !== ZERO_TRACE_ID;
export function createInMemoryTelemetry(): InMemoryTelemetry {
  const spans: MutableRecordedSpan[] = [];
  const metrics: RecordedMetric[] = [];
  const tracer: PrismTracer = {
    startSpan(name, options) {
      const parent = options?.parent?.spanContext?.();
      const record: MutableRecordedSpan = {
        name,
        kind: options?.kind,
        traceId: parent?.traceId ?? (isW3cTraceId(options?.traceId) ? options.traceId : hex(32)),
        spanId: hex(16),
        parentSpanId: parent?.spanId,
        attributes: { ...(options?.attributes ?? {}) },
        ended: false,
        events: [],
      };
      spans.push(record);
      return {
        setAttribute: (key, value) => {
          record.attributes[key] = value;
        },
        setStatus: (code, message) => {
          record.status = { code, message };
        },
        addEvent: (eventName, attributes) => {
          record.events.push({ name: eventName, attributes: { ...(attributes ?? {}) } });
        },
        spanContext: () => ({ traceId: record.traceId, spanId: record.spanId }),
        end: () => {
          record.ended = true;
        },
      };
    },
  };
  const meter: PrismMeter = {
    createCounter: (name) => ({
      add: (value, attributes) => metrics.push({ name, kind: "counter", value, attributes: { ...(attributes ?? {}) } }),
    }),
    createHistogram: (name) => ({
      record: (value, attributes) => metrics.push({ name, kind: "histogram", value, attributes: { ...(attributes ?? {}) } }),
    }),
  };
  return {
    tracer,
    meter,
    get spans() {
      return spans;
    },
    get metrics() {
      return metrics;
    },
    clear() {
      spans.length = metrics.length = 0;
    },
  };
}

export type ActiveSpan = { span: PrismSpan; sessionId: string; runId: string };
export const spanKey = (...parts: (string | number)[]) => parts.join(":");
const key = spanKey;
const attrs = (value: Record<string, string>) => value;

/** Applies the telemetry field policy to one attribute record; unchanged when absent. */
function policyAttrs<V extends PrismAttributeValue>(
  input: Record<string, V>,
  policy: TelemetryFieldPolicy | undefined,
  destination: string,
): Record<string, V> {
  if (!policy) return input;
  const out: Record<string, V> = {};
  for (const [path, value] of Object.entries(input)) {
    const kind = (Array.isArray(value) ? "array" : typeof value) as TelemetryFieldPolicyInput["kind"];
    let decision: TelemetryFieldPolicyDecision;
    try {
      decision = policy({ path, kind, destination, direction: "outbound" });
    } catch {
      continue; // policy error on telemetry: drop the attribute, never echo the value
    }
    if (decision.action === "allow") out[path] = value;
    else if (decision.action === "redact") out[path] = "[REDACTED]" as V;
    else if (decision.action === "tokenize" && typeof value === "string") out[path] = `tok_${hashToken(path, value)}` as V;
    // deny (and unparseable) attributes are dropped
  }
  return out;
}

/** The policy for metric labels. A token is unique per value, so as a label it would open a new series per sample. */
function labelPolicy(policy: TelemetryFieldPolicy | undefined): TelemetryFieldPolicy | undefined {
  if (!policy) return undefined;
  return (input) => {
    const decision = policy(input);
    return decision.action === "tokenize" ? { action: "deny" } : decision;
  };
}

/** How long a dispose waits for a store read that a tool result needs. */
const FLUSH_TIMEOUT_MS = 5_000;

/** Longest allowlisted path; anything longer is ignored rather than exported. */
const USAGE_PATH_LIMIT = 128;

/** Reads a dotted scalar out of `Usage.metadata`; objects and arrays never become attributes. */
function usagePath(metadata: unknown, path: string): string | number | boolean | undefined {
  let current: unknown = metadata;
  for (const part of path.split(".")) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === "string" || typeof current === "number" || typeof current === "boolean" ? current : undefined;
}

/** What a finished turn adds to its chat span. Names follow the OpenTelemetry GenAI conventions, v0.1.0. */
function chatResultAttributes(
  { metadata, usage }: Extract<AgentEvent, { type: "turn.completed" }>,
  usageMetadata: readonly string[] = [],
): Record<string, PrismAttributeValue> {
  const requestId = metadata.response?.requestId;
  const known: Record<string, PrismAttributeValue | undefined> = {
    "gen_ai.response.model": metadata.responseModel,
    // The provider's HTTP request id, which is not the completion id that `gen_ai.response.id` names.
    "prism.response.request_id": typeof requestId === "string" ? requestId : undefined,
    "gen_ai.response.finish_reasons": metadata.stopReason ? [String(metadata.stopReason)] : undefined,
    "gen_ai.usage.input_tokens": usage?.inputTokens,
    "gen_ai.usage.output_tokens": usage?.outputTokens,
    "gen_ai.usage.cache_read.input_tokens": usage?.cacheReadTokens || undefined,
    "gen_ai.usage.cache_write.input_tokens": usage?.cacheWriteTokens || undefined,
    "prism.cost": usage?.cost,
    "prism.cost.currency": usage?.cost === undefined ? undefined : usage.currency,
  };
  for (const path of usageMetadata) {
    if (path !== "" && path.length <= USAGE_PATH_LIMIT) known[`prism.usage.${path}`] = usagePath(usage?.metadata, path);
  }
  return Object.fromEntries(Object.entries(known).filter((entry): entry is [string, PrismAttributeValue] => entry[1] !== undefined));
}

let tokenSeq = 0;
function hashToken(path: string, value: string): string {
  let hash = 0x811c9dc5;
  const text = `${path}\u0000${value}`;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  tokenSeq += 1;
  return `${(hash >>> 0).toString(16).padStart(8, "0")}${tokenSeq.toString(36)}`;
}

/**
 * The span bookkeeping behind an instrumentation: active spans, run start times, and trace references.
 * `prism-core`'s workflow instrumentation builds on the same state so agent spans nest under workflow spans.
 */
export interface SpanTracker {
  readonly enabled: boolean;
  readonly tracer: PrismTracer | undefined;
  readonly meter: PrismMeter | undefined;
  readonly options: OpenTelemetryInstrumentationOptions;
  readonly active: Map<string, ActiveSpan>;
  readonly startedAt: Map<string, number>;
  safe(fn: () => void): void;
  /** Ends one span; `attributes` are set before the status. */
  finish(spanKey: string, status: PrismSpanStatus, message?: string, attributes?: Readonly<Record<string, PrismAttributeValue>>): void;
  /** Ends every active span the predicate selects with `status`. */
  finishWhere(
    predicate: (item: ActiveSpan) => boolean,
    status: PrismSpanStatus,
    message?: string,
    attributes?: Readonly<Record<string, PrismAttributeValue>>,
  ): void;
  rememberTrace(runId: string, span: PrismSpan): void;
  /** Parents the next `run.started` of `sessionId` on `span` (a workflow node span). Bounded; dropped when that run ends. */
  linkSession(sessionId: string, span: PrismSpan): void;
  startChild(
    spanKey: string,
    runId: string,
    sessionId: string,
    name: string,
    kind: PrismSpanKind,
    attributes: Record<string, string | number | boolean>,
  ): void;
}

export interface InstrumentationParts {
  readonly instrumentation: OpenTelemetryInstrumentation;
  readonly tracker: SpanTracker;
  /** Ends the spans that still wait for their tool result. Waits at most 5 seconds for a read under way. */
  readonly flush: () => Promise<void>;
}

/** Agent-event OpenTelemetry instrumentation (spans and metrics over `AgentEvent`s). */
export function createOpenTelemetryInstrumentation(options: OpenTelemetryInstrumentationOptions = {}): OpenTelemetryInstrumentation {
  return createInstrumentationParts(options).instrumentation;
}

export function createInstrumentationParts(options: OpenTelemetryInstrumentationOptions = {}): InstrumentationParts {
  const enabled = options.enabled !== false && Boolean(options.tracer ?? options.meter);
  const tracer = options.tracer;
  const onExporterError = options.onExporterError ?? (() => {});
  const active = new Map<string, ActiveSpan>();
  const traceReferences = new Map<string, string>();
  const maxTraceReferences = finiteLimit(options.maxTraceReferences, 1024, 10_000, "maxTraceReferences");
  const meter = options.meter;
  const inferenceDuration = meter?.createHistogram("gen_ai.client.operation.duration", {
    description: "GenAI client operation duration",
    unit: "s",
  });
  const toolDuration = meter?.createHistogram("gen_ai.execute_tool.duration", { description: "Tool execution duration", unit: "s" });
  const tokenUsage = meter?.createHistogram("gen_ai.client.token.usage", { description: "GenAI token usage", unit: "token" });
  const agentDuration = meter?.createHistogram("gen_ai.invoke_agent.duration", { description: "Agent invocation duration", unit: "s" });
  const feedbackCounter = meter?.createCounter("prism.run.feedback", { description: "Run feedback count" });
  const evaluationCounter = meter?.createCounter("prism.run.evaluation", { description: "Run evaluation count" });
  // No unit: an instrument has one, and the currency is known only per call.
  const costCounter = meter?.createCounter("prism.cost", { description: "Cost of model calls, in prism.cost.currency" });
  const probeCounter = meter?.createCounter("prism.router.probe", { description: "Half-open circuit probes of the model router" });
  const startedAt = new Map<string, number>();

  const safe = (fn: () => void) => {
    if (enabled)
      try {
        fn();
      } catch (error) {
        try {
          onExporterError(error);
        } catch (cleanupError) {
          ignore("a throwing exporter error handler must not break the instrumented call")(cleanupError);
        }
      }
  };
  const finish = (
    spanKey: string,
    status: PrismSpanStatus,
    message?: string,
    attributes?: Readonly<Record<string, PrismAttributeValue>>,
  ) => {
    const item = active.get(spanKey);
    if (!item) return;
    active.delete(spanKey);
    try {
      for (const [name, value] of Object.entries(attributes ?? {})) item.span.setAttribute(name, value);
      item.span.setStatus(status, message);
    } finally {
      item.span.end();
    }
  };
  const finishWhere = (
    predicate: (item: ActiveSpan) => boolean,
    status: PrismSpanStatus,
    message?: string,
    attributes?: Readonly<Record<string, PrismAttributeValue>>,
  ) => {
    for (const [spanKey, item] of active) if (predicate(item)) finish(spanKey, status, message, attributes);
  };
  // A workflow span (opened by prism-core's workflow instrumentation) is the parent when no agent span is open.
  const parent = (runId: string) => active.get(key("agent", runId))?.span ?? active.get(key("workflow", runId))?.span;
  const rememberTrace = (runId: string, span: PrismSpan) => {
    const traceId = span.spanContext?.().traceId;
    if (!traceId) return;
    traceReferences.delete(runId);
    traceReferences.set(runId, traceId);
    while (traceReferences.size > maxTraceReferences) traceReferences.delete(traceReferences.keys().next().value!);
    options.onTraceReference?.({ runId, traceId });
  };
  const maxSessionLinks = 1024;
  const sessionLinks = new Map<string, PrismSpan>();
  const linkSession = (sessionId: string, span: PrismSpan) => {
    sessionLinks.delete(sessionId);
    sessionLinks.set(sessionId, span);
    while (sessionLinks.size > maxSessionLinks) sessionLinks.delete(sessionLinks.keys().next().value!);
  };
  // Origin attributes of the event being handled; events are handled synchronously, so one slot is safe.
  let currentOrigin: Record<string, string> = {};
  let currentContext: AgentEventContext | undefined;

  const { content } = options;
  /** Runs whose input is not on their span yet. */
  const awaitingInput = new Set<string>();
  const setContent = (span: PrismSpan | undefined, name: string, value: unknown, bound = boundContent) => {
    const bounded = content && span ? bound(value, content.maxBytes) : undefined;
    if (bounded === undefined || bounded === null) return;
    for (const [path, allowed] of Object.entries(policyAttrs({ [name]: bounded }, options.fieldPolicy, "telemetry")))
      span?.setAttribute(path, typeof allowed === "object" && !content?.structured ? JSON.stringify(allowed) : allowed);
  };
  const setMessages = (span: PrismSpan | undefined, name: string, messages: readonly Message[]) => {
    const value = messageContent(messages);
    if (value) setContent(span, name, value, (_value, maxBytes) => boundMessages(value, maxBytes) as unknown as JsonValue | undefined);
  };

  /** A finished tool call whose span is still open: the event has the result from before the `tool.result` hooks. */
  interface HeldToolSpan {
    readonly span: PrismSpan;
    readonly callId: string;
    readonly status: PrismSpanStatus;
    readonly message?: string;
    readonly endedAt: number;
  }
  const held = new Map<string, HeldToolSpan[]>();
  const reads = new Set<{ readonly done: Promise<void>; readonly giveUp: () => void }>();
  const endHeld = (spans: readonly HeldToolSpan[], messages: readonly Message[]) => {
    for (const { span, callId, status, message, endedAt } of spans)
      safe(() => {
        try {
          setContent(span, "gen_ai.tool.call.result", storedToolResult(messages, callId));
          span.setStatus(status, message);
        } finally {
          span.end(endedAt);
        }
      });
  };
  /** Exports what the run has stored: its input, once, and the results of the tool round before this event. */
  const exportStored = (runId: string) => {
    const wantsInput = awaitingInput.delete(runId);
    const spans = held.get(runId) ?? [];
    held.delete(runId);
    if (!wantsInput && spans.length === 0) return;
    const spanKey = key("agent", runId);
    const run = active.get(spanKey);
    let ended = false;
    const endOnce = (messages: readonly Message[]) => {
      if (!ended) endHeld(spans, messages);
      ended = true;
    };
    const done = (currentContext?.runMessages?.() ?? Promise.resolve([])).then(
      (messages) => {
        endOnce(messages);
        // The run may have ended, or been resumed on another span, while its input was read.
        if (wantsInput && active.get(spanKey) === run)
          safe(() =>
            setMessages(
              run?.span,
              "gen_ai.input.messages",
              messages.filter(({ role }) => role === "user"),
            ),
          );
      },
      (error) => {
        ignore("a failed read must not break the instrumented run")(error);
        endOnce([]);
      },
    );
    const read = { done, giveUp: () => endOnce([]) };
    reads.add(read);
    void done.finally(() => reads.delete(read));
  };
  const flush = async () => {
    for (const spans of held.values()) endHeld(spans, []);
    held.clear();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, FLUSH_TIMEOUT_MS);
    });
    await Promise.race([Promise.all([...reads].map(({ done }) => done)), late]);
    clearTimeout(timer);
    for (const { giveUp } of reads) giveUp();
  };

  const metricLabelPolicy = labelPolicy(options.fieldPolicy);
  /** Called for `turn.completed` and the kernel's `model.call` only: `run.completed` sums both and would count twice. */
  const recordCost = (usage: Usage | undefined, provider: string, model: string) => {
    if (usage?.cost === undefined || !Number.isFinite(usage.cost) || usage.cost <= 0) return;
    const tenantId = options.metricLabels?.tenant ? currentContext?.tenantId : undefined;
    const labels = {
      "gen_ai.provider.name": provider,
      "gen_ai.request.model": model,
      "prism.cost.currency": usage.currency ?? "unknown",
      ...(tenantId ? { "prism.tenant": tenantId } : {}),
    };
    costCounter?.add(usage.cost, policyAttrs(labels, metricLabelPolicy, "telemetry"));
  };
  /** The router's own events only: another package cannot report a probe. */
  const recordProbe = (data: unknown) => {
    const { candidate, probe, outcome } = (data ?? {}) as {
      readonly candidate?: { readonly provider?: unknown; readonly model?: unknown };
      readonly probe?: unknown;
      readonly outcome?: unknown;
    };
    if (probe !== true || typeof candidate?.provider !== "string" || typeof candidate.model !== "string") return;
    if (typeof outcome !== "string") return;
    const labels = { "gen_ai.provider.name": candidate.provider, "gen_ai.request.model": candidate.model, outcome };
    probeCounter?.add(1, policyAttrs(labels, metricLabelPolicy, "telemetry"));
  };
  const startChild = (
    spanKey: string,
    runId: string,
    sessionId: string,
    name: string,
    kind: PrismSpanKind,
    attributes: Record<string, string | number | boolean>,
  ) => {
    if (!tracer) return;
    finish(spanKey, "error", "Duplicate span start");
    active.set(spanKey, {
      runId,
      sessionId,
      span: tracer.startSpan(name, {
        kind,
        parent: parent(runId),
        attributes: policyAttrs({ ...attributes, ...currentOrigin }, options.fieldPolicy, "telemetry"),
      }),
    });
  };

  type Handler<T extends AgentEvent["type"]> = (event: Extract<AgentEvent, { type: T }>) => void;
  type HandlerTable = { readonly [T in AgentEvent["type"]]?: Handler<T> };

  // Run family: the agent span and its duration sample.
  const endRun = (runId: string, outcome: "completed" | "suspended") => {
    const start = startedAt.get(runId);
    startedAt.delete(runId);
    if (start === undefined) return;
    agentDuration?.record(
      (Date.now() - start) / 1000,
      attrs({ "gen_ai.operation.name": "invoke_agent", ...(outcome === "suspended" ? { "prism.run.outcome": "suspended" } : {}) }),
    );
  };
  const runHandlers: HandlerTable = {
    "run.started": (event) => {
      if (!tracer) return;
      const spanKey = key("agent", event.runId);
      finish(spanKey, "error", "Duplicate agent start");
      const parentContext = typeof options.parentContext === "function" ? options.parentContext(event) : options.parentContext;
      const linked = sessionLinks.get(event.sessionId);
      const kernelTraceId = event.traceId;
      const forcedTraceId = isW3cTraceId(kernelTraceId) ? kernelTraceId : undefined;
      const traceAttribute: Record<string, string> =
        kernelTraceId !== undefined && forcedTraceId === undefined ? { "prism.trace_id": kernelTraceId } : {};
      const span = tracer.startSpan("invoke_agent prism", {
        kind: "internal",
        parentContext,
        ...(linked && parentContext === undefined ? { parent: linked } : {}),
        ...(forcedTraceId !== undefined ? { traceId: forcedTraceId } : {}),
        attributes: policyAttrs(
          {
            "gen_ai.operation.name": "invoke_agent",
            "gen_ai.agent.name": "prism",
            "gen_ai.conversation.id": event.sessionId,
            "prism.session_id": event.sessionId,
            "prism.run_id": event.runId,
            ...traceAttribute,
            ...currentOrigin,
          },
          options.fieldPolicy,
          "telemetry",
        ),
      });
      active.set(spanKey, { span, sessionId: event.sessionId, runId: event.runId });
      startedAt.set(event.runId, Date.now());
      // A resumed run repeats no input: the span of the run it continues has it.
      if (content && event.resumed !== true) awaitingInput.add(event.runId);
      rememberTrace(event.runId, span);
    },
    "run.completed": (event) => {
      awaitingInput.delete(event.runId);
      exportStored(event.runId);
      finishWhere(
        (item) => item.runId === event.runId && item !== active.get(key("agent", event.runId)),
        "error",
        "Agent finished with child span open",
      );
      finish(key("agent", event.runId), "ok");
      sessionLinks.delete(event.sessionId);
      endRun(event.runId, "completed");
    },
    // A suspension is an expected stop, not a failure: every span of the run ends `ok` and says so.
    // The resumed run opens its own agent span.
    "run.suspended": (event) => {
      awaitingInput.delete(event.runId);
      exportStored(event.runId);
      finishWhere((item) => item.runId === event.runId, "ok", undefined, { "prism.run.suspended": true });
      endRun(event.runId, "suspended");
    },
    "run.failed": (event) => {
      if (event.runId) {
        awaitingInput.delete(event.runId);
        exportStored(event.runId);
        finishWhere((item) => item.runId === event.runId, "error", event.error.message);
        startedAt.delete(event.runId);
      } else if (event.sessionId) finishWhere((item) => item.sessionId === event.sessionId, "error", event.error.message);
    },
  };

  // Turn family: one chat span per provider attempt; the loop's own turn start (no metadata) opens nothing.
  const turnHandlers: HandlerTable = {
    "turn.started": (event) => {
      const metadata = event.metadata;
      if (!metadata) return;
      startChild(
        key("provider", event.runId, event.turn, metadata.attempt ?? 1),
        event.runId,
        event.sessionId,
        `chat ${metadata.model.model}`,
        "client",
        {
          "gen_ai.operation.name": "chat",
          "gen_ai.conversation.id": event.sessionId,
          "gen_ai.provider.name": metadata.providerId,
          "gen_ai.request.model": metadata.model.model,
          "prism.turn": event.turn,
          ...(metadata.attempt ? { "prism.attempt": metadata.attempt } : {}),
        },
      );
      exportStored(event.runId);
    },
    "turn.completed": (event) => {
      const metadata = event.metadata;
      if (!metadata) return;
      const spanKey = key("provider", event.runId, event.turn, metadata.attempt ?? 1);
      const item = active.get(spanKey);
      if (item && metadata.httpStatus !== undefined) item.span.setAttribute("http.response.status_code", metadata.httpStatus);
      if (item && options.includeUsage) {
        const known = chatResultAttributes(event, options.usageMetadata);
        for (const [name, value] of Object.entries(policyAttrs(known, options.fieldPolicy, "telemetry")))
          item.span.setAttribute(name, value);
      }
      finish(spanKey, event.error ? "error" : "ok", event.error?.message);
      inferenceDuration?.record(
        (metadata.latencyMs ?? 0) / 1000,
        attrs({
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": metadata.providerId,
          outcome: event.error ? "error" : "success",
        }),
      );
      const usage = event.usage;
      if (usage?.inputTokens !== undefined)
        tokenUsage?.record(
          usage.inputTokens,
          attrs({ "gen_ai.operation.name": "chat", "gen_ai.provider.name": metadata.providerId, "gen_ai.token.type": "input" }),
        );
      if (usage?.outputTokens !== undefined)
        tokenUsage?.record(
          usage.outputTokens,
          attrs({ "gen_ai.operation.name": "chat", "gen_ai.provider.name": metadata.providerId, "gen_ai.token.type": "output" }),
        );
      recordCost(usage, metadata.providerId, metadata.model.model);
    },
    // The chat span has ended by now, so the answer goes on the run's span; the last one stays.
    "message.completed": (event) => {
      // A subagent of an external driver reports under the same run.
      if (event.message.role !== "assistant" || event.origin?.subagentId !== undefined) return;
      setMessages(active.get(key("agent", event.runId))?.span, "gen_ai.output.messages", [event.message]);
    },
  };

  // Tool family: one span per tool call.
  const toolHandlers: HandlerTable = {
    "tool.started": (event) => {
      const spanKey = key("tool", event.runId, event.call.id);
      startChild(spanKey, event.runId, event.sessionId, `execute_tool ${event.call.name}`, "internal", {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.conversation.id": event.sessionId,
        "gen_ai.tool.name": event.call.name,
        "gen_ai.tool.call.id": event.call.id,
      });
      setContent(active.get(spanKey)?.span, "gen_ai.tool.call.arguments", event.call.arguments);
    },
    "tool.completed": (event) => {
      const spanKey = key("tool", event.runId, event.toolCallId || event.result?.toolCallId);
      const [status, message] = event.status === "finished" ? (["ok"] as const) : (["error", event.error?.message] as const);
      const item = active.get(spanKey);
      // No `tool.result` hook runs on a call an external agent executed, so its event has all there is.
      const external = event.origin?.executedBy === "external";
      if (content && item && !external && event.status !== "blocked" && currentContext?.runMessages) {
        active.delete(spanKey);
        const callId = event.toolCallId || event.result?.toolCallId;
        const waiting = { span: item.span, callId, status, ...(message !== undefined ? { message } : {}), endedAt: Date.now() };
        held.set(event.runId, [...(held.get(event.runId) ?? []), waiting]);
      } else {
        if (external) setContent(item?.span, "gen_ai.tool.call.result", toolResultContent(event.result));
        finish(spanKey, status, message);
      }
      toolDuration?.record(
        event.metadata.durationMs / 1000,
        attrs({ "gen_ai.operation.name": "execute_tool", outcome: event.metadata.status }),
      );
    },
  };

  // Decision family: `decision.resolved` ends nothing; the suspension already ended the spans, and the
  // resumed run opens its own.
  const decisionHandlers: HandlerTable = {};

  // Package events: bounded span events and guardrail spans.
  const packageHandlers: HandlerTable = {
    "package.event": (event) => {
      if (event.package === "kernel" && event.name === "model.call") {
        const call = event.data as unknown as { readonly provider: string; readonly model: string; readonly usage?: Usage };
        recordCost(call.usage, call.provider, call.model);
        return;
      }
      if (event.package === "@arnilo/prism-extensions/model-router" && event.name === "router.decision") recordProbe(event.data);
      if (!tracer) return;
      if (
        event.name === "delegate.step" ||
        event.name === "delegate.activity" ||
        event.name === "router.decision" ||
        event.name === "mcp.status"
      ) {
        // Bounded scalar fields only; never the event's free-form data.
        const data = event.data && typeof event.data === "object" && !Array.isArray(event.data) ? event.data : {};
        const picked: Record<string, string | number | boolean> = { "prism.package": event.package };
        for (const field of ["outcome", "attempt", "probe", "status", "phase", "server"] as const) {
          const value = (data as Record<string, unknown>)[field];
          if (typeof value === "number" || typeof value === "boolean") picked[`prism.event.${field}`] = value;
          else if (typeof value === "string") picked[`prism.event.${field}`] = value.slice(0, 128);
        }
        // A child's activity names its kind and tool, never its text: the tracer keeps scalars from a fixed list only.
        if (event.name === "delegate.activity") {
          for (const field of ["kind", "tool"] as const) {
            const value = (data as Record<string, unknown>)[field];
            if (typeof value === "string") picked[`prism.event.${field}`] = value.slice(0, 128);
          }
        }
        // A delegate step attributes its child through `origin` (K3), never a bare `child` field.
        const origin = (data as { origin?: unknown }).origin;
        if (origin && typeof origin === "object" && typeof (origin as { agent?: unknown }).agent === "string") {
          picked["prism.event.origin_agent"] = (origin as { agent: string }).agent.slice(0, 128);
        }
        const target = parent(event.runId);
        const filtered = policyAttrs(picked, options.fieldPolicy, "telemetry");
        if (target?.addEvent) target.addEvent(`prism.${event.name}`, filtered);
        return;
      }
      if (event.name !== "guardrail.decision") return;
      const record = (event.data as { record?: { stage?: string; action?: string } } | undefined)?.record;
      if (!record) return;
      const span = tracer.startSpan("prism.guardrail.evaluate", {
        kind: "internal",
        parent: parent(event.runId),
        attributes: policyAttrs(
          {
            "prism.guardrail.stage": record.stage ?? "unknown",
            "prism.guardrail.action": record.action ?? "unknown",
            ...currentOrigin,
          },
          options.fieldPolicy,
          "telemetry",
        ),
      });
      span.setStatus(record.action === "allow" ? "ok" : "error");
      span.end();
    },
  };

  const handlers: HandlerTable = { ...runHandlers, ...turnHandlers, ...toolHandlers, ...decisionHandlers, ...packageHandlers };

  const handleAgentEvent = (event: AgentEvent, context?: AgentEventContext) => {
    if (!enabled) return;
    const handler = handlers[event.type] as Handler<AgentEvent["type"]> | undefined;
    if (!handler) return;
    currentOrigin = originAttributes(event.origin);
    currentContext = context;
    safe(() => handler(event as never));
  };

  const recordRunEvent = (runId: string, eventName: string, attributes: Record<string, string | number | boolean>) =>
    safe(() => {
      const filtered = policyAttrs(attributes, options.fieldPolicy, "telemetry");
      const span = parent(runId);
      if (span?.addEvent) span.addEvent(eventName, filtered);
      else if (tracer) {
        const ended = tracer.startSpan(eventName, { kind: "internal", attributes: { "prism.run_id": runId, ...filtered } });
        ended.setStatus("ok");
        ended.end();
      }
    });

  const instrumentation: OpenTelemetryInstrumentation = {
    enabled,
    handleAgentEvent,
    handleDelegation(event) {
      safe(() => {
        const spanKey = key("delegation", event.runId, event.delegationId);
        if (event.type === "started")
          startChild(spanKey, event.runId, "delegation", "prism.agent.delegate", "internal", originAttributes(event.origin));
        else finish(spanKey, event.type === "finished" ? "ok" : "error", event.message);
      });
    },
    handleRunFeedback(feedback) {
      const rating =
        feedback.rating !== undefined && Number.isFinite(feedback.rating) && feedback.rating >= -1 && feedback.rating <= 1
          ? feedback.rating
          : undefined;
      const evaluationCount = boundedCount(feedback.evaluationCount);
      recordRunEvent(feedback.runId, "prism.run.feedback", {
        "prism.feedback.rating": rating ?? 0,
        "prism.feedback.has_rating": rating !== undefined,
        "prism.feedback.has_comment": Boolean(feedback.hasComment),
        "prism.feedback.tag_count": boundedCount(feedback.tagCount),
        "prism.feedback.scorer_count": boundedCount(feedback.scorerCount),
        "prism.feedback.evaluation_count": evaluationCount,
      });
      safe(() =>
        feedbackCounter?.add(
          1,
          attrs({
            rating: rating === undefined ? "none" : rating > 0 ? "positive" : rating < 0 ? "negative" : "neutral",
            linked_evaluation: evaluationCount ? "true" : "false",
          }),
        ),
      );
    },
    handleEvaluation(evaluation) {
      const score = evaluation.score !== undefined && Number.isFinite(evaluation.score) ? evaluation.score : undefined;
      recordRunEvent(evaluation.runId, "gen_ai.evaluation.result", {
        "gen_ai.evaluation.name": evaluation.name?.slice(0, 128) || "prism.run",
        "prism.evaluation.status": evaluation.status,
        "prism.evaluation.has_reason": Boolean(evaluation.hasReason),
        ...(score !== undefined ? { "gen_ai.evaluation.score.value": score } : {}),
      });
      safe(() => evaluationCounter?.add(1, attrs({ status: evaluation.status })));
    },
    traceId: (runId) => traceReferences.get(runId),
    attachSession(session) {
      if (!enabled) return () => {};
      const iterator = session.subscribe()[Symbol.asyncIterator]();
      let attached = true;
      void (async () => {
        try {
          while (attached) {
            const next = await iterator.next();
            if (!attached || next.done) break;
            handleAgentEvent(next.value);
          }
        } catch (error) {
          ignore("a failed event subscription must not break the observed session")(error);
        }
      })();
      return () => {
        attached = false;
        void iterator.return?.();
        safe(() => finishWhere((item) => item.sessionId === session.id, "error", "Instrumentation detached"));
      };
    },
  };
  return {
    instrumentation,
    tracker: { enabled, tracer, meter, options, active, startedAt, safe, finish, finishWhere, rememberTrace, linkSession, startChild },
    flush,
  };
}

const boundedCount = (value: number) => (Number.isSafeInteger(value) && value > 0 ? Math.min(value, 64) : 0);
function finiteLimit(value: number | undefined, fallback: number, hard: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > hard)
    throw new RangeError(`${name} must be an integer from 1 to ${hard}`);
  return resolved;
}

interface OpenTelemetrySpan {
  setAttribute(key: string, value: string | number | boolean | string[] | JsonValue): void;
  setStatus(status: { code: number; message?: string }): void;
  addEvent?(name: string, attributes?: Record<string, string | number | boolean>): void;
  spanContext?(): { traceId: string; spanId: string };
  end(endTime?: number): void;
}
interface OpenTelemetryTracer {
  startSpan(
    name: string,
    options?: { attributes?: Record<string, string | number | boolean>; kind?: number },
    context?: unknown,
  ): OpenTelemetrySpan;
}
interface OpenTelemetryMeter {
  createCounter(
    name: string,
    options?: { description?: string; unit?: string },
  ): { add(value: number, attributes?: Record<string, string>): void };
  createHistogram(
    name: string,
    options?: { description?: string; unit?: string },
  ): { record(value: number, attributes?: Record<string, string>): void };
}
export interface OpenTelemetryContextApi {
  active(): unknown;
}
export interface OpenTelemetryTraceApi {
  setSpan(context: unknown, span: OpenTelemetrySpan): unknown;
  setSpanContext?(
    context: unknown,
    spanContext: { readonly traceId: string; readonly spanId: string; readonly traceFlags: number },
  ): unknown;
}
const rawSpan = Symbol("prism.otel.span");
type WrappedSpan = PrismSpan & { [rawSpan]?: OpenTelemetrySpan };

/**
 * The OpenTelemetry span behind a span produced by {@link wrapOpenTelemetryApi}, so a propagator can be
 * handed the real span (plan 214 Task 4). `undefined` for the in-memory tracer and any foreign span.
 */
export function rawOpenTelemetrySpan(span: PrismSpan): unknown {
  return (span as Partial<WrappedSpan>)[rawSpan];
}

let syntheticParentSpan = 0;
const syntheticSpanId = () => (++syntheticParentSpan).toString(16).padStart(16, "0").slice(-16);

export function wrapOpenTelemetryApi(
  tracer: OpenTelemetryTracer,
  meter?: OpenTelemetryMeter,
  api?: { readonly context: OpenTelemetryContextApi; readonly trace: OpenTelemetryTraceApi },
): { tracer: PrismTracer; meter?: PrismMeter } {
  return {
    tracer: {
      startSpan(name, options) {
        const parent = (options?.parent as WrappedSpan | undefined)?.[rawSpan];
        const forcedTraceId = !parent && isW3cTraceId(options?.traceId) && api?.trace.setSpanContext ? options.traceId : undefined;
        const parentContext = forcedTraceId
          ? api?.trace.setSpanContext?.(api.context.active(), {
              traceId: forcedTraceId,
              spanId: syntheticSpanId(),
              traceFlags: 1,
            })
          : (options?.parentContext ?? (parent && api ? api.trace.setSpan(api.context.active(), parent) : undefined));
        const span = tracer.startSpan(
          name,
          { attributes: options?.attributes ? { ...options.attributes } : undefined, kind: options?.kind === "client" ? 2 : 0 },
          parentContext,
        );
        const wrapped: WrappedSpan = {
          [rawSpan]: span,
          setAttribute: (key, value) => span.setAttribute(key, Array.isArray(value) ? [...value] : (value as JsonValue)),
          setStatus: (code, message) => span.setStatus({ code: code === "ok" ? 1 : 2, message }),
          addEvent: (eventName, attributes) => span.addEvent?.(eventName, attributes ? { ...attributes } : undefined),
          spanContext: () => span.spanContext?.() ?? { traceId: "", spanId: "" },
          end: (endTime) => span.end(endTime),
        };
        return wrapped;
      },
    },
    meter: meter
      ? {
          createCounter: (name, opts) => {
            const instrument = meter.createCounter(name, opts);
            return { add: (value, attributes) => instrument.add(value, attributes) };
          },
          createHistogram: (name, opts) => {
            const instrument = meter.createHistogram(name, opts);
            return { record: (value, attributes) => instrument.record(value, attributes) };
          },
        }
      : undefined,
  };
}
