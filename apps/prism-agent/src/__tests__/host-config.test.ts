import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { HostConfigError, writeHostConfigSchema } from "@arnilo/prism-hosts/kit";
import { toolsWebConfigSchema } from "@arnilo/prism-tools/web";
import { hostConfigDefinition, WEB_BACKENDS } from "../host/config-schema.js";
import type { HostConfig } from "../host/index.js";
import { HostStartError, loadHostConfig } from "../host/index.js";
import { createResearchWorker } from "../host/research.js";

const MODEL = { provider: "mock", model: "m", limits: { contextWindow: 64_000, maxOutputTokens: 0 } };
const KEY_ENV = "PRISM_TEST_HOST_BRAVE_KEY";
const BIN = fileURLToPath(new URL("../../bin/prism-agent.ts", import.meta.url));

afterEach(() => {
  delete process.env[KEY_ENV];
});

function configFile(web: Record<string, unknown>, workspaceField?: string) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "prism-agent-config-"));
  const path = join(root, "prism-agent.json");
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  writeFileSync(
    path,
    JSON.stringify({
      models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
      storePath: join(root, "sessions.db"),
      workspace: workspaceField ?? workspace,
      approval: "ask",
      web,
    }),
  );
  return { path, root, workspace };
}

function cli(cwd: string, args: readonly string[]) {
  const result = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, PRISM_AGENT_MOCK: "text" },
  });
  if (result.error) throw result.error;
  return result;
}

