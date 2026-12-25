import { Database } from "bun:sqlite";
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createMemorySessionStore, createSessionIndex, type SessionEntry, type SessionStore } from "@arnilo/prism";
import {
  type AppliedPersistenceMigration,
  assertAppliedPersistenceMigrations,
  createPersistenceMigrationContract,
} from "@arnilo/prism-extensions/store-codecs";
import { assertOwnerColumnsFollowEveryEntry, OWNER_COLUMN_CASES } from "../../../store-codecs/src/__tests__/owner-columns-cases.js";
import {
  ROLLBACK_015_SESSION_OWNER_COLUMNS,
  ROLLBACK_016_STORE_SERVICES,
  ROLLBACK_017_DROP_UNWRITTEN_TABLES,
  ROLLBACK_018_SESSION_SEARCH_ROWID,
  ROLLBACK_019_RUN_TRACE_ID,
  ROLLBACK_020_SESSION_SUSPENDED_MARKER,
} from "../ddl.js";
import { createSqlitePersistence } from "../persistence.js";
import { rewindToSchema20 } from "./rewind.js";

// Plan 246 Task 2: migration 015 backfills the owner columns of rows written before Task 1's append rule.

type Owner = { tenant_id: string | null; account_id: string | null; user_id: string | null };

const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
const entry = (sessionId: string, n: number, metadata?: Record<string, string>): SessionEntry => ({
  id: `${sessionId}-e${n}`,
  sessionId,
  parentId: n > 0 ? `${sessionId}-e${n - 1}` : undefined,
  timestamp: at(n),
  kind: "message",
  message: { role: "user", content: [{ type: "text", text: "budget review" }] },
  ...(metadata ? { metadata } : {}),
});

function open(db: Database) {
  const persistence = createSqlitePersistence({ filename: ":memory:", database: db });
  if (!persistence.appendSession || !persistence.appendRun || !persistence.appendMany) throw new Error("session writes required");
  return persistence;
}

/** Turns a current database into a schema-14 one: 0.14.x owner values (only `appendSession` wrote them), no 015/016 objects. */
function rewindTo014(db: Database, appendSessionOwners: ReadonlyMap<string, string>): void {
  rewindToSchema20(db);
  db.exec(ROLLBACK_020_SESSION_SUSPENDED_MARKER);
  db.exec(ROLLBACK_019_RUN_TRACE_ID);
  db.exec(ROLLBACK_018_SESSION_SEARCH_ROWID);
  db.exec(ROLLBACK_017_DROP_UNWRITTEN_TABLES);
  db.exec(ROLLBACK_016_STORE_SERVICES);
  db.exec("UPDATE prism_sessions SET tenant_id = NULL, account_id = NULL, user_id = NULL");
  const set = db.prepare("UPDATE prism_sessions SET tenant_id = ? WHERE id = ?");
  for (const [id, tenant] of appendSessionOwners) set.run(tenant, id);
  db.exec(
    "DROP INDEX prism_sessions_owner_updated_idx; DROP TABLE prism_session_owner_backup; DELETE FROM prism_migrations WHERE name = '015_session_owner_columns'",
  );
}

const sessionRows = (db: Database) => db.prepare("SELECT * FROM prism_sessions ORDER BY id").all();
const entryRows = (db: Database) => db.prepare("SELECT * FROM prism_session_entries ORDER BY rowid").all();
const owner = (db: Database, id: string) =>
  db.prepare("SELECT tenant_id, account_id, user_id FROM prism_sessions WHERE id = ?").get(id) as Owner;
const objectExists = (db: Database, type: string, name: string) =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?").get(type, name));

/** Sessions A (kernel-stamped), M (mixed), U (unstamped), R1/R2/R3 (appendSession-owned: matching, unstamped, entry-less). */
async function seedFixture(stores: readonly SessionStore[], db: Database): Promise<Map<string, string>> {
  const sessions: [string, (Record<string, string> | undefined)[]][] = [
    ["A", [{ tenantId: "tenantA" }, { tenantId: "tenantA" }]],
    ["M", [{ tenantId: "tenantA" }, { tenantId: "tenantB" }]],
    ["U", [undefined, undefined]],
    ["R1", [{ tenantId: "tenantA" }]],
    ["R2", [undefined]],
  ];
  const persistence = open(db);
  for (const id of ["R1", "R2", "R3"]) await persistence.appendSession?.({ id, tenantId: "tenantA", createdAt: at(0), updatedAt: at(0) });
  for (const store of stores)
    for (const [id, stamps] of sessions) for (const [n, stamp] of stamps.entries()) await store.append(entry(id, n, stamp));
  return new Map([
    ["R1", "tenantA"],
    ["R2", "tenantA"],
    ["R3", "tenantA"],
  ]);
}

