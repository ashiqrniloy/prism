/** `cache.searchTtlSeconds`: one search answer per session, tenant, backend and set of arguments. */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, type JsonObject, type ToolExecutionContext } from "@arnilo/prism";
import { createEgressPolicy, type EgressPolicy } from "@arnilo/prism/net";
import { createFetchCache, resolveFetchCache } from "../cache.js";
import type { ToolsWebCacheConfig } from "../config.js";
import { createWebTools, toolsWeb, type WebSearchAdapter, type WebSearchResponse, WebToolError } from "../index.js";
import { fakeObscuraCliPath } from "../obscura/__tests__/fake-cli.js";
import { createObscuraWebTools } from "../obscura/web.js";

const context = { sessionId: "s", runId: "r", toolCallId: "c" } as ToolExecutionContext;

function answer(query: string, ...urls: readonly string[]): WebSearchResponse {
  const results = urls.map((url) => ({ citationId: url, provider: "brave" as const, url, title: url, retrievedAt: "" }));
  return { provider: "brave", query, results, untrusted: true };
}

function setup(config: Partial<ToolsWebCacheConfig> | undefined = { searchTtlSeconds: 60 }) {
  const clock = { now: 1_000 };
  const cache = createFetchCache(resolveFetchCache({ ttlSeconds: 600, ...config }), () => clock.now);
  const calls: string[] = [];
  const state: { fail: boolean; egress?: EgressPolicy } = { fail: false };
  const search: WebSearchAdapter = {
    provider: "brave",
    supports: new Set(["freshness", "includeDomains", "country", "offset"]),
    search: async (query) => {
      calls.push(query);
      if (state.fail) throw new WebToolError("ERR_PRISM_WEB_RESPONSE", "provider down");
      return answer(query, "https://a.example/", "https://b.example/");
    },
  };
  const run = async (args: JsonObject, call: Partial<ToolExecutionContext> = {}) => {
    const [tool] = createWebTools({ search, cache, ...(state.egress === undefined ? {} : { egress: state.egress }) });
    assert.ok(tool);
    const result = await tool.execute(args, { ...context, ...call } as ToolExecutionContext);
    const [block] = result.content as readonly { readonly text: string }[];
    return { value: result.value as WebSearchResponse, text: block?.text ?? "" };
  };
  return { cache, calls, clock, state, run };
}

