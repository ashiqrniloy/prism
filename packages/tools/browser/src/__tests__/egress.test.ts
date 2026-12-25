// One egress policy for web and browser, and the per-session proxy: library level, with a fake Playwright host.
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { ToolExecutionContext } from "@arnilo/prism";
import { createEgressPolicy, type EgressPolicyConfig } from "@arnilo/prism/net";
import { createNativeFetch } from "../../../web/src/index.js";
import {
  type BrowserContextOptions,
  BrowserError,
  type BrowserErrorCode,
  classifyBrowserUrl,
  createBrowserManager,
  createBrowserTools,
} from "../index.js";
import type { PlaywrightBrowserContext } from "../types.js";
import { FakeBrowser, type FakeCdpSession, type FakeContext } from "./fake-playwright.js";
import { waitFor } from "./wait-for.js";

const owner = (sessionId: string, tenantId?: string, runId = "r1") => ({
  sessionId,
  runId,
  ...(tenantId === undefined ? {} : { ownership: { tenantId } }),
});
const decide = (url: string, config: EgressPolicyConfig) =>
  classifyBrowserUrl(url, { requireContainedProxy: false, egress: createEgressPolicy(config) });
const failsWith = (code: BrowserErrorCode, message: RegExp) => (error: unknown) => {
  assert.ok(error instanceof BrowserError, String(error));
  assert.equal(error.code, code);
  assert.match(error.message, message);
  return true;
};

/** Pauses a response at the browser-level hop guard and returns the method that answers it. */
async function hop(cdp: FakeCdpSession, location: string): Promise<string | undefined> {
  const before = cdp.sent.length;
  cdp.emit("Fetch.requestPaused", {
    requestId: `i${before}`,
    networkId: `n${before}`,
    request: { url: "https://ok.example/a" },
    responseStatusCode: 302,
    responseHeaders: [{ name: "location", value: location }],
    resourceType: "Document",
  });
  await waitFor(
    () => cdp.sent.length,
    (count) => count > before,
    "the paused response to be answered",
  );
  return cdp.sent[before]?.method;
}

describe("browser egress policy", () => {
  it("web_and_browser_refuse_the_same_url_for_the_same_config", async () => {
    const config: EgressPolicyConfig = {
      allow: ["*.corp.example", "https://api.vendor.example", "10.20.0.7", "10.99.0.1", "127.0.0.1", "93.184.216.34", "169.254.169.254"],
      block: ["ads.corp.example"],
      allowCidrs: ["10.20.0.0/16"],
      denyCidrs: ["93.184.216.0/24"],
    };
    // The web side stops at its resolver, so "resolver" means that the policy admitted the URL.
    const web = createNativeFetch({
      userAgent: "test",
      egress: createEgressPolicy(config),
      resolver: async () => {
        throw new Error("resolver reached");
      },
    });
    const refusedByWeb = async (url: string) => {
      const error = await web.fetch(url).then(
        () => assert.fail("nothing resolves here"),
        (caught: { code?: string }) => caught,
      );
      return error.code === "ERR_PRISM_WEB_DOMAIN";
    };
    const urls: readonly (readonly [string, boolean])[] = [
      ["https://wiki.corp.example/", true],
      ["https://api.vendor.example/v1", true],
      ["https://corp.example/", false],
      ["https://ads.corp.example/", false],
      ["https://api.vendor.example:8443/", false],
      ["https://other.example/", false],
      ["https://10.99.0.1/", false],
      ["https://127.0.0.1/", false],
      ["https://93.184.216.34/", false],
      ["https://169.254.169.254/", false],
    ];
    for (const [url, allowed] of urls) {
      assert.equal(decide(url, config).allowed, allowed, `browser ${url}`);
      assert.equal(await refusedByWeb(url), !allowed, `web ${url}`);
    }
    assert.equal(decide("https://10.20.0.7/", config).allowed, true, "an allowed private range opens for the browser too");
  });

  it("an_https_origin_covers_its_own_wss_sockets", () => {
    const config = { allow: ["https://app.example"] };
    assert.equal(decide("wss://app.example/socket", config).allowed, true);
    assert.equal(decide("ws://app.example/socket", config).allowed, false, "ws is the http origin");
    assert.equal(decide("wss://other.example/socket", config).allowed, false);
  });

  it("an_empty_allow_list_denies_everything", () => {
    assert.equal(decide("https://example.com/", { allow: [] }).allowed, false);
    assert.equal(decide("https://example.com/", {}).allowed, true, "no list means no host restriction");
  });

  it("metadata_opens_only_through_its_own_allow_cidr", () => {
    const url = "http://169.254.169.254/latest/";
    assert.equal(decide(url, { allowPrivate: true }).allowed, false);
    assert.equal(decide(url, { allowPrivate: true, allowCidrs: ["0.0.0.0/0"] }).allowed, false);
    assert.equal(decide(url, { allowCidrs: ["169.254.169.254/32"] }).allowed, true);
  });

  it("denied_cidr_covers_literals_requests_and_redirect_hops", async () => {
    const browser = new FakeBrowser();
    const manager = createBrowserManager({
      browser,
      limits: { closeGraceMs: 1 },
      networkPolicy: { requireContainedProxy: false, egress: createEgressPolicy({ denyCidrs: ["93.184.216.0/24"] }) },
    });
    try {
      await assert.rejects(
        manager.open(owner("s"), { url: "http://93.184.216.34/" }),
        failsWith("ERR_PRISM_BROWSER_NETWORK", /denied range/u),
      );
      await manager.open(owner("s"));
      const context = browser.contexts[0];
      assert.equal(await context?.simulateRequest("http://93.184.216.34/pixel"), "aborted");
      assert.equal(await context?.simulateRequest("http://93.184.217.1/pixel"), "continued");
      const cdp = browser.cdpSessions[0];
      assert.ok(cdp);
      assert.equal(await hop(cdp, "http://93.184.216.34/"), "Fetch.failRequest");
      assert.equal(await hop(cdp, "https://ok.example/b"), "Fetch.continueResponse");
    } finally {
      await manager.close();
    }
  });
});

