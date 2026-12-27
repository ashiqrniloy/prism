import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { EmbeddingsProvider } from "@arnilo/prism";
import { createMemoryCheckpointStore } from "@arnilo/prism-extensions/workflows";
import { createHashEmbedder, createMemoryVectorStore, type Embedder } from "@arnilo/prism-memory-system/core";
import { createManagedConnector } from "../connectors/managed.js";
import {
  type KnowledgeChange,
  type KnowledgeConnector,
  type RagConnectorConfig,
  type RagGoogleDriveConnectorConfig,
  syncKnowledge,
} from "../index.js";
import { retrieveVisible } from "../retrieve.js";
import { cleanup, connectorSyncer, found, provides, ragAgent, scope, staffOnly, storedIds, tempDir } from "./connector-fixtures.js";

/** Offline fetch for service/git connectors that must never reach the network. */
const noFetch = (async () => {
  throw new Error("connector test attempted a network fetch");
}) as unknown as typeof globalThis.fetch;

const realSetTimeout = globalThis.setTimeout;

beforeEach(() => {
  process.env.PRISM_TEST_CONNECTOR_TOKEN = "recovery-token";
});
afterEach(async () => {
  delete process.env.PRISM_TEST_CONNECTOR_TOKEN;
  globalThis.setTimeout = realSetTimeout;
  await cleanup();
});

const s3: RagConnectorConfig = { id: "s3", kind: "service", service: "acme.s3" };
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
const pause = (ms: number) => new Promise((resolve) => realSetTimeout(resolve, ms));

