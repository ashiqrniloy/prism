import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type AgentEvent,
  createAgent,
  createMemorySessionStore,
  definePackage,
  type LoopStrategy,
  type ModelProvider,
  type ProviderEvent,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { packageConformance } from "@arnilo/prism/testing";
import modelRouter, { createModelRouter } from "../index.js";

function mockProvider(
  id: string,
  options: {
    failBeforeOutput?: boolean;
    failAfterOutput?: boolean;
    tokens?: number;
    text?: string;
  } = {},
): ModelProvider {
  return {
    id,
    async *generate(_request: ProviderRequest): AsyncIterable<ProviderEvent> {
      if (options.failBeforeOutput) {
        throw new Error(`${id}: failed before output`);
      }
      yield providerTextDelta(options.text ?? `hello from ${id}`);
      if (options.failAfterOutput) {
        throw new Error(`${id}: failed after output`);
      }
      yield providerDone({
        inputTokens: options.tokens ? Math.floor(options.tokens / 2) : 5,
        outputTokens: options.tokens ? Math.ceil(options.tokens / 2) : 5,
        totalTokens: options.tokens ?? 10,
        cost: (options.tokens ?? 10) * 0.00001,
      });
    },
  };
}

describe("model router package", () => {
  it("model_router_package_conformance", async () => {
    const result = await packageConformance(modelRouter, {
      config: { candidates: ["conformance-provider/conformance"] },
    });
    assert.deepEqual(
      result.checks.filter((check) => !check.ok),
      [],
    );
    assert.equal(result.ok, true);
  });

  it("a_request_stopped_by_the_native_count_is_no_provider_attempt", async () => {
    const model = { provider: "mock", model: "m", limits: { contextWindow: 10_000, maxOutputTokens: 1_000 } };
    for (const config of [
      { rateLimit: { maxRequests: 2, windowMs: 60_000 } },
      { circuit: { failureThreshold: 1 } },
      { budgets: { maxTokens: 1_200, windowMs: 60_000 } },
    ]) {
      const served: string[] = [];
      const counts = [100, 9_500, 500];
      const provider = (id: string): ModelProvider => ({
        id,
        models: async () => [{ ...model, provider: id }],
        countTokens: async () => ({ inputTokens: counts.shift() ?? 500 }),
        async *generate() {
          served.push(id);
          yield providerTextDelta("ok");
          yield providerDone({ inputTokens: 10, outputTokens: 5 });
        },
      });
      const agent = await createAgent({
        model,
        models: { countTokens: "native" },
        compaction: { keepRecentEntries: 1, thresholdEntries: 1_000 },
        packages: [
          providerPackage("two", [provider("mock"), provider("backup")]),
          modelRouter({ candidates: ["mock/m", "backup/m"], select: "ordered", ...config }),
        ],
      });
      const session = await agent.session();
      const events: AgentEvent[] = [];
      for (const prompt of ["first", "second"]) {
        const reading = (async () => {
          for await (const event of session.subscribe()) events.push(event);
        })();
        const result = await session.run(prompt);
        await reading;
        assert.equal(result.status, "completed", `${JSON.stringify(config)} ${result.error?.message}`);
      }
      assert.deepEqual(served, ["mock", "mock"], JSON.stringify(config));
      const stopped = events.filter((event) => event.type === "turn.completed" && event.error?.code === "request_not_sent");
      assert.equal(stopped.length, 1);
      await agent.dispose();
    }
  });

  it("model_router_same_provider_uses_next", async () => {
    const _nextCalled = false;
    const providerA = mockProvider("mock-same", { text: "from next" });

    const agent = await createAgent({
      id: "agent-same-provider",
      model: { provider: "mock-same", model: "alpha" },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackage("pkg-same", [providerA]),
        modelRouter({
          candidates: ["mock-same/alpha"],
          select: "ordered",
        }),
      ],
    });

    const session = await agent.session({ id: "s-same", create: true });
    const run = await session.run("test same provider");

    assert.equal(run.status, "completed");
    assert.equal(run.text, "from next");
    await agent.dispose();
  });

  it("model_router_cross_provider_uses_models_client", async () => {
    const providerA = mockProvider("mock-a", { text: "from provider A" });
    const providerB = mockProvider("mock-b", { text: "from provider B" });

    const agent = await createAgent({
      id: "agent-cross-provider",
      model: { provider: "mock-a", model: "m1" },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackage("pkg-a", [providerA]),
        providerPackage("pkg-b", [providerB]),
        modelRouter({
          candidates: ["mock-b/m2"],
          select: "ordered",
        }),
      ],
    });

    const session = await agent.session({ id: "s-cross", create: true });
    const run = await session.run("test cross provider");

    assert.equal(run.status, "completed");
    assert.equal(run.text, "from provider B");
    await agent.dispose();
  });

  it("model_router_falls_through_before_output", async () => {
    const events: AgentEvent[] = [];
    const provider1 = mockProvider("prov-1", { failBeforeOutput: true });
    const provider2 = mockProvider("prov-2", { text: "fallback success" });

    const agent = await createAgent({
      id: "agent-fallback",
      model: { provider: "prov-1", model: "c1" },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackage("pkg-p1", [provider1]),
        providerPackage("pkg-p2", [provider2]),
        modelRouter({
          candidates: ["prov-1/c1", "prov-2/c2"],
          select: "ordered",
          circuit: { failureThreshold: 2, cooldownMs: 10_000 },
        }),
      ],
    });

    const session = await agent.session({ id: "s-fallback", create: true });
    const sub = session.subscribe();
    const runPromise = session.run("test fallback");

    for await (const ev of sub) {
      events.push(ev);
    }
    const run = await runPromise;

    assert.equal(run.status, "completed");
    assert.equal(run.text, "fallback success");

    const decisions = events.filter((e) => e.type === "package.event" && (e as any).name === "router.decision").map((e) => (e as any).data);

    assert.equal(decisions.length >= 2, true);
    assert.equal(decisions[0].candidate.provider, "prov-1");
    assert.equal(decisions[0].candidate.model, "c1");
    assert.equal(decisions[0].outcome, "selected");

    const errDecision = decisions.find((d) => d.outcome === "error");
    assert.ok(errDecision);
    assert.equal(errDecision.candidate.provider, "prov-1");

    const succDecision = decisions.find((d) => d.outcome === "selected" && d.candidate.provider === "prov-2");
    assert.ok(succDecision);
    assert.equal(succDecision.candidate.model, "c2");

    await agent.dispose();
  });

  it("model_router_error_after_output_fails_turn", async () => {
    const provider1 = mockProvider("prov-1", { failAfterOutput: true });
    const provider2 = mockProvider("prov-2", { text: "should not be called" });

    const agent = await createAgent({
      id: "agent-fail-after-output",
      model: { provider: "prov-1", model: "c1" },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackage("pkg-p1", [provider1]),
        providerPackage("pkg-p2", [provider2]),
        modelRouter({
          candidates: ["prov-1/c1", "prov-2/c2"],
          select: "ordered",
        }),
      ],
    });

    const session = await agent.session({ id: "s-fail-after", create: true });
    const run = await session.run("test after output");

    assert.equal(run.status, "failed");
    assert.match(run.error?.message ?? "", /failed after output/);

    await agent.dispose();
  });

  it("model_router_budget_denies_and_fails_closed", async () => {
    let providerCalled = false;
    const provider: ModelProvider = {
      id: "mock-budget",
      async *generate() {
        providerCalled = true;
        yield providerDone({ totalTokens: 50 });
      },
    };

    const agent = await createAgent({
      id: "agent-budget-deny",
      model: { provider: "mock-budget", model: "m" },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackage("pkg-budget", [provider]),
        modelRouter({
          candidates: ["mock-budget/m"],
          budgets: {
            maxTokens: 0,
            windowMs: 60_000,
          },
        }),
      ],
    });

    const session = await agent.session({ id: "s-budget", create: true });
    const run = await session.run("test budget denial");

    assert.equal(run.status, "failed");
    assert.equal(run.error?.code, "ERR_PRISM_MODEL_ROUTER_BUDGET");
    assert.equal(providerCalled, false);

    await agent.dispose();
  });

  it("model_router_abort_releases_reservation", async () => {
    const router = createModelRouter({
      budgets: { maxTokens: 100, windowMs: 60_000 },
    });

    const identity = {
      tenantId: "t-abort",
      principal: { id: "p-abort", kind: "user" as const },
      scopes: ["model:route"],
      verified: true as const,
      issuedAt: new Date().toISOString(),
    };

    const resolved = await router.resolve({
      model: { provider: "mock", model: "m" },
      identity,
      maxTokens: 50,
    });

    assert.ok(resolved.budgetReservation);
    const budgetBefore = await router.readBudget({ identity });
    // Reserved tokens are pending
    assert.equal(budgetBefore.tokens, 0);

    // Release on abort
    await router.releaseBudget({
      identity,
      provider: "mock",
      model: "m",
      budgetReservation: resolved.budgetReservation,
    });

    // Another reservation of 100 tokens can now succeed because the 50 token reservation was released
    const resolvedAgain = await router.resolve({
      model: { provider: "mock", model: "m" },
      identity,
      maxTokens: 100,
    });
    assert.ok(resolvedAgain.budgetReservation);
  });

  it("model_router_from_custom_loop", async () => {
    let customLoopRan = false;
    const customLoop: LoopStrategy = {
      name: "custom-loop",
      async run(run) {
        customLoopRan = true;
        await run.turn();
      },
    };

    const provider = mockProvider("mock-loop", { text: "custom loop result" });

    const agent = await createAgent({
      id: "agent-custom-loop",
      model: { provider: "mock-loop", model: "m" },
      slots: {
        store: createMemorySessionStore(),
        loop: customLoop,
      },
      packages: [
        providerPackage("pkg-loop", [provider]),
        modelRouter({
          candidates: ["mock-loop/m"],
          select: "ordered",
        }),
      ],
    });

    const session = await agent.session({ id: "s-loop", create: true });
    const run = await session.run("test loop");

    assert.equal(customLoopRan, true);
    assert.equal(run.status, "completed");
    assert.equal(run.text, "custom loop result");

    await agent.dispose();
  });

  it("model_router_decision_names_routed_model", async () => {
    const events: AgentEvent[] = [];
    const provider = mockProvider("mock-dec", { text: "decision test" });

    const agent = await createAgent({
      id: "agent-decision",
      model: { provider: "mock-dec", model: "model-1" },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackage("pkg-dec", [provider]),
        modelRouter({
          candidates: ["mock-dec/model-1"],
        }),
      ],
    });

    const session = await agent.session({ id: "s-decision", create: true });
    const sub = session.subscribe();
    const runPromise = session.run("test decision");

    for await (const ev of sub) {
      events.push(ev);
    }
    await runPromise;

    const decisions = events.filter((e) => e.type === "package.event" && (e as any).name === "router.decision").map((e) => (e as any).data);

    assert.equal(decisions.length >= 1, true);
    assert.deepEqual(decisions[0].candidate, { provider: "mock-dec", model: "model-1" });
    assert.equal(decisions[0].outcome, "selected");
    assert.equal(decisions[0].attempt, 1);

    await agent.dispose();
  });
});

