import { afterEach, describe, it, setSystemTime } from "bun:test";
import assert from "node:assert/strict";
import {
  type AgentEvent,
  createAgent,
  createMemorySessionStore,
  definePackage,
  type ModelClient,
  type ModelConfig,
  type ModelProvider,
  type ProviderEvent,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
  type Session,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { createModelCallAroundHandler } from "../around.js";
import modelRouter, { createCostLatencySelection, createModelRouter, type ModelRouterConfig } from "../index.js";

type Mode = "ok" | "fail" | "stall" | "error_event" | "late_error_event" | "overflow";

/** Providers that answer, fail (by a throw or an `error` event), or wait for the caller's abort; `mode` can change between calls. */
function fleet(ids: readonly string[]) {
  const served: string[] = [];
  const mode = new Map<string, Mode>();
  const providers = ids.map(
    (id): ModelProvider => ({
      id,
      async *generate(request: ProviderRequest): AsyncIterable<ProviderEvent> {
        served.push(`${id}/${request.model.model}`);
        if (mode.get(id) === "fail") throw new Error(`${id}: down`);
        if (mode.get(id) === "stall") {
          await new Promise<never>((_, reject) => {
            const signal = request.signal;
            if (signal?.aborted) reject(signal.reason);
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        if (mode.get(id) === "overflow") {
          yield { type: "error", error: { message: `${id}: prompt is too long`, failureClass: "context_overflow" } };
          return;
        }
        if (mode.get(id) !== "error_event") yield providerTextDelta(id);
        if (mode.get(id)?.endsWith("error_event")) {
          yield { type: "error", error: { message: `${id}: down` } };
          return;
        }
        yield providerDone({ inputTokens: 1, outputTokens: 1, totalTokens: 2 });
      },
    }),
  );
  return { served, mode, providers };
}

type Decision = {
  candidate: { provider: string; model: string };
  outcome: string;
  probe?: boolean;
  attempt?: number;
  attemptId?: string;
};

async function routed(ids: readonly string[], config: ModelRouterConfig) {
  const { served, mode, providers } = fleet(ids);
  let client: ModelClient | undefined;
  const side = definePackage({
    name: "@acme/side",
    version: "1.0.0",
    requires: { api: 3 },
    capabilities: ["models"],
    setup: ({ models }) => {
      client = models.client(`${ids[0]}/side`);
    },
  });
  const agent = await createAgent({
    model: { provider: String(ids[0]), model: "m" },
    slots: { store: createMemorySessionStore() },
    packages: [providerPackage("fleet", providers), modelRouter(config), side],
  });
  const decisions: Decision[] = [];
  const events = agent.subscribe();
  const reading = (async () => {
    for await (const event of events as AsyncIterable<AgentEvent>) {
      if (event.type !== "package.event" || event.name !== "router.decision") continue;
      assert.equal(event.package, "@arnilo/prism-extensions/model-router", "the name the observability package counts by");
      decisions.push(event.data as unknown as Decision);
    }
  })();
  assert.ok(client);
  return {
    agent,
    client,
    served,
    mode,
    async probes(): Promise<Decision[]> {
      await agent.dispose();
      await reading;
      return decisions.filter((decision) => decision.probe);
    },
  };
}

async function ask(session: Session): Promise<string | undefined> {
  const result = await session.run("hello");
  assert.equal(result.status, "completed", result.error?.message);
  return result.text;
}

async function drain(client: ModelClient, signal?: AbortSignal): Promise<void> {
  for await (const _event of client.generate({ messages: [], ...(signal ? { signal } : {}) }));
}

describe("model router sticky choice", () => {
  it("sticky_session_keeps_its_model_while_healthy", async () => {
    const { agent, served, mode } = await routed(["a", "b"], { candidates: ["a/m", "b/m"], sticky: true });
    const session = await agent.session({ id: "s", create: true });
    mode.set("a", "fail");
    assert.equal(await ask(session), "b");
    mode.set("a", "ok");
    assert.equal(await ask(session), "b", "the session stays on the model it chose, though the first candidate is back");
    const other = await agent.session({ id: "other", create: true });
    assert.equal(await ask(other), "a", "another session starts from the configured order");
    assert.deepEqual(served, ["a/m", "b/m", "b/m", "a/m"]);
    await agent.dispose();
  });

  it("without_sticky_every_request_starts_from_the_configured_order", async () => {
    const { agent, mode } = await routed(["a", "b"], { candidates: ["a/m", "b/m"] });
    const session = await agent.session({ id: "s", create: true });
    mode.set("a", "fail");
    assert.equal(await ask(session), "b");
    mode.set("a", "ok");
    assert.equal(await ask(session), "a");
    await agent.dispose();
  });

  it("sticky_falls_over_when_circuit_opens", async () => {
    const { agent, served, mode } = await routed(["a", "b", "c"], {
      candidates: ["a/m", "b/m", "c/m"],
      sticky: true,
      circuit: { failureThreshold: 1, cooldownMs: 60_000 },
    });
    const session = await agent.session({ id: "s", create: true });
    const other = await agent.session({ id: "other", create: true });
    mode.set("a", "fail");
    assert.equal(await ask(session), "b");
    mode.set("b", "fail");
    assert.equal(await ask(other), "c", "the other session's request opens b's circuit");
    served.length = 0;
    assert.equal(await ask(session), "c");
    mode.set("a", "ok");
    mode.set("b", "ok");
    assert.equal(await ask(session), "c");
    assert.deepEqual(served, ["c/m", "c/m"], "the open circuit keeps the remembered model off the wire, and the next choice sticks");
    await agent.dispose();
  });

  it("sticky_error_event_after_output_forgets_the_model_and_opens_its_circuit", async () => {
    const { agent, served, mode } = await routed(["a", "b"], {
      candidates: ["a/m", "b/m"],
      sticky: true,
      circuit: { failureThreshold: 2, cooldownMs: 60_000 },
    });
    const session = await agent.session({ id: "s", create: true });
    mode.set("a", "error_event");
    assert.equal(await ask(session), "b");
    mode.set("b", "late_error_event");
    assert.equal((await session.run("hello")).status, "failed");
    mode.set("a", "ok");
    assert.equal(await ask(session), "a", "the session leaves the model that failed");
    mode.set("a", "error_event");
    assert.equal((await session.run("hello")).status, "failed", "a's circuit opens; b fails after output");
    served.length = 0;
    assert.equal((await session.run("hello")).status, "failed");
    assert.deepEqual(served, ["a/m"], "b's circuit counted both failures after output and is open");
    await agent.dispose();
  });

  it("sticky_is_dropped_when_the_session_closes", async () => {
    const { agent, mode } = await routed(["a", "b"], { candidates: ["a/m", "b/m"], sticky: true });
    const session = await agent.session({ id: "s", create: true });
    mode.set("a", "fail");
    assert.equal(await ask(session), "b");
    mode.set("a", "ok");
    await session.close();
    assert.equal(await ask(await agent.session({ id: "s" })), "a");
    await agent.dispose();
  });
});

describe("model router tiers", () => {
  it("tier_policy_prefers_the_highest_healthy_tier", async () => {
    const { agent, served, mode } = await routed(["low", "high", "mid", "mid2", "none"], {
      candidates: [
        "none/m",
        { provider: "low", model: "m", tier: 1 },
        { provider: "mid", model: "m", tier: 2 },
        { provider: "mid2", model: "m", tier: 2 },
        { provider: "high", model: "m", tier: 3 },
      ],
      select: "tier",
      circuit: { failureThreshold: 1, cooldownMs: 60_000 },
    });
    const session = await agent.session({ id: "s", create: true });
    assert.equal(await ask(session), "high");
    for (const id of ["high", "mid", "mid2", "low"]) mode.set(id, "fail");
    assert.equal(await ask(session), "none");
    assert.deepEqual(served, ["high/m", "high/m", "mid/m", "mid2/m", "low/m", "none/m"]);
    for (const id of ["high", "mid", "mid2", "low"]) mode.set(id, "ok");
    assert.equal(await ask(session), "none", "open circuits are skipped");
    await agent.dispose();
  });

  it("tier_beyond_max_attempts_is_still_first", async () => {
    const { agent, served } = await routed(["a", "b", "c", "d"], {
      candidates: ["a/m", "b/m", "c/m", { provider: "d", model: "m", tier: 1 }],
      select: "tier",
    });
    assert.equal(await ask(await agent.session({ id: "s", create: true })), "d");
    assert.deepEqual(served, ["d/m"]);
    await agent.dispose();
  });

  it("tier_never_reaches_the_provider_and_is_only_a_label_in_other_policies", async () => {
    const seen: ModelConfig[] = [];
    const provider: ModelProvider = {
      id: "p",
      async *generate(request) {
        seen.push(request.model);
        yield providerDone({});
      },
    };
    const agent = await createAgent({
      model: "p/m",
      packages: [
        providerPackage("p", [provider]),
        modelRouter({
          candidates: [
            { provider: "p", model: "one", tier: 1 },
            { provider: "p", model: "two", tier: 2 },
          ],
        }),
      ],
    });
    await (await agent.session()).run("hello");
    assert.equal(seen[0]?.model, "one");
    assert.equal("tier" in (seen[0] ?? {}), false);
    await agent.dispose();
  });
});

describe("model router probe events", () => {
  afterEach(() => void setSystemTime());
  /** Moves a fixed clock past the cooldown, so a slow machine cannot let a probe token expire. */
  const coolDown = () => void setSystemTime(Date.now() + 61_000);

  it("half_open_probe_emits_decision_event", async () => {
    const { client, mode, probes } = await routed(["a"], {
      candidates: ["a/m"],
      circuit: { failureThreshold: 1, cooldownMs: 60_000 },
    });
    mode.set("a", "fail");
    await assert.rejects(drain(client), /a: down/);
    coolDown();
    await assert.rejects(drain(client), /a: down/);
    coolDown();
    mode.set("a", "ok");
    await drain(client);
    await drain(client);
    const seen = await probes();
    assert.deepEqual(
      seen.map(({ candidate, outcome, attempt }) => ({ candidate, outcome, attempt })),
      [
        { candidate: { provider: "a", model: "side" }, outcome: "error", attempt: 1 },
        { candidate: { provider: "a", model: "side" }, outcome: "success", attempt: 1 },
      ],
      "only the two half-open calls are probes",
    );
    assert.ok(seen.every((probe) => typeof probe.attemptId === "string"));
  });

  for (const failure of ["error_event", "late_error_event"] as const) {
    it(`package_call_probe_that_ends_in_${failure}_counts_as_an_error`, async () => {
      const { client, mode, probes } = await routed(["a"], {
        candidates: ["a/m"],
        circuit: { failureThreshold: 1, cooldownMs: 60_000 },
      });
      mode.set("a", "fail");
      await assert.rejects(drain(client), /a: down/);
      coolDown();
      mode.set("a", failure);
      // A client throws an error that came before output and relays one that came after it.
      await Promise.allSettled([drain(client)]);
      assert.deepEqual(
        (await probes()).map((probe) => probe.outcome),
        ["error"],
      );
    });

    it(`run_probe_that_ends_in_${failure}_counts_as_an_error`, async () => {
      const { agent, mode } = await routed(["a"], {
        candidates: ["a/m"],
        circuit: { failureThreshold: 1, cooldownMs: 60_000 },
      });
      const session = await agent.session({ id: "s", create: true });
      const outcomes: string[] = [];
      const events = session.subscribe({ acrossRuns: true });
      const reading = (async () => {
        for await (const event of events) {
          if (event.type !== "package.event" || event.name !== "router.decision") continue;
          const decision = event.data as unknown as Decision;
          if (decision.probe) outcomes.push(decision.outcome);
        }
      })();
      mode.set("a", "fail");
      assert.equal((await session.run("hello")).status, "failed");
      coolDown();
      mode.set("a", failure);
      assert.equal((await session.run("hello")).status, "failed");
      await agent.dispose();
      await reading;
      assert.deepEqual(outcomes, ["error"]);
    });
  }

  it("probe_abort_emits_event", async () => {
    const { client, mode, probes } = await routed(["a"], {
      candidates: ["a/m"],
      circuit: { failureThreshold: 1, cooldownMs: 60_000 },
    });
    mode.set("a", "fail");
    await assert.rejects(drain(client), /a: down/);
    coolDown();
    mode.set("a", "stall");
    const controller = new AbortController();
    const call = drain(client, controller.signal);
    await Bun.sleep(5);
    controller.abort(new Error("user cancelled"));
    await assert.rejects(call, /user cancelled/);
    assert.deepEqual(
      (await probes()).map((probe) => probe.outcome),
      ["abort"],
    );
  });
});

describe("model router call handler", () => {
  type Handler = ReturnType<typeof createModelCallAroundHandler>;
  const model = (id: string): ModelConfig => ({ provider: id, model: "m" });
  const priced = (id: string, input: number): ModelConfig => ({ ...model(id), cost: { input } });

  /** The around handler over a real router, with each `resolve` call's candidates recorded. */
  function harness(options: { config?: Partial<ModelRouterConfig>; costLatency?: boolean; principal?: () => string } = {}) {
    const { served, mode, providers } = fleet(["a", "b", "c"]);
    const router = createModelRouter({
      fallbacks: [model("b"), model("c")],
      circuit: { failureThreshold: options.costLatency ? 2 : 1, coolDownMs: 60_000 },
      ...(options.costLatency ? { selection: createCostLatencySelection() } : {}),
      resolver: (candidate) => providers.find((provider) => provider.id === candidate.provider),
    });
    const resolved: string[][] = [];
    const recording = {
      ...router,
      resolve: (request: Parameters<typeof router.resolve>[0]) => {
        resolved.push([request.model, ...(request.fallbacks ?? [model("default-list")])].map((candidate) => candidate.provider));
        return router.resolve(request);
      },
    };
    const prism = {
      config: options.config ?? {},
      services: { consume: () => undefined },
      hooks: { on: () => {} },
      status: { note: () => {} },
    } as unknown as Parameters<typeof createModelCallAroundHandler>[0];
    const handler: Handler = createModelCallAroundHandler(prism, recording, [priced("a", 1), priced("b", 2), priced("c", 3)]);
    const generate = (request: ProviderRequest) => {
      const provider = providers.find((candidate) => candidate.id === request.model.provider);
      assert.ok(provider);
      return provider.generate(request);
    };
    const call = async (sessionId: string, extra: Partial<ProviderRequest> = {}) => {
      const request = { model: model("a"), messages: [], ...extra } as ProviderRequest;
      const context = {
        sessionId,
        emit: () => {},
        call: generate,
        session: { principal: { id: options.principal?.() ?? "alice", kind: "user" } },
      } as unknown as Parameters<Handler>[2];
      for await (const _event of await handler(request, async (sent) => generate(sent), context));
    };
    return { served, mode, resolved, call };
  }

  it("last_candidate_has_no_default_fallbacks", async () => {
    const { mode, resolved, call } = harness();
    for (const id of ["a", "b", "c"]) mode.set(id, "fail");
    await assert.rejects(call("s"), /c: down/);
    assert.deepEqual(resolved, [["a", "b", "c"], ["b", "c"], ["c"]]);
  });

  it("context_overflow_on_the_last_candidate_leaves_circuit_and_sticky_choice", async () => {
    const { mode, served, resolved, call } = harness({ config: { sticky: true } });
    mode.set("a", "fail");
    mode.set("b", "fail");
    await call("s");
    mode.set("c", "overflow");
    const origin = { kind: "package", package: "@acme/side" } as const;
    await call("s", { model: model("c"), origin });
    mode.set("c", "ok");
    await call("s");
    assert.deepEqual(served, ["a/m", "b/m", "c/m", "c/m", "c/m"], "a compacted resend is still admitted");
    assert.deepEqual(resolved.at(-1), ["c"]);
  });

  it("package_side_call_never_changes_model", async () => {
    const { mode, served, call } = harness();
    const origin = { kind: "package", package: "@acme/side" } as const;
    mode.set("a", "fail");
    await assert.rejects(call("s", { origin }), /a: down/);
    await assert.rejects(call("s", { origin }), /circuit open: a\/m/);
    assert.deepEqual(served, ["a/m"], "the open circuit fails the call; it is not sent to another model");
  });

  it("sticky_ignores_other_principal", async () => {
    let principal = "alice";
    const { mode, served, call } = harness({ config: { sticky: true }, principal: () => principal });
    mode.set("a", "fail");
    await call("s");
    mode.set("a", "ok");
    principal = "bob";
    await call("s");
    assert.deepEqual(served, ["a/m", "b/m", "a/m"], "bob does not inherit alice's model");
  });

  it("sticky_not_changed_by_side_call", async () => {
    const { mode, served, resolved, call } = harness({ config: { sticky: true } });
    mode.set("a", "fail");
    await call("s");
    await call("s", { model: model("c"), origin: { kind: "package", package: "@acme/side" } as const });
    await call("s");
    assert.deepEqual(served, ["a/m", "b/m", "c/m", "b/m"]);
    assert.deepEqual(resolved.at(-1), ["b"], "the remembered model is resolved alone, so no ranking can move it");
  });

  it("sticky_with_cost_latency_keeps_model", async () => {
    const { mode, served, call } = harness({ config: { sticky: true }, costLatency: true });
    mode.set("a", "fail");
    await call("s");
    mode.set("a", "ok");
    await call("s");
    assert.deepEqual(served, ["a/m", "b/m", "b/m"], "the ranking does not move the session back to the cheaper model");
  });

  it("sticky_abort_keeps_and_error_forgets_the_model", async () => {
    const { mode, resolved, call } = harness({ config: { sticky: true } });
    mode.set("a", "fail");
    await call("s");
    mode.set("b", "stall");
    const controller = new AbortController();
    const aborted = call("s", { signal: controller.signal });
    await Bun.sleep(5);
    controller.abort(new Error("user cancelled"));
    await assert.rejects(aborted, /user cancelled/);
    mode.set("b", "fail");
    mode.set("c", "fail");
    await assert.rejects(call("s"));
    assert.deepEqual(resolved[2], ["b"], "still remembered after the abort");
    await assert.rejects(call("s"));
    assert.deepEqual(resolved.at(-3), ["a", "b", "c"], "forgotten after the provider error");
  });
});
