import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createMemoryCheckpointStore } from "@arnilo/prism-extensions/workflows";
import { createHashEmbedder, createMemoryVectorStore } from "@arnilo/prism-memory-system/core";
import {
  globToRegExp,
  htmlParser,
  type KnowledgeChange,
  type KnowledgeConnector,
  pdfParser,
  type RagConfluenceConnectorConfig,
  type RagConnectorConfig,
  type RagGoogleDriveConnectorConfig,
  retrieveContext,
} from "../index.js";
import { cleanup, connectorSyncer, found, provides, ragAgent, STAFF, scope, staffOnly, storedIds } from "./connector-fixtures.js";

const realSetTimeout = globalThis.setTimeout;

beforeEach(() => {
  process.env.PRISM_TEST_CONNECTOR_TOKEN = "safety-token";
});
afterEach(async () => {
  delete process.env.PRISM_TEST_CONNECTOR_TOKEN;
  globalThis.setTimeout = realSetTimeout;
  await cleanup();
});

const s3: RagConnectorConfig = { id: "s3", kind: "service", service: "acme.s3" };
const drive: RagGoogleDriveConnectorConfig = {
  id: "g",
  kind: "google-drive",
  token: "env:PRISM_TEST_CONNECTOR_TOKEN",
  access: { domains: { "staff.example": "staff", "execs.example": "execs" } },
};
const wiki: RagConfluenceConnectorConfig = {
  id: "eng",
  kind: "confluence",
  baseUrl: "https://corp.atlassian.net",
  token: "env:PRISM_TEST_CONNECTOR_TOKEN",
  spaceKeys: ["ENG"],
  grants: STAFF,
};
const upsert = (sourceId: string, text: string, groupIds: readonly string[] = ["staff"]): KnowledgeChange => ({
  kind: "upsert",
  sourceId,
  text,
  contentHash: Buffer.from(text.padEnd(16, ".")).toString("hex").slice(0, 128),
  grants: { sourceId, groupIds, accessVersion: 1 },
});

const page = (n: number, last: number) => ({
  changes: [upsert(`${n}.md`, `Policy number ${n}.`)],
  resumeCursor: String(n + 1),
  done: n >= last,
});

