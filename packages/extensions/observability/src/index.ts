/**
 * `@arnilo/prism-extensions/observability` — OpenTelemetry spans and metrics from the agent event catalog, plus the
 * workflow spans, execution timeline, summaries, and RAG telemetry seam that moved here from
 * the 0.12 governance observability subpath (plan 168 Task 6).
 *
 * Observe handlers only. Unless `export` is set it builds no exporter and opens no socket: the host registers its own
 * OpenTelemetry SDK, and with none registered the OTel API's no-op tracer makes this a no-op. It never reads an
 * OpenTelemetry environment variable.
 *
 * ```ts
 * import observability from "@arnilo/prism-extensions/observability";
 * packages: [mockProvider(), observability({ serviceName: "billing-agent" })];
 * ```
 */

import manifest from "../../package.json" with { type: "json" };
import { type AgentEvent, type Capability, definePackage, type HookContext, type PackageAPI } from "@arnilo/prism";
import {
  DEFAULT_MAX_CONTENT_EVENT_BYTES,
  type ObservabilityConfig,
  type OtlpSignal,
  observabilityConfigSchema,
  toFieldPolicy,
} from "./config.js";
import type { OtlpModuleLoader } from "./export.js";
import { type AgentEventContext, createInstrumentationParts, wrapOpenTelemetryApi } from "./instrumentation.js";
import { activeTraceSpan, injectTraceContext } from "./propagation.js";

export {
  type ObservabilityConfig,
  type ObservabilityExportConfig,
  type ObservabilityFieldPolicyConfig,
  type OtlpProtocol,
  type OtlpSignal,
  observabilityConfigSchema,
  toFieldPolicy,
} from "./config.js";
export type { OtlpModuleLoader } from "./export.js";
export {
  activeTraceSpan,
  formatTraceparent,
  injectTraceContext,
  type OpenTelemetryPropagationApi,
  TRACE_CONTEXT_HEADERS,
  type TraceContextApi,
} from "./propagation.js";
export {
  type ActiveSpan,
  type AgentEventContext,
  createInMemoryTelemetry,
  createInstrumentationParts,
  createOpenTelemetryInstrumentation,
  type DelegationTelemetry,
  type EvaluationTelemetry,
  type InMemoryTelemetry,
  type InstrumentationContentOptions,
  type InstrumentationParts,
  type OpenTelemetryContextApi,
  type OpenTelemetryInstrumentation,
  type OpenTelemetryInstrumentationOptions,
  type OpenTelemetryTraceApi,
  type PrismAttributeValue,
  type PrismContext,
  type PrismCounter,
  type PrismHistogram,
  type PrismMeter,
  type PrismSpan,
  type PrismSpanKind,
  type PrismSpanStatus,
  type PrismTracer,
  rawOpenTelemetrySpan,
  type RecordedMetric,
  type RecordedSpan,
  type RunFeedbackTelemetry,
  type SpanTracker,
  spanKey,
  type TelemetryFieldPolicy,
  type TelemetryFieldPolicyDecision,
  type TelemetryFieldPolicyInput,
  type TraceReference,
  wrapOpenTelemetryApi,
} from "./instrumentation.js";

export { ORIGIN_ATTRIBUTES, originAttributes } from "./origin.js";
export type { CreateRagTelemetryOptions } from "./rag-telemetry.js";
export { createRagTelemetry } from "./rag-telemetry.js";

// ─── ExecutionTimeline ────────────────────────────────────────────────────────

export {
  createTimelineFolder,
  createWorkflowTimelineFolder,
  projectAgentTimeline,
  projectTraceTimeline,
  projectWorkflowTimeline,
  TimelineError,
} from "./timeline.js";
export type {
  ExecutionStep,
  ExecutionStepKind,
  ExecutionStepStatus,
  ExecutionTimeline,
  StepOrigin,
  TimelineContentPolicy,
  TimelineOriginGroup,
  TimelineExhaustion,
  TimelineFolder,
  TimelineProjectionOptions,
  TimelineTurn,
  WorkflowTimelineFolder,
  WorkflowTimelineProjectionOptions,
} from "./timeline-types.js";

// ─── Summary / Cockpit Aggregations ──────────────────────────────────────────

export type { SessionSummary, TimelineSummary } from "./summary.js";
export {
  addUsage,
  capToolCounts,
  MAX_SUMMARY_DISTINCT_TOOLS,
  summarizeSession,
  summarizeTimeline,
} from "./summary.js";

// ─── Workflow Spans ──────────────────────────────────────────────────────────

export type { WorkflowInstrumentation } from "./workflow-instrumentation.js";
export { createWorkflowInstrumentation } from "./workflow-instrumentation.js";

const PACKAGE = "@arnilo/prism-extensions/observability";

/** The slice of `@opentelemetry/api` the package uses. */
export interface OpenTelemetryApiModule {
  readonly trace: {
    getTracer(name: string): unknown;
    setSpan(context: unknown, span: unknown): unknown;
    setSpanContext?(
      context: unknown,
      spanContext: { readonly traceId: string; readonly spanId: string; readonly traceFlags: number },
    ): unknown;
  };
  readonly metrics: { getMeter(name: string): unknown };
  readonly context: { active(): unknown };
  /** Present from 1.10, the first version whose SDK keeps objects as attribute values. */
  readonly logs?: unknown;
  /** Present on the real API; optional here so a stub without it still works. */
  readonly propagation?: {
    inject?(context: unknown, carrier: Record<string, string>, setter?: unknown): void;
    readonly defaultTextMapSetter?: unknown;
  };
}
export type OpenTelemetryApiLoader = () => Promise<OpenTelemetryApiModule>;