describe("browser context options", () => {
  const proxies = createEgressPolicy({
    proxies: { byTenant: { acme: { url: "http://acme-proxy.test:3128" }, beta: { url: "http://beta-proxy.test:3128" } } },
  });
  const proxied = (browser: FakeBrowser, networkPolicy = {}) =>
    createBrowserManager({
      browser,
      limits: { closeGraceMs: 1 },
      networkPolicy: { egress: proxies, ...networkPolicy },
      contextOptions: ({ owner: { ownership } }) => {
        const proxy = proxies.proxyFor(ownership);
        return proxy ? { proxy: { server: proxy.url } } : undefined;
      },
    });

  it("each_session_gets_its_tenants_proxy_and_may_browse", async () => {
    const browser = new FakeBrowser();
    const manager = proxied(browser);
    try {
      await manager.open(owner("a", "acme"), { url: "https://example.com/" });
      await manager.open(owner("b", "beta"), { url: "https://example.com/" });
      assert.deepEqual(
        browser.contexts.map((context) => context.createdWith.proxy),
        [{ server: "http://acme-proxy.test:3128" }, { server: "http://beta-proxy.test:3128" }],
      );
      assert.equal(await browser.contexts[0]?.simulateRequest("https://example.com/app.js"), "continued");
    } finally {
      await manager.close();
    }
  });

  it("an_allowed_redirect_hop_works_for_a_proxied_session", async () => {
    const browser = new FakeBrowser();
    const manager = proxied(browser);
    try {
      await manager.open(owner("a", "acme"));
      const cdp = browser.cdpSessions[0];
      assert.ok(cdp);
      assert.equal(await hop(cdp, "https://ok.example/b"), "Fetch.continueResponse");
      assert.equal(await hop(cdp, "http://10.0.0.5/"), "Fetch.failRequest");
    } finally {
      await manager.close();
    }
  });

  it("a_session_without_a_proxy_is_refused_when_others_have_one", async () => {
    for (const networkPolicy of [{}, { requireContainedProxy: false }]) {
      const browser = new FakeBrowser();
      const manager = proxied(browser, networkPolicy);
      try {
        for (const caller of [owner("a", "unlisted"), owner("b")]) {
          await assert.rejects(manager.open(caller), failsWith("ERR_PRISM_BROWSER_NETWORK", /no proxy is configured for the tenant/u));
        }
        assert.equal(browser.contexts.length, 0, "no context was opened");
      } finally {
        await manager.close();
      }
    }
  });

  it("a_run_of_another_tenant_cannot_use_the_context", async () => {
    const browser = new FakeBrowser();
    const manager = proxied(browser);
    const refused = failsWith("ERR_PRISM_BROWSER_STATE", /opened for another tenant; call browser_close/u);
    try {
      await manager.open(owner("s", "acme"));
      await manager.snapshot(owner("s", "acme", "r2"));
      await assert.rejects(manager.snapshot(owner("s", "beta", "r3")), refused);
      await assert.rejects(manager.open(owner("s", "beta", "r3")), refused);
      await assert.rejects(manager.act(owner("s", undefined, "r3"), { action: "scroll", direction: "down" }), refused);
      await manager.closeSession("s");
      await manager.open(owner("s", "beta", "r3"));
      assert.deepEqual(browser.contexts[1]?.createdWith.proxy, { server: "http://beta-proxy.test:3128" });
    } finally {
      await manager.close();
    }
  });

  it("two_opens_of_different_tenants_do_not_share_one_creation", async () => {
    const browser = new FakeBrowser();
    const manager = proxied(browser);
    try {
      const first = manager.open(owner("s", "acme"));
      await assert.rejects(manager.open(owner("s", "beta")), failsWith("ERR_PRISM_BROWSER_STATE", /another tenant/u));
      await first;
      assert.equal(browser.contexts.length, 1);
    } finally {
      await manager.close();
    }
  });

  it("only_the_declared_options_reach_the_context", async () => {
    const browser = new FakeBrowser();
    const given = {
      proxy: { server: "http://p.test:1", username: "u", password: "p", bypass: "*" },
      storageState: { cookies: [], origins: [] },
      recordHar: { path: "/tmp/x.har", content: "omit" },
      serviceWorkers: "allow",
    };
    const manager = createBrowserManager({
      browser,
      limits: { closeGraceMs: 1 },
      contextOptions: () => given as BrowserContextOptions,
    });
    try {
      await manager.open(owner("s"), { url: "https://example.com/" });
      assert.deepEqual(browser.contexts[0]?.createdWith, {
        serviceWorkers: "block",
        acceptDownloads: false,
        proxy: { server: "http://p.test:1", username: "u", password: "p" },
        storageState: { cookies: [], origins: [] },
        recordHar: { path: "/tmp/x.har", content: "omit" },
      });
    } finally {
      await manager.close();
    }
  });

  it("the_provider_gets_the_live_tool_context_and_the_identity", async () => {
    const seen: { caller: unknown; owner: unknown }[] = [];
    const [open] = createBrowserTools({
      browser: new FakeBrowser(),
      limits: { closeGraceMs: 1, idleSessionTtlMs: 0 },
      contextOptions: ({ caller, owner: who }) => {
        seen.push({ caller, owner: who });
        return undefined;
      },
    });
    const principal = { kind: "user", id: "u1" };
    const context = { sessionId: "s", runId: "r", toolCallId: "c", principal, session: { id: "s", ownership: { tenantId: "acme" } } };
    await open?.execute({}, context as unknown as ToolExecutionContext);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.caller, context, "the kernel finds a credential caller by this object's identity");
    assert.deepEqual(seen[0]?.owner, { sessionId: "s", runId: "r", ownership: { tenantId: "acme" }, principal });
  });

  it("a_failing_or_hanging_provider_opens_nothing_and_leaks_nothing", async () => {
    const browser = new FakeBrowser();
    const answers = [
      () => {
        throw new Error("vault said hunter2-secret");
      },
      () => new Promise<undefined>(() => undefined),
      () => ({ proxy: { server: "ftp://hunter2-secret@p.test" } }),
    ];
    const expected = [
      failsWith("ERR_PRISM_BROWSER", /contextOptions failed/u),
      failsWith("ERR_PRISM_BROWSER_TIMEOUT", /did not settle within 30 ms/u),
      failsWith("ERR_PRISM_BROWSER_INPUT", /must be an http\(s\) or socks5 URL/u),
    ];
    let turn = 0;
    const manager = createBrowserManager({
      browser,
      limits: { closeGraceMs: 1, actionTimeoutMs: 30 },
      contextOptions: () => answers[turn]?.(),
    });
    try {
      for (; turn < answers.length; turn += 1) {
        await assert.rejects(manager.open(owner("s")), (error: Error & { detail?: string }) => {
          assert.equal(`${error.message}${error.detail ?? ""}`.includes("hunter2"), false);
          return expected[turn]?.(error) ?? false;
        });
      }
      assert.equal(browser.contexts.length, 0);
    } finally {
      await manager.close();
    }
  });

  it("a_playwright_error_does_not_repeat_the_proxy_password", async () => {
    class RefusingBrowser extends FakeBrowser {
      override async newContext(options?: Record<string, unknown>): Promise<PlaywrightBrowserContext> {
        throw new Error(`browser.newContext: invalid options ${JSON.stringify(options)}`);
      }
    }
    const openWith = async (options: BrowserContextOptions) => {
      const manager = createBrowserManager({ browser: new RefusingBrowser(), contextOptions: () => options });
      try {
        await manager.open(owner("s"));
      } catch (error) {
        assert.ok(error instanceof BrowserError);
        return error;
      } finally {
        await manager.close();
      }
      return assert.fail("the context must not open");
    };
    const secret = await openWith({ proxy: { server: "http://p.test:1", username: "u", password: "hunter2" } });
    assert.equal(secret.message, "Failed to create BrowserContext");
    assert.equal(secret.detail, undefined);
    assert.match((await openWith({ proxy: { server: "http://p.test:1" } })).detail ?? "", /invalid options/u);
  });

  it("closing_while_the_provider_runs_aborts_it", async () => {
    let signal: AbortSignal | undefined;
    const browser = new FakeBrowser();
    const manager = createBrowserManager({
      browser,
      limits: { closeGraceMs: 5_000 },
      contextOptions: (request) => {
        signal = request.signal;
        return new Promise<undefined>(() => undefined);
      },
    });
    const opening = assert.rejects(manager.open(owner("s")), failsWith("ERR_PRISM_BROWSER_CLOSED", /was closed while opening/u));
    await waitFor(
      () => signal,
      (value) => value !== undefined,
      "the provider to be asked",
    );
    const started = Date.now();
    await manager.closeSession("s");
    await opening;
    assert.equal(signal?.aborted, true);
    assert.ok(Date.now() - started < 2_000, "the close did not wait for the grace");
    assert.equal(browser.contexts.length, 0);
    await manager.close();
  });

  it("a_containment_attestation_and_a_session_proxy_exclude_each_other", async () => {
    const attested = { containedProxyAttestation: { proxyEndpoint: "http://egress.test:3128", denyDirectEgress: true } } as const;
    assert.throws(() => proxied(new FakeBrowser(), attested), failsWith("ERR_PRISM_BROWSER_INPUT", /not both/u));
    const manager = createBrowserManager({
      browser: new FakeBrowser(),
      networkPolicy: attested,
      contextOptions: () => ({ proxy: { server: "http://p.test:1" } }),
    });
    await assert.rejects(manager.open(owner("s")), failsWith("ERR_PRISM_BROWSER_INPUT", /beside containedProxyAttestation/u));
    await manager.close();
  });
});

