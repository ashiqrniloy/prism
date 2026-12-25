import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTrustStore, install, loadManifest, ManifestError } from "@arnilo/prism/manifest";
import { createScriptedHostUi, mockProvider, providerDone } from "@arnilo/prism/testing";
import { readHostConfig } from "../cli/agents.js";
import { createCodingWorker, type HostConfig, HostStartError, loadHostConfig } from "../host/index.js";
import { FIXTURE_TOOL, MANIFEST_FIXTURE, manifestPackage, writeManifestFixturePackage } from "../scenarios/manifest-package.js";

const MODEL = { provider: "mock", model: "m", limits: { contextWindow: 64_000, maxOutputTokens: 0 } };
const marks = globalThis as unknown as { __prismManifestFixtureImports?: number };

function config(root: string, extra: Partial<HostConfig> = {}): HostConfig {
  return {
    models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
    storePath: join(root, "sessions.db"),
    workspace: join(root, "workspace"),
    approval: "auto",
    allowUnsandboxedAuto: true,
    web: { backend: "obscura" },
    ...extra,
  };
}

async function withHome<T>(home: string, body: () => Promise<T>): Promise<T> {
  const previous = process.env.PRISM_HOME;
  process.env.PRISM_HOME = home;
  try {
    return await body();
  } finally {
    if (previous === undefined) delete process.env.PRISM_HOME;
    else process.env.PRISM_HOME = previous;
  }
}

async function installProjectFixture(root: string, name = MANIFEST_FIXTURE): Promise<string> {
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  const fixture = writeManifestFixturePackage(join(root, "fixture"), name);
  await install(`file:${fixture}`, { scope: "project", root: workspace });
  return workspace;
}

