import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createAgent,
  definePackage,
  type EmbeddingsProvider,
  type JsonObject,
  type PackageInstance,
  type ProviderEvent,
  type ProviderRequest,
} from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import { createHashEmbedder } from "@arnilo/prism-memory-system/core";

import memoryRag, { createMemoryIngestionStatusStore, type RagConfig, type RagIndexStatus } from "../index.js";
import { gatedEmbeddings } from "./gated-embeddings.js";

const MODEL = { provider: "mock", model: "text-embedding", capabilities: { embeddings: true } } as const;
const scope = { tenantId: "prism", resourceId: "rag", corpusId: "default" };
const realSetTimeout = globalThis.setTimeout;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function docs(files: Readonly<Record<string, string | Uint8Array>>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "prism-rag-background-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);
  return root;
}

const searchTurn = (id: string, query = "approval"): readonly ProviderEvent[] => [
  providerToolCall(toolCallContent(id, "rag_search", { query })),
  providerDone(),
];
const answerTurn = [providerTextDelta("answered"), providerDone()];

interface SetupOptions {
  readonly config: RagConfig;
  readonly embeddings: EmbeddingsProvider;
  readonly script?: readonly (readonly ProviderEvent[])[];
  readonly packages?: readonly PackageInstance[];
}

async function setup(options: SetupOptions) {
  const requests: ProviderRequest[] = [];
  const provider = mockProvider(options.script ?? [answerTurn], {
    embeddings: options.embeddings,
    onRequest: (request) => requests.push(request),
  });
  const agent = await createAgent({
    model: { provider: "mock", model: "main" },
    packages: [
      provider,
      memoryRag({ embeddings: { model: MODEL as never, dimensions: 8 }, ...options.config }),
      ...(options.packages ?? []),
    ],
  });
  cleanups.push(() => agent.dispose());
  const status = async () => (await agent.commands.run("rag:status", {})) as unknown as RagIndexStatus;
  return { agent, requests, status, transcript: () => JSON.stringify(requests.at(-1)?.messages ?? []) };
}

