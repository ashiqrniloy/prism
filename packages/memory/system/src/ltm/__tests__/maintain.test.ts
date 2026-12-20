import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createMemoryVectorStore, MemoryValidationError, type VectorStore } from "@arnilo/prism-memory-system/core";
import { MemorySystemError } from "../../components.js";
import { createLongTermMemory } from "../create.js";
import { createMemory } from "../memory.js";
import { forgetPass } from "./forget-pass.js";

function makeMemory(store: VectorStore) {
  return createMemory({
    tenantId: "t",
    resourceId: "r",
    threadId: "s",
    embedder: {
      id: "test-hash",
      dimensions: 8,
      available: () => true,
      embed: async (texts: readonly string[]) =>
        texts.map((text) => {
          const vector = new Array(8).fill(0);
          for (let i = 0; i < text.length; i++) vector[i % 8] = ((vector[i % 8] + text.charCodeAt(i)) % 100) / 100;
          return vector;
        }),
    },
    vectorStore: store,
  });
}

/** A store without the plan 188.4 additions: recall and writes work, maintenance cannot scan. */
function storeWithoutScan(): VectorStore {
  const base = createMemoryVectorStore();
  return {
    upsert: base.upsert,
    query: base.query,
    delete: base.delete,
    getByIds: base.getByIds,
    listByThread: base.listByThread,
    lexicalQuery: base.lexicalQuery,
    lexicalModes: base.lexicalModes,
  };
}

describe("Maintenance capability gate (plan 188.4 Task 2)", () => {
  it("forget_without_scan_fails_closed_and_recall_still_works", async () => {
    const store = storeWithoutScan();
    const memory = makeMemory(store);
    const fabric = createLongTermMemory({ memory, vectorStore: store });

    await assert.rejects(forgetPass(fabric), (error: Error) => {
      assert.ok(error instanceof MemoryValidationError);
      assert.equal(error.message, "forgetting requires scanMetadata");
      return true;
    });

    // Nothing else changes shape: a write lands and a recall finds it.
    await fabric.remember({ kind: "fact", content: "rollback uses fly releases rollback", key: "deploy.rollback" });
    const recalled = await fabric.recall("rollback", { minSimilarity: 0 });
    assert.ok(recalled.hits.length >= 1, "recall is unaffected by the missing scan");
  });

  it("maintain_is_retired_with_a_hint", async () => {
    const store = createMemoryVectorStore();
    const fabric = createLongTermMemory({ memory: makeMemory(store), vectorStore: store });
    await assert.rejects(fabric.maintain(), (error: Error) => {
      assert.ok(error instanceof MemorySystemError);
      assert.equal(error.code, "maintain_retired");
      assert.match(error.message, /sleep\(\{ jobs: \["forget"\] \}\)/);
      return true;
    });
  });

  it("forget_with_scan_returns_empty_counts_on_an_empty_store", async () => {
    const store = createMemoryVectorStore();
    const fabric = createLongTermMemory({ memory: makeMemory(store), vectorStore: store });
    assert.deepEqual(await forgetPass(fabric), {
      archived: 0,
      merged: 0,
      evicted: 0,
      overBudget: [],
    });
  });
});
