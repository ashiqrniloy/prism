import { Database } from "bun:sqlite";
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { PersistenceLifecycleError } from "@arnilo/prism-extensions/store-codecs";
import sqliteStore, { createSqlitePersistence } from "../index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("sqlite persistence lifecycle", () => {
  it("hold blocks retention delete; quota exhausts fail-closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-life-"));
    dirs.push(dir);
    const filename = join(dir, "db.sqlite");
    const store = createSqlitePersistence({ filename });
    try {
      const ownership = { tenantId: "t1", userId: "u1" };
      const now = new Date().toISOString();
      const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
      const db = new Database(filename);
      db.prepare(
        `INSERT INTO prism_sessions (id, tenant_id, user_id, created_at, updated_at) VALUES
         ('s-held', 't1', 'u1', ?, ?),
         ('s-free', 't1', 'u1', ?, ?)`,
      ).run(old, now, old, now);
      db.close();
      // Caller-named candidates pass the entry-scope check `deleteSession` uses (plan 241 Task 8).
      await store.append(stamped("e-held", "s-held", ownership));
      await store.append(stamped("e-free", "s-free", ownership));

      await store.lifecycle.putLegalHold({
        ...ownership,
        resourceKind: "session",
        resourceId: "s-held",
        reason: "hold",
      });
      const result = await store.lifecycle.applyRetention({
        ...ownership,
        policy: { id: "p", createdAt: now, maxAgeDays: 1 },
        candidates: ["s-held", "s-free"],
      });
      assert.deepEqual(result.skippedHeld, ["s-held"]);
      assert.deepEqual(result.deleted, ["s-free"]);

      await store.lifecycle.setTenantQuota({ ...ownership, resourceKind: "run", limit: 1 });
      await store.lifecycle.consumeTenantQuota({ ...ownership, resourceKind: "run" });
      await assert.rejects(
        () => store.lifecycle.consumeTenantQuota({ ...ownership, resourceKind: "run" }),
        (error: unknown) => error instanceof PersistenceLifecycleError && error.code === "ERR_PRISM_LIFECYCLE_QUOTA_EXHAUSTED",
      );
    } finally {
      store.close();
    }
  });

  // Plan 241 Task 8: one scoped, hold-checked delete behind `deleteSession` and `applyRetention`.
  describe("scope and every legal hold", () => {
    const now = new Date().toISOString();
    const policy = { id: "p", createdAt: now, maxAgeDays: 1 };

    function open() {
      const dir = mkdtempSync(join(tmpdir(), "prism-life-"));
      dirs.push(dir);
      const filename = join(dir, "db.sqlite");
      return { filename, store: createSqlitePersistence({ filename }) };
    }

    async function seed(store: ReturnType<typeof createSqlitePersistence>) {
      await store.append(stamped("a-1", "sess-A", { tenantId: "tenantA" }));
      await store.append(stamped("b-1", "sess-B", { tenantId: "tenantB" }));
    }

    it("retention_candidates_cannot_cross_tenants", async () => {
      const { store } = open();
      try {
        await seed(store);
        await store.lifecycle.putLegalHold({ tenantId: "tenantB", resourceKind: "session", resourceId: "sess-B", reason: "litigation" });
        const result = await store.lifecycle.applyRetention({ tenantId: "tenantA", policy, candidates: ["sess-B", "absent"] });
        assert.deepEqual(result, { deleted: [], skippedHeld: [] });
        assert.equal((await store.list("sess-B")).length, 1);
        // Without a hold, a foreign candidate is still neither deleted nor reported.
        await store.append(stamped("b-2", "sess-B2", { tenantId: "tenantB" }));
        assert.deepEqual(await store.lifecycle.applyRetention({ tenantId: "tenantA", policy, candidates: ["sess-B2"] }), {
          deleted: [],
          skippedHeld: [],
        });
        assert.equal((await store.list("sess-B2")).length, 1);
      } finally {
        store.close();
      }
    });

    it("retention_skips_a_hold_placed_under_another_scope", async () => {
      const { store } = open();
      try {
        await seed(store);
        await store.lifecycle.putLegalHold({ userId: "ops", resourceKind: "session", resourceId: "sess-A", reason: "audit" });
        const result = await store.lifecycle.applyRetention({ tenantId: "tenantA", policy, candidates: ["sess-A"] });
        assert.deepEqual(result, { deleted: [], skippedHeld: ["sess-A"] });
        assert.equal((await store.list("sess-A")).length, 1);
      } finally {
        store.close();
      }
    });

    it("retention_discovery_skips_a_foreign_hold_and_expires_entry_less_sessions", async () => {
      const { filename, store } = open();
      try {
        const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
        const db = new Database(filename);
        db.prepare(
          `INSERT INTO prism_sessions (id, tenant_id, created_at, updated_at) VALUES ('old-held', 'tenantA', ?, ?), ('old-empty', 'tenantA', ?, ?)`,
        ).run(old, old, old, old);
        db.close();
        await store.lifecycle.putLegalHold({ userId: "ops", resourceKind: "session", resourceId: "old-held", reason: "audit" });
        const result = await store.lifecycle.applyRetention({ tenantId: "tenantA", policy });
        assert.deepEqual(result, { deleted: ["old-empty"], skippedHeld: ["old-held"] });
      } finally {
        store.close();
      }
    });

    it("delete_session_refuses_a_held_session", async () => {
      const { store } = open();
      try {
        await seed(store);
        await store.lifecycle.putLegalHold({ userId: "ops", resourceKind: "session", resourceId: "sess-A", reason: "secret reason" });
        await assert.rejects(
          () => store.deleteSession("sess-A", { tenantId: "tenantA" }),
          (error: unknown) =>
            error instanceof PersistenceLifecycleError &&
            error.code === "ERR_PRISM_SESSION_HELD" &&
            error.message.includes("sess-A") &&
            !error.message.includes("secret reason"),
        );
        assert.equal((await store.list("sess-A")).length, 1);
        // An out-of-scope or absent session is still a plain miss, held or not.
        assert.equal(await store.deleteSession("sess-A", { tenantId: "tenantB" }), false);
        assert.equal(await store.deleteSession("absent", { tenantId: "tenantA" }), false);
      } finally {
        store.close();
      }
    });

    it("released_hold_allows_delete", async () => {
      const { store } = open();
      try {
        await seed(store);
        const hold = await store.lifecycle.putLegalHold({ userId: "ops", resourceKind: "session", resourceId: "sess-A", reason: "audit" });
        await assert.rejects(() => store.deleteSession("sess-A", { tenantId: "tenantA" }));
        assert.equal(await store.lifecycle.releaseLegalHold({ userId: "ops", id: hold.id }), true);
        assert.equal(await store.deleteSession("sess-A", { tenantId: "tenantA" }), true);
        assert.equal((await store.list("sess-A")).length, 0);
        assert.equal(
          await store.lifecycle.applyRetention({ tenantId: "tenantB", policy, candidates: ["sess-B"] }).then((r) => r.deleted[0]),
          "sess-B",
        );
      } finally {
        store.close();
      }
    });

    it("agent_sessions_delete_surfaces_the_hold", async () => {
      const { filename, store } = open();
      try {
        await store.append(stamped("x-1", "sess-X", {}));
        await store.lifecycle.putLegalHold({ userId: "ops", resourceKind: "session", resourceId: "sess-X", reason: "audit" });
      } finally {
        store.close();
      }
      const agent = await createAgent({
        model: { provider: "mock", model: "m" },
        packages: [mockProvider(), sqliteStore({ path: filename })],
      });
      // The kernel maps only `false` to SessionNotFoundError; the hold error passes through.
      await assert.rejects(
        () => agent.sessions.delete("sess-X"),
        (error: unknown) => error instanceof PersistenceLifecycleError && error.code === "ERR_PRISM_SESSION_HELD",
      );
      assert.equal((await agent.sessions.get("sess-X"))?.sessionId, "sess-X");
    });
  });
});

function stamped(id: string, sessionId: string, scope: { tenantId?: string; userId?: string }) {
  return {
    id,
    sessionId,
    timestamp: new Date().toISOString(),
    kind: "message" as const,
    message: { role: "user" as const, content: [{ type: "text" as const, text: `${sessionId} body` }] },
    ...(Object.keys(scope).length === 0 ? {} : { metadata: scope }),
  };
}
