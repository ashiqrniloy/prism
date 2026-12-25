/** Stale pages checked with a conditional request, from the cache decorator down to the wire. */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { ToolExecutionContext } from "@arnilo/prism";
import { createEgressPolicy } from "@arnilo/prism/net";
import { createFetchCache, resolveFetchCache, withFetchCache } from "../cache.js";
import {
  createWebTools,
  type FetchCache,
  type WebDocument,
  type WebEgressEntry,
  type WebEgressReport,
  type WebFetchAdapter,
  WebToolError,
} from "../index.js";
import { createNativeFetch, type NativeFetchRequest } from "../native/fetch.js";
import { packageFetchService } from "../service.js";
import { localSite, webAgent } from "./egress-fixtures.js";

const URL_A = "https://example.com/doc";
const text = (body: string, headers: Record<string, string> = {}) =>
  new Response(body, { status: 200, headers: { "content-type": "text/plain", ...headers } });
const unchanged = () => new Response(null, { status: 304 });

/** Native fetch over scripted answers; `sent` has the URL and conditional headers of each request. */
function origin(...answers: (Response | Error)[]) {
  const sent: { readonly url: string; readonly etag: string | null; readonly since: string | null }[] = [];
  const request: NativeFetchRequest = async (url, init) => {
    const headers = new Headers(init.headers);
    sent.push({ url: url.toString(), etag: headers.get("if-none-match"), since: headers.get("if-modified-since") });
    const answer = answers.shift();
    if (answer === undefined) throw new Error("no more answers");
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { sent, native: createNativeFetch({ userAgent: "Prism-Web-Fetch/test", request }) };
}

/** The adapter behind a cache whose clock the test moves. */
function cached(adapter: WebFetchAdapter, config: "memo" | { readonly ttlSeconds: number } = { ttlSeconds: 60 }) {
  const clock = { now: 1_000 };
  const cache = createFetchCache(resolveFetchCache(config === "memo" ? undefined : config), () => clock.now);
  const reports: WebEgressReport[] = [];
  const wrapped = withFetchCache(adapter, cache);
  return {
    cache,
    reports,
    expire: () => {
      clock.now += 3_600_000;
    },
    get: (extra: { readonly refresh?: boolean } = {}, url = URL_A) =>
      wrapped.fetch(url, { sessionId: "s", onEgress: (report) => reports.push(report), ...extra }),
  };
}

const httpError = (code: string) => (error: unknown) => error instanceof WebToolError && error.code === code;

describe("revalidation", () => {
  it("a_page_that_failed_to_convert_in_time_is_downloaded_again", async () => {
    for (const conversionReason of ["timeout", "worker_error", "depth"] as const) {
      const answers = ["flat", "# Good"];
      const sent: (string | null)[] = [];
      const native = createNativeFetch({
        userAgent: "Prism-Web-Fetch/test",
        converter: {
          convert: async () =>
            answers.length === 2
              ? { markdown: answers.shift() ?? "", conversion: "text", conversionReason }
              : { markdown: answers[0] ?? "", conversion: "markdown" },
          close: async () => {},
        },
        request: async (_url, init) => {
          const etag = new Headers(init.headers).get("if-none-match");
          sent.push(etag);
          return etag === null ? new Response("<html>x</html>", { headers: { "content-type": "text/html", etag: '"1"' } }) : unchanged();
        },
      });
      const { get } = cached(native);
      assert.equal((await get()).markdown, "flat");
      const again = await get({ refresh: true });
      // A page that is too deep stays too deep, so only that one is checked with the conditional request.
      const expected = conversionReason === "depth" ? ["flat", [null, '"1"']] : ["# Good", [null, null]];
      assert.deepEqual([again.markdown, sent], expected, conversionReason);
    }
  });

  it("stale_entry_with_etag_is_revalidated_and_304_reuses_it", async () => {
    const lastModified = "Wed, 21 Oct 2026 07:28:00 GMT";
    const { native, sent } = origin(text("page", { etag: 'W/"abc"', "last-modified": lastModified }), unchanged());
    const { get, expire, reports } = cached(native);
    const first = await get();
    assert.deepEqual(first.validators, { url: URL_A, etag: 'W/"abc"', lastModified });
    expire();
    const second = await get();
    assert.deepEqual(sent, [
      { url: URL_A, etag: null, since: null },
      { url: URL_A, etag: 'W/"abc"', since: lastModified },
    ]);
    assert.deepEqual([second.markdown, second.cached, second.cachedAgeMs, second.revalidated], ["page", true, 0, true]);
    // The request is on record as a 304, with the size and hash of the page that was used.
    assert.deepEqual(reports[1], {
      url: URL_A,
      finalUrl: URL_A,
      redirects: [],
      status: 304,
      revalidated: true,
      bytes: 4,
      sha256: createHash("sha256").update("page").digest("hex"),
      contentType: "text/plain",
    });
    const third = await get();
    assert.equal(sent.length, 2, "the 304 made the entry fresh again");
    assert.deepEqual([third.cached, third.revalidated], [true, undefined], "and the flag is not stored with it");
  });

  it("changed_page_replaces_the_entry", async () => {
    const { native, sent } = origin(text("old", { etag: '"1"' }), text("new", { etag: '"2"' }), unchanged());
    const { get, expire, reports } = cached(native);
    await get();
    expire();
    const changed = await get();
    assert.deepEqual([changed.markdown, changed.cached, changed.revalidated], ["new", undefined, undefined]);
    assert.deepEqual([reports[1]?.status, reports[1]?.revalidated], [200, undefined]);
    expire();
    assert.equal((await get()).markdown, "new");
    assert.equal(sent[2]?.etag, '"2"');
  });

  it("refresh_with_validators_revalidates", async () => {
    const { native, sent } = origin(text("page", { etag: '"1"' }), unchanged());
    const { get } = cached(native);
    await get();
    const refreshed = await get({ refresh: true });
    assert.equal(sent[1]?.etag, '"1"', "a fresh entry is checked too");
    assert.equal(refreshed.revalidated, true);
  });

  it("entry_without_validators_is_refetched_after_ttl", async () => {
    const { native, sent } = origin(text("one"), text("two"));
    const { get, expire, cache } = cached(native);
    await get();
    expire();
    assert.equal(cache.read("s", URL_A), undefined);
    assert.equal(cache.readAny?.("s", URL_A), undefined, "it could save nothing, so it is not kept");
    assert.equal((await get()).markdown, "two");
    assert.deepEqual([sent[1]?.etag, sent[1]?.since], [null, null]);
  });

  it("a_failed_check_is_an_error_and_not_stale_content", async () => {
    const { native, sent } = origin(
      text("page", { etag: '"1"' }),
      new Response("down", { status: 503 }),
      new Error("connection reset"),
      unchanged(),
    );
    const { get, expire, reports } = cached(native);
    await get();
    expire();
    await assert.rejects(get(), httpError("ERR_PRISM_WEB_HTTP_STATUS"));
    await assert.rejects(get(), httpError("ERR_PRISM_WEB_REQUEST"));
    assert.deepEqual(
      reports.slice(1).map(({ status, error, sha256 }) => [status, error, sha256]),
      [
        [503, "ERR_PRISM_WEB_HTTP_STATUS", undefined],
        [undefined, "ERR_PRISM_WEB_REQUEST", undefined],
      ],
    );
    assert.equal((await get()).revalidated, true, "the entry can still be checked later");
    assert.equal(sent.length, 4);
  });

  it("validators_go_only_to_the_url_that_sent_them", async () => {
    const moved = (location: string) => new Response(null, { status: 302, headers: { location } });
    const { native, sent } = origin(
      moved("https://one.example/final"),
      text("page", { etag: '"1"' }),
      // The second time the page redirects to another host, which must not see the first one's validator.
      moved("https://two.example/final"),
      text("other", { etag: '"9"' }),
      moved("https://two.example/final"),
      unchanged(),
    );
    const { get, expire, reports } = cached(native);
    await get();
    expire();
    assert.equal((await get()).markdown, "other");
    expire();
    assert.equal((await get()).revalidated, true);
    assert.deepEqual(
      sent.map(({ url, etag }) => [new URL(url).host, etag]),
      [
        ["example.com", null],
        ["one.example", null],
        ["example.com", null],
        ["two.example", null],
        ["example.com", null],
        ["two.example", '"9"'],
      ],
    );
    assert.deepEqual([reports[2]?.finalUrl, reports[2]?.redirects], ["https://two.example/final", ["https://two.example/final"]]);
  });

  it("a_304_that_was_not_asked_for_is_an_error", async () => {
    const plain = origin(unchanged());
    await assert.rejects(plain.native.fetch(URL_A), httpError("ERR_PRISM_WEB_REDIRECT"));
    const { native, sent } = origin(
      text("page", { etag: '"1"' }),
      new Response(null, { status: 302, headers: { location: "/else" } }),
      unchanged(),
    );
    const { get, expire } = cached(native);
    await get();
    expire();
    await assert.rejects(get(), httpError("ERR_PRISM_WEB_REDIRECT"));
    assert.equal(sent[2]?.etag, null);
  });

  it("unusable_validators_are_dropped", async () => {
    const long = `"${"x".repeat(256)}"`;
    const first = await origin(text("a", { etag: long, "last-modified": "yesterday\tevening" })).native.fetch(URL_A);
    assert.equal(first.validators, undefined);
    const second = await origin(text("a", { etag: long, "last-modified": "yesterday" })).native.fetch(URL_A);
    assert.deepEqual(second.validators, { url: URL_A, lastModified: "yesterday" });
    // A host cache may hold anything, so the values are checked again before they are sent.
    const { native, sent } = origin(text("a"));
    await native.revalidate?.(URL_A, { url: URL_A, etag: '"a"\r\nx-evil: 1', lastModified: "x".repeat(300) });
    assert.deepEqual(sent, [{ url: URL_A, etag: null, since: null }]);
  });

  it("the_implicit_memo_revalidates_without_annotations", async () => {
    const { native, sent } = origin(text("page", { etag: '"1"' }), unchanged());
    const { get, expire } = cached(native, "memo");
    const first = await get();
    expire();
    assert.deepEqual(await get(), first, "no cached, no revalidated");
    assert.equal(sent.length, 2);
  });

  it("parallel_callers_share_one_check", async () => {
    let checks = 0;
    const adapter: WebFetchAdapter = {
      provider: "native",
      fetch: async (url) => ({ ...page(url), validators: { url, etag: '"1"' } }),
      revalidate: async () => {
        checks += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return "not_modified";
      },
    };
    const { get, expire, reports } = cached(adapter);
    await get();
    expire();
    const both = await Promise.all([get(), get()]);
    assert.equal(checks, 1);
    assert.deepEqual(
      both.map(({ revalidated }) => revalidated),
      [true, true],
    );
    // This adapter reports nothing itself, so the cache reports the 304 for it; the second caller sent no request.
    assert.deepEqual(
      reports.map(({ status, cached }) => [status, cached]),
      [
        [304, undefined],
        [undefined, true],
      ],
    );
  });

  it("a_host_cache_without_the_new_members_fetches_in_full", async () => {
    const { native, sent } = origin(text("one", { etag: '"1"' }), text("two", { etag: '"1"' }));
    const store = new Map<string, WebDocument>();
    const host: FetchCache = {
      annotated: true,
      read: () => undefined,
      write: (_session, url, document) => void store.set(url, document),
      dropSession: () => {},
    };
    const fetch = withFetchCache(native, host);
    await fetch.fetch(URL_A, { sessionId: "s" });
    assert.equal((await fetch.fetch(URL_A, { sessionId: "s" })).markdown, "two");
    assert.equal(sent[1]?.etag, null);
  });

  it("the_service_revalidates_behind_the_egress_policy", async () => {
    for (const egress of [undefined, createEgressPolicy({ allow: ["example.com"] })]) {
      const { native, sent } = origin(text("page", { etag: '"1"' }), unchanged());
      const service = packageFetchService(native, egress, createFetchCache(resolveFetchCache({ ttlSeconds: 60 })), 1_000);
      await service.fetch(URL_A, { sessionId: "s" });
      assert.equal((await service.fetch(URL_A, { sessionId: "s", refresh: true })).revalidated, true);
      assert.equal(sent.length, 2);
      if (egress !== undefined)
        await assert.rejects(service.fetch("https://other.example/", { sessionId: "s", refresh: true }), /allow list/u);
    }
  });

  it("a_check_of_a_kept_page_still_asks_the_policy", async () => {
    const { native, sent } = origin(unchanged());
    const cache = createFetchCache(resolveFetchCache({ ttlSeconds: 60 }));
    // A cache that the host shares can hold a page from before the policy.
    cache.write("s", URL_A, { ...page(URL_A), validators: { url: URL_A, etag: '"1"' } });
    const service = packageFetchService(native, createEgressPolicy({ block: ["example.com"] }), cache, 1_000);
    await assert.rejects(service.fetch(URL_A, { sessionId: "s", refresh: true }), httpError("ERR_PRISM_WEB_DOMAIN"));
    assert.equal(sent.length, 0);
  });

  it("web_fetch_shows_the_check_and_hides_the_validators", async () => {
    const { native } = origin(text("page", { etag: '"1"' }), unchanged());
    const [tool] = createWebTools({ fetch: native, cache: createFetchCache(resolveFetchCache({ ttlSeconds: 60 })) });
    const context = { sessionId: "s", runId: "r", toolCallId: "c" } as ToolExecutionContext;
    assert.ok(tool);
    const first = await tool.execute({ url: URL_A }, context);
    const second = await tool.execute({ url: URL_A, refresh: true }, context);
    for (const result of [first, second]) assert.equal(Object.hasOwn(result.value as object, "validators"), false);
    assert.equal((second.value as WebDocument).revalidated, true);
    assert.match(JSON.stringify(second.content), /confirmed that this cached page has not changed/u);
    const [entry] = (second.metadata?.webEgress ?? []) as readonly WebEgressEntry[];
    assert.deepEqual([entry?.status, entry?.revalidated, entry?.cached], [304, true, false], "a request was sent");
  });

  it("a_304_crosses_the_real_socket", async () => {
    const seen: (string | undefined)[] = [];
    const site = await localSite((request, response) => {
      seen.push(request.headers["if-none-match"]);
      response.setHeader("etag", '"v1"');
      if (request.headers["if-none-match"] === '"v1"') return void response.writeHead(304).end();
      response.setHeader("content-type", "text/plain").end("the page body");
    });
    const web = await webAgent({ egress: { allowLoopback: true }, cache: { ttlSeconds: 60 } });
    try {
      const args = { url: `${site.origin}/page` };
      await web.run([
        { tool: "web_fetch", args },
        { tool: "web_fetch", args: { ...args, refresh: true } },
      ]);
      assert.deepEqual(seen, [undefined, '"v1"']);
      const [full, check] = web.entries();
      assert.deepEqual([full?.status, check?.status, check?.revalidated], [200, 304, true]);
      assert.equal(check?.sha256, full?.sha256);
    } finally {
      await web.agent.dispose();
      site.close();
    }
  });
});

function page(url: string): WebDocument {
  return { citationId: url, provider: "native", url, markdown: "page", retrievedAt: "", untrusted: true };
}
