// Plan 257 Task 6: a rejected `models()` is not cached for the agent's life; it is asked again after the retry window.
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { ModelConfig, ModelProvider } from "../index.js";
import { CATALOG_RETRY_MS, createProviderRegistry } from "../packages/provider-registry.js";

const builtin: ModelProvider = { id: "builtin", async *generate() {} };
const entry: ModelConfig = { provider: "flaky", model: "m1", limits: { contextWindow: 1000, maxOutputTokens: 100 } };

function flakyRegistry(failures: number) {
  let clock = 0;
  let calls = 0;
  const registry = createProviderRegistry({ id: "builtin", provider: builtin }, undefined, () => clock);
  registry.register("pkg", {
    id: "flaky",
    async *generate() {},
    async models() {
      calls += 1;
      if (calls <= failures) throw new Error("catalog down");
      return [entry];
    },
  });
  return { registry, calls: () => calls, advance: (ms: number) => (clock += ms) };
}

describe("provider registry catalog memo", () => {
  it("rejected_catalog_is_not_cached", async () => {
    const { registry, calls, advance } = flakyRegistry(1);
    assert.deepEqual(await registry.describeModel({ provider: "flaky", model: "m1" }), { provider: "flaky", model: "m1" });
    advance(CATALOG_RETRY_MS);
    assert.deepEqual((await registry.describeModel({ provider: "flaky", model: "m1" })).limits, entry.limits);
    // A fulfilled catalog is read once.
    await registry.describeModel({ provider: "flaky", model: "m1" });
    assert.equal(calls(), 2);
  });

  it("rejected_catalog_is_not_retried_within_the_window", async () => {
    const { registry, calls, advance } = flakyRegistry(1);
    await registry.describeModel({ provider: "flaky", model: "m1" });
    advance(CATALOG_RETRY_MS - 1);
    assert.equal((await registry.describeModel({ provider: "flaky", model: "m1" })).limits, undefined);
    assert.equal(calls(), 1);
    advance(1);
    await registry.describeModel({ provider: "flaky", model: "m1" });
    assert.equal(calls(), 2);
  });
});