async function waitFor(what: string, done: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (await done()) return;
    await pause(5);
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** The hash embedder, failing for as long as `fails` says so for one of the texts. */
function flakyEmbedder(fails: (text: string) => boolean): Embedder {
  const hash = createHashEmbedder({ dimensions: 8, id: "fake-embeddings/text-embedding" });
  return {
    id: hash.id,
    dimensions: hash.dimensions,
    embed: async (texts) => {
      if (texts.some(fails)) throw new Error("embedder is down");
      return hash.embed(texts);
    },
  };
}

/** Fails every batch that holds the word "broken", and counts them. */
function failOnBroken(provider: EmbeddingsProvider): () => number {
  let failures = 0;
  const embedMany = provider.embedMany.bind(provider);
  Object.assign(provider, {
    embedMany: async (request: Parameters<typeof embedMany>[0]) => {
      if (request.inputs.some((input) => input.includes("broken"))) {
        failures += 1;
        throw new Error("401");
      }
      return embedMany(request);
    },
  });
  return () => failures;
}

/** Keeps every timer of 20 seconds or more until `fire()`, and records its wait in seconds. */
function heldTimers() {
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
  return { waits, armed: () => fire !== undefined, fire: () => fire?.() };
}

describe("a pass over the sources that fails", () => {
  it("failed_reindex_with_waiting_connector_pages_does_not_loop", async () => {
    const root = await tempDir();
    await writeFile(join(root, "a.md"), "alpha");
    // A timer that is due at once fires only after the reindex below has failed.
    globalThis.setTimeout = ((callback: () => void, ms = 0) =>
      realSetTimeout(callback, ms === 0 ? 40 : ms)) as typeof globalThis.setTimeout;
    let lists = 0;
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const service: KnowledgeConnector = {
      listChanges: async ({ cursor }) => {
        lists += 1;
        if (lists === 1) await gate;
        return page(Number(cursor ?? 1), 4);
      },
    };
    const { agent, embeddings, status } = await ragAgent(
      { sources: [{ path: root }], connectors: [{ ...s3, maxPages: 1 }], indexing: "background" },
      { authorizationFor: staffOnly },
      [provides({ "acme.s3": service })],
    );
    const failures = failOnBroken(embeddings.provider);
    await waitFor("the start pass", () => lists > 0);
    await writeFile(join(root, "b.md"), "broken");
    const reindex = agent.commands.run("rag:reindex", {});
    open();
    await assert.rejects(Promise.resolve(reindex));
    await waitFor("the connector's other pages", async () => (await status()).sources[1]?.state === "indexed");
    await pause(150);
    assert.equal(failures(), 1, "the sources are left to the next retrieval");
    assert.equal(lists, 4);
    assert.equal((await status()).state, "failed", "the connector's success does not hide the failed pass");
  });

  it("a_connector_that_works_does_not_repeat_the_failure_note", async () => {
    const root = await tempDir();
    await writeFile(join(root, "a.md"), "broken");
    const timers = heldTimers();
    let lists = 0;
    const service: KnowledgeConnector = {
      listChanges: async () => {
        lists += 1;
        return { changes: [], resumeCursor: "1", done: true };
      },
    };
    const { embeddings, notes } = await ragAgent(
      { sources: [{ path: root }], connectors: [{ ...s3, intervalMs: 60_000 }], indexing: "background", intervalMs: 90_000 },
      { authorizationFor: staffOnly },
      [provides({ "acme.s3": service })],
    );
    const failures = failOnBroken(embeddings.provider);
    for (let step = 0; step < 6; step += 1) {
      await waitFor("the timer", timers.armed);
      timers.fire();
    }
    await waitFor("the timer", timers.armed);
    assert.ok(failures() > 0 && lists > 0, "both ran");
    assert.equal(notes().filter((note) => note.includes("background indexing failed")).length, 1);
  });

  it("a_file_that_cannot_be_embedded_holds_no_connector_back", async () => {
    const root = await tempDir();
    await writeFile(join(root, "a.md"), "alpha");
    const timers = heldTimers();
    const store = createMemoryVectorStore();
    const thread = { tenantId: scope.tenantId, resourceId: scope.resourceId, threadId: scope.corpusId };
    const mayRead = () =>
      store.checkSourceAccess?.(thread, "service:s3/doc", { principalId: "alice", tenantId: "prism", groupIds: ["staff"] });
    let grant = "staff";
    let lists = 0;
    const service: KnowledgeConnector = {
      listChanges: async () => {
        lists += 1;
        return { changes: [upsert("doc", "The team policy.", [grant])], resumeCursor: String(lists), done: true };
      },
    };
    const { embeddings, status } = await ragAgent(
      { sources: [{ path: root }], connectors: [s3], indexing: "background", intervalMs: 60_000 },
      { authorizationFor: staffOnly, store },
      [provides({ "acme.s3": service, "rag.checkpoints": createMemoryCheckpointStore() })],
    );
    const failures = failOnBroken(embeddings.provider);
    await waitFor("the first pass", timers.armed);
    assert.deepEqual([lists, await mayRead()], [1, true]);

    await writeFile(join(root, "b.md"), "broken");
    grant = "execs";
    timers.fire();
    await waitFor("the second pass", timers.armed);
    assert.deepEqual([failures(), lists, await mayRead()], [1, 2, false], "the revocation of the same pass applies");
    const after = await status();
    assert.deepEqual([after.state, ...after.sources.map(({ state }) => state)], ["failed", "failed", "indexed"]);
  });
});

describe("a listing goes on where it stopped", () => {
  const listing = (last: number) => {
    const asked: string[] = [];
    const answer = (url: URL): Response => {
      if (url.pathname.endsWith("/startPageToken")) return Response.json({ startPageToken: "1" });
      if (url.pathname.endsWith("/changes")) return Response.json({ changes: [], newStartPageToken: "1" });
      if (url.searchParams.has("alt")) return new Response(`policy-${url.pathname.split("/").at(-1)}.`);
      const at = Number(url.searchParams.get("pageToken") ?? 0);
      asked.push(String(at));
      const permissions = [{ type: "domain", domain: "staff.example" }];
      return Response.json({
        files: [{ id: `f${at}`, mimeType: "text/plain", permissions }],
        ...(at < last ? { nextPageToken: String(at + 1) } : {}),
      });
    };
    return { asked, fetch: (async (input: RequestInfo | URL) => answer(new URL(String(input)))) as typeof globalThis.fetch };
  };
  const drive: RagGoogleDriveConnectorConfig = {
    id: "g",
    kind: "google-drive",
    token: "env:PRISM_TEST_CONNECTOR_TOKEN",
    access: { domains: { "staff.example": "staff" } },
  };

  it("embedder_failure_keeps_the_pages_already_applied", async () => {
    const { asked, fetch } = listing(5);
    let broken = true;
    const store = createMemoryVectorStore();
    const { sync } = await connectorSyncer(drive, fetch, {
      store,
      embedder: flakyEmbedder((text) => broken && text.includes("policy-f4.")),
    });
    await sync();
    assert.deepEqual(asked.splice(0), ["0", "1", "2", "3", "4"]);
    await sync();
    assert.deepEqual(asked.splice(0), ["4"], "a page that failed twice is still the only one read again");
    broken = false;
    const report = await sync();
    assert.deepEqual([report.state, report.deleted, asked], ["indexed", 0, ["4", "5"]]);
    assert.equal((await storedIds(store)).length, 6);
  });

  it("names_of_a_page_that_was_not_applied_do_not_protect_a_document", async () => {
    let names = ["a", "b"];
    const at = (cursor: string | undefined) => (cursor === undefined ? ["x"] : names);
    const managed = createManagedConnector({
      id: "s3",
      configDigest: "digest",
      source: {
        listChanges: async ({ cursor }) => ({
          changes: at(cursor).map((id) => upsert(id, `${id} policy`)),
          resumeCursor: cursor === undefined ? "1" : "2",
          done: cursor !== undefined,
          listing: cursor === undefined ? "partial" : "complete",
        }),
      },
      stored: async function* () {
        yield* ["a", "b", "x"];
      },
    });
    const first = await managed.listChanges({ limit: 10 });
    await managed.listChanges({ cursor: first.resumeCursor, limit: 10 });
    names = ["b"];
    managed.begin();
    const again = await managed.listChanges({ cursor: first.resumeCursor, limit: 10 });
    assert.deepEqual(
      again.changes.map(({ kind, sourceId }) => [kind, sourceId]),
      [
        ["upsert", "b"],
        ["delete", "a"],
      ],
    );
  });

  it("progress_between_two_failures_starts_the_wait_again", async () => {
    const timers = heldTimers();
    const failing = new Map([
      ["2", 2],
      ["4", 2],
    ]);
    const service: KnowledgeConnector = {
      listChanges: async ({ cursor }) => {
        const left = failing.get(cursor ?? "") ?? 0;
        if (left > 0) {
          failing.set(cursor ?? "", left - 1);
          throw new Error("bucket is down");
        }
        return page(Number(cursor ?? 1), 5);
      },
    };
    const { status } = await ragAgent({ connectors: [{ ...s3, maxPages: 1 }], indexing: "background" }, { authorizationFor: staffOnly }, [
      provides({ "acme.s3": service }),
    ]);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await waitFor(`retry ${attempt}`, timers.armed);
      timers.fire();
    }
    await waitFor("the rest", async () => (await status()).sources[0]?.state === "indexed");
    assert.deepEqual(timers.waits, [60, 120, 60, 120]);
  });
});