describe("model router and package model calls (plan 225 Task 5)", () => {
  it("router_onward_call_does_not_reenter_model_call", async () => {
    let outer = 0;
    const agent = await createAgent({
      id: "agent-no-reentry",
      model: { provider: "mock-a", model: "m1" },
      slots: { store: createMemorySessionStore() },
      // Runs first (priority 100), so it wraps the router and counts every `model.call` dispatch.
      hooks: (hooks) => {
        hooks.on(
          "model.call",
          async (request, next) => {
            outer += 1;
            return next(request);
          },
          { priority: 100 },
        );
      },
      packages: [
        providerPackage("pkg-a", [mockProvider("mock-a")]),
        providerPackage("pkg-b", [mockProvider("mock-b", { text: "from provider B" })]),
        modelRouter({ candidates: ["mock-b/m2"], select: "ordered" }),
      ],
    });
    const session = await agent.session({ id: "s-reentry", create: true });
    const run = await session.run("route across providers");
    assert.equal(run.text, "from provider B");
    assert.equal(outer, 1, "the cross-provider route fires model.call once");
    await agent.dispose();
  });

  it("router_budget_counts_package_calls_and_keeps_their_model", async () => {
    const seen: string[] = [];
    const recording: ModelProvider = {
      id: "mock-b",
      async *generate(request) {
        seen.push(`${request.model.provider}/${request.model.model}`);
        yield providerTextDelta("side");
        yield providerDone({ inputTokens: 1, outputTokens: 1, totalTokens: 2 });
      },
    };
    let client: import("@arnilo/prism").ModelClient | undefined;
    const side = definePackage<any>({
      name: "@acme/side",
      version: "1.0.0",
      requires: { api: 4 },
      capabilities: ["models"],
      setup: ({ models }: any) => {
        client = models.client("mock-b/chosen");
      },
    });
    const agent = await createAgent({
      id: "agent-package-call",
      model: { provider: "mock-a", model: "m1" },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackage("pkg-a", [mockProvider("mock-a")]),
        providerPackage("pkg-b", [recording]),
        modelRouter({ candidates: ["mock-a/m1", "mock-b/other"], select: "ordered" }),
        side,
      ],
    });
    const events: AgentEvent[] = [];
    void (async () => {
      for await (const event of agent.subscribe()) events.push(event);
    })().catch(() => undefined);
    assert.ok(client, "the package captured the models client");
    for await (const _event of client.generate({ messages: [] }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(seen, ["mock-b/chosen"], "the package's model is kept, not rerouted to a candidate");
    const decisions = events.filter((event) => event.type === "package.event" && event.name === "router.decision");
    assert.ok(decisions.length >= 1, "the router resolved and recorded the package call");
    assert.deepEqual(
      decisions.map((event) => (event as { data: { candidate?: { model?: string } } }).data.candidate?.model),
      Array(decisions.length).fill("chosen"),
    );
    await agent.dispose();
  });
});

describe("model router circuit accounting (plan 249 Task 5)", () => {
  /** A provider whose first `stalls` calls wait for the caller's abort before any output; later calls answer. */
  function stallingProvider(id: string, stalls: number, mode: "abort" | "error" = "abort"): ModelProvider & { calls: () => number } {
    let calls = 0;
    return {
      id,
      calls: () => calls,
      async *generate(request: ProviderRequest): AsyncIterable<ProviderEvent> {
        calls++;
        if (calls <= stalls) {
          if (mode === "error") throw new Error(`${id}: provider failure`);
          await new Promise<never>((_, reject) => {
            const signal = request.signal!;
            if (signal.aborted) reject(signal.reason);
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        yield providerTextDelta(`answer ${calls}`);
        yield providerDone({ inputTokens: 1, outputTokens: 1, totalTokens: 2 });
      },
    };
  }

  async function routedClient(provider: ModelProvider, router: Parameters<typeof modelRouter>[0]) {
    let client: import("@arnilo/prism").ModelClient | undefined;
    const side = definePackage<any>({
      name: "@acme/side",
      version: "1.0.0",
      requires: { api: 4 },
      capabilities: ["models"],
      setup: ({ models }: any) => {
        client = models.client(`${provider.id}/m`);
      },
    });
    const agent = await createAgent({
      id: `agent-${provider.id}`,
      model: { provider: provider.id, model: "m" },
      slots: { store: createMemorySessionStore() },
      packages: [providerPackage(`pkg-${provider.id}`, [provider]), modelRouter(router), side],
    });
    assert.ok(client);
    return { agent, client };
  }

  async function abortedCall(client: import("@arnilo/prism").ModelClient, extra?: Record<string, unknown>): Promise<void> {
    const controller = new AbortController();
    const done = (async () => {
      for await (const _event of client.generate({
        messages: [],
        signal: controller.signal,
        ...(extra ? { options: { extra } as ProviderRequest["options"] } : {}),
      }));
    })();
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort(new Error("user cancelled"));
    await assert.rejects(done, /user cancelled/);
  }

  async function text(client: import("@arnilo/prism").ModelClient, extra?: Record<string, unknown>): Promise<string> {
    let out = "";
    for await (const event of client.generate({ messages: [], ...(extra ? { options: { extra } as ProviderRequest["options"] } : {}) })) {
      if (event.type === "content_delta" && event.content.type === "text") out += event.content.text;
    }
    return out;
  }

  it("router_user_aborts_do_not_open_circuit", async () => {
    const provider = stallingProvider("p-abort", 3);
    const { agent, client } = await routedClient(provider, {
      candidates: ["p-abort/m"],
      circuit: { failureThreshold: 3, cooldownMs: 30_000 },
    });
    for (let i = 0; i < 3; i++) await abortedCall(client);
    await text(client);
    assert.equal(provider.calls(), 4, "the fourth call reached the provider: the circuit stayed closed");
    await agent.dispose();
  });

  it("router_early_close_does_not_count_as_failure", async () => {
    const provider = stallingProvider("p-close", 0);
    const { agent, client } = await routedClient(provider, {
      candidates: ["p-close/m"],
      circuit: { failureThreshold: 1, cooldownMs: 30_000 },
    });
    for (let i = 0; i < 2; i++) {
      for await (const _event of client.generate({ messages: [] })) break;
    }
    await text(client);
    assert.equal(provider.calls(), 3, "an abandoned stream did not open a one-failure circuit");
    await agent.dispose();
  });

  it("router_provider_error_still_opens_circuit", async () => {
    const provider = stallingProvider("p-error", 3, "error");
    const { agent, client } = await routedClient(provider, {
      candidates: ["p-error/m"],
      circuit: { failureThreshold: 3, cooldownMs: 30_000 },
    });
    for (let i = 0; i < 3; i++) await assert.rejects(text(client), /provider failure/);
    await assert.rejects(text(client), /circuit open: p-error\/m/);
    assert.equal(provider.calls(), 3, "the open circuit kept the fourth call off the provider");
    await agent.dispose();
  });

  it("router_aborted_reservation_without_output_is_released", async () => {
    const provider = stallingProvider("p-budget", 1);
    const { agent, client } = await routedClient(provider, {
      candidates: ["p-budget/m"],
      budgets: { maxTokens: 100, windowMs: 60_000 },
    });
    await abortedCall(client, { maxTokens: 60 });
    // 60 reserved + 60 requested > 100: only admitted because the aborted call released its reservation.
    assert.match(await text(client, { maxTokens: 60 }), /answer 2/);
    await agent.dispose();
  });
});

describe("model router request caps (plan 249 Task 6)", () => {
  it("router_request_cap_is_not_a_window_budget", async () => {
    let calls = 0;
    const provider: ModelProvider = {
      id: "p-cap",
      async *generate(): AsyncIterable<ProviderEvent> {
        calls++;
        yield providerTextDelta(`answer ${calls}`);
        yield providerDone({ inputTokens: 250, outputTokens: 250, totalTokens: 500 });
      },
    };
    let client: import("@arnilo/prism").ModelClient | undefined;
    const side = definePackage<any>({
      name: "@acme/side",
      version: "1.0.0",
      requires: { api: 4 },
      capabilities: ["models"],
      setup: ({ models }: any) => {
        client = models.client({ provider: "p-cap", model: "m", limits: { maxOutputTokens: 1_000 } });
      },
    });
    const agent = await createAgent({
      id: "agent-p-cap",
      model: { provider: "p-cap", model: "m" },
      slots: { store: createMemorySessionStore() },
      packages: [providerPackage("pkg-p-cap", [provider]), modelRouter({ candidates: ["p-cap/m"] }), side],
    });
    assert.ok(client);
    for (let turn = 1; turn <= 3; turn++) {
      let out = "";
      for await (const event of client.generate({ messages: [] })) {
        if (event.type === "content_delta" && event.content.type === "text") out += event.content.text;
      }
      assert.equal(out, `answer ${turn}`);
    }
    await agent.dispose();
  });
});

describe("model router success settle (plan 260 Task 2)", () => {
  it("router_success_settle_never_throws", async () => {
    const { createMemoryModelRouterStateStore } = await import("../index.js");
    const { createModelCallAroundHandler } = await import("../around.js");
    const store = createMemoryModelRouterStateStore();
    const added: Array<number | undefined> = [];
    const failingStore = {
      ...store,
      async commitBudget() {
        throw new Error("state store unavailable");
      },
      async addUsage(input: Parameters<typeof store.addUsage>[0]) {
        added.push(input.tokens);
        return store.addUsage(input);
      },
    };
    const router = createModelRouter({ budgets: { maxTokens: 1_000, windowMs: 60_000 }, stateStore: failingStore });
    const notes: Array<[string, string]> = [];
    const prism = {
      config: {},
      services: { consume: () => undefined },
      status: { note: (level: string, message: string) => notes.push([level, message]) },
    } as any;
    const handler = createModelCallAroundHandler(prism, router, [{ provider: "mock", model: "m" }]);
    const request = { model: { provider: "mock", model: "m" }, messages: [], options: { extra: { maxTokens: 100 } } } as any;
    const stream = await handler(request, async () => mockProvider("mock").generate(request), { sessionId: "s", emit: () => {} } as any);
    const events: ProviderEvent[] = [];
    for await (const event of stream) events.push(event);
    assert.ok(
      events.some((event) => event.type === "done"),
      "the served response reached the caller",
    );
    assert.deepEqual(added, [100], "the reserved amount was charged as unknown usage");
    assert.deepEqual(notes, [["warn", "model router could not record usage for mock/m: ERR_PRISM_MODEL_ROUTER_STATE"]]);
  });
});
