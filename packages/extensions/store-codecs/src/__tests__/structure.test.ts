// Plan 261 Task 16: the SQL stores are compositions of small modules; the migration runners dispatch by step name.
import { Database } from "bun:sqlite";
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PoolClient } from "pg";
import { runPostgresMigrationStep } from "../../../store-postgres/src/migrations.js";
import { runSqliteMigrationStep } from "../../../store-sqlite/src/migrations.js";
import { createPersistenceMigrationContract } from "../persistence-schema.js";

const EXTENSIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
/**
 * Not part of the store module split: the DDL text of each store, the schema model both stores are checked against,
 * and the Postgres event source (plan 261 Tasks 8–9). They are data or a separate subsystem.
 */
const EXEMPT = new Set([
  "store-sqlite/src/ddl.ts",
  "store-postgres/src/ddl.ts",
  "store-postgres/src/event-source.ts",
  "store-codecs/src/persistence-schema.ts",
]);
const MAX_MODULE_LINES = 500;

describe("SQL store structure (plan 261 Task 16)", () => {
  it("store_modules_stay_under_500_lines", () => {
    const over: string[] = [];
    for (const dir of ["store-sqlite/src", "store-postgres/src", "store-codecs/src"]) {
      for (const file of readdirSync(join(EXTENSIONS, dir))) {
        const path = `${dir}/${file}`;
        if (!file.endsWith(".ts") || EXEMPT.has(path)) continue;
        const lines = readFileSync(join(EXTENSIONS, path), "utf8").split("\n").length;
        if (lines > MAX_MODULE_LINES) over.push(`${path}: ${lines}`);
      }
    }
    assert.deepEqual(over, []);
  });

  it("each store's persistence.ts stays a thin composition (under 400 lines)", () => {
    for (const store of ["store-sqlite", "store-postgres"]) {
      const lines = readFileSync(join(EXTENSIONS, store, "src", "persistence.ts"), "utf8").split("\n").length;
      assert.ok(lines < 400, `${store}/src/persistence.ts has ${lines} lines`);
    }
  });

  it("lease, checkpoint and lifecycle stores are wrappers over the shared implementation", () => {
    for (const [file, shared] of [
      ["leases.ts", "createSqlLeaseStore"],
      ["checkpoints.ts", "createSqlCheckpointStore"],
      ["lifecycle.ts", "createSqlLifecycleStore"],
    ]) {
      for (const store of ["store-sqlite", "store-postgres"]) {
        const text = readFileSync(join(EXTENSIONS, store, "src", file), "utf8");
        assert.ok(text.includes(shared), `${store}/src/${file} builds on ${shared}`);
        assert.doesNotMatch(text, /\b(INSERT|UPDATE|DELETE FROM)\b/, `${store}/src/${file} holds no statement of its own`);
      }
    }
  });

  it("unknown_migration_step_still_throws", async () => {
    const db = new Database(":memory:");
    try {
      assert.throws(() => runSqliteMigrationStep(db, "999_not_a_step"), /Unknown migration step: 999_not_a_step/);
      assert.throws(() => runSqliteMigrationStep(db, "toString"), /Unknown migration step: toString/);
    } finally {
      db.close();
    }
    const client = {
      query: async () => {
        throw new Error("an unknown step must not reach the database");
      },
    } as unknown as PoolClient;
    await assert.rejects(runPostgresMigrationStep(client, "prism", "999_not_a_step"), /Unknown migration step: 999_not_a_step/);
    await assert.rejects(runPostgresMigrationStep(client, "prism", "constructor"), /Unknown migration step: constructor/);
  });

  it("every contract step has a runner in both stores", async () => {
    const names = createPersistenceMigrationContract().steps.map((step) => step.name);
    // Every SQLite step, in contract order, applies to an empty database (013 is a SQLite no-op).
    const db = new Database(":memory:");
    try {
      for (const name of names) runSqliteMigrationStep(db, name);
    } finally {
      db.close();
    }
    const seen: string[] = [];
    const client = { query: async (sql: string) => seen.push(sql) } as unknown as PoolClient;
    for (const name of names.filter((step) => step !== "017_drop_unwritten_tables")) {
      await runPostgresMigrationStep(client, "prism", name);
    }
    // 018 is a Postgres no-op; every other step sends its DDL.
    assert.equal(seen.length, names.length - 2);
  });
});
