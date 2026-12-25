import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockProvider } from "@arnilo/prism/testing";
import { codingSandboxConfig, createCodingWorker } from "../host/coding.js";
import { type HostConfig, loadHostConfig } from "../host/config.js";
import { HostStartError } from "../host/start.js";

const MOCK = "mock/m";
const CODING = "@arnilo/prism-tools/coding";

function config(root: string, extra: Partial<HostConfig> = {}): HostConfig {
  return {
    models: { orchestrator: MOCK, coding: MOCK, research: MOCK },
    storePath: join(root, "sessions.db"),
    workspace: join(root, "workspace"),
    approval: "auto",
    web: { backend: "obscura" },
    ...extra,
  };
}

function withRoot<T>(body: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "prism-agent-sandbox-"));
  mkdirSync(join(root, "workspace"));
  return body(root).finally(() => rmSync(root, { recursive: true, force: true }));
}

test("auto_without_sandbox_is_refused", async () => {
  await withRoot(async (root) => {
    await assert.rejects(
      createCodingWorker(config(root), { packages: [mockProvider([])] }),
      (error: unknown) =>
        error instanceof HostStartError &&
        error.message === 'approval "auto" runs every tool without a prompt; set sandbox, or set allowUnsandboxedAuto: true to accept that',
    );
    // `sandbox: "none"` spelled out is the same choice; any other approval mode is not affected.
    assert.throws(() => codingSandboxConfig(config(root, { sandbox: "none" })), HostStartError);
    assert.deepEqual(codingSandboxConfig(config(root, { approval: "edits" })), {});
  });
});

test("auto_with_acknowledgement_starts", async () => {
  await withRoot(async (root) => {
    const agent = await createCodingWorker(config(root, { allowUnsandboxedAuto: true }), { packages: [mockProvider([])] });
    try {
      const coding = agent.inspect().packages.find((entry) => entry.name === CODING);
      assert.equal(coding?.status, "loaded");
      const packageConfig = coding?.config as { sandbox?: string } | undefined;
      assert.equal(packageConfig?.sandbox ?? "none", "none");
    } finally {
      await agent.dispose();
    }
  });
});

test("sandbox_reaches_tools_coding_config", async () => {
  await withRoot(async (root) => {
    const e2b = { apiKey: "env:PRISM_AGENT_TEST_E2B_KEY_UNSET", template: "base" };
    assert.deepEqual(codingSandboxConfig(config(root, { sandbox: "e2b", e2b })), { sandbox: "e2b", e2b });
    assert.deepEqual(codingSandboxConfig(config(root, { sandbox: "native" })), { sandbox: "native" });
    // The key ref is unset, so the package fails closed (no shell) at setup; the config still reaches it.
    const agent = await createCodingWorker(config(root, { sandbox: "e2b", e2b }), { packages: [mockProvider([])] });
    try {
      const coding = agent.inspect().packages.find((entry) => entry.name === CODING);
      const packageConfig = coding?.config as { sandbox?: string; e2b?: { template?: string } };
      assert.equal(packageConfig.sandbox, "e2b");
      assert.equal(packageConfig.e2b?.template, "base");
    } finally {
      await agent.dispose();
    }
  });
});

test("sandbox_fields_load_from_the_config_file", async () => {
  await withRoot(async (root) => {
    const write = (extra: Record<string, unknown>) => {
      const path = join(root, "prism-agent.json");
      writeFileSync(
        path,
        JSON.stringify({
          models: { orchestrator: MOCK, coding: MOCK, research: MOCK },
          storePath: "sessions.db",
          workspace: "workspace",
          approval: "auto",
          web: { backend: "obscura" },
          ...extra,
        }),
      );
      return path;
    };
    const loaded = await loadHostConfig(write({ sandbox: "e2b", e2b: { apiKey: "env:E2B_API_KEY" }, allowUnsandboxedAuto: false }));
    assert.equal(loaded.sandbox, "e2b");
    assert.deepEqual(loaded.e2b, { apiKey: "env:E2B_API_KEY" });
    await assert.rejects(() => loadHostConfig(write({ sandbox: "docker" })), /sandbox "docker" needs a host-built runner/);
    await assert.rejects(() => loadHostConfig(write({ sandbox: "chroot" })), /sandbox must be none, local, native, docker, or e2b/);
    await assert.rejects(() => loadHostConfig(write({ allowUnsandboxedAuto: "yes" })), /allowUnsandboxedAuto must be a boolean/);
    await assert.rejects(() => loadHostConfig(write({ e2b: { apiKey: "env:K", region: "x" } })), /e2b has unknown key region/);
  });
});