describe("browser manager close", () => {
  /** Contexts whose close() ends only when the test says so, as a slow storage or HAR write would. */
  class SlowCloseBrowser extends FakeBrowser {
    readonly finish: (() => void)[] = [];
    override async newContext(options?: Record<string, unknown>): Promise<PlaywrightBrowserContext> {
      const context = await super.newContext(options);
      const fake = context as unknown as FakeContext;
      const close = fake.close.bind(fake);
      fake.close = async () => {
        await new Promise<void>((resolve) => this.finish.push(resolve));
        await close();
      };
      return context;
    }
  }

  const settled = async (promise: Promise<unknown>) =>
    Promise.race([promise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 30))]);

  it("close_waits_for_a_session_that_is_already_closing", async () => {
    const browser = new SlowCloseBrowser();
    const manager = createBrowserManager({ browser, networkPolicy: { requireContainedProxy: false } });
    await manager.open(owner("s"));
    const closingSession = manager.closeSession("s");
    const closing = manager.close();
    await waitFor(
      () => browser.finish.length,
      (count) => count === 1,
      "the context close to start",
    );
    assert.equal(await settled(closing), false, "the browser may not be closed yet");
    browser.finish[0]?.();
    await closing;
    assert.equal(browser.contexts[0]?.closed, true);
    await closingSession;
  });

  it("close_waits_for_an_idle_session_the_sweep_is_closing", async () => {
    const browser = new SlowCloseBrowser();
    const manager = createBrowserManager({
      browser,
      networkPolicy: { requireContainedProxy: false },
      limits: { idleSessionTtlMs: 10 },
    });
    await manager.open(owner("s"));
    await waitFor(
      () => browser.finish.length,
      (count) => count === 1,
      "the sweep to close the session",
    );
    const closing = manager.close();
    assert.equal(await settled(closing), false);
    browser.finish[0]?.();
    await closing;
    assert.equal(browser.contexts[0]?.closed, true);
  });
});
