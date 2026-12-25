import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { storageToText } from "../connectors/confluence-text.js";
import type { RagConfluenceConnectorConfig } from "../index.js";
import { cleanup, connectorSyncer, found, STAFF, storedIds } from "./connector-fixtures.js";

const TOKEN = "confluence-secret-token";

beforeEach(() => {
  process.env.PRISM_TEST_CONFLUENCE = TOKEN;
});
afterEach(async () => {
  delete process.env.PRISM_TEST_CONFLUENCE;
  await cleanup();
});

interface FakePage {
  title: string;
  body: string;
  version: number;
  modified: number;
  space?: string;
  state?: "OPEN" | "EDIT_RESTRICTED" | "VIEW_RESTRICTED";
  parent?: { readonly type: string; readonly id: string };
}

/** The part of the Confluence Cloud v2 API the connector uses. */
function fakeConfluence(initial: Readonly<Record<string, Partial<FakePage>>>) {
  const pages = new Map<string, FakePage>();
  let clock = Date.parse("2026-01-01T00:00:00.000Z");
  const site = {
    pages,
    spaces: new Map([["ENG", "11"]]),
    folders: new Map<string, string>(),
    requests: [] as string[],
    headers: [] as string[],
    pageSize: 250,
    nextLink: (cursor: string) => `/wiki/api/v2/pages?cursor=${cursor}`,
    intercept: undefined as ((url: URL) => Response | undefined) | undefined,
    edit(id: string, change: Partial<FakePage>) {
      clock += 60_000;
      const before = pages.get(id) ?? { title: `Page ${id}`, body: "", version: 0, modified: 0 };
      pages.set(id, { ...before, ...change, version: before.version + 1, modified: clock });
    },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      assert.equal(url.origin, "https://corp.atlassian.net", "every request stays on the configured site");
      site.requests.push(url.pathname.replace("/wiki/api/v2", "") + url.search);
      site.headers.push(new Headers(init?.headers).get("authorization") ?? "");
      return site.intercept?.(url) ?? answer(url);
    }) as typeof globalThis.fetch,
  };

  const listing = (url: URL): Response => {
    const spaces = new Set(url.searchParams.get("space-id")?.split(","));
    const byDate = url.searchParams.get("sort") === "-modified-date";
    const rows = [...pages]
      .filter(([, page]) => spaces.has(page.space ?? "11"))
      .sort(([a, x], [b, y]) => (byDate ? y.modified - x.modified : Number(a) - Number(b)));
    const from = Number(url.searchParams.get("cursor") ?? 0);
    const end = from + Math.min(Number(url.searchParams.get("limit")), site.pageSize);
    return Response.json({
      results: rows.slice(from, end).map(([id, page]) => ({
        id,
        title: page.title,
        parentId: page.parent?.id ?? null,
        parentType: page.parent?.type,
        version: { number: page.version, createdAt: new Date(page.modified).toISOString() },
      })),
      _links: end < rows.length ? { next: site.nextLink(String(end)) } : {},
    });
  };
  const ancestors = (id: string): { readonly id: string; readonly type: string }[] => {
    const parent = pages.get(id)?.parent;
    return parent ? [...ancestors(parent.id), parent] : [];
  };
  const answer = (url: URL): Response => {
    const [, , , , collection, id, detail] = url.pathname.split("/");
    if (collection === "spaces") {
      const keys = url.searchParams.get("keys")?.split(",") ?? [];
      return Response.json({ results: keys.flatMap((key) => (site.spaces.has(key) ? [{ key, id: site.spaces.get(key) }] : [])) });
    }
    if (collection === "pages" && id === undefined) return listing(url);
    if (detail === "restriction-state") {
      const state =
        collection === "folders" ? site.folders.get(id ?? "") : pages.has(id ?? "") ? (pages.get(id ?? "")?.state ?? "OPEN") : undefined;
      return state ? Response.json({ state }) : new Response("", { status: 404 });
    }
    const page = pages.get(id ?? "");
    if (!page) return new Response("", { status: 404 });
    if (detail === "ancestors") return Response.json({ results: ancestors(id ?? "") });
    return Response.json({ id, title: page.title, body: { storage: { value: page.body } } });
  };
  for (const [id, page] of Object.entries(initial)) site.edit(id, page);
  return site;
}

