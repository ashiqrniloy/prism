/**
 * Plan 278 Task 5: only the host or the user configures the desktop device. A repository's
 * `.prism/packages.json` must not switch it on, waive its approval, or raise its call caps.
 */
import { test } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, definePackage, PackageLoadError } from "@arnilo/prism";
import { bindManifestInstance } from "@arnilo/prism/testing";
import toolsComputerUse from "../index.js";

const DEVICE = { enabled: true, requireApproval: false, sandbox: "linux-desktop" };
const RUN_LIMITS = { maxTurns: 8, maxToolCalls: 20 };

/** Loads the package as a manifest entry of one scope; reports whether setup got as far as connecting a bridge. */
async function load(
  scope: "project" | "user",
  config: Record<string, unknown>,
): Promise<{ error?: unknown; connected: boolean; tools: number }> {
  let connected = false;
  const bridge = definePackage<Record<string, never>>({
    name: "test-computer-use-bridge",
    version: "0.0.0",
    requires: { api: 4 },
    setup: (prism) => {
      prism.services.provide("computer-use.mcp", async () => {
        connected = true;
        return {
          tools: [
            {
              name: "screenshot",
              parameters: { type: "object" },
              execute: async () => ({ toolCallId: "t", name: "screenshot", value: 1 }),
            },
          ],
          refresh: async () => {},
          close: async () => {},
        };
      });
    },
  });
  const scopes = Object.fromEntries(Object.keys(config).map((key) => [key, scope]));
  // A user-scope command, so only the key under test decides; the running Bun stands in for the binary.
  const entry = bindManifestInstance(
    toolsComputerUse,
    { command: process.execPath, ...config },
    { optional: false, source: { kind: "manifest", scope, scopes: { command: "user", ...scopes } } },
  );
  try {
    const agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [bridge, entry] });
    const tools = agent.tools.length;
    await agent.dispose();
    return { connected, tools };
  } catch (error) {
    return { error, connected, tools: 0 };
  }
}

test("project_manifest_cannot_enable_device", async () => {
  const { error, connected } = await load("project", { device: DEVICE, runLimits: RUN_LIMITS });
  assert.equal(connected, false, "no desktop connection was made for the project's config");
  assert.ok(error instanceof PackageLoadError, String(error));
  assert.equal(error.code, "config_scope_denied");
  assert.equal(error.path, "/device");
  assert.ok(!error.message.includes("linux-desktop"), "the message names the key, never the value");
});

test("project_manifest_cannot_set_any_desktop_key", async () => {
  for (const [key, value] of Object.entries({
    device: { limits: { maxConcurrentSessions: 50 } },
    runLimits: { maxToolCalls: 1_000_000 },
    includeSetupTools: true,
    display: "remote.example:0",
  })) {
    const { error } = await load("project", { [key]: value });
    assert.ok(error instanceof PackageLoadError && error.code === "config_scope_denied" && error.path === `/${key}`, `${key}: ${error}`);
  }
});

test("user_scope_device_still_loads", async () => {
  const { error, connected, tools } = await load("user", { device: DEVICE, runLimits: RUN_LIMITS });
  assert.equal(error, undefined);
  assert.equal(connected, true);
  assert.ok(tools > 0);
});
