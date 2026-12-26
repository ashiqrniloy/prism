import { expect, test } from "bun:test";
import {
  createAgent,
  createMemorySessionStore,
  definePackage,
  type ModelProvider,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { assertEvaluationThreshold, defineDataset, runExperiment } from "../index.js";

const CALL = { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 };
const MODEL = {
  provider: "mock",
  model: "m",
  cost: { input: 1, output: 1, currency: "USD" },
  limits: { contextWindow: 10_000, maxOutputTokens: 100 },
};

/** One turn that calls `ask`, whose package asks `side` a question, then the answer. */
async function experiment(side: string, counts?: number[], sideEnds: "done" | "abandoned" | "error" = "done") {
  let turn = 0;
  const provider: ModelProvider = {
    id: "mock",
    models: async () => [MODEL],
    ...(counts ? { countTokens: async () => ({ inputTokens: counts.shift() ?? 10 }) } : {}),
    async *generate(request) {
      if (request.origin?.kind !== "package" && side !== "" && ++turn === 1) {
        yield { type: "tool_call", call: toolCallContent("c1", "ask", {}) };
      } else yield providerTextDelta("ok");
      if (request.origin?.kind === "package" && sideEnds === "error") {
        yield { type: "error", error: { name: "Error", message: "dropped" } };
        return;
      }
      yield providerDone(CALL);
    },
  };
  const asking = definePackage({
    name: "@test/asking",
    version: "1.0.0",
    requires: { api: 3 },
    capabilities: ["models"],
    setup(prism) {
      prism.tools.register({
        name: "ask",
        parameters: { type: "object" },
        async execute(_args, context) {
          const request = { messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "side" }] }] };
          for await (const _event of prism.models!.client(side).generate(request, { session: context.session! })) {
            if (sideEnds === "abandoned") break;
          }
          return { toolCallId: context.toolCallId, name: "ask", value: "ok" };
        },
      });
    },
  });
  const agent = await createAgent({
    model: { provider: "mock", model: "m" },
    slots: { store: createMemorySessionStore() },
    ...(counts ? { models: { countTokens: "native" as const } } : { compaction: false as const }),
    packages: [providerPackage("test-provider", [provider]), asking],
  });
  try {
    return await runExperiment({
      agent,
      dataset: defineDataset({ id: "data", items: [{ id: "item", input: "go" }] }),
      scorers: [{ id: "any", score: () => ({ score: 1 }) }],
    });
  } finally {
    await agent.dispose();
  }
}
const limit = { maximumTotalCost: { amount: 100, currency: "USD" } };

test("an_unpriced_package_call_makes_the_cost_incomplete", async () => {
  const priced = await experiment("mock/m");
  expect(priced.aggregate.cost).toMatchObject({ costComplete: true, cost: 3, currency: "USD" });
  expect(() => assertEvaluationThreshold(priced, limit)).not.toThrow();
  const unpriced = await experiment("mock/unlisted");
  expect(unpriced.aggregate.cost?.costComplete).toBe(false);
  expect(() => assertEvaluationThreshold(unpriced, limit)).toThrow("cost is incomplete");
});

test("a_package_call_that_ends_without_usage_makes_the_cost_incomplete", async () => {
  for (const end of ["abandoned", "error"] as const) {
    const report = await experiment("mock/m", undefined, end);
    expect(report.aggregate.cost?.costComplete, end).toBe(false);
  }
});

test("a_request_stopped_before_it_was_sent_costs_nothing", async () => {
  const report = await experiment("", [50_000, 10]);
  expect(report.aggregate.cost).toMatchObject({ costComplete: true, cost: 1 });
});
