// `egress` in package mode: its config, the tenant's proxy, the credential, and the order of closing.
import { afterEach, describe, it, mock } from "bun:test";
import assert from "node:assert/strict";
import {
  type AgentEvent,
  type AgentEventRecord,
  createAgent,
  createMemorySessionStore,
  type OwnershipScope,
  PackageLoadError,
  type RunLedger,
} from "@arnilo/prism";
import {
  bindManifestInstance,
  mockProvider,
  packageConformance,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism/testing";
import toolsBrowser, { type ToolsBrowserConfig } from "../index.js";
import { FakeBrowser } from "./fake-playwright.js";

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

const REF = "env:PRISM_TEST_BROWSER_PROXY";
const CREDENTIAL = "acme-user:hunter2:proxy-secret";

afterEach(() => {
  launched.length = 0;
  delete process.env.PRISM_TEST_BROWSER_PROXY;
});

const contained = { proxyEndpoint: "http://proxy.internal:8080", denyDirectEgress: true } as const;
const load = (config: object) =>
  createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsBrowser(config as ToolsBrowserConfig)] });

/** An agent whose every run calls `browser_open` with a URL once. */
async function browsingAgent(config: ToolsBrowserConfig) {
  const events: AgentEvent[] = [];
  const records: AgentEventRecord[] = [];
  // Only `appendEvent` matters here; every other ledger method accepts and forgets.
  const ledger = new Proxy({} as RunLedger, {
    get: (_target, method) =>
      method === "then"
        ? undefined
        : async (record: AgentEventRecord) => {
            if (method === "appendEvent") records.push(record);
          },
  });
  const round = (id: string) => [
    [providerToolCall(toolCallContent(id, "browser_open", { url: "https://example.com/" })), providerDone()],
    [providerTextDelta("ok"), providerDone()],
  ];
  const agent = await createAgent({
    model: { provider: "mock", model: "m" },
    runLedger: ledger,
    slots: { store: createMemorySessionStore() },
    packages: [mockProvider([...round("c1"), ...round("c2"), ...round("c3")], { id: "mock" }), toolsBrowser(config)],
  });
  return {
    agent,
    async run(id: string, ownership?: OwnershipScope) {
      const session = await agent.session({ id, create: true, ...(ownership === undefined ? {} : { ownership }) });
      const seen = (async () => {
        for await (const event of session.subscribe()) events.push(event);
      })();
      await session.run("go");
      const entries = JSON.stringify(await session.entries());
      await session.close();
      await seen;
      return entries;
    },
    visible: () => JSON.stringify([events, records, agent.inspect()]),
  };
}

describe("toolsBrowser egress config", () => {
  it("removed_fields_fail_validation", async () => {
    await assert.rejects(load({ allowOrigins: ["https://example.com"] }), /unknown key "allowOrigins"/u);
    await assert.rejects(load({ allowLoopback: true }), /unknown key "allowLoopback"/u);
    await assert.rejects(load({ allowPrivateHosts: true }), /unknown key "allowPrivateHosts"/u);
  });

  it("invalid_egress_fails_setup_before_the_launch", async () => {
    await assert.rejects(load({ egress: { denyCidrs: ["10.0.0.0/"] } }), /invalid egress config: egress\.denyCidrs\[0\]/u);
    assert.equal(launched.length, 0);
  });

  it("project_scope_egress_is_refused", async () => {
    const from = (scope: "project" | "user") =>
      createAgent({
        model: { provider: "mock", model: "m" },
        packages: [
          bindManifestInstance(
            toolsBrowser,
            { egress: { allowPrivate: true } },
            { optional: false, source: { kind: "manifest", scope, scopes: { egress: scope } } },
          ),
        ],
      });
    await assert.rejects(from("project"), { code: "config_scope_denied", path: "/egress" });
    await (await from("user")).dispose();
  });

  it("only_one_way_out_can_be_configured", async () => {
    const proxies = { default: { url: "http://egress.test:3128" } };
    for (const config of [
      { directEgress: true, containedProxy: contained },
      { directEgress: true, egress: { proxies } },
      { containedProxy: contained, egress: { proxies } },
      { directEgress: true, containedProxy: contained, egress: { proxies } },
    ]) {
      await assert.rejects(load(config), (error: unknown) => error instanceof PackageLoadError && error.code === "config_invalid");
    }
    for (const config of [
      { directEgress: true, egress: { allow: ["example.com"] } },
      { containedProxy: contained, egress: { allow: ["example.com"] } },
      { directEgress: false, egress: { proxies } },
    ]) {
      await (await load(config)).dispose();
    }
  });

  it("credentials_capability_only_with_a_proxy_credential", async () => {
    const capabilities = async (config: ToolsBrowserConfig) => {
      const agent = await load(config);
      const loaded = agent.inspect().packages.find(({ name }) => name === "@arnilo/prism-tools/browser");
      await agent.dispose();
      return loaded?.capabilities;
    };
    assert.deepEqual(await capabilities({}), []);
    assert.deepEqual(await capabilities({ egress: { proxies: { default: { url: "http://p.test:3128" } } } }), []);
    assert.deepEqual(await capabilities({ egress: { proxies: { byTenant: { acme: { url: "http://p.test:3128", auth: REF } } } } }), [
      "credentials",
    ]);
  });

  it("a_literal_proxy_credential_is_refused_without_repeating_it", async () => {
    await assert.rejects(
      load({ egress: { proxies: { byTenant: { acme: { url: "http://p.test:3128", auth: CREDENTIAL } } } } }),
      (error: { code?: string; message: string }) => {
        assert.equal(error.code, "secret_literal");
        assert.equal(error.message.includes("hunter2"), false);
        return true;
      },
    );
  });

  it("package_conformance_with_proxies", async () => {
    const result = await packageConformance(toolsBrowser({ egress: { proxies: { default: { url: "http://p.test:3128", auth: REF } } } }));
    assert.deepEqual(
      result.checks.filter((check) => !check.ok),
      [],
    );
  });
});

