import { createInMemoryTelemetry, type OpenTelemetryApiModule } from "../index.js";

/** A stand-in for `@opentelemetry/api` that records into the in-memory telemetry. */
export function fakeApi(
  memory = createInMemoryTelemetry(),
  tracerOverride?: unknown,
): { api: OpenTelemetryApiModule; memory: typeof memory } {
  const toStatus = (code: number) => (code === 1 ? "ok" : "error");
  const api: OpenTelemetryApiModule = {
    trace: {
      getTracer: () =>
        tracerOverride ?? {
          startSpan(name: string, options: { attributes?: Record<string, never>; kind?: number } = {}, parent?: unknown) {
            const span = memory.tracer.startSpan(name, {
              attributes: options.attributes,
              kind: options.kind === 2 ? "client" : "internal",
              parent: parent as never,
            });
            return {
              setAttribute: span.setAttribute.bind(span),
              setStatus: (status: { code: number; message?: string }) => span.setStatus(toStatus(status.code), status.message),
              addEvent: span.addEvent?.bind(span),
              spanContext: () => span.spanContext?.(),
              end: span.end.bind(span),
              prism: span,
            };
          },
        },
      setSpan: (_context, span) => (span as { prism: unknown }).prism,
    },
    metrics: { getMeter: () => memory.meter },
    context: { active: () => undefined },
  };
  return { api, memory };
}
