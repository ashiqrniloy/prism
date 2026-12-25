/** The `export` preset, against a collector on this machine. */
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type AgentConfig,
  type AgentEvent,
  createAgent,
  createMemorySessionStore,
  definePackage,
  type ModelProvider,
  providerDone,
  providerTextDelta,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import observability, {
  createObservabilityDefinition,
  type ObservabilityConfig,
  type ObservabilityExportConfig,
  type OpenTelemetryApiModule,
} from "../index.js";
import { fakeApi } from "./fake-api.js";

const TOKEN = "otlp-token-0123456789abcdef";
const TOKEN_ENV = "PRISM_TEST_OTLP_TOKEN";
const AUTH = { authorization: { ref: `env:${TOKEN_ENV}`, prefix: "Bearer " } };
const realApi = async () => (await import("@opentelemetry/api")) as unknown as OpenTelemetryApiModule;

interface Received {
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}
const servers: Server[] = [];
const touchedEnv = new Map<string, string | undefined>();

function setEnv(name: string, value: string): void {
  if (!touchedEnv.has(name)) touchedEnv.set(name, process.env[name]);
  process.env[name] = value;
}

afterEach(() => {
  for (const [name, value] of touchedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  touchedEnv.clear();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

async function collector(answer: (response: ServerResponse, request: Received) => void = (response) => response.end()) {
  const received: Received[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const entry = { url: request.url ?? "", headers: request.headers, body: Buffer.concat(chunks) };
      received.push(entry);
      answer(response, entry);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { received, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const provider: ModelProvider = {
  id: "mock",
  async *generate() {
    yield providerTextDelta("done");
    yield providerDone({ inputTokens: 3, outputTokens: 4 });
  },
};

async function run(config: ObservabilityConfig, definition = createObservabilityDefinition(realApi), after: AgentConfig["packages"] = []) {
  const logs: unknown[] = [];
  const log = (...args: unknown[]) => void logs.push(args);
  const agent = await createAgent({
    id: "otlp",
    model: { provider: "mock", model: "demo" },
    compaction: false,
    slots: { store: createMemorySessionStore() },
    host: { log: { debug: log, info: log, warn: log, error: log } } as AgentConfig["host"],
    packages: [providerPackage("test-provider", [provider]), definition(config), ...after],
  });
  const events: AgentEvent[] = [];
  const session = await agent.session({ id: "s1", create: true });
  const subscription = session.subscribe();
  const collect = (async () => {
    for await (const event of subscription) events.push(event);
  })();
  const result = await session.run("hello");
  assert.equal(result.status, "completed");
  const startedAt = performance.now();
  await agent.dispose();
  const disposeMs = performance.now() - startedAt;
  await collect;
  return { events, logs, disposeMs, notes: agent.inspect().statusNotes.map((note) => note.message) };
}

const load = (otlp: ObservabilityExportConfig["otlp"]) =>
  createAgent({ id: "otlp", model: "mock/demo", packages: [createObservabilityDefinition(realApi)({ export: { otlp } })] });

describe("otlp preset", () => {
  it("otlp_preset_exports_a_span_to_the_collector", async () => {
    setEnv(TOKEN_ENV, TOKEN);
    for (const protocol of ["http/protobuf", "http/json"] as const) {
      const { endpoint, received } = await collector();
      const { notes } = await run({
        serviceName: "billing-agent",
        content: "redacted",
        export: { otlp: { endpoint: `${endpoint}/base/`, headers: AUTH, protocol } },
      });
      assert.deepEqual(notes, [], "disposing flushed both signals without a failure");
      assert.deepEqual(received.map(({ url }) => url).sort(), ["/base/v1/metrics", "/base/v1/traces"]);
      for (const { headers } of received) {
        assert.equal(headers["content-type"], protocol === "http/json" ? "application/json" : "application/x-protobuf");
        assert.equal(headers.authorization, `Bearer ${TOKEN}`);
      }
      const traces = received.find(({ url }) => url.endsWith("/traces")) as Received;
      const metrics = received.find(({ url }) => url.endsWith("/metrics")) as Received;
      if (protocol === "http/protobuf") {
        assert.equal(traces.body[0], 0x0a, "field 1, resource_spans, length-delimited");
        for (const text of ["invoke_agent prism", "chat demo", "billing-agent", "gen_ai.output.messages", "content"])
          assert.ok(traces.body.includes(text), text);
        assert.equal(metrics.body[0], 0x0a);
        assert.ok(metrics.body.includes("gen_ai.client.token.usage"));
        continue;
      }
      const scope = JSON.parse(traces.body.toString()).resourceSpans[0];
      const attributes = (list: { key: string; value: unknown }[]) => Object.fromEntries(list.map(({ key, value }) => [key, value]));
      assert.deepEqual(attributes(scope.resource.attributes)["service.name"], { stringValue: "billing-agent" });
      const spans = scope.scopeSpans[0].spans as { name: string; spanId: string; parentSpanId?: string; attributes: [] }[];
      const root = spans.find((span) => span.name === "invoke_agent prism");
      assert.equal(spans.find((span) => span.name === "chat demo")?.parentSpanId, root?.spanId);
      const output = attributes(root?.attributes ?? [])["gen_ai.output.messages"] as { arrayValue?: unknown };
      assert.ok(output.arrayValue, "a structured value reaches the collector as one");
      assert.match(metrics.body.toString(), /gen_ai\.client\.token\.usage/);
    }
  }, 30_000);

  it("environment_variables_change_no_request", async () => {
    setEnv(TOKEN_ENV, TOKEN);
    const other = await collector();
    setEnv("OTEL_EXPORTER_OTLP_HEADERS", "x-env=leaked,authorization=wrong");
    setEnv("OTEL_EXPORTER_OTLP_TRACES_HEADERS", "x-env-traces=leaked");
    setEnv("OTEL_EXPORTER_OTLP_COMPRESSION", "gzip");
    setEnv("OTEL_EXPORTER_OTLP_ENDPOINT", other.endpoint);
    setEnv("OTEL_EXPORTER_OTLP_TIMEOUT", "1");
    setEnv("HTTP_PROXY", other.endpoint);
    setEnv("http_proxy", other.endpoint);
    setEnv("NO_PROXY", "");
    setEnv("no_proxy", "");
    setEnv("OTEL_SERVICE_NAME", "from-env");
    setEnv("OTEL_RESOURCE_ATTRIBUTES", "env.attribute=leaked");
    setEnv("OTEL_SDK_DISABLED", "true");
    setEnv("OTEL_TRACES_SAMPLER", "always_off");
    setEnv("OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE", "delta");
    const { endpoint, received } = await collector();
    await run({ export: { otlp: { endpoint, headers: AUTH, protocol: "http/json" } } });
    assert.equal(other.received.length, 0);
    assert.equal(received.length, 2);
    for (const { headers, body } of received) {
      assert.equal(headers.authorization, `Bearer ${TOKEN}`);
      assert.equal(headers["x-env"], undefined);
      assert.equal(headers["x-env-traces"], undefined);
      assert.equal(headers["content-encoding"], undefined);
      assert.doesNotMatch(body.toString(), /leaked|from-env/);
      if (body.includes("resourceMetrics")) assert.doesNotMatch(body.toString(), /"aggregationTemporality":1/);
    }
  }, 30_000);

  it("sdk_is_not_loaded_without_export", async () => {
    const loaded: string[] = [];
    const sdk = async (name: string) => {
      loaded.push(name);
      return import(name);
    };
    const { memory, api } = fakeApi();
    await run(
      { content: "metadata" },
      createObservabilityDefinition(async () => api, sdk),
    );
    assert.deepEqual(loaded, []);
    assert.ok(memory.spans.length > 0);
    const { endpoint } = await collector();
    await run({ export: { otlp: { endpoint } } }, createObservabilityDefinition(realApi, sdk));
    assert.equal(loaded.length, 5);
  }, 30_000);

  it("missing_sdk_package_notes_and_registers_nothing", async () => {
    const { endpoint, received } = await collector();
    for (const missing of ["sdk-trace", "sdk-metrics", "resources", "otlp-exporter-base", "otlp-transformer"]) {
      const { api, memory } = fakeApi();
      const definition = createObservabilityDefinition(
        async () => ({ ...api, logs: {} }),
        async (name) => {
          if (name.startsWith(`@opentelemetry/${missing}`)) throw new Error("Cannot find module");
          return import(name);
        },
      );
      const { notes } = await run({ export: { otlp: { endpoint } } }, definition);
      assert.deepEqual(notes, [`observability \`export\` cannot load @opentelemetry/${missing}; observability exports nothing`]);
      assert.equal(memory.spans.length, 0, "it does not fall back to the global API");
    }
    assert.equal(received.length, 0);
  }, 30_000);

  it("an_api_too_old_for_the_sdk_is_a_note", async () => {
    const { api, memory } = fakeApi();
    const { notes } = await run(
      { export: { otlp: { endpoint: "https://otel.example.com" } } },
      createObservabilityDefinition(async () => api),
    );
    assert.match(notes[0] ?? "", /needs @opentelemetry\/api 1\.10/);
    assert.equal(memory.spans.length, 0);
  });

  it("only_the_chosen_signals_are_exported", async () => {
    for (const [config, expected] of [
      [{ signals: ["traces"] }, ["/v1/traces"]],
      [{ signals: ["metrics"] }, ["/v1/metrics"]],
      [{}, ["/v1/traces"]],
    ] as const) {
      const { endpoint, received } = await collector();
      await run({
        ...("signals" in config ? {} : { metrics: false }),
        export: { otlp: { endpoint, ...(config as { signals?: ["traces"] }) } },
      });
      assert.deepEqual(
        received.map(({ url }) => url),
        expected,
      );
    }
  }, 30_000);

  it("literal_header_fails_config_validation", async () => {
    await assert.rejects(load({ endpoint: "https://otel.example.com", headers: { authorization: { ref: TOKEN } } }), (error) => {
      assert.equal((error as { code?: string }).code, "secret_literal");
      assert.equal(String(error).includes(TOKEN), false);
      return true;
    });
  });

  it("an_endpoint_that_would_leak_fails_the_load", async () => {
    for (const endpoint of ["http://otel.example.com", "ftp://127.0.0.1", "not a url", `https://user:${TOKEN}@otel.example.com`]) {
      await assert.rejects(load({ endpoint }), (error) => {
        assert.equal((error as { code?: string }).code, "config_invalid", endpoint);
        assert.equal(String(error).includes(TOKEN), false);
        return true;
      });
    }
  });

  it("header_secret_never_in_events_or_errors", async () => {
    setEnv(TOKEN_ENV, TOKEN);
    const { diag } = await import("@opentelemetry/api");
    const diagnostics: unknown[] = [];
    const record = (...args: unknown[]) => void diagnostics.push(args.map(String));
    diag.setLogger({ error: record, warn: record, info: record, debug: () => {}, verbose: () => {} });
    try {
      const { endpoint, received } = await collector((response, { headers }) => {
        response.statusCode = 401;
        response.end(`bad token ${headers.authorization}`);
      });
      const { events, logs, notes } = await run({ export: { otlp: { endpoint, headers: AUTH } } });
      assert.equal(received.length, 2);
      assert.deepEqual([...notes].sort(), [
        "observability: an OTLP metrics export failed with HTTP 401",
        "observability: an OTLP traces export failed with HTTP 401",
      ]);
      assert.equal(JSON.stringify([events, logs, notes, diagnostics]).includes(TOKEN), false);
    } finally {
      diag.disable();
    }
  }, 30_000);

  it("a_missing_header_secret_sends_nothing", async () => {
    const { endpoint, received } = await collector();
    const { notes } = await run({ export: { otlp: { endpoint, headers: { authorization: { ref: "env:PRISM_TEST_OTLP_UNSET" } } } } });
    assert.equal(received.length, 0);
    assert.ok(notes.some((note) => note.includes("env:PRISM_TEST_OTLP_UNSET is unavailable")));
  }, 30_000);

  it("dispose_flushes_within_the_timeout", async () => {
    // Accepts the request and never answers.
    const { endpoint, received } = await collector(() => {});
    const { disposeMs, notes } = await run({ export: { otlp: { endpoint }, shutdownTimeoutMs: 400 } });
    assert.equal(received.length, 2, "the flush was tried");
    assert.ok(disposeMs < 5_000, `${disposeMs} ms`);
    assert.ok(notes.length > 0, "lost telemetry is noted");
  }, 30_000);

  it("dispose_closes_a_connection_the_collector_keeps_busy", async () => {
    const closed: Promise<unknown>[] = [];
    const { endpoint } = await collector((response) => {
      response.writeHead(200);
      const timer = setInterval(() => response.write("x"), 20);
      closed.push(new Promise((resolve) => response.on("close", resolve)).finally(() => clearInterval(timer)));
    });
    await run({ export: { otlp: { endpoint }, shutdownTimeoutMs: 400 } });
    assert.equal(closed.length, 2);
    const open = new Promise((_, reject) => setTimeout(() => reject(new Error("still open")), 5_000).unref());
    await Promise.race([Promise.all(closed), open]);
  }, 30_000);

  it("the_last_export_has_its_header_when_the_keyring_is_removed_first", async () => {
    const { endpoint, received } = await collector();
    const ring = definePackage({
      name: "@test/ring",
      version: "0.0.0",
      requires: { api: 2 },
      capabilities: ["slot:credentials"],
      setup(prism) {
        prism.slots.credentials.provide({
          resolve: async (ref) => (ref.startsWith("keyring:") ? { type: "bearer", value: TOKEN } : undefined),
        });
      },
    });
    // Packages are disposed in reverse order, so the keyring listed last goes first.
    const { notes } = await run({ export: { otlp: { endpoint, headers: { authorization: { ref: "keyring:otlp" } } } } }, undefined, [ring]);
    assert.deepEqual(notes, []);
    assert.deepEqual(
      received.map(({ headers }) => headers.authorization),
      [TOKEN, TOKEN],
    );
  }, 30_000);

  it("the_host_sdk_is_left_alone", async () => {
    const api = await import("@opentelemetry/api");
    const before = [api.trace.getTracerProvider(), api.metrics.getMeterProvider()];
    const { endpoint } = await collector();
    await run({ export: { otlp: { endpoint } } });
    assert.equal(api.trace.getTracer("probe").startSpan("probe").isRecording(), false);
    assert.deepEqual([api.trace.getTracerProvider(), api.metrics.getMeterProvider()], before);
  }, 30_000);

  it("the_package_definition_accepts_the_documented_config", async () => {
    const agent = await createAgent({
      id: "docs",
      model: "mock/demo",
      packages: [
        observability({
          serviceName: "agent",
          export: {
            otlp: { endpoint: "https://otel.example.com", headers: { authorization: { ref: "env:OTLP_AUTH", prefix: "Bearer " } } },
          },
        }),
      ],
    });
    assert.deepEqual(agent.inspect().statusNotes, []);
    await agent.dispose();
  });
});
