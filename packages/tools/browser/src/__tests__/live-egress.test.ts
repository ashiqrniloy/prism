/**
 * Real Chromium behind per-tenant proxies. Gated by PRISM_LIVE_PLAYWRIGHT=1 or PRISM_TEST_PLAYWRIGHT=1; run it in its
 * own process, because other files of this package replace `playwright-core` with a fake. The proxies answer for the
 * `.test` names themselves, so nothing leaves the machine and no name is resolved.
 */
import { afterAll, afterEach, beforeAll, describe, it } from "bun:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createEgressPolicy, parseProxyCredential } from "@arnilo/prism/net";
import { type BrowserManager, createBrowserManager, type PlaywrightBrowser } from "../index.js";

const enabled = process.env.PRISM_LIVE_PLAYWRIGHT === "1" || process.env.PRISM_TEST_PLAYWRIGHT === "1";
const CREDENTIAL = "acme-user:hunter2:secret";

/** A forward proxy that is also the origin server. `requests` has what it was asked for after authentication. */
async function startProxy(credential?: string) {
  const requests: string[] = [];
  const expected = credential === undefined ? undefined : `Basic ${Buffer.from(credential).toString("base64")}`;
  const server = http.createServer((request, response) => {
    if (expected !== undefined && request.headers["proxy-authorization"] !== expected) {
      response.writeHead(407, { "proxy-authenticate": 'Basic realm="egress"' }).end();
      return;
    }
    const url = new URL(request.url ?? "");
    requests.push(url.href);
    if (url.pathname === "/hop") return void response.writeHead(302, { location: "/landed" }).end();
    if (url.pathname === "/bad-hop") return void response.writeHead(302, { location: "http://denied.test/" }).end();
    response.setHeader("content-type", "text/html").end(`<title>t</title><h1>${url.host}${url.pathname}</h1>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

describe.skipIf(!enabled)("live tenant proxies", () => {
  let browser: PlaywrightBrowser;
  let acme: Awaited<ReturnType<typeof startProxy>>;
  let beta: Awaited<ReturnType<typeof startProxy>>;
  let manager: BrowserManager | undefined;
  const owner = (tenantId: string) => ({ sessionId: tenantId, runId: "r", ownership: { tenantId } });

  beforeAll(async () => {
    const { chromium } = await import("playwright-core");
    browser = (await chromium.launch({ headless: true, args: ["--disable-dev-shm-usage"] })) as unknown as PlaywrightBrowser;
    [acme, beta] = [await startProxy(CREDENTIAL), await startProxy()];
  });
  afterEach(async () => {
    await manager?.close();
  });
  afterAll(async () => {
    acme?.close();
    beta?.close();
    await browser?.close?.();
  });

  function open(): BrowserManager {
    const egress = createEgressPolicy({
      allow: ["site.test"],
      proxies: { byTenant: { acme: { url: acme.url, auth: "env:UNUSED" }, beta: { url: beta.url } } },
    });
    manager = createBrowserManager({
      browser,
      networkPolicy: { egress },
      contextOptions: ({ owner: { ownership } }) => {
        const proxy = egress.proxyFor(ownership);
        if (!proxy) return undefined;
        return { proxy: { server: proxy.url, ...(proxy.auth ? parseProxyCredential(CREDENTIAL) : {}) } };
      },
    });
    return manager;
  }

  it("each_tenant_browses_through_its_own_proxy_with_its_credential", async () => {
    const live = open();
    const opened = await live.open(owner("acme"), { url: "http://site.test/hop" });
    assert.equal(opened.url, "http://site.test/landed", "an allowed redirect hop is followed");
    assert.match((await live.snapshot(owner("acme"))).ariaSnapshot, /site\.test\/landed/u);
    await live.open(owner("beta"), { url: "http://site.test/b" });
    assert.deepEqual(
      acme.requests.filter((url) => !url.endsWith("/favicon.ico")),
      ["http://site.test/hop", "http://site.test/landed"],
    );
    assert.deepEqual(
      beta.requests.filter((url) => !url.endsWith("/favicon.ico")),
      ["http://site.test/b"],
    );
  });

  it("a_redirect_to_a_denied_host_never_reaches_the_proxy", async () => {
    const live = open();
    await assert.rejects(live.open(owner("beta"), { url: "http://site.test/bad-hop" }), { code: "ERR_PRISM_BROWSER_POLICY" });
    assert.equal(
      beta.requests.some((url) => url.includes("denied.test")),
      false,
    );
  });
});
