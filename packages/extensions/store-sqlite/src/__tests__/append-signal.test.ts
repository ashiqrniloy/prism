import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { SessionEntry } from "@arnilo/prism";
import { createSqlitePersistence } from "../index.js";

describe("sqlite append signal", () => {
  it("aborted_append_writes_nothing", async () => {
    const store = createSqlitePersistence({ filename: ":memory:" });
    try {
      const entry: SessionEntry = { id: "e1", sessionId: "s1", timestamp: "2026-01-01T00:00:00.000Z", kind: "label", label: "one" };
      const reason = new Error("stop");
      await assert.rejects(store.append(entry, { signal: AbortSignal.abort(reason), idempotencyKey: "k1" }), (error) => error === reason);
      assert.deepEqual(await store.list("s1"), []);

      // Neither the id nor the key was used, and an abort after the write changes nothing.
      const controller = new AbortController();
      await store.append(entry, { signal: controller.signal, idempotencyKey: "k1" });
      controller.abort(reason);
      assert.equal((await store.list("s1")).length, 1);
    } finally {
      store.close();
    }
  });
});
