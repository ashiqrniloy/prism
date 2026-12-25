import assert from "node:assert/strict";
import { test } from "bun:test";
import { createInMemoryTelemetry, createOpenTelemetryInstrumentation, wrapOpenTelemetryApi } from "../instrumentation.js";

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";

test("observability_span_uses_w3c_trace_id", () => {
  const memory = createInMemoryTelemetry();
  const references: string[] = [];
  const telemetry = createOpenTelemetryInstrumentation({
    tracer: memory.tracer,
    meter: memory.meter,
    onTraceReference: ({ traceId }) => references.push(traceId),
  });
  telemetry.handleAgentEvent({ type: "run.started", sessionId: "s1", runId: "r1", traceId: TRACE_ID });
  telemetry.handleAgentEvent({ type: "run.completed", sessionId: "s1", runId: "r1", status: "completed" });
  const span = memory.spans.find((item) => item.name === "invoke_agent prism");
  assert.equal(span?.traceId, TRACE_ID);
  assert.equal(telemetry.traceId("r1"), TRACE_ID);
  assert.deepEqual(references, [TRACE_ID]);
  assert.equal(span?.attributes["prism.trace_id"], undefined);
});

test("non_w3c_trace_id_falls_back_to_attribute", () => {
  const memory = createInMemoryTelemetry();
  const telemetry = createOpenTelemetryInstrumentation({ tracer: memory.tracer, meter: memory.meter });
  telemetry.handleAgentEvent({ type: "run.started", sessionId: "s1", runId: "r1", traceId: "host-trace-1" });
  const span = memory.spans.find((item) => item.name === "invoke_agent prism");
  assert.ok(span);
  assert.notEqual(span.traceId, "host-trace-1");
  assert.match(span.traceId, /^[0-9a-f]{32}$/);
  assert.equal(span.attributes["prism.trace_id"], "host-trace-1");

  const zeros = createInMemoryTelemetry();
  const zeroTelemetry = createOpenTelemetryInstrumentation({ tracer: zeros.tracer, meter: zeros.meter });
  zeroTelemetry.handleAgentEvent({ type: "run.started", sessionId: "s2", runId: "r2", traceId: "0".repeat(32) });
  const zeroSpan = zeros.spans.find((item) => item.name === "invoke_agent prism");
  assert.notEqual(zeroSpan?.traceId, "0".repeat(32));
  assert.equal(zeroSpan?.attributes["prism.trace_id"], "0".repeat(32));
});

test("wrapOpenTelemetryApi_forces_the_trace_id_through_setSpanContext", () => {
  const contexts: Array<{ traceId: string; spanId: string; traceFlags: number } | undefined> = [];
  let forced: unknown;
  const wrapped = wrapOpenTelemetryApi(
    {
      startSpan(_name, _options, context) {
        forced = context;
        return {
          setAttribute() {},
          setStatus() {},
          spanContext: () => ({ traceId: TRACE_ID, spanId: "b".repeat(16) }),
          end() {},
        };
      },
    },
    undefined,
    {
      context: { active: () => "ambient" },
      trace: {
        setSpan: () => ({ parent: true }),
        setSpanContext: (_context, spanContext) => {
          contexts.push(spanContext);
          return { forced: spanContext.traceId };
        },
      },
    },
  );
  const telemetry = createOpenTelemetryInstrumentation({ tracer: wrapped.tracer });
  telemetry.handleAgentEvent({ type: "run.started", sessionId: "s1", runId: "r1", traceId: TRACE_ID });
  assert.deepEqual(forced, { forced: TRACE_ID });
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0]?.traceId, TRACE_ID);
  assert.equal(contexts[0]?.traceFlags, 1);
  assert.equal(contexts[0]?.spanId.length, 16);
  assert.notEqual(contexts[0]?.spanId, "0".repeat(16));
});
