import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type RetentionArchive, retentionCutoff, sessionPageSql, sqliteDialect, sqlParams } from "@arnilo/prism-extensions/store-codecs";
import { SWEEP_CASES } from "../../../store-codecs/src/__tests__/retention-sweep-cases.js";
import { SQLITE_TABLES } from "../store-context.js";
import { withGovernedStore } from "./governed-store.js";

describe("sqlite retention sweep", () => {
  for (const [name, run] of SWEEP_CASES) {
    const archives: Record<string, RetentionArchive> = {};
    it(name, () => withGovernedStore((harness) => run({ ...harness, archives }), { archives }));
  }

  it("each sweep page starts from an index and sorts nothing", () =>
    withGovernedStore(async ({ db }) => {
      const params = sqlParams(sqliteDialect);
      const at = params.bind(retentionCutoff(1, Date.now()));
      for (const [clauses, order, index] of [
        [[`s.retention_policy_id = 'p'`, `s.updated_at <= ${at}`], "updated_at", "prism_sessions_retention_policy_idx"],
        [[`s.expires_at <= ${at} AND s.expires_at LIKE '____-__-__T__:__:__.___Z'`], "expires_at", "prism_sessions_expires_idx"],
      ] as const) {
        const plan = (
          db.prepare(`EXPLAIN QUERY PLAN ${sessionPageSql(SQLITE_TABLES, clauses, order, "10")}`).all() as { detail: string }[]
        ).map((row) => row.detail);
        assert.ok(
          plan.some((detail) => detail.includes(index)),
          plan.join("\n"),
        );
        assert.ok(!plan.some((detail) => /^SCAN prism_/.test(detail)), plan.join("\n"));
      }
    }));
});
