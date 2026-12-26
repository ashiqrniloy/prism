/** `delete` with an empty id list deletes nothing in every store (plan 223.1 Task 4): Postgres took it for no filter. */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMarkdownMemoryStores } from "../fabric/index.js";
import { createPostgresVectorStore } from "../postgres/index.js";
import { createSqliteMemoryStores } from "../sqlite/index.js";
import type { MemoryVectorRecord, VectorStore } from "../types.js";
import { createMemoryVectorStore } from "../vector-memory.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function dir(): string {
  const root = mkdtempSync(join(tmpdir(), "prism-delete-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const scope = { tenantId: "t", resourceId: "r", threadId: "a" };
const record: MemoryVectorRecord = {
  ...scope,
  id: "aaaaaaaaaaaa",
  text: "kept",
  embedding: [],
  sequence: 1,
  createdAt: "2026-12-26T00:00:00.000Z",
};

const stores: Record<string, () => Promise<VectorStore>> = {
  memory: async () => createMemoryVectorStore(),
  sqlite: async () => {
    const opened = await createSqliteMemoryStores({ path: join(dir(), "memory.sqlite") });
    cleanups.push(() => opened.close());
    return opened.vectorStore;
  },
  markdown: async () => {
    const opened = await createMarkdownMemoryStores({ root: dir() });
    cleanups.push(() => opened.close());
    return opened.vectorStore;
  },
};
for (const [name, open] of Object.entries(stores))
  test(`empty_delete_deletes_nothing_${name}`, async () => {
    const store = await open();
    await store.upsert([record]);
    expect(await store.delete({ ...scope, ids: [] })).toBe(0);
    expect(await store.delete({ tenantId: "t", resourceId: "r", ids: [] })).toBe(0);
    expect(await store.countByThread!(scope)).toBe(1);
    // Without a list the filter does mean the whole scope.
    expect(await store.delete(scope)).toBe(1);
  });

test("empty_delete_deletes_nothing_postgres", async () => {
  const deletes: string[] = [];
  // Answers every statement with nothing and keeps the DELETEs: what the store would have run.
  const pool = {
    query: async (sql: string) => {
      if (/\bDELETE FROM\b/.test(sql) && !/CREATE /.test(sql)) deletes.push(sql);
      return { rows: [], rowCount: 0 };
    },
    connect: async () => ({ query: pool.query, release() {} }),
    on: () => pool,
    end: async () => {},
  };
  const store = await createPostgresVectorStore({ pool: pool as never, skipMigrations: true });
  deletes.length = 0;
  expect(await store.delete({ ...scope, ids: [] })).toBe(0);
  expect(await store.delete({ tenantId: "t", resourceId: "r", ids: [] })).toBe(0);
  expect(deletes).toEqual([]);
  await store.delete({ ...scope, ids: ["aaaaaaaaaaaa"] });
  await store.delete(scope);
  expect(deletes.map((sql) => /ANY\(\$4\)/.test(sql))).toEqual([true, false]);
});
