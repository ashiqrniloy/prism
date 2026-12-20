/**
 * Plan 253 Task 9: config keys a package schema marks `x-prism-authority` come only from host, code, or user
 * scope. The project manifest layer setting one fails `config_scope_denied`, at load and at `prism config`.
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent } from "../agent-session/create-agent.js";
import { configure, install, ManifestError, scopeDirs } from "../manifest/index.js";
import { resolvePackageConfig } from "../packages/config.js";
import { bindManifestInstance, definePackage } from "../packages/define.js";
import { PackageLoadError } from "../packages/errors.js";
import type { JsonSchema } from "../packages/schema.js";

const SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    roots: { type: "array", items: { type: "string" }, default: [], "x-prism-authority": true },
    guard: {
      type: "object",
      properties: { mode: { type: "string" }, extra: { type: "string" } },
      "x-prism-authority": true,
      examples: [{}],
    },
    label: { type: "string" },
  },
};
const DEFINITION = { name: "@acme/authority", config: SCHEMA };

function denied(run: () => unknown, path: string): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof PackageLoadError, String(error));
    assert.equal(error.code, "config_scope_denied");
    assert.equal(error.path, path);
    assert.ok(!error.message.includes("/outside"), "the message names the key, never the value");
    return true;
  });
}

async function tmp(label: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `prism-authority-${label}-`));
}

/** An installable package with one authority key; `setup` throws, so `configure` proves it never ran. */
async function authorityPackage(): Promise<string> {
  const dir = await tmp("pkg");
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ name: "@acme/authority", version: "1.0.0", type: "module", exports: { ".": "./src/index.ts" } }),
  );
  await writeFile(
    join(dir, "src", "index.ts"),
    `export default { name: "@acme/authority", version: "1.0.0", capabilities: [],
  config: { type: "object", properties: { roots: { type: "array", items: { type: "string" }, "x-prism-authority": true }, label: { type: "string" } } },
  setup() { throw new Error("setup must not run"); } };\n`,
  );
  return dir;
}

describe("x-prism-authority", () => {
  it("project_scope_authority_key_is_refused", async () => {
    denied(() => resolvePackageConfig(DEFINITION, { manifest: { roots: ["/outside"] }, manifestScopes: { roots: "project" } }), "/roots");
    // No per-key scope falls back to the layer scope, whose default is project: fail closed.
    denied(() => resolvePackageConfig(DEFINITION, { manifest: { roots: ["/outside"] } }), "/roots");
    // A non-authority key from the project still passes.
    assert.equal(resolvePackageConfig(DEFINITION, { manifest: { label: "x" }, manifestScopes: { label: "project" } }).config.label, "x");
    // Through the loader, before setup.
    let setupRan = false;
    const definition = definePackage<Record<string, unknown>>({
      name: "@acme/authority",
      version: "1.0.0",
      config: SCHEMA,
      setup() {
        setupRan = true;
      },
    });
    const instance = bindManifestInstance(
      definition,
      { roots: ["/outside"] },
      {
        optional: false,
        source: { kind: "manifest", scope: "project", scopes: { roots: "project" } },
      },
    );
    await assert.rejects(
      createAgent({ model: { provider: "probe", model: "probe" }, packages: [instance] }),
      (error: unknown) => error instanceof PackageLoadError && error.code === "config_scope_denied" && error.path === "/roots",
    );
    assert.equal(setupRan, false);
  });

  it("user_code_and_host_scope_authority_key_is_allowed", () => {
    const user = resolvePackageConfig(DEFINITION, { manifest: { roots: ["/a"] }, manifestScopes: { roots: "user" } });
    assert.deepEqual(user.config.roots, ["/a"]);
    assert.equal(user.sources.roots, "user");
    assert.deepEqual(resolvePackageConfig(DEFINITION, { manifest: { roots: ["/a"] }, manifestScope: "user" }).config.roots, ["/a"]);
    assert.equal(resolvePackageConfig(DEFINITION, { code: { roots: ["/c"] } }).sources.roots, "code");
    assert.equal(resolvePackageConfig(DEFINITION, { host: { roots: ["/h"] } }).sources.roots, "host");
    assert.equal(resolvePackageConfig(DEFINITION, {}).sources.roots, "default");
  });

  it("host_partial_object_does_not_launder_project_part", () => {
    // The host sets part of `guard` and wins the merge (source "host"); the project's part still fails.
    denied(
      () =>
        resolvePackageConfig(DEFINITION, {
          manifest: { guard: { extra: "project" } },
          host: { guard: { mode: "host" } },
          manifestScopes: { guard: "project" },
        }),
      "/guard",
    );
  });

  it("nested_authority_keyword_is_unsupported", () => {
    const nested: JsonSchema = {
      type: "object",
      properties: { outer: { type: "object", properties: { inner: { type: "string", "x-prism-authority": true } } } },
    };
    const unsupported = (error: unknown) => error instanceof PackageLoadError && error.code === "config_schema_unsupported";
    assert.throws(() => definePackage({ name: "@acme/nested", version: "1.0.0", config: nested, setup() {} }), unsupported);
    assert.throws(() => resolvePackageConfig({ name: "@acme/nested", config: nested }), unsupported);
    // A shared subschema marked at the top level must not pass where it is reused nested.
    const shared: JsonSchema = { type: "string", "x-prism-authority": true };
    const reused: JsonSchema = {
      type: "object",
      properties: { top: shared, list: { type: "array", items: shared } },
    };
    assert.throws(() => resolvePackageConfig({ name: "@acme/shared", config: reused }), unsupported);
    // Non-boolean, and on the root itself.
    assert.throws(
      () =>
        resolvePackageConfig({
          name: "@acme/bad",
          config: { type: "object", properties: { a: { type: "string", "x-prism-authority": "yes" as never } } },
        }),
      unsupported,
    );
    assert.throws(() => resolvePackageConfig({ name: "@acme/root", config: { type: "object", "x-prism-authority": true } }), unsupported);
  });

  it("prism_config_project_refuses_authority_key_before_writing", async () => {
    const home = await tmp("home");
    const root = await tmp("root");
    await install(`file:${await authorityPackage()}`, { scope: "user", home });
    await configure("@acme/authority", { label: "ok" }, { scope: "project", home, root });
    const projectPath = scopeDirs({ scope: "project", root }).manifestPath;
    const before = await readFile(projectPath, "utf8");
    let caught: unknown;
    try {
      await configure("@acme/authority", { roots: ["/outside"] }, { scope: "project", home, root });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof ManifestError, String(caught));
    assert.equal(caught.code, "config_scope_denied");
    assert.equal(caught.field, "/roots");
    assert.ok(caught.message.includes("--user"), caught.message);
    assert.ok(!caught.message.includes("/outside"));
    assert.equal(await readFile(projectPath, "utf8"), before, "the project manifest is not written");
  });

  it("prism_config_user_scope_authority_key_is_allowed", async () => {
    const home = await tmp("home");
    const root = await tmp("root");
    await install(`file:${await authorityPackage()}`, { scope: "user", home });
    await configure("@acme/authority", { roots: ["/srv"] }, { scope: "user", home, root });
    // A later project edit of another key keeps the user-scope authority value valid.
    await configure("@acme/authority", { label: "p" }, { scope: "project", home, root });
    const user = JSON.parse(await readFile(scopeDirs({ scope: "user", home }).manifestPath, "utf8"));
    assert.deepEqual(user.packages[0].config, { roots: ["/srv"] });
  });
});
