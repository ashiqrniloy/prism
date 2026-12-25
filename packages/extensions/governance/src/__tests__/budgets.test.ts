/** `budgets`: spend and run caps per tenant, account or user. */
import { afterEach, describe, it, setSystemTime } from "bun:test";
import assert from "node:assert/strict";
import {
  type AgentConfig,
  createAgent,
  createMemorySessionStore,
  definePackage,
  type JsonObject,
  type ModelProvider,
  type OwnershipScope,
  type PackageAPI,
  type ProviderRequest,
  type RunResult,
  type SessionContext,
  type Usage,
} from "@arnilo/prism";
import { bindManifestInstance, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import { budgetWindow } from "../budgets.js";
import type { AgentIdentity } from "../identity/index.js";
import governance, {
  createMemoryGovernanceBudgetStore,
  type GovernanceBudget,
  type GovernanceBudgetCounters,
  GovernanceBudgetError,
  type GovernanceBudgetStore,
  type GovernanceConfig,
  governanceBudgetStoreConformance,
  type PolicyDecisionStore,
} from "../index.js";
import { testIdentity } from "./run-governed.js";

/** 1 USD and 1,000,000 tokens per call. */
const CALL: Usage = { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 };
const PRICED = {
  provider: "mock",
  model: "m",
  cost: { input: 1, output: 1, currency: "USD", unit: "per_million_tokens" },
} as const;
const DAILY: GovernanceBudget = { id: "tenant-daily", scope: "tenant", window: "day", maxCost: { amount: 1, currency: "USD" } };
const ACME: OwnershipScope = { tenantId: "acme" };
const DENIED = /ERR_PRISM_GOVERNANCE_BUDGET: budget tenant-daily is spent until \d{4}-\d{2}-\d{2}T00:00:00\.000Z/;

type Generate = ModelProvider["generate"];
type Decide = NonNullable<ReturnType<NonNullable<ModelProvider["decisions"]>>>["decide"];

interface Options {
  readonly config?: Partial<GovernanceConfig>;
  readonly store?: GovernanceBudgetStore;
  readonly usage?: Usage;
  readonly generate?: Generate;
  readonly agent?: Partial<AgentConfig>;
  readonly identity?: AgentIdentity;
  readonly capabilities?: NonNullable<Parameters<typeof definePackage>[0]["capabilities"]>;
  readonly setup?: (prism: PackageAPI<any>) => void;
}

async function harness(budgets: readonly GovernanceBudget[], options: Options = {}) {
  const requests: ProviderRequest[] = [];
  const notices: { name: string; data: JsonObject }[] = [];
  let ledger: PolicyDecisionStore | undefined;
  const provider: ModelProvider = {
    id: "mock",
    async *generate(request) {
      requests.push(request);
      if (options.generate) return yield* options.generate(request);
      yield providerTextDelta("ok");
      yield providerDone(options.usage ?? CALL);
    },
    decisions: () => ({
      id: "mock",
      decide: (async (request) => ({
        model: request.model,
        answers: { q: { type: "noul", noul: 0.9 } },
        usage: CALL,
        timingMs: 1,
      })) as Decide,
    }),
  };
  const agent = await createAgent({
    id: "budgets",
    model: PRICED,
    compaction: false,
    slots: { store: createMemorySessionStore() },
    ...options.agent,
    packages: [
      definePackage({
        name: "@test/budget-host",
        version: "0.0.0",
        requires: { api: 3 },
        setup(prism) {
          prism.providers.register(provider);
          if (options.store) prism.services.provide("governance.budgets", options.store);
          if (options.identity) prism.services.provide("identity.verifier", { verify: () => options.identity });
        },
      }),
      governance({
        default: "allow",
        audit: { store: "memory" },
        ...(options.identity ? { identity: { verifier: "service" as const } } : {}),
        budgets,
        ...options.config,
      }),
      definePackage<any>({
        name: "@test/budget-guest",
        version: "0.0.0",
        requires: { api: 3 },
        capabilities: options.capabilities ?? [],
        setup(prism) {
          ledger = prism.services.consume<{ store: PolicyDecisionStore }>("governance.audit")?.store;
          prism.hooks.on("package.event", ({ name, data }) => {
            notices.push({ name, data: data as JsonObject });
          });
          options.setup?.(prism);
        },
      }),
    ],
  });
  const session = (ownership: OwnershipScope | undefined = ACME, id = `s-${crypto.randomUUID()}`) =>
    agent.session({ id, create: true, ...(ownership.tenantId !== undefined ? { ownership } : {}) });
  return {
    agent,
    requests,
    notices,
    session,
    run: async (ownership?: OwnershipScope) => (await session(ownership)).run("go"),
    records: async (tenantId = "acme") => (await ledger?.query({ tenantId, scope: "tenant" }))?.items ?? [],
    notes: () => agent.inspect().statusNotes.map((note) => note.message),
  };
}

function assertDenied(result: RunResult, message: RegExp = DENIED): void {
  assert.equal(result.status, "failed");
  assert.equal(result.error?.code, "ERR_PRISM_HOOK_REJECTED");
  assert.match(result.error?.message ?? "", message);
}

/** A store that also reports what it was asked, keyed by tenant. */
function spyStore(overrides: Partial<GovernanceBudgetStore> = {}) {
  const inner = createMemoryGovernanceBudgetStore();
  const totals = new Map<string, GovernanceBudgetCounters>();
  const keys: string[] = [];
  let reads = 0;
  const store: GovernanceBudgetStore = {
    get: async (key) => {
      reads += 1;
      return (overrides.get ?? inner.get)(key);
    },
    add: async (key, delta, options) => {
      const counters = await (overrides.add ?? inner.add)(key, delta, options);
      totals.set(key, counters);
      keys.push(key);
      return counters;
    },
  };
  return { store, inner, totals: () => [...totals.values()], keys, reads: () => reads };
}

const judge = (call: (prism: PackageAPI<any>, session: SessionContext | undefined, sessionId: string) => Promise<unknown>) => ({
  capabilities: ["models", "sessions"] as const,
  setup(prism: PackageAPI<any>) {
    prism.tools.register({
      name: "work",
      parameters: {},
      async execute(_args, context) {
        await call(prism, context.session, context.sessionId as string);
        return { toolCallId: context.toolCallId, name: "work", value: "ok" };
      },
    });
  },
});

const sideCall = async (prism: PackageAPI<any>, session?: SessionContext) => {
  const messages = [{ id: "side", role: "user" as const, content: [{ type: "text" as const, text: "side" }] }];
  for await (const _event of prism.models.client().generate({ messages }, session ? { session } : {})) {
    // drain
  }
};

/** The parent's first turn calls `work`; every other request is answered. */
const toolThenAnswer = (): Generate => {
  let parentTurns = 0;
  return async function* (request) {
    const side = JSON.stringify(request.messages.at(-1)?.content ?? "").includes("side");
    if (!side) parentTurns += 1;
    if (!side && parentTurns === 1) yield providerToolCall(toolCallContent("c1", "work", {}));
    else yield providerTextDelta("ok");
    yield providerDone(CALL);
  };
};

afterEach(() => {
  setSystemTime();
});

describe("governance budgets: admission", () => {
  it("tenant_over_daily_cost_budget_is_denied_before_the_request_is_sent", async () => {
    const h = await harness([DAILY]);
    assert.equal((await h.run()).status, "completed");
    assertDenied(await h.run());
    assert.equal(h.requests.length, 1, "the denied request never reached the provider");
    await h.agent.dispose();
  });

  it("two_tenants_have_separate_counters", async () => {
    const h = await harness([DAILY]);
    await h.run(ACME);
    assertDenied(await h.run(ACME));
    assert.equal((await h.run({ tenantId: "globex" })).status, "completed");
    await h.agent.dispose();
  });

  it("same_user_id_in_two_tenants_has_two_counters", async () => {
    const h = await harness([{ ...DAILY, scope: "user" }]);
    await h.run({ tenantId: "acme", userId: "u1" });
    assertDenied(await h.run({ tenantId: "acme", userId: "u1" }));
    assert.equal((await h.run({ tenantId: "acme", userId: "u2" })).status, "completed");
    assert.equal((await h.run({ tenantId: "globex", userId: "u1" })).status, "completed");
    await h.agent.dispose();
  });

  it("sessions_without_ownership_share_one_counter_apart_from_every_tenant", async () => {
    const h = await harness([DAILY]);
    await h.run({});
    assertDenied(await h.run({}));
    assert.equal((await h.run({ tenantId: "-" })).status, "completed");
    assert.equal((await h.run({ tenantId: "null" })).status, "completed");
    await h.agent.dispose();
  });

  it("a_verified_identity_names_the_tenant_when_the_session_does_not", async () => {
    const spy = spyStore();
    const h = await harness([DAILY], { store: spy.store, identity: testIdentity({ tenantId: "verified" }) });
    assert.equal((await h.run({})).status, "completed");
    assertDenied(await h.run({}));
    assert.match(spy.keys[0] ?? "", /"verified"/);
    await h.agent.dispose();
  });

  it("an_identity_that_expires_during_a_run_keeps_the_run_on_its_owner", async () => {
    const start = Date.parse("2026-03-01T10:00:00Z");
    setSystemTime(new Date(start));
    const spy = spyStore();
    let turns = 0;
    const h = await harness([{ ...DAILY, maxCost: { amount: 2, currency: "USD" }, appliesTo: { tenants: ["verified"] } }], {
      store: spy.store,
      identity: testIdentity({
        tenantId: "verified",
        issuedAt: new Date(start).toISOString(),
        expiresAt: new Date(start + 60_000).toISOString(),
      }),
      generate: async function* () {
        turns += 1;
        if (turns === 1) setSystemTime(new Date(start + 61_000));
        yield providerToolCall(toolCallContent(`c${turns}`, "work", {}));
        yield providerDone(CALL);
      },
      ...judge(async () => undefined),
    });
    assertDenied(await h.run({}));
    assert.equal(turns, 2);
    assert.equal(new Set(spy.keys).size, 1);
    assert.match(spy.keys[0] ?? "", /"verified"/);
    await h.agent.dispose();
  });

  it("a_verified_identity_completes_the_sessions_owner", async () => {
    const user = (identity: AgentIdentity, spy = spyStore()) =>
      harness([{ ...DAILY, scope: "user" }], { store: spy.store, identity }).then((h) => ({ h, spy }));
    const same = await user(testIdentity({ tenantId: "acme", userId: "u1" }));
    await same.h.run(ACME);
    assert.match(same.spy.keys[0] ?? "", /"acme",null,"u1"/);
    assert.deepEqual(same.h.notes(), []);
    await same.h.agent.dispose();
    const other = await user(testIdentity({ tenantId: "globex", userId: "u1" }));
    await other.h.run(ACME);
    assert.match(other.spy.keys[0] ?? "", /"acme",null,null/, "ids of two owners are never mixed");
    assert.ok(other.h.notes().some((note) => /a caller has no user id/.test(note)));
    await other.h.agent.dispose();
  });

  it("token_budgets_need_no_price", async () => {
    const budget: GovernanceBudget = { id: "tenant-daily", scope: "tenant", window: "day", maxTotalTokens: 1_500_000 };
    const h = await harness([budget], { agent: { model: "mock/unpriced" } });
    await h.run();
    assert.equal((await h.run()).status, "completed", "one call below the cap is admitted and may pass it");
    assertDenied(await h.run());
    await h.agent.dispose();
  });

  it("applies_to_limits_tenants_and_models", async () => {
    const tenants = await harness([{ ...DAILY, appliesTo: { tenants: ["globex"] } }]);
    await tenants.run(ACME);
    assert.equal((await tenants.run(ACME)).status, "completed");
    await tenants.run({ tenantId: "globex" });
    assertDenied(await tenants.run({ tenantId: "globex" }));
    await tenants.agent.dispose();

    for (const [models, denied] of [
      [["mock/m"], true],
      [["mock/other"], false],
    ] as const) {
      const h = await harness([{ ...DAILY, appliesTo: { models } }]);
      await h.run();
      assert.equal((await h.run()).status, denied ? "failed" : "completed");
      await h.agent.dispose();
    }
  });

  it("a_model_changed_by_another_hook_is_the_one_checked_and_charged", async () => {
    const h = await harness([{ ...DAILY, appliesTo: { models: ["mock/swapped"] } }], {
      setup(prism) {
        prism.hooks.on("model.request", (request) => ({
          request: { ...request, model: { ...PRICED, model: "swapped" } },
          secrets: ["s3cret"],
        }));
      },
    });
    await h.run();
    assertDenied(await h.run());
    await h.agent.dispose();
  });

  it("denial_text_names_the_budget_not_the_spend", async () => {
    const h = await harness([{ ...DAILY, maxCost: { amount: 0.75, currency: "USD" } }]);
    await h.run();
    const result = await h.run();
    assertDenied(result);
    const [record, ...others] = await h.records();
    assert.equal(others.length, 0, "only refusals are recorded");
    assert.equal(record?.outcome, "deny");
    assert.equal(record?.reason, "budget:tenant-daily");
    assert.equal(record?.policyId, "governance.budgets");
    assert.deepEqual(record?.target, { kind: "model", id: "m" });
    const { createdAt: _time, id: _id, digest: _digest, ...rest } = (record ?? {}) as unknown as JsonObject;
    for (const text of [JSON.stringify(result.error), JSON.stringify(rest)]) assert.doesNotMatch(text, /0\.75|1000000|USD/);
    const error = new GovernanceBudgetError("b", "2026-01-01T00:00:00.000Z");
    assert.equal(error.code, "ERR_PRISM_GOVERNANCE_BUDGET");
    await h.agent.dispose();
  });

  it("one_store_read_per_budget_and_request_and_one_add_per_call", async () => {
    const spy = spyStore();
    const h = await harness([{ ...DAILY, maxCost: { amount: 99, currency: "USD" } }], { store: spy.store });
    await h.run();
    await h.run();
    await h.agent.dispose();
    assert.equal(spy.reads(), 2);
    assert.equal(spy.keys.length, 2);
  });
});

describe("governance budgets: charging", () => {
  it("package_model_calls_are_charged", async () => {
    for (const bound of [true, false]) {
      const spy = spyStore();
      const h = await harness([{ ...DAILY, maxCost: { amount: 99, currency: "USD" } }], {
        store: spy.store,
        generate: toolThenAnswer(),
        ...judge((prism, session) => sideCall(prism, bound ? session : undefined)),
      });
      assert.equal((await h.run()).status, "completed");
      await h.agent.dispose();
      const costs = spy.totals().map((row) => row.cost);
      assert.deepEqual(costs.sort(), bound ? [3] : [1, 2], "a call without a session is charged to the unscoped counter");
    }
  });

  it("a_spent_budget_also_denies_a_package_call", async () => {
    let failure: unknown;
    const h = await harness([DAILY], {
      generate: toolThenAnswer(),
      ...judge(async (prism, session) => {
        await sideCall(prism, session).catch((error: unknown) => {
          failure = error;
        });
      }),
    });
    assertDenied(await h.run());
    assert.match(String(failure), DENIED);
    assert.equal(h.requests.length, 1);
    await h.agent.dispose();
  });

  it("two_turns_one_package_call_one_decision_and_one_child_are_each_charged_once", async () => {
    const spy = spyStore();
    const h = await harness([{ ...DAILY, maxCost: { amount: 99, currency: "USD" } }], {
      store: spy.store,
      generate: toolThenAnswer(),
      ...judge(async (prism, session, sessionId) => {
        await sideCall(prism, session);
        await prism.models
          .decisions()
          .decide({ state: "text", questions: { q: { type: "noul", instructions: "Is it?" } } }, session ? { session } : {});
        const child = await prism.sessions.open({ parent: { sessionId, delegationId: "d1" } });
        const result = await child.run("side", session ? { chargeTo: session } : {});
        assert.equal(result.status, "completed");
      }),
    });
    const result = await h.run();
    assert.equal(result.status, "completed");
    await h.agent.dispose();
    assert.deepEqual(spy.totals(), [{ cost: 5, tokens: 5_000_000, runs: 0, unpriced: 0 }]);
    assert.equal(result.usage?.cost, 5, "the run's own total agrees");
  });

  it("a_package_call_that_fails_mid_stream_does_not_mark_the_window_unpriced", async () => {
    const spy = spyStore();
    const answer = toolThenAnswer();
    const h = await harness([{ ...DAILY, maxCost: { amount: 99, currency: "USD" } }], {
      store: spy.store,
      generate: async function* (request) {
        if (!JSON.stringify(request.messages.at(-1)?.content ?? "").includes("side")) return yield* answer(request);
        yield providerTextDelta("par");
        yield { type: "error", error: { message: "overloaded" } };
      },
      ...judge((prism, session) => sideCall(prism, session)),
    });
    assert.equal((await h.run()).status, "completed");
    await h.agent.dispose();
    assert.equal(spy.totals()[0]?.unpriced, 0);
  });

  it("run_that_breaches_its_own_limit_is_still_charged", async () => {
    const spy = spyStore();
    const h = await harness([{ ...DAILY, maxCost: { amount: 99, currency: "USD" } }], {
      store: spy.store,
      agent: { limits: { maxTotalTokens: 10 } },
    });
    assert.equal((await h.run()).status, "failed");
    await h.agent.dispose();
    assert.deepEqual(spy.totals(), [{ cost: 1, tokens: 1_000_000, runs: 0, unpriced: 0 }]);
  });

  it("charge_is_visible_to_the_next_request", async () => {
    // The store takes the first turn's charge only once the second request has been checked, unless that check waits.
    const memory = createMemoryGovernanceBudgetStore();
    const spy = spyStore({
      get: memory.get,
      add: async (...args) => {
        for (let step = 0; step < 50; step += 1) await new Promise((resolve) => setImmediate(resolve));
        return memory.add(...args);
      },
    });
    const h = await harness([DAILY], { store: spy.store, generate: toolThenAnswer(), ...judge(async () => undefined) });
    assertDenied(await h.run());
    assert.equal(h.requests.length, 1);
    await h.agent.dispose();
  });
});

describe("governance budgets: calls without a price", () => {
  it("unpriced_fail_denies_until_window_end", async () => {
    setSystemTime(new Date("2026-03-01T10:00:00Z"));
    const h = await harness([{ ...DAILY, maxCost: { amount: 99, currency: "USD" } }], { agent: { model: "mock/unpriced" } });
    assert.equal((await h.run()).status, "completed");
    assertDenied(await h.run(), /tenant-daily is spent until 2026-03-02T00:00:00\.000Z: a model call had no price$/);
    assert.ok(h.notes().some((note) => note.includes("mock/unpriced has no price in USD")));
    setSystemTime(new Date("2026-03-02T00:00:00Z"));
    assert.equal((await h.run()).status, "completed");
    await h.agent.dispose();
  });

  it("unpriced_warn_counts_tokens", async () => {
    const budget: GovernanceBudget = { ...DAILY, unpriced: "warn", maxTotalTokens: 2_000_000 };
    const h = await harness([budget], { agent: { model: "mock/unpriced" } });
    await h.run();
    assert.equal((await h.run()).status, "completed");
    assertDenied(await h.run(), /until [^:]+:00:00\.000Z$/);
    assert.equal(h.notes().filter((note) => note.includes("has no price")).length, 1, "one note per model");
    await h.agent.dispose();
  });

  it("currency_mismatch_is_unpriced", async () => {
    const h = await harness([{ ...DAILY, maxCost: { amount: 99, currency: "EUR" } }]);
    await h.run();
    assertDenied(await h.run(), /a model call had no price/);
    await h.agent.dispose();
  });

  it("a_free_model_is_priced", async () => {
    const h = await harness([DAILY], { agent: { model: { ...PRICED, cost: { ...PRICED.cost, input: 0, output: 0 } } } });
    await h.run();
    assert.equal((await h.run()).status, "completed");
    await h.agent.dispose();
  });

  it("a_finished_call_without_usage_has_no_price", async () => {
    const h = await harness([{ ...DAILY, maxCost: { amount: 99, currency: "USD" } }], {
      agent: { usageEstimation: "off" },
      generate: async function* () {
        yield providerTextDelta("ok");
        yield providerDone();
      },
    });
    await h.run();
    assertDenied(await h.run(), /a model call had no price/);
    await h.agent.dispose();
  });

  it("failed_estimated_turn_does_not_mark_the_window_unpriced", async () => {
    const spy = spyStore();
    let outage = true;
    const h = await harness([DAILY], {
      store: spy.store,
      generate: async function* () {
        if (outage) throw Object.assign(new Error("bad request"), { status: 400 });
        yield providerTextDelta("ok");
        yield providerDone(CALL);
      },
    });
    assert.equal((await h.run()).status, "failed");
    outage = false;
    assert.equal((await h.run()).status, "completed");
    assert.equal(spy.totals()[0]?.unpriced, 0);
    assert.ok((spy.totals()[0]?.tokens ?? 0) > 1_000_000, "the estimated tokens count");
    await h.agent.dispose();
  });
});

describe("governance budgets: runs", () => {
  const TWO_RUNS: GovernanceBudget = { id: "tenant-daily", scope: "tenant", window: "day", maxRuns: 2 };

  it("max_runs_is_checked_at_run_input", async () => {
    const h = await harness([TWO_RUNS]);
    await h.run();
    await h.run();
    const denied = await h.run();
    assertDenied(denied);
    assert.match(denied.error?.message ?? "", /run\.input/);
    assert.equal(h.requests.length, 2);
    assert.equal((await h.run({ tenantId: "globex" })).status, "completed");
    const [record] = await h.records();
    assert.equal(record?.target.kind, "run");
    await h.agent.dispose();
  });

  it("runs_that_start_together_cannot_pass_the_cap", async () => {
    const h = await harness([TWO_RUNS]);
    const results = await Promise.all(Array.from({ length: 6 }, () => h.run()));
    assert.equal(results.filter((result) => result.status === "completed").length, 2);
    await h.agent.dispose();
  });

  it("a_run_one_budget_refuses_does_not_use_up_another", async () => {
    const spy = spyStore();
    const h = await harness(
      [
        { id: "wide", scope: "tenant", window: "day", maxRuns: 10 },
        { id: "tenant-daily", scope: "tenant", window: "day", maxRuns: 1 },
      ],
      { store: spy.store },
    );
    await h.run();
    assertDenied(await h.run());
    await h.agent.dispose();
    assert.deepEqual(
      spy.totals().map((row) => row.runs),
      [1, 1],
    );
  });

  it("steer_and_resume_do_not_count_as_runs", async () => {
    const spy = spyStore();
    let steer: (() => unknown) | undefined;
    const h = await harness([{ ...TWO_RUNS, maxRuns: 1 }], {
      store: spy.store,
      config: { default: "deny", rules: [{ tools: ["work"], outcome: "approval" }] },
      generate: toolThenAnswer(),
      ...judge(async () => {
        steer?.();
      }),
    });
    const session = await h.session();
    const first = await session.run("go");
    assert.equal(first.status, "suspended");
    steer = () => session.steer("also this");
    const decisions = (first.pending ?? []).map(({ approvalId }) => ({ approvalId, outcome: "allow_once" as const }));
    const types: string[] = [];
    for await (const event of session.resume(decisions)) types.push(event.type);
    assert.ok(types.includes("run.completed"), types.join());
    assert.ok(
      h.requests.some((request) => JSON.stringify(request.messages).includes("also this")),
      "the steer was delivered",
    );
    assert.deepEqual(
      spy.totals().map((row) => row.runs),
      [1],
    );
    assertDenied(await session.run("again"));
    await h.agent.dispose();
  });

  it("a_parent_link_alone_does_not_make_a_run_free", async () => {
    // The scheduler and the remote server pass such a link to `agent.session`; the kernel does not check it.
    const h = await harness([TWO_RUNS]);
    const linked = async (sessionId: string) => (await h.agent.session({ ownership: ACME, parent: { sessionId } })).run("go");
    assert.equal((await linked("does-not-exist")).status, "completed");
    assert.equal((await linked("does-not-exist")).status, "completed");
    assertDenied(await linked("does-not-exist"));
    await h.agent.dispose();

    let inner: RunResult | undefined;
    const live: Awaited<ReturnType<typeof harness>> = await harness([{ ...TWO_RUNS, maxRuns: 1 }], {
      generate: toolThenAnswer(),
      ...judge(async (_prism, _session, sessionId) => {
        inner = await (await live.agent.session({ ownership: ACME, parent: { sessionId } })).run("side");
      }),
    });
    assert.equal((await live.run()).status, "completed");
    assertDenied(inner as RunResult);
    await live.agent.dispose();
  });

  it("a_child_session_run_does_not_count_as_a_run", async () => {
    const spy = spyStore();
    let childStatus: string | undefined;
    const h = await harness([{ ...TWO_RUNS, maxRuns: 1 }], {
      store: spy.store,
      generate: toolThenAnswer(),
      ...judge(async (prism, session, sessionId) => {
        const child = await prism.sessions.open({ parent: { sessionId } });
        childStatus = (await child.run("side", session ? { chargeTo: session } : {})).status;
      }),
    });
    assert.equal((await h.run()).status, "completed");
    assert.equal(childStatus, "completed");
    await h.agent.dispose();
    assert.equal(spy.totals()[0]?.runs, 1);
  });
});

describe("governance budgets: windows", () => {
  it("window_rollover_resets_the_counter", async () => {
    setSystemTime(new Date("2026-03-01T23:59:59.999Z"));
    const h = await harness([DAILY]);
    await h.run();
    assertDenied(await h.run(), /until 2026-03-02T00:00:00\.000Z$/);
    setSystemTime(new Date("2026-03-02T00:00:00.000Z"));
    assert.equal((await h.run()).status, "completed");
    await h.agent.dispose();
  });

  it("windows_follow_the_utc_calendar", () => {
    const at = (period: GovernanceBudget["window"], time: string) => {
      const { start, end } = budgetWindow(period, Date.parse(time));
      return [new Date(start).toISOString().slice(0, 16), new Date(end).toISOString().slice(0, 16)];
    };
    assert.deepEqual(at("hour", "2026-05-04T13:59:59.999Z"), ["2026-05-04T13:00", "2026-05-04T14:00"]);
    assert.deepEqual(at("day", "2026-05-04T00:00:00Z"), ["2026-05-04T00:00", "2026-05-05T00:00"]);
    assert.deepEqual(at("month", "2028-02-29T12:00:00Z"), ["2028-02-01T00:00", "2028-03-01T00:00"]);
    assert.deepEqual(at("month", "2026-12-31T23:59:59Z"), ["2026-12-01T00:00", "2027-01-01T00:00"]);
    assert.deepEqual(at({ ms: 900_000 }, "2026-05-04T13:20:00Z"), ["2026-05-04T13:15", "2026-05-04T13:30"]);
  });
});

describe("governance budgets: store", () => {
  it("memory_store_passes_the_budget_store_conformance", async () => {
    await governanceBudgetStoreConformance(createMemoryGovernanceBudgetStore);
  });

  it("conformance_catches_a_store_that_loses_parallel_adds", async () => {
    const rows = new Map<string, GovernanceBudgetCounters>();
    const lossy: GovernanceBudgetStore = {
      get: async (key) => rows.get(key),
      add: async (key, delta) => {
        const row = rows.get(key) ?? { cost: 0, tokens: 0, runs: 0, unpriced: 0 };
        await Promise.resolve();
        const next = {
          cost: row.cost + (delta.cost ?? 0),
          tokens: row.tokens + (delta.tokens ?? 0),
          runs: row.runs + (delta.runs ?? 0),
          unpriced: row.unpriced + (delta.unpriced ?? 0),
        };
        rows.set(key, next);
        return next;
      },
    };
    await assert.rejects(
      governanceBudgetStoreConformance(() => lossy),
      /parallel add/,
    );
  });

  it("memory_store_drops_ended_windows", async () => {
    const store = createMemoryGovernanceBudgetStore();
    const now = Date.now();
    await store.add("old", { runs: 1 }, { window: { start: 0, end: now + 1_000 } });
    setSystemTime(new Date(now + 1_000));
    await store.add("new", { runs: 1 }, { window: { start: 0, end: now + 9_000 } });
    assert.equal(await store.get("old"), undefined);
    assert.equal((await store.get("new"))?.runs, 1);
  });

  it("agents_with_one_store_share_a_budget", async () => {
    const store = createMemoryGovernanceBudgetStore();
    const [a, b] = [await harness([DAILY], { store }), await harness([DAILY], { store, config: { budgetStore: "service" } })];
    assert.deepEqual(a.notes(), []);
    await a.run();
    assertDenied(await b.run());
    await a.agent.dispose();
    await b.agent.dispose();
  });

  it("memory_counting_is_a_status_note", async () => {
    const h = await harness([DAILY]);
    assert.match(h.notes().join(), /counted in this agent's memory/);
    await h.agent.dispose();
  });

  it("missing_budget_service_fails_the_load", async () => {
    await assert.rejects(harness([DAILY], { config: { budgetStore: "service" } }), { code: "missing_service" });
  });

  it("store_failure_denies", async () => {
    const down = async () => {
      throw new Error("connect postgres://user:hunter2@db");
    };
    const spend = await harness([DAILY], { store: { get: down, add: down } });
    const denied = await spend.run();
    assertDenied(denied, /ERR_PRISM_GOVERNANCE_BUDGET: budget tenant-daily cannot be checked/);
    assert.equal(spend.requests.length, 0);
    assert.doesNotMatch(JSON.stringify([denied.error, spend.notes()]), /hunter2/);
    await spend.agent.dispose();
    const runs = await harness([{ id: "tenant-daily", scope: "tenant", window: "day", maxRuns: 5 }], { store: { get: down, add: down } });
    assertDenied(await runs.run(), /cannot be checked/);
    await runs.agent.dispose();
  });

  it("a_store_that_never_answers_denies_and_does_not_hold_the_agent", async () => {
    const never = () => new Promise<never>(() => {});
    const memory = createMemoryGovernanceBudgetStore();
    const [get, add, runs] = await Promise.all([
      harness([DAILY], { store: { ...memory, get: never } }),
      harness([DAILY], { store: { ...memory, add: never } }),
      harness([{ id: "tenant-daily", scope: "tenant", window: "day", maxRuns: 5 }], { store: { get: never, add: never } }),
    ]);
    const startedAt = performance.now();
    const denied = get.run();
    const session = await runs.session();
    const aborted = session.run("go");
    setTimeout(() => session.abort(), 50);
    assert.notEqual((await aborted).status, "completed");
    assert.ok(performance.now() - startedAt < 4_000, "an aborted run does not wait for the store");
    assert.deepEqual(runs.notes(), []);
    assert.equal((await add.run()).status, "completed");
    await add.agent.dispose();
    assert.ok(add.notes().some((note) => /tenant-daily: a charge was not saved before the package was disposed/.test(note)));
    assertDenied(await denied, /cannot be checked/);
    assert.equal(get.requests.length, 0);
    await get.agent.dispose();
    await runs.agent.dispose();
    assert.ok(performance.now() - startedAt < 40_000);
  }, 60_000);

  it("reload_saves_a_charge_the_store_refused", async () => {
    let down = true;
    const memory = createMemoryGovernanceBudgetStore();
    const add: GovernanceBudgetStore["add"] = async (...args) => {
      if (down) throw new Error("down");
      return memory.add(...args);
    };
    const h = await harness([DAILY], { store: { get: memory.get, add } });
    assert.equal((await h.run()).status, "completed");
    down = false;
    await h.agent.reload();
    assertDenied(await h.run());
    await h.agent.dispose();
  });

  it("a_charge_the_store_refused_is_retried_and_denies_until_saved", async () => {
    let failures = 2;
    const memory = createMemoryGovernanceBudgetStore();
    const store: GovernanceBudgetStore = {
      get: memory.get,
      add: async (...args) => {
        failures -= 1;
        if (failures >= 0) throw new Error("down");
        return memory.add(...args);
      },
    };
    const h = await harness([DAILY], { store });
    assert.equal((await h.run()).status, "completed");
    assertDenied(await h.run(), /cannot be checked/);
    assertDenied(await h.run(), DENIED);
    assert.equal(h.notes().filter((note) => note.includes("its store failed")).length, 1);
    await h.agent.dispose();
  });
});

describe("governance budgets: observe mode", () => {
  const RUNS: GovernanceBudget = { id: "runs", scope: "tenant", window: "day", maxRuns: 1 };

  it("observe_mode_records_and_allows", async () => {
    const h = await harness([DAILY, RUNS], { config: { mode: "observe" } });
    await h.run();
    assert.equal((await h.run()).status, "completed");
    const records = await h.records();
    assert.deepEqual(records.map((record) => [record.target.kind, record.reason, record.enforced]).sort(), [
      ["model", "budget:tenant-daily", false],
      ["run", "budget:runs", false],
    ]);
    await h.agent.dispose();

    const unrecorded = await harness([DAILY], { config: { mode: "observe", audit: undefined } });
    await unrecorded.run();
    await unrecorded.run();
    assert.deepEqual(
      unrecorded.notices.filter((notice) => notice.name === "governance.shadow").map((notice) => notice.data),
      [{ model: "m", enforced: "allow", wouldBe: "deny", rule: "/budgets/0" }],
    );
    await unrecorded.agent.dispose();
  });

  it("store_failure_in_observe_mode_allows", async () => {
    const down = async () => {
      throw new Error("down");
    };
    const h = await harness([DAILY, RUNS], { config: { mode: "observe" }, store: { get: down, add: down } });
    assert.equal((await h.run()).status, "completed");
    assert.deepEqual(await h.records(), []);
    assert.ok(h.notes().some((note) => note.includes("its store failed")));
    await h.agent.dispose();
  });
});

describe("governance budgets: config", () => {
  it("budgets_that_cannot_work_fail_the_load", async () => {
    const base = { id: "a", scope: "tenant", window: "day" } as const;
    const cases: readonly (readonly [readonly GovernanceBudget[], string])[] = [
      [[DAILY, DAILY], "/budgets/1/id"],
      [[base], "/budgets/0"],
      [[{ ...base, maxRuns: 1, unpriced: "warn" }], "/budgets/0/unpriced"],
      [[{ ...base, maxRuns: 1, appliesTo: { models: ["mock/m"] } }], "/budgets/0/appliesTo/models"],
      [[{ ...base, maxTotalTokens: 1, appliesTo: { models: ["mock/m", "m"] } }], "/budgets/0/appliesTo/models/1"],
    ];
    for (const [budgets, path] of cases) await assert.rejects(harness(budgets), { code: "config_invalid", path });
    for (const window of ["week", { ms: 0 }, { ms: 1.5 }]) {
      await assert.rejects(harness([{ ...base, maxRuns: 1, window } as unknown as GovernanceBudget]), { code: "config_invalid" });
    }
  });

  it("budgets_from_project_manifest_are_refused", async () => {
    for (const [key, value] of [
      ["budgets", [DAILY]],
      ["budgetStore", "memory"],
    ] as const) {
      const source = { kind: "manifest", scope: "project", scopes: { [key]: "project" } } as const;
      await assert.rejects(
        createAgent({
          id: "scope",
          model: "mock/m",
          packages: [bindManifestInstance(governance, { [key]: value }, { optional: false, source })],
        }),
        { code: "config_scope_denied", path: `/${key}` },
      );
    }
  });

  it("hooks_are_registered_only_for_configured_budgets", async () => {
    const hooks = async (budgets: readonly GovernanceBudget[]) => {
      const h = await harness(budgets);
      const ids = JSON.stringify(h.agent.inspect());
      await h.agent.dispose();
      return ids.includes("governance:model.request#budgets");
    };
    assert.equal(await hooks([]), false);
    assert.equal(await hooks([DAILY]), true);
  });
});
