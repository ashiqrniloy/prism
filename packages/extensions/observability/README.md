# @arnilo/prism-extensions/observability

OpenTelemetry spans and metrics for `@arnilo/prism`, built from the agent event catalog with observe handlers.

## No phone-home

By default the package builds no exporter and opens no socket. It never reads an `OTEL_*` variable. Only [`export`](#exporting-with-otlp) sends anything from here, to the one collector you name. Otherwise it takes `trace.getTracer(serviceName)` and `metrics.getMeter(serviceName)` from the global `@opentelemetry/api`. The host registers its own SDK and exporter first. With no tracer provider registered, the OTel API's no-op tracer makes this package a no-op. With `@opentelemetry/api` not installed, it adds a `warn` status note (see `agent.inspect()`) and registers nothing.

## Install

```bash
prism add @arnilo/prism-extensions/observability
bun add @opentelemetry/api   # optional peer; add your SDK + exporter in host code, or use `export` below
```

```ts
import observability from "@arnilo/prism-extensions/observability";
import { createAgent } from "@arnilo/prism";

// host: register an OpenTelemetry SDK tracer provider with its own exporter first
const agent = await createAgent({
  model: "mock/main",
  packages: [mockProvider(), observability({ serviceName: "billing-agent" })],
});
```

## Configuration

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `serviceName` | `string` | `"prism"` | Name passed to `getTracer` and `getMeter`. |
| `content` | `"none" \| "metadata" \| "redacted"` | `"none"` | `none` adds no model-derived attributes. `metadata` adds token counts, cost, the stop reason and what the response named to chat spans. `redacted` also exports message text and tool arguments and results; see [Exporting content](#exporting-content). |
| `maxContentEventBytes` | integer | `8192` | The most JSON bytes one content attribute carries. Used with `content: "redacted"` only. |
| `fieldPolicy` | `{ drop?: string[]; hash?: string[] }` | none | Attribute paths (exact, or a prefix ending in `*`) to drop or replace with a token. |
| `metrics` | `boolean` | `true` | Record duration and token-usage histograms and the `prism.cost` and `prism.router.probe` counters. |
| `metricLabels` | `{ tenant?: boolean }` | none | `tenant: true` adds the session's tenant id to `prism.cost` as `prism.tenant`. |
| `export` | `{ otlp, shutdownTimeoutMs? }` | none | Send spans and metrics to an OTLP collector; see [Exporting with OTLP](#exporting-with-otlp). |
| `enabled` | `boolean` | `true` | `false` registers nothing. |
| `propagateTraceContext` | `boolean` | `false` | Inject the current span as a W3C `traceparent`/`tracestate` into the outgoing provider request headers, so a gateway can join its spans to this run. |
| `usageMetadata` | `string[]` (≤32 items, each ≤128 chars) | `[]` | Dotted paths into `Usage.metadata` exported as `prism.usage.<path>` on the chat span. An allowlist: nothing is exported unless named, and `fieldPolicy` still applies. |

`content`, `maxContentEventBytes`, `fieldPolicy`, `usageMetadata`, `metricLabels` and `export` decide what leaves the process and where it goes, so only host code, host config or a user manifest can set them. A project manifest that sets one fails the load with `config_scope_denied`, also when it would only drop more.

`content: "redacted"` needs the `session-state` capability and `export` needs `credentials`. The package holds each one only while that option is set. `content: "redacted"` also registers one more hook. That changes the agent's hook fingerprint, so a run that was suspended before you switch it on or off does not resume afterwards. The other options do not change it.

## Exporting with OTLP

Set `export` and the package builds its own OpenTelemetry SDK and sends to your collector:

```bash
bun add @opentelemetry/api@^1.10.0 @opentelemetry/sdk-trace@^3.2.0 @opentelemetry/sdk-metrics@^3.2.0 \
  @opentelemetry/resources@^3.2.0 @opentelemetry/otlp-exporter-base@0.303.0 @opentelemetry/otlp-transformer@0.303.0
```

```ts
observability({
  serviceName: "agent",
  export: {
    otlp: {
      endpoint: "https://otel.example.com",
      headers: { authorization: { ref: "env:OTLP_AUTH", prefix: "Bearer " } },
    },
  },
});
```

| Field | Default | Description |
| --- | --- | --- |
| `otlp.endpoint` | required | Base URL. `/v1/traces` and `/v1/metrics` are added to its path. It must be `https:`, or `http:` to a loopback host, without a user name or password. |
| `otlp.headers` | none | `{ ref, prefix? }` per header. `ref` is an `env:` or `keyring:` ref; a literal value fails the load. It is read again for each request, so a rotated secret works. The last export while disposing falls back to the last value read, because the package that resolves `keyring:` refs may be gone by then. |
| `otlp.protocol` | `"http/protobuf"` | Or `"http/json"`. |
| `otlp.signals` | `["traces", "metrics"]` | A signal you leave out still goes to the SDK the host registers. |
| `shutdownTimeoutMs` | `5000` | How long `agent.dispose()` waits for the last export. Then it closes every connection to the collector. Before that, a request stops when nothing arrives for this time, or for 10 seconds if that is shorter. |

- **Cost.** The SDK packages load only when `export` is set. Spans are sent in batches (up to 512, at least every 5 seconds) and metrics every 60 seconds. At most 2,048 finished spans wait in memory; more are dropped.
- **Dispose the agent.** `agent.dispose()` sends what is still waiting. A process that exits without it loses the last batch.
- **When something is missing.** If a package is not installed, or `@opentelemetry/api` is older than 1.10, you get one `warn` status note that names it, and the package registers nothing. It does not fall back to the host's SDK.
- **When an export fails.** The run goes on. The first failure per signal adds a `warn` status note with the HTTP status. The collector's answer is never logged, because it can repeat a header.
- **Host config only.** No `OTEL_*` variable and no proxy variable changes these requests.
- **Not behind Prism's request guard.** The SDK opens these connections itself, so the SSRF guard does not check them. The endpoint is yours to trust.
- **The host's SDK stays as it is.** Nothing is registered globally.

## Exporting content

`content: "redacted"` puts text on spans in the shape of the OpenTelemetry GenAI conventions (`[{ role, parts }]`):

| Attribute | Span | Value |
| --- | --- | --- |
| `gen_ai.input.messages` | `invoke_agent` | The user messages the run started with. Steering messages are not included, and a resumed run does not repeat its input. |
| `gen_ai.output.messages` | `invoke_agent` | The last assistant message. |
| `gen_ai.tool.call.arguments` | `execute_tool` | The arguments of the call. |
| `gen_ai.tool.call.result` | `execute_tool` | The result as the model gets it: the tool's `value`, else its text. |

- **What redaction covers.** The text has passed the agent's redactor, which removes the secrets it knows: those you configured and every credential a package resolved. It does not find personal data, or a secret nobody registered. Mask those in a `run.input`, `model.response` or `tool.result` hook, or keep this option off. Input and tool results are read back from the session store, so the export has what those hooks left (the guardrail packs mask there too). Two things have no such hook: the arguments of a tool call, and the result of a tool that an external agent ran itself. Drop them with `fieldPolicy` if they can hold personal data.
- **Which parts leave.** Only `text`, `tool_call` and `tool_call_response` parts. Thinking, media and vendor-run tool blocks are never exported.
- **Size.** Each attribute has at most `maxContentEventBytes` bytes. A longer text is cut and ends with `…[truncated]`, and what comes after it is left out. Messages that were cut always end with that marker. Of a long object, such as tool arguments, the first keys that fit stay. The cut comes after redaction, so it never shows part of a known secret.
- **Form.** With `@opentelemetry/api` 1.10 or later the value is structured. An older SDK drops structured values, so it gets the same value as a JSON string.
- **Field policy.** `drop` works as usual. `hash` has no token for a structured value, so it drops it.
- **Cost.** One read of the session's branch per run and one more after each round of tool calls, and one JSON encoding per message and tool call. An `execute_tool` span is sent once its result was read, with the time at which the tool finished. `agent.dispose()` waits at most 5 seconds for such a read. Backends often index attributes and keep them for a long time.

## Joining a gateway's traces

A model call a package makes with its session (`models.client(...).generate(request, { session })`) runs the same `model.request` transform, so with propagation on it carries the run's trace headers and joins the run's span; the kernel reports each such call as one `package.event` named `model.call`. A call made without a session has no run to join.

Nothing is propagated by default. A gateway (LiteLLM, or any proxy that honours W3C trace context) can only
join its spans to yours when the request carries the current trace:

```ts
observability({
  serviceName: "bench",
  content: "metadata",
  propagateTraceContext: true,
  usageMetadata: ["litellm.callId", "litellm.modelId"],
})
```

- **What is sent.** One `model.request` transform writes `traceparent` (and `tracestate` when the propagator
  produces one) through the API's `propagation.inject`; nothing else in the headers is touched, and
  `authorization` is never read or rewritten. The transform runs once per provider attempt and costs no
  request. Without a registered propagator it formats `traceparent` from the span's ids, and a throwing
  propagator falls back the same way instead of failing the run.
- **Which span.** The most recent chat attempt for the run, else the run span (the first `model.request`
  fires before the first chat span opens, so the first header names the run span), else a workflow span.
- **Never overwritten.** A caller-set `traceparent` wins; the transform returns no change rather than
  replacing it, so a host that already propagates keeps its own trace.
- **What comes back.** Point the same `usageMetadata` allowlist at whatever the provider put on
  `Usage.metadata` and the chat span carries `prism.usage.<path>` scalars — for LiteLLM, `usage.metadata.litellm`
  holds `callId`, `modelId`, `modelGroup`, `cost`, and friends (see `@arnilo/prism-ai/litellm`).
  With `content: "none"` no usage attribute is added at all; `fieldPolicy` (`drop`/`hash`) applies to these
  paths like any other attribute, and an object or absent path adds nothing.
- **Pairing with the proxy.** LiteLLM's `otel` callback exports its own spans; with the header above its
  `Received Proxy Server Request` span nests under your chat span AND its `litellm_request` child carries the
  cost headers' values, so a trace shows both sides of the call.

## Spans and metrics

When `run.started` carries a W3C-shaped `traceId` (32 lowercase hex characters, not all zeros), the
`invoke_agent` span uses it as its OpenTelemetry trace id (instead of a generated one); any other run
`traceId` is recorded as the `prism.trace_id` attribute. `PrismTracer.startSpan` accepts an optional
`traceId`, and `wrapOpenTelemetryApi` anchors it through `trace.setSpanContext`.

`invoke_agent` (run) > `chat <model>` (turn attempt) > `execute_tool <name>` (tool call), plus `prism.guardrail.evaluate`. `delegate.step`, `delegate.activity`, `router.decision`, and `mcp.status` package events become span events on the run span, with bounded scalar fields only (`delegate.activity` keeps its `kind`, `tool` and `status`, never its text). Message text and tool arguments are attributes only with [`content: "redacted"`](#exporting-content).

| Attribute | Span | When |
| --- | --- | --- |
| `gen_ai.conversation.id` (the session id) | `invoke_agent`, `chat`, `execute_tool` | always |
| `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` | `chat` | `content` is not `none` |
| `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_write.input_tokens` | `chat` | `content` is not `none`, and above 0 |
| `gen_ai.response.finish_reasons` | `chat` | `content` is not `none` |
| `gen_ai.response.model` | `chat` | `content` is not `none`, and the response body named a model. It is never copied from the request. |
| `prism.response.request_id` | `chat` | `content` is not `none`, and the provider package reads its request id. This is the HTTP request's id, not a completion id. |
| `prism.cost`, `prism.cost.currency` | `chat` | `content` is not `none`, and the turn has a price |

The names follow the OpenTelemetry GenAI conventions v0.1.0, which are still in development.

The `prism.cost` counter adds up what model calls cost, whatever `content` is. Its labels are `gen_ai.provider.name`, `gen_ai.request.model` (the model that was requested: when a router fell back to another one, the cost is that of the model that answered), `prism.cost.currency` (`unknown` when the provider reported a cost without one) and, with `metricLabels: { tenant: true }`, `prism.tenant`. Turns, calls that packages make, decision calls and child sessions each count once. A free call or one without a price adds nothing. The counter has no unit, so always group it by currency. The tenant label is off by default: tenant ids can be sensitive, and each one adds a series. `fieldPolicy` applies to these labels; a `hash` rule drops the label, because its tokens differ on every sample.

The `prism.router.probe` counter counts the half-open circuit probes of [the model router](../model-router/README.md). Its labels are `gen_ai.provider.name`, `gen_ai.request.model` and `outcome` (`success`, `error`, `abort` or `early_close`). It needs no tracer. `fieldPolicy` applies to these labels as it does to those of `prism.cost`.

When an event carries `origin`, every span it opens also carries `prism.origin.agent`, `.vendor`, `.profile`, `.executed_by`, `.delegation_id`, and `.subagent_id` (the names are `ORIGIN_ATTRIBUTES`). Values are bounded to 128 characters; `profile` is kept only when it is a plain name (no path separators, `~`, or spaces) and is never a credential or home path. The `fieldPolicy` drop and hash rules apply to these attributes like any other, and no message text becomes an attribute.

`createWorkflowInstrumentation` parents each child agent's `invoke_agent` span on its workflow node span (matched by the child's session id from the `agent_event` that wraps its `run.started`), so one trace covers a whole workflow run. Hand the workflow's merged events to `handleWorkflowEvent`/`attachWorkflow`; a child instrumented only on its own agent still starts its own trace.

The timeline projectors stamp each step with `origin` and add `byOrigin`: steps grouped by agent, then sub-agent. A group with `executedBy: "external"` has `observed: true`: Prism watched that work, it did not execute it.

A host decision on a gated tool call is a `hitl` step. `run.suspended` opens one step per pending decision, `status: "suspended"`, with `metadata.toolCallId`, `toolName`, and `guardrail`; `decision.resolved` settles each matching step to `approved` or `denied` and records `metadata.via` (`inline` or `resume`). An allow on a [held](../../../docs/hooks.md#holding-a-call) call only checks again and is not announced, so its step ends without a decision: `succeeded` when the call runs, `denied` when it is blocked, and `skipped` when the call is still held and a new step opens, or the run ends. A decision whose suspension this timeline never saw — an inline answer, or a durable resume over a fresh timeline — adds a settled step before the tool runs. Decision steps carry the call id, the outcome, and `via` only, never the tool arguments.

A suspended run is not an error. On `run.suspended` the `invoke_agent` span and every child span still open end with status `ok` and the attribute `prism.run.suspended: true`, and the `gen_ai.invoke_agent.duration` sample is recorded with `prism.run.outcome: "suspended"`. `decision.resolved` ends nothing: the resumed run opens its own `invoke_agent` span. A workflow suspension (`workflow_suspended`) still ends its spans with `error`.

`gen_ai.response.finish_reasons` is a string array (`["end_turn"]`), as the OpenTelemetry GenAI conventions define it. `PrismSpan.setAttribute` takes a `PrismAttributeValue`: a scalar, a string array, or a JSON object or array. A custom tracer gets the last two only with `content.structured` on.

A timeline keeps at most `maxSteps` steps (default 1,000). Later steps are dropped, not thrown: the timeline then has `truncated: true` and `droppedSteps` (how many were dropped). A timeline under the bound has neither field.

`handleDelegation` takes the delegation lifecycle (`started` / `finished` / `error` / `rejected`) with the child's `origin` and opens one `prism.agent.delegate` child span under the parent run, attributed with the same `ORIGIN_ATTRIBUTES`.

## Evaluation telemetry

A host holding a `createOpenTelemetryInstrumentation()` instance can connect evals with
this structural adapter (no helper or exporter registration is needed):

```ts
import type { EvaluationTelemetry } from "@arnilo/prism-extensions/observability";
const telemetry = { handleEvaluation: (e: EvaluationTelemetry) => instrumentation.handleEvaluation(e) };
// Pass telemetry to scoreRun, scoreRunLive, runExperiment, or runScenario.
```

`handleEvaluation` emits `gen_ai.evaluation.result` with the evaluation name, status,
optional numeric score, and `hasReason` only. Reasons and model content never become
attributes. If the run has ended, it emits a finished standalone span; metrics use only
status labels. A simulator failure before a run uses its evaluation record id for standalone
correlation. Package setup keeps its instrumentation private: use a host-held instance for
this adapter. This does not register an SDK/exporter or require a kernel event.

## Cost

Observe handlers are never awaited. `message.delta` is not observed. Each event costs one span operation or one metric record. `@opentelemetry/api` loads only when this package is listed. See [Exporting with OTLP](#exporting-with-otlp) and [Exporting content](#exporting-content) for what those options add.

## Library surface

`createOpenTelemetryInstrumentation`, `wrapOpenTelemetryApi`, and `createInMemoryTelemetry` stay exported for hosts that drive spans themselves. `handleAgentEvent(event, { tenantId, runMessages })` takes what the event does not carry; `attachSession` has neither, so it records no tenant label, no run input and no tool result. The workflow spans (`createWorkflowInstrumentation`), the execution timeline (`createTimelineFolder`, `createWorkflowTimelineFolder`, `projectAgentTimeline`, `projectTraceTimeline`, `projectWorkflowTimeline`), the summaries (`summarizeTimeline`, `summarizeSession`), and the RAG telemetry seam (`createRagTelemetry`) moved here from the 0.12 governance observability subpath in plan 168 Task 6. `@arnilo/prism-extensions/workflows` and `@arnilo/prism-hosts/evals` are type-only references. The RAG telemetry types are declared here structurally, so this package never imports the experimental `@arnilo/prism-knowledge/rag`; a test asserts that package's `RagTelemetry` stays assignable to them.

## Optional peer

The optional peer `@opentelemetry/api` is host-owned (`bun add @opentelemetry/api`); register your telemetry SDK in the host. The five SDK peers are needed only for [`export`](#exporting-with-otlp). See [optional peer dependencies](../../../docs/peer-dependencies.md).
