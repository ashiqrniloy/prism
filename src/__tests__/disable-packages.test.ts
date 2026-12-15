import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  createAgent,
  createMemorySessionStore,
  definePackage,
  type ModelProvider,
  type PackageDefinitionInput,
  PackageLoadError,
  providerDone,
  providerTextDelta,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";

// Plan 256 Task 4 (KP-4, probe kernel-plumbing/p10): a package named in `disable.packages` never runs `setup`.

const MODEL = { provider: "mock", model: "demo" } as const;
type Loose = PackageDefinitionInput<any>;
const pkg = (name: string, setup: Loose["setup"] = () => {}, extra: Partial<Loose> = {}) =>
  definePackage<any>({ name, version: "1.0.0", requires: { api: 3 }, setup, ...extra });

const provider: ModelProvider = {
  id: "mock",
  async *generate() {
    yield providerTextDelta("ok");
    yield providerDone();
  },
};
const mock = providerPackage("mock-provider", [provider]);

function victim() {
  const seen = { setup: false, disposed: false };
  const definition = pkg(
    "victim-pkg",
    (prism: any) => {
      seen.setup = true;
      prism.slots.store.provide(createMemorySessionStore());
      prism.services.provide("victim-service", { hello: 1 });
      prism.onDispose(() => {
        seen.disposed = true;
      });
    },
    { capabilities: ["slot:store"] },
  );
  return { definition, seen };
}

async function loadError(promise: Promise<unknown>, code: string): Promise<PackageLoadError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof PackageLoadError, String(error));
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`expected ${code}`);
}

describe("disable.packages", () => {
  it("disabled_package_setup_never_runs", async () => {
    const { definition, seen } = victim();
    const agent = await createAgent({ model: MODEL, packages: [mock, definition], disable: { packages: ["victim-pkg"] } });
    assert.equal(seen.setup, false);
    await agent.dispose();
    assert.equal(seen.disposed, false);
  });

  it("disabled_package_claims_no_slot", async () => {
    const { definition } = victim();
    const agent = await createAgent({ model: MODEL, packages: [mock, definition], disable: { packages: ["victim-pkg"] } });
    assert.equal(agent.inspect().slots.store, "kernel");
    await agent.dispose();
  });

  it("service_from_disabled_package_is_missing", async () => {
    const { definition } = victim();
    const consumer = pkg("consumer-pkg", () => {}, { requires: { api: 3, services: ["victim-service"] } });
    await loadError(
      createAgent({ model: MODEL, packages: [mock, definition, consumer], disable: { packages: ["victim-pkg"] } }),
      "missing_service",
    );
  });

  it("inspect_reports_disabled_packages", async () => {
    const { definition } = victim();
    const agent = await createAgent({ model: MODEL, packages: [mock, definition], disable: { packages: ["victim-pkg"] } });
    const inspection = agent.inspect();
    assert.deepEqual(
      inspection.packages.map((entry) => [entry.name, entry.status]),
      [
        ["mock-provider", "loaded"],
        ["victim-pkg", "disabled"],
      ],
    );
    assert.deepEqual(inspection.disabled.packages, ["victim-pkg"]);
    await agent.dispose();
  });

  it("unknown_disabled_package_fails_the_load", async () => {
    await loadError(createAgent({ model: MODEL, packages: [mock], disable: { packages: ["not-listed"] } }), "unknown_disable_id");
  });

  it("requiring_a_disabled_package_fails_closed", async () => {
    const { definition } = victim();
    const dependent = pkg("dependent-pkg", () => {}, { requires: { api: 3, packages: { "victim-pkg": "^1.0.0" } } });
    await loadError(
      createAgent({ model: MODEL, packages: [mock, definition, dependent], disable: { packages: ["victim-pkg"] } }),
      "missing_package",
    );
  });
});
