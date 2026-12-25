import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createMemoryVectorStore } from "../index.js";

const thread = { tenantId: "t", resourceId: "r", threadId: "c" };
const record = (id: string) => ({
  ...thread,
  id,
  text: `text ${id}`,
  embedding: [1, 0],
  sequence: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
});
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

async function ids(store: ReturnType<typeof createMemoryVectorStore>): Promise<string[]> {
  return (await store.query({ ...thread, embedding: [1, 0], topK: 20 })).map(({ id }) => id).sort();
}

describe("memory vector store transactions", () => {
  it("concurrent_transactions_and_writes_all_persist", async () => {
    const store = createMemoryVectorStore();
    await store.upsert([record("old")]);
    const add = (id: string) =>
      store.transaction(async (staged) => {
        await staged.upsert([record(id)]);
        await pause();
      });
    const running = [add("a"), add("b")];
    await pause();
    await store.upsert([record("outside")]);
    await store.setSourceAccess?.(thread, [{ sourceId: "outside", groupIds: ["staff"], accessVersion: 1 }]);
    await store.delete({ ...thread, ids: ["old"] });
    await Promise.all(running);
    assert.deepEqual(await ids(store), ["a", "b", "outside"]);
    const allowed = await store.checkSourceAccess?.(thread, "outside", { tenantId: "t", principalId: "p", groupIds: ["staff"] });
    assert.equal(allowed, true);
  });

  it("failed_transaction_changes_nothing_and_lets_the_next_one_run", async () => {
    const store = createMemoryVectorStore();
    const failed = store.transaction(async (staged) => {
      await staged.upsert([record("lost")]);
      throw new Error("no");
    });
    const next = store.transaction((staged) => staged.upsert([record("kept")]));
    await assert.rejects(failed, /no/);
    await next;
    assert.deepEqual(await ids(store), ["kept"]);
  });
});
