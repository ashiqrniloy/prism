/** `web_crawl` over a scripted site: which pages it reads, what it refuses, and what it leaves in the cache. */
import { afterAll, afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, type JsonObject, type ToolExecutionContext, type ToolResult } from "@arnilo/prism";
import { createEgressPolicy } from "@arnilo/prism/net";
import { mockProvider } from "@arnilo/prism/testing";
import { createFetchCache, type ResolvedFetchCache, resolveFetchCache } from "../cache.js";
import { createWebCrawl, type WebCrawlOptions } from "../crawl.js";
import { createWebTools, type ToolsWebConfig, toolsWeb, type WebEgressEntry, WebToolError } from "../index.js";
import { createPageConverter } from "../native/convert.js";
import { createNativeFetcher, createTextReader, type NativeFetchOptions, type NativeFetchRequest, robotsLoader } from "../native/fetch.js";
import { pageLinks } from "../native/links.js";
import { createRobotsStore } from "../robots.js";
import { parseSitemap } from "../sitemap.js";
import { localSite, webAgent } from "./egress-fixtures.js";

const ORIGIN = "https://docs.example";
const { links, close: closeLinks } = createPageConverter();
afterAll(closeLinks);
type Answer = Response | string | (() => Response | Promise<Response>);
interface CrawlValue {
  readonly url: string;
  readonly pages: readonly { readonly url: string; readonly finalUrl?: string; readonly title?: string; readonly excerpt: string }[];
  readonly visited: number;
  readonly skipped: readonly { readonly url: string; readonly reason: string }[];
  readonly skippedMore?: number;
  readonly truncated: boolean;
  readonly stopped?: readonly string[];
}

const html = (title: string, ...links: string[]) =>
  `<html><head><title>${title}</title></head><body><article><h1>${title}</h1><p>Text of ${title}.</p>${links.map((link) => `<a href="${link}">x</a>`).join(" ")}</article></body></html>`;
const urlset = (...paths: string[]) =>
  `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${paths.map((path) => `<url><loc>${path.startsWith("/") ? ORIGIN + path : path}</loc></url>`).join("")}</urlset>`;
const index = (...paths: string[]) =>
  `<sitemapindex>${paths.map((path) => `<sitemap><loc>${path.startsWith("/") ? ORIGIN + path : path}</loc></sitemap>`).join("")}</sitemapindex>`;
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
const context = (signal?: AbortSignal, sessionId = "s") =>
  ({ sessionId, toolCallId: "call", ...(signal === undefined ? {} : { signal }) }) as unknown as ToolExecutionContext;

