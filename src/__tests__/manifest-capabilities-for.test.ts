// Plan 256 Task 2 (KP-S2, probe kernel-plumbing/p1): a manifest-loaded package keeps the `capabilitiesFor`
// narrowing it declares. The manifest rebuilds every imported definition with this kernel's `definePackage`;
// before the shared copier it dropped `capabilitiesFor`, so the package held every declared capability.
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, definePackage, type ModelProvider, providerDone, providerTextDelta } from "../index.js";
import { install, loadManifest } from "../manifest/index.js";
import { providerPackage } from "../provider-kit/index.js";

const MODEL = { provider: "mock", model: "demo" } as const;
const provider: ModelProvider = {
  id: "mock",
  async *generate() {
    yield providerTextDelta("ok");
    yield providerDone();
  },
};

const NAME = "@acme/narrowed";
const SHAPE = {
  version: "1.0.0",
  requires: { api: 3 },
  capabilities: ["credentials", "host-ui"],
  config: { type: "object", properties: { ui: { type: "boolean", default: false } } },
} as const;

async function makePackage(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "prism-capfor-pkg-"));
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ name: NAME, version: "1.0.0", type: "module", exports: { ".": "./src/index.ts" } }),
  );
  await writeFile(
    join(dir, "src", "index.ts"),
    `export default {
  name: ${JSON.stringify(NAME)},
  ...${JSON.stringify(SHAPE)},
  capabilitiesFor: (config: { ui: boolean }) => (config.ui ? ["credentials", "host-ui"] : ["credentials"]),
  setup() {},
};
`,
  );
  return dir;
}

async function capabilitiesOf(packages: Parameters<typeof createAgent>[0]["packages"]): Promise<readonly string[]> {
  const agent = await createAgent({ model: MODEL, packages: [...(packages ?? []), providerPackage("test-provider", [provider])] });
  try {
    return agent.inspect().packages.find((view) => view.name === NAME)!.capabilities;
  } finally {
    await agent.dispose();
  }
}

describe("manifest capabilitiesFor", () => {
  it("manifest_loaded_package_keeps_capabilities_for", async () => {
    const inCode = definePackage<{ ui: boolean }>({
      name: NAME,
      ...SHAPE,
      capabilities: [...SHAPE.capabilities],
      capabilitiesFor: (config) => (config.ui ? ["credentials", "host-ui"] : ["credentials"]),
      setup() {},
    });
    assert.deepEqual(await capabilitiesOf([inCode]), ["credentials"]);

    const home = await mkdtemp(join(tmpdir(), "prism-capfor-home-"));
    await install(`file:${await makePackage()}`, { scope: "user", home });
    const inputs = await loadManifest({ home, root: await mkdtemp(join(tmpdir(), "prism-capfor-root-")) });
    assert.equal(inputs.length, 1);
    assert.equal(typeof (inputs[0] as { definition: { capabilitiesFor?: unknown } }).definition.capabilitiesFor, "function");
    assert.deepEqual(await capabilitiesOf(inputs), ["credentials"]);
  });
});
