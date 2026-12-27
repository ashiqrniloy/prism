/**
 * The change sequence and scope marks (plan 221 Task 2): every store advances `changes` once per write call per
 * resource, refuses to increment it by hand, and keeps per-resource JSON marks that never count as a change.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryLimitError, MemoryValidationError } from "../errors.js";
import { createMarkdownMemoryStores } from "../fabric/index.js";
import { createSqliteMemoryStores } from "../sqlite/index.js";
import type { MemoryVectorRecord, VectorStore } from "../types.js";
import { createMemoryVectorStore } from "../vector-memory.js";

const dirs: string[] = [];
const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const scope = { tenantId: "t", resourceId: "r", threadId: "a" };
const changes = { tenantId: "t", resourceId: "r", name: "changes" as const };
const record = (id: string, resourceId = "r"): MemoryVectorRecord => ({
  ...scope,
  resourceId,
  id,
  text: `note ${id}`,
  embedding: [1, 0],
  sequence: 1,
  createdAt: "2026-12-17T00:00:00.000Z",
});

const backends: Record<string, () => Promise<VectorStore>> = {
  memory: async () => createMemoryVectorStore(),
  sqlite: async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-changes-"));
    dirs.push(dir);
    const stores = await createSqliteMemoryStores({ path: join(dir, "memory.sqlite"), dimensions: 2 });
    closers.push(() => stores.close());
    return stores.vectorStore;
  },
  markdown: async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-changes-md-"));
    dirs.push(dir);
    const stores = await createMarkdownMemoryStores({ root: dir, dimensions: 2 });
    closers.push(() => stores.close());
    return stores.vectorStore;
  },
};

for (const [name, open] of Object.entries(backends)) {
  test(`${name}_store_ticks_changes_once_per_write_call_per_resource`, async () => {
    const store = await open();
    const counter = store.scopeCounter!;
    const base = await counter.get(changes);
    await store.upsert([record("a"), record("b"), record("c", "other")]);
    const afterUpsert = await counter.get(changes);
    expect(afterUpsert).toBe(base + 1);
    expect(await counter.get({ ...changes, resourceId: "other" })).toBeGreaterThan(0);
    // A delete that removed nothing is not a change.
    expect(await store.delete({ ...scope, ids: ["missing"] })).toBe(0);
    expect(await counter.get(changes)).toBe(afterUpsert);
    expect(await store.delete({ ...scope, ids: ["a"] })).toBe(1);
    expect(await counter.get(changes)).toBe(afterUpsert + 1);
    await store.invalidate!(scope, [{ id: "b", reason: "corrected", at: "2026-12-17T00:00:00.000Z" }]);
    expect(await counter.get(changes)).toBe(afterUpsert + 2);
    await store.clearInvalidation!(scope, ["b"]);
    expect(await counter.get(changes)).toBe(afterUpsert + 3);
    // The scope clock is separate, and only the store advances `changes`.
    expect(await counter.get({ ...changes, name: "sessions" })).toBe(0);
    await expect(counter.increment(changes)).rejects.toBeInstanceOf(MemoryValidationError);
  });

  test(`${name}_store_keeps_scope_marks_without_counting_a_change`, async () => {
    const store = await open();
    const marks = store.scopeMarks!;
    const key = { tenantId: "t", resourceId: "r", name: "memory.sleep" };
    expect(await marks.get(key)).toBeUndefined();
    const before = await store.scopeCounter!.get(changes);
    await marks.set(key, { changes: 4, sessions: 2 });
    expect(await marks.get(key)).toEqual({ changes: 4, sessions: 2 });
    expect(await marks.get({ ...key, resourceId: "other" })).toBeUndefined();
    expect(await store.scopeCounter!.get(changes)).toBe(before);
    await expect(marks.set(key, "x".repeat(5_000))).rejects.toBeInstanceOf(MemoryLimitError);
    await expect(marks.set({ ...key, name: "" }, 1)).rejects.toBeInstanceOf(MemoryValidationError);
  });
}

test("markdown_store_marks_survive_reopen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "prism-marks-md-"));
  dirs.push(dir);
  const first = await createMarkdownMemoryStores({ root: dir, dimensions: 2 });
  const key = { tenantId: "t", resourceId: "r", name: "memory.sleep" };
  await first.vectorStore.scopeMarks!.set(key, { changes: 9 });
  await first.close();
  const second = await createMarkdownMemoryStores({ root: dir, dimensions: 2 });
  closers.push(() => second.close());
  expect(await second.vectorStore.scopeMarks!.get(key)).toEqual({ changes: 9 });
});

test("a_markdown_store_does_not_put_another_stores_mark_back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "prism-marks-two-"));
  dirs.push(dir);
  const key = { tenantId: "t", resourceId: "r", name: "memory.sleep" };
  const seed = await createMarkdownMemoryStores({ root: dir, dimensions: 2 });
  await seed.vectorStore.scopeMarks!.set(key, { changes: 1 });
  await seed.close();
  const a = await createMarkdownMemoryStores({ root: dir, dimensions: 2 });
  closers.push(() => a.close());
  const b = await createMarkdownMemoryStores({ root: dir, dimensions: 2 });
  closers.push(() => b.close());
  await b.vectorStore.scopeMarks!.set(key, { changes: 2 });
  // Neither another mark nor any other write of the same state file brings back the value `a` read when it opened.
  await a.vectorStore.scopeMarks!.set({ ...key, name: "memory.sleep.pack" }, { packed: 1 });
  expect(await b.vectorStore.scopeMarks!.get(key)).toEqual({ changes: 2 });
  await b.vectorStore.scopeMarks!.set(key, { changes: 3 });
  await a.vectorStore.invalidate!(scope, [{ id: "a", reason: "forgotten", at: "2026-12-17T00:00:00.000Z" }]);
  expect(await b.vectorStore.scopeMarks!.get(key)).toEqual({ changes: 3 });
  expect(await b.vectorStore.scopeMarks!.get({ ...key, name: "memory.sleep.pack" })).toEqual({ packed: 1 });
});