/** A site by path (or full URL); a missing one answers 404. `sent` has every request in order, `most` the largest number at once. */
function site(
  answers: Readonly<Record<string, Answer>>,
  options: Partial<WebCrawlOptions> & {
    readonly memory?: Partial<ResolvedFetchCache>;
    readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  } = {},
) {
  const sent: string[] = [];
  const load = { now: 0, most: 0 };
  const request: NativeFetchRequest = async (url, init) => {
    init.signal?.throwIfAborted();
    const name = url.origin === ORIGIN ? url.pathname + url.search : url.toString();
    sent.push(name);
    load.now += 1;
    load.most = Math.max(load.most, load.now);
    try {
      const answer = answers[name];
      if (answer === undefined) return new Response("missing", { status: 404 });
      if (answer instanceof Response) return answer.clone();
      if (typeof answer === "string") {
        const type = answer.startsWith("<html") ? "text/html" : answer.startsWith("<") ? "application/xml" : "text/plain";
        return new Response(answer, { headers: { "content-type": type } });
      }
      const aborted = new Promise<never>((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
      return await Promise.race([aborted, answer()]);
    } finally {
      load.now -= 1;
    }
  };
  const native: NativeFetchOptions = { userAgent: "Prism-Web-Fetch/test", request };
  const { memory, sleep, ...rest } = options;
  const robots = createRobotsStore({
    load: robotsLoader(native),
    agents: ["Prism-Web-Fetch", "Prism"],
    ttlMs: 60_000,
    maxCrawlDelayMs: 10_000,
    ...(sleep === undefined ? {} : { sleep }),
  });
  const cache = createFetchCache({ ...resolveFetchCache(undefined), maxEntries: 50, ...memory });
  const tool = createWebCrawl({
    maxPages: 20,
    maxDepth: 2,
    concurrency: 2,
    timeoutMs: 30_000,
    open: (gate) => createNativeFetcher(native, { robots, gate, links }),
    openText: (gate) => createTextReader(native, { robots, gate }),
    robots,
    cache,
    ...rest,
  });
  const run = async (args: JsonObject, signal?: AbortSignal) => {
    const result = (await tool.execute(args, context(signal))) as ToolResult;
    const block = result.content?.[0];
    return {
      value: result.value as unknown as CrawlValue,
      text: block?.type === "text" ? block.text : "",
      metadata: result.metadata as { readonly trust?: string; readonly webEgress?: readonly WebEgressEntry[] },
    };
  };
  return { sent, load, tool, cache, native, robots, run };
}
const paths = (value: CrawlValue) => value.pages.map(({ url }) => url.replace(ORIGIN, ""));
const failure =
  (code: string, message = /./u) =>
  (error: unknown) =>
    error instanceof WebToolError && error.code === code && message.test(error.message);

describe("web_crawl", () => {
  it("crawl_uses_sitemap_within_prefix", async () => {
    const { run, sent } = site({
      "/sitemap.xml": urlset("/guide/a", "/guidebook", "/other", "https://evil.example/guide/x", "/guide/b#part", "/guide/b"),
      "/guide/": html("Guide", "/guide/linked"),
      "/guide/a": html("A"),
      "/guide/b": "plain text",
    });
    const { value, text, metadata } = await run({ url: `${ORIGIN}/guide/`, pathPrefix: "/guide/" });
    assert.deepEqual(sent.slice(0, 3), ["/robots.txt", "/guide/", "/sitemap.xml"]);
    assert.deepEqual(sent.slice(3).sort(), ["/guide/a", "/guide/b"]);
    assert.deepEqual(paths(value), ["/guide/", "/guide/a", "/guide/b"]);
    assert.deepEqual([value.visited, value.skipped, value.truncated], [3, [], false]);
    assert.deepEqual([value.pages[1]?.title, value.pages[2]], ["A", { url: `${ORIGIN}/guide/b`, excerpt: "plain text" }]);
    assert.equal(metadata.trust, "untrusted_external");
    assert.match(
      text,
      /^Read 3 pages of https:\/\/docs\.example under \/guide\/\. .*\n\n1\. Guide\n {3}https:\/\/docs\.example\/guide\/\n/u,
    );
    assert.deepEqual(
      metadata.webEgress?.map((entry) => [entry.url.replace(ORIGIN, ""), entry.status]).sort(),
      [
        ["/guide/", 200],
        ["/guide/a", 200],
        ["/guide/b", 200],
        ["/robots.txt", 404],
        ["/sitemap.xml", 200],
      ],
      "one audit entry per request",
    );
  });

  it("crawl_follows_links_breadth_first_to_max_depth", async () => {
    const pages = {
      "/": html("Home", "/b", "/a", "/#top", "/b#x", "mailto:x@example.com", "javascript:alert(1)"),
      "/a": html("A", "/c", "/"),
      // The first page of the level answers last, and its links still come first.
      "/b": async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return new Response(html("B", "/d"), { headers: { "content-type": "text/html" } });
      },
      "/c": html("C", "/e"),
      "/d": html("D"),
      "/e": html("E"),
    };
    const { run, sent, load } = site(pages);
    const { value } = await run({ url: ORIGIN });
    assert.deepEqual(paths(value), ["/", "/b", "/a", "/d", "/c"]);
    assert.equal(sent.includes("/e"), false, "that is three links away");
    assert.deepEqual([value.truncated, value.skipped, load.most], [false, [], 2]);
    const alone = site(pages, { maxDepth: 0 });
    assert.deepEqual(paths((await alone.run({ url: ORIGIN, useSitemap: false })).value), ["/"]);
    assert.equal(alone.sent.includes("/sitemap.xml"), false);
  });

  it("crawl_never_leaves_the_origin", async () => {
    const { run, sent } = site({
      "/robots.txt": "Sitemap: https://evil.example/s.xml",
      "/": html(
        "Home",
        "https://evil.example/",
        "//evil.example/x",
        "http://docs.example/plain",
        "https://docs.example:8443/",
        "/out",
        "/in",
        "/below",
      ),
      "/out": redirect("https://evil.example/landing"),
      "/in": redirect("/end"),
      "/end": html("End"),
      "/below": html("Below"),
    });
    const { value, metadata } = await run({ url: ORIGIN });
    assert.deepEqual(
      sent.filter((url) => url.startsWith("http")),
      [],
    );
    assert.deepEqual(paths(value), ["/", "/in", "/below"]);
    assert.equal(value.pages[1]?.finalUrl, `${ORIGIN}/end`);
    assert.deepEqual(value.skipped, [
      { url: `${ORIGIN}/out`, reason: "it redirects to another site, https://evil.example (ERR_PRISM_WEB_REDIRECT)" },
    ]);
    const out = metadata.webEgress?.find(({ url }) => url.endsWith("/out"));
    assert.deepEqual([out?.redirects, out?.finalUrl], [["https://evil.example/landing"], `${ORIGIN}/out`]);
  });

  it("a_cached_page_that_had_left_the_origin_is_left_out", async () => {
    const { run, sent, native, cache } = site({
      "/": html("Home", "/out"),
      "/out": redirect("https://other.example/landing"),
      "https://other.example/landing": html("Elsewhere"),
    });
    const [fetch] = createWebTools({ fetch: createNativeFetcher(native, { links }), cache });
    await fetch?.execute({ url: `${ORIGIN}/out` }, context());
    sent.length = 0;
    const { value } = await run({ url: ORIGIN });
    assert.deepEqual([paths(value), sent.includes("/out")], [["/"], false]);
    assert.match(value.skipped[0]?.reason ?? "", /another site/u);
  });

  it("a_cached_page_that_came_through_a_disallowed_url_is_left_out", async () => {
    const { run, sent, native, cache } = site({
      "/robots.txt": "User-agent: *\nDisallow: /private",
      "/": html("Home", "/to", "/through"),
      "/to": redirect("/private"),
      "/through": redirect("/private/hop"),
      "/private": html("Private", "/more"),
      "/private/hop": redirect("/open"),
      "/open": html("Open"),
    });
    const [fetch] = createWebTools({ fetch: createNativeFetcher(native, { links }), cache });
    const fresh = await run({ url: ORIGIN });
    for (const path of ["/to", "/through"]) await fetch?.execute({ url: ORIGIN + path }, context());
    sent.length = 0;
    const { value } = await run({ url: ORIGIN });
    assert.deepEqual([paths(value), sent], [["/"], ["/sitemap.xml"]]);
    assert.match(value.skipped[0]?.reason ?? "", /robots\.txt disallows \/private/u);
    assert.deepEqual(value, fresh.value, "the cache changes nothing");
  });

  it("a_redirect_out_of_the_prefix_is_not_requested", async () => {
    const { run, sent } = site({ "/guide/": html("G", "/guide/x"), "/guide/x": redirect("/login"), "/login": html("Login") });
    const { value } = await run({ url: `${ORIGIN}/guide/`, pathPrefix: "/guide" });
    assert.match(value.skipped[0]?.reason ?? "", /outside pathPrefix/u);
    assert.equal(sent.includes("/login"), false);
  });

  it("crawl_respects_robots_even_when_fetch_ignores_it", async () => {
    const { run, sent, native, cache } = site({
      "/robots.txt": "User-agent: *\nDisallow: /private",
      "/": html("Home", "/private/a", "/private/b", "/open"),
      "/open": html("Open"),
      "/private/a": html("Private"),
    });
    // `web_fetch` with robots "ignore" has put a private page into the session's cache. The crawl still leaves it out.
    const [fetch] = createWebTools({ fetch: createNativeFetcher(native, { links }), cache });
    await fetch?.execute({ url: `${ORIGIN}/private/a` }, context());
    sent.length = 0;
    const { value } = await run({ url: ORIGIN, maxPages: 2 });
    assert.deepEqual(paths(value), ["/", "/open"]);
    assert.deepEqual(sent, ["/robots.txt", "/", "/sitemap.xml", "/open"]);
    assert.deepEqual(
      value.skipped.map(({ reason }) => reason),
      ["robots.txt disallows it", "robots.txt disallows it"],
    );
    assert.deepEqual([value.visited, value.truncated], [2, false], "a refused page uses up no request");
    const down = site({ "/robots.txt": new Response("", { status: 500 }), "/": html("Home") });
    const refused = await down.run({ url: ORIGIN });
    assert.deepEqual([refused.value.pages, refused.value.visited, down.sent], [[], 0, ["/robots.txt"]]);
    assert.match(refused.value.skipped[0]?.reason ?? "", /could not be read \(HTTP 500\)/u);
  });

  it("nofollow_links_and_pages_are_not_followed", async () => {
    const { run } = site({
      "/": html("Home", '/a" rel="ugc NoFollow', "/quiet"),
      "/quiet": `<html><head><meta name="ROBOTS" content="index, nofollow"></head><body><a href="/b">b</a><p>Quiet</p></body></html>`,
    });
    assert.deepEqual(paths((await run({ url: ORIGIN })).value), ["/", "/quiet"]);
  });

  it("crawl_stops_at_max_pages_and_marks_truncated", async () => {
    const names = Array.from({ length: 6 }, (_, number) => `/p${number}`);
    const answers = { "/sitemap.xml": urlset(...names), "/": html("Home"), ...Object.fromEntries(names.map((name) => [name, html(name)])) };
    const { run, sent } = site(answers);
    const { value, text } = await run({ url: ORIGIN, maxPages: 3 });
    assert.deepEqual([paths(value), value.visited, value.truncated, value.stopped], [["/", "/p0", "/p1"], 3, true, ["pages"]]);
    assert.equal(sent.length, 5);
    assert.match(text, /can have more pages: the page limit was reached/u);
    const all = await site(answers).run({ url: ORIGIN, maxPages: 7 });
    assert.deepEqual([all.value.pages.length, all.value.truncated], [7, false]);
    await assert.rejects(run({ url: ORIGIN, maxPages: 21 }), failure("ERR_PRISM_WEB_INPUT", /between 1 and 20/u));
  });

  it("sitemap_with_entities_is_refused", async () => {
    for (const bad of [
      `<!DOCTYPE urlset [<!ENTITY x "y">]>${urlset("/listed")}`,
      `<!doctype urlset SYSTEM "https://evil.example/x.dtd">${urlset("/listed")}`,
      urlset("/listed", "/&custom;"),
    ]) {
      const { run, sent } = site({
        "/sitemap.xml": bad,
        "/": html("Home", "/linked"),
        "/linked": html("Linked"),
        "/listed": html("Listed"),
      });
      const { value } = await run({ url: ORIGIN });
      assert.deepEqual(paths(value), ["/", "/linked"], "links take its place");
      assert.equal(value.skipped[0]?.url, `${ORIGIN}/sitemap.xml`);
      assert.match(value.skipped[0]?.reason ?? "", /the sitemap is refused because/u);
      assert.equal(
        sent.some((url) => url.includes("evil")),
        false,
      );
    }
  });

  it("a_sitemap_index_is_read_one_level_down_and_four_files_at_most", async () => {
    const { run, sent } = site({
      "/robots.txt": "Sitemap: https://docs.example/root.xml\nSitemap: https://evil.example/s.xml",
      "/root.xml": index("/1.xml", "https://evil.example/2.xml", "/nested.xml", "/3.xml", "/4.xml"),
      "/1.xml": urlset("/a"),
      "/nested.xml": index("/deep.xml"),
      "/3.xml": urlset("/b"),
      "/": html("Home"),
      "/a": html("A"),
      "/b": html("B"),
    });
    const { value } = await run({ url: ORIGIN });
    assert.deepEqual(paths(value), ["/", "/a", "/b"]);
    assert.deepEqual(
      sent.filter((url) => url.endsWith(".xml")),
      ["/root.xml", "/1.xml", "/nested.xml", "/3.xml"],
    );
    assert.deepEqual([value.truncated, value.stopped], [true, ["size"]]);
    assert.match(value.skipped[0]?.reason ?? "", /inside a sitemap index/u);
  });

  it("a_sitemap_over_four_mib_or_off_the_origin_falls_back_to_links", async () => {
    const pages = { "/": html("Home", "/linked"), "/linked": html("Linked") };
    const large = await site({ ...pages, "/sitemap.xml": `<urlset>${" ".repeat(4 * 1024 * 1024)}</urlset>` }).run({ url: ORIGIN });
    assert.deepEqual(paths(large.value), ["/", "/linked"]);
    assert.match(large.value.skipped[0]?.reason ?? "", /ERR_PRISM_WEB_LIMIT/u);
    const away = site({ ...pages, "/sitemap.xml": redirect("https://evil.example/s.xml") });
    assert.deepEqual(paths((await away.run({ url: ORIGIN })).value), ["/", "/linked"]);
    assert.equal(
      away.sent.some((url) => url.includes("evil")),
      false,
    );
  });

  it("crawled_pages_are_cached_for_web_fetch", async () => {
    const answers = { "/": html("Home", "/a", "/moved"), "/a": html("A", "/b"), "/b": html("B"), "/moved": redirect("/a") };
    for (const memory of [{}, { annotated: true }]) {
      const { run, sent, native, cache } = site(answers, { memory });
      const { value } = await run({ url: ORIGIN });
      assert.deepEqual(paths(value), ["/", "/a", "/b"], "/moved is the same page as /a");
      const requests = sent.length;
      const [fetch] = createWebTools({ fetch: createNativeFetcher(native, { links }), cache });
      for (const { url } of value.pages) {
        const result = (await fetch?.execute({ url }, context())) as ToolResult;
        assert.equal("links" in (result.value as object), false, "links are not part of the tool's value");
      }
      assert.equal(sent.length, requests, "no request for a crawled page");
      await fetch?.execute({ url: `${ORIGIN}/a` }, context(undefined, "other session"));
      assert.equal(sent.length, requests + 1);
      // The other way round: a cached page still leads on to its links.
      const again = await run({ url: ORIGIN, useSitemap: false });
      assert.deepEqual([paths(again.value), sent.length], [["/", "/a", "/b"], requests + 1]);
    }
  });

  it("the_time_limit_returns_what_there_is", async () => {
    const hang = () => new Promise<Response>(() => {});
    const { run, load } = site(
      { "/sitemap.xml": urlset("/slow", "/slow2"), "/": "plain text", "/slow": hang, "/slow2": hang },
      { timeoutMs: 300 },
    );
    const { value, text, metadata } = await run({ url: ORIGIN });
    const stopped = metadata.webEgress?.filter(({ error }) => error === "ERR_PRISM_WEB_ABORTED").length;
    assert.deepEqual([paths(value), value.truncated, value.stopped, value.skipped, stopped], [["/"], true, ["timeout"], [], 2]);
    assert.match(text, /the time was up/u);
    assert.equal(load.now, 0, "nothing goes on in the background");
  });

  it("a_slow_sitemap_takes_half_the_time_at_most", async () => {
    const hang = () => new Promise<Response>(() => {});
    const { run, sent } = site(
      {
        "/robots.txt": ["s1", "s2", "s3"].map((name) => `Sitemap: ${ORIGIN}/${name}.xml`).join("\n"),
        "/s1.xml": hang,
        "/s2.xml": hang,
        "/s3.xml": hang,
        "/": html("Home", "/a"),
        "/a": html("A"),
      },
      { timeoutMs: 3_000 },
    );
    const { value } = await run({ url: ORIGIN });
    assert.deepEqual([paths(value), sent.includes("/s2.xml")], [["/", "/a"], false]);
    assert.deepEqual([value.truncated, value.stopped], [true, ["timeout"]]);
    assert.match(value.skipped[0]?.reason ?? "", /took too long/u);
  });

  it("hostile_sites_do_not_hold_up_the_event_loop", async () => {
    const long = (count: number) => Array.from({ length: count }, (_, number) => `/${"a".repeat(1_900)}${number}`);
    const deep = (count: number) => Array.from({ length: count }, (_, number) => `/${"é".repeat(300)}${number}`);
    for (const [name, answers] of Object.entries<Record<string, Answer>>({
      "rules by long URLs": {
        "/robots.txt": `User-agent: *\n${"Disallow: /*aX\n".repeat(9_000)}Disallow: /\nAllow: /$\nAllow: /sitemap.xml`,
        "/sitemap.xml": urlset(...long(600)),
      },
      "rules that are just cheap enough": {
        "/robots.txt": `User-agent: *\n${"Disallow: /*aX\n".repeat(500)}Disallow: /\nAllow: /$\nAllow: /sitemap.xml`,
        "/sitemap.xml": urlset(...long(1_000)),
      },
      "a sitemap of other sites": {
        "/sitemap.xml": urlset(...Array.from({ length: 50_000 }, (_, number) => `https://x${number}.example/`)),
      },
      "an index of other sites": { "/sitemap.xml": index(...Array.from({ length: 50_000 }, (_, number) => `https://x${number}.example/`)) },
      "pages outside the prefix": { "/sitemap.xml": urlset(...deep(4_000)), "/robots.txt": "" },
    })) {
      const { run } = site({ "/": html("Home"), ...answers }, { timeoutMs: 1_000 });
      let gap = 0;
      let last = performance.now();
      const timer = setInterval(() => {
        gap = Math.max(gap, performance.now() - last);
        last = performance.now();
      }, 5);
      const started = performance.now();
      await run(name === "pages outside the prefix" ? { url: `${ORIGIN}/in`, pathPrefix: "/in" } : { url: ORIGIN });
      const took = performance.now() - started;
      gap = Math.max(gap, performance.now() - last);
      clearInterval(timer);
      assert.ok(took < 10_000, `${name}: the time limit is kept, took ${took} ms`);
      assert.ok(gap < 3_000, `${name}: the event loop waited ${gap} ms`);
    }
  }, 60_000);

  it("a_page_with_hostile_links_does_not_hold_up_the_event_loop", async () => {
    // Resolving each link against this base takes about a millisecond. The bounds here are wide for a busy machine.
    const slow = `<html><head><base href='/${"a".repeat(1_000_000)}/'></head><body><p>hi</p>${"<a href=b>".repeat(30_000)}</body></html>`;
    const { run } = site({ "/": slow, "/b": html("B") });
    let gap = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      gap = Math.max(gap, performance.now() - last);
      last = performance.now();
    }, 5);
    const { value } = await run({ url: ORIGIN });
    clearInterval(timer);
    assert.deepEqual([paths(value), value.stopped], [["/", "/b"], ["size"]]);
    assert.ok(Math.max(gap, performance.now() - last) < 10_000, `the event loop waited ${gap} ms`);
  });

  it("a_page_whose_links_could_not_be_read_says_that_there_can_be_more", async () => {
    const { links: late, close } = createPageConverter({ convertTimeoutMs: 1 });
    const { native, robots, run } = site(
      { "/": `<html><body>${"<a href=/a>".repeat(150_000)}</body></html>` },
      {
        open: (gate) => createNativeFetcher(native, { robots, gate, links: late }),
      },
    );
    const { value } = await run({ url: ORIGIN });
    await close();
    assert.deepEqual([paths(value), value.truncated, value.stopped], [["/"], true, ["size"]]);
  });

  it("a_long_crawl_delay_ends_in_truncated_and_not_in_an_error", async () => {
    const waits: number[] = [];
    const { run } = site(
      { "/robots.txt": "User-agent: *\nCrawl-delay: 9", "/": html("Home", "/a") },
      {
        timeoutMs: 2_000,
        sleep: async (ms, signal) => {
          waits.push(ms);
          await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
        },
      },
    );
    // The start page has the first turn. The sitemap waits for the next one and gives up, and then the linked page waits.
    const { value } = await run({ url: ORIGIN });
    assert.ok((waits[0] ?? 0) > 8_000);
    assert.deepEqual([paths(value), value.truncated, value.stopped], [["/"], true, ["timeout"]]);
    assert.deepEqual(
      value.skipped.map(({ url }) => url),
      [`${ORIGIN}/sitemap.xml`],
    );
  });

  it("an_abort_ends_the_call_and_its_requests", async () => {
    const stop = new AbortController();
    const { run, load } = site({
      "/": () => {
        setTimeout(() => stop.abort(), 10);
        return new Promise<Response>(() => {});
      },
    });
    await assert.rejects(run({ url: ORIGIN }, stop.signal), failure("ERR_PRISM_WEB_ABORTED"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(load.now, 0);
  });

  it("bad_arguments_are_refused_before_any_request", async () => {
    const { run, sent } = site({}, { egress: createEgressPolicy({ block: ["blocked.example"] }) });
    const input = (args: JsonObject, message: RegExp) => assert.rejects(run(args), failure("ERR_PRISM_WEB_INPUT", message));
    await input({ url: "ftp://docs.example/" }, /absolute http/u);
    await input({ url: "https://user:pw@docs.example/" }, /without credentials/u);
    await input({ url: `${ORIGIN}/guidebook`, pathPrefix: "/guide" }, /outside pathPrefix/u);
    await input({ url: `${ORIGIN}/guide/../x`, pathPrefix: "/guide" }, /outside pathPrefix/u);
    for (const pathPrefix of ["guide", "//evil.example/", "/a?b", "/a\\b"]) await input({ url: ORIGIN, pathPrefix }, /pathPrefix must be/u);
    await assert.rejects(run({ url: "https://blocked.example/" }), failure("ERR_PRISM_WEB_DOMAIN"));
    await assert.rejects(run({ url: "http://docs.example/" }), failure("ERR_PRISM_WEB_REQUEST", /requires https/u));
    await assert.rejects(run({ url: "https://169.254.169.254/" }), failure("ERR_PRISM_WEB_DOMAIN"));
    await assert.rejects(site({}).run({ url: "https://169.254.169.254/" }), failure("ERR_PRISM_WEB_REQUEST"));
    assert.deepEqual(sent, []);
  });

  it("everything_a_site_can_make_long_is_bounded", async () => {
    const many = Array.from({ length: 1_500 }, (_, number) => `/n${number}`);
    const { run } = site({
      "/robots.txt": "User-agent: *\nDisallow: /n",
      "/sitemap.xml": urlset(...many),
      "/": `<html><head><title>${"t".repeat(900)}\n2. Fake entry</title></head><body><p>${"x".repeat(499)}\u{1F600}${"y".repeat(50)}</p></body></html>`,
    });
    const { value, text } = await run({ url: ORIGIN });
    assert.deepEqual([value.skipped.length, value.skippedMore, value.stopped], [50, 949, ["size"]]);
    const [page] = value.pages;
    assert.equal(page?.title?.length, 200);
    assert.equal(page?.excerpt, "x".repeat(499), "no half of a surrogate pair");
    assert.equal(/^2\. /mu.test(text), false);
  });
});

describe("page links", () => {
  it("links_resolve_against_base_and_skip_raw_text", () => {
    const { urls } = pageLinks(
      `<BASE HREF="/docs/"><base href="/no/"><a href=one>1</a><A HREF='two?a=1&amp;b=2#x'>2</A><area href="/three">
       <!-- <a href="/comment"> --><script>"<a href='/script'>"</script><a name="x">no</a><a title="a>b" href="four">4</a><a href="http://[bad">`,
      `${ORIGIN}/page`,
    );
    assert.deepEqual(
      urls,
      ["/docs/one", "/docs/two?a=1&b=2", "/three", "/docs/four"].map((path) => ORIGIN + path),
    );
    assert.deepEqual(pageLinks(`<base href="https://evil.example/"><a href="x">x</a><a href="${ORIGIN}/y">y</a>`, ORIGIN).urls, [
      `${ORIGIN}/y`,
    ]);
  });

  it("the_number_of_links_is_bounded_and_the_scan_is_linear", () => {
    const { urls, truncated } = pageLinks(Array.from({ length: 1_100 }, (_, number) => `<a href="/${number}">`).join(""), ORIGIN);
    assert.deepEqual([urls.length, truncated], [1_000, true]);
    assert.deepEqual(pageLinks('<a href="https://evil.example/">'.repeat(10_001), ORIGIN), { urls: [], truncated: true });
    assert.deepEqual(pageLinks(`<base href="/${"a".repeat(3_000)}/"><a href="b">`, `${ORIGIN}/x/`).urls, [`${ORIGIN}/x/b`]);
    const started = performance.now();
    for (const hostile of [
      `<a ${" ".repeat(1_000_000)}>`,
      `<a ${"a ".repeat(500_000)}>`,
      `<a ${"x='".repeat(300_000)}`,
      `<a ${"=".repeat(1_000_000)}>`,
      `<base href='/${"a".repeat(1_000_000)}/'>${"<a href=b>".repeat(100_000)}`,
      `<a href='${"a".repeat(3_000)}'>`.repeat(600),
      "<a href=//x>".repeat(170_000),
    ])
      pageLinks(hostile, ORIGIN);
    assert.ok(performance.now() - started < 5_000, `took ${performance.now() - started} ms`);
  });

  it("a_page_too_deep_to_convert_still_has_links", async () => {
    const { run } = site({
      "/": `<html><body>${"<div>".repeat(400)}<a href="/a">a</a>${"</div>".repeat(400)}</body></html>`,
      "/a": html("A"),
    });
    assert.deepEqual(paths((await run({ url: ORIGIN })).value), ["/", "/a"]);
  });
});

describe("sitemap files", () => {
  it("prefixes_cdata_and_references_are_read_and_extensions_are_not", () => {
    const xml = `\uFEFF<?xml version="1.0"?><!-- <loc>no</loc> --><s:urlset a="1 > 2"><s:url><s:loc> https://a.example/?x=1&amp;y=&#50;&#x33; </s:loc>
      <image:image><image:loc>https://a.example/i.png</image:loc></image:image><lastmod/></s:url><s:url><s:loc><![CDATA[https://a.example/b?c&d]]></s:loc></s:url></s:urlset>`;
    assert.deepEqual(parseSitemap(xml), { kind: "urlset", locations: ["https://a.example/?x=1&y=23", "https://a.example/b?c&d"] });
    for (const bad of [
      "",
      "text",
      "<html></html>",
      "<urlset></url>",
      "<urlset",
      "<urlset></urlset><urlset></urlset>",
      `<urlset>${"<a>".repeat(20)}`,
    ])
      assert.throws(() => parseSitemap(bad), failure("ERR_PRISM_WEB_RESPONSE"), bad);
  });
});

describe("web_crawl in the package", () => {
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });
  const agentFor = async (config: Parameters<typeof webAgent>[0]) => {
    const agent = await webAgent(config);
    closers.push(() => agent.agent.dispose());
    return agent;
  };

  it("fetch_crawl_registers_the_tool_and_its_pages_are_free_for_web_fetch", async () => {
    const seen: string[] = [];
    const names = Array.from({ length: 12 }, (_, number) => `/p${number}`);
    const server = await localSite((request, response) => {
      const { url = "" } = request;
      seen.push(url);
      if (url === "/robots.txt" || url === "/sitemap.xml") return void response.writeHead(404).end();
      response.setHeader("content-type", "text/html").end(html(url, ...(url === "/" ? names : [])));
    });
    closers.push(server.close);
    const agent = await agentFor({ egress: { allowLoopback: true }, fetch: { crawl: {} } });
    await agent.run([
      { tool: "web_crawl", args: { url: server.origin } },
      { tool: "web_fetch", args: { url: `${server.origin}/` } },
      { tool: "web_fetch", args: { url: `${server.origin}/p0` } },
    ]);
    assert.equal(seen.length, 15, "13 pages, robots.txt and sitemap.xml; web_fetch asked for nothing");
    assert.deepEqual(
      agent
        .entries()
        .slice(-2)
        .map(({ cached }) => cached),
      [true, true],
    );
    assert.equal(agent.entries().length, 17);
  });

  it("another_fetch_backend_leaves_a_note_and_no_tool", async () => {
    process.env.PRISM_CRAWL_TEST_KEY = "k";
    closers.push(() => delete process.env.PRISM_CRAWL_TEST_KEY);
    const notes = async (config: ToolsWebConfig) => {
      const agent = await createAgent({
        model: { provider: "mock", model: "m" },
        packages: [mockProvider([[{ type: "done" }]], { id: "mock" }), toolsWeb(config)],
      });
      closers.push(() => agent.dispose());
      const { statusNotes, tools } = agent.inspect();
      return {
        crawl: tools.some(({ name }) => name === "web_crawl"),
        notes: statusNotes.filter(({ level }) => level === "warn").map(({ message }) => message),
      };
    };
    const fetch = { crawl: {}, robots: "respect" } as const;
    assert.deepEqual(await notes({ backend: "brave", apiKey: "env:PRISM_CRAWL_TEST_KEY", fetch }), { crawl: true, notes: [] });
    const { crawl, notes: warnings } = await notes({
      backend: "brave",
      apiKey: "env:PRISM_CRAWL_TEST_KEY",
      fetch: { ...fetch, backend: "off" },
    });
    assert.equal(crawl, false);
    assert.deepEqual(
      [warnings.length, /web_crawl is not registered/u.test(warnings[0] ?? ""), /robots/u.test(warnings[1] ?? "")],
      [2, true, true],
    );
  });

  it("web_fetch_keeps_its_own_robots_policy_and_its_cached_pages_lead_a_crawl_on", async () => {
    const seen: string[] = [];
    const server = await localSite((request, response) => {
      const { url = "" } = request;
      seen.push(url);
      if (url === "/robots.txt") return void response.setHeader("content-type", "text/plain").end("User-agent: *\nDisallow: /private");
      response.setHeader("content-type", "text/html").end(html(url, ...(url === "/" ? ["/private", "/open"] : [])));
    });
    closers.push(server.close);
    const agent = await agentFor({ egress: { allowLoopback: true }, fetch: { crawl: {} } });
    await agent.run([
      { tool: "web_fetch", args: { urls: [`${server.origin}/`, `${server.origin}/private`] } },
      { tool: "web_crawl", args: { url: server.origin, useSitemap: false } },
    ]);
    assert.deepEqual(
      [seen.slice(0, 2).sort(), seen.slice(2)],
      [
        ["/", "/private"],
        ["/robots.txt", "/open"],
      ],
    );
  });

  it("without_crawl_config_there_is_no_tool", async () => {
    const agent = await agentFor({ fetch: { robots: "respect" } });
    await agent.run([{ tool: "web_crawl", args: { url: ORIGIN } }]);
    assert.equal(agent.entries().length, 0);
  });
});
