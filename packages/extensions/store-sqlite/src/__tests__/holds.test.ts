import { Database } from "bun:sqlite";
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  checkpointResourceId,
  eventHoldKeys,
  heldSessionsSql,
  notHeldSql,
  runFeedbackDeleteSql,
  sqliteDialect,
} from "@arnilo/prism-extensions/store-codecs";
import { HOLD_CASES } from "../../../store-codecs/src/__tests__/retention-hold-cases.js";
import { createSqliteCheckpointStore } from "../index.js";
import { SQLITE_TABLES } from "../store-context.js";
import { withGovernedStore } from "./governed-store.js";

describe("sqlite legal holds in every delete path", () => {
  for (const [name, run] of HOLD_CASES) it(name, () => withGovernedStore(run));

  it("hold_lookup_uses_resource_index", () =>
    withGovernedStore(async ({ db }) => {
      const plan = (sql: string) =>
        (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
          .map((row) => row.detail)
          .filter((detail) => /\bh\b/.test(detail));
      const holds = SQLITE_TABLES.holds;
      for (const [sql, lookups] of [
        [heldSessionsSql(sqliteDialect, SQLITE_TABLES, "?1"), 12],
        [heldSessionsSql(sqliteDialect, SQLITE_TABLES), 12],
        [
          `DELETE FROM prism_checkpoints WHERE namespace = ?1 AND key = ?2 AND ${notHeldSql(sqliteDialect, holds, [["checkpoint", "?3"]])}`,
          1,
        ],
        [`SELECT id FROM prism_agent_events e WHERE ${notHeldSql(sqliteDialect, holds, eventHoldKeys("e."))}`, 3],
        [runFeedbackDeleteSql(sqliteDialect, SQLITE_TABLES), 3],
      ] as const) {
        const details = plan(sql);
        assert.equal(details.length, lookups, `${sql}\n${details.join("\n")}`);
        for (const detail of details) assert.match(detail, /^SEARCH h USING (COVERING )?INDEX prism_legal_holds_resource_idx/);
      }
    }));

  it("the rows a held session set reads are found by key, never by a scan", () =>
    withGovernedStore(async ({ db }) => {
      const details = (db.prepare(`EXPLAIN QUERY PLAN ${heldSessionsSql(sqliteDialect, SQLITE_TABLES)}`).all() as { detail: string }[]).map(
        (row) => row.detail,
      );
      assert.deepEqual(
        details.filter((detail) => detail.startsWith("SCAN")),
        [],
      );
    }));

  it("a standalone checkpoint store has no hold table and still deletes", async () => {
    const db = new Database(":memory:");
    try {
      const checkpoints = createSqliteCheckpointStore(db);
      await checkpoints.saveCheckpoint({ namespace: "n", key: "k", version: 1, value: 1 });
      assert.equal(checkpointResourceId({ namespace: "n", key: "k" }), '["n","k"]');
      assert.equal(await checkpoints.deleteCheckpoint({ namespace: "n", key: "k" }), true);
    } finally {
      db.close();
    }
  });
});
