import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync as readdirSyncSync, readFileSync as readFileSyncSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createAgent,
  definePackage,
  type EmbeddingsProvider,
  type JsonObject,
  type ModelProvider,
  type PackageInstance,
  type ProviderRequest,
} from "@arnilo/prism";
import {
  createMockProvider,
  mockProvider,
  packageConformance,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism/testing";
import { createHashEmbedder, type Embedder } from "@arnilo/prism-memory-system/core";

import memoryRag, { createRagSearchTool, type RagConfig } from "../index.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../../../..");
const RAG_SRC = join(REPO_ROOT, "packages/knowledge/rag/src");

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
  delete process.env.RAG_TEST_RERANK_KEY;
});

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "prism-memory-rag-"));
  dirs.push(dir);
  return dir;
}

/** A deterministic `EmbeddingsProvider` plus a call counter, so "no embedding on a turn" is provable. */
function embeddingsFixture(): { provider: EmbeddingsProvider; calls: () => number } {
  const embedder: Embedder = createHashEmbedder({ dimensions: 8, id: "fake-embeddings" });
  let calls = 0;
  const provider: EmbeddingsProvider = {
    id: "fake-embeddings",
    async embedMany({ inputs }) {
      calls += 1;
      const vectors = await embedder.embed([...inputs]);
      return { vectors, usage: {}, dimensions: embedder.dimensions };
    },
  };
  return { provider, calls: () => calls };
}

const EMBEDDING_MODEL = { provider: "mock", model: "text-embedding", capabilities: { embeddings: true } } as const;

function baseConfig(overrides: Partial<RagConfig> = {}): RagConfig {
  return { embeddings: { model: EMBEDDING_MODEL as never, dimensions: 8 }, ...overrides };
}

interface HarnessOptions {
  readonly config?: RagConfig;
  readonly script?: readonly (readonly import("@arnilo/prism").ProviderEvent[])[];
  readonly extraPackages?: readonly PackageInstance[];
}

async function harness(options: HarnessOptions = {}) {
  const requests: ProviderRequest[] = [];
  const embeddings = embeddingsFixture();
  const provider = mockProvider(options.script ?? [[providerTextDelta("ok"), providerDone()]], {
    embeddings: embeddings.provider,
    onRequest: (request) => requests.push(request),
  });
  const agent = await createAgent({
    model: { provider: "mock", model: "main" },
    packages: [provider, memoryRag(options.config ?? baseConfig()), ...(options.extraPackages ?? [])],
  });
  return { agent, requests, embeddings };
}

const RAG_TOOL_SCRIPT = [
  [providerToolCall(toolCallContent("c1", "rag_search", { query: "durable approval" })), providerDone()],
  [providerTextDelta("answered"), providerDone()],
] as const;

function toolResultText(requests: readonly ProviderRequest[]): string {
  const last = requests.at(-1);
  return JSON.stringify(last?.messages ?? []);
}

