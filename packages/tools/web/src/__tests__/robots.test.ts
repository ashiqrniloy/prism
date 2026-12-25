/** robots.txt: the RFC 9309 parser and matcher, the store with its crawl clock, and native fetch on top of them. */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { ToolExecutionContext } from "@arnilo/prism";
import { createFetchCache, resolveFetchCache, withFetchCache } from "../cache.js";
import * as entry from "../index.js";
import { type WebEgressReport, WebToolError } from "../index.js";
import { createNativeFetcher, type NativeFetchOptions, type NativeFetchRequest, robotsLoader } from "../native/fetch.js";
import {
  agentToken,
  createRobotsStore,
  isAllowed,
  parseRobots,
  ROBOTS_MAX_BYTES,
  type RobotsAnswer,
  type RobotsStoreOptions,
} from "../robots.js";
import { localSite, webAgent } from "./egress-fixtures.js";

const AGENTS = ["Prism-Web-Fetch", "Prism"];
const at = (path: string) => new URL(path, "https://example.com");
const allows = (text: string, path: string, agents: readonly string[] = AGENTS) => isAllowed(parseRobots(text, agents).rules, at(path));
const refusal = (message: RegExp) => (error: unknown) =>
  error instanceof WebToolError && error.code === "ERR_PRISM_WEB_ROBOTS" && message.test(error.message);
const page = (body = "page") => new Response(body, { headers: { "content-type": "text/plain" } });
const live = () => new AbortController().signal;

