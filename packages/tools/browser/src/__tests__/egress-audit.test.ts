// The record of what the pages reached: navigations, downloads and HAR files.
import { afterEach, describe, it, mock } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentEventRecord, createAgent, createMemorySessionStore, type RunLedger, type ToolExecutionContext } from "@arnilo/prism";
import { createEgressPolicy } from "@arnilo/prism/net";
import { mockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import toolsBrowser, {
  type BrowserEgressEntry,
  type BrowserNavigationEntry,
  createBrowserManager,
  createBrowserTools,
  type ToolsBrowserConfig,
} from "../index.js";
import { FakeBrowser, type FakeContext, FakeDownload, type FakePage } from "./fake-playwright.js";

const launched: FakeBrowser[] = [];
const launchOptions: { args?: readonly string[] }[] = [];
mock.module("playwright-core", () => ({
  chromium: {
    launch: async (options: { args?: readonly string[] }) => {
      const browser = new FakeBrowser();
      launched.push(browser);
      launchOptions.push(options);
      return browser;
    },
  },
}));
afterEach(() => {
  launched.length = 0;
  launchOptions.length = 0;
});

const owner = { sessionId: "s", runId: "r" };
const withoutTime = (entries: readonly BrowserEgressEntry[]) =>
  entries.map(({ at, ...entry }) => {
    assert.ok(Date.parse(at) > 0);
    return entry;
  });

async function opened(limits = {}, egress = createEgressPolicy({ block: ["denied.example"] })) {
  const browser = new FakeBrowser();
  const manager = createBrowserManager({
    browser,
    limits: { closeGraceMs: 20, ...limits },
    networkPolicy: { requireContainedProxy: false, egress },
  });
  await manager.open(owner);
  const context = browser.contexts[0] as FakeContext;
  const page = context.pages()[0] as unknown as FakePage;
  return { manager, context, page, take: () => withoutTime(manager.takeEgress("s")) };
}

describe("navigation records", () => {
  it("records_the_chain_and_status_of_top_level_navigations_only", async () => {
    const { manager, context, take } = await opened();
    context.settleNavigation(["https://a.example/1", "https://a.example/2", "https://b.example/3"], 404);
    context.settleNavigation(["https://ads.example/frame"], 200, "iframe");
    context.settleNavigation(["https://popup.example/"], 200, "unknown");
    context.emitResponse({ url: () => "https://a.example/app.js", isNavigationRequest: () => false }, 200);
    assert.deepEqual(take(), [
      {
        kind: "navigation",
        url: "https://a.example/1",
        finalUrl: "https://b.example/3",
        redirects: ["https://a.example/2", "https://b.example/3"],
        status: 404,
      },
      { kind: "navigation", url: "https://popup.example/", finalUrl: "https://popup.example/", status: 200 },
    ]);
    assert.deepEqual(take(), [], "taken once");
    await manager.close();
  });

  it("a_refused_navigation_is_recorded_as_denied", async () => {
    const { manager, page, context, take } = await opened();
    await assert.rejects(manager.act(owner, { action: "navigate", url: "https://denied.example/x" }));
    assert.deepEqual(take(), [{ kind: "navigation", url: "https://denied.example/x", denied: true, error: "ERR_PRISM_BROWSER_NETWORK" }]);
    // A refused redirect: the browser reports it, and the manager's own error does not add a second entry.
    page.gotoHook = (url) => {
      context.settleNavigation([url], "net::ERR_BLOCKED_BY_CLIENT");
      throw new Error("page.goto: net::ERR_BLOCKED_BY_CLIENT");
    };
    await assert.rejects(manager.act(owner, { action: "navigate", url: "https://a.example/hop" }), { code: "ERR_PRISM_BROWSER_POLICY" });
    assert.deepEqual(take(), [
      {
        kind: "navigation",
        url: "https://a.example/hop",
        finalUrl: "https://a.example/hop",
        denied: true,
        error: "ERR_PRISM_BROWSER_POLICY",
      },
    ]);
    await manager.close();
  });

  it("a_page_that_never_answers_is_recorded_once", async () => {
    const { manager, page, context, take } = await opened({ navigationTimeoutMs: 20, closeGraceMs: 10 });
    page.gotoHook = () => new Promise(() => undefined);
    await assert.rejects(manager.act(owner, { action: "navigate", url: "https://a.example/hang#part" }), {
      code: "ERR_PRISM_BROWSER_TIMEOUT",
    });
    assert.deepEqual(take(), [{ kind: "navigation", url: "https://a.example/hang", error: "ERR_PRISM_BROWSER_TIMEOUT" }]);
    context.settleNavigation(["https://a.example/hang"], "net::ERR_ABORTED");
    assert.deepEqual(take(), [], "the browser's late report of the same navigation");
    context.settleNavigation(["https://a.example/hang"], "net::ERR_ABORTED");
    assert.equal(take().length, 1, "the next one counts again");
    await manager.close();
  });

  it("an_aborted_navigation_is_on_record_at_once", async () => {
    const { manager, page, take } = await opened();
    page.gotoHook = () => new Promise(() => undefined);
    const controller = new AbortController();
    const running = manager.act(owner, { action: "navigate", url: "https://a.example/slow" }, { signal: controller.signal });
    running.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    assert.deepEqual(take(), [{ kind: "navigation", url: "https://a.example/slow", error: "ERR_PRISM_BROWSER" }]);
    await assert.rejects(running);
    await manager.close();
  });

  it("a_navigation_that_becomes_a_download_is_one_entry", async () => {
    const { manager, context, take } = await opened();
    const request = context.settleNavigation(["https://a.example/file"], 200);
    (context as unknown as { emitter: { emit(name: string, value: unknown): void } }).emitter.emit("requestfailed", request);
    assert.equal(take().length, 1);
    await manager.close();
  });

  it("query_secret_in_url_is_redacted_in_the_entry", async () => {
    const { manager, context, take } = await opened();
    context.settleNavigation(["https://u:p@a.example/cb?code=abc&keyword=ok&X-Amz-Signature=abc&sid=abc#access_token=abc"], 200);
    context.settleNavigation([`https://a.example/?q=${"x".repeat(5_000)}`], 200);
    const [callback, long] = take() as Omit<BrowserNavigationEntry, "at">[];
    assert.equal(callback?.url, "https://a.example/cb?keyword=ok");
    assert.equal(long?.url.length, 2_049);
    await manager.close();
  });

  it("a_page_that_loops_cannot_grow_the_list", async () => {
    const { manager, context } = await opened();
    for (let index = 0; index < 300; index += 1) context.settleNavigation([`https://a.example/${index}`], 200);
    const entries = manager.takeEgress("s");
    assert.equal(entries.length, 257);
    assert.deepEqual(withoutTime(entries.slice(-1)), [{ kind: "dropped", count: 44 }]);
    await manager.close();
  });

  it("the_result_of_a_failed_call_carries_the_entries", async () => {
    const browser = new FakeBrowser();
    const tools = createBrowserTools({ browser, networkPolicy: { requireContainedProxy: false } });
    const open = tools.find(({ name }) => name === "browser_open");
    const context = { sessionId: "s", runId: "r", toolCallId: "c" } as ToolExecutionContext;
    const refused = await open?.execute({ url: "https://10.0.0.1/" }, context);
    assert.ok(refused?.error && refused.metadata);
    assert.equal((refused.metadata.browserEgress as BrowserEgressEntry[]).length, 1);
    const blank = await open?.execute({}, context);
    assert.equal(blank?.metadata?.browserEgress, undefined, "a result takes its entries");
  });
});

describe("transports no route sees", () => {
  it("webrtc_and_webtransport_are_switched_off", async () => {
    const { manager, context } = await opened();
    assert.equal(context.initScripts.length, 1);
    const page = { RTCPeerConnection: class {}, webkitRTCPeerConnection: class {}, WebTransport: class {} } as Record<string, unknown>;
    new Function("globalThis", context.initScripts[0] as string)(page);
    assert.deepEqual(Object.values(page), [undefined, undefined, undefined]);
    assert.throws(() => Object.defineProperty(page, "WebTransport", { value: 1 }), "a page cannot put it back");
    await manager.close();
    await (await browsing({ directEgress: true }, [])).agent.dispose();
    assert.deepEqual(launchOptions[0]?.args, ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"]);
  });
});

/** An agent that makes the given calls, and its ledger. */
async function browsing(
  config: ToolsBrowserConfig,
  calls: readonly (readonly [string, Record<string, string>])[],
  onWarn: (message: string, data: unknown) => void = () => undefined,
) {
  const quiet = () => undefined;
  const records: AgentEventRecord[] = [];
  const ledger = new Proxy({} as RunLedger, {
    get: (_target, method) =>
      method === "then" ? undefined : async (record: AgentEventRecord) => void (method === "appendEvent" && records.push(record)),
  });
  const agent = await createAgent({
    model: { provider: "mock", model: "m" },
    runLedger: ledger,
    slots: { store: createMemorySessionStore() },
    host: { log: { debug: quiet, info: quiet, warn: onWarn, error: quiet } },
    packages: [
      mockProvider(
        [
          ...calls.map(([name, args], index) => [providerToolCall(toolCallContent(`c${index}`, name, args)), providerDone()]),
          [providerTextDelta("ok"), providerDone()],
        ],
        { id: "mock" },
      ),
      toolsBrowser(config),
    ],
  });
  /** Runs `act` on every page's navigation, with the page's context. */
  const onGoto = (act: (context: FakeContext, url: string) => Promise<void> | void) => {
    const browser = launched.at(-1) as FakeBrowser;
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (options) => {
      const context = await newContext(options);
      const newPage = context.newPage.bind(context);
      context.newPage = async () => {
        const page = await newPage();
        (page as unknown as FakePage).gotoHook = (url) => act(context as unknown as FakeContext, url);
        return page;
      };
      return context;
    };
  };
  return { agent, records, onGoto };
}

describe("audit events in package mode", () => {
  it("navigation_and_download_emit_events", async () => {
    const quarantine = await mkdtemp(join(tmpdir(), "prism-audit-"));
    const { agent, records, onGoto } = await browsing({ directEgress: true, quarantine, egress: { block: ["denied.example"] } }, [
      ["browser_open", { url: "https://a.example/file?token=abc" }],
      ["browser_act", { action: "navigate", url: "https://denied.example/" }],
    ]);
    onGoto(async (context, url) => {
      context.settleNavigation([url], 200);
      await context.emitDownload(new FakeDownload(url, "report.pdf", Buffer.from("%PDF-1")));
      await new Promise((resolve) => setTimeout(resolve, 60)); // the stream into the quarantine directory
    });
    try {
      const session = await agent.session({ id: "s1", create: true, ownership: { tenantId: "acme", userId: "u1" } });
      await session.run("go");
      const events = records.flatMap((record) => (record.event.type === "package.event" ? [{ record, event: record.event }] : []));
      assert.deepEqual(
        events.map(({ event }) => event.name),
        ["browser.navigation", "browser.download", "browser.navigation"],
      );
      for (const { record } of events) assert.deepEqual([record.tenantId, record.userId], ["acme", "u1"]);
      const [navigation, download, denied] = events.map(({ event }) => event.data as Record<string, unknown>);
      assert.deepEqual([navigation?.url, navigation?.status, "kind" in (navigation ?? {})], ["https://a.example/file", 200, false]);
      assert.deepEqual(
        [download?.url, download?.name, download?.bytes, download?.contentType, String(download?.sha256).length],
        ["https://a.example/file", "report.pdf", 6, "application/pdf", 64],
      );
      assert.deepEqual([denied?.url, denied?.denied], ["https://denied.example/", true]);
      const types = records.map(({ event }) => event.type);
      assert.ok(types.lastIndexOf("package.event") < types.indexOf("run.completed"), "the ledger takes nothing after the run");
      assert.ok(types.indexOf("package.event") < types.indexOf("tool.completed"), "with its own call, not after the next answer");
      const completed = records.flatMap(({ event }) => (event.type === "tool.completed" ? [event.result.metadata?.browserEgress] : []));
      assert.deepEqual(
        completed.map((entries) => (entries as unknown[]).length),
        [2, 1],
        "each result carries its own entries",
      );
    } finally {
      await agent.dispose();
      await rm(quarantine, { recursive: true, force: true });
    }
  });

  it("an_entry_that_settles_after_the_last_call_is_emitted_before_the_run_ends", async () => {
    const { agent, records } = await browsing({ directEgress: true }, [["browser_open", {}]]);
    const session = await agent.session({ id: "s1", create: true });
    let late = false;
    for await (const event of session.stream("go")) {
      if (event.type !== "tool.completed") continue;
      late = true;
      launched[0]?.contexts[0]?.settleNavigation(["https://a.example/late"], 200);
    }
    assert.equal(late, true);
    const names = records.map(({ event }) => (event.type === "package.event" ? event.name : event.type));
    assert.ok(names.includes("browser.navigation") && names.indexOf("browser.navigation") < names.indexOf("run.completed"));
    await agent.dispose();
  });
});

describe("audit entries after the last run", () => {
  it("are_logged_when_the_session_closes_because_no_ledger_takes_them", async () => {
    const warnings: { message: string; data: unknown }[] = [];
    const { agent, records } = await browsing({ directEgress: true }, [["browser_open", {}]], (message, data) => {
      warnings.push({ message, data });
    });
    const session = await agent.session({ id: "s1", create: true });
    await session.run("go");
    const recorded = records.length;
    launched[0]?.contexts[0]?.settleNavigation(["https://a.example/after?token=abc"], 200);
    await session.close();
    assert.equal(records.length, recorded);
    const [late] = warnings.filter(({ message }) => message.includes("audit entries"));
    assert.match(late?.message ?? "", /1 audit entries of session s1 .* not in the run ledger/u);
    assert.deepEqual(
      ((late?.data ?? { entries: [] }) as { entries: BrowserNavigationEntry[] }).entries.map(({ url }) => url),
      ["https://a.example/after"],
    );
    await agent.dispose();
  });
});

describe("audit.har", () => {
  it("har_is_off_by_default_and_written_per_session_when_on", async () => {
    const root = await mkdtemp(join(tmpdir(), "prism-har-"));
    const dir = join(root, "har");
    try {
      const off = await browsing({ directEgress: true }, [["browser_open", {}]]);
      await (await off.agent.session({ id: "s1", create: true })).run("go");
      assert.equal("recordHar" in (launched[0]?.contexts[0]?.createdWith ?? {}), false);
      await off.agent.dispose();

      const on = await browsing({ directEgress: true, audit: { har: { dir } } }, [["browser_open", {}]]);
      assert.match(JSON.stringify(on.agent.inspect()), /audit\.har is on/u);
      await (await on.agent.session({ id: "../../escape", create: true })).run("go");
      const recordHar = launched[1]?.contexts[0]?.createdWith.recordHar as { path: string; content: string };
      assert.equal(recordHar.content, "omit");
      const files = await readdir(dir);
      assert.deepEqual([join(dir, files[0] ?? "")], [recordHar.path]);
      assert.match(files[0] ?? "", /^[0-9a-f]{32}-\d+-\d+\.har$/u, "a session id cannot name a path");
      assert.equal((await stat(dir)).mode & 0o777, 0o700);
      assert.equal((await stat(recordHar.path)).mode & 0o777, 0o600);
      await on.agent.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("a_har_file_that_cannot_be_created_opens_no_context", async () => {
    const { agent } = await browsing({ directEgress: true, audit: { har: { dir: "/dev/null/har" } } }, [["browser_open", {}]]);
    const session = await agent.session({ id: "s1", create: true });
    await session.run("go");
    const entries = JSON.stringify(await session.entries());
    assert.match(entries, /audit\.har file could not be created/u);
    assert.equal(entries.includes("/dev/null"), false);
    assert.equal(launched[0]?.contexts.length, 0);
    await agent.dispose();
  });
});