async function waitFor(what: string, done: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (await done()) return;
    await new Promise((resolve) => realSetTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** Runs timers of `intervalMs` when `fire()` is called instead of after a real minute; every other timer is untouched. */
function controlledInterval(intervalMs: number) {
  let pending: { readonly fire: () => void } | undefined;
  let armed = 0;
  const controlled = (callback: () => void, ms?: number, ...args: unknown[]) => {
    if (ms !== intervalMs) return realSetTimeout(callback, ms, ...(args as []));
    armed += 1;
    // A real, unfired timer, so `unref` and `clearTimeout` keep working on the handle.
    const handle = realSetTimeout(() => {}, ms);
    pending = {
      fire: () => {
        clearTimeout(handle);
        callback();
      },
    };
    return handle;
  };
  globalThis.setTimeout = controlled as unknown as typeof globalThis.setTimeout;
  cleanups.push(() => {
    globalThis.setTimeout = realSetTimeout;
  });
  return {
    armed: () => armed,
    fire: () => {
      const timer = pending;
      pending = undefined;
      assert.ok(timer, "an interval timer is armed");
      timer.fire();
    },
  };
}

const INTERVAL = 60_000;

describe("background indexing", () => {
  it("background_indexing_starts_after_create_agent", async () => {
    const root = await docs({ "approval.md": "# Approval\n\nApproval rechecks policy." });
    const embeddings = gatedEmbeddings();
    // Its setup outlasts a zero-delay timer, and it provides the service the URL source needs.
    const lateWeb = definePackage({
      name: "@acme/late-web",
      version: "0.0.0",
      requires: { api: 4 },
      async setup(prism) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        prism.services.provide("web.fetch", {
          fetch: async (url: string) => ({
            citationId: "web:test:guide",
            provider: "firecrawl",
            url,
            markdown: "# Remote guide\n\nRemote approval text.",
            retrievedAt: "2026-01-01T00:00:00.000Z",
            untrusted: true,
          }),
        });
      },
    })();
    const { agent, status } = await setup({
      config: { sources: [{ path: root }, { url: "https://example.com/guide.md" }], indexing: "background" },
      embeddings: embeddings.provider,
      packages: [lateWeb],
    });
    assert.equal(embeddings.calls(), 0, "createAgent does not wait for or start an embedding call");
    await waitFor("the background pass", async () => (await status()).state === "ready");
    assert.equal(embeddings.calls(), 2, "both sources were embedded without any rag_search");
    assert.deepEqual(
      (await status()).sources.map(({ id, kind, state, files, chunks }) => ({ id, kind, state, files, chunks })),
      [
        { id: root, kind: "path", state: "indexed", files: 1, chunks: 1 },
        { id: "https://example.com/guide.md", kind: "url", state: "indexed", files: 1, chunks: 1 },
      ],
    );
    assert.deepEqual(
      agent.inspect().statusNotes.filter((note) => /rag/.test(note.message)),
      [],
    );
  });

  it("search_during_indexing_joins_the_run_and_says_so", async () => {
    const root = await docs({ "approval.md": "# Approval\n\nApproval rechecks policy." });
    const embeddings = gatedEmbeddings();
    embeddings.close();
    const { agent, status, transcript } = await setup({
      config: { sources: [{ path: root }], indexing: "background", intervalMs: INTERVAL },
      embeddings: embeddings.provider,
      script: [searchTurn("c1"), answerTurn],
    });
    await embeddings.called;
    assert.equal((await status()).state, "indexing");
    const session = await agent.session({ id: "join", create: true });
    const search = session.run("first");
    await new Promise((resolve) => realSetTimeout(resolve, 30));
    assert.equal(embeddings.calls(), 1, "the search waits for the running pass instead of starting another");
    embeddings.open();
    await search;
    assert.equal(embeddings.calls(), 2, "one file and one query were embedded");
    assert.match(transcript(), /Approval rechecks policy/);
    assert.match(transcript(), /"index":"ready"/);
    await session.close();
  });

  it("interval_rerun_does_not_block_search", async () => {
    const root = await docs({ "approval.md": "# Approval\n\nApproval rechecks policy." });
    const interval = controlledInterval(INTERVAL);
    const embeddings = gatedEmbeddings();
    const { agent, status, transcript } = await setup({
      config: { sources: [{ path: root }], indexing: "background", intervalMs: INTERVAL },
      embeddings: embeddings.provider,
      script: [searchTurn("c1"), answerTurn],
    });
    await waitFor("the interval timer", () => interval.armed() === 1);
    await writeFile(join(root, "stuck.md"), "# Stuck\n\nThis file waits for its embedding.");
    embeddings.close((inputs) => inputs.some((text) => text.includes("waits for its embedding")));
    interval.fire();
    await waitFor("the stuck embed call", () => embeddings.calls() === 2);
    const session = await agent.session({ id: "timed", create: true });
    await session.run("while the re-run is stuck");
    assert.match(transcript(), /Approval rechecks policy/, "the search answered from the finished index");
    assert.match(transcript(), /"index":"indexing"/);
    assert.equal((await status()).state, "indexing");
    embeddings.open();
    await waitFor("the re-run", async () => (await status()).state === "ready");
    assert.equal((await status()).sources[0]?.files, 2);
    await session.close();
  });

  it("interval_rerun_picks_up_changes_and_embeds_nothing_else", async () => {
    const root = await docs({
      "keep.md": "# Keep\n\nThe kept file.",
      "gone.md": "# Gone\n\nThe removed file.",
      "bad.txt": new Uint8Array([0xe9]),
    });
    const interval = controlledInterval(INTERVAL);
    const embeddings = gatedEmbeddings();
    const { agent, status } = await setup({
      config: { sources: [{ path: root }], indexing: "background", intervalMs: INTERVAL },
      embeddings: embeddings.provider,
    });
    await waitFor("the first timer", () => interval.armed() === 1);
    const first = embeddings.calls();
    await unlink(join(root, "gone.md"));
    interval.fire();
    await waitFor("the second timer", () => interval.armed() === 2);
    const [source] = (await status()).sources;
    assert.deepEqual([source?.state, source?.files, source?.chunks, source?.skippedFiles], ["partial", 1, 1, 1]);
    assert.equal(embeddings.calls(), first, "an unchanged file is not embedded again, but its chunks are still counted");
    const notes = agent.inspect().statusNotes.filter((note) => /bad\.txt/.test(note.message));
    assert.equal(notes.length, 1, "a timed re-run does not repeat the skip note");
  });

  it("search_before_the_start_timer_is_the_only_pass", async () => {
    const root = await docs({ "approval.md": "# Approval\n\nApproval rechecks policy." });
    const rows = createMemoryIngestionStatusStore();
    let passes = 0;
    const slowHost = definePackage({
      name: "@acme/rag-status",
      version: "0.0.0",
      requires: { api: 4 },
      async setup(prism) {
        prism.services.provide("rag.status", {
          ...rows,
          set: async (...args: Parameters<typeof rows.set>) => {
            if (args[0].state === "pending") passes += 1;
            await rows.set(...args);
          },
        });
        // Longer than one readiness check, so the next check fires after `createAgent` returned.
        await new Promise((resolve) => setTimeout(resolve, 40));
      },
    })();
    const { agent, status } = await setup({
      config: { sources: [{ path: root }], indexing: "background" },
      embeddings: gatedEmbeddings().provider,
      packages: [slowHost],
      script: [searchTurn("c1"), answerTurn],
    });
    const session = await agent.session({ id: "early", create: true });
    await session.run("search");
    await new Promise((resolve) => realSetTimeout(resolve, 60));
    assert.equal((await status()).state, "ready");
    assert.equal(passes, 1, "the start timer joins the pass the search began");
    await session.close();
  });

  it("failed_rerun_keeps_the_finished_index_and_notes_once", async () => {
    const root = await docs({ "approval.md": "# Approval\n\nApproval rechecks policy." });
    const interval = controlledInterval(INTERVAL);
    const hash = createHashEmbedder({ dimensions: 8 });
    const embeddings: EmbeddingsProvider = {
      id: "picky",
      async embedMany({ inputs }) {
        if (inputs.some((text) => text.includes("Broken"))) throw Object.assign(new Error("no"), { code: "rate_limited" });
        return { vectors: await hash.embed([...inputs]), usage: {}, dimensions: 8 };
      },
    };
    const { agent, status, transcript } = await setup({
      config: { sources: [{ path: root }], indexing: "background", intervalMs: INTERVAL },
      embeddings,
      script: [searchTurn("c1"), answerTurn],
    });
    await waitFor("the first timer", () => interval.armed() === 1);
    await writeFile(join(root, "broken.md"), "# Broken\n\nNo vector.");
    for (const armed of [2, 3]) {
      interval.fire();
      await waitFor("the next timer", () => interval.armed() === armed);
    }
    const failed = await status();
    assert.deepEqual([failed.state, failed.sources[0]?.state, failed.sources[0]?.code], ["failed", "failed", "rate_limited"]);
    assert.equal(agent.inspect().statusNotes.filter((note) => /background indexing failed/.test(note.message)).length, 1);
    const session = await agent.session({ id: "after-failure", create: true });
    await session.run("search");
    assert.match(transcript(), /Approval rechecks policy/, "retrieval still answers from the last finished index");
    await session.close();
  });

  it("dispose_aborts_the_background_index", async () => {
    const root = await docs({ "approval.md": "# Approval\n\nApproval rechecks policy." });
    const embeddings = gatedEmbeddings();
    embeddings.close();
    const { agent } = await setup({ config: { sources: [{ path: root }], indexing: "background" }, embeddings: embeddings.provider });
    await embeddings.called;
    const started = Date.now();
    await agent.dispose();
    assert.ok(Date.now() - started < 2_000, "dispose does not wait for the embedder");
    assert.equal(embeddings.active(), 0, "the running embed call was aborted");
    assert.equal(embeddings.calls(), 1);
  });

  it("dispose_clears_the_interval", async () => {
    const root = await docs({ "approval.md": "# Approval\n\nApproval rechecks policy." });
    const interval = controlledInterval(INTERVAL);
    const embeddings = gatedEmbeddings();
    const { agent } = await setup({
      config: { sources: [{ path: root }], indexing: "background", intervalMs: INTERVAL },
      embeddings: embeddings.provider,
    });
    await waitFor("the interval timer", () => interval.armed() === 1);
    const cleared: unknown[] = [];
    const realClear = globalThis.clearTimeout;
    globalThis.clearTimeout = ((handle: Parameters<typeof realClear>[0]) => {
      cleared.push(handle);
      realClear(handle);
    }) as typeof globalThis.clearTimeout;
    cleanups.push(() => {
      globalThis.clearTimeout = realClear;
    });
    await agent.dispose();
    assert.ok(cleared.length > 0);
    interval.fire();
    await new Promise((resolve) => realSetTimeout(resolve, 20));
    assert.equal(embeddings.calls(), 1, "even a timer that already fired starts no pass after dispose");
    assert.equal(interval.armed(), 1, "no further timer is armed");
  });

  it("status_command_reports_each_source", async () => {
    const root = await docs({ "approval.md": "# Approval\n\nApproval.", "scan.pdf": "%PDF-1.7\n1 0 obj << /Filter /FlateDecode >>" });
    const empty = await docs({ "image.png": "x" });
    const { agent, status } = await setup({
      config: {
        sources: [
          { path: root },
          { path: empty },
          { path: join(root, "missing") },
          { url: "https://user:hunter2@example.com/a.md?token=hunter2" },
        ],
      },
      embeddings: gatedEmbeddings().provider,
    });
    const before = await status();
    assert.equal(before.state, "idle");
    assert.deepEqual([...new Set(before.sources.map((source) => source.state))], ["pending"]);
    await agent.commands.run("rag:reindex", {});
    const after = await status();
    assert.equal(after.state, "ready", "skipped files do not make the index failed");
    assert.deepEqual(
      after.sources.map(({ id, state, files, code }) => ({ id, state, files, code })),
      [
        { id: root, state: "partial", files: 1, code: "files_skipped" },
        { id: empty, state: "skipped", files: 0, code: "no_files" },
        { id: join(root, "missing"), state: "failed", files: 0, code: "ERR_PRISM_RAG_VALIDATION" },
        { id: "https://example.com/a.md", state: "skipped", files: 0, code: "web_fetch_missing" },
      ],
    );
    assert.match(after.sources[0]?.message ?? "", /^1 skipped; first: scan\.pdf: compressed PDFs/);
    assert.equal(JSON.stringify([after, agent.inspect().statusNotes]).includes("hunter2"), false, "no URL secret in status or notes");
  });

  it("failed_source_status_has_no_content", async () => {
    const root = await docs({ "secret.md": "# Payroll\n\nThe merger closes in May." });
    const hash = createHashEmbedder({ dimensions: 8 });
    let broken = true;
    const embeddings: EmbeddingsProvider = {
      id: "echoing",
      async embedMany({ inputs }) {
        if (broken) throw Object.assign(new Error(`cannot embed: ${inputs.join(" ")}`), { code: "vendor_down" });
        return { vectors: await hash.embed([...inputs]), usage: {}, dimensions: 8 };
      },
    };
    const rows = createMemoryIngestionStatusStore();
    const statusHost = definePackage({
      name: "@acme/rag-status",
      version: "0.0.0",
      requires: { api: 4 },
      setup: (prism) => prism.services.provide("rag.status", rows),
    })();
    const { agent, status, transcript } = await setup({
      config: { sources: [{ path: root }], indexing: "background" },
      embeddings,
      packages: [statusHost],
      script: [searchTurn("c1", "merger"), answerTurn],
    });
    await waitFor("the failed pass", async () => (await status()).state === "failed");
    const failed = await status();
    assert.deepEqual([failed.sources[0]?.state, failed.sources[0]?.code], ["failed", "vendor_down"]);
    const [row] = (await rows.list(scope, { limit: 10 })).entries;
    assert.deepEqual([row?.sourceId, row?.state, row?.error], ["secret.md", "failed", "vendor_down"]);
    const notes = agent.inspect().statusNotes.filter((note) => /background indexing failed/.test(note.message));
    assert.equal(notes.length, 1);
    assert.match(notes[0]?.message ?? "", /vendor_down/);
    assert.equal(JSON.stringify([failed, row, notes]).includes("merger"), false, "no document text in any status");

    broken = false;
    const session = await agent.session({ id: "retry", create: true });
    await session.run("search");
    assert.match(transcript(), /merger closes in May/, "a failed pass is retried by the next search");
    assert.equal((await status()).state, "ready");
    assert.equal((await rows.list(scope, { limit: 10 })).entries[0]?.state, "indexed");
    await session.close();
  });

  it("purged_file_loses_its_status_row", async () => {
    const root = await docs({ "a.md": "# A\n\nAlpha.", "b.md": "# B\n\nBeta." });
    const rows = createMemoryIngestionStatusStore();
    const statusHost = definePackage({
      name: "@acme/rag-status",
      version: "0.0.0",
      requires: { api: 4 },
      setup: (prism) => prism.services.provide("rag.status", rows),
    })();
    const { agent } = await setup({
      config: { sources: [{ path: root }] },
      embeddings: gatedEmbeddings().provider,
      packages: [statusHost],
    });
    await agent.commands.run("rag:reindex", {});
    await unlink(join(root, "b.md"));
    const second = (await agent.commands.run("rag:reindex", {})) as JsonObject;
    assert.equal(second.deleted, 1);
    assert.deepEqual(
      (await rows.list(scope, { limit: 10 })).entries.map((entry) => entry.sourceId),
      ["a.md"],
    );
  });

  it("file_name_with_a_space_is_skipped_not_fatal", async () => {
    const root = await docs({
      "approval.md": "# Approval\n\nApproval rechecks policy.",
      "my notes.md": "# Notes",
      ".hidden.md": "# Hidden",
    });
    const { agent, status } = await setup({ config: { sources: [{ path: root }] }, embeddings: gatedEmbeddings().provider });
    const result = (await agent.commands.run("rag:reindex", {})) as JsonObject;
    assert.equal(result.files, 1);
    const [source] = (await status()).sources;
    assert.deepEqual([source?.state, source?.files, source?.skippedFiles], ["partial", 1, 2]);
    const notes = agent.inspect().statusNotes.map((note) => note.message);
    assert.ok(notes.some((message) => message.includes('"my notes.md": not a usable source id')));
  });

  it("lazy_default_is_unchanged", async () => {
    const root = await docs({ "approval.md": "# Approval\n\nApproval rechecks policy." });
    const embeddings = gatedEmbeddings();
    const { agent, status, transcript } = await setup({
      config: { sources: [{ path: root }], intervalMs: INTERVAL },
      embeddings: embeddings.provider,
      script: [searchTurn("c1"), answerTurn],
    });
    await new Promise((resolve) => realSetTimeout(resolve, 60));
    assert.equal(embeddings.calls(), 0, "nothing is indexed until something is searched");
    assert.equal((await status()).state, "idle");
    const session = await agent.session({ id: "lazy", create: true });
    await session.run("search");
    assert.match(transcript(), /Approval rechecks policy/);
    assert.doesNotMatch(transcript(), /"index":/, "the tool result has no index field");
    assert.ok(agent.inspect().statusNotes.some((note) => note.level === "warn" && /intervalMs is ignored/.test(note.message)));
    await session.close();
  });

  it("interval_below_a_minute_is_refused", async () => {
    await assert.rejects(
      setup({ config: { indexing: "background", intervalMs: 59_999 }, embeddings: gatedEmbeddings().provider }),
      /intervalMs/,
    );
  });
});