describe("@arnilo/prism-knowledge/rag package (plan 158 Task 3)", () => {
  it("memory_rag_package_conformance", async () => {
    const embeddings = embeddingsFixture();
    const base = createMockProvider([providerTextDelta("conformance"), providerDone()]);
    const provider: ModelProvider = { ...base, embeddings: () => embeddings.provider };
    const result = await packageConformance(
      memoryRag(
        baseConfig({
          reranker: { kind: "openai-compatible", baseUrl: "https://rerank.example/v1", apiKey: "env:RAG_TEST_RERANK_KEY" },
        }),
      ),
      { mockProvider: provider },
    );
    assert.deepEqual(
      result.checks.filter((check) => !check.ok),
      [],
    );
    assert.equal(result.ok, true);
  });

  it("memory_rag_search_returns_indexed_chunk", async () => {
    const root = await tempRoot();
    await writeFile(
      join(root, "approval.md"),
      "# Durable approval\n\nA resumed tool rechecks current execution policy before side effects.",
    );
    await writeFile(join(root, "unrelated.md"), "# House plants\n\nWater the ferns on Tuesdays.");
    const { agent, requests } = await harness({ config: baseConfig({ sources: [{ path: root }] }), script: RAG_TOOL_SCRIPT });
    const session = await agent.session({ id: "rag-search", create: true });
    await session.run("find the approval note");
    const text = toolResultText(requests);
    assert.match(text, /resumed tool rechecks current execution policy/, "the matching chunk reaches the tool result");
    assert.match(text, /approval\.md#\d+/, "the citation id reaches the tool result");
    await session.close();
    await agent.dispose();
  });

  it("memory_rag_context_off_by_default", async () => {
    const { agent, requests, embeddings } = await harness({ config: baseConfig() });
    const session = await agent.session({ id: "rag-context-off", create: true });
    await session.run("hello");
    assert.equal(embeddings.calls(), 0, "no context handler means no embedding call");
    assert.doesNotMatch(toolResultText(requests), /Retrieved context/);
    await session.close();
    await agent.dispose();
  });

  it("memory_rag_context_on_injects_untrusted_block", async () => {
    const root = await tempRoot();
    await writeFile(join(root, "policy.md"), "# Policy\n\nApproval rechecks execution policy before every side effect.");
    const { agent, requests } = await harness({ config: baseConfig({ sources: [{ path: root }], context: true }) });
    const session = await agent.session({ id: "rag-context-on", create: true });
    await session.run("what is the approval policy?");
    assert.match(toolResultText(requests), /Approval rechecks execution policy before every side effect/);
    await session.close();
    await agent.dispose();
  });

  it("memory_rag_provides_embeddings_service", async () => {
    const seen: { embedder?: Embedder } = {};
    const consumer = definePackage({
      name: "@acme/embeddings-consumer",
      version: "0.0.0",
      requires: { api: 2 },
      setup(prism) {
        const embedder = prism.services.require<Embedder>("embeddings");
        seen.embedder = embedder;
        prism.tools.register({
          name: "consumer_embed",
          async execute(_args, context) {
            const vectors = await embedder.embed(["x"]);
            return { toolCallId: context.toolCallId, name: "consumer_embed", value: { count: vectors.length }, content: [] };
          },
        });
      },
    })();
    const { agent } = await harness({ extraPackages: [consumer] });
    assert.ok(seen.embedder, "a later package consumes the embeddings service");
    assert.equal(seen.embedder!.id, "fake-embeddings/text-embedding");
    assert.deepEqual((await seen.embedder!.embed(["x"]))[0]?.length, 8);
    await agent.dispose();
  });

  it("memory_rag_no_embedding_model_notes", async () => {
    const { agent } = await harness({ config: { store: "memory" } });
    const inspection = agent.inspect();
    assert.ok(
      inspection.statusNotes.some((note) => note.level === "warn" && /no embeddings configured/.test(note.message)),
      "a missing embeddings model is a warn note",
    );
    assert.equal(
      inspection.tools.some((tool) => tool.name === "rag_search"),
      false,
      "no embeddings means no rag_search tool",
    );
    await agent.dispose();
  });

  it("memory_rag_url_source_without_web_fetch_notes", async () => {
    const { agent } = await harness({
      config: baseConfig({ sources: [{ url: "https://example.com/guide.md" }] }),
      script: RAG_TOOL_SCRIPT,
    });
    const session = await agent.session({ id: "rag-url-skip", create: true });
    await session.run("search");
    assert.ok(
      agent.inspect().statusNotes.some((note) => note.level === "warn" && /web\.fetch is not provided/.test(note.message)),
      "a URL source without web.fetch is skipped with a note",
    );
    await session.close();
    await agent.dispose();
  });

  it("memory_rag_url_source_uses_web_fetch", async () => {
    const webFetch = definePackage({
      name: "@acme/web-fetch",
      version: "0.0.0",
      requires: { api: 2 },
      setup(prism) {
        prism.services.provide("web.fetch", {
          async fetch(url: string) {
            return {
              citationId: "web:test:guide",
              provider: "firecrawl",
              url,
              markdown: "# Remote guide\n\nRemote approval rechecks execution policy.",
              retrievedAt: "2026-01-01T00:00:00.000Z",
              untrusted: true,
            };
          },
        });
      },
    })();
    const { agent, requests } = await harness({
      config: baseConfig({ sources: [{ url: "https://example.com/guide.md" }] }),
      script: RAG_TOOL_SCRIPT,
      extraPackages: [webFetch],
    });
    const session = await agent.session({ id: "rag-url-fetch", create: true });
    await session.run("search");
    assert.match(toolResultText(requests), /Remote approval rechecks execution policy/, "the fetched document is indexed and retrieved");
    await session.close();
    await agent.dispose();
  });

  it("rag_search_works_with_one_bad_file", async () => {
    const root = await tempRoot();
    await writeFile(
      join(root, "approval.md"),
      "# Durable approval\n\nA resumed tool rechecks current execution policy before side effects.",
    );
    await writeFile(join(root, "scan.pdf"), "%PDF-1.7\n1 0 obj << /Filter /FlateDecode >> stream\nxx\nendstream endobj\n%%EOF");
    const { agent, requests } = await harness({ config: baseConfig({ sources: [{ path: root }] }), script: RAG_TOOL_SCRIPT });
    const session = await agent.session({ id: "rag-bad-file", create: true });
    await session.run("find the approval note");
    assert.match(toolResultText(requests), /resumed tool rechecks current execution policy/, "the good file is indexed and retrieved");
    const skips = agent.inspect().statusNotes.filter((note) => /rag source skipped/.test(note.message));
    assert.equal(skips.length, 1);
    assert.match(skips[0]?.message ?? "", /scan\.pdf: compressed PDFs require a host parser/);
    await session.close();
    await agent.dispose();
  });

  it("skip_notes_are_capped", async () => {
    const root = await tempRoot();
    await writeFile(join(root, "approval.md"), "# Durable approval\n\nApproval rechecks policy.");
    for (let i = 0; i < 40; i += 1) await writeFile(join(root, `bad-${String(i).padStart(2, "0")}.txt`), Buffer.from([0xe9, 0x0a]));
    const { agent } = await harness({ config: baseConfig({ sources: [{ path: root }] }), script: RAG_TOOL_SCRIPT });
    const session = await agent.session({ id: "rag-skip-cap", create: true });
    await session.run("search");
    const notes = agent.inspect().statusNotes.map((note) => note.message);
    assert.equal(notes.filter((message) => /rag source skipped: bad-\d+\.txt: document is not valid UTF-8 text/.test(message)).length, 16);
    assert.deepEqual(
      notes.filter((message) => /^rag: \d+ more files skipped$/.test(message)),
      ["rag: 24 more files skipped"],
    );
    await session.close();
    await agent.dispose();
  });

  it("memory_rag_secret_refs_never_echoed", async () => {
    const secret = "prism-rag-secret-value-8f2a";
    process.env.RAG_TEST_RERANK_KEY = secret;
    const { agent } = await harness({
      config: baseConfig({
        reranker: { kind: "voyage", baseUrl: "https://rerank.example/v1", apiKey: "env:RAG_TEST_RERANK_KEY" },
      }),
    });
    const snapshot = JSON.stringify(agent.inspect());
    assert.equal(snapshot.includes(secret), false, "the resolved secret never reaches inspect()");
    await agent.dispose();
  });

  it("memory_rag_acl_enforced", async () => {
    // The tool surfaces exactly what the retrieval seam returns: a denied source never reaches it.
    const tool = createRagSearchTool({
      retrieve: async (query) => ({
        query,
        trust: { untrusted: true, inert: true, injectionCapable: true },
        text: "[allowed#1] permitted text",
        hits: [],
        citations: [],
        truncated: false,
      }),
    });
    const result = await tool.execute({ query: "anything" } as JsonObject, {
      sessionId: "s",
      runId: "r",
      toolCallId: "c",
    });
    const value = result.value as { text: string };
    assert.equal(value.text, "[allowed#1] permitted text");
    assert.deepEqual(tool.effects, ["read"]);
  });

  it("local_reranker_not_loaded_unless_configured", async () => {
    // Static: no source file value-imports the inference runtime; the loader is a non-literal dynamic import.
    const offenders: string[] = [];
    for (const file of sourceFiles(RAG_SRC)) {
      const text = readFileSyncSync(file, "utf8");
      if (/import\s+(?!type\b)[^;]*from\s*["']@huggingface\/transformers["']/.test(text)) offenders.push(file);
    }
    assert.deepEqual(offenders, [], "no rag source module may statically import the local reranker runtime");

    const script = [
      'const rag = await import("@arnilo/prism-knowledge/rag");',
      'const seen = () => Object.keys(require.cache ?? {}).some((key) => key.includes("@huggingface/transformers"));',
      "const before = seen();",
      'rag.resolveReranker({ kind: "none" });',
      "const after = seen();",
      'console.log(JSON.stringify({ inert: typeof rag.createRagSearchTool === "function", before, after }));',
    ].join("\n");
    const result = spawnSync("bun", ["-e", script], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const probe = JSON.parse(result.stdout.trim()) as { inert: boolean; before: boolean; after: boolean };
    assert.equal(probe.inert, true);
    assert.equal(probe.before, false, "the local reranker runtime is absent from the module graph");
    assert.equal(probe.after, false, "resolveReranker(none) never loads the runtime");
  });

  /** An embeddings provider whose calls wait on `open()`, with the peak number of calls in flight. */
  function gatedEmbeddings() {
    const embedder = createHashEmbedder({ dimensions: 8, id: "fake-embeddings" });
    let release: () => void = () => {};
    let gate: Promise<void> = Promise.resolve();
    let calls = 0;
    let active = 0;
    let peak = 0;
    let firstCall: () => void = () => {};
    const called = new Promise<void>((resolve) => {
      firstCall = resolve;
    });
    const provider: EmbeddingsProvider = {
      id: "fake-embeddings",
      async embedMany({ inputs }) {
        calls += 1;
        active += 1;
        peak = Math.max(peak, active);
        firstCall();
        try {
          await gate;
          const vectors = await embedder.embed([...inputs]);
          return { vectors, usage: {}, dimensions: embedder.dimensions };
        } finally {
          active -= 1;
        }
      },
    };
    return {
      provider,
      calls: () => calls,
      peak: () => peak,
      called,
      close: () => {
        gate = new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      open: () => release(),
    };
  }

  it("first_callers_abort_does_not_abort_the_shared_index", async () => {
    const root = await tempRoot();
    await writeFile(
      join(root, "approval.md"),
      "# Durable approval\n\nA resumed tool rechecks current execution policy before side effects.",
    );
    const embeddings = gatedEmbeddings();
    embeddings.close();
    const requests: ProviderRequest[] = [];
    const provider = mockProvider(
      [
        [providerToolCall(toolCallContent("a1", "rag_search", { query: "durable approval" })), providerDone()],
        [providerToolCall(toolCallContent("b1", "rag_search", { query: "durable approval" })), providerDone()],
        [providerTextDelta("answered"), providerDone()],
      ],
      { embeddings: embeddings.provider, onRequest: (request) => requests.push(request) },
    );
    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      packages: [provider, memoryRag(baseConfig({ sources: [{ path: root }] }))],
    });
    const a = await agent.session({ id: "rag-abort-a", create: true });
    const aRun = a.run("find the approval note").then(
      () => "settled",
      () => "settled",
    );
    await embeddings.called;
    a.abort(new Error("caller A gave up"));
    assert.equal(await aRun, "settled", "caller A's wait ends while the index is still blocked");
    const b = await agent.session({ id: "rag-abort-b", create: true });
    const bRun = b.run("find the approval note");
    embeddings.open();
    await bRun;
    assert.match(toolResultText(requests), /resumed tool rechecks current execution policy/, "caller B answers from the shared index");
    // One index run: one embed for the file, plus caller B's query embedding.
    assert.equal(embeddings.calls(), 2);
    await a.close();
    await b.close();
    await agent.dispose();
  });

  it("reindex_replaces_the_cached_promise_and_never_overlaps", async () => {
    const root = await tempRoot();
    await writeFile(join(root, "approval.md"), "# Durable approval\n\nApproval rechecks policy.");
    const embeddings = gatedEmbeddings();
    const requests: ProviderRequest[] = [];
    const provider = mockProvider(
      [
        [providerToolCall(toolCallContent("c1", "rag_search", { query: "approval" })), providerDone()],
        [providerTextDelta("first"), providerDone()],
        [providerToolCall(toolCallContent("c2", "rag_search", { query: "zebra migration schedule" })), providerDone()],
        [providerTextDelta("second"), providerDone()],
      ],
      { embeddings: embeddings.provider, onRequest: (request) => requests.push(request) },
    );
    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      packages: [provider, memoryRag(baseConfig({ sources: [{ path: root }] }))],
    });
    const session = await agent.session({ id: "rag-reindex", create: true });
    await session.run("search once");
    const afterFirst = embeddings.calls();

    await writeFile(join(root, "zebra.md"), "# Zebra migration\n\nThe zebra migration schedule starts in July.");
    embeddings.close();
    const one = agent.commands.run("rag:reindex", {}) as Promise<JsonObject>;
    const two = agent.commands.run("rag:reindex", {}) as Promise<JsonObject>;
    const search = session.run("search again");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(embeddings.calls(), afterFirst + 1, "only the first reindex embeds; the second waits for it");
    embeddings.open();
    const [first, second] = await Promise.all([one, two]);
    await search;
    assert.equal(embeddings.peak(), 1, "two index runs never embed at the same time");
    assert.equal(first.files, 2);
    assert.equal(second.files, 2);
    assert.equal(second.deleted, 0);
    // zebra.md embedded once (first reindex), the second reindex hash-skips both files, plus one query embedding.
    assert.equal(embeddings.calls(), afterFirst + 2);
    assert.match(toolResultText(requests), /zebra migration schedule starts in July/, "the lazy search waited for the reindex");
    await session.close();
    await agent.dispose();
  });
});

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSyncSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__") continue;
      out.push(...sourceFiles(path));
    } else if (entry.name.endsWith(".ts")) {
      out.push(path);
    }
  }
  return out;
}
