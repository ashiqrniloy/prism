/** Usage is priced from the host's catalog, else the model's own cost, else its provider's catalog. */

import { afterEach, describe, it, jest, spyOn } from "bun:test";
import assert from "node:assert/strict";
import {
  type AgentConfig,
  type AgentEvent,
  createAgent,
  createMemorySessionStore,
  createModelCostCatalog,
  definePackage,
  type HookRegistrar,
  type ModelConfig,
  type ModelCost,
  type ModelProvider,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
  type SessionContext,
  toolCallContent,
  type Usage,
} from "../index.js";
import { withCatalogCost } from "../models/cost-catalog.js";
import { createProviderRegistry } from "../packages/provider-registry.js";
import { providerPackage } from "../provider-kit/index.js";

const MILLION: Usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, totalTokens: 2_000_000 };
const PRICE: ModelCost = { input: 1, output: 2, currency: "USD", unit: "per_million_tokens" };

interface FakeProvider extends ModelProvider {
  reads: number;
}

function fakeProvider(id: string, options: { readonly usage?: Usage; readonly catalog?: () => Promise<readonly ModelConfig[]> } = {}) {
  const provider: FakeProvider = {
    id,
    reads: 0,
    async *generate() {
      yield providerTextDelta("ok");
      yield providerDone(options.usage ?? MILLION);
    },
    ...(options.catalog
      ? {
          models: () => {
            provider.reads += 1;
            return options.catalog!();
          },
        }
      : {}),
  };
  return provider;
}

/** Runs an agent whose compaction is off, so the only catalog reads are the pricing ones. */
async function runOnce(config: Partial<AgentConfig>, providers: readonly ModelProvider[], runs = 1) {
  const agent = await createAgent({
    model: "mock/demo",
    compaction: false,
    slots: { store: createMemorySessionStore() },
    packages: [providerPackage("mock-provider", [...providers])],
    ...config,
  });
  const events: AgentEvent[] = [];
  const session = await agent.session({ id: "s", create: true });
  const collected = (async () => {
    for await (const event of session.subscribe({ acrossRuns: true })) events.push(event);
  })();
  const result = await session.run("go");
  for (let run = 1; run < runs; run += 1) await session.run("again");
  await agent.dispose();
  await collected.catch(() => undefined);
  return { result, events };
}

