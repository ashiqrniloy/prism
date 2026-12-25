import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkConfigKeys } from "./config-keys-read.mjs";

const PACKAGE = "@arnilo/prism-fixture/check";
const unreadKey = { package: PACKAGE, key: "nested.unused" };

async function checkFixture(allowList) {
  const root = mkdtempSync(join(tmpdir(), "prism-config-keys-"));
  const files = {
    "scripts/bundles.json": JSON.stringify({
      bundles: [{ name: "@arnilo/prism-fixture", dir: "bundle", subpaths: [{ path: "./check", dir: "check" }] }],
    }),
    "bundle/package.json": JSON.stringify({ name: "@arnilo/prism-fixture", exports: { "./check": "./check/src/index.ts" } }),
    "bundle/check/src/index.ts": `
      const definition = () => { throw new Error("do not invoke the factory"); };
      Object.defineProperty(definition, "name", { value: ${JSON.stringify(PACKAGE)} });
      export default Object.assign(definition, { config: {
        "properties": {
          nested: { required: ["unused"], properties: { unused: {}, bracket: {}, destructured: {}, dot: {} } },
        },
      } });
      export function setup(config) {
        const { destructured: renamed } = config.nested;
        // config.nested.unused
        return [config.nested["bracket"], config.nested.dot, renamed, config.nested.unusedSuffix];
      }
    `,
    "bundle/check/src/index.test.ts": "void config.nested.unused;",
  };
  try {
    for (const [path, source] of Object.entries(files)) {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, source);
    }
    return await checkConfigKeys({ root, allowList });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("config_keys_read_gate", async () => {
  const result = await checkConfigKeys();
  assert.deepEqual(result.unread, []);
  assert.deepEqual(result.stale, [], "remove the listed config-key exceptions");
});

test("unread_key_fails", async () => {
  const result = await checkFixture([]);
  assert.equal(result.keys, 5);
  assert.deepEqual(result.unread, [unreadKey]);
});

test("allow_list_entry_for_read_key_fails", async () => {
  const stale = { package: PACKAGE, key: "nested.dot", finding: "fixture", plan: 267 };
  const result = await checkFixture([{ ...unreadKey, finding: "fixture", plan: 267 }, stale]);
  assert.deepEqual(result.unread, []);
  assert.deepEqual(result.stale, [stale]);
});
