import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { citation } from "../../normalize.js";
import { DEFAULT_OBSCURA_SEARCH_PROFILE } from "../search-profile.js";
import { createObscuraWebTools } from "../web.js";
import { fakeObscuraCliPath } from "./fake-cli.js";

const EXEC = process.execPath;
const FAKE = fakeObscuraCliPath();
const DDG_FIXTURE = readFileSync(new URL("../../__tests__/fixtures/duckduckgo-html-search.html", import.meta.url), "utf8");

/** Run the profile's constant expression in linkedom, the way Obscura's `--eval` would in the page. */
function extractFrom(html = DDG_FIXTURE) {
  const { document } = parseHTML(html);
  const run = new Function("document", "location", `return (${DEFAULT_OBSCURA_SEARCH_PROFILE.extractionJs});`);
  return JSON.parse(run(document, { href: "https://html.duckduckgo.com/html/?q=bun" }) as string) as {
    blocked: boolean;
    results: Array<{ url: string; title: string; snippet: string }>;
  };
}

function tools(overrides: Record<string, unknown> = {}) {
  return createObscuraWebTools({
    command: EXEC,
    argsBefore: [FAKE],
    limits: { timeoutMs: 5000 },
    resolver: async () => [{ address: "93.184.216.34", family: 4 }],
    ...overrides,
  });
}

function context() {
  return { sessionId: "s", runId: "r", toolCallId: "c1" };
}

async function call(toolSet: ReturnType<typeof tools>, name: string, args: Record<string, unknown>) {
  const tool = toolSet.tools.find((t) => t.name === name);
  assert.ok(tool, `${name} present`);
  return tool.execute(args as never, context());
}

test("default suite exposes web_search, web_fetch, obscura_fetch, obscura_scrape", () => {
  const toolSet = tools();
  assert.deepEqual(
    toolSet.tools.map((t) => t.name),
    ["web_search", "web_fetch", "obscura_fetch", "obscura_scrape"],
  );
  assert.equal(toolSet.searchProfileId, "default");
});

test("native tools can be disabled, leaving standard web_search/web_fetch only", () => {
  const toolSet = tools({ nativeTools: false });
  assert.deepEqual(
    toolSet.tools.map((t) => t.name),
    ["web_search", "web_fetch"],
  );
});

test("queries are URL-encoded; extraction JS stays constant; results normalize with citations", async () => {
  const toolSet = tools();
  const result = await call(toolSet, "web_search", { query: `node rust "quotes" & spaces` });
  const value = result.value as {
    provider: string;
    results: Array<{ citationId: string; url: string; title?: string; snippet?: string }>;
    untrusted: boolean;
  };
  assert.equal(result.error, undefined);
  assert.equal(value.provider, "obscura");
  assert.equal(value.untrusted, true);
  assert.equal(result.metadata?.trust, "untrusted_external");
  // Duplicate and unsafe rows dropped; malformed row skipped; order preserved.
  assert.deepEqual(
    value.results.map((r) => r.url),
    ["https://example.com/a?q=node%20rust%20%22quotes%22%20%26%20spaces", "https://example.com/b", "https://example.com/c"],
  );
  assert.ok(value.results[0]?.citationId.startsWith("web:obscura:"));
  assert.equal(value.results[0]?.title, "A");
  assert.equal(value.results[0]?.snippet, "first");
  assert.equal(value.results[1]?.snippet, "second");
});

test("obscura_fetch_text_is_sliced", async () => {
  const toolSet = tools({ env: { ...process.env, OBSCURA_FAKE: "oversize" } });
  const result = await call(toolSet, "obscura_fetch", { url: "https://example.com/long", dump: "text" });
  const value = result.value as { content: string; url: string; dump: string; totalChars: number; nextOffset?: number };
  const text = (result.content as readonly { text: string }[])[0]!.text;
  assert.equal(result.error, undefined);
  assert.equal(value.dump, "text");
  assert.ok(value.totalChars > 32_000, "the dumped page is longer than one slice");
  assert.equal(value.content.length, 32_000, "the default window is one context-sized slice");
  assert.equal(value.nextOffset, 32_000);
  assert.equal(text.endsWith(`\n\n${value.content}`), true, "the model reads the slice under its header");
});