describe("robots.txt rules", () => {
  it("longest_match_allow_wins", () => {
    // The examples of RFC 9309, 5.2.
    const example = "User-Agent: foobot\nAllow: /example/page/\nDisallow: /example/page/disallowed.gif\n";
    assert.equal(allows(example, "/example/page/", ["foobot"]), true);
    assert.equal(allows(example, "/example/page/disallowed.gif", ["foobot"]), false);
    assert.equal(allows("User-agent: *\nDisallow: /\nAllow: /open", "/open/x"), true);
    assert.equal(allows("User-agent: *\nDisallow: /a\nAllow: /a", "/a"), true, "Allow wins a tie");
    assert.equal(allows("User-agent: *\nAllow: /a\nDisallow: /a", "/a"), true, "in either order");
    assert.equal(allows("User-agent: *\nDisallow: /", "/robots.txt"), true);
  });

  it("the_named_group_replaces_the_star_group_and_groups_of_one_name_merge", () => {
    const text =
      "User-agent: *\nDisallow: /\n\nUser-agent: PRISM-web-fetch/2.0\nDisallow: /a\n\nUser-agent: other\nUser-agent: prism-web-fetch\nDisallow: /b\n";
    assert.deepEqual([allows(text, "/c"), allows(text, "/a"), allows(text, "/b")], [true, false, false]);
    assert.equal(allows(text, "/c", ["SomeoneElse"]), false);
    assert.equal(allows("User-agent: prism\nDisallow: /", "/"), false, "the second name of the default agent");
    assert.equal(allows("User-agent: prism\nDisallow: /\nUser-agent: prism-web-fetch\nDisallow: /x", "/"), true, "the first name wins");
    assert.equal(allows("User-agent: Prism-Web\nDisallow: /", "/"), true, "a part of the name is another crawler");
    assert.equal(allows("User-agent: *\nDisallow: /\nUser-agent: prism-web-fetch\nDisallow:", "/"), true, "an empty rule allows all");
  });

  it("other_records_and_blank_lines_do_not_split_a_group", () => {
    const text = "User-agent: a\nSitemap: https://example.com/s.xml\nCrawl-delay: 2.5\n\nUser-agent: b\nDisallow: /x\n";
    assert.equal(allows(text, "/x", ["a"]), false);
    assert.deepEqual(parseRobots(text, ["b"]), {
      rules: [{ allow: false, pattern: "/x" }],
      crawlDelayMs: 2_500,
      sitemaps: ["https://example.com/s.xml"],
    });
  });

  it("line_ends_comments_and_a_byte_order_mark_are_read", () => {
    for (const end of ["\n", "\r", "\r\n"]) {
      const text = ["\uFEFFUSER-AGENT : * # everyone", "Disallow:/private # secret", "disallow"].join(end);
      assert.deepEqual([allows(text, "/private/x"), allows(text, "/public")], [false, true], JSON.stringify(end));
    }
    assert.equal(allows("Disallow: /\nUser-agent: *\nDisallow: /x", "/y"), true, "a rule before any group belongs to nobody");
  });

  it("wildcards_and_the_end_mark", () => {
    const rule = (pattern: string, path: string) => !allows(`User-agent: *\nDisallow: ${pattern}`, path);
    assert.deepEqual(
      ["/a.gif", "/x/a.gif?b", "/a.gi"].map((path) => rule("*.gif", path)),
      [true, true, false],
    );
    assert.deepEqual(
      ["/a.gif", "/a.gif?b", "/a.gif.gif"].map((path) => rule("/*.gif$", path)),
      [true, false, true],
    );
    assert.deepEqual(
      ["/", "/a"].map((path) => rule("/$", path)),
      [true, false],
    );
    assert.deepEqual(
      ["/a/1/b/2/c", "/a/c/b", "/abc"].map((path) => rule("/a*b*c", path)),
      [true, false, true],
    );
    assert.equal(rule("/ab*b$", "/ab"), false, "pieces do not overlap");
    assert.equal(rule("/p?session=", "/p?session=1"), true, "the query is part of the path");
  });

  it("percent_encoding_is_compared_in_one_spelling", () => {
    const rule = (pattern: string, path: string) => !allows(`User-agent: *\nDisallow: ${pattern}`, path);
    // RFC 9309, 2.2.2 and 2.2.3.
    assert.equal(rule("/foo/bar/ツ", "/foo/bar/%E3%83%84"), true);
    assert.equal(rule("/foo/bar/%e3%83%84", "/foo/bar/ツ"), true);
    assert.equal(rule("/foo/bar/%62%61%7A", "/foo/bar/baz"), true);
    assert.equal(rule("/private", "/%70rivate"), true, "an escaped letter does not get past a rule");
    assert.equal(rule("/a%2Fb", "/a/b"), false, "a reserved character stays apart");
    assert.equal(rule("/file-with-a-%2A.html", "/file-with-a-*.html"), true);
    assert.equal(rule("/a$b", "/a$b"), true, "a $ inside is a character");
    assert.equal(rule("/a b", "/a b"), true);
  });

  it("hostile_files_stay_cheap", () => {
    const path = `/${"a".repeat(4_000)}`;
    const star = `Disallow: /${"*a".repeat(500)}*b\n`;
    const repeated = `Disallow: *${"a".repeat(1_900)}b\n`;
    const text = `User-agent: *\n${star.repeat(250)}${repeated.repeat(150)}`;
    assert.equal(allows(text, "/short"), true);
    const started = performance.now();
    assert.equal(allows(text, path), false, "a URL that takes too much matching is refused");
    assert.equal(allows(`User-agent: *\n${"Disallow: /*.pdf$\n".repeat(5_000)}`, "/guide/a-page-of-the-usual-length?x=1"), true);
    assert.equal(allows(`User-agent: *\n${"Disallow: /not-this-one\n".repeat(10_000)}`, path), true, "plain rules cost next to nothing");
    assert.ok(performance.now() - started < 3_000, `took ${performance.now() - started} ms`);
    const many = parseRobots(`User-agent: *\n${"Disallow:/x\n".repeat(20_000)}`, AGENTS);
    assert.equal(many.rules.length, 10_000);
  });

  it("agent_token_is_the_product_name", () => {
    assert.deepEqual(["MyBot/1.2 (+https://x)", "MyBot", " My-Bot_2 x", "(none)"].map(agentToken), ["MyBot", "MyBot", "My-Bot_2", ""]);
  });

  it("the_package_entry_exports_none_of_the_internals", () => {
    for (const name of [
      "createRobotsStore",
      "parseRobots",
      "createNativeFetcher",
      "createTextReader",
      "robotsLoader",
      "assertTarget",
      "createWebCrawl",
    ])
      assert.equal(name in entry, false, name);
  });
});

/** A store over a scripted loader and a clock that sleeping moves. */
function scripted(answer: (origin: string) => RobotsAnswer | Promise<RobotsAnswer>, extra: Partial<RobotsStoreOptions> = {}) {
  const clock = { now: 0 };
  const loads: string[] = [];
  const store = createRobotsStore({
    agents: AGENTS,
    ttlMs: 1_000,
    maxCrawlDelayMs: 5_000,
    now: () => clock.now,
    sleep: async () => {},
    load: async (origin) => {
      loads.push(origin);
      return answer(origin);
    },
    ...extra,
  });
  return { store, loads, clock };
}

