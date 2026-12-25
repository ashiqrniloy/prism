import { Database } from "bun:sqlite";
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEventRecord } from "@arnilo/prism";
import { createPersistenceMigrationContract } from "@arnilo/prism-extensions/store-codecs";
import { ROLLBACK_022_LEGAL_HOLD_EXPIRY, ROLLBACK_023_DATA_KEYS, ROLLBACK_024_EVENT_POSITION, ROLLBACK_025_TOOL_RESULTS } from "../ddl.js";
import { runSqliteMigrationStep } from "../migrations.js";
import { createSqlitePersistence } from "../persistence.js";
import { rewindToSchema20 } from "./rewind.js";

// Plan 272: the schema of the policy ledger (021), hold expiry (022), data keys (023) and the event position (024).

const T = "2026-01-01T00:00:00.000Z";
const open = (db: Database) => createSqlitePersistence({ filename: ":memory:", database: db });
const all = (db: Database, sql: string, ...params: string[]) => db.prepare(sql).all(...params) as Record<string, unknown>[];
/** Finalized at once: an open EXPLAIN statement keeps its table locked, and a rollback then cannot drop anything. */
function plan(db: Database, sql: string, ...params: (string | number)[]): string {
  const statement = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
  const rows = statement.all(...params) as { detail: string }[];
  statement.finalize();
  return rows.map((row) => row.detail).join("\n");
}
const objects = (db: Database, ...names: string[]) =>
  all(db, `SELECT name FROM sqlite_master WHERE name IN (${names.map(() => "?").join(", ")}) ORDER BY name`, ...names).map(
    (row) => row.name,
  );
const steps = (db: Database) => all(db, "SELECT name FROM prism_migrations ORDER BY CAST(version AS INTEGER)").map((row) => row.name);

/** A database as a schema-20 store left it: steps 001–020 and their history rows only, never a newer step. */
function schema20(): Database {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  const insert = (step: { name: string; version: number; checksum: string }) =>
    db
      .prepare("INSERT INTO prism_migrations (id, name, version, applied_at, checksum) VALUES (?, ?, ?, ?, ?)")
      .run(step.name, step.name, String(step.version), new Date(Date.parse(T) + step.version).toISOString(), step.checksum);
  for (const step of createPersistenceMigrationContract().steps.slice(0, 20)) {
    runSqliteMigrationStep(db, step.name);
    insert(step);
  }
  return db;
}

function insertOldEvent(db: Database, id: string, session: string, run: string | null, sequence: number, timestamp: string): void {
  db.prepare("INSERT OR IGNORE INTO prism_sessions (id, created_at, updated_at) VALUES (?, ?, ?)").run(session, T, T);
  db.prepare(
    "INSERT INTO prism_agent_events (id, session_id, run_id, sequence, type, timestamp, event, redacted, tenant_id) VALUES (?, ?, ?, ?, 'x', ?, '{}', 1, 'acme')",
  ).run(id, session, run, sequence, timestamp);
}

const event = (id: string, runId: string, tenantId = "acme"): AgentEventRecord =>
  ({
    id,
    sessionId: "s",
    runId,
    tenantId,
    type: "run.started",
    timestamp: T,
    event: { type: "run.started", sessionId: "s", runId },
    redacted: true,
  }) as AgentEventRecord;
const positions = (db: Database) =>
  all(db, "SELECT id, position FROM prism_agent_events ORDER BY position").map((row) => [row.id, row.position]);