describe("SQLite migration 015_session_owner_columns (plan 246 Task 2)", () => {
  it("migration_015_backfills_owner_columns", async () => {
    const db = new Database(":memory:");
    const memory = createMemorySessionStore();
    const pre = await seedFixture([memory, open(db)], db);
    rewindTo014(db, pre);
    const sessionsBefore = sessionRows(db);
    const entriesBefore = entryRows(db);

    const persistence = open(db);
    assert.deepEqual(owner(db, "A"), { tenant_id: "tenantA", account_id: null, user_id: null });
    for (const id of ["M", "U", "R2"]) assert.equal(owner(db, id).tenant_id, null, id);
    for (const id of ["R1", "R3"]) assert.equal(owner(db, id).tenant_id, "tenantA", id);
    assert.deepEqual(db.prepare("SELECT session_id, tenant_id FROM prism_session_owner_backup ORDER BY session_id").all(), [
      { session_id: "A", tenant_id: null },
      { session_id: "R2", tenant_id: "tenantA" },
    ]);
    assert.deepEqual(entryRows(db), entriesBefore, "entries are unchanged");
    // Only owner columns moved.
    const strip = (rows: unknown[]) =>
      (rows as Record<string, unknown>[]).map(({ tenant_id: _t, account_id: _a, user_id: _u, suspended_at: _s, ...row }) => row);
    assert.deepEqual(strip(sessionRows(db)), strip(sessionsBefore));
    assert.ok(objectExists(db, "index", "prism_sessions_owner_updated_idx"));

    const scope = { tenantId: "tenantA" };
    const ids = (items: readonly { sessionId: string }[]) => items.map((item) => item.sessionId).sort();
    for (const [sqlite, mem] of [
      [createSessionIndex(persistence, { ownership: scope }), createSessionIndex(memory, { ownership: scope })],
    ]) {
      assert.deepEqual(ids((await sqlite.search({ query: "budget" })).items), ids((await mem.search({ query: "budget" })).items));
      assert.deepEqual(ids((await sqlite.search({ query: "budget" })).items), ["A", "R1"]);
    }
    assert.deepEqual(
      ids((await persistence.listSessions({ ...scope, limit: 100 })).items).filter((id) => id !== "R3"),
      ids((await memory.listSessions?.({ ...scope, limit: 100 }))?.items ?? []),
    );
    const retained = await persistence.lifecycle.applyRetention({
      tenantId: "tenantA",
      policy: { id: "now", createdAt: at(0), maxAgeDays: 0 },
    });
    assert.deepEqual([...retained.deleted].sort(), ["A", "R1", "R3"]);
    persistence.close();
  });

  it("migration_015_rollback_restores_the_014_state", async () => {
    const db = new Database(":memory:");
    const pre = await seedFixture([open(db)], db);
    rewindTo014(db, pre);
    const before = sessionRows(db);

    open(db);
    const migrated = sessionRows(db);
    assert.notDeepEqual(migrated, before);
    rewindToSchema20(db);
    db.exec(ROLLBACK_020_SESSION_SUSPENDED_MARKER);
    db.exec(ROLLBACK_019_RUN_TRACE_ID);
    db.exec(ROLLBACK_018_SESSION_SEARCH_ROWID);
    db.exec(ROLLBACK_017_DROP_UNWRITTEN_TABLES);
    db.exec(ROLLBACK_016_STORE_SERVICES);
    db.exec(ROLLBACK_015_SESSION_OWNER_COLUMNS);
    assert.deepEqual(sessionRows(db), before, "every prism_sessions row is back to its pre-migration value");
    assert.equal(objectExists(db, "index", "prism_sessions_owner_updated_idx"), false);
    assert.equal(objectExists(db, "table", "prism_session_owner_backup"), false);
    const contract = createPersistenceMigrationContract();
    const applied = db
      .prepare("SELECT name, version, checksum FROM prism_migrations ORDER BY applied_at ASC, rowid ASC")
      .all() as AppliedPersistenceMigration[];
    // A 0.14.x store's history check sees exactly its own steps 1–14, with their shipped checksums, and no newer row.
    assert.deepEqual(
      applied,
      contract.steps.slice(0, 14).map((step) => ({ name: step.name, version: String(step.version), checksum: step.checksum })),
    );
    // This release sees step 15 as pending, not as drift.
    assert.doesNotThrow(() => assertAppliedPersistenceMigrations(contract, applied));

    open(db);
    assert.deepEqual(sessionRows(db), migrated, "re-applying 015 gives the same values");
  });

  it("backfill_reproduces_the_append_rule (the shared case table is the oracle)", async () => {
    const db = new Database(":memory:");
    const persistence = open(db);
    await assertOwnerColumnsFollowEveryEntry(
      {
        append: (written) => persistence.append(written),
        appendMany: async (entries) => persistence.appendMany?.(entries),
        appendSession: async (session) => {
          await persistence.appendSession?.(session);
        },
        appendRun: async (run) => persistence.appendRun?.(run),
        owner: async (sessionId) => {
          const row = owner(db, sessionId);
          return { tenantId: row.tenant_id, accountId: row.account_id, userId: row.user_id };
        },
      },
      "sqlite",
    );
    const pre = new Map<string, string>();
    for (const [index, testCase] of OWNER_COLUMN_CASES.entries()) {
      for (const step of testCase.steps) if ("appendSession" in step) pre.set(`sqlite-owner-${index}`, step.appendSession);
    }
    rewindTo014(db, pre);
    open(db);
    for (const [index, testCase] of OWNER_COLUMN_CASES.entries()) {
      const row = owner(db, `sqlite-owner-${index}`);
      const wroteEntries = testCase.steps.some((step) => "append" in step || "appendMany" in step);
      assert.deepEqual(row, { tenant_id: testCase.tenant, account_id: null, user_id: wroteEntries ? "U" : null }, testCase.name);
    }
  });

  it("a non-string stamp counts as missing", async () => {
    const db = new Database(":memory:");
    const persistence = open(db);
    await persistence.append({ ...entry("N", 0), metadata: { tenantId: "tenantA" } });
    await persistence.append({ ...entry("N", 1), metadata: { tenantId: 7 } as unknown as Record<string, string> });
    rewindTo014(db, new Map());
    open(db);
    assert.equal(owner(db, "N").tenant_id, null);
  });
});
