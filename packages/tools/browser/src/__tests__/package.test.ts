import { afterEach, describe, it, mock } from "bun:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, PackageLoadError, type PackageInstance } from "@arnilo/prism";
import {
  mockProvider,
  packageConformance,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism/testing";
import { approvalPackage } from "@arnilo/prism-extensions/approval";
import toolsBrowser from "../index.js";
import { createBrowserTools } from "../tools.js";
import { FakeBrowser, FakeDownload } from "./fake-playwright.js";
import { waitFor } from "./wait-for.js";

/** Launched fakes, so a test can assert the package closed the browser it opened. */
const launched: FakeBrowser[] = [];

mock.module("playwright-core", () => ({
  chromium: {
    launch: async () => {
      const browser = new FakeBrowser();
      launched.push(browser);
      return browser;
    },
  },
}));

afterEach(() => {
  launched.length = 0;
});

const EXPECTED_EFFECTS: Readonly<Record<string, readonly string[]>> = {
  browser_open: ["network"],
  browser_snapshot: ["network"],
  browser_act: ["network", "write"],
  browser_close: [],
  browser_evaluate: ["execute", "network"],
  browser_observe: ["network"],
};

function toolResults(entries: readonly { kind: string; message?: { content: readonly unknown[] } }[]) {
  return entries.flatMap((entry) =>
    entry.kind === "message" && entry.message
      ? (entry.message.content.filter(
          (block): block is { type: "tool_result"; error?: { code: string; message: string } } =>
            (block as { type: string }).type === "tool_result",
        ) as { type: "tool_result"; error?: { code: string; message: string } }[])
      : [],
  );
}

/** Runs browser_open then one navigate under `config` and returns the navigate result's error, if any. */
async function navigateWith(pkg: PackageInstance, url: string): Promise<{ code: string; message: string } | undefined> {
  const provider = mockProvider(
    [
      [providerToolCall(toolCallContent("c1", "browser_open", {})), providerDone()],
      [providerToolCall(toolCallContent("c2", "browser_act", { action: "navigate", url })), providerDone()],
      [providerTextDelta("ok"), providerDone()],
    ],
    { id: "mock" },
  );
  const agent = await createAgent({
    model: { provider: "mock", model: "m" },
    packages: [provider, approvalPackage({ mode: "auto" }), pkg],
  });
  try {
    const session = await agent.session({ id: "direct-egress", create: true });
    await session.run("navigate");
    const results = toolResults(await session.entries());
    await session.close();
    assert.equal(results.length, 2, "browser_open and navigate both returned");
    assert.equal(results[0]?.error, undefined, "browser_open succeeded");
    return results[1]?.error;
  } finally {
    await agent.dispose();
  }
}

describe("@arnilo/prism-tools/browser package", () => {
  it("tools_browser_package_conformance", async () => {
    const result = await packageConformance(toolsBrowser({ headless: true }));
    assert.deepEqual(
      result.checks.filter((check) => !check.ok),
      [],
    );
    assert.equal(result.ok, true);
  });

  it("tools_browser_registers_tools_with_effects", async () => {
    const agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsBrowser({ headless: true })] });
    try {
      assert.deepEqual(agent.tools.map((tool) => tool.name).sort(), Object.keys(EXPECTED_EFFECTS).sort());
      for (const tool of agent.tools) {
        assert.deepEqual(tool.effects, EXPECTED_EFFECTS[tool.name], `${tool.name} must declare its effects`);
        assert.equal(tool.package, "@arnilo/prism-tools/browser");
      }
    } finally {
      await agent.dispose();
    }
  });

  it("tools_browser_blocked_origin_denied_in_auto", async () => {
    const provider = mockProvider(
      [
        [providerToolCall(toolCallContent("c1", "browser_open", {})), providerDone()],
        [providerToolCall(toolCallContent("c2", "browser_act", { action: "navigate", url: "https://blocked.example/" })), providerDone()],
        [providerTextDelta("ok"), providerDone()],
      ],
      { id: "mock" },
    );
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [
        provider,
        approvalPackage({ mode: "auto" }),
        toolsBrowser({
          headless: true,
          allowOrigins: ["https://allowed.example"],
          containedProxy: { proxyEndpoint: "http://proxy.internal:8080", denyDirectEgress: true },
        }),
      ],
    });
    try {
      const session = await agent.session({ id: "blocked-origin", create: true });
      await session.run("navigate to the blocked origin");
      await session.close();
      const denied = toolResults(await session.entries()).find((block) => block.error !== undefined);
      assert.ok(denied, "blocked-origin navigation was not denied under approval auto");
      assert.match(denied.error?.message ?? "", /denied|blocked/i);
    } finally {
      await agent.dispose();
    }
  });

  it("session_closed_closes_the_context", async () => {
    const quarantine = await mkdtemp(join(tmpdir(), "prism-browser-session-dl-"));
    const provider = mockProvider(
      [
        [providerToolCall(toolCallContent("c1", "browser_open", {})), providerDone()],
        [providerTextDelta("ok"), providerDone()],
      ],
      { id: "mock" },
    );
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [
        provider,
        toolsBrowser({
          headless: true,
          quarantine,
          containedProxy: { proxyEndpoint: "http://proxy.internal:8080", denyDirectEgress: true },
        }),
      ],
    });
    try {
      const browser = launched[0]!;
      const session = await agent.session({ id: "close-context", create: true });
      await session.run("open the browser");
      const context = browser.contexts[0]!;
      await context.emitDownload(new FakeDownload("https://example.com/a.bin", "a.bin", Buffer.from("abc")));
      await waitFor(
        () => readdirSync(quarantine),
        (files) => files.length === 1,
        "download quarantined",
      );
      assert.equal(context.closed, false);
      // `session.closed` is an observe-only hook: session.close() does not wait for the browser to close.
      await session.close();
      await waitFor(
        () => context.closed,
        (closed) => closed,
        "session.close() to close the session's browser context",
      );
      await waitFor(
        () => readdirSync(quarantine),
        (files) => files.length === 0,
        "closing the session to delete quarantined downloads",
      );
    } finally {
      await agent.dispose();
      await rm(quarantine, { recursive: true, force: true });
    }
  });

  it("tools_browser_disposes_manager", async () => {
    const provider = mockProvider(
      [
        [providerToolCall(toolCallContent("c1", "browser_open", {})), providerDone()],
        [providerTextDelta("ok"), providerDone()],
      ],
      { id: "mock" },
    );
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [
        provider,
        toolsBrowser({ headless: true, containedProxy: { proxyEndpoint: "http://proxy.internal:8080", denyDirectEgress: true } }),
      ],
    });
    const browser = launched[0];
    assert.ok(browser, "the package launched a browser");
    try {
      const session = await agent.session({ id: "dispose-manager", create: true });
      await session.run("open the browser");
      const context = browser.contexts[0];
      assert.ok(context, "browser_open created a session context");
      assert.equal(context.closed, false);
      await agent.dispose();
      assert.equal(context.closed, true, "dispose closes the session context through the manager");
      assert.equal(browser.closeCount, 1, "dispose closes the browser the package launched");
    } finally {
      await agent.dispose();
    }
  });
  it("readme_example_denies_without_direct_egress", async () => {
    const error = await navigateWith(toolsBrowser({ headless: true, allowOrigins: ["https://example.com"] }), "https://example.com/");
    assert.ok(error, "the fail-closed default denies navigation without a proxy or directEgress");
    assert.match(error.message + JSON.stringify(error), /contained proxy attestation required|denied/i);
  });

  it("direct_egress_allows_an_allowed_origin", async () => {
    const error = await navigateWith(toolsBrowser({ directEgress: true, allowOrigins: ["https://example.com"] }), "https://example.com/");
    assert.equal(error, undefined, `directEgress navigates to an allowed origin: ${JSON.stringify(error)}`);
  });

  it("direct_egress_still_denies_private_hosts", async () => {
    const error = await navigateWith(toolsBrowser({ directEgress: true }), "http://10.0.0.5/");
    assert.ok(error, "a private address stays denied under directEgress");
  });

  it("direct_egress_writes_a_warn_note", async () => {
    const agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsBrowser({ directEgress: true })] });
    try {
      const warns = agent.inspect().statusNotes.filter((note) => note.package === "@arnilo/prism-tools/browser" && note.level === "warn");
      assert.ok(
        warns.some((note) => note.message.startsWith("browser: directEgress is on;")),
        `missing the directEgress warn note: ${JSON.stringify(warns)}`,
      );
    } finally {
      await agent.dispose();
    }
    const quiet = await createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsBrowser({ headless: true })] });
    try {
      assert.equal(
        quiet.inspect().statusNotes.some((note) => note.message.includes("directEgress")),
        false,
        "no note when directEgress is off",
      );
    } finally {
      await quiet.dispose();
    }
  });

  it("direct_egress_with_contained_proxy_fails_config", async () => {
    await assert.rejects(
      createAgent({
        model: { provider: "mock", model: "m" },
        packages: [
          toolsBrowser({ directEgress: true, containedProxy: { proxyEndpoint: "http://proxy.internal:8080", denyDirectEgress: true } }),
        ],
      }),
      (error: unknown) => error instanceof PackageLoadError && error.code === "config_invalid",
    );
    // `directEgress: false` with a proxy stays valid.
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [
        toolsBrowser({ directEgress: false, containedProxy: { proxyEndpoint: "http://proxy.internal:8080", denyDirectEgress: true } }),
      ],
    });
    await agent.dispose();
  });

  it("browser_open_description_has_no_never_launches_claim", () => {
    const open = createBrowserTools({ browser: new FakeBrowser() }).find((tool) => tool.name === "browser_open");
    assert.ok(open);
    assert.doesNotMatch(open.description ?? "", /never launches/);
    assert.match(open.description ?? "", /The package launches the host-installed Chromium; it never downloads a browser\./);
  });
});