describe("toolsBrowser tenant proxies", () => {
  it("browser_context_gets_the_tenant_proxy", async () => {
    process.env.PRISM_TEST_BROWSER_PROXY = CREDENTIAL;
    const browsing = await browsingAgent({
      egress: { proxies: { default: { url: "http://shared.test:3128" }, byTenant: { acme: { url: "http://acme.test:3128", auth: REF } } } },
    });
    try {
      assert.match(await browsing.run("a", { tenantId: "acme" }), /Opened browser/u);
      assert.match(await browsing.run("b", { tenantId: "beta" }), /Opened browser/u);
      assert.deepEqual(
        launched[0]?.contexts.map((context) => context.createdWith.proxy),
        [
          { server: "http://acme.test:3128", username: "acme-user", password: "hunter2:proxy-secret" },
          { server: "http://shared.test:3128" },
        ],
      );
      assert.equal(browsing.visible().includes("hunter2"), false, "the credential is in no event, ledger record or inspect output");
    } finally {
      await browsing.agent.dispose();
    }
  });

  it("an_unlisted_tenant_is_refused", async () => {
    const browsing = await browsingAgent({ egress: { proxies: { byTenant: { acme: { url: "http://acme.test:3128" } } } } });
    try {
      assert.match(await browsing.run("a", { tenantId: "beta" }), /no proxy is configured for the tenant of this session/u);
      assert.match(await browsing.run("b"), /no proxy is configured for the tenant of this session/u);
      assert.equal(launched[0]?.contexts.length, 0);
    } finally {
      await browsing.agent.dispose();
    }
  });

  it("proxy_auth_never_appears_in_events_or_errors", async () => {
    const browsing = await browsingAgent({ egress: { proxies: { default: { url: "http://shared.test:3128", auth: REF } } } });
    try {
      const unresolved = await browsing.run("a");
      assert.match(unresolved, /the proxy credential of this session did not resolve/u);
      assert.equal(unresolved.includes(REF), false, "the ref is not repeated");
      process.env.PRISM_TEST_BROWSER_PROXY = "hunter2-without-a-user";
      const malformed = await browsing.run("b");
      assert.match(malformed, /must resolve to user:password/u);
      assert.equal(`${malformed}${browsing.visible()}`.includes("hunter2"), false);
      assert.equal(launched[0]?.contexts.length, 0);
    } finally {
      await browsing.agent.dispose();
    }
  });
});

describe("toolsBrowser dispose", () => {
  it("dispose_right_after_session_close_closes_the_context_before_the_browser", async () => {
    const browsing = await browsingAgent({ containedProxy: contained });
    const order: string[] = [];
    const browser = launched[0];
    assert.ok(browser);
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (options) => {
      const context = await newContext(options);
      const close = context.close.bind(context);
      context.close = async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        await close();
        order.push("context");
      };
      return context;
    };
    const closeBrowser = browser.close.bind(browser);
    browser.close = async () => {
      order.push("browser");
      await closeBrowser();
    };
    await browsing.run("s");
    await browsing.agent.dispose();
    assert.deepEqual(order, ["context", "browser"]);
  });
});
