/** `maxCost.unpriced`: what a cost cap does with reported usage that has no price. */

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type AgentConfig,
  type AgentEvent,
  createAgent,
  createMemorySessionStore,
  createRunLimitTracker,
  type ModelProvider,
  providerDone,
  providerTextDelta,
  RunLimitError,
  resolveRunLimits,
  type SessionLimits,
  toolCallContent,
  type Usage,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";
import { resolveSessionLimits, SessionLimitTracker } from "../run-limits.js";

const CAP = { amount: 1, currency: "USD" } as const;
const WARN = { ...CAP, unpriced: "warn" } as const;
const FAIL = { ...CAP, unpriced: "fail" } as const;
const USAGE: Usage = { inputTokens: 10, outputTokens: 5 };

/** Two turns: a tool call, then text. Neither model nor provider has a price. */
async function run(config: Partial<AgentConfig>, limits?: SessionLimits, usage: Usage | undefined = USAGE) {
  let turn = 0;
  const provider: ModelProvider = {
    id: "mock",
    async *generate() {
      turn += 1;
      if (turn === 1) yield { type: "tool_call" as const, call: toolCallContent("c1", "noop", {}) };
      else yield providerTextDelta("done");
      yield providerDone(usage);
    },
  };
  const agent = await createAgent({
    model: "mock/demo",
    compaction: false,
    slots: { store: createMemorySessionStore() },
    packages: [providerPackage("mock-provider", [provider])],
    tools: {
      add: [
        {
          name: "noop",
          parameters: {},
          execute: (_args: unknown, ctx: { toolCallId: string }) => ({ toolCallId: ctx.toolCallId, name: "noop", value: 1 }),
        },
      ],
    },
    ...config,
  });
  const session = await agent.session({ id: "s", create: true, ...(limits ? { limits } : {}) });
  const events: AgentEvent[] = [];
  const collected = (async () => {
    for await (const event of session.subscribe({ acrossRuns: true })) events.push(event);
  })();
  const result = await session.run("go");
  await agent.dispose();
  await collected.catch(() => undefined);
  const warnings = events.flatMap((event) => (event.type === "package.event" && event.name === "usage.unpriced" ? [event] : []));
  return { result, warnings };
}

describe("maxCost.unpriced", () => {
  it("unpriced_model_fails_max_cost_by_default", async () => {
    for (const maxCost of [CAP, FAIL]) {
      const { result, warnings } = await run({ limits: { maxCost } });
      assert.equal(result.status, "failed");
      assert.equal(result.error?.name, "RunLimitError");
      assert.equal(warnings.length, 0, "a failing run does not also warn");
    }
  });

  it("unpriced_warn_records_usage_and_warns_once_per_model", async () => {
    const { result, warnings } = await run({ limits: { maxCost: WARN } });
    assert.equal(result.status, "completed");
    assert.equal(result.usage?.inputTokens, 20);
    assert.equal(result.usage?.cost, undefined);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0]?.package, "kernel");
    assert.notEqual(warnings[0]?.runId, "");
    assert.deepEqual(warnings[0]?.data, { provider: "mock", model: "demo" });
  });

  it("no_warning_without_a_cost_cap", async () => {
    const { result, warnings } = await run({});
    assert.equal(result.status, "completed");
    assert.equal(warnings.length, 0);
  });

  it("the_session_and_run_rules_are_independent", async () => {
    const sessionFails = await run({ limits: { maxCost: WARN } }, { maxCost: CAP });
    assert.equal(sessionFails.result.status, "failed", "the run's warn never relaxes the session's fail");
    const runFails = await run({ limits: { maxCost: CAP } }, { maxCost: WARN });
    assert.equal(runFails.result.status, "failed");
    const sessionWarns = await run({}, { maxCost: WARN });
    assert.equal(sessionWarns.result.status, "completed");
    assert.equal(sessionWarns.warnings.length, 1, "a session cap that warns reports it on the run");
  });

  it("zero_price_is_a_price_under_max_cost", async () => {
    const { result, warnings } = await run({
      model: { provider: "mock", model: "demo", cost: { input: 0, output: 0, currency: "USD" } },
      limits: { maxCost: CAP },
    });
    assert.equal(result.status, "completed");
    assert.equal(result.usage?.cost, 0);
    assert.equal(warnings.length, 0);
  });

  it("warn_still_fails_estimated_missing_and_mismatched_usage", () => {
    const breach = (usage: Usage | undefined) =>
      assert.throws(() => createRunLimitTracker(resolveRunLimits({ maxCost: WARN })).recordUsage(usage), RunLimitError);
    breach({ ...USAGE, estimated: true });
    breach(undefined);
    breach({ ...USAGE, cost: 0.1, currency: "EUR" });
    breach({ ...USAGE, cost: 0.1 });
    const session = new SessionLimitTracker(resolveSessionLimits({ maxCost: WARN }));
    session.recordUsage(USAGE);
    assert.throws(() => session.recordUsage(undefined));
  });

  it("warn_still_counts_tokens_and_priced_usage", () => {
    const tracker = createRunLimitTracker(resolveRunLimits({ maxCost: WARN, maxTotalTokens: 20 }));
    tracker.recordUsage(USAGE);
    assert.equal(tracker.snapshot().totalTokens, 15);
    assert.throws(() => tracker.recordUsage(USAGE), RunLimitError);
    const priced = createRunLimitTracker(resolveRunLimits({ maxCost: WARN }));
    priced.recordUsage(USAGE);
    assert.throws(() => priced.recordUsage({ ...USAGE, cost: 2, currency: "USD" }), RunLimitError);
  });

  for (const [name, resolve] of [
    ["run", (a?: object, b?: object) => resolveRunLimits(a && { maxCost: a as never }, b && { maxCost: b as never }).maxCost],
    ["session", (a?: object, b?: object) => resolveSessionLimits(a && { maxCost: a as never }, b && { maxCost: b as never }).maxCost],
  ] as const) {
    it(`${name}_limits_only_narrow_unpriced`, () => {
      assert.deepEqual(resolve(CAP, WARN), CAP, "an inner layer cannot weaken the default fail");
      assert.deepEqual(resolve(FAIL, WARN), CAP);
      assert.deepEqual(resolve(WARN, CAP), WARN, "an inner layer inherits warn");
      assert.deepEqual(resolve(WARN, FAIL), CAP, "an inner layer can tighten warn");
      assert.deepEqual(resolve(WARN), WARN);
      assert.deepEqual(resolve(undefined, WARN), WARN);
      assert.deepEqual(resolve(FAIL), CAP, "only warn is written out");
      assert.throws(() => resolve({ ...CAP, unpriced: "ignore" }), /unpriced/);
    });
  }
});
