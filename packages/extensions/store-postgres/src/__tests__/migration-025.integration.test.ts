import { afterAll as after, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { buildRollback025Ddl } from "../ddl.js";
import { qualifyTable } from "../identifiers.js";
import { createPostgresPersistence } from "../persistence.js";

// The stored tool results (025).

const url = process.env.PRISM_TEST_POSTGRES_URL;
const describeLive = url ? describe : describe.skip;
const entry = (sessionId: string) => ({ id: `${sessionId}-e`, sessionId, timestamp: "2026-01-01T00:00:00.000Z", kind: "label" as const });
const result = (sessionId: string, digit = "a") => ({
  ref: `prism-result:${digit.repeat(32)}`,
  sessionId,
  toolCallId: "call",
  body: '"big"',
});

describeLive("PostgreSQL migration 025", () => {
  const pools: Pool[] = [];
  const schemas: string[] = [];
  after(async () => {
    for (const schema of schemas) await pools[0]?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    for (const pool of pools) await pool.end();
  });
  function setup() {
    const pool = new Pool({ connectionString: url, max: 4 });
    pools.push(pool);
    const schema = `prism_t_${randomUUID().replaceAll("-", "")}`;
    schemas.push(schema);
    const count = async () =>
      Number((await pool.query(`SELECT count(*) AS n FROM ${qualifyTable(schema, "prism_tool_results")}`)).rows[0].n);
    return { pool, schema, count, open: () => createPostgresPersistence({ pool, schema }) };
  }

  it("rolls_back_to_schema_24_and_reapplies_with_the_sessions_kept (postgres)", async () => {
    const { pool, schema, open, count } = setup();
    const store = await open();
    await store.append(entry("s"));
    await store.putToolResult?.(result("s"));
    await pool.query(buildRollback025Ddl(schema));
    assert.equal((await pool.query("SELECT to_regclass($1) AS t", [`${schema}.prism_tool_results`])).rows[0].t, null);
    const again = await open();
    assert.equal((await again.list("s")).length, 1);
    assert.equal(await again.readToolResult?.(result("s")), undefined);
    await again.putToolResult?.(result("s"));
    // The step can run again over its own table.
    await pool.query(`DELETE FROM ${qualifyTable(schema, "prism_migrations")} WHERE name = '025_tool_results'`);
    await open();
    assert.equal(await count(), 1);
  });

  it("a_put_beside_a_session_delete_leaves_no_row (postgres)", async () => {
    const { pool, schema, open, count } = setup();
    const store = await open();
    await store.append(entry("s"));
    await store.putToolResult?.(result("s"));
    const client = await pool.connect();
    try {
      // The delete of another process, open: the put waits for its row lock, and then finds no session.
      await client.query("BEGIN");
      await client.query(`SELECT 1 FROM ${qualifyTable(schema, "prism_sessions")} WHERE id = 's' FOR UPDATE`);
      let settled = false;
      const put = Promise.resolve(store.putToolResult?.(result("s", "b")))
        .then(
          () => "stored",
          () => "refused",
        )
        .finally(() => {
          settled = true;
        });
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(settled, false, "the put waits for the delete");
      await client.query(`DELETE FROM ${qualifyTable(schema, "prism_session_entries")} WHERE session_id = 's'`);
      await client.query(`DELETE FROM ${qualifyTable(schema, "prism_sessions")} WHERE id = 's'`);
      await client.query("COMMIT");
      assert.equal(await put, "refused");
    } finally {
      client.release();
    }
    assert.equal(await count(), 0);
  });
});