describe("robots store", () => {
  it("one_read_per_origin_and_ttl", async () => {
    const { store, loads, clock } = scripted(() => ({ text: "User-agent: *\nDisallow: /x" }));
    const files = await Promise.all([1, 2, 3].map(() => store.read("https://a.example", { signal: live() })));
    assert.equal(files[0], files[2]);
    await store.read("https://b.example", { signal: live() });
    assert.deepEqual(loads, ["https://a.example", "https://b.example"]);
    clock.now = 999;
    await store.read("https://a.example", { signal: live() });
    assert.equal(loads.length, 2);
    clock.now = 1_000;
    await store.read("https://a.example", { signal: live() });
    assert.equal(loads.length, 3);
  });

  it("the_number_of_kept_origins_is_bounded", async () => {
    const { store, loads } = scripted(() => ({ text: undefined }));
    for (let index = 0; index <= 100; index++) await store.read(`https://s${index}.example`, { signal: live() });
    await store.read("https://s1.example", { signal: live() });
    assert.equal(loads.length, 101);
    await store.read("https://s0.example", { signal: live() });
    assert.equal(loads.length, 102, "the oldest was dropped");
  });

  it("an_abort_is_not_kept_and_does_not_fail_others", async () => {
    let finish: (answer: RobotsAnswer) => void = () => {};
    const signals: AbortSignal[] = [];
    const { store } = scripted(() => ({ text: undefined }), {
      load: (_origin, call) => {
        signals.push(call.signal);
        return new Promise((resolve, reject) => {
          finish = resolve;
          call.signal.addEventListener("abort", () => reject(call.signal.reason));
        });
      },
    });
    const first = new AbortController();
    const second = new AbortController();
    const left = store.read("https://a.example", { signal: first.signal });
    const stays = store.read("https://a.example", { signal: second.signal });
    first.abort(new Error("gone"));
    await assert.rejects(left, /gone/u);
    assert.equal(signals[0]?.aborted, false);
    finish({ text: "User-agent: *\nDisallow: /" });
    assert.equal((await stays).rules.length, 1);

    const alone = new AbortController();
    const only = store.read("https://b.example", { signal: alone.signal });
    alone.abort(new Error("gone"));
    await assert.rejects(only, /gone/u);
    assert.equal(signals[1]?.aborted, true, "nobody waits, so the request stops");
    const again = store.read("https://b.example", { signal: live() });
    finish({ text: undefined });
    assert.equal((await again).unavailable, undefined, "and it was not kept as a failure");
  });

  it("callers_with_different_proxies_do_not_share_an_answer", async () => {
    const { store, loads } = scripted(() => (loads.length === 1 ? { unavailable: "ERR_PRISM_WEB_REQUEST" } : { text: undefined }), {
      scope: (caller) => caller?.session?.ownership?.tenantId ?? "",
    });
    const caller = (tenantId: string) => ({ session: { ownership: { tenantId } } }) as unknown as ToolExecutionContext;
    const [a, b] = [
      await store.read("https://a.example", { signal: live(), caller: caller("acme") }),
      await store.read("https://a.example", { signal: live(), caller: caller("other") }),
    ];
    assert.deepEqual([a.unavailable, b.unavailable], ["ERR_PRISM_WEB_REQUEST", undefined]);
  });

  it("crawl_delay_spaces_requests_and_is_capped", async () => {
    const waits: number[] = [];
    const { store, clock } = scripted((origin) => ({ text: `User-agent: *\nCrawl-delay: ${origin.includes("slow") ? 60 : 2}` }), {
      sleep: async (ms) => void waits.push(ms),
    });
    const admit = (url: string, remaining = 60_000) => store.admit(new URL(url), { signal: live() }, () => remaining);
    await Promise.all([1, 2, 3].map((index) => admit(`https://a.example/${index}`)));
    assert.deepEqual(waits, [2_000, 4_000], "requests made together take turns");
    clock.now = 4_500;
    await admit("https://a.example/4");
    assert.equal(waits.pop(), 1_500, "counted from the start of the last one");
    clock.now = 20_000;
    await admit("https://a.example/5");
    assert.equal(waits.length, 2, "no wait after a pause");
    await admit("https://slow.example/1");
    await admit("https://slow.example/2");
    assert.equal(waits.pop(), 5_000, "60 seconds are cut to the cap");
    await assert.rejects(admit("https://slow.example/3", 9_999), refusal(/^crawl delay exceeds the request timeout$/u));
    await admit("https://slow.example/3", 10_000);
    assert.equal(waits.pop(), 10_000, "the refused call took no turn");
  });

  it("an_aborted_wait_gives_its_turn_back", async () => {
    const waits: number[] = [];
    const { store } = scripted(() => ({ text: "User-agent: *\nCrawl-delay: 2" }), {
      sleep: (ms, signal) => {
        waits.push(ms);
        return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      },
    });
    const url = at("/");
    await store.admit(url, { signal: live() }, () => 60_000);
    const stop = new AbortController();
    const waiting = [1, 2].map(() => store.admit(url, { signal: stop.signal }, () => 60_000));
    await sleep(1);
    stop.abort(new Error("gone"));
    for (const one of waiting) await assert.rejects(one, /gone/u);
    void store.admit(url, { signal: live() }, () => 60_000);
    await sleep(1);
    assert.deepEqual(waits, [2_000, 4_000, 2_000]);
  });
});

