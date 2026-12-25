import { test } from "bun:test";
import assert from "node:assert/strict";
import { createAgent } from "@arnilo/prism";
import { createEgressPolicy, type EgressPolicyConfig } from "@arnilo/prism/net";
import { bindManifestInstance } from "@arnilo/prism/testing";
import { assertEgress, filterEgress } from "../egress.js";
import { createFirecrawlExtractor, createFirecrawlFetch } from "../firecrawl.js";
import toolsWeb, { type ToolsWebConfig } from "../index.js";
import { createNativeFetch } from "../native/fetch.js";
import { citation } from "../normalize.js";
import { fakeObscuraCliPath } from "../obscura/__tests__/fake-cli.js";
import { validateObscuraWebUrl } from "../obscura/cli.js";
import { createObscuraWebTools } from "../obscura/web.js";
import { createWebTools } from "../tools.js";
import type { WebSearchAdapter, WebSearchResponse } from "../types.js";
import { localSite } from "./egress-fixtures.js";

const now = new Date().toISOString();

const refuses = (error: { code?: string; message: string }, host: RegExp) => {
  assert.equal(error.code, "ERR_PRISM_WEB_DOMAIN");
  assert.match(error.message, host);
  return true;
};

test("egress_refusal_is_a_web_error_naming_the_host", () => {
  const policy = createEgressPolicy({ allow: ["example.com", "*.example.com"], block: ["ads.example.com"] });
  assertEgress(policy, "https://www.example.com/page");
  assertEgress(undefined, "https://anything.test/");
  assert.throws(
    () => assertEgress(policy, "https://ads.example.com/page"),
    (error: never) => refuses(error, /ads\.example\.com is blocked/u),
  );
  assert.throws(
    () => assertEgress(policy, "not a url"),
    (error: never) => refuses(error, /not absolute/u),
  );
  assert.deepEqual(filterEgress(policy, [{ url: "https://example.com/" }, { url: "https://other.test/" }]), {
    results: [{ url: "https://example.com/" }],
    filtered: 1,
  });
});

test("egress_allow_filters_search_results", async () => {
  const results = [
    { ...citation("brave", "https://allowed.test/a"), title: "allowed", retrievedAt: now },
    { ...citation("brave", "https://blocked.test/b"), title: "blocked", retrievedAt: now },
  ];
  const search: WebSearchAdapter = {
    provider: "brave",
    supports: new Set(),
    limits: { maxResults: 10 },
    search: async (query): Promise<WebSearchResponse> => ({ provider: "brave", query, results, untrusted: true }),
  };
  const tools = createWebTools({ search, egress: createEgressPolicy({ allow: ["allowed.test"] }) });
  const tool = tools.find((candidate) => candidate.name === "web_search")!;
  assert.match(tool.description ?? "", /host-approved domains/u);
  const result = await tool.execute({ query: "q" }, { sessionId: "s", runId: "r", toolCallId: "c" } as never);
  const value = result.value as { results: Array<{ url: string }>; filtered?: number };
  assert.deepEqual(
    value.results.map((row) => row.url),
    ["https://allowed.test/a"],
  );
  assert.equal(value.filtered, 1);
  const text = (result.content as readonly { text: string }[])[0]?.text;
  assert.ok(!text.includes("blocked.test"), "a filtered result never reaches the rendered text");
});

test("egress_policy_refuses_fetch_and_redirect_hop", async () => {
  const egress = createEgressPolicy({ allow: ["allowed.test"] });
  const requested: string[] = [];
  const fetch = createNativeFetch({
    userAgent: "test",
    egress,
    request: async (url) => {
      requested.push(url.toString());
      return new Response(null, { status: 302, headers: { location: "https://blocked.test/next" } });
    },
  });

  await assert.rejects(fetch.fetch("https://blocked.test/start"), /host blocked\.test is not in the allow list/u);
  assert.deepEqual(requested, [], "a non-permitted first URL makes no request");

  await assert.rejects(fetch.fetch("https://allowed.test/start"), (error: { code?: string; message: string }) => {
    assert.equal(error.code, "ERR_PRISM_WEB_DOMAIN");
    assert.match(error.message, /blocked\.test/u);
    return true;
  });
  assert.deepEqual(requested, ["https://allowed.test/start"], "the hop itself is never requested");
});

