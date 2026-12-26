import { afterAll as after, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createMemory } from "@arnilo/prism-memory-system";
import {
  analyzeLexical,
  MemoryLexicalIndexRebuildingError,
  MemoryValidationError,
  type MemoryVectorRecord,
  queryLexical,
} from "@arnilo/prism-memory-system/core";
import {
  backfillPostgresLexicalIndex,
  buildMemoryDdl,
  buildVectorSearchDdl,
  createPostgresMemoryStores,
  createPostgresVectorStore,
  queryPostgres,
} from "@arnilo/prism-memory-system/core/postgres";
import { Pool } from "pg";
import { validateIdentifier } from "../../../../core/src/postgres/postgres-identifiers.js";

const postgresUrl = process.env.PRISM_TEST_POSTGRES_URL;
const describeIntegration = postgresUrl ? describe : describe.skip;

function baseRecord(overrides: Partial<MemoryVectorRecord> & Pick<MemoryVectorRecord, "id" | "embedding">): MemoryVectorRecord {
  return {
    tenantId: "t1",
    resourceId: "r1",
    threadId: "th1",
    text: `text for ${overrides.id}`,
    sequence: 0,
    metadata: {},
    createdAt: new Date(0).toISOString(),
    ...overrides,
  };
}

/** Deterministic pseudo-random vectors so expected cosine order is stable. */
function seededVectors(seed: number, count: number, dims: number): number[][] {
  let state = seed;
  const next = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648 - 0.5;
  };
  return Array.from({ length: count }, () => Array.from({ length: dims }, next));
}

function cosineRanking(query: number[], candidates: readonly { id: string; embedding: number[] }[], topK: number): string[] {
  const dot = (a: number[], b: number[]) => a.reduce((sum, value, index) => sum + value * b[index], 0);
  const norm = (a: number[]) => Math.sqrt(dot(a, a));
  const scored = candidates.map((candidate) => ({
    id: candidate.id,
    score: dot(query, candidate.embedding) / (norm(query) * norm(candidate.embedding)),
  }));
  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return scored.slice(0, topK).map((entry) => entry.id);
}

describe("postgres vector ddl and identifiers", () => {
  it("rejects identifier injection attempts", () => {
    assert.throws(() => validateIdentifier('foo"; DROP TABLE x;--', "table"), MemoryValidationError);
    assert.throws(() => buildMemoryDdl("prism; DROP SCHEMA public CASCADE"), MemoryValidationError);
    assert.throws(() => buildVectorSearchDdl("ok", 'x"; DROP TABLE x;--'), MemoryValidationError);
    assert.throws(() => buildMemoryDdl("has space"), MemoryValidationError);
  });

  it("emits lexical, drift columns, generation pointer table, and conditional hnsw", () => {
    const core = buildMemoryDdl("s1", "t1");
    const all = `${core}\n${buildVectorSearchDdl("s1", "t1")}`;
    // Plan 219.1 Task 3: analyzed fields and their term array replace PostgreSQL's own parse of raw text.
    assert.match(all, /ADD COLUMN IF NOT EXISTS lex_terms TEXT\[\]/);
    assert.match(all, /USING gin \(lex_terms\)/);
    assert.match(all, /DROP COLUMN IF EXISTS text_tsv/);
    assert.match(all, /DROP COLUMN IF EXISTS note_subject_tsv/);
    assert.match(all, /WHERE lex_terms IS NULL/);
    assert.doesNotMatch(buildVectorSearchDdl("s1", "t1"), /hnsw/); // untyped vector column cannot take HNSW
    assert.match(buildVectorSearchDdl("s1", "t1", 768), /USING hnsw \(embedding vector_cosine_ops\)/);
    assert.throws(() => buildVectorSearchDdl("s1", "t1", 0), MemoryValidationError);
    assert.match(all, /ADD COLUMN IF NOT EXISTS embedder_id TEXT/);
    assert.match(all, /ADD COLUMN IF NOT EXISTS content_hash TEXT/);
    assert.match(all, /ADD COLUMN IF NOT EXISTS generation INTEGER/);
    assert.match(all, /ADD COLUMN IF NOT EXISTS importance REAL/);
    assert.match(all, /ADD COLUMN IF NOT EXISTS last_accessed_at TIMESTAMPTZ/);
    assert.match(all, /CREATE TABLE IF NOT EXISTS "s1"\."t1_rag_scope_generations"/);
    assert.match(core, /CREATE TABLE IF NOT EXISTS "s1"\."t1_rag_source_acl"/);
    assert.match(core, /t1_rag_source_acl_principal_idx/);
    assert.match(core, /CREATE TABLE IF NOT EXISTS "s1"\."t1_invalidation"/);
    assert.match(core, /t1_invalidation_reason_idx/);
    assert.match(core, /CREATE TABLE IF NOT EXISTS "s1"\."t1_share_grant"/);
    assert.match(all, /t1_lineage_source_idx/);
    assert.match(all, /metadata -> '_lineage' -> 'sourceIds'/);
    assert.match(core, /CREATE TABLE IF NOT EXISTS "s1"\."t1"/);
  });
});

