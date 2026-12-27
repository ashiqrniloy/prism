/**
 * One note whose packed text is damaged (plan 223.1 Task 4) must not stop the user from forgetting, withdrawing,
 * correcting or ageing out any note of its thread. The raw store's own rules are in `core/src/__tests__/sqlite-pack.test.ts`.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteMemoryStores } from "@arnilo/prism-memory-system/core/sqlite";
import { createLongTermMemory, createMemory } from "../../index.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const SCOPE = { tenantId: "t", resourceId: "r", threadId: "s" };
const id = (i: number) => `aaaaaaaaaaa${i}`;
const DAMAGED = id(3);

/** Eight packed notes; the fourth is damaged. Each but the last links to the next. */
async function damagedStore(kind = "fact") {
  const dir = await mkdtemp(join(tmpdir(), "prism-damaged-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "memory.sqlite");
  const stores = await createSqliteMemoryStores({ path });
  cleanups.push(() => stores.close());
  const store = stores.vectorStore;
  await store.upsert(
    Array.from({ length: 8 }, (_, i) => ({
      ...SCOPE,
      id: id(i),
      text: `Note ${i} on the harbour crane asked for marker${i} before the tide.`,
      embedding: [],
      sequence: i,
      createdAt: "2026-01-01T00:00:00.000Z",
      consent: { source: "user" as const, scope: "thread" as const, visible: true },
      metadata: {
        status: "verified",
        fabric: { v: 1, kind, ...(i < 7 ? { links: [{ id: id(i + 1), relation: "part" }] } : {}) },
      },
    })),
  );
  await store.compact(SCOPE);
  const db = new Database(path);
  db.query("UPDATE semantic_memory SET packed=x'0102030405' WHERE id=?").run(DAMAGED);
  db.close();
  const memory = createMemory({ ...SCOPE, vectorStore: store });
  await assert.rejects(memory.get([DAMAGED]), { code: "packed_text_corrupt" });
  return { store, memory };
}

const stored = async (store: Awaited<ReturnType<typeof damagedStore>>["store"]) =>
  (await store.getByThread(SCOPE, { text: false })).map((record) => record.id);

describe("a damaged note", () => {
  it("does_not_stop_forgetting_another_note_or_itself", async () => {
    const { store, memory } = await damagedStore();
    // The damaged note links to this one and stays as it is; so does a healthy one, whose link goes.
    assert.equal(await memory.forget({ ids: [id(4)] }), 1);
    assert.equal(await memory.forget({ ids: [id(6)] }), 1);
    const [healthy] = await memory.get([id(5)]);
    assert.equal((healthy?.metadata?.fabric as { links?: unknown } | undefined)?.links, undefined);
    assert.match(healthy?.text ?? "", /marker5/, "a note written again for its links keeps its text");
    assert.equal(await memory.forget({ ids: [DAMAGED] }), 1);
    assert.deepEqual(await stored(store), [0, 1, 2, 5, 7].map(id));
    assert.equal(await memory.forget(), 5);
  });

  it("does_not_stop_a_withdrawal_or_a_touch_and_can_be_corrected", async () => {
    const { memory } = await damagedStore();
    assert.equal((await memory.setConsent(id(6), { visible: false })).consent?.visible, false);
    assert.deepEqual(await memory.get([id(6)]), []);
    await memory.touch([id(1)]);
    assert.ok((await memory.get([id(1)]))[0]?.lastAccessedAt);
    await memory.correct(DAMAGED, "The crane was repaired.");
    assert.equal((await memory.get([DAMAGED]))[0]?.text, "The crane was repaired.");
  });

  it("does_not_stop_retention", async () => {
    const { store, memory } = await damagedStore();
    assert.equal((await memory.applyRetention({ maxEntries: 2 })).deleted, 6);
    assert.deepEqual(await stored(store), [6, 7].map(id));
  });

  it("does_not_stop_the_forget_tool", async () => {
    // Exchanges: forgetting a note also reads the verbatim history for quotes of it.
    const { store, memory } = await damagedStore("exchange");
    const fabric = createLongTermMemory({ memory, vectorStore: store, consolidate: false });
    assert.equal((await fabric.forget({ id: id(5) })).deleted, 1);
    assert.equal((await fabric.forget({ id: DAMAGED })).deleted, 1);
    assert.deepEqual(await stored(store), [0, 1, 2, 4, 6, 7].map(id));
  });
});
