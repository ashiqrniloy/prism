import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { resolveSessionQueryLimits, type SessionEntry } from "@arnilo/prism";
import { createPostgresSessionStore } from "../session-store.js";
import type { PostgresStoreContext } from "../store-context.js";

describe("postgres append signal", () => {
  it("aborted_append_writes_nothing", async () => {
    // Offline: the statement count is the claim. The live conformance run covers the rows.
    let statements = 0;
    const controller = new AbortController();
    const reason = new Error("stop");
    const pool = {
      query: async () => {
        statements += 1;
        controller.abort(reason);
        return { rows: [{ inserted: true }] };
      },
    };
    const store = createPostgresSessionStore({
      pool,
      schema: "prism",
      tables: { sessions: "sessions", entries: "entries" },
      queryLimits: resolveSessionQueryLimits(),
    } as unknown as PostgresStoreContext);
    const entry: SessionEntry = { id: "e1", sessionId: "s1", timestamp: "2026-01-01T00:00:00.000Z", kind: "label", label: "one" };

    await assert.rejects(store.append(entry, { signal: AbortSignal.abort(reason) }), (error) => error === reason);
    assert.equal(statements, 0, "nothing is sent for an aborted append");
    // An abort while the statement runs does not turn a written entry into a rejection.
    await store.append(entry, { signal: controller.signal });
    assert.equal(statements, 1);
  });
});
