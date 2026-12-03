/**
 * Plan 219.1 Task 3 (I14): every store matches and counts, one scorer ranks. The parity fixture's ordered top 32 is
 * identical across SQLite, the markdown index, in-memory and (when PRISM_TEST_POSTGRES_URL is set) Postgres, and the
 * ACL and generation predicates hold on each adapter's lexical leg.
 */
import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  analyzeLexical,
  createMemoryVectorStore,
  type MemoryVectorRecord,
  queryLexical,
  type VectorStore,
} from "@arnilo/prism-memory-system/core";
import { createMarkdownMemoryStores } from "@arnilo/prism-memory-system/core/fabric";
import { createSqliteMemoryStores } from "@arnilo/prism-memory-system/core/sqlite";
import { createLongTermMemory, createMemory } from "../../index.js";
import { type FabricScopeLevel, MEMORY_NOTE_KINDS } from "../types.js";

const PARITY_SET = new URL("../../../../../../scripts/memory-bench/fixtures/memory-model/retrieval/parity/set.json", import.meta.url);

interface ParityNote {
  id: string;
  scope: string;
  text: string;
  keywords?: string[];
  tags?: string[];
  context?: string;
  key?: string;
}
interface ParitySet {
  scopes: { level: FabricScopeLevel; resourceId: string }[];
  notes: ParityNote[];
  queries: { id: string; query: string }[];
}

interface Adapter {
  name: string;
  open(): Promise<{ store: VectorStore; close(): Promise<void> }>;
}

