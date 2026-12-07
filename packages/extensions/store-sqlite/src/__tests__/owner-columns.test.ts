import { Database } from "bun:sqlite";
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createMemorySessionStore, createSessionIndex, type OwnershipScope, type SessionEntry, type SessionStore } from "@arnilo/prism";
import { assertOwnerColumnsFollowEveryEntry } from "../../../store-codecs/src/__tests__/owner-columns-cases.js";
import { createSqlitePersistence } from "../persistence.js";

function open() {
  const db = new Database(":memory:");
  const persistence = createSqlitePersistence({ filename: ":memory:", database: db });
  const { appendSession, appendRun, appendMany } = persistence;
  if (!appendSession || !appendRun || !appendMany) throw new Error("appendSession, appendRun and appendMany required");
  return { db, persistence, appendSession, appendRun, appendMany };
}

const stamped = (sessionId: string, n: number, metadata: Record<string, string>, text = "budget review"): SessionEntry => ({
  id: `${sessionId}-e${n}`,
  sessionId,
  parentId: n > 0 ? `${sessionId}-e${n - 1}` : undefined,
  timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(),
  kind: "message",
  message: { role: "user", content: [{ type: "text", text }] },
  metadata,
});

describe("SQLite owner columns (plan 246 Task 1)", () => {
  it("scoped_search_finds_kernel_written_session", async () => {
    const memory = createMemorySessionStore();
    const { persistence } = open();
    for (const store of [memory, persistence] as SessionStore[]) {
      await store.append(stamped("sess-A", 0, { tenantId: "tenantA" }));
      await store.append(stamped("sess-B", 0, { tenantId: "tenantB" }));
      const scoped = createSessionIndex(store, { ownership: { tenantId: "tenantA" } });
      assert.deepEqual(
        (await scoped.search({ query: "budget" })).items.map((hit: { sessionId: string }) => hit.sessionId),
        ["sess-A"],
      );
      assert.deepEqual(
        (await scoped.list()).items.map((item: { sessionId: string }) => item.sessionId),
        ["sess-A"],
      );
    }
    persistence.close();
  });

  it("tenant_retention_finds_kernel_written_session", async () => {
    const { persistence } = open();
    await persistence.append(stamped("sess-A", 0, { tenantId: "tenantA" }));
    await persistence.append(stamped("sess-B", 0, { tenantId: "tenantB" }));
    const result = await persistence.lifecycle.applyRetention({
      tenantId: "tenantA",
      policy: { id: "now", createdAt: "2026-01-01T00:00:00.000Z", maxAgeDays: 0 },
    });
    assert.deepEqual(result.deleted, ["sess-A"]);
    assert.equal((await persistence.list("sess-B")).length, 1);
    persistence.close();
  });

  it("owner_columns_follow_every_entry and append_many_projects_the_batch_owner", async () => {
    const { db, persistence, appendSession, appendRun, appendMany } = open();
    await assertOwnerColumnsFollowEveryEntry(
      {
        append: (entry) => persistence.append(entry),
        appendMany: (entries) => appendMany(entries),
        appendSession: async (session) => {
          await appendSession(session);
        },
        appendRun: async (run) => appendRun(run),
        owner: async (sessionId) => {
          const row = db.prepare("SELECT tenant_id, account_id, user_id FROM prism_sessions WHERE id = ?").get(sessionId) as {
            tenant_id: string | null;
            account_id: string | null;
            user_id: string | null;
          };
          return { tenantId: row.tenant_id, accountId: row.account_id, userId: row.user_id };
        },
      },
      "sqlite",
    );
    persistence.close();
  });

  it("list_search_delete_retention_agree_with_memory_store", async () => {
    // 12 sessions over two tenants and two users: agreeing, mixed and unstamped entries.
    const patterns: Record<string, string>[][] = [
      [{ tenantId: "t1" }, { tenantId: "t1" }],
      [
        { tenantId: "t1", userId: "u1" },
        { tenantId: "t1", userId: "u1" },
      ],
      [
        { tenantId: "t1", userId: "u1" },
        { tenantId: "t1", userId: "u2" },
      ],
      [{ tenantId: "t2", userId: "u1" }],
      [
        { tenantId: "t2", userId: "u2" },
        { tenantId: "t2", userId: "u2" },
      ],
      [{ tenantId: "t1" }, { tenantId: "t2" }],
      [{}, { tenantId: "t1" }],
      [{ tenantId: "t1" }, {}],
      [{ userId: "u2" }],
      [{}],
      [{ tenantId: "t2" }, { tenantId: "t2" }, { tenantId: "t1" }],
      [{ tenantId: "t1", accountId: "a1" }],
    ];
    const memory = createMemorySessionStore();
    const { persistence } = open();
    const all: SessionEntry[][] = patterns.map((entries, s) => entries.map((metadata, n) => stamped(`p-${s}`, n, metadata)));
    for (const store of [memory, persistence] as SessionStore[]) {
      for (const entries of all) for (const entry of entries) await store.append(entry);
    }
    const ids = (page: { items: readonly { sessionId: string }[] } | undefined) => (page?.items ?? []).map((item) => item.sessionId).sort();
    const scopes: OwnershipScope[] = [{ tenantId: "t1" }, { tenantId: "t2", userId: "u2" }, { userId: "u1" }];
    for (const scope of scopes) {
      assert.deepEqual(
        ids(await persistence.listSessions({ ...scope, limit: 100 })),
        ids(await memory.listSessions?.({ ...scope, limit: 100 })),
      );
      assert.deepEqual(
        ids(await persistence.searchSessions?.({ ...scope, query: "budget", limit: 100 })),
        ids(await memory.searchSessions?.({ ...scope, query: "budget", limit: 100 })),
        JSON.stringify(scope),
      );
    }
    // Retention uses the exact-owner rule: every key equals the input's (an absent key matches a NULL column).
    const expected = all
      .filter((entries) =>
        (["tenantId", "accountId", "userId"] as const).every((key) => {
          const values = new Set(entries.map((entry) => entry.metadata?.[key]));
          const column = values.size === 1 ? [...values][0] : undefined;
          return column === (key === "tenantId" ? "t1" : undefined);
        }),
      )
      .map((entries) => entries[0]?.sessionId ?? "");
    assert.deepEqual(expected, ["p-0", "p-2"]); // p-2: tenant t1 on both entries, users disagree → user NULL
    const retained = await persistence.lifecycle.applyRetention({
      tenantId: "t1",
      policy: { id: "now", createdAt: "2026-01-01T00:00:00.000Z", maxAgeDays: 0 },
    });
    assert.deepEqual([...retained.deleted].sort(), expected);
    for (const entries of all) {
      const sessionId = entries[0]?.sessionId ?? "";
      if (expected.includes(sessionId)) continue;
      const scope = { tenantId: "t1" };
      assert.equal(await persistence.deleteSession(sessionId, scope), await memory.deleteSession?.(sessionId, scope), sessionId);
    }
    persistence.close();
  });
});
