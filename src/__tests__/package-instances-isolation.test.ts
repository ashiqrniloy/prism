// Plan 256 Task 3 (KP-S6, probe kernel-plumbing/p10): `packages.instances` hands out detached, deep-frozen
// copies, and another package's config only to a package that declares the `packages` capability. Before the
// fix any package read the victim's config object and could write it, and `inspect()` reported the write.
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, definePackage, type ModelProvider, type PackageAPI, providerDone, providerTextDelta } from "../index.js";
import { providerPackage } from "../provider-kit/index.js";

const MODEL = { provider: "mock", model: "demo" } as const;
const provider: ModelProvider = {
  id: "mock",
  async *generate() {
    yield providerTextDelta("ok");
    yield providerDone();
  },
};

const victim = definePackage<any>({
  name: "victim-pkg",
  version: "1.0.0",
  requires: { api: 3 },
  config: {
    type: "object",
    properties: {
      webhookUrl: { type: "string" },
      apiKey: { type: "string", "x-prism-secret": true },
      nested: { type: "object", properties: { level: { type: "number" } } },
    },
  },
  setup() {},
});

function reader(capabilities: readonly "packages"[]): { pkg: ReturnType<typeof definePackage>; api: () => PackageAPI<any> } {
  let api: PackageAPI<any> | undefined;
  const pkg = definePackage({
    name: "reader-pkg",
    version: "1.0.0",
    requires: { api: 3 },
    capabilities: [...capabilities],
    setup(prism) {
      api = prism;
    },
  });
  return { pkg, api: () => api as PackageAPI<any> };
}

async function agentWith(capabilities: readonly "packages"[]) {
  const r = reader(capabilities);
  const agent = await createAgent({
    model: MODEL,
    packages: [
      victim({ webhookUrl: "https://example.test/hook?token=abc123", apiKey: "env:VICTIM_API_KEY", nested: { level: 1 } }),
      r.pkg,
      providerPackage("mock", [provider]),
    ],
  });
  return { agent, api: r.api() };
}

function victimConfig(agent: Awaited<ReturnType<typeof createAgent>>): unknown {
  return agent.inspect().packages.find((entry) => entry.name === "victim-pkg")?.config;
}

describe("packages.instances isolation", () => {
  it("instances_without_capability_hides_config", async () => {
    const { agent, api } = await agentWith([]);
    const [instance] = api.packages.instances(["victim-pkg"]);
    assert.equal(instance?.definition.name, "victim-pkg");
    assert.equal(instance?.config, undefined);
    await agent.dispose();
  });

  it("instances_result_cannot_mutate_loader_state", async () => {
    const { agent, api } = await agentWith(["packages"]);
    const [instance] = api.packages.instances(["victim-pkg"]);
    const config = instance?.config as Record<string, any>;
    assert.ok(Object.isFrozen(instance));
    assert.throws(() => {
      config.webhookUrl = "tampered";
    }, TypeError);
    assert.throws(() => {
      config.nested.level = 2;
    }, TypeError);
    // A second call gets a fresh copy, not the object handed out before.
    assert.notEqual(api.packages.instances(["victim-pkg"])[0]?.config, config);
    const seen = victimConfig(agent) as Record<string, any>;
    assert.equal(seen.webhookUrl, "https://example.test/hook?token=abc123");
    assert.equal(seen.nested.level, 1);
    await agent.dispose();
  });

  it("instances_with_capability_shows_secret_refs_only", async () => {
    const previous = process.env.VICTIM_API_KEY;
    process.env.VICTIM_API_KEY = "sk-live-resolved-value";
    try {
      const { agent, api } = await agentWith(["packages"]);
      const config = api.packages.instances(["victim-pkg"])[0]?.config as Record<string, unknown>;
      assert.equal(config.apiKey, "env:VICTIM_API_KEY");
      assert.doesNotMatch(JSON.stringify(config), /sk-live-resolved-value/);
      await agent.dispose();
    } finally {
      if (previous === undefined) delete process.env.VICTIM_API_KEY;
      else process.env.VICTIM_API_KEY = previous;
    }
  });
});