describeIntegration("createPostgresVectorStore integration", () => {
  const pools: Pool[] = [];

  after(async () => {
    while (pools.length > 0) {
      const pool = pools.pop()!;
      await pool.end().catch(() => undefined);
    }
  });

  function createPool(): Pool {
    const pool = new Pool({ connectionString: postgresUrl, max: 5 });
    pools.push(pool);
    return pool;
  }

  async function createStore(dimension?: number, table?: string) {
    const pool = createPool();
    if (!(await pgvectorAvailable(pool))) {
      console.log("skip: pgvector extension unavailable");
      return undefined;
    }
    const schema = `prism_vec_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const store = await createPostgresVectorStore({ pool, schema, ...(table ? { table } : {}), ...(dimension ? { dimension } : {}) });
    return { store, schema, pool };
  }

  async function pgvectorAvailable(pool: Pool): Promise<boolean> {
    try {
      await pool.query("CREATE EXTENSION IF NOT EXISTS vector");
      return true;
    } catch {
      return false;
    }
  }

  // Plan 223.1 Task 4: an empty id list used to delete the whole scope.
  it("empty_delete_deletes_nothing", async () => {
    const created = await createStore(2);
    if (!created) return;
    const { store, schema, pool } = created;
    const scope = { tenantId: "t1", resourceId: "r1", threadId: "th1" };
    try {
      await store.upsert([baseRecord({ id: "a", embedding: [1, 0] }), baseRecord({ id: "b", embedding: [0, 1] })]);
      await store.delete({ ...scope, ids: [] });
      assert.equal((await store.getByThread(scope)).length, 2);
      await store.delete({ ...scope, ids: ["a"] });
      assert.deepEqual(
        (await store.getByThread(scope)).map((row) => row.id),
        ["b"],
      );
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it("generation visibility: pointer filters query and lexical legs, rollback via setCurrentGeneration, legacy rows always visible", async () => {
    const created = await createStore(2);
    if (!created) return;
    const { store, schema, pool } = created;
    const scope = { tenantId: "t1", resourceId: "r1", threadId: "th1" };
    try {
      await store.upsert([
        baseRecord({ id: "gen1-a", embedding: [1, 0], generation: 1 }),
        baseRecord({ id: "legacy-a", embedding: [1, 0] }),
      ]);
      // Durable adapter: no pointer row yet → everything visible.
      let ids = (await store.query({ ...scope, embedding: [1, 0], topK: 10 })).map((hit) => hit.id).sort();
      assert.deepEqual(ids, ["gen1-a", "legacy-a"]);

      await store.upsert([baseRecord({ id: "gen2-a", embedding: [0.9, 0.1], generation: 2 })]);
      await store.setCurrentGeneration!(scope, 2);
      ids = (await store.query({ ...scope, embedding: [1, 0], topK: 10 })).map((hit) => hit.id).sort();
      assert.deepEqual(ids, ["gen2-a", "legacy-a"]);
      if (store.lexicalModes?.includes("fts")) {
        const hidden = await queryLexical(store, { ...scope, terms: [...analyzeLexical("gen1")], topK: 10 });
        assert.deepEqual(
          hidden.map((hit) => hit.id),
          [],
        ); // gen-1 text hidden from the lexical leg too
        const visible = await queryLexical(store, { ...scope, terms: [...analyzeLexical("gen2")], topK: 10 });
        assert.deepEqual(
          visible.map((hit) => hit.id),
          ["gen2-a"],
        );
      }
      assert.equal(await store.getCurrentGeneration?.(scope), 2);

      // Rollback pointer to generation 1.
      await store.setCurrentGeneration!(scope, 1);
      ids = (await store.query({ ...scope, embedding: [1, 0], topK: 10 })).map((hit) => hit.id).sort();
      assert.deepEqual(ids, ["gen1-a", "legacy-a"]);
      assert.equal(await store.getCurrentGeneration?.(scope), 1);

      // Validation.
      await assert.rejects(store.setCurrentGeneration!(scope, -1), MemoryValidationError);
      await assert.rejects(store.upsert([baseRecord({ id: "bad", embedding: [1, 0], generation: 2.5 })]), MemoryValidationError);
    } finally {
      await store.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it("commits atomically: rolled-back transactions leave prior chunks retrievable", async () => {
    const created = await createStore();
    if (!created) return;
    const { store, schema, pool } = created;
    try {
      const original = baseRecord({ id: "src#0001", embedding: [1, 0], sequence: 0 });
      await store.upsert([original]);

      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.upsert([baseRecord({ id: "src#0002", embedding: [0, 1], sequence: 1 })]);
          throw new Error("boom mid-operation");
        }),
        /boom/,
      );
      assert.deepEqual(
        (await store.getByThread({ tenantId: "t1", resourceId: "r1", threadId: "th1" })).map((record) => record.id),
        ["src#0001"],
      );

      const countInsideTxn = await store.transaction(async (tx) => {
        await tx.delete({ tenantId: "t1", resourceId: "r1", threadId: "th1" });
        await tx.upsert([baseRecord({ id: "src#0003", embedding: [0, 1], sequence: 2 })]);
        return tx.countByThread({ tenantId: "t1", resourceId: "r1", threadId: "th1" });
      });
      assert.equal(countInsideTxn, 1);
      assert.deepEqual(
        (await store.getByThread({ tenantId: "t1", resourceId: "r1", threadId: "th1" })).map((record) => record.id),
        ["src#0003"],
      );
    } finally {
      await store.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it("keeps multi-record upsert batches atomic on failure", async () => {
    const created = await createStore(2);
    if (!created) return;
    const { store, schema, pool } = created;
    try {
      await assert.rejects(
        store.upsert([
          baseRecord({ id: "a", embedding: [1, 0] }),
          baseRecord({ id: "b", embedding: [1, 0, 0] }), // dimension drift against pinned column
        ]),
        /expected 2/,
      );
      assert.equal(await store.countByThread({ tenantId: "t1", resourceId: "r1", threadId: "th1" }), 0);
      const indexes = await pool.query("SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'semantic_memory'", [
        schema,
      ]);
      assert.ok(indexes.rows.some((row) => String(row.indexname).endsWith("_embedding_hnsw")));
    } finally {
      await store.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it("returns exact-scope getBySource results and never leaks across tenants", async () => {
    const created = await createStore();
    if (!created) return;
    const { store, schema, pool } = created;
    try {
      const ragMeta = (sourceId: string) => ({ _rag: { sourceId, citationId: `${sourceId}#0000`, chunkIndex: 0, start: 0, end: 5 } });
      await store.upsert([
        baseRecord({ id: "policy#0001", sequence: 1, metadata: ragMeta("policy"), embedding: [1, 0] }),
        baseRecord({ id: "policy#0002", sequence: 2, metadata: ragMeta("policy"), embedding: [0.9, 0.1] }),
        baseRecord({ id: "other#0001", sequence: 3, metadata: ragMeta("other"), embedding: [0.8, 0.2] }),
      ]);
      const scope = { tenantId: "t1", resourceId: "r1", threadId: "th1" };
      assert.deepEqual(
        (await store.getBySource(scope, "policy")).map((record) => record.id),
        ["policy#0001", "policy#0002"],
      );
      assert.equal((await store.getBySource(scope, "missing")).length, 0);
      assert.equal((await store.getBySource({ tenantId: "foreign", resourceId: "r1", threadId: "th1" }, "policy")).length, 0);

      // Records from tenant t1 are invisible to foreign-scope queries.
      await store.upsert([baseRecord({ tenantId: "t2", id: "t2rec", embedding: [1, 0] })]);
      assert.equal(
        (await store.query({ ...scope, embedding: [1, 0], topK: 10 })).every((hit) => hit.tenantId === "t1"),
        true,
      );
      const foreignRows = await store.getByThread({ tenantId: "t2", resourceId: "r1", threadId: "th1" });
      assert.deepEqual(
        foreignRows.map((row) => row.id),
        ["t2rec"],
      );
    } finally {
      await store.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it("serves lexical queries from the analyzed term index when available", async () => {
    const created = await createStore();
    if (!created) return;
    const { store, schema, pool } = created;
    try {
      if (store.lexicalModes?.includes("fts") !== true) {
        console.log("skip: lexical columns unavailable");
        return;
      }
      await store.upsert([
        baseRecord({
          id: "policy#0001",
          sequence: 1,
          text: "approval policy requires current authorization",
          embedding: [1, 0],
          metadata: {
            _rag: { sourceId: "policy", citationId: "policy#0001", chunkIndex: 0, start: 0, end: 5 },
            fabric: { key: "a", cues: { entities: ["deployment calendar"] } },
          },
        }),
        baseRecord({
          id: "food#0001",
          sequence: 2,
          text: "cooking pasta requires boiling water",
          embedding: [0, 1],
          metadata: { _rag: { sourceId: "food", citationId: "food#0001", chunkIndex: 0, start: 0, end: 5 } },
        }),
      ]);
      const hits = await queryLexical(store, {
        tenantId: "t1",
        resourceId: "r1",
        threadId: "th1",
        terms: [...analyzeLexical("approval + policy")],
        topK: 5,
      });
      assert.deepEqual(
        hits.map((entry) => entry.id),
        ["policy#0001"],
      );
      assert.ok(Number.isFinite(hits[0]?.score));
      for (const text of [`prismnotekey${createHash("md5").update("a").digest("hex")}`, "deployment calendar"]) {
        const bySubject = await queryLexical(store, {
          tenantId: "t1",
          resourceId: "r1",
          threadId: "th1",
          terms: [...analyzeLexical(text)],
          topK: 5,
        });
        assert.deepEqual(
          bySubject.map((entry) => entry.id),
          ["policy#0001"],
        );
      }
      assert.equal(
        (
          await queryLexical(store, {
            tenantId: "foreign",
            resourceId: "r1",
            threadId: "th1",
            terms: [...analyzeLexical("approval policy")],
            topK: 5,
          })
        ).length,
        0,
      );
    } finally {
      await store.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it("stores embedding-less records and ORs analyzed terms in the lexical leg", async () => {
    const created = await createStore();
    if (!created) return;
    const { store, schema, pool } = created;
    try {
      if (store.lexicalModes?.includes("fts") !== true) {
        console.log("skip: lexical columns unavailable");
        return;
      }
      await store.upsert([
        baseRecord({ id: "lex-1", sequence: 1, text: "We deployed the staging servers", embedding: [] }),
        baseRecord({ id: "vec-1", sequence: 2, text: "unrelated vector row", embedding: [1, 0] }),
      ]);
      assert.deepEqual(await store.query({ tenantId: "t1", resourceId: "r1", threadId: "th1", embedding: [], topK: 5 }), []);
      const vector = await store.query({ tenantId: "t1", resourceId: "r1", threadId: "th1", embedding: [1, 0], topK: 5 });
      assert.deepEqual(
        vector.map((hit) => hit.id),
        ["vec-1"],
      );
      const hits = await queryLexical(store, {
        tenantId: "t1",
        resourceId: "r1",
        threadId: "th1",
        terms: [...analyzeLexical("how did we deploy the database")],
        topK: 5,
      });
      assert.deepEqual(
        hits.map((hit) => hit.id),
        ["lex-1"],
      );
      assert.deepEqual(hits[0]?.embedding, []);
      assert.ok((hits[0]?.coverage ?? 0) > 0 && (hits[0]?.coverage ?? 0) < 1);
    } finally {
      await store.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it("orders cosine query results nearest-first matching brute force", async () => {
    const created = await createStore();
    if (!created) return;
    const { store, schema, pool } = created;
    try {
      const vectors = seededVectors(42, 40, 8);
      await store.upsert(
        vectors.map((embedding, index) => baseRecord({ id: `v#${String(index).padStart(4, "0")}`, embedding, sequence: index })),
      );
      const query = seededVectors(7, 1, 8)[0]!;
      const hits = await store.query({ tenantId: "t1", resourceId: "r1", threadId: "th1", embedding: query, topK: 10 });
      const expected = cosineRanking(
        query,
        vectors.map((embedding, index) => ({ id: `v#${String(index).padStart(4, "0")}`, embedding })),
        10,
      );
      assert.deepEqual(
        hits.map((hit) => hit.id),
        expected,
      );
      const first = hits[0];
      const last = hits.at(-1);
      assert.ok(first && last && first.score > last.score);
    } finally {
      await store.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it("round-trips embedderId and shares statement builders with createPostgresMemoryStores", async () => {
    const created = await createStore();
    if (!created) return;
    const { store, schema, pool } = created;
    try {
      const scope = { tenantId: "t1", resourceId: "r1", threadId: "th1" };
      await store.transaction(async (tx) => {
        await tx.upsert([
          baseRecord({ id: "emb#0001", embedding: [1, 0], embedderId: "nomic-embed-text-v1.5" }),
          baseRecord({ id: "emb#0002", embedding: [0, 1], embedderId: "nomic-embed-text-v1.5" }),
        ]);
      });
      const stored = await store.getByThread(scope);
      assert.equal(stored[0]?.embedderId, "nomic-embed-text-v1.5");

      // Same bundle store gains transaction/getBySource too (backwards-compatible widening).
      const bundle = await createPostgresMemoryStores({ pool, schema, dimensions: 2 });
      await assert.rejects(
        bundle.vectorStore.transaction(async (tx) => {
          await tx.upsert([baseRecord({ id: "bad", embedding: [1, 0], embedderId: "" })]);
        }),
        MemoryValidationError,
      );
      assert.equal(typeof bundle.vectorStore.getBySource, "function");
      await bundle.close();
    } finally {
      await store.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it("persists and clamps importance on durable rows", async () => {
    const created = await createStore(2);
    if (!created) return;
    const { store, schema, pool } = created;
    const scope = { tenantId: "t1", resourceId: "r1", threadId: "th1" };
    try {
      await store.upsert([
        baseRecord({ id: "imp-hi", embedding: [1, 0], importance: 0.25, lastAccessedAt: "2026-10-19T00:00:00.000Z" }),
        baseRecord({ id: "imp-clamp", embedding: [1, 0], importance: 9 }),
        baseRecord({ id: "imp-absent", embedding: [1, 0] }),
      ]);
      const rows = await store.getByThread(scope);
      assert.equal(rows.find((row) => row.id === "imp-hi")?.importance, 0.25);
      assert.equal(rows.find((row) => row.id === "imp-hi")?.lastAccessedAt, "2026-10-19T00:00:00.000Z");
      assert.equal(rows.find((row) => row.id === "imp-absent")?.lastAccessedAt, undefined);
      assert.equal(rows.find((row) => row.id === "imp-clamp")?.importance, 1);
      assert.ok(!("importance" in rows.find((row) => row.id === "imp-absent")!));
      await assert.rejects(store.upsert([baseRecord({ id: "imp-bad", embedding: [1, 0], importance: Number.NaN })]), MemoryValidationError);
    } finally {
      await store.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it("composite recall order matches the memory adapter through pgvector", async () => {
    const created = await createStore(2);
    if (!created) return;
    const { store, schema, pool } = created;
    try {
      const embedder = {
        id: "stub",
        dimensions: 2,
        async embed(texts: readonly string[]) {
          return texts.map(() => [1, 0]);
        },
      } as const;
      const memory = createMemory({ tenantId: "t1", resourceId: "r1", threadId: "th1", embedder, vectorStore: store });
      const now = Date.now();
      await memory.remember(
        {
          entries: [
            { id: "stale", text: "stale fact", sequence: 1, createdAt: new Date(now - 10_000_000).toISOString() },
            { id: "fresh", text: "fresh fact", sequence: 2, createdAt: new Date(now).toISOString() },
          ],
        },
        { wait: true },
      );
      const plain = await memory.recall("fact", { topK: 5 });
      assert.deepEqual(
        plain.hits.map((hit) => hit.id),
        ["stale", "fresh"],
      ); // same as the in-memory adapter
      const blended = await memory.recall("fact", { topK: 5, scoring: { recencyWeight: 0.4, halfLifeMs: 1_000 } });
      assert.deepEqual(
        blended.hits.map((hit) => hit.id),
        ["fresh", "stale"],
      ); // same flip as the in-memory adapter
    } finally {
      await store.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it("applies source ACL in both query legs, denies by default, and keeps allowed hits inside topK", async () => {
    const created = await createStore(2);
    if (!created) return;
    const { store, schema, pool } = created;
    const scope = { tenantId: "t1", resourceId: "r1", threadId: "th1" };
    const alice = { principalId: "alice", tenantId: "t1" };
    try {
      assert.equal(store.authorization, "acl");
      const rag = (sourceId: string, citationId: string) => ({
        _rag: { sourceId, citationId, chunkIndex: 0, start: 0, end: 4 },
      });
      await store.upsert([
        ...Array.from({ length: 8 }, (_, index) =>
          baseRecord({
            id: `secret#${String(index + 1).padStart(4, "0")}`,
            embedding: [1, 0],
            sequence: index,
            text: "secret merger approval policy",
            metadata: rag("secret", `secret#${String(index + 1).padStart(4, "0")}`),
          }),
        ),
        baseRecord({
          id: "public#0001",
          embedding: [0.2, 0.98],
          sequence: 99,
          text: "public approval policy handbook",
          metadata: rag("public", "public#0001"),
        }),
      ]);
      const open = await store.query({ ...scope, embedding: [1, 0], topK: 5 });
      assert.equal(open.length, 5);
      assert.ok(open.every((hit) => hit.id.startsWith("secret#")));
      await store.setSourceAccess!(scope, [{ sourceId: "public", principalIds: ["alice"], accessVersion: 1 }]);
      const vector = await store.query({ ...scope, embedding: [1, 0], topK: 5, authorization: alice });
      assert.deepEqual(
        vector.map((hit) => hit.id),
        ["public#0001"],
      );
      if (store.lexicalModes?.includes("fts") === true) {
        const lexical = await queryLexical(store, {
          ...scope,
          terms: [...analyzeLexical("approval policy")],
          topK: 5,
          authorization: alice,
        });
        assert.deepEqual(
          lexical.map((hit) => hit.id),
          ["public#0001"],
        );
      }
      assert.equal(await store.checkSourceAccess!(scope, "secret", alice), false);
      await store.setSourceAccess!(scope, [{ sourceId: "public", principalIds: [], accessVersion: 2 }]);
      assert.equal((await store.query({ ...scope, embedding: [1, 0], topK: 5, authorization: alice })).length, 0);
      const plan = await queryPostgres(
        pool,
        `EXPLAIN SELECT id FROM "${schema}".semantic_memory t
         WHERE t.tenant_id = $1 AND t.resource_id = $2 AND t.thread_id = $3
           AND EXISTS (
             SELECT 1 FROM "${schema}".semantic_memory_rag_source_acl a
             WHERE a.tenant_id = t.tenant_id AND a.resource_id = t.resource_id AND a.thread_id = t.thread_id
               AND a.source_id = t.metadata->'_rag'->>'sourceId' AND a.principal_id = $4
           )
         ORDER BY t.embedding <=> $5::vector ASC LIMIT 5`,
        ["t1", "r1", "th1", "alice", "[1,0]"],
      );
      const text = plan.rows.map((row: { "QUERY PLAN": string }) => row["QUERY PLAN"]).join("\n");
      assert.match(text, /semantic_memory_rag_source_acl/);
    } finally {
      await store.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  /** Same store, over a pool that records every statement text — for statement-count and SQL-shape pins. */
  async function createSpyingStore(dimension: number) {
    const pool = createPool();
    if (!(await pgvectorAvailable(pool))) {
      console.log("skip: pgvector extension unavailable");
      return undefined;
    }
    const statements: string[] = [];
    const spied = new Proxy(pool, {
      get(target, property, receiver) {
        if (property === "query") {
          return async (text: string, params?: unknown[]) => {
            statements.push(text);
            return target.query(text, params as never);
          };
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    }) as unknown as Pool;
    const schema = `prism_vec_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const store = await createPostgresVectorStore({ pool: spied, schema, dimension });
    return { store, schema, pool, statements };
  }

  it("reports what its own ACL predicate withheld, one entry per source, only when asked", async () => {
    const created = await createSpyingStore(2);
    if (!created) return;
    const { store, schema, pool, statements } = created;
    const scope = { tenantId: "t1", resourceId: "r1", threadId: "th1" };
    const alice = { principalId: "alice", tenantId: "t1", accessVersion: 2 };
    const id = (sourceId: string, index: number) => `${sourceId}#${String(index).padStart(4, "0")}`;
    const rag = (sourceId: string, index: number) => ({
      _rag: { sourceId, citationId: id(sourceId, index), chunkIndex: 0, start: 0, end: 4 },
    });
    try {
      await store.upsert([
        ...Array.from({ length: 20 }, (_, index) =>
          baseRecord({
            id: id("secret", index + 1),
            embedding: [1, 0],
            sequence: index,
            text: "secret merger approval policy",
            metadata: rag("secret", index + 1),
          }),
        ),
        baseRecord({
          id: id("stale", 1),
          embedding: [1, 0],
          sequence: 20,
          text: "stale approval policy row",
          metadata: rag("stale", 1),
        }),
        baseRecord({
          id: id("unmatched", 1),
          embedding: [1, 0],
          sequence: 21,
          text: "unrelated gardening notes",
          metadata: rag("unmatched", 1),
        }),
        baseRecord({
          id: id("public", 1),
          embedding: [0.2, 0.98],
          sequence: 22,
          text: "public approval policy handbook",
          metadata: rag("public", 1),
        }),
      ]);
      const setSourceAccess = store.setSourceAccess;
      assert.ok(setSourceAccess, "the durable store must declare source ACL writes");
      await setSourceAccess(scope, [
        { sourceId: "stale", principalIds: ["alice"], accessVersion: 1 },
        { sourceId: "unmatched", principalIds: ["mallory"], accessVersion: 1 },
        { sourceId: "public", principalIds: ["alice"], accessVersion: 2 },
      ]);

      // Without the callback: one statement, and nothing collected.
      statements.length = 0;
      const silent = await store.query({ ...scope, embedding: [1, 0], topK: 30, authorization: alice });
      assert.equal(statements.length, 1);
      const silentSql = statements[0];
      assert.ok(silentSql);
      assert.deepEqual(
        silent.map((hit) => hit.id),
        [id("public", 1)],
      );

      // With the callback: the main statement byte for byte, plus exactly one grouped report.
      statements.length = 0;
      const reports: (readonly { sourceId: string; reason: string }[])[] = [];
      const noisy = await store.query({
        ...scope,
        embedding: [1, 0],
        topK: 30,
        authorization: alice,
        onDeniedSources: (denials) => reports.push(denials),
      });
      assert.equal(statements.length, 2, "one extra statement, not one per source or per row");
      const [noisySql, reportSql] = statements;
      assert.ok(noisySql && reportSql, "one main statement and one grouped report are expected");
      assert.equal(noisySql, silentSql, "the ACL predicate stays in the main query, unchanged");
      assert.match(reportSql, /GROUP BY/);
      assert.deepEqual(
        noisy.map((hit) => hit.id),
        silent.map((hit) => hit.id),
        "the report must not widen or narrow the predicate",
      );
      assert.equal(reports.length, 1);
      const [vectorReport] = reports;
      assert.ok(vectorReport);
      assert.deepEqual(
        [...vectorReport].sort((a, b) => a.sourceId.localeCompare(b.sourceId)),
        [
          { sourceId: "secret", reason: "no_grant" },
          { sourceId: "stale", reason: "version_mismatch" },
          { sourceId: "unmatched", reason: "no_grant" },
        ],
        "20 withheld rows of one source are one entry, and the reason names the rule",
      );

      const lexicalQuery = store.lexicalQuery;
      assert.ok(lexicalQuery, "the durable store must expose the lexical leg");
      // Lexical leg: same contract, and a withheld source whose text does not match is not a denial.
      if (store.lexicalModes?.includes("fts")) {
        statements.length = 0;
        const lexicalReports: (readonly { sourceId: string; reason: string }[])[] = [];
        const lexical = await lexicalQuery({
          ...scope,
          terms: ["approval", "policy"],
          authorization: alice,
          onDeniedSources: (denials) => lexicalReports.push(denials),
        });
        assert.equal(statements.length, 2);
        assert.deepEqual(
          lexical.map((hit) => hit.id),
          [id("public", 1)],
        );
        const [lexicalReport] = lexicalReports;
        assert.ok(lexicalReport);
        assert.deepEqual(
          [...lexicalReport].map((denial) => denial.sourceId).sort(),
          ["secret", "stale"],
          "the report covers the rows this query considers, so an unmatched revoked source is not reported",
        );
      }

      // Cost of the opt-in statement, measured for docs/rag.md.
      const runs = 5;
      statements.length = 0;
      const costStarted = Date.now();
      for (let run = 0; run < runs; run += 1) {
        await store.query({ ...scope, embedding: [1, 0], topK: 30, authorization: alice, onDeniedSources: () => undefined });
      }
      const cost = (Date.now() - costStarted) / runs;
      assert.equal(statements.length, runs * 2);
      console.log(`acl denial report: ${runs} queries, ${statements.length} statements, ${cost.toFixed(2)}ms per reported query`);
    } finally {
      await store.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  // --- plan 219.1 Task 3: the analyzed lexical index -----------------------------------------------------------------

  // Plan 219.3 Task 9: the slim read (ids and fields only) ranks to the full read's top, and hides what it hides.
  it("postgres_slim_candidates_score_to_the_same_top_k", async () => {
    const pool = createPool();
    if (!(await pgvectorAvailable(pool))) return;
    const schema = `prism_vec_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const store = await createPostgresVectorStore({ pool, schema });
    try {
      const scope = { tenantId: "t1", resourceId: "r1", threadId: "th1" };
      let state = 5;
      const next = () => {
        state = (state * 1664525 + 1013904223) >>> 0;
        return state / 2 ** 32;
      };
      const word = () => `w${Math.floor(40 * next() ** 3)}`;
      await store.upsert(
        Array.from({ length: 300 }, (_, index) =>
          baseRecord({
            id: `n${index}`,
            embedding: [],
            text: Array.from({ length: 3 + Math.floor(next() * 10) }, word).join(" "),
            sequence: Math.floor(index / 3),
            metadata: {
              _rag: { sourceId: index % 7 === 0 ? "secret" : "open" },
              ...(index % 11 === 0 ? { _lineage: { v: 1, sourceIds: ["n1"] } } : {}),
            },
            ...(index % 13 === 0 ? { generation: 1 } : index % 17 === 0 ? { generation: 2 } : {}),
          }),
        ),
      );
      await store.setCurrentGeneration!(scope, 2);
      await store.invalidate!(scope, [{ id: "n1", reason: "revoked", at: "2026-12-06T00:00:00Z" }]);
      await store.setSourceAccess!(scope, [
        { sourceId: "open", principalIds: ["alice"], accessVersion: 1 },
        { sourceId: "secret", principalIds: ["bob"], accessVersion: 1 },
      ]);
      const alice = { tenantId: "t1", principalId: "alice" };
      const [row] = await store.lexicalMatch!({ ...scope, terms: ["w0"] });
      assert.deepEqual(Object.keys(row ?? {}).sort(), ["fields", "id"]);
      for (let trial = 0; trial < 40; trial += 1) {
        const terms = [...new Set(Array.from({ length: 1 + Math.floor(next() * 4) }, word))];
        const query = { ...scope, terms, topK: [1, 5, 32, 400][trial % 4] ?? 5, ...(trial % 2 === 0 ? { authorization: alice } : {}) };
        const full = await queryLexical({ ...store, lexicalMatch: undefined }, query);
        assert.deepEqual(await queryLexical(store, query), full, terms.join(" "));
        if (query.authorization) assert.ok(full.every((hit) => Number(hit.id.slice(1)) % 7 !== 0));
      }
      assert.deepEqual(await store.lexicalQuery!({ ...scope, terms: ["w0", "w1"], ids: ["n0"], authorization: alice }), []);
      // The by-id read skips the term match, never the access, invalidation or generation checks.
      for (const id of ["n0", "n1", "n11", "n13"])
        assert.deepEqual(await store.lexicalQuery!({ ...scope, terms: ["zzz"], ids: [id], skipMatch: true, authorization: alice }), [], id);
      assert.deepEqual(
        (await store.lexicalQuery!({ ...scope, terms: ["zzz"], ids: ["n2"], skipMatch: true, authorization: alice })).map((hit) => hit.id),
        ["n2"],
      );
    } finally {
      await store.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it("postgres_indexes_keys_and_cues_fields", async () => {
    const pool = createPool();
    if (!(await pgvectorAvailable(pool))) return;
    const schema = `prism_vec_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const store = await createPostgresVectorStore({ pool, schema });
    try {
      const scope = { tenantId: "t1", resourceId: "r1", threadId: "th1" };
      await store.upsert([
        baseRecord({
          id: "keyed",
          embedding: [],
          text: "three attempts",
          metadata: { fabric: { v: 1, kind: "fact", keywords: ["retry"], cues: { entities: ["Frankfurt"], participants: ["Dana"] } } },
        }),
        baseRecord({ id: "body", embedding: [], text: "lunch at noon" }),
      ]);
      const ids = async (query: string) =>
        (await queryLexical(store, { ...scope, terms: [...analyzeLexical(query)], topK: 5 })).map((hit) => hit.id);
      // D3: a key-only and a cue-only match are found; the body-only note is not dragged in.
      assert.deepEqual(await ids("retry"), ["keyed"]);
      assert.deepEqual(await ids("frankfurt"), ["keyed"]);
      assert.deepEqual(await ids("dana"), ["keyed"]);
      const [candidate] = await store.lexicalQuery!({ ...scope, terms: ["frankfurt"] });
      assert.deepEqual(candidate?.fields, { body: "three attempt", keys: "retry", cues: "frankfurt dana" });
      const stats = await store.lexicalStats!(scope, ["retry", "lunch", "absent"]);
      assert.deepEqual(stats, { n: 2, length: { body: 4, keys: 1, cues: 2 }, df: { retry: 1, lunch: 1, absent: 0 } });
      // The raw-text tsvector columns are gone.
      const columns = await pool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND column_name LIKE '%tsv%'",
        [schema],
      );
      assert.equal(columns.rows.length, 0);
    } finally {
      await store.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it("postgres_backfill_resumes_and_fails_named_until_complete", async () => {
    const pool = createPool();
    if (!(await pgvectorAvailable(pool))) return;
    const schema = `prism_vec_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const scope = { tenantId: "t1", resourceId: "r1", threadId: "th1" };
    const seeded = await createPostgresVectorStore({ pool, schema });
    await seeded.upsert(
      Array.from({ length: 5 }, (_, index) =>
        baseRecord({ id: `n${index}`, embedding: [], sequence: index, text: `deploy window ${index}` }),
      ),
    );
    await seeded.close();
    // Rows written before the analyzed fields existed.
    await pool.query(`UPDATE "${schema}".semantic_memory SET lex_body = NULL, lex_keys = NULL, lex_cues = NULL, lex_terms = NULL`);
    const terms = [...analyzeLexical("deploy window")];
    // A store without migration rights never backfills; reads fail named, never silently empty.
    const reader = await createPostgresVectorStore({ pool, schema, skipMigrations: true });
    try {
      await assert.rejects(reader.lexicalQuery!({ ...scope, terms }), MemoryLexicalIndexRebuildingError);
      await assert.rejects(reader.lexicalStats!(scope, terms), MemoryLexicalIndexRebuildingError);
      // Bounded and resumable: each call fills one batch, and a second caller only sees what is left.
      assert.deepEqual(await backfillPostgresLexicalIndex(pool, { schema, batchSize: 2 }), { updated: 2, remaining: true });
      await assert.rejects(reader.lexicalQuery!({ ...scope, terms }), MemoryLexicalIndexRebuildingError);
      assert.deepEqual(await backfillPostgresLexicalIndex(pool, { schema, batchSize: 2 }), { updated: 2, remaining: true });
      assert.deepEqual(await backfillPostgresLexicalIndex(pool, { schema, batchSize: 2 }), { updated: 1, remaining: false });
      assert.deepEqual(await backfillPostgresLexicalIndex(pool, { schema, batchSize: 2 }), { updated: 0, remaining: false });
      assert.equal((await reader.lexicalQuery!({ ...scope, terms })).length, 5);
    } finally {
      await reader.close();
    }
    // The owning store backfills on open in the background; close() waits for it.
    await pool.query(`UPDATE "${schema}".semantic_memory SET lex_terms = NULL`);
    const owner = await createPostgresVectorStore({ pool, schema });
    await owner.close();
    const pending = await pool.query(`SELECT count(*)::int AS n FROM "${schema}".semantic_memory WHERE lex_terms IS NULL`);
    assert.equal(pending.rows[0].n, 0);
    // Plan 221 Task 7 follow-up: fields another analyzer version wrote are cleared on open and backfilled again.
    await pool.query(`UPDATE "${schema}".semantic_memory SET lex_body = 'deploye', lex_terms = '{deploye}'`);
    await pool.query(`UPDATE "${schema}".semantic_memory_lex_state SET version = 1`);
    const reread = await createPostgresVectorStore({ pool, schema });
    await reread.close();
    const fields = await pool.query(`SELECT lex_body, lex_terms FROM "${schema}".semantic_memory`);
    assert.equal(fields.rows.length, 5);
    for (const row of fields.rows) assert.deepEqual([row.lex_body, row.lex_terms], ["deploy window", ["deploy", "window"]]);
    const state = await pool.query(`SELECT version FROM "${schema}".semantic_memory_lex_state`);
    assert.ok(state.rows[0].version > 1);
    // A store without migration rights leaves another version's fields alone.
    await pool.query(`UPDATE "${schema}".semantic_memory_lex_state SET version = 1`);
    const readOnly = await createPostgresVectorStore({ pool, schema, skipMigrations: true });
    await readOnly.close();
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM "${schema}".semantic_memory WHERE lex_terms IS NULL`)).rows[0].n, 0);
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  });

  it("postgres_change_sequence_and_scope_marks", async () => {
    const created = await createStore();
    if (!created) return;
    const { store, schema, pool } = created;
    const scope = { tenantId: "t1", resourceId: "r1", threadId: "th1" };
    const changes = { tenantId: "t1", resourceId: "r1", name: "changes" as const };
    try {
      await store.upsert([baseRecord({ id: "a", embedding: [] }), baseRecord({ id: "b", embedding: [] })]);
      assert.equal(await store.scopeCounter!.get(changes), 1);
      assert.equal(await store.delete({ ...scope, ids: ["missing"] }), 0);
      assert.equal(await store.scopeCounter!.get(changes), 1);
      assert.equal(await store.delete({ ...scope, ids: ["a"] }), 1);
      assert.equal(await store.scopeCounter!.get(changes), 2);
      await assert.rejects(store.scopeCounter!.increment(changes), MemoryValidationError);
      const key = { tenantId: "t1", resourceId: "r1", name: "memory.sleep" };
      assert.equal(await store.scopeMarks!.get(key), undefined);
      await store.scopeMarks!.set(key, { changes: 2, sessions: 0 });
      assert.deepEqual(await store.scopeMarks!.get(key), { changes: 2, sessions: 0 });
      assert.equal(await store.scopeCounter!.get(changes), 2);
    } finally {
      await store.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });
});

describeIntegration("postgres association index (plan 219.1 Task 6)", () => {
  const scope = { tenantId: "t1", resourceId: "r1", threadId: "th1" };
  const note = (id: string, fabric: Record<string, unknown>) =>
    baseRecord({ id, embedding: [], metadata: { fabric: { v: 1, kind: "fact", ...fabric } } });
  const NOTES = [
    note("aaaaaaaaaaaa", { cues: { entities: ["Alice Smith"] } }),
    note("bbbbbbbbbbbb", { cues: { participants: ["alice smith"] }, links: [{ id: "cccccccccccc" }] }),
    note("cccccccccccc", {}),
    note("dddddddddddd", { kind: "episode", sourceEntryIds: ["stm-1"] }),
    note("eeeeeeeeeeee", { sourceEntryIds: ["stm-1"] }),
  ];
  const NODES = ["e:alic smith", "n:bbbbbbbbbbbb", "n:cccccccccccc", "n:stm-1"];

  it("forget_removes_nodes_and_edges_transactionally_and_matches_the_in_memory_store", async () => {
    const pool = new Pool({ connectionString: postgresUrl, max: 5 });
    const schema = `prism_assoc_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    try {
      await pool.query("CREATE EXTENSION IF NOT EXISTS vector");
      const { createMemoryVectorStore } = await import("@arnilo/prism-memory-system/core");
      const reference = createMemoryVectorStore();
      await reference.upsert(NOTES);
      const store = await createPostgresVectorStore({ pool, schema });
      await store.upsert(NOTES);
      const expected = await reference.associations!({ ...scope, nodes: NODES, perNode: 10 });
      assert.deepEqual(await store.associations!({ ...scope, nodes: NODES, perNode: 10 }), expected);
      assert.equal((await store.associations!({ ...scope, nodes: ["n:stm-1"], perNode: 1 }))[0]?.fan, 2);

      const named = async (id: string) =>
        (await pool.query(`SELECT count(*)::int AS n FROM "${schema}".semantic_memory_assoc WHERE id = $1 OR node = $2`, [id, `n:${id}`]))
          .rows[0].n as number;
      assert.equal(await named("cccccccccccc"), 1);
      assert.equal(await store.delete({ ...scope, ids: ["cccccccccccc"] }), 1);
      assert.equal(await named("cccccccccccc"), 0);
      // The edge delete runs in the store delete's transaction: when it fails, the note stays.
      await pool.query(
        `CREATE FUNCTION "${schema}".fail_edges() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'edges'; END $$`,
      );
      await pool.query(
        `CREATE TRIGGER fail_edges BEFORE DELETE ON "${schema}".semantic_memory_assoc FOR EACH ROW EXECUTE FUNCTION "${schema}".fail_edges()`,
      );
      await assert.rejects(store.delete({ ...scope, ids: ["bbbbbbbbbbbb"] }));
      assert.deepEqual(
        (await store.getByIds(scope, ["bbbbbbbbbbbb"])).map((record) => record.id),
        ["bbbbbbbbbbbb"],
      );
      await pool.query(`DROP TRIGGER fail_edges ON "${schema}".semantic_memory_assoc`);

      // associations: false keeps no edges and empties the index; turning it back on rebuilds it on open.
      const off = await createPostgresVectorStore({ pool, schema, associations: false });
      await off.upsert([note("ffffffffffff", { cues: { entities: ["Alice Smith"] } })]);
      assert.equal((await pool.query(`SELECT count(*)::int AS n FROM "${schema}".semantic_memory_assoc`)).rows[0].n, 0);
      assert.deepEqual(await off.associations!({ ...scope, nodes: NODES, perNode: 10 }), []);
      const on = await createPostgresVectorStore({ pool, schema });
      assert.deepEqual((await on.associations!({ ...scope, nodes: ["e:alic smith"], perNode: 10 }))[0]?.neighbours, [
        "n:aaaaaaaaaaaa",
        "n:bbbbbbbbbbbb",
        "n:ffffffffffff",
      ]);
      assert.equal(await on.rebuildAssociations!(), 6);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await pool.end().catch(() => undefined);
    }
  });
});