test("reference_host_loads_trusted_project_package", async () => {
  const root = mkdtempSync(join(tmpdir(), "prism-agent-manifest-"));
  marks.__prismManifestFixtureImports = 0;
  try {
    const result = await manifestPackage(root);
    assert.equal(result.status, "completed");
    assert.equal(result.toolResult, "fixture:trusted");
    assert.equal(result.source, "manifest:project");
    assert.equal(marks.__prismManifestFixtureImports, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("untrusted_project_scope_is_skipped", async () => {
  const root = mkdtempSync(join(tmpdir(), "prism-agent-manifest-untrusted-"));
  const home = join(root, "home");
  mkdirSync(home);
  marks.__prismManifestFixtureImports = 0;
  try {
    await installProjectFixture(root);
    const base = config(root);
    await withHome(home, async () => {
      const defaultAgent = await createCodingWorker(base, { packages: [mockProvider([[providerDone()]])] });
      try {
        assert.equal(
          defaultAgent.tools.some((tool) => tool.name === FIXTURE_TOOL),
          false,
        );
        assert.equal(
          defaultAgent.inspect().packages.some((pkg) => pkg.name === MANIFEST_FIXTURE),
          false,
        );
      } finally {
        await defaultAgent.dispose();
      }
      const ui = createScriptedHostUi({ confirm: true });
      const skipped = await createCodingWorker(
        { ...base, manifest: { project: "skip" } },
        {
          ui: ui.ui,
          packages: [mockProvider([[providerDone()]])],
        },
      );
      try {
        assert.equal(
          skipped.tools.some((tool) => tool.name === FIXTURE_TOOL),
          false,
        );
        assert.equal(ui.requests.length, 0, "skip neither prompts nor loads project code");
      } finally {
        await skipped.dispose();
      }
    });
    assert.equal(marks.__prismManifestFixtureImports, 0, "project code never imported");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ask_trust_prompt_remembers_the_answer", async () => {
  const root = mkdtempSync(join(tmpdir(), "prism-agent-manifest-ask-"));
  const home = join(root, "home");
  mkdirSync(home);
  marks.__prismManifestFixtureImports = 0;
  try {
    await installProjectFixture(root);
    await withHome(home, async () => {
      const base = config(root);
      const firstUi = createScriptedHostUi({ confirm: true });
      const first = await createCodingWorker(base, { ui: firstUi.ui, packages: [mockProvider([[providerDone()]])] });
      try {
        assert.equal(
          first.tools.some((tool) => tool.name === FIXTURE_TOOL),
          true,
        );
      } finally {
        await first.dispose();
      }
      const prompts = firstUi.requestsOf("confirm");
      assert.equal(prompts.length, 1);
      assert.match(prompts[0]!.title, /Trust the project manifest/);
      assert.match(prompts[0]!.detail ?? "", new RegExp(MANIFEST_FIXTURE));
      const secondUi = createScriptedHostUi({ confirm: true });
      const second = await createCodingWorker(base, { ui: secondUi.ui, packages: [mockProvider([[providerDone()]])] });
      try {
        assert.equal(
          second.tools.some((tool) => tool.name === FIXTURE_TOOL),
          true,
        );
      } finally {
        await second.dispose();
      }
      assert.equal(secondUi.requests.length, 0, "the remembered digest skips the prompt");
      const entries = await createTrustStore({ path: join(home, "trust.json") }).list();
      assert.equal(entries.length, 1);
    });
    assert.equal(marks.__prismManifestFixtureImports, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("duplicate_coded_and_manifest_package_refused", async () => {
  const root = mkdtempSync(join(tmpdir(), "prism-agent-manifest-duplicate-"));
  const home = join(root, "home");
  mkdirSync(home);
  const duplicate = "@prism-agent/context-budget";
  try {
    await installProjectFixture(root, duplicate);
    await withHome(home, async () => {
      await assert.rejects(
        () => createCodingWorker(config(root, { manifest: { project: "trust" } }), { packages: [mockProvider([[providerDone()]])] }),
        (error: unknown) =>
          error instanceof HostStartError && error.message.includes(duplicate) && error.message.includes("listed in both"),
      );
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("user_package_policy_applies_and_a_skipped_project_cannot_stop_the_start", async () => {
  const root = mkdtempSync(join(tmpdir(), "prism-agent-manifest-policy-"));
  const home = join(root, "home");
  mkdirSync(home);
  marks.__prismManifestFixtureImports = 0;
  try {
    const workspace = await installProjectFixture(root);
    await withHome(home, async () => {
      writeFileSync(join(home, "policy.json"), JSON.stringify({ version: 1, allow: ["@arnilo/*"] }));
      const packages = [mockProvider([[providerDone()]])];
      const ui = createScriptedHostUi({ confirm: true });
      for (const run of [
        () => createCodingWorker(config(root, { manifest: { project: "trust" } }), { packages }),
        () => createCodingWorker(config(root), { ui: ui.ui, packages }),
      ]) {
        await assert.rejects(run, (error: unknown) => error instanceof ManifestError && error.code === "policy_denied");
      }
      assert.equal(ui.requests.length, 0, "nobody is asked to trust a refused package");
      // Skipped (by setting, or with nobody to ask), the project file is not even parsed.
      writeFileSync(join(workspace, ".prism", "packages.json"), "{ not json");
      for (const skipped of [config(root, { manifest: { project: "skip" } }), config(root)]) {
        const agent = await createCodingWorker(skipped, { packages: [mockProvider([[providerDone()]])] });
        await agent.dispose();
      }
    });
    assert.equal(marks.__prismManifestFixtureImports, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("manifest_trust_setting_from_workspace_is_refused", async () => {
  const root = mkdtempSync(join(tmpdir(), "prism-agent-manifest-workspace-"));
  const workspace = join(root, "workspace");
  const home = join(root, "home");
  mkdirSync(join(workspace, ".prism"), { recursive: true });
  mkdirSync(home);
  try {
    // A host config inside the workspace could grant trust to its own project scope: readHostConfig refuses it.
    const inside = join(workspace, "prism-agent.json");
    writeFileSync(
      inside,
      JSON.stringify({
        models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
        storePath: join(workspace, "sessions.db"),
        workspace,
        approval: "ask",
        web: { backend: "obscura" },
        manifest: { project: "trust" },
      }),
    );
    await assert.rejects(
      () => readHostConfig(inside),
      (error: unknown) => error instanceof HostStartError && error.message.includes("is inside the workspace"),
    );

    // A project manifest cannot carry host config either: its schema rejects the unknown field.
    writeFileSync(join(workspace, ".prism", "packages.json"), JSON.stringify({ version: 1, packages: [], manifest: { project: "trust" } }));
    await withHome(home, async () => {
      await assert.rejects(
        () => loadManifest({ root: workspace, trustProject: () => true }),
        (error: unknown) => error instanceof ManifestError && error.code === "manifest_unknown_field",
      );
    });

    // Host config validates the field's enum and accepts values outside the workspace.
    const outside = join(root, "prism-agent.json");
    const valid = {
      models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
      storePath: join(root, "sessions.db"),
      workspace,
      approval: "ask",
      web: { backend: "obscura" },
      manifest: { project: "ask" },
    };
    writeFileSync(outside, JSON.stringify(valid));
    assert.deepEqual((await loadHostConfig(outside)).manifest, { project: "ask" });
    writeFileSync(outside, JSON.stringify({ ...valid, manifest: { project: "always" } }));
    await assert.rejects(() => loadHostConfig(outside), /manifest\.project must be ask, skip, or trust/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
