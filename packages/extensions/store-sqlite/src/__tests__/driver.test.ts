import { Database } from "bun:sqlite";
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createSqliteDriver } from "../driver.js";

// Plan 261 Task 16: the StoreDriver the shared lease, checkpoint and lifecycle stores run on.
describe("sqlite store driver", () => {
  it("runs, reads and counts changes with bound parameters", async () => {
    const db = new Database(":memory:");
    const driver = createSqliteDriver(db);
    await driver.run("CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER)");
    assert.equal((await driver.run("INSERT INTO t (id, n) VALUES (?, ?), (?, ?)", ["a", 1, "b", 2])).changes, 2);
    assert.deepEqual(await driver.all("SELECT id FROM t WHERE n >= ?1 ORDER BY id", [1]), [{ id: "a" }, { id: "b" }]);
    assert.deepEqual(await driver.get("SELECT n FROM t WHERE id = ?", ["b"]), { n: 2 });
    assert.equal(await driver.get("SELECT n FROM t WHERE id = ?", ["missing"]), undefined);
    db.close();
  });

  it("commits a transaction that resolves, rolls back one that throws, and runs them one at a time", async () => {
    const db = new Database(":memory:");
    const driver = createSqliteDriver(db);
    await driver.run("CREATE TABLE t (id TEXT PRIMARY KEY)");
    const order: string[] = [];
    const failed = driver.transaction(async (tx) => {
      await tx.run("INSERT INTO t (id) VALUES (?)", ["rolled-back"]);
      await Promise.resolve();
      order.push("first");
      throw new Error("boom");
    });
    const committed = driver.transaction(async (tx) => {
      order.push("second");
      await tx.run("INSERT INTO t (id) VALUES (?)", ["kept"]);
      return "ok";
    });
    await assert.rejects(failed, /boom/);
    assert.equal(await committed, "ok");
    assert.deepEqual(order, ["first", "second"]);
    assert.deepEqual(await driver.all("SELECT id FROM t"), [{ id: "kept" }]);
    db.close();
  });
});