function adapters(root: string): Adapter[] {
  const list: Adapter[] = [
    {
      name: "sqlite",
      open: async () => {
        const stores = await createSqliteMemoryStores({ path: join(root, `${randomUUID()}.sqlite`) });
        return { store: stores.vectorStore, close: async () => stores.close() };
      },
    },
    {
      name: "markdown",
      open: async () => {
        const stores = await createMarkdownMemoryStores({ root: join(root, randomUUID()) });
        return { store: stores.vectorStore, close: async () => stores.close?.() };
      },
    },
    { name: "in-memory", open: async () => ({ store: createMemoryVectorStore(), close: async () => {} }) },
  ];
  const url = process.env.PRISM_TEST_POSTGRES_URL;
  if (url) {
    list.push({
      name: "postgres",
      open: async () => {
        const { createPostgresMemoryStores } = await import("@arnilo/prism-memory-system/core/postgres");
        const { Pool } = await import("pg");
        const pool = new Pool({ connectionString: url, max: 4 });
        const schema = `prism_lexparity_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        const stores = await createPostgresMemoryStores({ pool, schema, dimensions: 8 });
        return {
          store: stores.vectorStore,
          close: async () => {
            await stores.close?.();
            await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
            await pool.end();
          },
        };
      },
    });
  }
  return list;
}

function factRecord(note: ParityNote, index: number, resourceId: string): MemoryVectorRecord {
  return {
    id: note.id,
    tenantId: "parity",
    resourceId,
    threadId: "default",
    text: note.text,
    embedding: [],
    sequence: index,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, index % 60, 0)).toISOString(),
    metadata: {
      fabric: {
        v: 1,
        kind: "fact",
        ...(note.keywords ? { keywords: note.keywords } : {}),
        ...(note.tags ? { tags: note.tags } : {}),
        ...(note.context ? { context: note.context } : {}),
        ...(note.key ? { key: note.key } : {}),
      },
    },
  };
}

describe("one analyzer and one scorer across stores (plan 219.1 Task 3)", () => {
  it("store_parity_top32_identical_across_adapters", async () => {
    const set = JSON.parse(await readFile(PARITY_SET, "utf8")) as ParitySet;
    const byLevel = new Map<string, string>(set.scopes.map((scope) => [scope.level, scope.resourceId]));
    const root = await mkdtemp(join(tmpdir(), "prism-lexical-parity-"));
    const rankings: Record<string, string[][]> = {};
    try {
      for (const adapter of adapters(root)) {
        const { store, close } = await adapter.open();
        try {
          await store.upsert(set.notes.map((note, index) => factRecord(note, index, byLevel.get(note.scope)!)));
          const scopes = set.scopes.map(({ level, resourceId }) => ({
            level,
            memory: createMemory({ tenantId: "parity", resourceId, threadId: "default", vectorStore: store }),
          }));
          const fabric = createLongTermMemory({ memory: scopes[0]!.memory, scopes, vectorStore: store, consolidate: false });
          const lists: string[][] = [];
          for (const query of set.queries) {
            const hits = (await fabric.recall(query.query, { kinds: MEMORY_NOTE_KINDS, topK: 32, minSimilarity: 0 })).hits;
            lists.push(hits.slice(0, 32).map((hit) => hit.id));
          }
          rankings[adapter.name] = lists;
        } finally {
          await close();
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
    const reference = rankings.sqlite!;
    expect(reference.filter((list) => list.length > 0).length).toBe(set.queries.length);
    for (const [name, lists] of Object.entries(rankings)) {
      const differing = lists.map((list, index) =>
        JSON.stringify(list) === JSON.stringify(reference[index]) ? null : set.queries[index]!.id,
      );
      expect({ name, differing: differing.filter(Boolean) }).toEqual({ name, differing: [] });
    }
  }, 120_000);

  it("acl_and_generation_predicates_hold_per_adapter", async () => {
    const root = await mkdtemp(join(tmpdir(), "prism-lexical-acl-"));
    const exercised: string[] = [];
    try {
      for (const adapter of adapters(root)) {
        const { store, close } = await adapter.open();
        try {
          const scope = { tenantId: "t", resourceId: "docs", threadId: "handbook" };
          const terms = [...analyzeLexical("approval policy")];
          const chunk = (id: string, sourceId: string, generation?: number): MemoryVectorRecord => ({
            ...scope,
            id,
            text: `the approval policy from ${sourceId}`,
            embedding: [],
            sequence: Number(id.slice(1)),
            createdAt: "2026-12-03T00:00:00Z",
            ...(generation === undefined ? {} : { generation }),
            metadata: { _rag: { sourceId, citationId: id, chunkIndex: 0, start: 0, end: 4 } },
          });
          const ids = async (authorization?: { principalId: string; tenantId: string }) =>
            (await queryLexical(store, { ...scope, terms, topK: 10, ...(authorization ? { authorization } : {}) }))
              .map((hit) => hit.id)
              .sort();
          let checked = false;
          if (store.setSourceAccess) {
            await store.upsert([chunk("c1", "alice-doc"), chunk("c2", "secret-doc")]);
            await store.setSourceAccess(scope, [
              { sourceId: "alice-doc", principalIds: ["alice"], accessVersion: 1 },
              { sourceId: "secret-doc", principalIds: ["mallory"], accessVersion: 1 },
            ]);
            expect(await ids({ principalId: "alice", tenantId: "t" })).toEqual(["c1"]);
            await store.setSourceAccess(scope, [{ sourceId: "alice-doc", principalIds: [], accessVersion: 2 }]);
            expect(await ids({ principalId: "alice", tenantId: "t" })).toEqual([]);
            await store.delete({ ...scope, ids: ["c1", "c2"] });
            checked = true;
          }
          if (store.setCurrentGeneration) {
            await store.upsert([chunk("c3", "doc", 1), chunk("c4", "doc", 2)]);
            await store.setCurrentGeneration(scope, 1);
            expect(await ids()).toEqual(["c3"]);
            await store.setCurrentGeneration(scope, 2);
            expect(await ids()).toEqual(["c4"]);
            checked = true;
          }
          if (checked) exercised.push(adapter.name);
        } finally {
          await close();
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
    // Every adapter that carries the predicates was exercised; SQLite and in-memory always do.
    expect(exercised).toEqual(expect.arrayContaining(["sqlite", "in-memory"]));
    if (process.env.PRISM_TEST_POSTGRES_URL) expect(exercised).toContain("postgres");
  });
});