describe("search cache", () => {
  it("search_cache_hits_within_ttl_and_drops_with_session", async () => {
    const { run, calls, clock, cache } = setup();
    const first = await run({ query: "bun  release" });
    assert.equal(first.value.cached, undefined);
    assert.equal(first.text.includes("cached"), false);
    clock.now += 60_000;
    const second = await run({ query: " bun release " });
    assert.equal(calls.length, 1);
    assert.equal(second.value.cached, true);
    assert.deepEqual(second.value.results, first.value.results);
    assert.match(second.text, /These results were cached 1m ago\.$/u);
    clock.now += 1;
    await run({ query: "bun release" });
    assert.equal(calls.length, 2, "past the TTL it searches again");
    cache.dropSession("s");
    await run({ query: "bun release" });
    assert.equal(calls.length, 3, "a closed session keeps nothing");
  });

  it("every_argument_session_and_tenant_is_part_of_the_key", async () => {
    const { run, calls } = setup();
    const tenant = (tenantId: string) => ({ session: { ownership: { tenantId } } }) as unknown as Partial<ToolExecutionContext>;
    const searches: [JsonObject, Partial<ToolExecutionContext>?][] = [
      [{ query: "q" }],
      [{ query: "Q" }],
      [{ query: "q", count: 3 }],
      [{ query: "q", freshness: "day" }],
      [{ query: "q", include_domains: ["a.example", "b.example"] }],
      [{ query: "q", country: "de" }],
      [{ query: "q", offset: 1 }],
      [{ query: "q" }, { sessionId: "other" }],
      [{ query: "q" }, tenant("acme")],
      [{ query: "q" }, tenant("globex")],
    ];
    for (const [args, call] of searches) assert.equal((await run(args, call)).value.cached, undefined);
    assert.equal(calls.length, searches.length);
    for (const [args, call] of searches) assert.equal((await run(args, call)).value.cached, true);
    // The same search in other words: the default count and offset, and the domains in another order.
    assert.equal((await run({ query: "q", count: 10, offset: 0 })).value.cached, true);
    assert.equal((await run({ query: "q", include_domains: ["B.example", "a.example"] })).value.cached, true);
  });

  it("the_egress_policy_filters_every_hit", async () => {
    const { run, calls, state } = setup();
    assert.equal((await run({ query: "q" })).value.results.length, 2);
    state.egress = createEgressPolicy({ block: ["b.example"] });
    const { value, text } = await run({ query: "q" });
    assert.equal(calls.length, 1);
    assert.deepEqual([value.results.map(({ url }) => url), value.filtered, value.cached], [["https://a.example/"], 1, true]);
    assert.equal(text.includes("b.example"), false);
  });

  it("a_failed_search_is_not_cached", async () => {
    const { run, calls, state } = setup();
    state.fail = true;
    await assert.rejects(run({ query: "q" }), /provider down/u);
    state.fail = false;
    assert.equal((await run({ query: "q" })).value.cached, undefined);
    assert.equal(calls.length, 2);
  });

  it("without_search_ttl_nothing_is_cached", async () => {
    const { run, calls, cache } = setup({});
    await run({ query: "q" });
    assert.equal((await run({ query: "q" })).value.cached, undefined);
    assert.equal(calls.length, 2);
    assert.deepEqual([cache.readSearch, cache.writeSearch], [undefined, undefined]);
    assert.throws(() => resolveFetchCache({ ttlSeconds: 1, searchTtlSeconds: 0 }), /cache\.searchTtlSeconds/u);
  });

  it("searches_and_pages_share_one_budget", async () => {
    const { run, cache } = setup({ searchTtlSeconds: 60, maxEntries: 2 });
    const page = { citationId: "p", provider: "native" as const, url: "p", markdown: "p", retrievedAt: "", untrusted: true as const };
    cache.write("s", "https://p.example/", page);
    await run({ query: "one" });
    await run({ query: "two" });
    assert.equal(cache.read("s", "https://p.example/"), undefined, "the oldest entry goes, whatever its kind");
    const tight = createFetchCache(resolveFetchCache({ ttlSeconds: 60, searchTtlSeconds: 60, maxBytes: 100 }));
    tight.writeSearch?.("s", "k", answer("q", `https://${"x".repeat(200)}.example/`));
    assert.equal(tight.readSearch?.("s", "k"), undefined, "an answer over the budget is not stored");
    tight.write("s", "k", page);
    assert.equal(tight.readSearch?.("s", "k"), undefined, "a page never answers a search");
  });

  it("obscura_searches_use_the_same_cache", async () => {
    let lookups = 0;
    const { tools } = createObscuraWebTools({
      command: process.execPath,
      argsBefore: [fakeObscuraCliPath()],
      limits: { timeoutMs: 5_000 },
      resolver: async () => {
        lookups += 1;
        return [{ address: "93.184.216.34", family: 4 }];
      },
      cache: createFetchCache(resolveFetchCache({ ttlSeconds: 60, searchTtlSeconds: 60 })),
    });
    const tool = tools.find(({ name }) => name === "web_search");
    const first = await tool?.execute({ query: "node" }, context);
    const second = await tool?.execute({ query: "node" }, context);
    assert.equal(lookups, 1, "the second search starts no process");
    assert.deepEqual(second?.value, { ...(first?.value as object), cached: true });
  });

  it("package_config_accepts_a_search_ttl", async () => {
    const model = { provider: "mock", model: "m" };
    const agent = await createAgent({
      model,
      packages: [toolsWeb({ backend: "native", cache: { ttlSeconds: 60, searchTtlSeconds: 30 } })],
    });
    await agent.dispose();
    for (const bad of [
      { cache: { ttlSeconds: 60, searchTtlSeconds: 0 } },
      { fetch: { maxBatchUrls: 0 } },
      { fetch: { batchConcurrency: 0 } },
    ])
      await assert.rejects(
        createAgent({ model, packages: [toolsWeb({ backend: "native", ...bad })] }),
        /searchTtlSeconds|maxBatchUrls|batchConcurrency/u,
      );
  });
});