test("extra_trailing_dots_do_not_pass_a_blocked_host", async () => {
  const requested: string[] = [];
  const egress = createEgressPolicy({ block: ["blocked.test", "*.blocked.test"] });
  const fetch = createNativeFetch({
    userAgent: "test",
    egress,
    request: async (url) => {
      requested.push(url.toString());
      return new Response(null, { status: 302, headers: { location: "https://blocked.test../next" } });
    },
  });
  for (const url of ["https://blocked.test../", "https://a.blocked.test.../", "https://allowed.test/start"])
    await assert.rejects(fetch.fetch(url), { code: "ERR_PRISM_WEB_DOMAIN" }, url);
  assert.deepEqual(requested, ["https://allowed.test/start"], "neither a first URL nor a hop is requested");
  assert.equal(filterEgress(egress, [{ url: "https://blocked.test../" }]).filtered, 1);
});

const firecrawlJson = (value: unknown) =>
  new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
const scrapeFrom = (metadata: Record<string, unknown>) =>
  createFirecrawlFetch({
    credentials: async () => "key",
    egress: createEgressPolicy({ block: ["evil.example"] }),
    fetch: async () => firecrawlJson({ success: true, data: { markdown: "# page", metadata } }),
  });

test("firecrawl_redirect_to_blocked_domain_fails", async () => {
  // Firecrawl followed the redirect on its side: sourceURL is what was asked for, url is where it landed.
  const fetch = scrapeFrom({ sourceURL: "https://allowed.example/start", url: "https://evil.example/landing" });
  await assert.rejects(fetch.fetch("https://allowed.example/start"), (error: { code?: string; message: string }) => {
    assert.equal(error.code, "ERR_PRISM_WEB_DOMAIN");
    assert.match(error.message, /evil\.example/u);
    return true;
  });
});

test("firecrawl_citation_uses_the_final_url", async () => {
  const landed = await scrapeFrom({ sourceURL: "https://allowed.example/start", url: "https://www.allowed.example/landing#top" }).fetch(
    "https://allowed.example/start",
  );
  assert.equal(landed.url, "https://www.allowed.example/landing", "the final URL, canonical");
  assert.equal(landed.citationId, citation("firecrawl", "https://www.allowed.example/landing").citationId);
  const noRedirectField = await scrapeFrom({ sourceURL: "https://allowed.example/start" }).fetch("https://allowed.example/start");
  assert.equal(noRedirectField.url, "https://allowed.example/start", "sourceURL when Firecrawl reports no final URL");
  await assert.rejects(scrapeFrom({ sourceURL: "https://evil.example/x" }).fetch("https://allowed.example/start"), /evil\.example/u);
});

test("firecrawl_extract_checks_every_source_url", async () => {
  const bodies: unknown[] = [];
  const extractor = (sources: unknown) =>
    createFirecrawlExtractor({
      credentials: async () => "key",
      egress: createEgressPolicy({ block: ["evil.example"] }),
      schema: { type: "object" },
      validator: { validate: () => ({ ok: true, value: {} }) },
      fetch: async (_url: unknown, init?: { body?: unknown }) => {
        bodies.push(JSON.parse(String(init?.body)));
        return firecrawlJson({ success: true, data: { title: "t" }, ...(sources === undefined ? {} : { sources }) });
      },
    } as never);
  const ok = await extractor({ title: ["https://allowed.example/a"] }).extract(["https://allowed.example/a"]);
  assert.deepEqual(ok.data, { title: "t" });
  assert.equal((bodies[0] as { showSources?: boolean }).showSources, true, "sources are asked for under an egress policy");
  await assert.rejects(
    extractor({ title: ["https://allowed.example/a", "https://evil.example/b"] }).extract(["https://allowed.example/a"]),
    /evil\.example/u,
  );
  await assert.rejects(extractor(undefined).extract(["https://allowed.example/a"]), (error: { code?: string }) => {
    assert.equal(error.code, "ERR_PRISM_WEB_DOMAIN", "no sources to check fails closed");
    return true;
  });
});