/** Native fetch that honours robots.txt over a scripted site; `sent` has every URL that was requested. */
function native(answers: Readonly<Record<string, () => Response | Promise<Response>>>, limits: NativeFetchOptions["limits"] = {}) {
  const sent: string[] = [];
  const clock = { now: 0 };
  const request: NativeFetchRequest = async (url, init) => {
    init.signal?.throwIfAborted();
    sent.push(url.toString());
    const aborted = new Promise<never>((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    return Promise.race([aborted, answers[url.toString()]?.() ?? new Response("missing", { status: 404 })]);
  };
  const options: NativeFetchOptions = { userAgent: "Prism-Web-Fetch/test", request, limits };
  const robots = createRobotsStore({
    load: robotsLoader(options),
    agents: AGENTS,
    ttlMs: 1_000,
    maxCrawlDelayMs: 5_000,
    now: () => clock.now,
    sleep: async () => {},
  });
  return { sent, clock, adapter: createNativeFetcher(options, { robots }) };
}
const ROBOTS = "https://example.com/robots.txt";
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });

describe("native fetch with robots.txt", () => {
  it("disallowed_path_is_refused_before_request", async () => {
    const { adapter, sent } = native({ [ROBOTS]: () => page("User-agent: *\nDisallow: /private") });
    const reports: WebEgressReport[] = [];
    await assert.rejects(
      adapter.fetch("https://example.com/private/x?token=s3cret", { onEgress: (report) => reports.push(report) }),
      refusal(/^robots\.txt disallows \/private\/x$/u),
    );
    assert.deepEqual(sent, [ROBOTS]);
    assert.deepEqual(
      reports.map(({ url, status, error }) => ({ url, status, error })),
      [
        { url: ROBOTS, status: 200, error: undefined },
        { url: "https://example.com/private/x?token=s3cret", status: undefined, error: "ERR_PRISM_WEB_ROBOTS" },
      ],
    );
  });

  it("every_redirect_hop_is_checked_against_its_own_origin", async () => {
    const { adapter, sent } = native({
      "https://example.com/a": () => redirect("https://other.example/b"),
      "https://other.example/robots.txt": () => page("User-agent: *\nDisallow: /b"),
    });
    await assert.rejects(adapter.fetch("https://example.com/a"), refusal(/disallows \/b/u));
    assert.deepEqual(sent, [ROBOTS, "https://example.com/a", "https://other.example/robots.txt"]);
  });

  it("a_check_of_a_stale_page_obeys_robots_too", async () => {
    let rules = "";
    const { adapter, sent, clock } = native({
      [ROBOTS]: () => page(rules),
      "https://example.com/a": () => new Response("page", { headers: { "content-type": "text/plain", etag: '"1"' } }),
    });
    const cached = withFetchCache(adapter, createFetchCache(resolveFetchCache(undefined)));
    await cached.fetch("https://example.com/a", { sessionId: "s" });
    rules = "User-agent: *\nDisallow: /";
    clock.now = 1_000;
    await assert.rejects(cached.fetch("https://example.com/a", { sessionId: "s", refresh: true }), refusal(/disallows/u));
    assert.equal(sent.filter((url) => url.endsWith("/a")).length, 1);
  });

  it("robots_5xx_disallows_the_origin_for_the_ttl", async () => {
    let status = 503;
    const { adapter, sent, clock } = native({
      [ROBOTS]: () => new Response("", { status }),
      "https://example.com/a": () => page(),
    });
    await assert.rejects(adapter.fetch("https://example.com/a"), refusal(/could not be read \(HTTP 503\)/u));
    status = 200;
    clock.now = 999;
    await assert.rejects(adapter.fetch("https://example.com/a"), refusal(/could not be read/u));
    assert.deepEqual(sent, [ROBOTS]);
    clock.now = 1_000;
    assert.equal((await adapter.fetch("https://example.com/a")).markdown, "page");
  });

  it("a_missing_file_allows_and_an_unreadable_one_refuses", async () => {
    const outcome = async (robots: () => Response | Promise<Response>, more: Record<string, () => Response> = {}, timeoutMs = 60_000) => {
      const { adapter } = native({ "https://example.com/a": () => page(), [ROBOTS]: robots, ...more }, { timeoutMs });
      return adapter.fetch("https://example.com/a").then(
        () => "read",
        (error: WebToolError) => error.message.replace(/^robots.txt of https:\/\/example.com could not be read \((.*)\), so.*$/u, "$1"),
      );
    };
    const elsewhere = { "https://evil.example/robots.txt": () => page(""), "https://www.example.com/robots.txt": () => page("") };
    assert.equal(await outcome(() => new Response("", { status: 404 })), "read");
    assert.equal(await outcome(() => new Response("", { status: 403 })), "read");
    assert.equal(await outcome(() => Promise.reject(new Error("reset"))), "ERR_PRISM_WEB_REQUEST");
    assert.equal(await outcome(() => new Promise<Response>(() => {}), {}, 100), "timed out");
    assert.equal(await outcome(() => redirect("https://www.example.com/robots.txt"), elsewhere), "read");
    assert.equal(await outcome(() => redirect("https://evil.example/robots.txt"), elsewhere), "ERR_PRISM_WEB_REDIRECT");
    const hops = {
      "https://example.com/1": () => redirect("/2"),
      "https://example.com/2": () => redirect("/3"),
      "https://example.com/3": () => page(""),
    };
    assert.equal(await outcome(() => redirect("/2"), hops), "read", "two hops");
    assert.equal(await outcome(() => redirect("/1"), hops), "ERR_PRISM_WEB_REDIRECT", "three hops");
  });

  it("only_the_first_512_kib_count_and_a_cut_line_is_dropped", async () => {
    const head = `User-agent: *\nDisallow: /x\n#${"x".repeat(ROBOTS_MAX_BYTES - 40)}\n`;
    // The cut falls inside the last rule, which would otherwise read "Disallow: /" and close the site.
    const text = `${head}${"\n".repeat(ROBOTS_MAX_BYTES - head.length - 11)}Disallow: /never-reached\n`;
    const { adapter } = native({ [ROBOTS]: () => page(text), "https://example.com/a": () => page() }, { maxResponseBytes: 1_024 });
    assert.equal((await adapter.fetch("https://example.com/a")).markdown, "page");
    await assert.rejects(adapter.fetch("https://example.com/x"), refusal(/disallows/u));
  });

  it("ignore_mode_makes_no_robots_request", async () => {
    const seen: string[] = [];
    const site = await localSite((request, response) => {
      seen.push(request.url ?? "");
      if (request.url === "/robots.txt") response.end("User-agent: prism-web-fetch\nDisallow: /private");
      else response.setHeader("content-type", "text/plain").end("open page");
    });
    const egress = { allowLoopback: true };
    const call = { tool: "web_fetch", args: { url: `${site.origin}/private/x` } };
    const ignoring = await webAgent({ egress });
    const respecting = await webAgent({ egress, fetch: { robots: "respect" } });
    try {
      await ignoring.run([call]);
      assert.deepEqual(seen, ["/private/x"]);
      seen.length = 0;
      await respecting.run([call, { tool: "web_fetch", args: { urls: [`${site.origin}/private/y`, `${site.origin}/ok`] } }], {
        session: "s2",
      });
      assert.deepEqual(seen, ["/robots.txt", "/ok"], "one robots.txt for both calls, nothing for a refused page");
      const entries = respecting.entries().map(({ url, status, error }) => [url.replace(site.origin, ""), status, error]);
      assert.deepEqual(entries, [
        ["/robots.txt", 200, undefined],
        ["/private/x", undefined, "ERR_PRISM_WEB_ROBOTS"],
        ["/private/y", undefined, "ERR_PRISM_WEB_ROBOTS"],
        ["/ok", 200, undefined],
      ]);
    } finally {
      await ignoring.agent.dispose();
      await respecting.agent.dispose();
      site.close();
    }
  });
});