async function waitFor(what: string, done: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (await done()) return;
    await new Promise((resolve) => realSetTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
}

const asFetch = (answer: (url: URL, init?: RequestInit) => Response | Promise<Response>) =>
  (async (input: RequestInfo | URL, init?: RequestInit) => answer(new URL(String(input)), init)) as unknown as typeof globalThis.fetch;

describe("hostile text is read in linear time", () => {
  const timed = async (run: () => unknown) => {
    const started = performance.now();
    await run();
    return performance.now() - started;
  };

  it("html_with_many_script_tags", async () => {
    const text = `<p>Policy</p>${"<script></script>".repeat(60_000)}<STYLE>x</Style ><script>1 < 2</script>end`;
    let parsed = "";
    const ms = await timed(async () => {
      parsed = (await htmlParser.parse({ uri: "a.html", mediaType: "text/html", text })).text;
    });
    assert.equal(parsed, "Policy end");
    assert.ok(ms < 5_000, `took ${ms} ms`);
  });

  it("pdf_with_many_open_brackets", async () => {
    const text = `%PDF-1.4\nBT ${"[".repeat(400_000)} ] ${" ".repeat(400_000)} [(policy)] TJ ET`;
    let parsed = "";
    const ms = await timed(async () => {
      parsed = (await pdfParser.parse({ uri: "a.pdf", data: Buffer.from(text) })).text;
    });
    assert.equal(parsed, "policy");
    assert.ok(ms < 5_000, `took ${ms} ms`);
  });

  it("glob_over_a_long_path", async () => {
    const matcher = globToRegExp("**/*.{md,txt}");
    assert.ok((await timed(() => matcher.test("a".repeat(200_000)))) < 2_000);
    for (const [glob, path, expected] of [
      ["**/*.md", "a.md", true],
      ["**/*.md", "x/y/a.md", true],
      ["**/**/a.md", "a.md", true],
      ["**/**/a.md", "x/a.md", true],
      ["docs/**/*", "docs/x/a.md", true],
      ["docs/**/*", "other/a.md", false],
      ["*.md", "x/a.md", false],
      ["**/x/*.md", "a/x/b.md", true],
    ] as const) {
      assert.equal(globToRegExp(glob).test(path), expected, `${glob} on ${path}`);
    }
  });
});

describe("host-set lists have no ceiling", () => {
  it("many_connectors_and_spaces_are_accepted", () => {
    const connectors = Array.from({ length: 40 }, (_, n) => ({ ...s3, id: `s${n}` }));
    const spaceKeys = Array.from({ length: 150 }, (_, n) => `K${n}`);
    return ragAgent({ connectors: [...connectors, { ...wiki, spaceKeys }] }, { authorizationFor: staffOnly });
  });

  it("confluence_walks_more_spaces_than_one_request_can_name", async () => {
    const spaceKeys = Array.from({ length: 250 }, (_, n) => `K${n}`);
    /** Page id to its space's id and modification time. Spaces 1, 101 and 201 fall into different batches. */
    const pages = new Map([
      ["1", { space: "1001", version: 1, at: 1 }],
      ["2", { space: "1101", version: 1, at: 5 }],
      ["3", { space: "1201", version: 1, at: 2 }],
    ]);
    let during: (() => void) | undefined;
    const fetch = asFetch((url) => {
      const path = url.pathname.replace("/wiki/api/v2", "");
      if (path === "/spaces") {
        const keys = url.searchParams.get("keys")?.split(",") ?? [];
        assert.ok(keys.length <= 250);
        return Response.json({ results: keys.map((key) => ({ key, id: String(1000 + Number(key.slice(1))) })) });
      }
      if (path === "/pages") {
        const spaces = url.searchParams.get("space-id")?.split(",") ?? [];
        assert.ok(spaces.length <= 100, "the API takes at most 100 space ids");
        const rows = [...pages].filter(([, { space }]) => spaces.includes(space));
        if (url.searchParams.get("sort") === "-modified-date") rows.sort(([, a], [, b]) => b.at - a.at);
        const body = Response.json({
          results: rows.map(([id, { version, at }]) => ({
            id,
            title: "",
            version: { number: version, createdAt: new Date(at * 60_000).toISOString() },
          })),
          _links: {},
        });
        if (spaces.includes("1101")) during?.();
        return body;
      }
      if (path.endsWith("/restriction-state")) return Response.json({ state: "OPEN" });
      const id = path.split("/")[2] ?? "";
      return Response.json({ id, body: { storage: { value: `<p>Policy ${id} version ${pages.get(id)?.version}</p>` } } });
    });
    const { sync, store } = await connectorSyncer({ ...wiki, spaceKeys, fullListEvery: 4 }, fetch);
    assert.equal((await sync()).upserted, 3);
    // Page 1 changes after its batch was read, and before page 3, whose batch comes later, is seen with a newer time.
    during = () => {
      during = undefined;
      pages.set("1", { space: "1001", version: 2, at: 10 });
      pages.set("3", { space: "1201", version: 2, at: 11 });
    };
    assert.equal((await sync()).upserted, 1);
    assert.equal((await sync()).upserted, 1, "the change made between two batches is not lost");
    pages.delete("2");
    assert.deepEqual([(await sync()).deleted, (await sync()).deleted], [0, 1]);
    assert.deepEqual(await storedIds(store), ["confluence:eng/1", "confluence:eng/3"]);
  });
});

describe("google drive files that change type or live in a shared drive", () => {
  const listing = (file: object, changes: readonly object[] = [], extra?: (url: URL) => Response | undefined) =>
    asFetch((url) => {
      const special = extra?.(url);
      if (special) return special;
      if (url.pathname.endsWith("/startPageToken")) return Response.json({ startPageToken: "1" });
      if (url.pathname.endsWith("/changes")) return Response.json({ changes, newStartPageToken: "2" });
      if (url.searchParams.has("alt")) return new Response("The team policy.");
      return Response.json({ files: [file] });
    });
  const staffPermission = { type: "domain", domain: "staff.example" };

  it("file_changed_to_an_unindexed_type_is_deleted", async () => {
    const changes: object[] = [];
    const { sync, store } = await connectorSyncer(
      drive,
      listing({ id: "f", mimeType: "text/plain", permissions: [staffPermission] }, changes),
    );
    await sync();
    assert.deepEqual(await found(store, "policy"), ["drive:g/f"]);
    changes.push({ fileId: "f", file: { id: "f", mimeType: "image/png" } });
    assert.equal((await sync()).deleted, 1);
    assert.deepEqual(await storedIds(store), []);
  });

  it("shared_drive_permissions_are_read_from_their_own_pages", async () => {
    const file = { id: "f", mimeType: "text/plain", driveId: "team" };
    const second: object[] = [staffPermission];
    const permissions = (url: URL): Response | undefined => {
      if (url.searchParams.has("alt")) {
        return url.searchParams.get("supportsAllDrives") === "true" ? undefined : new Response("", { status: 404 });
      }
      if (!url.pathname.endsWith("/files/f/permissions")) return undefined;
      assert.equal(url.searchParams.get("supportsAllDrives"), "true");
      return url.searchParams.has("pageToken")
        ? Response.json({ permissions: second })
        : Response.json({ permissions: [{ type: "user", emailAddress: "bob@staff.example" }], nextPageToken: "2" });
    };
    const { sync, store } = await connectorSyncer({ ...drive, driveId: "team" }, listing(file, [], permissions));
    assert.equal((await sync()).upserted, 1);
    assert.deepEqual(await found(store, "policy"), ["drive:g/f"]);

    second.push({ type: "anyone" });
    const open = await connectorSyncer({ ...drive, driveId: "team" }, listing(file, [], permissions));
    assert.equal((await open.sync()).withheld, 1, "a permission on a later page counts too");
    const denied = await connectorSyncer(
      { ...drive, driveId: "team" },
      listing(file, [], (url) => (url.pathname.endsWith("/permissions") ? new Response("", { status: 403 }) : undefined)),
    );
    assert.equal((await denied.sync()).withheld, 1);
  });

  it("refused_download_withholds_the_file_and_keeps_the_cursor", async () => {
    const file = { id: "f", mimeType: "text/plain", permissions: [staffPermission] };
    let listings = 0;
    const fetch = listing(file, [], (url) => {
      if (url.pathname.endsWith("/files")) listings += 1;
      return url.searchParams.has("alt") ? new Response("", { status: 400 }) : undefined;
    });
    const report = await (await connectorSyncer(drive, fetch)).sync();
    assert.deepEqual([report.state, report.withheld, listings], ["partial", 1, 1]);
  });
});

describe("waiting pages and shared stores", () => {
  it("background_mode_reads_the_rest_after_a_reindex", async () => {
    let last = 1;
    const service: KnowledgeConnector = { listChanges: async ({ cursor }) => page(Number(cursor ?? 1), last) };
    const { agent, status } = await ragAgent(
      { connectors: [{ ...s3, maxPages: 1 }], indexing: "background" },
      { authorizationFor: staffOnly },
      [provides({ "acme.s3": service })],
    );
    await waitFor("the first pass", async () => (await status()).sources[0]?.state === "indexed");
    last = 5;
    await agent.commands.run("rag:reindex", {});
    await waitFor("the rest", async () => (await status()).sources[0]?.state === "indexed" && (await status()).sources[0]?.files === 3);
  });

  it("background_mode_tries_a_failed_continuation_again_later", async () => {
    const waits: number[] = [];
    let fire: (() => void) | undefined;
    globalThis.setTimeout = ((callback: () => void, ms?: number, ...args: unknown[]) => {
      if (ms === undefined || ms < 20_000) return realSetTimeout(callback, ms, ...(args as []));
      waits.push(Math.round(ms / 1_000));
      const handle = realSetTimeout(() => {}, ms);
      fire = () => {
        clearTimeout(handle);
        fire = undefined;
        callback();
      };
      return handle;
    }) as unknown as typeof globalThis.setTimeout;
    let failures = 2;
    const service: KnowledgeConnector = {
      listChanges: async ({ cursor }) => {
        if (cursor === "2" && failures-- > 0) throw new Error("bucket is down");
        return page(Number(cursor ?? 1), 4);
      },
    };
    const { status } = await ragAgent({ connectors: [{ ...s3, maxPages: 1 }], indexing: "background" }, { authorizationFor: staffOnly }, [
      provides({ "acme.s3": service }),
    ]);
    for (const attempt of [1, 2]) {
      await waitFor(`retry ${attempt}`, () => fire !== undefined);
      assert.equal((await status()).sources[0]?.state, "failed");
      fire?.();
    }
    await waitFor("the rest", async () => (await status()).sources[0]?.state === "indexed");
    assert.deepEqual(waits, [60, 120]);
  });

  it("two_agents_syncing_into_one_memory_store_lose_nothing", async () => {
    const store = createMemoryVectorStore();
    const agents = await Promise.all(
      ["one", "two"].map((id) => {
        const changes = Array.from({ length: 30 }, (_, n) => upsert(`${n}.md`, `Policy ${n} of ${id}.`));
        return ragAgent({ connectors: [{ ...s3, id }] }, { authorizationFor: staffOnly, store }, [
          provides({
            "acme.s3": { listChanges: async () => ({ changes, resumeCursor: "1", done: true }) },
            "rag.checkpoints": createMemoryCheckpointStore(),
          }),
        ]);
      }),
    );
    await Promise.all(agents.map(({ sync }) => sync()));
    assert.equal((await storedIds(store)).length, 60);
    const all = await retrieveContext("policy", {
      embedder: createHashEmbedder({ dimensions: 8, id: "fake-embeddings/text-embedding" }),
      store,
      scope,
      topK: 60,
      maxContextTokens: 10_000,
      authorization: { principalId: "alice", tenantId: scope.tenantId, groupIds: ["staff"] },
    });
    assert.equal(all.hits.length, 60, "no grant was lost either");
  });
});