function eng(extra: Partial<RagConfluenceConnectorConfig> = {}): RagConfluenceConnectorConfig {
  return {
    id: "eng",
    kind: "confluence",
    baseUrl: "https://corp.atlassian.net/wiki",
    token: "env:PRISM_TEST_CONFLUENCE",
    spaceKeys: ["ENG"],
    grants: STAFF,
    ...extra,
  };
}

const bodyReads = (requests: readonly string[]) => requests.filter((request) => request.includes("body-format"));

describe("confluence connector", () => {
  it("confluence_sync_reads_only_changed_pages", async () => {
    const site = fakeConfluence({ 1: { body: "<p>Travel policy</p>" }, 2: { body: "<p>Leave policy</p>" } });
    const { sync, store, embeds } = await connectorSyncer(eng(), site.fetch);
    const first = await sync();
    assert.deepEqual([first.state, first.upserted, first.chunks], ["indexed", 2, 2]);
    assert.deepEqual(await found(store, "policy"), ["confluence:eng/1", "confluence:eng/2"]);
    assert.deepEqual(await found(store, "policy", ["sales"]), []);

    site.requests.length = 0;
    const idle = await sync();
    assert.deepEqual([idle.state, idle.upserted], ["indexed", 0]);
    assert.equal(bodyReads(site.requests).length, 0, "nothing changed, no page body is read");
    assert.ok(site.requests.length <= 4, `an idle sync makes a few requests, not one per page: ${site.requests.join(" ")}`);

    const before = embeds();
    site.edit("2", { body: "<p>Leave policy, revised</p>" });
    site.edit("3", { body: "<p>New policy</p>" });
    site.requests.length = 0;
    assert.equal((await sync()).upserted, 2);
    assert.deepEqual(
      bodyReads(site.requests)
        .map((request) => request.split("?")[0])
        .sort(),
      ["/pages/2", "/pages/3"],
    );
    assert.equal(embeds(), before + 2);
  });

  it("confluence_full_listing_deletes_missing_pages", async () => {
    const site = fakeConfluence({ 1: { body: "<p>Kept policy</p>" }, 2: { body: "<p>Deleted policy</p>" } });
    const { sync, store } = await connectorSyncer(eng({ fullListEvery: 2 }), site.fetch);
    await sync();
    site.pages.delete("2");
    const delta = await sync();
    assert.equal(delta.deleted, 0, "the change feed cannot show a deletion");
    site.requests.length = 0;
    const full = await sync();
    assert.equal(full.deleted, 1);
    assert.deepEqual(await storedIds(store), ["confluence:eng/1"]);
    assert.equal(bodyReads(site.requests).length, 0, "a listing reads no body of a page it already stores");
  });

  it("confluence_pages_the_listing_and_the_changes", async () => {
    const all = Object.fromEntries([1, 2, 3, 4, 5].map((id) => [id, { body: `<p>Policy ${id}</p>` }]));
    const site = fakeConfluence(all);
    site.pageSize = 2;
    const { sync, store } = await connectorSyncer(eng({ maxPages: 1 }), site.fetch);
    const partial = await sync(false);
    assert.deepEqual([partial.state, partial.code, partial.upserted], ["partial", "more_pages", 2]);
    await sync();
    assert.equal((await storedIds(store)).length, 5);
    for (const id of [1, 2, 3, 4, 5]) site.edit(String(id), { body: `<p>Policy ${id} again</p>` });
    assert.equal((await sync()).upserted, 5, "the walk goes on until it reaches the last sync's timestamp");
  });

  it("confluence_edit_during_the_listing_is_not_lost", async () => {
    const site = fakeConfluence({ 1: { body: "<p>First text</p>" }, 2: { body: "<p>Second</p>" } });
    site.pageSize = 1;
    let edited = false;
    site.intercept = (url) => {
      if (url.searchParams.get("cursor") === "1" && !edited) {
        edited = true;
        site.edit("1", { body: "<p>Edited while listing</p>" });
      }
      return undefined;
    };
    const { sync, store } = await connectorSyncer(eng(), site.fetch);
    await sync();
    const page = await store.listByThread?.({ tenantId: "prism", resourceId: "rag", threadId: "default", limit: 10 });
    assert.ok(page?.records.some((record) => record.text.includes("Edited while listing")));
  });

  it("confluence_view_restricted_page_is_withheld", async () => {
    const site = fakeConfluence({
      1: { body: "<p>Open policy</p>" },
      2: { body: "<p>Secret policy</p>", state: "VIEW_RESTRICTED" },
      3: { body: "<p>Child policy</p>", parent: { type: "page", id: "2" } },
      4: { body: "<p>Edit policy</p>", state: "EDIT_RESTRICTED", parent: { type: "page", id: "1" } },
      5: { body: "<p>Filed policy</p>", parent: { type: "folder", id: "90" } },
      6: { body: "<p>Linked policy</p>", parent: { type: "embed", id: "91" } },
      7: { body: "<p>Grandchild policy</p>", parent: { type: "page", id: "3" } },
    });
    site.folders.set("90", "VIEW_RESTRICTED");
    const { sync, store } = await connectorSyncer(eng(), site.fetch);
    const report = await sync();
    assert.deepEqual([report.state, report.code, report.withheld], ["partial", "documents_withheld", 5]);
    assert.deepEqual(await storedIds(store), ["confluence:eng/1", "confluence:eng/4"], "a restricted page's text is not even stored");
    assert.equal(bodyReads(site.requests).length, 2);
  });

  it("confluence_ancestors_that_leave_out_the_parent_withhold_the_page", async () => {
    const site = fakeConfluence({
      1: { body: "<p>Top policy</p>" },
      2: { body: "<p>Child policy</p>", parent: { type: "page", id: "1" } },
    });
    site.intercept = (url) => (url.pathname.endsWith("/ancestors") ? Response.json({ results: [] }) : undefined);
    const { sync, store } = await connectorSyncer(eng(), site.fetch);
    await sync();
    assert.deepEqual(await storedIds(store), ["confluence:eng/1"]);
  });

  it("confluence_full_listing_follows_restriction_changes", async () => {
    const site = fakeConfluence({ 1: { body: "<p>Travel policy</p>" }, 2: { body: "<p>Leave policy</p>" } });
    const { sync, store, embeds } = await connectorSyncer(eng({ fullListEvery: 1 }), site.fetch);
    await sync();
    const page = site.pages.get("1");
    assert.ok(page);
    page.state = "VIEW_RESTRICTED";
    await sync();
    assert.deepEqual(await found(store, "policy"), ["confluence:eng/2"]);
    page.state = "OPEN";
    const before = embeds();
    await sync();
    assert.deepEqual(await found(store, "policy"), ["confluence:eng/1", "confluence:eng/2"]);
    assert.equal(embeds(), before, "the stored text is granted again without an embedding");
  });

  it("confluence_unknown_space_fails_instead_of_deleting", async () => {
    const site = fakeConfluence({ 1: { body: "<p>Travel policy</p>" } });
    const { sync, store } = await connectorSyncer(eng({ fullListEvery: 1 }), site.fetch);
    await sync();
    site.spaces.clear();
    const report = await sync();
    assert.equal(report.state, "failed");
    assert.match(String(report.message), /"ENG" was not found/);
    assert.deepEqual(await storedIds(store), ["confluence:eng/1"]);
  });

  it("confluence_next_link_to_another_host_is_not_followed", async () => {
    const site = fakeConfluence({ 1: { body: "<p>One policy</p>" }, 2: { body: "<p>Two policy</p>" } });
    site.pageSize = 1;
    site.nextLink = (cursor) => `https://evil.example/steal?cursor=${cursor}`;
    const { sync, store } = await connectorSyncer(eng(), site.fetch);
    assert.equal((await sync()).state, "indexed");
    assert.equal((await storedIds(store)).length, 2);

    site.nextLink = () => "/wiki/api/v2/pages";
    site.edit("1", { body: "<p>One policy again</p>" });
    site.edit("2", { body: "<p>Two policy again</p>" });
    const broken = await sync();
    assert.deepEqual([broken.state, broken.message], ["failed", "Confluence next link has no cursor"], "it is not taken for the last page");
    assert.equal((await storedIds(store)).length, 2);
  });

  it("confluence_throttled_page_is_retried_without_repeating_requests", async () => {
    const site = fakeConfluence({ 1: { body: "<p>One policy</p>" }, 2: { body: "<p>Two policy</p>" }, 3: { body: "<p>Three policy</p>" } });
    let refused = 0;
    site.intercept = (url) => {
      if (!url.pathname.endsWith("/pages/3") || refused > 0) return undefined;
      refused += 1;
      return new Response("", { status: 429, headers: { "retry-after": "0" } });
    };
    const { sync } = await connectorSyncer(eng(), site.fetch);
    const report = await sync();
    assert.deepEqual([report.state, report.upserted], ["indexed", 3]);
    assert.deepEqual(
      bodyReads(site.requests)
        .map((request) => request.split("?")[0])
        .sort(),
      ["/pages/1", "/pages/2", "/pages/3", "/pages/3"],
    );
  });

  it("confluence_server_error_fails_and_keeps_the_documents", async () => {
    const site = fakeConfluence({ 1: { body: "<p>One policy</p>" } });
    const { sync, store } = await connectorSyncer(eng({ fullListEvery: 1 }), site.fetch);
    await sync();
    site.intercept = (url) => (url.pathname.endsWith("/restriction-state") ? new Response("oops", { status: 500 }) : undefined);
    const report = await sync();
    assert.deepEqual([report.state, report.message], ["failed", "Confluence request failed (500)"]);
    assert.deepEqual(await found(store, "policy"), ["confluence:eng/1"], "an outage does not withhold what was granted");
    site.intercept = undefined;
    assert.equal((await sync()).state, "indexed");
  });

  it("confluence_oversized_page_is_withheld", async () => {
    const site = fakeConfluence({ 1: { body: "<p>One policy</p>" }, 2: { body: "x".repeat(1_100_000) } });
    const { sync, store } = await connectorSyncer(eng(), site.fetch);
    assert.equal((await sync()).withheld, 1);
    assert.deepEqual(await storedIds(store), ["confluence:eng/1"]);
  });

  it("confluence_email_selects_basic_authentication", async () => {
    const bearer = fakeConfluence({ 1: { body: "<p>One</p>" } });
    await (await connectorSyncer(eng(), bearer.fetch)).sync();
    assert.deepEqual([...new Set(bearer.headers)], [`Bearer ${TOKEN}`]);
    const basic = fakeConfluence({ 1: { body: "<p>One</p>" } });
    await (await connectorSyncer(eng({ email: "bot@corp.example" }), basic.fetch)).sync();
    assert.deepEqual([...new Set(basic.headers)], [`Basic ${Buffer.from(`bot@corp.example:${TOKEN}`).toString("base64")}`]);
  });

  it("confluence_plain_http_is_refused", async () => {
    const site = fakeConfluence({});
    await assert.rejects(connectorSyncer(eng({ baseUrl: "http://corp.atlassian.net" }), site.fetch), /must use https/);
  });

  it("storage_format_code_and_entities_survive", async () => {
    const storage =
      '<h1>It&rsquo;s here</h1><ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[if (a > b && c < d) { x("&amp;") }]]></ac:plain-text-body></ac:structured-macro><p>&#60;b&#62; &#8211; &amp;rsquo;</p>';
    const text = await storageToText(storage, "confluence:eng/1");
    assert.match(text, /It’s here/);
    assert.ok(text.includes('if (a > b && c < d) { x("&amp;") }'), text);
    assert.match(text, /<b> – &rsquo;/);
  });
});
