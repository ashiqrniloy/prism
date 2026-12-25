import { afterAll, afterEach, beforeAll, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, type ToolExecutionContext } from "@arnilo/prism";
import { createEgressPolicy } from "@arnilo/prism/net";
import { createFetchCache, resolveFetchCache } from "../cache.js";
import toolsWeb, { createNativeFetch, createWebTools, type ToolsWebConfig } from "../index.js";
import { TARGET, tlsTarget, webAgent } from "./egress-fixtures.js";

const CREDENTIAL = "acme-user:hunter2-proxy-secret";
const REF = "env:PRISM_TEST_WEB_PROXY";
const page = (path: string) => ({ tool: "web_fetch", args: { url: `${TARGET}${path}` } });

describe("egress.proxies on native fetches", () => {
  let target: Awaited<ReturnType<typeof tlsTarget>>;

  beforeAll(async () => {
    target = await tlsTarget((request, response) => {
      if (request.url === "/start") return void response.writeHead(302, { location: "/landed" }).end();
      response.setHeader("content-type", "text/plain").end(`page ${request.url}`);
    });
  });
  afterAll(() => target.close());
  afterEach(() => {
    delete process.env.PRISM_TEST_WEB_PROXY;
  });

  it("tenant_proxy_is_selected_by_ownership", async () => {
    process.env.PRISM_TEST_WEB_PROXY = CREDENTIAL;
    const [acme, shared] = [await target.proxy(), await target.proxy()];
    const web = await webAgent({
      egress: { proxies: { default: { url: shared.url }, byTenant: { acme: { url: acme.url, auth: REF } } } },
    });
    try {
      await web.run([page("/start")], { session: "a", ownership: { tenantId: "acme" } });
      assert.equal(acme.heads.length, 2, "both hops of the redirect use the tenant's proxy");
      assert.match(acme.heads[0] ?? "", /^CONNECT 93\.184\.216\.34:443 HTTP\/1\.1\r\n/u);
      assert.match(acme.heads[0] ?? "", new RegExp(`Proxy-Authorization: Basic ${btoa(CREDENTIAL)}`, "u"));
      assert.equal(shared.heads.length, 0);

      await web.run([page("/b")], { session: "b", ownership: { tenantId: "beta" } });
      await web.run([page("/c")], { session: "c" });
      assert.deepEqual([acme.heads.length, shared.heads.length], [2, 2], "every other caller uses the default");
      assert.deepEqual(
        web.entries().map(({ finalUrl, status }) => [finalUrl, status]),
        [
          [`${TARGET}/landed`, 200],
          [`${TARGET}/b`, 200],
          [`${TARGET}/c`, 200],
        ],
      );
    } finally {
      await web.agent.dispose();
    }
  });

  it("proxy_auth_never_appears_in_events_or_errors", async () => {
    process.env.PRISM_TEST_WEB_PROXY = CREDENTIAL;
    const proxy = await target.proxy("HTTP/1.1 407 Proxy Authentication Required\r\nX-Echo: hunter2-proxy-secret\r\n\r\n");
    const web = await webAgent({ egress: { proxies: { default: { url: proxy.url, auth: REF } } } });
    try {
      await web.run([page("/a")]);
      assert.equal(proxy.heads.length, 1);
      const failed = web.events.find((event) => event.type === "tool.completed");
      assert.match(JSON.stringify(failed), /407/u, "the error names the proxy's status");
      const visible = JSON.stringify([web.events, web.records, web.agent.inspect()]);
      for (const secret of ["hunter2", CREDENTIAL, btoa(CREDENTIAL)]) assert.equal(visible.includes(secret), false);
    } finally {
      await web.agent.dispose();
    }
  });

  it("an_unresolved_proxy_credential_fails_the_fetch_and_sends_nothing", async () => {
    const proxy = await target.proxy();
    const web = await webAgent({ egress: { proxies: { default: { url: proxy.url, auth: REF } } } });
    try {
      await web.run([page("/a")]);
      assert.equal(proxy.heads.length, 0);
      assert.equal(web.entries()[0]?.error, "ERR_PRISM_WEB_REQUEST");
    } finally {
      await web.agent.dispose();
    }
  });

  it("a_literal_proxy_credential_is_refused_without_repeating_it", async () => {
    const create = (auth: string) =>
      createAgent({
        model: { provider: "mock", model: "m" },
        packages: [toolsWeb({ backend: "native", egress: { proxies: { byTenant: { acme: { url: "http://proxy.test:3128", auth } } } } })],
      });
    await assert.rejects(create(CREDENTIAL), (error: { code?: string; message: string }) => {
      assert.equal(error.code, "secret_literal");
      assert.match(error.message, /byTenant\/acme\/auth/u);
      assert.equal(error.message.includes("hunter2"), false);
      return true;
    });
  });

  it("proxy_cannot_reach_a_denied_target", async () => {
    const proxy = await target.proxy();
    let credentials = 0;
    const fetchFrom = (address: string) =>
      createNativeFetch({
        userAgent: "test",
        egress: createEgressPolicy({ denyCidrs: ["93.184.216.0/24"], proxies: { default: { url: proxy.url, auth: REF } } }),
        proxyCredential: async () => {
          credentials += 1;
          return CREDENTIAL;
        },
        resolver: async () => [{ address, family: 4 }],
      }).fetch("https://target.test/");
    await assert.rejects(fetchFrom("10.0.0.5"), /private or non-public/u);
    await assert.rejects(fetchFrom("93.184.216.34"), /denied range/u);
    assert.deepEqual([proxy.heads.length, credentials], [0, 0], "refused before the credential and the proxy are touched");
  });

  it("the_tool_context_itself_is_the_credential_caller", async () => {
    const proxy = await target.proxy();
    const callers: unknown[] = [];
    const [tool] = createWebTools({
      fetch: createNativeFetch({
        userAgent: "test",
        egress: createEgressPolicy({ proxies: { byTenant: { acme: { url: proxy.url, auth: REF } } } }),
        proxyCredential: async (ref, caller) => {
          assert.equal(ref, REF);
          callers.push(caller);
          return CREDENTIAL;
        },
      }),
    });
    const context = { sessionId: "s", runId: "r", toolCallId: "c", session: { id: "s", ownership: { tenantId: "acme" } } };
    await tool?.execute({ url: `${TARGET}/x` }, context as unknown as ToolExecutionContext);
    assert.equal(callers.length, 1);
    assert.equal(callers[0], context, "the kernel finds the session and principal by this object's identity");
  });

  it("a_cached_page_of_one_tenant_does_not_answer_another", async () => {
    const asked: string[] = [];
    const [tool] = createWebTools({
      cache: createFetchCache(resolveFetchCache({ ttlSeconds: 60 })),
      fetch: createNativeFetch({
        userAgent: "test",
        request: async (url) => {
          asked.push(url.href);
          return new Response("x", { headers: { "content-type": "text/plain" } });
        },
      }),
    });
    const as = (tenantId: string) =>
      ({ sessionId: "s", runId: "r", toolCallId: "c", session: { id: "s", ownership: { tenantId } } }) as unknown as ToolExecutionContext;
    for (const tenant of ["acme", "acme", "beta"]) await tool?.execute({ url: `${TARGET}/x` }, as(tenant));
    assert.equal(asked.length, 2);
  });

  it("a_backend_that_bypasses_the_proxies_is_noted", async () => {
    process.env.PRISM_TEST_WEB_PROXY = "key";
    const notes = async (config: ToolsWebConfig) => {
      const agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsWeb(config)] });
      try {
        return agent.inspect().statusNotes.filter((note) => note.message.startsWith("egress.proxies"));
      } finally {
        await agent.dispose();
      }
    };
    const egress = { proxies: { default: { url: "http://proxy.test:3128" } } };
    const both = await notes({ backend: "brave", apiKey: REF, fetch: { backend: "firecrawl", apiKey: REF }, egress });
    assert.equal(both.length, 1);
    assert.equal(both[0]?.level, "warn");
    assert.match(both[0]?.message ?? "", /brave and firecrawl requests do not go through/u);
    assert.equal((await notes({ backend: "native", egress })).length, 0);
    assert.equal((await notes({ backend: "brave", apiKey: REF, egress: { allow: ["a.test"] } })).length, 0);
  });
});
