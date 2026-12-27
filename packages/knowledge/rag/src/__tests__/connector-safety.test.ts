import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { createMemoryCheckpointStore } from "@arnilo/prism-extensions/workflows";
import { createHashEmbedder, createMemoryVectorStore } from "@arnilo/prism-memory-system/core";
import { connectorTransport, readBody } from "../connectors/http.js";
import {
  chunkText,
  createMemoryIngestionStatusStore,
  type IngestionStatus,
  type KnowledgeChange,
  type KnowledgeConnector,
  type RagConfluenceConnectorConfig,
  type RagConnectorConfig,
  type RagGitConnectorConfig,
  type RagGoogleDriveConnectorConfig,
  resolveRagConfig,
} from "../index.js";
import {
  cleanup,
  commit,
  connectorSyncer,
  found,
  provides,
  ragAgent,
  repository,
  STAFF,
  scope,
  staffOnly,
  storedIds,
} from "./connector-fixtures.js";

/** Offline fetch for service/git connectors that must never reach the network. */
const noFetch = (async () => {
  throw new Error("connector test attempted a network fetch");
}) as unknown as typeof globalThis.fetch;

beforeEach(() => {
  process.env.PRISM_TEST_CONNECTOR_TOKEN = "safety-token";
});
afterEach(async () => {
  delete process.env.PRISM_TEST_CONNECTOR_TOKEN;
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
const gitConfig = (path: string, extra: Partial<RagGitConnectorConfig> = {}): RagGitConnectorConfig => ({
  id: "h",
  kind: "git",
  path,
  grants: STAFF,
  ...extra,
});

const upsert = (sourceId: string, text: string, groupIds: readonly string[] = ["staff"]): KnowledgeChange => ({
  kind: "upsert",
  sourceId,
  text,
  contentHash: Buffer.from(text.padEnd(16, ".")).toString("hex").slice(0, 128),
  grants: { sourceId, groupIds, accessVersion: 1 },
});

const asFetch = (answer: (url: URL, init?: RequestInit) => Response | Promise<Response>) =>
  (async (input: RequestInfo | URL, init?: RequestInit) => answer(new URL(String(input)), init)) as unknown as typeof globalThis.fetch;

describe("grants follow the config and the source", () => {
  it("config_changed_and_changed_back_lists_again", async () => {
    const root = await repository({ "a.md": "Alpha policy.", "b.txt": "Beta policy." });
    const store = createMemoryVectorStore();
    const checkpoints = createMemoryCheckpointStore();
    const sync = async (connector: RagGitConnectorConfig) => {
      const rag = await ragAgent({ connectors: [connector] }, { authorizationFor: staffOnly, store }, [
        provides({ "rag.checkpoints": checkpoints }),
      ]);
      const [report] = await rag.sync();
      await rag.agent.dispose();
      return report;
    };
    await sync(gitConfig(root));
    await sync(gitConfig(root, { grants: { groupIds: ["staff", "contractors"] } }));
    assert.equal((await found(store, "policy", ["contractors"])).length, 2);
    await sync(gitConfig(root));
    assert.deepEqual(await found(store, "policy", ["contractors"]), [], "the narrower grants are in force again");
    await sync(gitConfig(root, { glob: "*.md" }));
    assert.deepEqual(await storedIds(store), ["git:h/a.md"]);
    await sync(gitConfig(root));
    assert.deepEqual(await storedIds(store), ["git:h/a.md", "git:h/b.txt"], "a document the other config had deleted is back");
  });

  it("config_changed_back_after_a_failed_sync_lists_again", async () => {
    const root = await repository({ "a.md": "Alpha policy.", "b.md": "Beta policy." });
    const store = createMemoryVectorStore();
    const checkpoints = createMemoryCheckpointStore();
    let failOn = "";
    const failing = {
      ...store,
      setSourceAccess: async (...args: Parameters<typeof store.setSourceAccess>) => {
        if (args[1][0]?.sourceId === failOn) throw new Error("store is down");
        await store.setSourceAccess(...args);
      },
    };
    const sync = async (groupIds: readonly string[]) => {
      const rag = await ragAgent(
        { connectors: [gitConfig(root, { grants: { groupIds } })] },
        { authorizationFor: staffOnly, store: failing },
        [provides({ "rag.checkpoints": checkpoints })],
      );
      return (await rag.sync())[0]?.state;
    };
    await sync(["staff"]);
    failOn = "git:h/b.md";
    assert.equal(await sync(["staff", "contractors"]), "failed");
    assert.deepEqual(await found(store, "policy", ["contractors"]), ["git:h/a.md"]);
    failOn = "";
    assert.equal(await sync(["staff"]), "indexed");
    assert.deepEqual(await found(store, "policy", ["contractors"]), []);
  });

  it("revoked_reader_never_sees_the_new_text", async () => {
    let doc = upsert("a", "the public lunch policy", ["staff", "execs"]);
    const service: KnowledgeConnector = { listChanges: async () => ({ changes: [doc], resumeCursor: "1", done: true }) };
    const inner = createMemoryIngestionStatusStore();
    let broken = false;
    const rows = {
      ...inner,
      set: async (status: IngestionStatus) => {
        if (broken && status.state === "indexed") throw new Error("status store is down");
        await inner.set(status);
      },
    };
    const { sync, store } = await connectorSyncer(s3, noFetch, {}, [provides({ "acme.s3": service, "rag.status": rows })]);
    await sync();
    doc = upsert("a", "the secret merger policy", ["execs"]);
    broken = true;
    assert.equal((await sync()).state, "failed");
    assert.deepEqual(await found(store, "policy", ["staff"]), []);
    assert.deepEqual(await found(store, "policy", ["execs"]), ["service:s3/a"], "whoever keeps access is not locked out");
  });

  it("revocation_applies_while_the_embedder_is_down", async () => {
    const hash = createHashEmbedder({ dimensions: 8, id: "fake-embeddings/text-embedding" });
    let down = false;
    const embedder = {
      id: hash.id,
      dimensions: hash.dimensions,
      embed: async (texts: readonly string[]) => {
        if (down) throw new Error("embedder is down");
        return hash.embed(texts);
      },
    };
    let doc = upsert("a", "the old policy", ["staff"]);
    const service: KnowledgeConnector = { listChanges: async () => ({ changes: [doc], resumeCursor: "1", done: true }) };
    const { sync, store } = await connectorSyncer(s3, noFetch, { embedder }, [provides({ "acme.s3": service })]);
    await sync();
    doc = upsert("a", "the new policy", ["execs"]);
    down = true;
    assert.equal((await sync()).state, "failed");
    assert.deepEqual(await found(store, "policy", ["staff"]), []);
    assert.deepEqual(await found(store, "policy", ["execs"]), [], "the old text is not shown to a new reader either");
    down = false;
    assert.equal((await sync()).upserted, 1);
    assert.deepEqual(await found(store, "policy", ["execs"]), ["service:s3/a"]);
  });

  it("grants_over_the_stores_limit_withhold_one_document", async () => {
    const many = Array.from({ length: 40 }, (_, n) => `group-${n}`);
    const changes = [upsert("a", "alpha policy"), upsert("b", "beta policy", many), upsert("c", "gamma policy")];
    const service: KnowledgeConnector = { listChanges: async () => ({ changes, resumeCursor: "1", done: true }) };
    const { sync, store } = await connectorSyncer(s3, noFetch, {}, [provides({ "acme.s3": service })]);
    const report = await sync();
    assert.deepEqual([report.state, report.code, report.withheld], ["partial", "documents_withheld", 1]);
    assert.deepEqual(await found(store, "policy", ["staff", "group-1"]), ["service:s3/a", "service:s3/c"]);
    assert.throws(
      () => resolveRagConfig({ connectors: [gitConfig("/srv/repo", { grants: { groupIds: many } })] }),
      /grants no vector store accepts/,
      "the same grants in the config fail setup",
    );
  });

  it("stored_connector_documents_are_hidden_without_authorizationFor", async () => {
    const root = await repository({ "a.md": "Alpha policy." });
    const store = createMemoryVectorStore();
    const config = { connectors: [gitConfig(root)], context: true };
    const services = [provides({ "rag.checkpoints": createMemoryCheckpointStore() })];
    await (await ragAgent(config, { authorizationFor: staffOnly, store }, services)).sync();
    const contextOf = async (options: Parameters<typeof ragAgent>[1]) => {
      const { agent, requests } = await ragAgent(config, options, services);
      const session = await agent.session({ id: `reader-${options?.authorizationFor ? "known" : "unknown"}`, create: true });
      await session.run("What is the policy?");
      await session.close();
      return JSON.stringify(requests);
    };
    assert.match(await contextOf({ authorizationFor: staffOnly, store }), /Alpha policy/);
    assert.doesNotMatch(await contextOf({ store }), /Alpha policy/);
  });

  it("unchanged_document_keeps_its_counts_in_the_status_store", async () => {
    const root = await repository({ "a.md": "Alpha policy." });
    const store = createMemoryVectorStore();
    const rows = createMemoryIngestionStatusStore();
    for (let run = 0; run < 2; run += 1) {
      // No checkpoint service: the second agent lists the same commit again.
      const { sync } = await ragAgent({ connectors: [gitConfig(root)] }, { authorizationFor: staffOnly, store }, [
        provides({ "rag.status": rows }),
      ]);
      await sync();
      const [row] = (await rows.list(scope, { limit: 10 })).entries;
      assert.deepEqual([row?.state, row?.bytes, row?.chunks], ["indexed", 13, 1]);
    }
  });
});

describe("one document or one server cannot stop the connector", () => {
  it("document_over_the_chunk_limit_is_withheld_and_the_rest_is_indexed", async () => {
    // Under the size limit for one file, but each paragraph ends just past the middle of a chunk.
    const text = `${"w".repeat(501)}\n\n`.repeat(2_084);
    assert.throws(() => chunkText(text, { sourceId: "a" }), /chunk count exceeds 2048/);
    const root = await repository({ "a.md": text, "b.md": "Beta policy." });
    const { sync, store } = await connectorSyncer(gitConfig(root), noFetch);
    const report = await sync();
    assert.deepEqual([report.state, report.withheld, report.upserted], ["partial", 1, 1]);
    await commit(root, { "c.md": "Gamma policy." });
    await sync();
    assert.deepEqual(await storedIds(store), ["git:h/b.md", "git:h/c.md"]);
  });

  it("git_paths_no_metadata_field_can_hold_do_not_stop_the_repository", async () => {
    const root = await repository({ "b.md": "Beta policy." });
    // No file system takes such paths, so they are written straight into the history.
    const long = `${"d".repeat(3_000)}/a.md`;
    const longer = `${"d".repeat(18_000)}/a.md`;
    const file = (path: string) => `M 100644 inline ${path}\ndata 13\nAlpha policy.\n`;
    const stream = `commit refs/heads/deep\ncommitter P <p@example.com> 1700000000 +0000\ndata 1\nx\n${file(long)}${file(longer)}${file("c.md")}\n`;
    const imported = spawnSync("/usr/bin/git", ["fast-import", "--quiet"], { cwd: root, input: stream, encoding: "utf8" });
    assert.equal(imported.status, 0, imported.stderr);
    const { sync, store } = await connectorSyncer(gitConfig(root, { ref: "deep" }), noFetch);
    const report = await sync();
    assert.deepEqual([report.state, report.upserted, report.withheld], ["indexed", 2, 0], report.message);
    assert.ok((await storedIds(store)).includes("git:h/c.md"));
    assert.equal(
      (await storedIds(store)).some((id) => id.length > 5_000),
      false,
    );
  });

  it("metadata_over_the_limit_withholds_the_document", async () => {
    const big = { ...upsert("a", "alpha policy"), metadata: { note: "x".repeat(20_000) } } as KnowledgeChange;
    const service: KnowledgeConnector = {
      listChanges: async () => ({ changes: [big, upsert("b", "beta policy")], resumeCursor: "1", done: true }),
    };
    const { sync, store } = await connectorSyncer(s3, noFetch, {}, [provides({ "acme.s3": service })]);
    assert.deepEqual([(await sync()).withheld, await storedIds(store)], [1, ["service:s3/b"]]);
  });

  it("nul_characters_are_not_stored", async () => {
    const root = await repository({ "a.md": "Alpha\0 policy." });
    const { sync, store } = await connectorSyncer(gitConfig(root), noFetch);
    await sync();
    const stored = await store.listByThread?.({
      tenantId: scope.tenantId,
      resourceId: scope.resourceId,
      threadId: scope.corpusId,
      limit: 5,
    });
    assert.deepEqual(
      stored?.records.map(({ text }) => text),
      ["Alpha policy."],
    );
  });

  it("confluence_page_with_a_very_long_title_is_indexed_with_a_clipped_one", async () => {
    const title = `${"\0é".repeat(10_000)}`;
    const fetch = asFetch((url) => {
      const path = url.pathname.replace("/wiki/api/v2", "");
      if (path === "/spaces") return Response.json({ results: [{ key: "ENG", id: "11" }] });
      if (path === "/pages") {
        return Response.json({ results: [{ id: "1", title, version: { number: 1, createdAt: "2026-01-01T00:00:00.000Z" } }], _links: {} });
      }
      if (path.endsWith("/restriction-state")) return Response.json({ state: "OPEN" });
      return Response.json({ id: "1", body: { storage: { value: "<p>Travel policy</p>" } } });
    });
    const { sync, store } = await connectorSyncer(wiki, fetch);
    assert.equal((await sync()).state, "indexed");
    const stored = await store.listByThread?.({
      tenantId: scope.tenantId,
      resourceId: scope.resourceId,
      threadId: scope.corpusId,
      limit: 1,
    });
    const kept = stored?.records[0]?.metadata?.title;
    assert.ok(typeof kept === "string" && /^é+$/.test(kept) && Buffer.byteLength(kept) <= 1024);
  });

  it("silent_server_and_stalled_body_fail_the_connector", async () => {
    for (const config of [wiki, drive]) {
      const silent = await connectorSyncer(
        { ...config, requestTimeoutMs: 40 },
        asFetch(() => new Promise<Response>(() => {})),
      );
      const report = await silent.sync();
      assert.deepEqual([report.state, report.code], ["failed", "ERR_PRISM_RAG_TIMEOUT"]);
      assert.match(String(report.message), /timed out after 40 ms/);
      const stalled = await connectorSyncer(
        { ...config, requestTimeoutMs: 40 },
        asFetch(() => new Response(new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode("{")) }))),
      );
      assert.equal((await stalled.sync()).code, "ERR_PRISM_RAG_TIMEOUT");
    }
  });

  it("pinned_requests_time_out_and_leave_no_listener_behind", async () => {
    const answers: RequestListener[] = [
      (_request, response) => void response.end("ok"),
      () => {},
      (_request, response) => {
        response.writeHead(200, { "content-length": "10" });
        response.write("half");
      },
    ];
    const server = createServer((request, response) => answers[Number(request.url?.slice(1))]?.(request, response));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const send = connectorTransport("Test", { allowLoopback: true, requestTimeoutMs: 100 });
      const caller = new AbortController();
      const read = async (path: string) =>
        Buffer.from(await readBody(await send(`${root}/${path}`, { signal: caller.signal }), 100, "Test")).toString();
      assert.equal(await read("0"), "ok");
      await assert.rejects(read("1"), /Test request timed out/);
      await assert.rejects(read("2"), /Test request timed out/);
      const unread = await send(`${root}/0`, { signal: caller.signal });
      await unread.body?.cancel();
      assert.equal(getEventListeners(caller.signal, "abort").length, 0);
      const waiting = read("1");
      caller.abort(new Error("stopped by the host"));
      await assert.rejects(waiting, /stopped by the host/);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("endless_cursors_fail_the_sync", async () => {
    let calls = 0;
    const endless = (cursor: () => string): KnowledgeConnector => ({
      listChanges: async () => {
        calls += 1;
        return { changes: [], resumeCursor: cursor(), done: false };
      },
    });
    const fresh = await connectorSyncer(s3, noFetch, {}, [provides({ "acme.s3": endless(() => `c${calls}`) })]);
    const report = await fresh.sync();
    assert.deepEqual([report.state, calls], ["failed", 100]);
    assert.match(String((await (await connectorSyncer(wiki, endlessConfluence())).sync()).message), /100 empty pages in a row/);

    let turn = 0;
    const circle: KnowledgeConnector = {
      listChanges: async () => ({ changes: [upsert("a", "alpha policy")], resumeCursor: `c${turn++ % 3}`, done: false }),
    };
    assert.equal((await (await connectorSyncer(s3, noFetch, {}, [provides({ "acme.s3": circle })])).sync()).state, "failed");
    assert.equal(turn, 4);
  });

  function endlessConfluence() {
    let next = 0;
    return asFetch((url) => {
      if (url.pathname.endsWith("/spaces")) return Response.json({ results: [{ key: "ENG", id: "11" }] });
      next += 1;
      return Response.json({ results: [], _links: { next: `/wiki/api/v2/pages?cursor=n${next}` } });
    });
  }

  it("drive_pages_without_an_indexable_file_are_not_empty", async () => {
    const fetch = asFetch((url) => {
      if (url.pathname.endsWith("/startPageToken")) return Response.json({ startPageToken: "1" });
      if (url.pathname.endsWith("/changes")) return Response.json({ changes: [], newStartPageToken: "1" });
      const at = Number(url.searchParams.get("pageToken") ?? 0);
      return Response.json({ files: [{ id: `i${at}`, mimeType: "image/png" }], ...(at < 150 ? { nextPageToken: String(at + 1) } : {}) });
    });
    assert.equal((await (await connectorSyncer(drive, fetch)).sync()).state, "indexed");
  });

  it("listing_another_agent_moved_on_is_started_again", async () => {
    const store = createMemoryVectorStore();
    const checkpoints = createMemoryCheckpointStore();
    const root = await repository({ "b.md": "Beta policy.", "c.md": "Gamma policy.", "d.md": "Delta policy." });
    const build = () =>
      ragAgent({ connectors: [gitConfig(root, { pageSize: 1, maxPages: 1 })] }, { authorizationFor: staffOnly, store }, [
        provides({ "rag.checkpoints": checkpoints }),
      ]);
    const [one, two] = [await build(), await build()];
    await one.agent.commands.run("rag:reindex", {});
    await commit(root, { "a.md": "Alpha policy." });
    // The second agent lists the newer commit from its start; its cursor says nothing about what the first one read.
    await two.agent.commands.run("rag:reindex", {});
    await one.sync();
    await one.sync();
    assert.deepEqual(await storedIds(store), ["git:h/a.md", "git:h/b.md", "git:h/c.md", "git:h/d.md"]);
  });
});
