import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from "node:zlib";
import { createNativeFetch, type NativeFetchRequest } from "../native/fetch.js";

const FIXTURE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "article.html"), "utf8");
const ARTICLE_URL = "https://bun.sh/blog/bun-v1.4";

function html(body: string): Response {
  return new Response(body, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
}
function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location } });
}
function adapter(
  request: NativeFetchRequest,
  extra: { maxRedirects?: number; limits?: { maxResponseBytes?: number; maxHtmlDepth?: number } } = {},
) {
  return createNativeFetch({ userAgent: "Prism-Web-Fetch/test", request, ...extra });
}

describe("native fetch", () => {
  it("native_fetch_converts_article_html_to_markdown", async () => {
    const requested: string[] = [];
    const fetch = adapter(async (url) => {
      requested.push(url.toString());
      return html(FIXTURE);
    });
    const page = await fetch.fetch(ARTICLE_URL);
    assert.deepEqual(requested, [ARTICLE_URL]);
    assert.equal(page.provider, "native");
    assert.equal(page.url, ARTICLE_URL);
    assert.equal(page.untrusted, true);
    assert.match(page.markdown, /^## Bun 1\.4 release notes/mu);
    assert.equal(page.markdown.includes("Pricing"), false, "navigation is absent from the Markdown");
    assert.equal(page.markdown.includes("Prism footer text"), false, "the footer is absent from the Markdown");
    assert.equal(page.conversion, "markdown");
    assert.equal(page.conversionReason, undefined);
  });

  it("native_fetch_marks_a_deep_page_as_text", async () => {
    const fetch = adapter(async () => html(`<html><body>${"<div>".repeat(40)}deep${"</div>".repeat(40)}</body></html>`), {
      limits: { maxHtmlDepth: 32 },
    });
    const page = await fetch.fetch(ARTICLE_URL);
    assert.equal(page.markdown, "deep");
    assert.equal(page.conversion, "text");
    assert.equal(page.conversionReason, "depth");
  });

  it("native_fetch_leaves_text_pages_unmarked", async () => {
    const fetch = createNativeFetch({
      userAgent: "Prism-Web-Fetch/test",
      request: async () => new Response("plain", { status: 200, headers: { "content-type": "text/plain" } }),
    });
    assert.equal((await fetch.fetch(ARTICLE_URL)).conversion, undefined);
  });

  it("native_fetch_follows_redirect_and_cites_final_url", async () => {
    const fetch = adapter(async (url) =>
      url.pathname === "/start" ? redirect("/final?x=1") : html("<html><body>final page</body></html>"),
    );
    const page = await fetch.fetch("https://example.com/start");
    assert.equal(page.url, "https://example.com/final?x=1");
    assert.deepEqual(page.redirects, ["https://example.com/final?x=1"]);
    assert.match(page.markdown, /final page/u);
  });

  it("native_fetch_refuses_redirect_to_metadata_address", async () => {
    const fetch = adapter(async () => redirect("https://169.254.169.254/latest/meta-data/"));
    await assert.rejects(
      () => fetch.fetch("https://example.com/"),
      (error: { code?: string }) => error.code === "ERR_PRISM_WEB_REQUEST",
    );
  });

  it("native_fetch_refuses_redirect_to_loopback", async () => {
    const fetch = adapter(async () => redirect("http://127.0.0.1/"));
    await assert.rejects(
      () => fetch.fetch("https://example.com/"),
      (error: { code?: string }) => error.code === "ERR_PRISM_WEB_REQUEST" && /https:/u.test((error as Error).message),
    );
  });

  it("native_fetch_stops_after_max_redirects", async () => {
    const seen: string[] = [];
    const fetch = adapter(
      async (url) => {
        seen.push(url.pathname);
        return redirect(`/hop-${url.pathname.length}`);
      },
      { maxRedirects: 2 },
    );
    await assert.rejects(
      () => fetch.fetch("https://example.com/a"),
      (error: { code?: string }) => error.code === "ERR_PRISM_WEB_REDIRECT",
    );
    assert.deepEqual(seen.length, 3, "the start plus two followed hops");
  });

  it("native_fetch_refuses_a_redirect_loop", async () => {
    const fetch = adapter(async (url) => redirect(url.pathname === "/a" ? "/b" : "/a"));
    await assert.rejects(
      () => fetch.fetch("https://example.com/a"),
      (error: { code?: string }) => error.code === "ERR_PRISM_WEB_REDIRECT" && /loop/u.test((error as Error).message),
    );
  });

  it("native_fetch_rejects_public_plaintext_http", async () => {
    const fetch = adapter(async () => html("<html><body>no</body></html>"));
    await assert.rejects(
      () => fetch.fetch("http://example.com/"),
      (error: { code?: string }) => error.code === "ERR_PRISM_WEB_REQUEST" && /http:/u.test((error as Error).message),
    );
  });

  it("native_fetch_passes_json_and_text_through", async () => {
    const fetch = adapter(async (url) =>
      url.pathname === "/data.json"
        ? new Response('{"b":2,"a":1}', { status: 200, headers: { "content-type": "application/json" } })
        : new Response("# Already Markdown\n", { status: 200, headers: { "content-type": "text/markdown" } }),
    );
    const json = await fetch.fetch("https://example.com/data.json");
    assert.equal(json.markdown, '```json\n{\n  "b": 2,\n  "a": 1\n}\n```', "JSON is pretty-printed");
    const text = await fetch.fetch("https://example.com/readme.md");
    assert.equal(text.markdown, "# Already Markdown\n");
  });

  it("native_fetch_rejects_binary_content_type", async () => {
    const fetch = adapter(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } }));
    await assert.rejects(
      () => fetch.fetch("https://example.com/logo.png"),
      (error: { code?: string; message: string }) => error.code === "ERR_PRISM_WEB_CONTENT_TYPE" && /image\/png/u.test(error.message),
    );
  });

  it("native_fetch_bounds_the_body_and_keeps_the_head", async () => {
    const fetch = adapter(async () => html(`<html><body>${"x".repeat(10_000)}</body></html>`), { limits: { maxResponseBytes: 64 } });
    await assert.rejects(
      () => fetch.fetch("https://example.com/big"),
      (error: { code?: string }) => error.code === "ERR_PRISM_WEB_LIMIT",
    );
  });

  it("native_fetch_lowers_the_markdown_limit_with_maxBytes", async () => {
    const fetch = adapter(async () => html(FIXTURE));
    const page = await fetch.fetch(ARTICLE_URL, { maxBytes: 40 });
    assert.equal(page.sourceTruncated, true);
    assert.ok(Buffer.byteLength(page.markdown, "utf8") <= 40);
  });

  it("not_found_page_is_an_error", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("<html><body>secret error page</body></html>"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetch = adapter(async () => new Response(body, { status: 404, headers: { "content-type": "text/html" } }));
    await assert.rejects(
      () => fetch.fetch("https://example.com/missing?q=1"),
      (error: { code?: string; message?: string }) =>
        error.code === "ERR_PRISM_WEB_HTTP_STATUS" && error.message === "native fetch got HTTP 404 from https://example.com",
    );
    assert.equal(cancelled, true, "the error body is cancelled, not read");
  });

  it("a_redirect_to_a_500_page_is_an_error", async () => {
    const fetch = adapter(async (url) =>
      url.pathname === "/start" ? redirect("https://other.example.com/x") : new Response("boom", { status: 500 }),
    );
    await assert.rejects(
      () => fetch.fetch("https://example.com/start"),
      (error: { code?: string; message?: string }) =>
        error.code === "ERR_PRISM_WEB_HTTP_STATUS" && error.message === "native fetch got HTTP 500 from https://other.example.com",
    );
  });

  it("native_fetch_records_status_on_the_document", async () => {
    const fetch = adapter(async () => html("<html><body>ok</body></html>"));
    assert.equal((await fetch.fetch(ARTICLE_URL)).status, 200);
  });

  it("native_fetch_asks_for_the_encodings_it_decodes", async () => {
    let sent: string | null = null;
    const fetch = adapter(async (_url, init) => {
      sent = new Headers(init.headers).get("accept-encoding");
      return html("<html><body>ok</body></html>");
    });
    await fetch.fetch(ARTICLE_URL);
    assert.equal(sent, "gzip, deflate, br");
  });

  it("gzip_body_is_decoded", async () => {
    for (const [encoding, encode] of [
      ["gzip", gzipSync],
      ["deflate", deflateSync],
      ["br", brotliCompressSync],
      ["deflate", deflateRawSync],
      ["x-gzip", gzipSync],
      ["GZIP", gzipSync],
    ] as const) {
      const fetch = adapter(
        async () =>
          new Response(encode(Buffer.from("plain text body")), {
            status: 200,
            headers: { "content-type": "text/plain", "content-encoding": encoding },
          }),
      );
      assert.equal((await fetch.fetch(ARTICLE_URL)).markdown, "plain text body", encoding);
    }
  });

  it("an_empty_encoded_body_is_empty", async () => {
    const fetch = adapter(
      async () => new Response("", { status: 200, headers: { "content-type": "text/plain", "content-encoding": "gzip" } }),
    );
    assert.equal((await fetch.fetch(ARTICLE_URL)).markdown, "");
  });

  it("identity_encoding_passes_through", async () => {
    const fetch = adapter(
      async () => new Response("plain", { status: 200, headers: { "content-type": "text/plain", "content-encoding": "identity" } }),
    );
    assert.equal((await fetch.fetch(ARTICLE_URL)).markdown, "plain");
  });

  it("decompression_stops_at_the_byte_cap", async () => {
    // 64 MiB of zeros compresses to ~64 KiB; the decoded size must stop at the cap, not fill memory.
    const bomb = gzipSync(Buffer.alloc(64 * 1024 * 1024));
    const fetch = adapter(
      async () => new Response(bomb, { status: 200, headers: { "content-type": "text/plain", "content-encoding": "gzip" } }),
      { limits: { maxResponseBytes: 1024 * 1024 } },
    );
    await assert.rejects(
      () => fetch.fetch(ARTICLE_URL),
      (error: { code?: string }) => error.code === "ERR_PRISM_WEB_LIMIT",
    );
  });

  it("a_corrupt_encoded_body_fails_with_the_encoding_code", async () => {
    const fetch = adapter(
      async () => new Response("not gzip at all", { status: 200, headers: { "content-type": "text/plain", "content-encoding": "gzip" } }),
    );
    await assert.rejects(
      () => fetch.fetch(ARTICLE_URL),
      (error: { code?: string }) => error.code === "ERR_PRISM_WEB_CONTENT_ENCODING",
    );
  });

  it("unknown_encoding_is_refused", async () => {
    for (const encoding of ["zstd", "compress", "gzip, br"]) {
      const fetch = adapter(
        async () => new Response("x", { status: 200, headers: { "content-type": "text/plain", "content-encoding": encoding } }),
      );
      await assert.rejects(
        () => fetch.fetch(ARTICLE_URL),
        (error: { code?: string }) => error.code === "ERR_PRISM_WEB_CONTENT_ENCODING",
        encoding,
      );
    }
  });

  /** One answer with this type (none when `undefined`) and body. */
  const read = (type: string | undefined, body: string | Uint8Array, limits: { maxMarkdownBytes?: number } = {}, maxBytes?: number) =>
    createNativeFetch({
      userAgent: "Prism-Web-Fetch/test",
      limits,
      request: async () => {
        const response = new Response(body as BodyInit, { status: 200 });
        response.headers.delete("content-type");
        if (type !== undefined) response.headers.set("content-type", type);
        return response;
      },
    }).fetch("https://example.com/file", maxBytes === undefined ? {} : { maxBytes });
  const refused = (pattern: RegExp) => (error: { code?: string; message: string }) =>
    error.code === "ERR_PRISM_WEB_CONTENT_TYPE" && pattern.test(error.message);

  it("text_css_and_javascript_are_read_as_fenced_code", async () => {
    assert.equal((await read("text/css", "a { color: red }\n")).markdown, "```css\na { color: red }\n```");
    for (const type of ["application/javascript", "text/javascript; charset=utf-8", "application/ecmascript"])
      assert.equal((await read(type, "let a = 1;")).markdown, "```javascript\nlet a = 1;\n```", type);
  });

  it("every_listed_text_type_is_read", async () => {
    const languages: Record<string, string> = {
      "application/xml": "xml",
      "text/xml": "xml",
      "application/atom+xml": "xml",
      "application/x-ndjson": "json",
      "application/yaml": "yaml",
      "application/x-yaml": "yaml",
      "text/yaml": "yaml",
      "application/toml": "toml",
      "application/sql": "sql",
      "application/graphql": "graphql",
      "text/x-python": "python",
      "text/x-c++": "c++",
      "Text/X-Rust": "rust",
    };
    for (const [type, language] of Object.entries(languages))
      assert.equal((await read(type, "body")).markdown, `\`\`\`${language}\nbody\n\`\`\``, type);
    for (const type of ["text/plain", "text/markdown", "text/x-markdown", "text/csv", "text/vtt"])
      assert.equal((await read(type, "body\n")).markdown, "body\n", `${type} is shown as it is`);
    assert.equal((await read("text/x-a`b", "body")).markdown, "```\nbody\n```", "a strange subtype adds nothing to the fence");
  });

  it("plus_json_is_pretty_printed", async () => {
    const page = await read("application/vnd.pkg+json; charset=utf-8", '{"b":2}');
    assert.equal(page.markdown, '```json\n{\n  "b": 2\n}\n```');
    assert.equal(page.evidence?.bytes, 7, "the evidence is about the body, not its presentation");
    assert.equal((await read("application/problem+json", "{broken")).markdown, "```json\n{broken\n```");
  });

  it("missing_type_utf8_is_text_binary_is_refused", async () => {
    assert.equal((await read(undefined, "héllo")).markdown, "héllo");
    // "é" starts at byte 8191, so the 8 KiB edge cuts it.
    const cut = `${"a".repeat(8191)}é tail`;
    assert.equal((await read(undefined, cut)).markdown, cut);
    await assert.rejects(read(undefined, new Uint8Array([0x61, 0xc3])), refused(/unstated/u), "a body that ends inside a character");
    await assert.rejects(read(undefined, new Uint8Array([0x61, 0, 0x62])), refused(/unstated/u), "a NUL byte");
    await assert.rejects(read(undefined, new Uint8Array([0x89, 0x50, 0x4e, 0x47])), refused(/unstated/u), "not UTF-8");
  });

  it("image_png_is_still_refused", async () => {
    for (const type of ["image/png", "image/svg+xml", "application/octet-stream", "application/zip", "video/mp4", "multipart/form-data"]) {
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        pull: (controller) => controller.enqueue(new Uint8Array(1024)),
        cancel: () => {
          cancelled = true;
        },
      });
      const fetch = adapter(async () => new Response(body, { status: 200, headers: { "content-type": type } }));
      await assert.rejects(fetch.fetch("https://example.com/x"), refused(new RegExp(type.replace("+", "\\+"), "u")));
      assert.ok(cancelled, `the ${type} body is not downloaded`);
    }
  });

  it("a_fence_is_longer_than_any_backtick_run_in_the_text", async () => {
    const page = await read("application/javascript", "a\n```\n# escaped\n````\n");
    assert.equal(page.markdown, "`````javascript\na\n```\n# escaped\n````\n`````");
  });

  it("a_cut_fence_is_closed_within_the_limit", async () => {
    const page = await read("text/css", "é".repeat(100), { maxMarkdownBytes: 40 });
    assert.equal(page.markdown, `\`\`\`css\n${"é".repeat(14)}\n\`\`\``);
    assert.ok(Buffer.byteLength(page.markdown) <= 40);
    assert.equal(page.sourceTruncated, true);
    const lowered = await read("text/css", "abcdef", {}, 5);
    assert.equal(lowered.markdown, "abcde", "no room for both fences");
    assert.equal(lowered.sourceTruncated, true);
    assert.equal((await read("text/css", "abcdef")).sourceTruncated, undefined);
    const exact = await read("text/css", "abcdef\n", { maxMarkdownBytes: "```css\nabcdef\n```".length });
    assert.equal(exact.sourceTruncated, undefined, "a body that just fits is not cut");
    const hostile = await read("text/css", "`".repeat(1000), { maxMarkdownBytes: 500 });
    assert.equal(hostile.markdown.length, 500, "a fence that cannot fit does not lift the limit");
  });

  it("text_is_decoded_with_the_declared_charset", async () => {
    const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9]);
    assert.equal((await read("text/plain; charset=iso-8859-1", latin1)).markdown, "café");
    assert.equal((await read("text/plain; charset=no-such-charset", latin1)).markdown, "caf\ufffd", "an unknown charset is read as UTF-8");
    const script = "const page = '<meta charset=\"iso-8859-1\">é';";
    assert.equal(
      (await read("text/javascript", script)).markdown,
      `\`\`\`javascript\n${script}\n\`\`\``,
      "only HTML declares a charset in a meta tag",
    );
  });

  it("accept_header_lists_html_and_markdown_first", async () => {
    let accept = "";
    const fetch = adapter(async (_url, init) => {
      accept = new Headers(init.headers).get("accept") ?? "";
      return html("<p>x</p>");
    });
    await fetch.fetch(ARTICLE_URL);
    assert.match(accept, /^text\/html, text\/markdown;q=0\.9, .*application\/json.*text\/\*.*application\/pdf.*, \*\/\*;q=0\.1$/u);
  });
});
