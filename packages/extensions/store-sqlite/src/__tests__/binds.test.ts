import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { test } from "bun:test";
import { sqliteBinds } from "../binds.js";
import { createSqliteDriver } from "../driver.js";

test("sqlite_bind_rejects_unsupported_value", async () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v)");
  const driver = createSqliteDriver(db);
  const secret = "do-not-print";
  for (const value of [{ secret }, [secret], new Date(0), () => secret, Symbol("s"), new DataView(new ArrayBuffer(1))]) {
    await assert.rejects(driver.run("INSERT INTO t (v) VALUES (?)", [value]), (error: Error) => {
      assert.match(error.message, /^SQLite parameter 1 has unsupported type/);
      assert.ok(!error.message.includes(secret));
      return true;
    });
  }
  assert.equal((await driver.get<{ n: number }>("SELECT COUNT(*) AS n FROM t"))?.n, 0, "no statement ran");
  db.close();
});

test("sqlite_bind_passes_supported_values_unchanged", async () => {
  const db = new Database(":memory:");
  const driver = createSqliteDriver(db);
  const bytes = new Uint8Array([1, 2, 3]);
  const row = await driver.get<Record<string, unknown>>("SELECT ? AS s, ? AS n, ? AS b, ? AS z, ? AS u, ? AS blob", [
    "x",
    1.5,
    true,
    null,
    undefined,
    bytes,
  ]);
  assert.deepEqual(row, { s: "x", n: 1.5, b: 1, z: null, u: null, blob: bytes });
  assert.deepEqual(sqliteBinds(["x", 2n, false]), ["x", 2n, false]);
  assert.deepEqual(sqliteBinds(), []);
  db.close();
});
