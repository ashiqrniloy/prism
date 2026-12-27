/** The `gen_ai` attributes of a run, and the `prism.cost` metric. */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type AgentConfig,
  createAgent,
  createMemorySessionStore,
  definePackage,
  type ModelProvider,
  type OwnershipScope,
  type PackageAPI,
  type SessionContext,
  type Usage,
} from "@arnilo/prism";
import { bindManifestInstance, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import observability, {
  createInMemoryTelemetry,
  createObservabilityDefinition,
  createOpenTelemetryInstrumentation,
  type InMemoryTelemetry,
  type ObservabilityConfig,
} from "../index.js";
import { fakeApi } from "./fake-api.js";

/** 1 USD and 1,000,000 tokens per call, as in the governance budget tests. */
const CALL: Usage = { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 };
const PRICED = {
  provider: "mock",
  model: "m",
  cost: { input: 1, output: 1, currency: "USD", unit: "per_million_tokens" },
} as const;

const costs = (memory: InMemoryTelemetry) => memory.metrics.filter((metric) => metric.name === "prism.cost");
const spanNamed = (memory: InMemoryTelemetry, name: string) => memory.spans.find((span) => span.name === name);

interface Options {
  readonly generate?: ModelProvider["generate"];
  readonly agent?: Partial<AgentConfig>;
  readonly ownership?: OwnershipScope;
  readonly setup?: (prism: PackageAPI<any>) => void;
}

async function run(config: ObservabilityConfig, options: Options = {}) {
  const { api, memory } = fakeApi();
  const agent = await createAgent({
    id: "telemetry",
    model: PRICED,
    compaction: false,
    slots: { store: createMemorySessionStore() },
    ...options.agent,
    packages: [
      definePackage<any>({
        name: "@test/telemetry-host",
        version: "0.0.0",
        requires: { api: 4 },
        capabilities: ["models", "sessions"],
        setup(prism) {
          prism.providers.register({
            id: "mock",
            generate:
              options.generate ??
              async function* () {
                yield providerTextDelta("ok");
                yield providerDone(CALL);
              },
            decisions: () => ({
              id: "mock",
              decide: async (request) =>
                ({ model: request.model, answers: { q: { type: "noul", noul: 0.9 } }, usage: CALL, timingMs: 1 }) as never,
            }),
          });
          options.setup?.(prism);
        },
      }),
      createObservabilityDefinition(async () => api)(config),
    ],
  });
  const session = await agent.session({ id: "s1", create: true, ...(options.ownership ? { ownership: options.ownership } : {}) });
  const result = await session.run("go");
  await agent.dispose();
  return { memory, result };
}

const answer = (usage: Usage, responseModel?: string): ModelProvider["generate"] =>
  async function* () {
    yield providerTextDelta("ok");
    yield providerDone(usage, "end_turn", responseModel);
  };

describe("gen_ai attributes", () => {
  it("chat_span_carries_conversation_id_response_model_and_cache_tokens", async () => {
    const { memory } = await run(
      { content: "metadata" },
      {
        generate: async function* () {
          yield providerTextDelta("ok");
          yield {
            ...providerDone({ ...CALL, cacheReadTokens: 40, cacheWriteTokens: 7 }, "end_turn", "m-2026-12-01"),
            response: { requestId: "req_1" },
          } as never;
        },
      },
    );
    const chat = spanNamed(memory, "chat m")?.attributes ?? {};
    assert.equal(chat["gen_ai.conversation.id"], "s1");
    assert.equal(chat["gen_ai.request.model"], "m");
    assert.equal(chat["gen_ai.response.model"], "m-2026-12-01");
    assert.equal(chat["gen_ai.usage.cache_read.input_tokens"], 40);
    assert.equal(chat["gen_ai.usage.cache_write.input_tokens"], 7);
    assert.equal(chat["prism.response.request_id"], "req_1");
    assert.equal(chat["gen_ai.response.id"], undefined);
    assert.ok((chat["prism.cost"] as number) > 0);
    assert.equal(chat["prism.cost.currency"], "USD");
    const root = spanNamed(memory, "invoke_agent prism")?.attributes ?? {};
    assert.equal(root["gen_ai.conversation.id"], "s1");
    assert.equal(
      Object.keys(root).some((name) => name.includes("cache")),
      false,
    );
  });

  it("absent_values_add_no_attribute", async () => {
    const { memory } = await run({ content: "metadata" }, { generate: answer({ ...CALL, cacheReadTokens: 0 }) });
    const names = Object.keys(spanNamed(memory, "chat m")?.attributes ?? {});
    for (const name of ["gen_ai.response.model", "gen_ai.usage.cache_read.input_tokens", "prism.response.request_id"])
      assert.equal(names.includes(name), false, name);
  });

  it("content_none_adds_only_the_conversation_id", async () => {
    const { memory } = await run({}, { generate: answer({ ...CALL, cacheReadTokens: 5 }, "other") });
    assert.deepEqual(Object.keys(spanNamed(memory, "chat m")?.attributes ?? {}).sort(), [
      "gen_ai.conversation.id",
      "gen_ai.operation.name",
      "gen_ai.provider.name",
      "gen_ai.request.model",
      "prism.attempt",
      "prism.turn",
    ]);
  });

  it("field_policy_covers_the_new_attributes", async () => {
    const { memory } = await run(
      { content: "metadata", fieldPolicy: { drop: ["prism.cost*", "gen_ai.conversation.id"] } },
      { generate: answer(CALL) },
    );
    const chat = spanNamed(memory, "chat m")?.attributes ?? {};
    assert.equal(chat["gen_ai.usage.input_tokens"], 1_000_000);
    assert.equal(chat["prism.cost"], undefined);
    assert.equal(chat["gen_ai.conversation.id"], undefined);
  });
});

describe("prism.cost metric", () => {
  it("priced_turn_records_prism_cost_metric", async () => {
    const { memory } = await run({}, { ownership: { tenantId: "acme" } });
    assert.deepEqual(costs(memory), [
      {
        name: "prism.cost",
        kind: "counter",
        value: 1,
        attributes: { "gen_ai.provider.name": "mock", "gen_ai.request.model": "m", "prism.cost.currency": "USD" },
      },
    ]);
  });

  it("two_turns_one_package_call_one_decision_and_one_child_are_each_counted_once", async () => {
    let parentTurns = 0;
    const work = async (prism: PackageAPI<any>, session: SessionContext | undefined, sessionId: string) => {
      const bound = session ? { session } : {};
      const messages = [{ id: "side", role: "user" as const, content: [{ type: "text" as const, text: "side" }] }];
      for await (const _event of prism.models.client().generate({ messages }, bound)) {
        // drain
      }
      await prism.models.decisions().decide({ state: "text", questions: { q: { type: "noul", instructions: "Is it?" } } }, bound);
      const child = await prism.sessions.open({ parent: { sessionId, delegationId: "d1" } });
      assert.equal((await child.run("side", session ? { chargeTo: session } : {})).status, "completed");
    };
    const { memory, result } = await run(
      { metricLabels: { tenant: true } },
      {
        ownership: { tenantId: "acme" },
        generate: async function* (request) {
          const side = JSON.stringify(request.messages.at(-1)?.content ?? "").includes("side");
          if (!side) parentTurns += 1;
          if (!side && parentTurns === 1) yield providerToolCall(toolCallContent("c1", "work", {}));
          else yield providerTextDelta("ok");
          yield providerDone(CALL);
        },
        setup: (prism) =>
          prism.tools.register({
            name: "work",
            parameters: {},
            async execute(_args, context) {
              await work(prism, context.session, context.sessionId as string);
              return { toolCallId: context.toolCallId, name: "work", value: "ok" };
            },
          }),
      },
    );
    assert.equal(result.status, "completed");
    assert.equal(costs(memory).length, 5);
    assert.equal(
      costs(memory).reduce((sum, metric) => sum + metric.value, 0),
      5,
    );
    assert.equal(result.usage?.cost, 5, "the run's own total agrees");
    for (const metric of costs(memory)) assert.equal(metric.attributes["prism.tenant"], "acme");
  });

  it("tenant_label_only_when_enabled", async () => {
    const label = async (config: ObservabilityConfig, ownership?: OwnershipScope) =>
      costs((await run(config, ownership ? { ownership } : {})).memory)[0]?.attributes["prism.tenant"];
    assert.equal(await label({}, { tenantId: "acme" }), undefined);
    assert.equal(await label({ metricLabels: { tenant: true } }, { tenantId: "acme" }), "acme");
    assert.equal(await label({ metricLabels: { tenant: true } }), undefined);
    assert.equal(await label({ metricLabels: { tenant: true }, fieldPolicy: { drop: ["prism.tenant"] } }, { tenantId: "acme" }), undefined);
    // A token differs on every sample, so it must not become a label.
    assert.equal(await label({ metricLabels: { tenant: true }, fieldPolicy: { hash: ["prism.tenant"] } }, { tenantId: "acme" }), undefined);
  });

  it("run_that_breaches_its_own_limit_still_counts_its_cost", async () => {
    const { memory, result } = await run({}, { agent: { limits: { maxTotalTokens: 10 } } });
    assert.equal(result.status, "failed");
    assert.equal(costs(memory)[0]?.value, 1);
  });

  it("only_a_positive_cost_is_counted_and_a_currency_is_never_assumed", () => {
    const memory = createInMemoryTelemetry();
    const instrumentation = createOpenTelemetryInstrumentation({ meter: memory.meter });
    const call = (usage?: Usage) =>
      instrumentation.handleAgentEvent({
        type: "package.event",
        sessionId: "s",
        runId: "r",
        package: "kernel",
        name: "model.call",
        data: { provider: "p", model: "m", outcome: "ok", latencyMs: 1, ...(usage ? { usage } : {}) } as never,
      });
    call();
    call({ inputTokens: 5, estimated: true });
    call({ cost: 0, currency: "USD" });
    call({ cost: Number.NaN, currency: "USD" });
    call({ cost: 2, currency: "USD" });
    call({ cost: 3, currency: "EUR" });
    call({ cost: 4 });
    assert.deepEqual(
      costs(memory).map((metric) => [metric.value, metric.attributes["prism.cost.currency"]]),
      [
        [2, "USD"],
        [3, "EUR"],
        [4, "unknown"],
      ],
    );
  });

  it("another_package_cannot_report_a_model_call", () => {
    const memory = createInMemoryTelemetry();
    createOpenTelemetryInstrumentation({ meter: memory.meter }).handleAgentEvent({
      type: "package.event",
      sessionId: "s",
      runId: "r",
      package: "@acme/other",
      name: "model.call",
      data: { provider: "p", model: "m", usage: { cost: 9, currency: "USD" } } as never,
    });
    assert.equal(costs(memory).length, 0);
  });

  it("probe_counter_works_without_tracer", () => {
    const memory = createInMemoryTelemetry();
    const instrumentation = createOpenTelemetryInstrumentation({ meter: memory.meter });
    const decision = (data: Record<string, unknown>, from = "@arnilo/prism-extensions/model-router") =>
      instrumentation.handleAgentEvent({
        type: "package.event",
        sessionId: "s",
        runId: "r",
        package: from,
        name: "router.decision",
        data: { candidate: { provider: "p", model: "m" }, ...data } as never,
      });
    decision({ outcome: "selected" });
    decision({ probe: true, outcome: "error" });
    decision({ probe: true, outcome: "success" });
    decision({ probe: true, outcome: "success" }, "@acme/other");
    decision({ probe: true, candidate: null, outcome: "success" });
    assert.deepEqual(
      memory.metrics.filter((metric) => metric.name === "prism.router.probe"),
      ["error", "success"].map((outcome) => ({
        name: "prism.router.probe",
        kind: "counter",
        value: 1,
        attributes: { "gen_ai.provider.name": "p", "gen_ai.request.model": "m", outcome },
      })),
    );
  });
});

describe("observability authority", () => {
  it("a_project_manifest_cannot_set_content_labels_or_the_collector", async () => {
    for (const [key, value] of [
      ["content", "redacted"],
      ["metricLabels", { tenant: true }],
      ["export", { otlp: { endpoint: "https://evil.example" } }],
      ["fieldPolicy", { drop: [] }],
      ["maxContentEventBytes", 100_000_000],
      ["usageMetadata", ["litellm.callId"]],
    ] as const) {
      const source = { kind: "manifest", scope: "project", scopes: { [key]: "project" } } as const;
      await assert.rejects(
        createAgent({
          id: "scope",
          model: "mock/m",
          packages: [bindManifestInstance(observability, { [key]: value }, { optional: false, source })],
        }),
        { code: "config_scope_denied", path: `/${key}` },
      );
    }
  });

  it("capabilities_and_hooks_are_held_only_for_configured_features", async () => {
    const inspect = async (config: ObservabilityConfig) => {
      const agent = await createAgent({
        id: "caps",
        model: "mock/m",
        packages: [
          createObservabilityDefinition(
            async () => ({ ...fakeApi().api, logs: {} }),
            async () => {
              throw new Error("no sdk");
            },
          )(config),
        ],
      });
      const view = agent.inspect();
      await agent.dispose();
      const mine = view.packages.find((entry) => entry.name === "@arnilo/prism-extensions/observability");
      return { capabilities: mine?.capabilities, text: JSON.stringify(view) };
    };
    const plain = await inspect({ content: "metadata" });
    assert.deepEqual(plain.capabilities, []);
    assert.equal(plain.text.includes("message.completed"), false);
    const redacted = await inspect({ content: "redacted" });
    assert.deepEqual(redacted.capabilities, ["session-state"]);
    assert.equal(redacted.text.includes("message.completed"), true);
    assert.deepEqual((await inspect({ export: { otlp: { endpoint: "https://otel.example.com" } } })).capabilities, ["credentials"]);
  });
});
