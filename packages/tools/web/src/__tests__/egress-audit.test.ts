import { afterAll, beforeAll, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { ToolExecutionContext } from "@arnilo/prism";
import { createEgressRecorder } from "../egress-audit.js";
import { createWebTools, type WebEgressEntry, type WebFetchAdapter } from "../index.js";
import { fakeObscuraCliPath } from "../obscura/__tests__/fake-cli.js";
import { createObscuraWebTools } from "../obscura/web.js";
import { localSite, webAgent } from "./egress-fixtures.js";

const BODY = "the page body";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const context = { sessionId: "s", runId: "r", toolCallId: "c" } as ToolExecutionContext;
const egressOf = (result: { readonly metadata?: Readonly<Record<string, unknown>> }) =>
  result.metadata?.webEgress as readonly WebEgressEntry[];

describe("web egress audit", () => {
  let site: Awaited<ReturnType<typeof localSite>>;
  const allowLoopback = { egress: { allowLoopback: true } };
  const fetchCall = (path: string, extra = {}) => ({ tool: "web_fetch", args: { url: `${site.origin}${path}`, ...extra } });

  beforeAll(async () => {
    site = await localSite((request, response) => {
      const { pathname } = new URL(request.url ?? "/", "http://site.test");
      if (pathname === "/missing") return void response.writeHead(404).end("secret error page");
      if (pathname === "/moved") return void response.writeHead(302, { location: "/page?token=abc" }).end();
      if (pathname === "/trap") return void response.writeHead(302, { location: "https://10.0.0.5/admin" }).end();
      if (pathname === "/hang") return;
      if (pathname === "/999") return void request.socket.end("HTTP/1.1 999 Denied\r\nContent-Length: 0\r\n\r\n");
      response.setHeader("content-type", "text/plain; charset=utf-8").end(BODY);
    });
  });
  afterAll(() => site.close());

  it("fetch_emits_one_event_with_hash_and_status", async () => {
    const web = await webAgent(allowLoopback);
    try {
      const result = await web.run([fetchCall("/page")], { ownership: { tenantId: "acme", userId: "u1" } });
      assert.equal(result.status, "completed");
      const names = web.records.map(({ event }) => (event.type === "package.event" ? event.name : event.type));
      assert.equal(names.filter((name) => name === "web.fetch").length, 1);
      assert.ok(names.indexOf("web.fetch") < names.indexOf("run.completed"), "the ledger takes nothing after the run");
      const record = web.records[names.indexOf("web.fetch")];
      assert.equal(record?.tenantId, "acme");
      assert.equal(record?.userId, "u1");
      const { at, ...entry } = web.entries()[0] as WebEgressEntry;
      assert.ok(Date.parse(at) > 0);
      assert.deepEqual(entry, {
        backend: "native",
        url: `${site.origin}/page`,
        finalUrl: `${site.origin}/page`,
        status: 200,
        bytes: BODY.length,
        contentType: "text/plain",
        sha256: sha256(BODY),
        cached: false,
      });
      const completed = web.events.find((event) => event.type === "tool.completed");
      assert.ok(completed?.type === "tool.completed");
      assert.deepEqual(egressOf(completed.result), web.entries(), "the result carries the same entry");
      assert.equal(JSON.stringify(completed.result.value).includes("evidence"), false);
    } finally {
      await web.agent.dispose();
    }
  });

  it("cached_fetch_is_recorded_as_cached", async () => {
    for (const cache of [{ cache: { ttlSeconds: 60 } }, {}]) {
      const web = await webAgent({ ...allowLoopback, ...cache });
      try {
        await web.run([fetchCall("/page", { max_chars: 5 }), fetchCall("/page", { max_chars: 5, offset: 5 })]);
        const [first, second] = web.entries();
        assert.deepEqual([first?.cached, second?.cached], [false, true], "also for the memo that pages one document");
        assert.deepEqual([second?.status, second?.sha256, second?.bytes], [200, sha256(BODY), BODY.length]);
      } finally {
        await web.agent.dispose();
      }
    }
  });

  it("failed_fetch_emits_an_event", async () => {
    const web = await webAgent(allowLoopback);
    try {
      await web.run([fetchCall("/missing"), fetchCall("/trap")]);
      const [missing, trap] = web.entries();
      assert.deepEqual(
        [missing?.status, missing?.error, missing?.sha256, missing?.finalUrl],
        [404, "ERR_PRISM_WEB_HTTP_STATUS", undefined, `${site.origin}/missing`],
      );
      // The refused hop is on record, and the last URL that was requested is the one before it.
      assert.deepEqual([trap?.finalUrl, trap?.status, trap?.error], [`${site.origin}/trap`, 302, "ERR_PRISM_WEB_DOMAIN"]);
      assert.deepEqual(trap?.redirects, ["https://10.0.0.5/admin"]);
      assert.equal(JSON.stringify(web.entries()).includes("secret error page"), false);
    } finally {
      await web.agent.dispose();
    }
  });

  it("an_answer_with_an_invalid_status_fails_only_the_call", async () => {
    const web = await webAgent(allowLoopback);
    try {
      const result = await web.run([fetchCall("/999"), fetchCall("/page")]);
      assert.equal(result.status, "completed");
      assert.deepEqual(
        web.entries().map(({ status, error }) => [status, error]),
        [
          [undefined, "ERR_PRISM_WEB_REQUEST"],
          [200, undefined],
        ],
      );
    } finally {
      await web.agent.dispose();
    }
  });

  it("query_secret_in_url_is_redacted_in_the_event", async () => {
    const web = await webAgent(allowLoopback);
    try {
      const signed = "a%2Bb%2Fc%3D";
      await web.run([fetchCall(`/page?q=ok&Token=${signed}&X-Amz-Signature=${signed}#access_token=${signed}`), fetchCall("/moved")]);
      const [first, moved] = web.entries();
      assert.equal(first?.url, `${site.origin}/page?q=ok`);
      assert.equal(first?.finalUrl, `${site.origin}/page?q=ok`);
      assert.equal(moved?.finalUrl, `${site.origin}/page`);
      assert.deepEqual(moved?.redirects, [`${site.origin}/page`]);
    } finally {
      await web.agent.dispose();
    }
  });

  it("a_long_url_is_recorded_cut", async () => {
    const web = await webAgent(allowLoopback);
    try {
      await web.run([fetchCall(`/page?q=${"x".repeat(5_000)}`)]);
      assert.equal(web.entries()[0]?.url.length, 2_049);
    } finally {
      await web.agent.dispose();
    }
  });

  it("a_call_the_kernel_ends_early_still_has_an_entry", async () => {
    const audit = createEgressRecorder();
    const [tool] = createWebTools({
      audit,
      fetch: { provider: "firecrawl", fetch: () => new Promise(() => undefined) },
    });
    void tool?.execute({ url: "https://example.com/slow" }, context);
    const [entry] = audit.settle("s", "c");
    assert.deepEqual([entry?.url, entry?.error, entry?.cached], ["https://example.com/slow", "ERR_PRISM_WEB_ABORTED", false]);
    assert.deepEqual(audit.settle("s", "c"), [], "a settled call is forgotten");
    audit.open("s", "d");
    audit.dropSession("s");
    assert.deepEqual(audit.settle("s", "d"), []);
  });

  it("a_stopped_fetch_is_recorded_once", async () => {
    // The caller is rejected at once; the backend reports a moment later, before the call settles.
    const cases = [
      { name: "run signal", run: () => ({ signal: AbortSignal.timeout(150) }) },
      { name: "tool time limit", run: () => ({ limits: { maxToolTimeMs: 150 } }) },
    ];
    for (const { name, run } of cases) {
      const web = await webAgent(allowLoopback);
      try {
        await web.run([fetchCall("/hang")], { run: run() });
        const entries = web.entries();
        assert.equal(entries.length, 1, name);
        assert.deepEqual([entries[0]?.url, entries[0]?.error], [`${site.origin}/hang`, "ERR_PRISM_WEB_ABORTED"], name);
      } finally {
        await web.agent.dispose();
      }
    }
  });

  it("a_report_after_the_error_takes_the_place_of_the_error", async () => {
    const trace = createEgressRecorder().open("s", "c");
    let report: ((entry: { url: string; finalUrl: string; error: string }) => void) | undefined;
    const url = "https://example.com/a";
    await assert.rejects(
      trace.track(
        "native",
        [url],
        (onEgress) => {
          report = onEgress;
          return Promise.reject(new Error("stopped"));
        },
        () => ({}),
      ),
    );
    assert.deepEqual(
      trace.entries().map(({ finalUrl, error }) => [finalUrl, error]),
      [[undefined, "ERR_PRISM_WEB_REQUEST"]],
    );
    report?.({ url, finalUrl: `${url}/b`, error: "ERR_PRISM_WEB_ABORTED" });
    assert.deepEqual(
      trace.entries().map(({ finalUrl, error }) => [finalUrl, error]),
      [[`${url}/b`, "ERR_PRISM_WEB_ABORTED"]],
    );
  });

  it("a_call_that_joins_a_running_fetch_is_recorded_as_cached", async () => {
    let answer: (() => void) | undefined;
    const fetch: WebFetchAdapter = {
      provider: "firecrawl",
      fetch: (url) =>
        new Promise((resolve) => {
          answer = () => resolve({ citationId: "c", provider: "firecrawl", url, markdown: BODY, retrievedAt: "", untrusted: true });
        }),
    };
    const [tool] = createWebTools({ fetch });
    const args = { url: "https://example.com/a" };
    const calls = [tool?.execute(args, context), tool?.execute(args, { ...context, toolCallId: "c2" })];
    answer?.();
    const entries = (await Promise.all(calls)).map((result) => egressOf(result ?? {})[0]);
    assert.deepEqual(
      entries.map((entry) => entry?.cached),
      [false, true],
    );
  });

  it("hosted_backends_are_recorded_from_what_they_return", async () => {
    const [fetchTool, extractTool] = createWebTools({
      fetch: {
        provider: "firecrawl",
        fetch: async () => ({
          citationId: "c",
          provider: "firecrawl",
          url: "https://example.com/final",
          markdown: BODY,
          retrievedAt: "",
          untrusted: true,
        }),
      },
      extract: {
        provider: "firecrawl",
        extract: async (urls) => ({ provider: "firecrawl", urls, data: null, retrievedAt: "", untrusted: true }),
      },
    });
    const [page] = egressOf((await fetchTool?.execute({ url: "https://example.com/start" }, context)) ?? {});
    assert.deepEqual(
      [page?.backend, page?.url, page?.finalUrl, page?.sha256, page?.status],
      ["firecrawl", "https://example.com/start", "https://example.com/final", sha256(BODY), undefined],
    );
    const extracted = egressOf((await extractTool?.execute({ urls: ["https://a.test/", "https://b.test/"] }, context)) ?? {});
    assert.deepEqual(
      extracted.map(({ at: _at, ...entry }) => entry),
      [
        { backend: "firecrawl", url: "https://a.test/", cached: false },
        { backend: "firecrawl", url: "https://b.test/", cached: false },
      ],
    );
  });

  it("obscura_tools_record_every_page", async () => {
    const audit = createEgressRecorder();
    const { tools } = createObscuraWebTools({
      command: process.execPath,
      argsBefore: [fakeObscuraCliPath()],
      resolver: async () => [{ address: "93.184.216.34", family: 4 }],
      audit,
    });
    const run = async (name: string, args: Record<string, string | string[]>) =>
      tools.find((tool) => tool.name === name)?.execute(args, context) ?? Promise.reject(new Error(`no ${name}`));

    const dump = await run("obscura_fetch", { url: "https://example.com/a" });
    const [entry] = egressOf(dump);
    assert.equal(entry?.sha256, sha256((dump.value as { content: string }).content));
    assert.equal(entry?.finalUrl, undefined, "Obscura cannot say where it landed");
    assert.deepEqual(audit.settle("s", "c"), [entry]);

    const scraped = egressOf(await run("obscura_scrape", { urls: ["https://example.com/a", "https://example.com/b"] }));
    assert.deepEqual(
      scraped.map(({ url }) => url),
      ["https://example.com/a", "https://example.com/b"],
    );
    assert.ok(scraped.every(({ sha256, bytes }) => sha256 !== undefined && (bytes ?? 0) > 0));

    await assert.rejects(run("obscura_fetch", { url: "https://10.0.0.5/" }));
    assert.equal(audit.settle("s", "c").at(-1)?.error, "ERR_OBSCURA_SSRF");
  });
});