describe("default pricing", () => {
  it("catalog_cost_prices_usage_without_a_host_catalog", async () => {
    const { result } = await runOnce({ model: { provider: "mock", model: "demo", cost: { input: 1, output: 2 } } }, [fakeProvider("mock")]);
    assert.equal(result.usage?.cost, 3);
  });

  it("a_string_model_ref_is_priced_from_its_providers_catalog_with_one_read", async () => {
    const provider = fakeProvider("mock", { catalog: async () => [{ provider: "mock", model: "demo", cost: PRICE }] });
    const { result } = await runOnce({}, [provider], 2);
    assert.equal(result.usage?.cost, 3);
    assert.equal(result.usage?.currency, "USD");
    assert.equal(provider.reads, 1);
  });

  it("host_catalog_wins_over_model_cost", async () => {
    const asked: unknown[] = [];
    const { result } = await runOnce(
      {
        model: { provider: "mock", model: "demo", cost: PRICE },
        costCatalog: {
          get: async (id, options) => {
            asked.push([id, options?.provider]);
            return { input: 10, output: 10, currency: "USD" };
          },
        },
      },
      [fakeProvider("mock")],
    );
    assert.equal(result.usage?.cost, 20);
    assert.deepEqual(asked, [["demo", "mock"]]);
  });

  it("only_an_undefined_host_quote_falls_through", async () => {
    const model = { provider: "mock", model: "demo", cost: PRICE };
    const miss = await withCatalogCost({ costCatalog: { get: async () => undefined } }, model, MILLION);
    assert.equal(miss.usage.cost, 3);
    const thrown = await withCatalogCost(
      {
        costCatalog: {
          get: async () => {
            throw new Error("down");
          },
        },
      },
      model,
      MILLION,
    );
    assert.equal(thrown.usage.cost, undefined, "a failing host catalog never turns into the list price");
    const unusable = await withCatalogCost({ costCatalog: { get: async () => ({ input: 1, unit: "per_token" }) } }, model, MILLION);
    assert.equal(unusable.usage.cost, undefined, "the host's answer is final");
  });

  it("same_model_id_on_two_providers_gets_each_providers_price", async () => {
    const catalog = createModelCostCatalog([
      { provider: "a", model: "org/shared", cost: { input: 1, output: 1 } },
      { provider: "b", model: "org/shared", cost: { input: 5, output: 5 } },
      { provider: "b", model: "only-b", cost: { input: 7 } },
      { provider: "b", model: "unpriced" },
      { provider: "a", model: "half" },
      { provider: "b", model: "half", cost: { input: 9 } },
    ]);
    const price = async (provider: string) =>
      (await withCatalogCost({ costCatalog: catalog }, { provider, model: "org/shared" }, MILLION)).usage.cost;
    assert.equal(await price("a"), 2);
    assert.equal(await price("b"), 10);
    assert.equal(await catalog.get("org/shared"), undefined, "an ambiguous id has no price");
    assert.equal(await catalog.get("half"), undefined, "a second provider without a price still makes the id ambiguous");
    assert.equal((await catalog.get("only-b"))?.input, 7);
    assert.equal(await catalog.get("unpriced", { provider: "b" }), undefined);
    const merged = createModelCostCatalog([
      { provider: "a", model: "m", cost: { input: 1 } },
      { provider: "a", model: "m", cost: { input: 2 } },
    ]);
    assert.equal((await merged.get("m", { provider: "a" }))?.input, 2, "a later entry overrides an earlier one");
  });

  it("a_quote_prices_zero_but_not_a_missing_or_broken_rate", async () => {
    const price = async (cost: ModelCost, usage: Usage = MILLION) =>
      (await withCatalogCost({}, { provider: "mock", model: "demo", cost }, usage)).usage.cost;
    assert.equal(await price({ input: 0, output: 0 }), 0);
    assert.equal(await price({}), undefined);
    assert.equal(await price({ input: 1 }), undefined, "output tokens without an output rate");
    assert.equal(await price({ output: 1 }), undefined, "input tokens without an input rate");
    assert.equal(await price({ input: 1 }, { inputTokens: 1_000_000 }), 1);
    assert.equal(await price({ input: -1, output: 5 }), undefined);
    assert.equal(await price(PRICE, { totalTokens: 100 }), undefined, "no input or output count to price");
    assert.equal(await price({ input: 1, output: 1 }, { ...MILLION, cacheReadTokens: 500_000 }), 1.5, "a missing cache rate counts as 0");
  });

  it("reported_cost_and_estimates_make_no_catalog_read", async () => {
    let reads = 0;
    const pricing = {
      costCatalog: {
        get: async () => {
          reads += 1;
          return PRICE;
        },
      },
      catalogCost: async () => {
        reads += 1;
        return PRICE;
      },
    };
    const model = { provider: "mock", model: "demo" };
    assert.equal((await withCatalogCost(pricing, model, { ...MILLION, cost: 0 })).usage.cost, 0);
    assert.equal((await withCatalogCost(pricing, model, { ...MILLION, estimated: true })).usage.cost, undefined);
    assert.equal(reads, 0);
  });

  it("a_failing_provider_catalog_leaves_usage_unpriced_and_never_fails_the_turn", async () => {
    const { result } = await runOnce({}, [
      fakeProvider("mock", {
        catalog: async () => {
          throw new Error("unreachable");
        },
      }),
    ]);
    assert.equal(result.status, "completed");
    assert.equal(result.usage?.cost, undefined);
    assert.equal(result.usage?.inputTokens, 1_000_000);
  });

  it("routed_turn_is_priced_with_the_served_model", async () => {
    const { result } = await runOnce(
      {
        model: { provider: "mock", model: "demo", cost: PRICE },
        hooks: (hooks) => {
          hooks.on("model.call", async (request, _next, context) =>
            context.call!({ ...request, model: { provider: "other", model: "big", cost: { input: 10, output: 10 } } }),
          );
        },
      },
      [fakeProvider("mock"), fakeProvider("other")],
    );
    assert.equal(result.usage?.cost, 20);
  });

  it("the_last_stream_that_reported_is_the_one_priced", async () => {
    const { result } = await runOnce(
      {
        model: { provider: "mock", model: "demo", cost: PRICE },
        hooks: (hooks) => {
          hooks.on("model.call", async (request, next, context) => {
            // A fallback opened but never read must not decide the price.
            void context.call!({ ...request, model: { provider: "other", model: "big", cost: { input: 10, output: 10 } } });
            return next(request);
          });
        },
      },
      [fakeProvider("mock"), fakeProvider("other")],
    );
    assert.equal(result.usage?.cost, 3);
  });

  it("a_limit_breaching_turn_still_reports_its_priced_usage", async () => {
    const { result, events } = await runOnce(
      { model: { provider: "mock", model: "demo", cost: PRICE }, limits: { maxCost: { amount: 1, currency: "USD" } } },
      [fakeProvider("mock")],
    );
    assert.equal(result.status, "failed");
    const completed = events.filter((event) => event.type === "turn.completed");
    assert.equal(completed.length, 1);
    assert.equal(completed[0]?.usage?.cost, 3);
    assert.ok(completed[0]?.error);
  });

  it("a_failed_turn_that_breaches_still_completes_with_its_usage", async () => {
    const failing: ModelProvider = {
      id: "mock",
      async *generate() {
        yield providerTextDelta("partial");
        yield { type: "usage" as const, usage: MILLION };
        yield { type: "error" as const, error: { name: "Error", message: "broken" } };
      },
    };
    const { result, events } = await runOnce(
      { model: { provider: "mock", model: "demo", cost: PRICE }, limits: { maxCost: { amount: 1, currency: "USD" } } },
      [failing],
    );
    assert.equal(result.status, "failed");
    assert.equal(result.error?.name, "RunLimitError");
    const completed = events.filter((event) => event.type === "turn.completed");
    assert.equal(completed.length, 1);
    assert.equal(completed[0]?.usage?.cost, 3);
  });
});

