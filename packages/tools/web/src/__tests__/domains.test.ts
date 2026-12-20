import { test } from "bun:test";
import assert from "node:assert/strict";
import { createDomainPolicy } from "../domains.js";
import { createFirecrawlExtractor, createFirecrawlFetch } from "../firecrawl.js";
import { createNativeFetch } from "../native/fetch.js";
import { citation } from "../normalize.js";
import { fakeObscuraCliPath } from "../obscura/__tests__/fake-cli.js";
import { createObscuraWebTools } from "../obscura/web.js";
import { createWebTools } from "../tools.js";
import type { WebSearchAdapter, WebSearchResponse } from "../types.js";

const now = new Date().toISOString();

test("domain_block_wins_over_allow", () => {
  const policy = createDomainPolicy({ allow: ["example.com", "*.example.com"], block: ["ads.example.com", "*.tracked.test"] });
  assert.equal(policy.allows("https://example.com/page"), true);
  assert.equal(policy.allows("https://www.example.com/page"), true);
  assert.equal(policy.allows("https://ads.example.com/page"), false, "block wins over an allowed parent");
  assert.equal(policy.allows("https://x.tracked.test/"), false);
  assert.equal(policy.allows("https://other.test/"), false, "an allow list permits nothing else");
  assert.throws(
    () => policy.assert("https://ads.example.com/page"),
    (error: { code?: string; message: string }) => {
      assert.equal(error.code, "ERR_PRISM_WEB_DOMAIN");
      assert.match(error.message, /ads\.example\.com/u);
      return true;
    },
  );
});

test("domain_matching_normalizes_hosts", () => {
  const policy = createDomainPolicy({ allow: ["EXAMPLE.com.", "*.bücher.example"] });
  assert.equal(policy.allows("https://example.com/"), true, "case and a trailing dot normalize");
  assert.equal(policy.allows("https://shop.bücher.example/"), true, "an IDN entry matches an IDN URL");
  assert.equal(policy.allows("https://shop.xn--bcher-kva.example/"), true, "and the punycode form of the same host");

  const wildcard = createDomainPolicy({ allow: ["*.example.com"] });
  assert.equal(wildcard.allows("https://a.example.com/"), true);
  assert.equal(wildcard.allows("https://example.com/"), false, "`*.` matches subdomains, not the apex");
  assert.equal(wildcard.allows("https://evil-example.com/"), false, "a look-alike suffix is not a subdomain");
  assert.equal(wildcard.allows("https://example.com.evil.test/"), false);
});

test("domain_policy_rejects_unusable_entries", () => {
  assert.throws(() => createDomainPolicy({ allow: ["https://example.com/x"] }), /bare hostname/u);
  assert.throws(() => createDomainPolicy({ block: ["exa*mple.com"] }), /leading/u);
  assert.throws(() => createDomainPolicy({ allow: [""] }), /empty hostname/u);
  assert.throws(() => createDomainPolicy({ allow: Array.from({ length: 257 }, (_, i) => `h${i}.test`) }), /256/u);
});

test("domain_allow_filters_search_results", async () => {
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
  const tools = createWebTools({ search, domains: createDomainPolicy({ allow: ["allowed.test"] }) });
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

test("domain_policy_refuses_fetch_and_redirect_hop", async () => {
  const domains = createDomainPolicy({ allow: ["allowed.test"] });
  const requested: string[] = [];
  const fetch = createNativeFetch({
    userAgent: "test",
    domains,
    request: async (url) => {
      requested.push(url.toString());
      return new Response(null, { status: 302, headers: { location: "https://blocked.test/next" } });
    },
  });

  await assert.rejects(fetch.fetch("https://blocked.test/start"), /does not permit blocked\.test/u);
  assert.deepEqual(requested, [], "a non-permitted first URL makes no request");

  await assert.rejects(fetch.fetch("https://allowed.test/start"), (error: { code?: string; message: string }) => {
    assert.equal(error.code, "ERR_PRISM_WEB_DOMAIN");
    assert.match(error.message, /blocked\.test/u);
    return true;
  });
  assert.deepEqual(requested, ["https://allowed.test/start"], "the hop itself is never requested");
});

const firecrawlJson = (value: unknown) =>
  new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
const scrapeFrom = (metadata: Record<string, unknown>) =>
  createFirecrawlFetch({
    credentials: async () => "key",
    domains: createDomainPolicy({ block: ["evil.example"] }),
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
      domains: createDomainPolicy({ block: ["evil.example"] }),
      schema: { type: "object" },
      validator: { validate: () => ({ ok: true, value: {} }) },
      fetch: async (_url: unknown, init?: { body?: unknown }) => {
        bodies.push(JSON.parse(String(init?.body)));
        return firecrawlJson({ success: true, data: { title: "t" }, ...(sources === undefined ? {} : { sources }) });
      },
    } as never);
  const ok = await extractor({ title: ["https://allowed.example/a"] }).extract(["https://allowed.example/a"]);
  assert.deepEqual(ok.data, { title: "t" });
  assert.equal((bodies[0] as { showSources?: boolean }).showSources, true, "sources are asked for under a domain policy");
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
  const descriptions = (domains?: ReturnType<typeof createDomainPolicy>) =>
    createObscuraWebTools({
      command: process.execPath,
      argsBefore: [fakeObscuraCliPath()],
      ...(domains === undefined ? {} : { domains }),
    }).tools.filter((tool) => tool.name === "web_fetch" || tool.name === "obscura_fetch");
  const withPolicy = descriptions(createDomainPolicy({ block: ["evil.example"] }));
  assert.equal(withPolicy.length, 2);
  for (const tool of withPolicy)
    assert.match(tool.description ?? "", /requested URL only; redirects inside Obscura are not re-checked/u, tool.name);
  for (const tool of descriptions()) assert.doesNotMatch(tool.description ?? "", /redirects inside Obscura/u, "no policy, no note");
});