test("host_config_inside_workspace_is_refused", () => {
  const { path, root, workspace } = configFile({ backend: "obscura" }, ".");
  const inside = join(workspace, "prism-agent.json");
  try {
    renameSync(path, inside);
    for (const args of [["run", "hello"], ["resume", "--session", "s"], ["recover"], ["schedule"], ["acp"]]) {
      const result = cli(workspace, args);
      assert.equal(result.status, 2, result.stderr);
      assert.equal(result.stdout.trim(), '{"type":"prism-agent.exit","code":2}');
      assert.equal(
        result.stderr.trim(),
        `prism-agent config ${inside} is inside the workspace ${workspace}; the agent can write it. Keep the host config outside the workspace.`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 90_000);

test("host_config_beside_workspace_starts", () => {
  const { root } = configFile({ backend: "obscura" });
  try {
    const result = cli(root, ["run", "hello"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim().split("\n").at(-1), '{"type":"prism-agent.exit","code":0}');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("linked_config_into_workspace_is_refused", () => {
  const { path, root, workspace } = configFile({ backend: "obscura" });
  try {
    const inside = join(workspace, process.platform === "win32" ? "..settings.json" : "..host\\settings.json");
    renameSync(path, inside);
    symlinkSync(inside, path);
    for (const config of ["prism-agent.json", inside]) {
      const result = cli(root, ["run", "--config", config, "hello"]);
      assert.equal(result.status, 2, result.stderr);
      assert.equal(result.stdout.trim(), '{"type":"prism-agent.exit","code":2}');
      assert.match(result.stderr, /is inside the workspace/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("host_config_accepts_web_fetch_egress_cache", async () => {
  const egress = {
    allow: ["*.mozilla.org", "bun.sh"],
    block: ["ads.example.com"],
    denyCidrs: ["93.184.216.0/24"],
    proxies: { byTenant: { acme: { url: "http://acme-egress.test:3128", auth: "env:ACME_PROXY" } } },
  };
  const { path, root } = configFile({
    backend: "brave",
    apiKey: `env:${KEY_ENV}`,
    searxngOrigin: "https://search.example.org",
    fetch: { backend: "native" },
    egress,
    cache: { ttlSeconds: 900, maxEntries: 16, maxBytes: 1048576 },
  });
  try {
    assert.deepEqual((await loadHostConfig(path)).web, {
      backend: "brave",
      apiKey: `env:${KEY_ENV}`,
      searxngOrigin: "https://search.example.org",
      fetch: { backend: "native" },
      egress,
      cache: { ttlSeconds: 900, maxEntries: 16, maxBytes: 1048576 },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("host_config_rejects_unknown_web_keys", async () => {
  for (const web of [
    { backend: "brave", fetch: { backend: "native", prompt: {} } },
    { backend: "brave", egress: { allow: ["a.test"], deny: ["b.test"] } },
    // Replaced by `egress`.
    { backend: "brave", domains: { allow: ["a.test"] } },
    { backend: "brave", cache: { ttlSeconds: 60, ttl: 60 } },
  ]) {
    const { path, root } = configFile(web);
    try {
      await assert.rejects(() => loadHostConfig(path), /unknown key/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  const { path, root } = configFile({ backend: "brave", fetch: { backend: "bogus" } });
  try {
    await assert.rejects(() => loadHostConfig(path), /fetch\.backend must be native, firecrawl, or off/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("research_worker_applies_web_egress", async () => {
  process.env[KEY_ENV] = "brave-canary";
  const root = mkdtempSync(join(tmpdir(), "prism-agent-egress-"));
  const received = new Map<string, unknown>();
  const worker = async (egress: HostConfig["web"]["egress"]) => {
    const agent = await createResearchWorker({
      models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
      storePath: join(root, "sessions.db"),
      workspace: join(root, "workspace"),
      approval: "ask",
      web: { backend: "brave", apiKey: `env:${KEY_ENV}`, ...(egress === undefined ? {} : { egress }) },
    });
    try {
      for (const { name, config } of agent.inspect().packages) received.set(name, (config as { egress?: unknown } | undefined)?.egress);
      return agent.tools.find((tool) => tool.name === "web_search")?.description ?? "";
    } finally {
      await agent.dispose();
    }
  };
  try {
    assert.match(await worker({ allow: ["bun.sh"] }), /limited to host-approved domains/u);
    for (const name of ["web", "browser"]) assert.deepEqual(received.get(`@arnilo/prism-tools/${name}`), { allow: ["bun.sh"] }, name);
    assert.doesNotMatch(await worker(undefined), /limited to host-approved domains/u);
    await assert.rejects(worker({ denyCidrs: ["10.0.0.0"] }), /egress\.denyCidrs\[0\]/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("research_worker_registers_web_fetch_with_search_backend", async () => {
  process.env[KEY_ENV] = "brave-canary";
  const root = mkdtempSync(join(tmpdir(), "prism-agent-web-"));
  const config: HostConfig = {
    models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
    storePath: join(root, "sessions.db"),
    workspace: join(root, "workspace"),
    approval: "ask",
    web: { backend: "brave", apiKey: `env:${KEY_ENV}`, fetch: { backend: "native" } },
  };
  try {
    const agent = await createResearchWorker(config);
    try {
      const names = agent.tools.map((tool) => tool.name);
      assert.ok(names.includes("web_search"), "the search backend stays registered");
      assert.ok(names.includes("web_fetch"), "the worker can read what it finds");
      assert.equal(names.includes("obscura_fetch"), false, "native Obscura tools stay off in the host");
      const notes = agent.inspect().statusNotes.filter((entry) => entry.level === "warn" && entry.package === "@arnilo/prism-tools/web");
      assert.deepEqual(notes, [], "a resolved key and a keyless fetch need no note");
    } finally {
      await agent.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("host_config_keeps_model_compat_and_cache", async () => {
  // Command Code picks its wire from compat.route and places cache_control only when cache.kind says so; a host
  // that dropped them ran those models on the default wire with no prompt cache (plan 215 Task 24 finding).
  const root = mkdtempSync(join(tmpdir(), "prism-agent-config-"));
  try {
    const path = join(root, "prism-agent.json");
    const model = {
      provider: "commandcode",
      model: "claude-haiku-5-5",
      limits: { contextWindow: 64_000, maxOutputTokens: 0 },
      compat: { route: "anthropic" },
      cache: { kind: "cache_control", longRetention: false, maxBreakpoints: 4 },
      capabilities: { reasoning: true },
    };
    writeFileSync(
      path,
      JSON.stringify({
        models: { orchestrator: model, coding: model, research: model },
        storePath: join(root, "sessions.db"),
        workspace: join(root, "workspace"),
        approval: "ask",
        web: { backend: "brave", apiKey: `env:${KEY_ENV}` },
      }),
    );
    const config = await loadHostConfig(path);
    assert.deepEqual(config.models.coding, model);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("native_web_backend_is_accepted", async () => {
  const { path, root } = configFile({ backend: "native" });
  try {
    assert.equal((await loadHostConfig(path)).web.backend, "native");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("web_backends_follow_the_tools_web_schema", async () => {
  assert.deepEqual(WEB_BACKENDS, toolsWebConfigSchema.properties?.backend?.enum);
  const { path, root } = configFile({ backend: "bogus" });
  try {
    await assert.rejects(() => loadHostConfig(path), new RegExp(`web\\.backend must be ${WEB_BACKENDS.slice(0, -1).join(", ")}, or kagi`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("relative_paths_resolve_against_the_config_file", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "prism-agent-config-"));
  const other = mkdtempSync(join(realpathSync(tmpdir()), "prism-agent-cwd-"));
  const before = process.cwd();
  try {
    const path = join(root, "cfg.json");
    writeFileSync(
      path,
      JSON.stringify({
        $schema: "./prism-agent.schema.json",
        models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
        storePath: "s.db",
        workspace: "../repo",
        approval: "ask",
        web: { backend: "obscura", obscuraBinary: "bin/obscura" },
        external: { binary: "claude", profilesRoot: "profiles" },
      }),
    );
    process.chdir(other);
    const config = await loadHostConfig(relative(other, path));
    assert.equal(config.storePath, join(root, "s.db"));
    assert.equal(config.workspace, join(root, "..", "repo"));
    assert.equal(config.web.obscuraBinary, join(root, "bin", "obscura"));
    assert.equal(config.external?.binary, "claude", "a bare binary name stays a PATH lookup");
    assert.equal(config.external?.profilesRoot, join(root, "profiles"));
    assert.equal("$schema" in config, false, "the editor hint is dropped");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), storePath: "/abs/s.db" }));
    assert.equal((await loadHostConfig(path)).storePath, "/abs/s.db", "absolute paths are unchanged");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), storePath: ":memory:" }));
    assert.equal((await loadHostConfig(path)).storePath, ":memory:", ":memory: stays unchanged");
  } finally {
    process.chdir(before);
    rmSync(root, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test("unknown_key_is_refused", async () => {
  const { path, root } = configFile({ backend: "obscura" });
  try {
    const base = JSON.parse(readFileSync(path, "utf8"));
    for (const [extra, message] of [
      [{ aproval: "auto" }, "prism-agent config has unknown key aproval"],
      [{ hooks: { allowCommand: {} } }, "prism-agent config hooks has unknown key allowCommand"],
      [{ models: { ...base.models, writer: MODEL } }, "prism-agent config models has unknown key writer"],
      [{ approval: "yolo" }, "prism-agent config approval must be deny, ask, edits, or auto"],
      [{ storePath: undefined }, "prism-agent config needs storePath"],
      [{ gate: { command: [] } }, "prism-agent config gate.command must be a non-empty argv"],
      [{ models: { ...base.models, coding: 3 } }, "prism-agent config models.coding must be a model ref"],
      [{ ontologyModel: "mock/m" }, "prism-agent config ontologyModel needs ontology: true"],
    ] as const) {
      writeFileSync(path, JSON.stringify({ ...base, ...extra }));
      await assert.rejects(
        () => loadHostConfig(path),
        (error: unknown) => {
          assert.ok(error instanceof HostStartError);
          assert.equal(error.message, message);
          if (message !== "prism-agent config ontologyModel needs ontology: true") {
            assert.ok(error.cause instanceof HostConfigError);
            assert.equal(error.cause.code, "ERR_PRISM_HOST_CONFIG");
          }
          return true;
        },
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("schema_file_is_current", async () => {
  const file = fileURLToPath(new URL("../../prism-agent.schema.json", import.meta.url));
  const root = mkdtempSync(join(tmpdir(), "prism-agent-schema-test-"));
  try {
    const generated = join(root, "prism-agent.schema.json");
    await writeHostConfigSchema(hostConfigDefinition, generated);
    assert.equal(readFileSync(file, "utf8"), readFileSync(generated, "utf8"), "run bun apps/prism-agent/scripts/write-config-schema.ts");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
