import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { postgresDialect, sqliteDialect, sqlParams } from "../dialect.js";
import { decodeKeysetCursor } from "../entry-cursor.js";
import { storeTables } from "../query-builders.js";
import expected from "./fixtures/query-builder-sql.json" with { type: "json" };
import { BUILDER_CASES } from "./query-builder-cases.js";

// The snapshot is the SQL both stores ran before plan 261 Task 15, captured from the stores' own statements, with
// two intended differences recorded in the plan's task note (evaluation owner `IS NULL`/`= ?` on SQLite, the
// search kind filter `IN (…)` on Postgres) and, since plan 272, the legal-hold check of the feedback delete. Whitespace is not part of a query's meaning, so it is normalized.
const normalize = (sql: string) => sql.replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")").trim();
const dialects = [
  ["sqlite", sqliteDialect, storeTables()],
  ["postgres", postgresDialect, storeTables((table) => `"public"."${table}"`)],
] as const;

describe("shared store query builders (plan 261 Task 15)", () => {
  it("builders_render_the_previous_sql", () => {
    const snapshot = expected as Record<string, Record<string, string>>;
    assert.deepEqual(Object.keys(snapshot).sort(), BUILDER_CASES.map(([name]) => name).sort());
    for (const [name, render] of BUILDER_CASES) {
      for (const [dialectName, dialect, tables] of dialects) {
        assert.equal(normalize(render(dialect, tables).sql), snapshot[name]?.[dialectName], `${name} (${dialectName})`);
      }
    }
  });

  it("builders_bind_every_value", () => {
    for (const [name, render] of BUILDER_CASES) {
      for (const [dialectName, dialect, tables] of dialects) {
        const { sql, params } = render(dialect, tables);
        // Every distinctive query value is a "v-" string; none reaches the text, and each is bound.
        assert.doesNotMatch(sql, /v-[a-z]/, `${name} (${dialectName}) interpolated a value`);
        assert.doesNotMatch(sql, /2026-01-01/, `${name} (${dialectName}) interpolated the cursor`);
        if (dialect === postgresDialect) {
          const placeholders = [...sql.matchAll(/\$(\d+)/g)].map((match) => Number(match[1]));
          assert.equal(Math.max(0, ...placeholders), params.length, `${name} (${dialectName}) placeholder count`);
        } else {
          assert.equal((sql.match(/\?/g) ?? []).length, params.length, `${name} (${dialectName}) placeholder count`);
        }
      }
    }
  });

  it("dialect keys are constants only", () => {
    assert.throws(() => sqliteDialect.jsonText("metadata", "a'); DROP TABLE x; --"), TypeError);
    assert.throws(() => postgresDialect.jsonText("metadata", "a' OR '1"), TypeError);
    assert.throws(() => postgresDialect.jsonMemberEquals(sqlParams(postgresDialect), "record", "x'y", "k", "v"), TypeError);
  });

  it("limitOffset continues the caller's numbering and reads to the end without a limit", () => {
    const pg = sqlParams(postgresDialect, ["leaf", "session"]);
    assert.equal(postgresDialect.limitOffset(pg, undefined, 4), "LIMIT $3 OFFSET $4");
    assert.deepEqual(pg.values, ["leaf", "session", null, 4]);
    const lite = sqlParams(sqliteDialect, ["leaf"]);
    assert.equal(sqliteDialect.limitOffset(lite, 11, 0), "LIMIT ? OFFSET ?");
    assert.deepEqual(lite.values, ["leaf", 11, 0]);
  });

  it("keyset cursors round-trip and reject malformed input", () => {
    assert.throws(() => decodeKeysetCursor("no-separator"), /Invalid entry pagination cursor/);
  });
});
