import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, it } from "bun:test";
import { createHtmlConverter, decodeBody, htmlToText, scanHtml } from "../native/convert.js";

const FIXTURE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "article.html"), "utf8");
const converter = createHtmlConverter();
const convertHtml = (html: string, sourceUrl: string) => converter.convert(html, sourceUrl);
afterAll(() => converter.close());

/** The plan 250 Task 1 (e) flat article: about 2 MiB, no deep nesting, three elements per repeat. */
const PARAGRAPH = "<p>Lorem ipsum dolor sit amet, <a href='/x'>link</a> consectetur.</p>";
const FLAT = `<html><body><article>${PARAGRAPH.repeat(Math.ceil((2 * 1024 * 1024) / PARAGRAPH.length))}</article></body></html>`;
/** Unbounded element and depth limits, so only the deadline or the worker stops the flat article. */
const OPEN = { maxHtmlDepth: 1_000_000, maxHtmlElements: 1_000_000 };

describe("native HTML conversion", () => {
  it("ordinary_article_is_unchanged", async () => {
    // The output of the two-parse, main-thread converter before plan 250 Task 9.
    assert.deepEqual(await convertHtml(FIXTURE, "https://bun.sh/blog/bun-v1.4"), {
      markdown:
        '## Bun 1.4 release notes\n\nBun 1.4 adds [a faster runtime](https://bun.sh/docs/runtime) and a smaller install.\n\nRead the [announcement](https://bun.sh/blog) or the draft.\n\n## Upgrading\n\nRun `bun upgrade` to switch.\n\n```\nconst ready = await Bun.build({ entrypoints: ["src/index.ts"] });\n```\n\n![Bun](https://bun.sh/images/bun.png)',
      title: "Prism fetch fixture",
      conversion: "markdown",
    });
  });

  it("deep_nesting_falls_back_fast", async () => {
    const html = `${"<div>".repeat(1000)}x${"</div>".repeat(1000)}`;
    const started = performance.now();
    const result = await convertHtml(html, "https://example.com/");
    assert.ok(performance.now() - started < 1000, "the pre-scan refuses the page before any parse");
    assert.deepEqual(result, { markdown: "x", conversion: "text", conversionReason: "depth" });
  });

  it("many_elements_fall_back", async () => {
    const html = "<b>a</b>".repeat(40_000);
    const result = await convertHtml(html, "https://example.com/");
    assert.equal(result.conversion, "text");
    assert.equal(result.conversionReason, "elements");
    assert.equal(result.markdown, "a".repeat(40_000));
  });

  it("pre_scan_is_linear_on_the_flat_article", () => {
    const started = performance.now();
    const shape = scanHtml(FLAT, OPEN);
    const elapsed = performance.now() - started;
    assert.equal(shape.over, undefined);
    assert.ok(shape.depth <= 5, `unclosed nesting is not invented: ${shape.depth}`);
    assert.ok(elapsed < 250, `pre-scan took ${elapsed.toFixed(1)} ms`);
  });

  it("pre_scan_closes_optional_end_tags", () => {
    // Unclosed <p>, <li> and <td> do not nest, so an ordinary page stays well under the depth limit.
    const html = `<ul>${"<li><p>item".repeat(500)}</ul><table>${"<tr><td>a<td>b".repeat(500)}</table>`;
    assert.equal(scanHtml(html, { maxHtmlDepth: 8, maxHtmlElements: 1_000_000 }).over, undefined);
    assert.equal(scanHtml("<script>" + "<div>".repeat(100) + "</script>", { maxHtmlDepth: 8, maxHtmlElements: 5 }).over, undefined);
    assert.equal(scanHtml("<!--" + "<div>".repeat(100) + "-->", { maxHtmlDepth: 8, maxHtmlElements: 5 }).over, undefined);
    assert.equal(scanHtml(`<div title="a>b">${"<br>".repeat(10)}</div>`, { maxHtmlDepth: 1, maxHtmlElements: 20 }).over, undefined);
  });

  it("text_fallback_drops_scripts_and_unsafe_links", () => {
    const html =
      "<html><head><title>T &amp; U</title><style>p{color:red}</style></head><body>" +
      "<p>Hello&nbsp;<a href='javascript:alert(1)'>click</a> &lt;b&gt; &#x41;&#66;</p><script>secret()</script>" +
      "<!-- hidden --><noscript>nojs</noscript><div>second   line</div></body></html>";
    assert.deepEqual(htmlToText(html), { markdown: "Hello click <b> AB\nsecond line", title: "T & U" });
  });

  it("conversion_does_not_block_the_event_loop", async () => {
    // A 3 s deadline keeps the test short; the loop must stay free whether the page converts or times out.
    const local = createHtmlConverter({ ...OPEN, convertTimeoutMs: 3_000 });
    let last = performance.now();
    let worstGap = 0;
    const interval = setInterval(() => {
      const now = performance.now();
      worstGap = Math.max(worstGap, now - last);
      last = now;
    }, 10);
    try {
      const result = await local.convert(FLAT, "https://example.com/");
      assert.ok(result.markdown.length > 1_000_000, "the page still comes back");
    } finally {
      clearInterval(interval);
      await local.close();
    }
    assert.ok(worstGap < 100, `the loop stalled for ${worstGap.toFixed(0)} ms`);
  }, 30_000);

  it("slow_conversion_times_out_to_text", async () => {
    const local = createHtmlConverter({ ...OPEN, convertTimeoutMs: 200 });
    try {
      await local.convert("<p>warm</p>", "https://example.com/"); // worker start is not counted against the deadline
      const started = performance.now();
      const result = await local.convert(FLAT, "https://example.com/");
      assert.ok(performance.now() - started < 1000, "the deadline stops the worker");
      assert.equal(result.conversion, "text");
      assert.equal(result.conversionReason, "timeout");
      assert.ok(result.markdown.startsWith("Lorem ipsum dolor sit amet, link consectetur."));
      const next = await local.convert("<html><body><p>fresh worker</p></body></html>", "https://example.com/");
      assert.deepEqual(next, { markdown: "fresh worker", conversion: "markdown" });
    } finally {
      await local.close();
    }
  }, 30_000);

  it("abort_rejects_and_terminates", async () => {
    const local = createHtmlConverter({ ...OPEN, convertTimeoutMs: 60_000 });
    try {
      const controller = new AbortController();
      const reason = new Error("caller gave up");
      const pending = local.convert(FLAT, "https://example.com/", controller.signal);
      setTimeout(() => controller.abort(reason), 400);
      const started = performance.now();
      await assert.rejects(pending, (error) => error === reason);
      assert.ok(performance.now() - started < 2000, "the abort does not wait for the conversion");
      await assert.rejects(local.convert("<p>x</p>", "https://example.com/", AbortSignal.abort(reason)), (error) => error === reason);
      assert.equal((await local.convert("<html><body><p>after</p></body></html>", "https://example.com/")).markdown, "after");
    } finally {
      await local.close();
    }
  }, 30_000);

  it("native_convert_extracts_article_and_drops_chrome", async () => {
    const { markdown, title } = await convertHtml(FIXTURE, "https://bun.sh/blog/bun-v1.4");
    assert.match(markdown, /^## Bun 1\.4 release notes/mu, `the h1 becomes an ATX heading:\n${markdown}`);
    assert.match(markdown, /^## Upgrading$/mu, "the section heading survives as ATX");
    assert.match(markdown, /```\nconst ready/u, "a block becomes a fenced code block");
    assert.equal(markdown.includes("Pricing"), false, "navigation is dropped");
    assert.equal(markdown.includes("Prism footer text"), false, "the footer is dropped");
    assert.equal(markdown.includes("script did not run"), false, "scripts never run or render");
    assert.equal(title, "Prism fetch fixture");
  });

  it("native_convert_absolutizes_links_and_drops_unsafe_schemes", async () => {
    const { markdown } = await convertHtml(FIXTURE, "https://bun.sh/blog/bun-v1.4");
    assert.match(markdown, /\(https:\/\/bun\.sh\/docs\/runtime\)/u, "a root-relative link becomes absolute");
    assert.match(markdown, /\(https:\/\/bun\.sh\/blog\)/u, "an absolute link is kept");
    assert.match(markdown, /\(https:\/\/bun\.sh\/images\/bun\.png\)/u, "an image source becomes absolute");
    assert.equal(markdown.includes("javascript:"), false, "a javascript: link loses its target");
  });

  it("native_convert_falls_back_to_body_without_a_readable_article", async () => {
    const { markdown } = await convertHtml("<html><body><div>tiny page</div></body></html>", "https://example.com/");
    assert.match(markdown, /tiny page/u);
  });

  it("native_convert_honors_meta_charset", async () => {
    // 0xE9 is "é" in ISO-8859-1 and an invalid continuation byte in UTF-8.
    const bytes = new Uint8Array([
      ...Buffer.from('<html><head><meta charset="iso-8859-1"></head><body>caf', "latin1"),
      0xe9,
      ...Buffer.from("</body></html>", "latin1"),
    ]);
    assert.match(decodeBody(bytes, "text/html"), /café/u);
    assert.match(decodeBody(bytes, "text/html; charset=iso-8859-1"), /café/u);
    // An unknown label falls back to UTF-8 with replacement instead of throwing.
    assert.equal(decodeBody(bytes, "text/html; charset=not-a-charset").includes("caf"), true);
  });
});
