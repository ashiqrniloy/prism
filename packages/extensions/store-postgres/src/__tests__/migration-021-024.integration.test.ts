import { afterAll as after, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AgentEventRecord } from "@arnilo/prism";
import { createPersistenceMigrationContract } from "@arnilo/prism-extensions/store-codecs";
import { Pool } from "pg";
import { buildRollback022Ddl, buildRollback023Ddl, buildRollback024Ddl, buildRollback025Ddl } from "../ddl.js";
import { qualifyTable } from "../identifiers.js";
import { runPostgresMigrationStep } from "../migrations.js";
import { createPostgresPersistence } from "../persistence.js";
import { rewindToSchema20 } from "./rewind.js";

// Plan 272: the schema of the policy ledger (021), hold expiry (022), data keys (023) and the event position (024).

const postgresUrl = process.env.PRISM_TEST_POSTGRES_URL;
const describeIntegration = postgresUrl ? describe : describe.skip;
const T = "2026-01-01T00:00:00.000Z";

describeIntegration("PostgreSQL migrations 021-024 (plan 272)", () => {
  const pools: Pool[] = [];
  after(async () => {
    for (const pool of pools.splice(0)) await pool.end();
  });

  function setup() {
    const pool = new Pool({ connectionString: postgresUrl, max: 4 });
    pools.push(pool);
    const schema = `prism_t_${randomUUID().replaceAll("-", "")}`;
    const t = (table: string) => qualifyTable(schema, table);
    const rows = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows as Record<string, unknown>[];
    return {
      pool,
      schema,
      t,
      rows,
      open: () => createPostgresPersistence({ pool, schema }),
      steps: async () => (await rows(`SELECT name FROM ${t("prism_migrations")} ORDER BY version::int`)).map((row) => row.name),
      objects: async (...names: string[]) =>
        (
          await rows(
            "SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND relname = ANY($2) ORDER BY relname",
            [schema, names],
          )
        ).map((row) => row.relname),
      positions: async () =>
        (await rows(`SELECT id, position FROM ${t("prism_agent_events")} ORDER BY position`)).map((row) => [row.id, Number(row.position)]),
    };
  }

  const event = (id: string, runId: string): AgentEventRecord =>
    ({
      id,
      sessionId: "s",
      runId,
      tenantId: "acme",
      type: "run.started",
      timestamp: T,
      event: { type: "run.started", sessionId: "s", runId },
      redacted: true,
    }) as AgentEventRecord;

  it("ledger_migration_creates_and_rolls_back (postgres)", async () => {
    const { pool, schema, t, open, steps, objects, rows } = setup();
    await open();
    const insert = (id: string, tenant: string, sequence: number) =>
      pool.query(
        `INSERT INTO ${t("prism_policy_decisions")} (id, tenant_id, sequence, digest, policy_id, policy_version, outcome, created_at, record)
         VALUES ($1, $2, $3, 'd', 'p', '1', 'allow', $4, '{}')`,
        [id, tenant, sequence, T],
      );
    await insert("a", "acme", 1);
    await insert("B", "acme", 2);
    await insert("c", "other", 1);
    await assert.rejects(insert("d", "acme", 1), { code: "23505", constraint: "prism_policy_decisions_tenant_id_sequence_key" });
    await assert.rejects(insert("a", "acme", 3), { code: "23505", constraint: "prism_policy_decisions_pkey" });
    // Byte order, whatever the database collation: "B" sorts before "a".
    assert.deepEqual(
      (await rows(`SELECT id FROM ${t("prism_policy_decisions")} WHERE tenant_id = 'acme' ORDER BY created_at, id`)).map((row) => row.id),
      ["B", "a"],
    );
    await rewindToSchema20(pool, schema);
    assert.deepEqual(await objects("prism_policy_decisions", "prism_policy_decisions_tenant_created_idx"), []);
    assert.equal((await steps()).at(-1), "020_session_suspended_marker");
    await open();
    assert.deepEqual(await rows(`SELECT id FROM ${t("prism_policy_decisions")}`), []);
  });

  it("hold_expiry_migration_keeps_holds_through_rollback_and_reapply (postgres)", async () => {
    const { pool, schema, t, open, steps, objects, rows } = setup();
    await open();
    await pool.query(
      `INSERT INTO ${t("prism_legal_holds")} (id, resource_kind, resource_id, reason, created_at, expires_at) VALUES ('h', 'session', 's', 'r', $1, $1)`,
      [T],
    );
    await pool.query(buildRollback025Ddl(schema));
    await pool.query(buildRollback024Ddl(schema));
    await pool.query(buildRollback023Ddl(schema));
    await pool.query(buildRollback022Ddl(schema));
    assert.equal((await steps()).at(-1), "021_policy_decisions");
    assert.deepEqual(await objects("prism_sessions_retention_policy_idx", "prism_session_entries_run_idx"), []);
    assert.equal("expires_at" in ((await rows(`SELECT * FROM ${t("prism_legal_holds")}`))[0] ?? {}), false);
    await open();
    assert.deepEqual(await rows(`SELECT id, expires_at FROM ${t("prism_legal_holds")}`), [{ id: "h", expires_at: null }]);
    assert.deepEqual(await objects("prism_sessions_retention_policy_idx"), ["prism_sessions_retention_policy_idx"]);
  });

  it("old_session_expiries_become_canonical_and_none_ends_early (postgres)", async () => {
    const { pool, schema, t, open, rows } = setup();
    await open();
    for (const rollback of [buildRollback025Ddl, buildRollback024Ddl, buildRollback023Ddl, buildRollback022Ddl]) {
      await pool.query(rollback(schema));
    }
    const offset = `${new Date(Date.now() - 5 * 3_600_000).toISOString().slice(0, 19)}-08:00`;
    const old = {
      offset,
      short: "2030-01-01T00:00:00Z",
      canonical: "2030-01-01T00:00:00.000Z",
      "no-zone": "2030-01-01 12:30",
      date: "2030-01-01",
      beyond: "9999-12-31T23:59:59-05:00",
      "no-day": "2030-02-31",
      text: "soon",
      now: "now",
      empty: "",
    };
    for (const [id, expiresAt] of Object.entries(old)) {
      await pool.query(`INSERT INTO ${t("prism_sessions")} (id, created_at, updated_at, expires_at) VALUES ($1, $2, $2, $3)`, [
        id,
        T,
        expiresAt,
      ]);
    }
    const far = new Pool({ connectionString: postgresUrl, options: "-c TimeZone=Asia/Tokyo" });
    pools.push(far);
    await createPostgresPersistence({ pool: far, schema });
    const stored = await rows(`SELECT id, expires_at FROM ${t("prism_sessions")}`);
    assert.deepEqual(Object.fromEntries(stored.map((row) => [row.id, row.expires_at])), {
      offset: new Date(offset).toISOString(),
      short: "2030-01-01T00:00:00.000Z",
      canonical: "2030-01-01T00:00:00.000Z",
      "no-zone": "2030-01-01T12:30:00.000Z",
      date: "2030-01-01T00:00:00.000Z",
      // Not storable as a time that sorts: such a session does not expire.
      beyond: null,
      "no-day": null,
      text: null,
      now: null,
      empty: null,
    });
  });

  it("data_key_migration_allows_one_active_key_per_tenant_and_rollback_keeps_the_keys (postgres)", async () => {
    const { pool, schema, t, open, objects, rows } = setup();
    await open();
    const insert = (id: string, tenant: string | null, retired: string | null = null, destroyed: string | null = null) =>
      pool.query(
        `INSERT INTO ${t("prism_data_keys")} (key_id, tenant_id, wrapped_dek, created_at, retired_at, destroyed_at) VALUES ($1, $2, 'w', $3, $4, $5)`,
        [id, tenant, T, retired, destroyed],
      );
    await insert("k1", "acme");
    await insert("k2", null);
    await insert("k3", "acme", T);
    await insert("k4", "acme", null, T);
    const taken = { code: "23505", constraint: "prism_data_keys_active_tenant_uidx" };
    await assert.rejects(insert("k5", "acme"), taken);
    await assert.rejects(insert("k6", null), taken, "the unscoped rows also share one active key");
    const before = await rows(`SELECT * FROM ${t("prism_data_keys")} ORDER BY key_id`);
    for (let round = 0; round < 2; round++) {
      await pool.query(buildRollback025Ddl(schema));
      await pool.query(buildRollback024Ddl(schema));
      await pool.query(buildRollback023Ddl(schema));
      assert.deepEqual(await objects("prism_data_keys", "prism_data_keys_backup"), ["prism_data_keys_backup"]);
      assert.deepEqual(await rows(`SELECT * FROM ${t("prism_data_keys_backup")} ORDER BY key_id`), before);
      await open();
      assert.deepEqual(await objects("prism_data_keys", "prism_data_keys_active_tenant_uidx", "prism_data_keys_backup"), [
        "prism_data_keys",
        "prism_data_keys_active_tenant_uidx",
      ]);
      assert.deepEqual(await rows(`SELECT * FROM ${t("prism_data_keys")} ORDER BY key_id`), before);
    }
  });

  it("schema_20_database_with_rows_upgrades_and_backfills_event_positions (postgres)", async () => {
    const { pool, schema, t, open, positions, rows, steps } = setup();
    // As a schema-20 store left it: steps 001-020 and their history rows only, never a newer step.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const step of createPersistenceMigrationContract().steps.slice(0, 20)) {
        await runPostgresMigrationStep(client, schema, step.name);
        await client.query(`INSERT INTO ${t("prism_migrations")} (id, name, version, applied_at, checksum) VALUES ($1, $1, $2, $3, $4)`, [
          step.name,
          String(step.version),
          new Date(Date.parse(T) + step.version).toISOString(),
          step.checksum,
        ]);
      }
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    await pool.query(`INSERT INTO ${t("prism_sessions")} (id, created_at, updated_at) VALUES ('s1', $1, $1), ('s2', $1, $1)`, [T]);
    // Written out of order: the backfill sorts by timestamp, session, run, sequence and id.
    for (const [id, session, run, sequence, at] of [
      ["e5", "s1", "r1", 1, "2026-01-01T00:00:09.000Z"],
      ["e4", "s2", "r3", 1, "2026-01-01T00:00:01.000Z"],
      ["e3", "s1", "r2", 2, "2026-01-01T00:00:01.000Z"],
      ["e2", "s1", "r2", 1, "2026-01-01T00:00:01.000Z"],
      ["e1", "s1", null, 1, "2026-01-01T00:00:01.000Z"],
    ]) {
      await pool.query(
        `INSERT INTO ${t("prism_agent_events")} (id, session_id, run_id, sequence, type, timestamp, event, redacted, tenant_id)
         VALUES ($1, $2, $3, $4, 'x', $5, '{}', true, 'acme')`,
        [id, session, run, sequence, at],
      );
    }
    const before = await rows(`SELECT * FROM ${t("prism_agent_events")} ORDER BY id`);
    const store = await open();
    assert.equal((await steps()).length, 25);
    assert.deepEqual(
      (await rows(`SELECT * FROM ${t("prism_agent_events")} ORDER BY id`)).map(({ position: _position, ...row }) => row),
      before,
      "the other columns are unchanged",
    );
    const backfilled = [
      ["e1", 1],
      ["e2", 2],
      ["e3", 3],
      ["e4", 4],
      ["e5", 5],
    ];
    assert.deepEqual(await positions(), backfilled);
    await store.appendEvent(event("e6", "new-run"));
    assert.deepEqual((await positions()).at(-1), ["e6", 6]);
    // Running 024 again with the identity attached keeps every number.
    await pool.query(`DELETE FROM ${t("prism_migrations")} WHERE name IN ('024_event_position', '025_tool_results')`);
    await open();
    assert.deepEqual(await positions(), [...backfilled, ["e6", 6]]);
  });

  it("event_positions_rise_across_runs_on_both_append_paths (postgres)", async () => {
    const { pool, schema, t, open, positions, rows } = setup();
    const store = await open();
    await store.appendEvent(event("a", "r1"));
    await store.events.append(event("b", "r2"));
    await store.appendEvent(event("c", "r1"));
    assert.deepEqual(await positions(), [
      ["a", 1],
      ["b", 2],
      ["c", 3],
    ]);
    await pool.query(`DELETE FROM ${t("prism_agent_events")} WHERE id = 'c'`);
    await store.events.append(event("d", "r3"));
    assert.deepEqual((await positions()).at(-1), ["d", 4], "a deleted event's position is not reused");
    const client = await pool.connect();
    try {
      await client.query("BEGIN; SET LOCAL enable_seqscan = off");
      const plan = await client.query(
        `EXPLAIN SELECT id FROM ${t("prism_agent_events")} WHERE tenant_id = 'acme' AND redacted AND position > 1 ORDER BY position LIMIT 10`,
      );
      assert.match(plan.rows.map((row) => row["QUERY PLAN"]).join("\n"), /Index Scan using prism_agent_events_tenant_position_idx/);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    // The whole way back to schema 20 and up again keeps the events and numbers them without gaps.
    await rewindToSchema20(pool, schema);
    assert.equal("position" in ((await rows(`SELECT * FROM ${t("prism_agent_events")}`))[0] ?? {}), false);
    await (await open()).appendEvent(event("e", "r4"));
    assert.deepEqual(await positions(), [
      ["a", 1],
      ["b", 2],
      ["d", 3],
      ["e", 4],
    ]);
  });
});