test("obscura_fetch_description_states_the_redirect_limit", () => {
  const descriptions = (egress?: ReturnType<typeof createEgressPolicy>) =>
    createObscuraWebTools({
      command: process.execPath,
      argsBefore: [fakeObscuraCliPath()],
      ...(egress === undefined ? {} : { egress }),
    }).tools.filter((tool) => tool.name === "web_fetch" || tool.name === "obscura_fetch");
  const withPolicy = descriptions(createEgressPolicy({ block: ["evil.example"] }));
  assert.equal(withPolicy.length, 2);
  for (const tool of withPolicy)
    assert.match(tool.description ?? "", /requested URL only; redirects inside Obscura are not re-checked/u, tool.name);
  for (const tool of descriptions()) assert.doesNotMatch(tool.description ?? "", /redirects inside Obscura/u, "no policy, no note");
});

test("denied_cidr_refuses_a_resolved_public_address", async () => {
  const egress = createEgressPolicy({ allow: ["api.example"], denyCidrs: ["93.184.216.0/24"] });
  const fetch = createNativeFetch({ userAgent: "test", egress, resolver: async () => [{ address: "93.184.216.34", family: 4 }] });
  await assert.rejects(fetch.fetch("https://api.example/x"), /resolved to a denied range/u);
  await assert.rejects(
    validateObscuraWebUrl("https://api.example/x", {
      deniedCidrs: egress.ssrf().deniedCidrs ?? [],
      resolver: async () => [{ address: "93.184.216.34", family: 4 }],
    }),
    (error: { code?: string }) => error.code === "ERR_OBSCURA_SSRF",
  );
});

test("obscura_tools_refuse_a_denied_range_after_resolution", async () => {
  const { tools } = createObscuraWebTools({
    command: process.execPath,
    argsBefore: [fakeObscuraCliPath()],
    egress: createEgressPolicy({ denyCidrs: ["93.184.216.0/24"] }),
    resolver: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  for (const [name, args] of [
    ["web_fetch", { url: "https://example.com/" }],
    ["obscura_fetch", { url: "https://example.com/" }],
    ["obscura_scrape", { urls: ["https://example.com/"] }],
  ] as const) {
    const tool = tools.find((candidate) => candidate.name === name);
    await assert.rejects(
      async () => tool?.execute(args as never, { sessionId: "s", runId: "r", toolCallId: "c" } as never),
      (error: { code?: string }) => error.code === "ERR_OBSCURA_SSRF",
      name,
    );
  }
});

test("loopback_opens_only_with_allowLoopback", async () => {
  const site = await localSite((_request, response) => response.setHeader("content-type", "text/plain").end("local page"));
  try {
    const fetchWith = (config: EgressPolicyConfig) =>
      createNativeFetch({ userAgent: "test", egress: createEgressPolicy(config) }).fetch(`${site.origin}/`);
    assert.equal((await fetchWith({ allowLoopback: true })).markdown, "local page");
    await assert.rejects(fetchWith({ allowPrivate: true }), (error: never) => refuses(error, /loopback host/u));
    await assert.rejects(fetchWith({ allowLoopback: true, denyCidrs: ["127.0.0.0/8"] }), (error: never) => refuses(error, /denied range/u));
    // Loopback is the only plaintext exception: a private address still needs https.
    await assert.rejects(
      createNativeFetch({ userAgent: "test", egress: createEgressPolicy({ allowPrivate: true }) }).fetch("http://10.0.0.5/"),
      /requires https:/u,
    );
  } finally {
    site.close();
  }
});

test("removed_fields_fail_validation", async () => {
  const load = (config: object) =>
    createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsWeb({ backend: "native", ...config } as ToolsWebConfig)] });
  await assert.rejects(load({ domains: { allow: ["a.test"] } }), /unknown key "domains"/u);
  await assert.rejects(load({ egress: { allowOrigins: ["https://a.test"] } }), /unknown key "allowOrigins"/u);
});

test("project_scope_egress_is_refused", async () => {
  const load = (scope: "project" | "user") =>
    createAgent({
      model: { provider: "mock", model: "m" },
      packages: [
        bindManifestInstance(
          toolsWeb,
          { backend: "native", egress: { allowPrivate: true } },
          { optional: false, source: { kind: "manifest", scope, scopes: { backend: scope, egress: scope } } },
        ),
      ],
    });
  await assert.rejects(load("project"), { code: "config_scope_denied", path: "/egress" });
  await (await load("user")).dispose();
});