const loadOpenTelemetryApi: OpenTelemetryApiLoader = async () => (await import("@opentelemetry/api" as string)) as OpenTelemetryApiModule;

/** Events the instrumentation maps. `message.delta` is deliberately absent: it is the hot path and carries text. */
const OBSERVED = [
  "run.started",
  "run.completed",
  "run.failed",
  "run.suspended",
  "decision.resolved",
  "turn.started",
  "turn.completed",
  "tool.started",
  "tool.completed",
  "package.event",
] as const;

/** What the instrumentation needs from the hook context: the tenant, and what the run stored. */
function eventContext({ session }: HookContext, runId: string): AgentEventContext {
  return {
    tenantId: session?.ownership?.tenantId,
    runMessages: async () =>
      // Persisted entries, because they are redacted and have passed every `run.input` and `tool.result` handler.
      ((await session?.entries()) ?? []).flatMap((entry) =>
        entry.kind === "message" && entry.runId === runId && entry.message ? [entry.message] : [],
      ),
  };
}

async function setup(prism: PackageAPI<ObservabilityConfig>, load: OpenTelemetryApiLoader, loadSdk?: OtlpModuleLoader) {
  const config = prism.config;
  if (config.enabled === false) {
    prism.status.note("info", "observability is disabled by config; no hooks registered");
    return;
  }
  let api: OpenTelemetryApiModule;
  try {
    api = await load();
  } catch {
    prism.status.note(
      "warn",
      "@opentelemetry/api is not installed; observability exports nothing. Install it and register an SDK tracer provider.",
    );
    return;
  }
  const serviceName = config.serviceName ?? "prism";
  let preset: Awaited<ReturnType<typeof import("./export.js").createOtlpExport>>;
  if (config.export) {
    if (!api.logs) {
      prism.status.note("warn", "observability `export` needs @opentelemetry/api 1.10 or later; observability exports nothing");
      return;
    }
    const signals = (config.export.otlp.signals ?? ["traces", "metrics"]).filter(
      (signal: OtlpSignal) => signal !== "metrics" || config.metrics !== false,
    );
    // Loaded here so an agent without `export` pays nothing for it.
    const { createOtlpExport } = await import("./export.js");
    preset = await createOtlpExport(prism, config.export, { serviceName, signals }, loadSdk);
    if (!preset) return;
  }
  const wrapped = wrapOpenTelemetryApi(
    (preset?.tracer ?? api.trace.getTracer(serviceName)) as Parameters<typeof wrapOpenTelemetryApi>[0],
    config.metrics === false
      ? undefined
      : ((preset?.meter ?? api.metrics.getMeter(serviceName)) as Parameters<typeof wrapOpenTelemetryApi>[1]),
    { context: api.context, trace: api.trace } as Parameters<typeof wrapOpenTelemetryApi>[2],
  );
  const exportsContent = config.content === "redacted";
  const { instrumentation, tracker, flush } = createInstrumentationParts({
    tracer: wrapped.tracer,
    meter: wrapped.meter,
    fieldPolicy: toFieldPolicy(config.fieldPolicy),
    includeUsage: exportsContent || config.content === "metadata",
    ...(exportsContent
      ? { content: { maxBytes: config.maxContentEventBytes ?? DEFAULT_MAX_CONTENT_EVENT_BYTES, structured: Boolean(api.logs) } }
      : {}),
    ...(config.metricLabels ? { metricLabels: config.metricLabels } : {}),
    ...(config.usageMetadata ? { usageMetadata: config.usageMetadata } : {}),
    onExporterError: (error) => prism.log.warn("observability exporter error", { error: String(error) }),
  });
  // Runs before the exporter's own callback, so a span that still waits for its tool result is sent too.
  if (exportsContent) prism.onDispose(flush);
  const observe = (event: AgentEvent, context: HookContext) => {
    preset?.prepare();
    instrumentation.handleAgentEvent(event, eventContext(context, context.runId));
  };
  for (const name of OBSERVED) prism.hooks.on(name, observe as never);
  // Only then: another hook changes the agent's hook fingerprint, and a suspended run resumes only on the same one.
  if (exportsContent) prism.hooks.on("message.completed", observe);
  if (config.propagateTraceContext === true) {
    // One header injection per provider attempt; the transform returns `undefined` (no change) when
    // there is no span or the caller already set `traceparent`.
    prism.hooks.on("model.request", (request, context) =>
      injectTraceContext(request, { span: activeTraceSpan(tracker.active, context.runId), api }),
    );
    prism.status.note("info", "observability: W3C trace context is injected into provider request headers (traceparent, tracestate)");
  }
}

/** Test seam: the same definition with a stubbed `@opentelemetry/api` loader, and one for the SDK packages of `export`. */
export function createObservabilityDefinition(load: OpenTelemetryApiLoader = loadOpenTelemetryApi, loadSdk?: OtlpModuleLoader) {
  return definePackage<ObservabilityConfig>({
    name: PACKAGE,
    version: manifest.version,
    description:
      "OpenTelemetry spans and metrics over the agent event catalog. Exports nothing itself unless export is set: the host registers the SDK.",
    requires: { api: 4 },
    capabilities: ["credentials", "session-state"],
    capabilitiesFor: (config): Capability[] => [
      ...(config.export ? (["credentials"] as const) : []),
      ...(config.content === "redacted" ? (["session-state"] as const) : []),
    ],
    config: observabilityConfigSchema,
    setup: (prism) => setup(prism, load, loadSdk),
  });
}

export default createObservabilityDefinition();