describe("SQLite migrations 021-024 (plan 272)", () => {
  it("ledger_migration_creates_and_rolls_back", () => {
    const db = new Database(":memory:");
    try {
      open(db);
      const insert = db.prepare(
        `INSERT INTO prism_policy_decisions (id, tenant_id, sequence, digest, policy_id, policy_version, outcome, created_at, record)
         VALUES (?, ?, ?, 'd', 'p', '1', 'allow', ?, '{}')`,
      );
      insert.run("a", "acme", 1, T);
      insert.run("b", "other", 1, T);
      assert.throws(() => insert.run("c", "acme", 1, T), /UNIQUE constraint failed: .*tenant_id, .*sequence/);
      assert.throws(() => insert.run("a", "acme", 2, T), /UNIQUE constraint failed: prism_policy_decisions\.id/);
      assert.match(
        plan(db, "SELECT record FROM prism_policy_decisions WHERE tenant_id = ? ORDER BY created_at, id", "acme"),
        /^SEARCH prism_policy_decisions USING INDEX prism_policy_decisions_tenant_created_idx \(tenant_id=\?\)$/,
      );
      rewindToSchema20(db);
      assert.deepEqual(objects(db, "prism_policy_decisions", "prism_policy_decisions_tenant_created_idx"), []);
      assert.equal(steps(db).at(-1), "020_session_suspended_marker");
      open(db);
      assert.deepEqual(all(db, "SELECT id FROM prism_policy_decisions"), []);
    } finally {
      db.close();
    }
  });

  it("hold_expiry_migration_keeps_holds_through_rollback_and_reapply", () => {
    const db = new Database(":memory:");
    try {
      open(db);
      db.exec(
        `INSERT INTO prism_legal_holds (id, resource_kind, resource_id, reason, created_at, expires_at) VALUES ('h', 'session', 's', 'r', '${T}', '${T}')`,
      );
      assert.match(
        plan(
          db,
          "SELECT id FROM prism_sessions WHERE retention_policy_id = ? AND updated_at <= ? ORDER BY updated_at, id LIMIT 10",
          "p",
          T,
        ),
        /^SEARCH prism_sessions USING .*INDEX prism_sessions_retention_policy_idx \(retention_policy_id=\? AND updated_at<\?\)$/,
      );
      db.exec(ROLLBACK_025_TOOL_RESULTS);
      db.exec(ROLLBACK_024_EVENT_POSITION);
      db.exec(ROLLBACK_023_DATA_KEYS);
      db.exec(ROLLBACK_022_LEGAL_HOLD_EXPIRY);
      assert.equal(steps(db).at(-1), "021_policy_decisions");
      assert.deepEqual(objects(db, "prism_sessions_retention_policy_idx"), []);
      assert.equal("expires_at" in (all(db, "SELECT * FROM prism_legal_holds")[0] ?? {}), false);
      open(db);
      assert.deepEqual(all(db, "SELECT id, expires_at FROM prism_legal_holds"), [{ id: "h", expires_at: null }]);
    } finally {
      db.close();
    }
  });

  it("data_key_migration_allows_one_active_key_per_tenant", () => {
    const db = new Database(":memory:");
    try {
      open(db);
      const insert = db.prepare(
        "INSERT INTO prism_data_keys (key_id, tenant_id, wrapped_dek, created_at, retired_at, destroyed_at) VALUES (?, ?, 'w', ?, ?, ?)",
      );
      insert.run("k1", "acme", T, null, null);
      insert.run("k2", null, T, null, null);
      insert.run("k3", "acme", T, T, null);
      insert.run("k4", "acme", T, null, T);
      assert.throws(() => insert.run("k5", "acme", T, null, null), /UNIQUE constraint failed/);
      assert.throws(() => insert.run("k6", null, T, null, null), /UNIQUE constraint failed/, "the unscoped rows also share one active key");
    } finally {
      db.close();
    }
  });

  it("data_key_rollback_keeps_the_keys_and_reapply_restores_them", () => {
    const db = new Database(":memory:");
    try {
      open(db);
      db.exec(`INSERT INTO prism_data_keys (key_id, tenant_id, wrapped_dek, created_at) VALUES ('k1', 'acme', 'wrapped', '${T}')`);
      const before = all(db, "SELECT * FROM prism_data_keys");
      for (let round = 0; round < 2; round++) {
        db.exec(ROLLBACK_025_TOOL_RESULTS);
        db.exec(ROLLBACK_024_EVENT_POSITION);
        db.exec(ROLLBACK_023_DATA_KEYS);
        assert.deepEqual(objects(db, "prism_data_keys", "prism_data_keys_backup"), ["prism_data_keys_backup"]);
        assert.deepEqual(all(db, "SELECT * FROM prism_data_keys_backup"), before);
        open(db);
        assert.deepEqual(objects(db, "prism_data_keys", "prism_data_keys_active_tenant_uidx", "prism_data_keys_backup"), [
          "prism_data_keys",
          "prism_data_keys_active_tenant_uidx",
        ]);
        assert.deepEqual(all(db, "SELECT * FROM prism_data_keys"), before);
      }
    } finally {
      db.close();
    }
  });

  it("schema_20_database_with_rows_upgrades_and_backfills_event_positions", () => {
    const db = schema20();
    try {
      // Written out of order: the backfill sorts by timestamp, session, run, sequence and id.
      insertOldEvent(db, "e5", "s1", "r1", 1, "2026-01-01T00:00:09.000Z");
      insertOldEvent(db, "e4", "s2", "r3", 1, "2026-01-01T00:00:01.000Z");
      insertOldEvent(db, "e3", "s1", "r2", 2, "2026-01-01T00:00:01.000Z");
      insertOldEvent(db, "e2", "s1", "r2", 1, "2026-01-01T00:00:01.000Z");
      insertOldEvent(db, "e1", "s1", null, 1, "2026-01-01T00:00:01.000Z");
      db.exec(
        `INSERT INTO prism_legal_holds (id, resource_kind, resource_id, reason, created_at) VALUES ('h', 'session', 's1', 'r', '${T}')`,
      );
      const before = all(db, "SELECT * FROM prism_agent_events ORDER BY id");
      const history = all(db, "SELECT * FROM prism_migrations ORDER BY applied_at");

      const store = open(db);
      assert.deepEqual(all(db, "SELECT * FROM prism_migrations ORDER BY applied_at").slice(0, 20), history);
      assert.equal(steps(db).length, 25);
      assert.deepEqual(
        all(db, "SELECT * FROM prism_agent_events ORDER BY id").map(({ position: _position, ...row }) => row),
        before,
        "the other columns are unchanged",
      );
      assert.deepEqual(positions(db), [
        ["e1", 1],
        ["e2", 2],
        ["e3", 3],
        ["e4", 4],
        ["e5", 5],
      ]);
      assert.deepEqual(all(db, "SELECT id, expires_at FROM prism_legal_holds"), [{ id: "h", expires_at: null }]);
      store.appendEvent(event("e6", "new-run"));
      assert.deepEqual(positions(db).at(-1), ["e6", 6]);
    } finally {
      db.close();
    }
  });

  it("old_session_expiries_become_canonical_and_none_ends_early", () => {
    const db = schema20();
    try {
      const at = Date.now();
      const offset = `${new Date(at - 5 * 3_600_000).toISOString().slice(0, 19)}-08:00`;
      const old = {
        offset,
        "offset-no-colon": "2030-01-01T00:00:00-0800",
        "offset-hours": "2030-01-01 00:00:00.5+15",
        "lower-case": "2030-01-01t00:00:00z",
        "no-month": "2030-13-01T00:00:00Z",
        short: "2030-01-01T00:00:00Z",
        canonical: "2030-01-01T00:00:00.000Z",
        "no-zone": "2030-01-01 12:30",
        date: "2030-01-01",
        beyond: "9999-12-31T23:59:59-05:00",
        text: "soon",
        now: "now",
        empty: "",
      };
      for (const [id, expiresAt] of Object.entries(old)) {
        db.prepare("INSERT INTO prism_sessions (id, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?)").run(id, T, T, expiresAt);
      }
      open(db);
      assert.deepEqual(Object.fromEntries(all(db, "SELECT id, expires_at FROM prism_sessions").map((row) => [row.id, row.expires_at])), {
        offset: new Date(offset).toISOString(),
        "offset-no-colon": "2030-01-01T08:00:00.000Z",
        "offset-hours": "2029-12-31T09:00:00.500Z",
        "lower-case": "2030-01-01T00:00:00.000Z",
        "no-month": null,
        short: "2030-01-01T00:00:00.000Z",
        canonical: "2030-01-01T00:00:00.000Z",
        "no-zone": "2030-01-01T12:30:00.000Z",
        date: "2030-01-01T00:00:00.000Z",
        // Not storable as a time that sorts: such a session does not expire.
        beyond: null,
        text: null,
        now: null,
        empty: null,
      });
    } finally {
      db.close();
    }
  });

  it("an_event_from_a_store_older_than_024_gets_a_position", async () => {
    const db = new Database(":memory:");
    try {
      const store = open(db);
      store.appendEvent(event("new1", "r1"));
      // The insert of a schema-23 store that still has the file open: it does not know the column.
      insertOldEvent(db, "old", "s2", "r2", 1, T);
      store.appendEvent(event("new2", "r1"));
      assert.deepEqual(positions(db), [
        ["new1", 1],
        ["old", 2],
        ["new2", 3],
      ]);
      const seen: string[] = [];
      for await (const { record } of store.events.tail({ tenantId: "acme" })) if (seen.push(record.id) === 3) break;
      assert.deepEqual(seen, ["new1", "old", "new2"]);
      db.exec("DELETE FROM prism_agent_event_position");
      assert.throws(() => insertOldEvent(db, "lost", "s2", "r2", 2, T), /no counter row/);
    } finally {
      db.close();
    }
  });

  it("event_positions_rise_across_runs_and_are_never_reused", () => {
    const db = new Database(":memory:");
    try {
      const store = open(db);
      for (const [id, run] of [
        ["a", "r1"],
        ["b", "r2"],
        ["c", "r1"],
      ] as const) {
        store.appendEvent(event(id, run));
      }
      assert.deepEqual(positions(db), [
        ["a", 1],
        ["b", 2],
        ["c", 3],
      ]);
      // A failed insert rolls its bump back; a deleted newest row does not free its number (`rowid` would).
      assert.throws(() => store.appendEvent(event("a", "r3")), /UNIQUE constraint failed/);
      db.exec("DELETE FROM prism_agent_events WHERE id = 'c'");
      store.appendEvent(event("d", "r3"));
      assert.deepEqual(positions(db).at(-1), ["d", 4]);
      assert.match(
        plan(
          db,
          "SELECT id FROM prism_agent_events WHERE tenant_id = ? AND redacted = 1 AND position > ? ORDER BY position LIMIT 10",
          "acme",
          1,
        ),
        /^SEARCH prism_agent_events USING INDEX prism_agent_events_tenant_position_idx \(tenant_id=\? AND position>\?\)$/,
      );
      db.exec("DELETE FROM prism_agent_event_position");
      assert.throws(() => store.appendEvent(event("e", "r3")), /no counter row/);
      assert.equal(positions(db).length, 3, "an event without a position is not stored");
    } finally {
      db.close();
    }
  });

  it("two_connections_share_one_event_position_counter", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-position-"));
    const filename = join(dir, "store.sqlite");
    const first = createSqlitePersistence({ filename });
    const second = createSqlitePersistence({ filename });
    try {
      for (let i = 0; i < 10; i++) (i % 2 === 0 ? first : second).appendEvent(event(`e${i}`, `r${i % 3}`));
      const db = new Database(filename, { readonly: true });
      assert.deepEqual(
        positions(db),
        Array.from({ length: 10 }, (_, i) => [`e${i}`, i + 1]),
      );
      db.close();
    } finally {
      first.close();
      second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rollback_to_schema_20_matches_a_schema_20_database_and_reapplies", () => {
    const db = new Database(":memory:");
    const reference = schema20();
    const shape = (source: Database) =>
      all(source, "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'prism_data_keys%' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    try {
      const store = open(db);
      store.appendEvent(event("a", "r1"));
      const current = shape(db);
      rewindToSchema20(db);
      assert.deepEqual(shape(db), shape(reference));
      assert.deepEqual(
        all(db, "PRAGMA table_info(prism_agent_events)").map((row) => row.name),
        all(reference, "PRAGMA table_info(prism_agent_events)").map((row) => row.name),
      );
      open(db).appendEvent(event("b", "r2"));
      assert.deepEqual(shape(db), current);
      assert.deepEqual(positions(db), [
        ["a", 1],
        ["b", 2],
      ]);
    } finally {
      db.close();
      reference.close();
    }
  });
});