describe("provider catalog wait", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("a_hung_provider_catalog_delays_one_turn_by_at_most_the_bound", async () => {
    jest.useFakeTimers();
    let answer: (models: readonly ModelConfig[]) => void = () => undefined;
    const registry = createProviderRegistry(
      { id: "slow", provider: fakeProvider("slow", { catalog: () => new Promise((resolve) => (answer = resolve)) }) },
      undefined,
    );
    const model = { provider: "slow", model: "demo" };
    const first = registry.catalogCost(model);
    await Promise.resolve();
    jest.advanceTimersByTime(5_000);
    assert.equal(await first, undefined);
    assert.equal(await registry.catalogCost(model), undefined, "a catalog that already timed out is not waited for again");
    answer([{ ...model, cost: PRICE }]);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(await registry.catalogCost(model), PRICE, "a late answer is used once it arrives");
  });
});

describe("priced model.call events", () => {
  const decisions = {
    id: "mock",
    decide: async () => ({ model: "judge", answers: {}, timingMs: 1, usage: { inputTokens: 1_000_000, outputTokens: 0 } }),
  };

  /** An agent whose `side` tool makes one package model call, or one decision call, with or without its session. */
  async function sideRun(kind: "generate" | "decide", withSession: boolean) {
    let turn = 0;
    const main: ModelProvider = {
      id: "mock",
      models: async () => [
        { provider: "mock", model: "judge", cost: { input: 4, output: 0, currency: "USD" } },
        { provider: "mock", model: "side", cost: PRICE },
      ],
      async *generate(request) {
        if (request.origin) {
          yield providerDone(MILLION);
          return;
        }
        turn += 1;
        if (turn === 1) yield { type: "tool_call" as const, call: toolCallContent("c1", "side", {}) };
        else yield providerTextDelta("done");
        yield providerDone({ inputTokens: 1, outputTokens: 1 });
      },
      decisions: () => decisions as never,
    };
    const side = definePackage<any>({
      name: "@acme/side",
      version: "1.0.0",
      requires: { api: 4 },
      capabilities: ["models"],
      setup: ({ models, tools }: any) => {
        tools.register({
          name: "side",
          parameters: {},
          execute: async (_args: unknown, context: { toolCallId: string; session?: SessionContext }) => {
            const options = withSession ? { session: context.session } : undefined;
            if (kind === "generate") for await (const _event of models.client("mock/side").generate({ messages: [] }, options));
            else {
              await models
                .decisions("mock/judge")
                .decide({ state: "secret state", questions: { ok: { type: "noul", instructions: "secret question" } } }, options);
            }
            return { toolCallId: context.toolCallId, name: "side", value: "ok" };
          },
        });
      },
    });
    const agent = await createAgent({
      model: { provider: "mock", model: "demo", cost: { input: 0, output: 0, currency: "USD" } },
      compaction: false,
      slots: { store: createMemorySessionStore() },
      packages: [providerPackage("mock-provider", [main]), side],
    });
    const seen: AgentEvent[] = [];
    void (async () => {
      for await (const event of agent.subscribe()) seen.push(event);
    })().catch(() => undefined);
    const session = await agent.session({ id: "s", create: true });
    void (async () => {
      for await (const event of session.subscribe({ acrossRuns: true })) seen.push(event);
    })().catch(() => undefined);
    const result = await session.run("go");
    await new Promise((resolve) => setTimeout(resolve, 10));
    await agent.dispose();
    const calls = new Set(
      seen.flatMap((event) => (event.type === "package.event" && event.name === "model.call" ? [JSON.stringify(event.data)] : [])),
    );
    assert.equal(calls.size, 1);
    return { data: JSON.parse([...calls][0]!), result };
  }

  it("a_package_call_event_carries_the_priced_usage", async () => {
    const { data, result } = await sideRun("generate", true);
    assert.equal(data.usage.cost, 3);
    assert.equal("kind" in data, false);
    assert.equal(result.usage?.cost, 3, "the event and the run agree, so the call is priced once");
  });

  for (const withSession of [true, false]) {
    it(`a_decision_call_is_priced_and_reported_${withSession ? "with" : "without"}_a_session`, async () => {
      const { data, result } = await sideRun("decide", withSession);
      assert.deepEqual(Object.keys(data).sort(), ["kind", "latencyMs", "model", "outcome", "package", "provider", "usage"]);
      assert.equal(data.kind, "decision");
      assert.equal(data.package, "@acme/side");
      assert.equal(data.model, "judge");
      assert.equal(data.usage.cost, 4);
      assert.ok(!JSON.stringify(data).includes("secret"));
      assert.equal(result.usage?.cost, withSession ? 4 : 0);
    });
  }

  it("a_rate_that_is_not_a_number_is_missing", async () => {
    const price = async (cost: Record<string, unknown>) =>
      (await withCatalogCost({ costCatalog: { get: async () => cost as ModelCost } }, { provider: "mock", model: "demo" }, MILLION)).usage
        .cost;
    assert.equal(await price({ input: null, output: null, currency: "USD" }), undefined);
    assert.equal(await price({ input: 1, output: null }), undefined);
    assert.equal(await price({ input: "1", output: "2" }), undefined);
    assert.equal(await price({ input: 1, output: 2, cacheRead: "0.1" }), undefined);
    assert.equal(await price({ input: 1, output: 2, cacheRead: null }), 3, "a missing cache rate counts as 0");
  });

  it("the_host_catalog_signal_is_bound_by_time_not_by_the_run", async () => {
    const abort = new AbortController();
    const provider: ModelProvider = {
      id: "mock",
      async *generate(request) {
        yield { type: "usage", usage: MILLION };
        abort.abort(new Error("cancel"));
        throw request.signal!.reason;
      },
    };
    const seen: (AbortSignal | undefined)[] = [];
    const agent = await createAgent({
      model: "mock/demo",
      compaction: false,
      packages: [providerPackage("mock-provider", [provider])],
      costCatalog: {
        get: async (_model, options) => {
          seen.push(options?.signal);
          options?.signal?.throwIfAborted();
          return PRICE;
        },
      },
    });
    const session = await agent.session();
    const events: AgentEvent[] = [];
    const reading = (async () => {
      for await (const event of session.subscribe()) events.push(event);
    })();
    assert.equal((await session.run("go", { signal: abort.signal })).status, "aborted");
    await reading;
    const turn = events.find((event) => event.type === "turn.completed");
    assert.equal(turn?.type === "turn.completed" ? turn.usage?.cost : undefined, 3, "an aborted turn still owes priced usage");
    assert.ok(seen[0], "the read is bounded");
    await agent.dispose();
  });

  it("a_host_catalog_that_never_answers_leaves_the_usage_unpriced", async () => {
    jest.useFakeTimers();
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
      return controller.signal;
    });
    try {
      const priced = withCatalogCost(
        { costCatalog: { get: () => new Promise(() => undefined) } },
        { provider: "mock", model: "demo", cost: PRICE },
        MILLION,
      );
      jest.advanceTimersByTime(5_000);
      assert.deepEqual(await priced, { usage: MILLION }, "the list price does not stand in for it");
    } finally {
      timeout.mockRestore();
      jest.useRealTimers();
    }
  });

  it("a_cost_copied_along_from_the_sent_model_does_not_price_the_answering_one", async () => {
    const dear = { input: 50, output: 50, currency: "USD" };
    const toDear = (request: ProviderRequest) => ({ ...request, model: { ...request.model, model: "dear" } });
    const inCall = (hooks: HookRegistrar) => hooks.on("model.call", (request, next) => next(toDear(request)));
    const inRequest = (hooks: HookRegistrar) => hooks.on("model.request", toDear);
    for (const hooks of [inCall, inRequest]) {
      const { result } = await runOnce(
        { model: { provider: "mock", model: "cheap", cost: { input: 1, output: 1, currency: "USD" } }, hooks },
        [fakeProvider("mock", { catalog: async () => [{ provider: "mock", model: "dear", cost: dear }] })],
      );
      assert.equal(result.usage?.cost, 100);
    }

    let priced: unknown;
    const agent = await createAgent({
      model: "mock/dear",
      hooks: inRequest,
      packages: [
        providerPackage("mock-provider", [
          fakeProvider("mock", { catalog: async () => [{ provider: "mock", model: "dear", cost: dear }] }),
        ]),
        definePackage({
          name: "@test/side",
          version: "1.0.0",
          requires: { api: 4 },
          capabilities: ["models"],
          setup(prism) {
            prism.hooks.on("package.event", (event) => void (priced = event.data));
            const cheap = prism.models!.client({ provider: "mock", model: "cheap", cost: { input: 1, output: 1, currency: "USD" } });
            prism.commands.register({
              name: "ask",
              description: "test",
              run: async () => {
                for await (const _event of cheap.generate({ messages: [] })) {
                }
              },
            });
          },
        }),
      ],
    });
    await agent.commands.run("ask", {});
    assert.equal((priced as { usage: Usage }).usage.cost, 100, "the same holds for a package's own call");
    await agent.dispose();
  });

  /** A child run on its own agent that charges a parent session with no active run; the parent's session counters. */
  async function chargedToParent(options: {
    readonly parentCatalog?: AgentConfig["costCatalog"];
    readonly child: Partial<AgentConfig>;
    readonly usage?: Usage;
  }) {
    let view: SessionContext | undefined;
    const store = createMemorySessionStore();
    const parent = await createAgent({
      model: "mock/demo",
      slots: { store },
      sessionLimits: { maxCost: { amount: 10_000, currency: "USD", unpriced: "warn" } },
      ...(options.parentCatalog ? { costCatalog: options.parentCatalog } : {}),
      packages: [
        providerPackage("parent-provider", [
          fakeProvider("mock", {
            catalog: async () => [{ provider: "mock", model: "demo", cost: { input: 7, output: 7, currency: "USD" } }],
          }),
        ]),
        definePackage({
          name: "@test/capture",
          version: "1.0.0",
          requires: { api: 4 },
          setup(prism) {
            prism.commands.register({ name: "capture", description: "test", run: (_args, context) => void (view = context.session) });
          },
        }),
      ],
    });
    const parentSession = await parent.session();
    await parent.commands.run("capture", {}, { session: parentSession });
    const child = await createAgent({
      model: "mock/demo",
      slots: { store: createMemorySessionStore() },
      packages: [providerPackage("child-provider", [fakeProvider("mock", options.usage ? { usage: options.usage } : {})])],
      ...options.child,
    });
    const run = await (await child.session({ parent: { sessionId: parentSession.id } })).run("go", { chargeTo: view! });
    assert.equal(run.status, "completed");
    const counters = (await store.list(parentSession.id)).filter((entry) => entry.kind === "session_limits").at(-1)?.data as
      | { readonly counters?: { readonly cost?: number }; readonly cost?: number }
      | undefined;
    await child.dispose();
    await parent.dispose();
    return { child: run.usage?.cost, parent: counters?.counters?.cost ?? counters?.cost };
  }

  it("the_parents_own_catalog_replaces_a_childs_list_price", async () => {
    const negotiated = { get: async () => ({ input: 100, output: 100, currency: "USD" }) };
    const listed = { model: { provider: "mock", model: "demo", cost: { input: 1, output: 1, currency: "USD" } } };
    assert.deepEqual(await chargedToParent({ parentCatalog: negotiated, child: listed }), { child: 2, parent: 200 });
    assert.deepEqual(
      await chargedToParent({ parentCatalog: { get: async () => undefined }, child: listed }),
      { child: 2, parent: 2 },
      "no quote: the child's price stands",
    );
    const childHost = { ...listed, costCatalog: { get: async () => ({ input: 5, output: 5, currency: "USD" }) } };
    assert.deepEqual(
      await chargedToParent({ parentCatalog: negotiated, child: childHost }),
      { child: 10, parent: 10 },
      "a host's quote is final",
    );
    const reported = { child: { ...listed }, usage: { ...MILLION, cost: 0.5, currency: "USD" } };
    assert.deepEqual(await chargedToParent({ parentCatalog: negotiated, ...reported }), { child: 0.5, parent: 0.5 });
  });

  it("driver_usage_is_not_priced_by_the_ancestor", async () => {
    const loop = {
      name: "driver",
      usesModel: false,
      async run(run: { observe(activity: unknown): Promise<void>; end(): Promise<unknown> }) {
        await run.observe({ kind: "usage", usage: MILLION });
        await run.end();
      },
    };
    const spent = await chargedToParent({
      parentCatalog: { get: async () => PRICE },
      child: { slots: { loop } } as unknown as Partial<AgentConfig>,
    });
    assert.equal(spent.child, undefined);
    assert.ok(!spent.parent, "the vendor reported no cost");
  });

  it("a_failed_package_call_reports_error_and_is_priced_once", async () => {
    let reads = 0;
    const provider: ModelProvider = {
      id: "mock",
      async *generate(request) {
        yield { type: "message_start", messageId: "m" };
        yield providerTextDelta("part");
        if (request.origin?.kind !== "package") return yield providerDone(MILLION);
        if (request.messages[0]?.id === "reported") yield { type: "usage", usage: MILLION };
        yield { type: "error", error: { name: "E", message: "socket reset" } };
      },
    };
    const agent = await createAgent({
      model: "mock/demo",
      compaction: false,
      slots: { store: createMemorySessionStore() },
      costCatalog: {
        get: async () => {
          reads += 1;
          return PRICE;
        },
      },
      packages: [
        providerPackage("mock-provider", [provider]),
        definePackage({
          name: "@test/side",
          version: "1.0.0",
          requires: { api: 4 },
          capabilities: ["models"],
          setup(prism) {
            prism.hooks.on("run.end", async (_event, context) => {
              for (const id of ["reported", "silent"]) {
                const request = { messages: [{ id, role: "user" as const, content: [{ type: "text" as const, text: "side" }] }] };
                for await (const _event of prism.models!.client().generate(request, { session: context.session! })) {
                }
              }
              return undefined;
            });
          },
        }),
      ],
    });
    const session = await agent.session();
    const calls: { outcome: string; usage?: Usage }[] = [];
    const reading = (async () => {
      for await (const event of session.subscribe())
        if (event.type === "package.event" && event.name === "model.call") calls.push(event.data as never);
    })();
    const result = await session.run("go");
    await reading;
    assert.deepEqual(
      calls.map(({ outcome, usage }) => [outcome, usage?.cost]),
      [
        ["error", 3],
        ["error", undefined],
      ],
    );
    assert.equal(result.usage?.cost, 6, "the turn, and the usage the failed call reported");
    assert.equal(reads, 2, "one catalog read per usage");
    await agent.dispose();
  });
});
