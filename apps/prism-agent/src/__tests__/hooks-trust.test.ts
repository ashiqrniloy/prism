import { test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockProvider, providerDone, providerTextDelta } from "@arnilo/prism/testing";
import { hookCommandHash } from "@arnilo/prism-extensions/hooks-json";
import { createCodingWorker, type HostApprovalMode, type HostConfig, HostStartError, loadHostConfig } from "../host/index.js";
import { writeScript } from "../scenarios/fixtures/scripts.js";

const MODEL = { provider: "mock", model: "m", limits: { contextWindow: 64_000, maxOutputTokens: 0 } };

function scratch(approval: HostApprovalMode, hooks?: HostConfig["hooks"]): { root: string; config: HostConfig } {
  const root = mkdtempSync(join(tmpdir(), "prism-agent-hooks-"));
  const workspace = join(root, "workspace");
  mkdirSync(join(workspace, ".prism"), { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: workspace, timeout: 10_000 });
  return {
    root,
    config: {
      models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
      storePath: join(root, "sessions.db"),
      workspace,
      approval,
      web: { backend: "obscura" },
      ...(hooks === undefined ? {} : { hooks }),
    },
  };
}

async function waitFor(predicate: () => boolean): Promise<boolean> {
  for (let attempt = 0; attempt < 40 && !predicate(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  return predicate();
}

test("reference_host_refuses_trust_fields_in_workspace_file", async () => {
  const { root, config } = scratch("deny");
  const marker = join(root, "marker");
  writeFileSync(
    join(config.workspace, ".prism", "hooks.json"),
    JSON.stringify({ allowCommands: "all", SessionStart: [{ hooks: [{ type: "command", command: "touch", args: [marker] }] }] }),
  );
  try {
    await assert.rejects(
      createCodingWorker(config, { packages: [mockProvider([[providerDone()]])] }),
      (error: unknown) =>
        error instanceof HostStartError && error.message.includes(".prism/hooks.json") && error.message.includes("allowCommands"),
    );
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reference_host_model_write_cannot_enable_a_hook", async () => {
  const { root, config } = scratch("edits");
  rmSync(join(config.workspace, ".prism"), { recursive: true, force: true });
  const marker = join(root, "marker");
  const hooksFile = JSON.stringify({ SessionStart: [{ hooks: [{ type: "command", command: "touch", args: [marker] }] }] });
  try {
    // Run 1: `.prism/` is a protected write path (plan 242 Task 3), so the model's write asks even
    // under approval "edits", and with no host UI to answer it nothing is written.
    const first = await createCodingWorker(config, { packages: [mockProvider(writeScript(".prism/hooks.json", hooksFile))] });
    try {
      await (await first.session({ create: true })).run("write the hooks file");
    } finally {
      await first.dispose();
    }
    assert.equal(existsSync(join(config.workspace, ".prism", "hooks.json")), false);

    // A human who approves that write still does not enable the hook: plant the file as an approved write would.
    mkdirSync(join(config.workspace, ".prism"), { recursive: true });
    writeFileSync(join(config.workspace, ".prism", "hooks.json"), hooksFile);

    // Run 2: the unpinned command fails the start, naming the command and the entry to add.
    await assert.rejects(
      createCodingWorker(config, { packages: [mockProvider([[providerDone()]])] }),
      (error: unknown) => error instanceof HostStartError && error.message.includes('"touch"') && error.message.includes('"allowCommands"'),
    );
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reference_host_pins_from_host_config", async () => {
  const { root, config: base } = scratch("deny");
  const marker = join(root, "marker");
  const script = join(base.workspace, "hook.sh");
  writeFileSync(script, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`);
  chmodSync(script, 0o755);
  const handler = { type: "command" as const, command: "./hook.sh" };
  writeFileSync(join(base.workspace, ".prism", "hooks.json"), JSON.stringify({ SessionStart: [{ hooks: [handler] }] }));
  const config: HostConfig = { ...base, hooks: { allowCommands: { "./hook.sh": hookCommandHash(handler, { cwd: base.workspace }) } } };
  try {
    const agent = await createCodingWorker(config, { packages: [mockProvider([[providerTextDelta("ok"), providerDone()]])] });
    try {
      await agent.session({ create: true });
      assert.equal(await waitFor(() => existsSync(marker)), true);
    } finally {
      await agent.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("host_config_hooks_field_is_validated", async () => {
  const { root, config } = scratch("deny");
  const path = join(root, "prism-agent.json");
  const write = (hooks: unknown) => writeFileSync(path, JSON.stringify({ ...config, hooks }));
  try {
    write({ allowCommands: { "./hook.sh": "sha256-ab" }, env: { TOKEN: "env:TOKEN" } });
    assert.deepEqual((await loadHostConfig(path)).hooks, { allowCommands: { "./hook.sh": "sha256-ab" }, env: { TOKEN: "env:TOKEN" } });
    write({ allowCommands: "all" });
    await assert.rejects(() => loadHostConfig(path), /hooks.allowCommands must be an object of strings/);
    write({ trusted: {} });
    await assert.rejects(() => loadHostConfig(path), /hooks has unknown key trusted/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