describe("lost access does not wait for the embedder", () => {
  it("one_document_that_cannot_be_embedded_holds_no_revocation_back", async () => {
    let down = false;
    let changes: KnowledgeChange[] = ["a", "b", "c", "d", "e", "f"].map((id) => upsert(id, `${id} policy`, ["staff", "execs"]));
    const service: KnowledgeConnector = { listChanges: async () => ({ changes, resumeCursor: "1", done: true }) };
    const { sync, store } = await connectorSyncer(s3, noFetch, { embedder: flakyEmbedder(() => down) }, [provides({ "acme.s3": service })]);
    await sync();
    changes = [
      upsert("a", "a new policy", ["staff", "execs"]),
      { kind: "withhold", sourceId: "b", freshness: "unavailable" },
      { kind: "delete", sourceId: "c" },
      { kind: "acl", sourceId: "d", grants: { sourceId: "d", groupIds: ["execs"], accessVersion: 1 } },
      upsert("e", "e new policy", ["execs"]),
      upsert("f", "f new policy", ["staff"]),
      { kind: "delete", sourceId: "f" },
      { kind: "acl", sourceId: "a", grants: { sourceId: "a", groupIds: ["execs", "board"], accessVersion: 1 } },
    ];
    down = true;
    assert.equal((await sync()).state, "failed");
    assert.deepEqual(await found(store, "policy", ["staff"]), []);
    const ids = ["a", "d", "e"].map((id) => `service:s3/${id}`);
    assert.deepEqual(await found(store, "policy", ["execs"]), ids, "whoever keeps access is not locked out");
    assert.deepEqual(await found(store, "policy", ["board"]), [], "a new reader never sees the old text");
    down = false;
    const report = await sync();
    assert.deepEqual([report.state, report.upserted, report.deleted], ["partial", 2, 2]);
    assert.deepEqual(await found(store, "policy", ["execs"]), ids);
    assert.deepEqual(await found(store, "policy", ["board"]), ["service:s3/a"]);
    assert.deepEqual(await found(store, "policy", ["staff"]), []);
  });

  it("the_last_change_of_a_document_on_a_page_wins", async () => {
    const texts: string[] = [];
    const embedder = flakyEmbedder((text) => {
      texts.push(text);
      return false;
    });
    const store = createMemoryVectorStore();
    const result = await syncKnowledge({
      connector: {
        listChanges: async () => ({
          changes: [
            upsert("a", "a first"),
            upsert("a", "a second"),
            { kind: "withhold", sourceId: "b", freshness: "stale" },
            upsert("b", "b first"),
            upsert("c", "c first"),
            { kind: "withhold", sourceId: "c", freshness: "stale" },
          ],
          resumeCursor: "1",
          done: true,
        }),
      },
      checkpoints: createMemoryCheckpointStore(),
      checkpoint: { namespace: "t", key: "t", tenantId: scope.tenantId },
      store,
      embedder,
      scope,
    });
    assert.deepEqual(texts.sort(), ["a second", "b first"]);
    assert.deepEqual([result.upserted, result.withheld], [2, 2]);
    assert.deepEqual(await found(store, "first second"), ["a", "b"]);
  });

  it("revocation_applies_before_the_embedder_dimensions_are_known", async () => {
    const store = createMemoryVectorStore();
    let changes: KnowledgeChange[] = [upsert("a", "a policy"), upsert("b", "b policy")];
    const services = [provides({ "acme.s3": { listChanges: async () => ({ changes, resumeCursor: "1", done: true }) } })];
    await (await connectorSyncer(s3, noFetch, { store }, services)).sync();
    changes = [upsert("a", "a new policy", ["execs"]), { kind: "delete", sourceId: "b" }];
    const embedder = { ...flakyEmbedder(() => true), dimensions: 0 };
    assert.equal((await (await connectorSyncer(s3, noFetch, { store, embedder }, services)).sync()).state, "failed");
    assert.deepEqual(await found(store, "policy", ["staff"]), []);
  });

  it("connectors_run_without_an_embedding_call_until_there_is_text", async () => {
    let changes: KnowledgeChange[] = [];
    const service: KnowledgeConnector = { listChanges: async () => ({ changes, resumeCursor: "1", done: true }) };
    const { agent, embeddings, sync, requests } = await ragAgent(
      {
        connectors: [s3],
        context: true,
        embeddings: { model: { provider: "mock", model: "text-embedding", capabilities: { embeddings: true } } as never },
      },
      { authorizationFor: staffOnly },
      [provides({ "acme.s3": service })],
    );
    let calls = 0;
    const embedMany = embeddings.provider.embedMany.bind(embeddings.provider);
    Object.assign(embeddings.provider, {
      embedMany: (request: Parameters<typeof embedMany>[0]) => {
        calls += 1;
        return embedMany(request);
      },
    });
    await agent.commands.run("rag:reindex", {});
    assert.equal(calls, 0);
    const session = await agent.session({ id: "reader", create: true });
    await session.run("What is the policy?");
    changes = [upsert("a", "The travel policy.")];
    await sync();
    await session.run("What is the travel policy?");
    await session.close();
    assert.match(JSON.stringify(requests.at(-1)), /The travel policy\./);
  });
});