test("obscura_scrape_returns_numbered_text", async () => {
  const toolSet = tools();
  const result = await call(toolSet, "obscura_scrape", { urls: ["https://example.com/a"] });
  assert.equal(result.error, undefined);
  const text = (result.content as readonly { text: string }[])[0]?.text;
  assert.match(text, /^1\. https:\/\/example\.com\/a\n {3}\{/u);
});

test("count caps results and the default profile keeps the query out of JavaScript source", async () => {
  const toolSet = tools();
  const result = await call(toolSet, "web_search", { query: "qzx9unique", count: 1 });
  const value = result.value as { results: unknown[] };
  assert.equal(value.results.length, 1);
  // The profile's extraction JS is a constant string — the query appears only in the URL.
  assert.ok(!DEFAULT_OBSCURA_SEARCH_PROFILE.extractionJs.includes("qzx9unique"));
});

test("web_fetch returns bounded Markdown with citation metadata", async () => {
  const toolSet = tools();
  const result = await call(toolSet, "web_fetch", { url: "https://example.com/doc" });
  const value = result.value as { provider: string; markdown: string; untrusted: boolean; url: string };
  assert.equal(result.error, undefined);
  assert.equal(value.provider, "obscura");
  assert.equal(value.untrusted, true);
  assert.match(value.markdown, /# Example/);
  assert.match(value.markdown, /example\.com\/doc$/);
});

test("obscura_fetch supports bounded dump modes and selectors; rejects unknown modes", async () => {
  const toolSet = tools();
  const result = await call(toolSet, "obscura_fetch", { url: "https://example.com", dump: "html", selector: "main p" });
  const value = result.value as { dump: string; selector?: string; content: string; truncated: boolean };
  assert.equal(value.dump, "html");
  assert.equal(value.selector, "main p");
  assert.match(value.content, /dump=html/);
  await assert.rejects(call(toolSet, "obscura_fetch", { url: "https://example.com", dump: "cookies" }), /dump mode/);
  await assert.rejects(call(toolSet, "obscura_fetch", { url: "https://example.com", selector: "x".repeat(300) }), /selector/);
});

test("obscura_scrape preserves input association and reports missing rows", async () => {
  const toolSet = tools();
  const result = await call(toolSet, "obscura_scrape", {
    urls: ["https://a.example.com", "https://b.example.com"],
  });
  const value = result.value as {
    results: Array<{ url: string; data?: { index: number; concurrency: string }; error?: string }>;
    untrusted: boolean;
  };
  assert.equal(value.untrusted, true);
  assert.deepEqual(
    value.results.map((r) => r.url),
    // The normalised href that was validated (plan 264 Task 6).
    ["https://a.example.com/", "https://b.example.com/"],
  );
  assert.equal(value.results[0]!.data!.index, 0);
  assert.ok(Number(value.results[0]?.data?.concurrency) >= 1);
});

test("obscura_scrape enforces url count, concurrency, and URL policy", async () => {
  const toolSet = tools({ limits: { timeoutMs: 5000, maxUrls: 2, maxConcurrency: 1 } });
  await assert.rejects(
    call(toolSet, "obscura_scrape", { urls: ["https://a.example.com", "https://b.example.com", "https://c.example.com"] }),
    /2 urls/,
  );
  await assert.rejects(call(toolSet, "obscura_scrape", { urls: ["https://a.example.com"], concurrency: 5 }), /concurrency must be 1\.\.1/);
  await assert.rejects(call(toolSet, "obscura_scrape", { urls: ["http://127.0.0.1/x"] }), /ssrf|denied/i);
  await assert.rejects(call(toolSet, "obscura_scrape", { urls: ["http://user:pass@example.com/"] }), /public HTTP/);
});

test("custom scrape expressions fail closed without allowEval and pass with it", async () => {
  const toolSet = tools();
  await assert.rejects(call(toolSet, "obscura_scrape", { urls: ["https://a.example.com"], expression: "process.exit(1)" }), /allowEval/);
  const allowed = tools({ allowEval: true });
  const result = await call(allowed, "obscura_scrape", { urls: ["https://a.example.com"], expression: "JSON.stringify({ok:true})" });
  assert.equal(result.error, undefined);
  // Oversized expressions are rejected even with allowEval.
  await assert.rejects(call(allowed, "obscura_scrape", { urls: ["https://a.example.com"], expression: "x".repeat(8192) }), /exceeds/);
});

test("malformed upstream JSON fails closed", async () => {
  const toolSet = tools({ env: { OBSCURA_FAKE: "garbage" } });
  await assert.rejects(call(toolSet, "web_search", { query: "test" }), /malformed JSON/);
  await assert.rejects(call(toolSet, "obscura_scrape", { urls: ["https://a.example.com"] }), /malformed JSON/);
});

test("oversized output keeps the head and flags sourceTruncated instead of failing", async () => {
  const toolSet = tools({ env: { OBSCURA_FAKE: "oversize" }, limits: { timeoutMs: 5000, maxOutputBytes: 4096 } });
  const result = await call(toolSet, "web_fetch", { url: "https://example.com/big", max_chars: 1000 });
  const value = result.value as { markdown: string; sourceTruncated?: boolean; totalChars: number; truncated: boolean };
  assert.equal(value.sourceTruncated, true);
  assert.equal(value.markdown.length, 1000, "a slice of the kept head is still served");
  assert.equal(value.totalChars, 4096);
  assert.equal(value.truncated, true);
});

test("search profile replacement is validated", () => {
  assert.throws(
    () =>
      tools({
        searchProfile: { id: "custom", searchUrl: () => "https://example.com/?q=x", extractionJs: "" },
      }),
    /extractionJs/,
  );
  assert.throws(
    () =>
      tools({
        searchProfile: {
          id: "custom",
          searchUrl: () => "https://example.com/",
          extractionJs: "x".repeat(8192),
        },
      }),
    /exceeds/,
  );
});

test("default_profile_decodes_uddg_links", () => {
  const page = extractFrom();
  assert.equal(page.blocked, false);
  assert.deepEqual(
    page.results.map((r) => r.url),
    ["https://bun.sh/docs/", "https://example.com/plain", "javascript:alert(1)"],
  );
  assert.equal(page.results[0]?.title, "Bun documentation");
  assert.match(page.results[0]?.snippet, /all-in-one JavaScript runtime/);
});

test("default_profile_skips_ads", () => {
  const page = extractFrom();
  assert.ok(!page.results.some((r) => r.url.includes("ads.example.com")), "sponsored rows never reach the model");
  assert.ok(!page.results.some((r) => r.title.includes("Sponsored")));
});

test("default_profile_detects_the_challenge_page", () => {
  const page = extractFrom(
    '<html><body><div class="anomaly-modal"><div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too</div></div></body></html>',
  );
  assert.equal(page.blocked, true);
  assert.deepEqual(page.results, []);
});

test("uddg_non_http_target_is_dropped", () => {
  const unsafe = extractFrom().results.find((r) => r.url.startsWith("javascript:"));
  assert.ok(unsafe, "the expression decodes the uddg target");
  assert.throws(() => citation("obscura", unsafe!.url), "citation refuses a non-http(s) target");
});

test("obscura_search_empty_fails_loudly", async () => {
  const toolSet = tools({ env: { ...process.env, OBSCURA_FAKE_SEARCH: "empty" } });
  await assert.rejects(call(toolSet, "web_search", { query: "bun" }), (error: { code?: string; message: string }) => {
    assert.equal(error.code, "ERR_OBSCURA_SEARCH_EMPTY");
    assert.match(error.message, /no results; the search page may have blocked automated access/);
    return true;
  });
});

test("obscura_search_challenge_page_fails_loudly", async () => {
  const toolSet = tools({ env: { ...process.env, OBSCURA_FAKE_SEARCH: "challenge" } });
  await assert.rejects(call(toolSet, "web_search", { query: "bun" }), /ERR_OBSCURA_SEARCH_EMPTY|no results/u);
});

test("obscura_search truth: package never exposes a tool named browser_search", () => {
  const toolSet = tools();
  assert.ok(!toolSet.tools.some((t) => t.name === "browser_search"));
});

test("obscura_fetch passes a dash-leading selector in the joined flag form", async () => {
  const toolSet = tools({ env: { OBSCURA_FAKE: "env" } });
  const result = await call(toolSet, "obscura_fetch", { url: "https://example.com", selector: "-x" });
  const report = JSON.parse((result.value as { content: string }).content) as { argv: string[] };
  assert.deepEqual(report.argv, ["fetch", "https://example.com/", "--dump", "text", "--selector=-x"]);
});

test("obscura_fetch_pages_with_offset", async () => {
  const toolSet = tools({ env: { ...process.env, OBSCURA_FAKE: "oversize" } });
  const first = await call(toolSet, "obscura_fetch", { url: "https://example.com/long", max_chars: 1_000 });
  const head = first.value as { content: string; offset: number; end: number; totalChars: number; nextOffset?: number };
  const firstText = (first.content as readonly { text: string }[])[0]!.text;
  assert.equal(head.offset, 0);
  assert.equal(head.content.length, 1_000);
  assert.equal(head.totalChars, 200 * 1024);
  assert.equal(head.nextOffset, 1_000);
  assert.match(firstText, /^Showing characters 0–1000 of 204800\.\nCall obscura_fetch again with offset=1000 for more\.\n\n/u);

  const tail = await call(toolSet, "obscura_fetch", { url: "https://example.com/long", offset: 204_000, max_chars: 1_000 });
  const last = tail.value as { content: string; offset: number; end: number; nextOffset?: number };
  assert.equal(last.offset, 204_000);
  assert.equal(last.end, 204_800);
  assert.equal(last.content.length, 800);
  assert.equal(last.nextOffset, undefined, "the last slice has no next offset");

  await assert.rejects(call(toolSet, "obscura_fetch", { url: "https://example.com/long", offset: -1 }), /offset/);
  await assert.rejects(call(toolSet, "obscura_fetch", { url: "https://example.com/long", max_chars: 0 }), /max_chars/);
  await assert.rejects(call(toolSet, "obscura_fetch", { url: "https://example.com/long", offset: 300_000 }), /past the end/);
});

test("obscura_fetch_declares_offset_and_max_chars", () => {
  const tool = tools().tools.find((t) => t.name === "obscura_fetch")!;
  const properties = (tool.parameters as { properties: Record<string, unknown> }).properties;
  assert.deepEqual(Object.keys(properties).sort(), ["dump", "max_chars", "offset", "selector", "url"]);
});
