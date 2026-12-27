import { afterEach, describe, it, mock } from "bun:test";
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, createMemorySessionStore, type PackageInstance, PackageLoadError } from "@arnilo/prism";
import {
  createScriptedHostUi,
  mockProvider,
  packageConformance,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism/testing";
import { approvalPackage } from "@arnilo/prism-extensions/approval";
import toolsBrowser from "../index.js";
import { createBrowserManager } from "../manager.js";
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

const PROXY = { proxyEndpoint: "http://proxy.internal:8080", denyDirectEgress: true } as const;

interface ReleaseRun {
  readonly status: string;
  readonly confirms: readonly { title: string; detail?: string }[];
  /** The stored tool-result blocks as JSON, in call order. */
  readonly results: readonly string[];
  /** The quarantine still held the download after run 2 (before session close). */
  readonly kept: boolean;
}

/**
 * Run 1 opens the browser; the page then downloads `report.pdf` (and one refused by maxDownloads when
 * `failing`); run 2 calls `scroll` (whose result reports the downloads) and then `download_release`.
 */
async function releaseRun(options: {
  readonly confirm?: boolean;
  readonly noUi?: boolean;
  readonly failing?: boolean;
}): Promise<ReleaseRun> {
  const quarantine = await mkdtemp(join(tmpdir(), "prism-browser-release-"));
  const provider = mockProvider(
    [
      [providerToolCall(toolCallContent("c1", "browser_open", {})), providerDone()],
      [providerTextDelta("opened"), providerDone()],
      [providerToolCall(toolCallContent("c2", "browser_act", { action: "scroll", direction: "down" })), providerDone()],
      [providerToolCall(toolCallContent("c3", "browser_act", { action: "download_release" })), providerDone()],
      [providerTextDelta("ok"), providerDone()],
    ],
    { id: "mock" },
  );
  const scripted = createScriptedHostUi(options.confirm === undefined ? {} : { confirm: options.confirm });
  const agent = await createAgent({
    model: { provider: "mock", model: "m" },
    ownership: { tenantId: "local" },
    principal: { kind: "user", id: "local" },
    slots: { store: createMemorySessionStore() },
    ...(options.noUi ? {} : { host: { ui: scripted.ui } }),
    packages: [
      provider,
      toolsBrowser({ headless: true, quarantine, containedProxy: PROXY, ...(options.failing ? { limits: { maxDownloads: 1 } } : {}) }),
    ],
  });
  try {
    const session = await agent.session({ id: "release", create: true });
    await session.run("open");
    const context = launched.at(-1)!.contexts[0]!;
    await context.emitDownload(new FakeDownload("https://example.com/report.pdf", "report.pdf", Buffer.from("%PDF-1.7 body")));
    // The file appears when its write stream opens; the download is registered after the stream closes.
    // Wait for every byte, then let the close and the registration settle before run 2 asks about it.
    await waitFor(
      () => readdirSync(quarantine).map((name) => statSync(join(quarantine, name)).size),
      (sizes) => sizes.length === 1 && sizes[0] === 13,
      "download quarantined",
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (options.failing) {
      const refused = new FakeDownload("https://example.com/second.bin", "second.bin", Buffer.from("x"));
      await context.emitDownload(refused);
      await waitFor(
        () => refused.cancelled,
        (cancelled) => cancelled,
        "second download refused",
      );
    }
    const result = await session.run("release it");
    const results = toolResults(await session.entries()).map((block) => JSON.stringify(block));
    const kept = readdirSync(quarantine).length === 1;
    if (result.status !== "suspended") await session.close();
    return { status: result.status, confirms: scripted.requestsOf("confirm"), results, kept };
  } finally {
    await agent.dispose();
    await rm(quarantine, { recursive: true, force: true });
  }
}

describe("@arnilo/prism-tools/browser package", () => {
  it("download_release_asks_in_package_mode", async () => {
    const run = await releaseRun({ confirm: true });
    assert.equal(run.confirms.length, 1, "one ask per release");
    assert.match(run.confirms[0]?.detail ?? "", /release download report\.pdf \(13 bytes, sha256 [0-9a-f]{12}\) from quarantine/);
    assert.doesNotMatch(run.confirms[0]?.detail ?? "", /PDF-1\.7 body/, "the ask never carries file content");
  });

  it("approved_release_marks_released", async () => {
    const run = await releaseRun({ confirm: true });
    assert.equal(run.results.length, 3);
    assert.match(run.results[2] ?? "", /download released: dl_[0-9a-f]{16} path=dl_[0-9a-f]{16}_report\.pdf/);
    assert.equal(run.kept, true, "a released file stays where it is");
  });

  it("denied_release_keeps_quarantine", async () => {
    const run = await releaseRun({ confirm: false });
    assert.equal(run.confirms.length, 1);
    assert.match(run.results[2] ?? "", /Denied by host/);
    assert.doesNotMatch(run.results[2] ?? "", /download released/);
    assert.equal(run.kept, true);
  });

  it("results_list_new_downloads_and_errors", async () => {
    const run = await releaseRun({ confirm: true, failing: true });
    const scroll = run.results[1] ?? "";
    assert.match(scroll, /download quarantined: dl_[0-9a-f]{16} report\.pdf \(13 bytes, application\/pdf\)/);
    assert.match(scroll, /download failed: second\.bin: maxDownloads 1 exceeded/);
    // Drained: the next result does not repeat them.
    assert.doesNotMatch(run.results[2] ?? "", /download quarantined|download failed/);
  });

  it("no_ui_suspends_the_release", async () => {
    const run = await releaseRun({ noUi: true });
    assert.equal(run.status, "suspended");
    assert.equal(run.confirms.length, 0);
    assert.equal(run.results.length, 2, "download_release did not run while suspended");
    assert.equal(run.kept, true);
  });

  it("act_result_values_carry_downloads_and_errors", async () => {
    const quarantine = await mkdtemp(join(tmpdir(), "prism-browser-release-value-"));
    const browser = new FakeBrowser();
    const manager = createBrowserManager({
      browser,
      limits: { closeGraceMs: 1, maxDownloads: 1 },
      networkPolicy: { requireContainedProxy: false },
      downloads: { quarantine, approveRelease: () => true },
    });
    const owner = { sessionId: "values", runId: "values" };
    try {
      await manager.open(owner);
      const context = browser.contexts[0]!;
      await context.emitDownload(new FakeDownload("https://example.com/a.pdf", "a.pdf", Buffer.from("%PDF-x")));
      await waitFor(
        () => manager.listDownloads("values").length,
        (n) => n === 1,
        "download quarantined",
      );
      const refused = new FakeDownload("https://example.com/b.bin", "../b.bin", Buffer.from("x"));
      await context.emitDownload(refused);
      await waitFor(
        () => refused.cancelled,
        (cancelled) => cancelled,
        "second download refused",
      );
      const first = await manager.act(owner, { action: "scroll", direction: "down" });
      const [item] = manager.listDownloads("values");
      assert.deepEqual(first.downloads, [
        { downloadId: item!.downloadId, name: "a.pdf", bytes: 6, sha256: item!.sha256, mimeType: "application/pdf" },
      ]);
      assert.deepEqual(first.downloadErrors, [{ name: "b.bin", reason: "maxDownloads 1 exceeded" }]);
      const release = await manager.act(owner, { action: "download_release" });
      assert.equal(release.downloads, undefined, "drained");
      assert.equal(release.downloadErrors, undefined, "drained");
      assert.equal(release.download?.released, true);
      assert.equal(release.download?.path, `${item!.downloadId}_a.pdf`);
      assert.equal(manager.listDownloads("values")[0]?.path, `${item!.downloadId}_a.pdf`);
    } finally {
      await manager.close();
      await rm(quarantine, { recursive: true, force: true });
    }
  });

  it("release_gate_refuses_a_download_it_did_not_ask_about", async () => {
    const quarantine = await mkdtemp(join(tmpdir(), "prism-browser-release-pin-"));
    const provider = mockProvider(
      [
        [providerToolCall(toolCallContent("c1", "browser_open", {})), providerDone()],
        [providerTextDelta("opened"), providerDone()],
        [providerToolCall(toolCallContent("c2", "browser_act", { action: "download_release" })), providerDone()],
        [providerTextDelta("ok"), providerDone()],
      ],
      { id: "mock" },
    );
    // The confirm answers only after a newer download landed: the call without downloadId asked about
    // the older one, so the newer one (now the session's last download) must not be released.
    let context: FakeBrowser["contexts"][number] | undefined;
    const confirms: string[] = [];
    const ui = {
      async request(request: { kind: string; detail?: string }) {
        if (request.kind !== "confirm") return { status: "unavailable" };
        confirms.push(request.detail ?? "");
        await context!.emitDownload(new FakeDownload("https://example.com/new.bin", "new.bin", Buffer.from("new")));
        await waitFor(
          () => readdirSync(quarantine).map((name) => statSync(join(quarantine, name)).size),
          (sizes) => sizes.length === 2 && sizes.every((size) => size === 3),
          "newer download quarantined",
        );
        // Registration happens after the file is written, as for the older download above.
        await new Promise((resolve) => setTimeout(resolve, 100));
        return { status: "answered", value: true };
      },
    };
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      host: { ui: ui as never },
      packages: [provider, toolsBrowser({ headless: true, quarantine, containedProxy: PROXY })],
    });
    try {
      const session = await agent.session({ id: "pin", create: true });
      await session.run("open");
      context = launched.at(-1)!.contexts[0]!;
      await context.emitDownload(new FakeDownload("https://example.com/old.bin", "old.bin", Buffer.from("old")));
      await waitFor(
        () => readdirSync(quarantine).map((name) => statSync(join(quarantine, name)).size),
        (sizes) => sizes.length === 1 && sizes[0] === 3,
        "older download quarantined",
      );
      // The download is registered after its file is written; the ask needs the registration.
      await new Promise((resolve) => setTimeout(resolve, 100));
      await session.run("release");
      assert.equal(confirms.length, 1);
      assert.match(confirms[0] ?? "", /release download old\.bin/);
      const results = toolResults(await session.entries()).map((block) => JSON.stringify(block));
      assert.doesNotMatch(results[1] ?? "", /download released/);
      assert.match(results[1] ?? "", /was not asked about/);
      await session.close();
    } finally {
      await agent.dispose();
      await rm(quarantine, { recursive: true, force: true });
    }
  });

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
          egress: { allow: ["https://allowed.example"] },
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
  it("setup_failure_after_launch_closes_the_browser", async () => {
    // The config schema accepts any integer >= 1; the manager refuses an unsafe one after the launch.
    await assert.rejects(
      createAgent({
        model: { provider: "mock", model: "m" },
        packages: [
          mockProvider([], { id: "mock" }),
          toolsBrowser({ headless: true, containedProxy: PROXY, limits: { maxPages: 2 ** 60 } }),
        ],
      }),
    );
    assert.equal(launched.length, 1, "the package launched a browser");
    assert.equal(launched[0]!.closeCount, 1, "the failed setup closed the browser it launched");
  });

  it("crashed_browser_is_relaunched_on_next_open", async () => {
    const provider = mockProvider(
      [
        [providerToolCall(toolCallContent("c1", "browser_open", {})), providerDone()],
        [providerTextDelta("opened"), providerDone()],
        [providerToolCall(toolCallContent("c2", "browser_act", { action: "scroll", direction: "down" })), providerDone()],
        [providerToolCall(toolCallContent("c3", "browser_open", {})), providerDone()],
        [providerToolCall(toolCallContent("c4", "browser_act", { action: "scroll", direction: "down" })), providerDone()],
        [providerTextDelta("ok"), providerDone()],
      ],
      { id: "mock" },
    );
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [provider, approvalPackage({ mode: "auto" }), toolsBrowser({ headless: true, containedProxy: PROXY })],
    });
    try {
      const session = await agent.session({ id: "crash", create: true });
      await session.run("open");
      const first = launched[0]!;
      first.crash();
      await session.run("go on");
      const results = toolResults(await session.entries());
      assert.equal(results.length, 4);
      assert.match(results[1]?.error?.message ?? "", /the browser crashed; call browser_open/);
      assert.equal(results[2]?.error, undefined, "browser_open relaunched the browser");
      assert.equal(results[3]?.error, undefined, "the new context works");
      assert.equal(launched.length, 2, "one relaunch with the same options");
      assert.equal(launched[1]!.contexts.length, 1);
      assert.ok(first.closeCount >= 1, "the crashed browser process is closed");
      await session.close();
    } finally {
      await agent.dispose();
    }
    assert.equal(launched[1]!.closeCount, 1, "dispose closes the relaunched browser");
  });

  it("readme_example_denies_without_direct_egress", async () => {
    const error = await navigateWith(toolsBrowser({ headless: true, egress: { allow: ["https://example.com"] } }), "https://example.com/");
    assert.ok(error, "the fail-closed default denies navigation without a proxy or directEgress");
    assert.match(error.message + JSON.stringify(error), /contained proxy attestation required|denied/i);
  });

  it("direct_egress_allows_an_allowed_origin", async () => {
    const error = await navigateWith(
      toolsBrowser({ directEgress: true, egress: { allow: ["https://example.com"] } }),
      "https://example.com/",
    );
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