it("hidden_document_of_another_embedder_is_passed_over", async () => {
  const store = createMemoryVectorStore();
  const service: KnowledgeConnector = { listChanges: async () => ({ changes: [upsert("a", "x policy")], resumeCursor: "1", done: true }) };
  await (await connectorSyncer(s3, noFetch, { store }, [provides({ "acme.s3": service })])).sync();
  const options = { embedder: createHashEmbedder({ dimensions: 8, id: "new-model" }), store, scope };
  const hidden = await retrieveVisible("policy", options, (metadata) => metadata.ragConnector === undefined);
  assert.deepEqual(hidden.hits, []);
  await assert.rejects(retrieveVisible("policy", options), /embedder mismatch/, "a visible one still fails the retrieval");
});

describe("members of a shared drive", () => {
  const config = (extra: Partial<RagGoogleDriveConnectorConfig> = {}): RagGoogleDriveConnectorConfig => ({
    id: "g",
    kind: "google-drive",
    driveId: "team",
    token: "env:PRISM_TEST_CONNECTOR_TOKEN",
    access: { users: { "bob@staff.example": "bob", "al@staff.example": "al" } },
    ...extra,
  });
  /** A shared drive with a change log: `log` holds one page of entries per position. */
  function sharedDrive() {
    const state = {
      members: ["bob@staff.example", "al@staff.example"],
      files: ["f", "h"],
      log: [] as object[],
      listings: 0,
      onList: undefined as (() => void) | undefined,
    };
    const answer = (url: URL): Response => {
      const end = String(state.log.length);
      if (url.pathname.endsWith("/startPageToken")) return Response.json({ startPageToken: end });
      if (url.pathname.endsWith("/changes")) {
        assert.match(url.searchParams.get("fields") ?? "", /changes\(changeType,driveId,/);
        const at = Number(url.searchParams.get("pageToken"));
        // One entry per page.
        const rest = at + 1 < state.log.length ? { nextPageToken: String(at + 1) } : { newStartPageToken: end };
        return Response.json({ changes: state.log.slice(at, at + 1), ...rest });
      }
      if (url.pathname.endsWith("/permissions")) {
        return Response.json({ permissions: state.members.map((emailAddress) => ({ type: "user", emailAddress })) });
      }
      if (url.searchParams.has("alt")) return new Response("The team policy.");
      state.listings += 1;
      const files = state.files.map((id) => ({ id, mimeType: "text/plain", driveId: "team" }));
      state.onList?.();
      return Response.json({ files });
    };
    return { state, fetch: (async (input: RequestInfo | URL) => answer(new URL(String(input)))) as typeof globalThis.fetch };
  }
  const memberChange = { changeType: "drive", driveId: "team", removed: false };
  const mayRead = (store: ReturnType<typeof createMemoryVectorStore>, principalId: string, file = "f") =>
    store.checkSourceAccess?.({ tenantId: scope.tenantId, resourceId: scope.resourceId, threadId: scope.corpusId }, `drive:g/${file}`, {
      tenantId: scope.tenantId,
      principalId,
    });
  const build = async (extra: Partial<RagGoogleDriveConnectorConfig> = {}) => {
    const drive = sharedDrive();
    const store = createMemoryVectorStore();
    const { sync, embeds } = await connectorSyncer(config(extra), drive.fetch, { store });
    await sync();
    return { ...drive, store, sync, embeds };
  };

  it("removed_member_loses_every_file_with_the_next_sync", async () => {
    const { state, store, sync, embeds } = await build();
    assert.deepEqual([await mayRead(store, "bob"), await mayRead(store, "al"), state.listings], [true, true, 1]);
    state.members = ["al@staff.example"];
    state.files = ["f"];
    state.log.push(memberChange, { changeType: "file", fileId: "h", driveId: "team", removed: true }, memberChange);
    const before = embeds();
    const report = await sync();
    assert.deepEqual([report.state, report.deleted, state.listings], ["indexed", 1, 2], "one listing, however many entries");
    assert.deepEqual([await mayRead(store, "bob"), await mayRead(store, "al")], [false, true]);
    assert.deepEqual(await storedIds(store), ["drive:g/f"]);
    assert.equal(embeds(), before);
    await sync();
    assert.equal(state.listings, 2, "a drive without changes is not listed again");
  });

  it("member_change_during_the_listing_waits_for_the_next_sync", async () => {
    const { state, store, sync } = await build();
    state.log.push(memberChange);
    state.onList = () => {
      state.members = ["al@staff.example"];
      state.log.push(memberChange);
    };
    assert.equal((await sync()).state, "indexed");
    assert.equal(state.listings, 2, "a drive that never rests cannot hold a sync for ever");
    state.onList = undefined;
    await sync();
    assert.deepEqual([state.listings, await mayRead(store, "bob")], [3, false]);
    await sync();
    assert.equal(state.listings, 3);
  });

  it("access_drive_does_not_report_is_found_by_a_full_listing", async () => {
    const { state, store, sync } = await build({ fullListEvery: 2 });
    state.members = ["al@staff.example"];
    await sync();
    assert.deepEqual([state.listings, await mayRead(store, "bob")], [1, true]);
    await sync();
    assert.deepEqual([state.listings, await mayRead(store, "bob")], [2, false]);
    await sync();
    assert.equal(state.listings, 2);
  });

  it("file_missing_from_a_repeated_listing_is_deleted", async () => {
    const { state, store, sync } = await build({ fullListEvery: 1 });
    state.files = ["f"];
    state.onList = () => {
      state.onList = undefined;
      const file = { id: "new", mimeType: "text/plain", driveId: "team" };
      state.log.push({ changeType: "file", fileId: "new", driveId: "team", file });
    };
    const report = await sync();
    assert.deepEqual([report.state, report.deleted, state.listings], ["indexed", 1, 2]);
    assert.deepEqual(await storedIds(store), ["drive:g/f", "drive:g/new"], "a file added during the listing stays");
  });

  it("shared_drive_file_is_withheld_without_a_drive_id", async () => {
    const { fetch } = sharedDrive();
    const { sync } = await connectorSyncer(config({ driveId: undefined }), fetch);
    const report = await sync();
    assert.deepEqual([report.state, report.withheld, report.upserted], ["partial", 2, 0]);
  });
});
