import { Database } from "bun:sqlite";
import { afterEach, describe, it, spyOn } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, createSessionEntry } from "@arnilo/prism";
import { mockProvider, packageConformance } from "@arnilo/prism/testing";
import sqliteStore, { createSqlitePersistence, sqliteStore as sqliteStoreInstance } from "../index.js";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function tempDb(name = "sessions.db"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "prism-sqlite-package-"));
  dirs.push(dir);
  return join(dir, name);
}

describe("sqlite store package", () => {
  it("sqlite_store_package_passes_package_conformance", async () => {
    const result = await packageConformance(sqliteStore, { config: { path: ":memory:" } });
    assert.deepEqual(
      result.checks.filter((check) => !check.ok),
      [],
    );
    assert.equal(result.ok, true);
  });

  it("refuses a config without path", async () => {
    await assert.rejects(async () => {
      await createAgent({
        model: { provider: "mock", model: "m" },
        packages: [sqliteStoreInstance({} as never)],
      });
    }, /path/);
  });

  it("busy_timeout_config_bounds_the_wait_for_a_locked_database", async () => {
    const path = await tempDb();
    createSqlitePersistence({ filename: path }).close();
    const writer = new Database(path);
    try {
      writer.exec("BEGIN IMMEDIATE");
      const startedAt = performance.now();
      const refused = await createAgent({
        model: { provider: "mock", model: "m" },
        packages: [mockProvider(), sqliteStoreInstance({ path, busyTimeoutMs: 300 })],
      }).then(
        () => undefined,
        (error: Error) => error,
      );
      const elapsed = performance.now() - startedAt;
      assert.match(`${refused?.message}`, /locked|busy/i);
      assert.ok(elapsed >= 300 && elapsed < 4000, `waited ${elapsed} ms, not the default 5,000`);
    } finally {
      writer.close();
    }
  });

  it("a_session_open_across_a_reload_keeps_its_store", async () => {
    // `reload()` disposes the old package while its sessions go on, so the package must not close the store then.
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [mockProvider(), sqliteStoreInstance({ path: await tempDb() })],
    });
    try {
      const session = await agent.session({ id: "s", create: true });
      assert.equal((await session.run("one")).status, "completed");
      await agent.reload();
      assert.equal((await session.run("two")).status, "completed");
      await session.close();
    } finally {
      await agent.dispose();
    }
  });

  it("a_busy_timeout_that_sqlite_cannot_hold_is_refused", async () => {
    // SQLite takes 2^31 as 0: no wait at all.
    for (const busyTimeoutMs of [2 ** 31, 3_600_000_000, -1, 300.5, Number.NaN]) {
      assert.throws(() => createSqlitePersistence({ filename: ":memory:", busyTimeoutMs }), RangeError, String(busyTimeoutMs));
      await assert.rejects(
        createAgent({ model: { provider: "mock", model: "m" }, packages: [sqliteStoreInstance({ path: ":memory:", busyTimeoutMs })] }),
        String(busyTimeoutMs),
      );
    }
    createSqlitePersistence({ filename: ":memory:", busyTimeoutMs: 2 ** 31 - 1 }).close();
  });

  it("a_failed_open_closes_the_database_it_opened", async () => {
    const path = await tempDb();
    createSqlitePersistence({ filename: path }).close();
    const lock = new Database(path);
    const close = spyOn(Database.prototype, "close");
    try {
      lock.exec("BEGIN IMMEDIATE");
      assert.throws(() => createSqlitePersistence({ filename: path, busyTimeoutMs: 0 }), /locked/);
      assert.equal(close.mock.calls.length, 1);
      const own = new Database(path);
      own.exec("PRAGMA busy_timeout = 0");
      assert.throws(() => createSqlitePersistence({ filename: path, database: own }), /locked/);
      assert.equal(close.mock.calls.length, 1, "a database of the caller stays open");
      own.close();
    } finally {
      close.mockRestore();
      lock.close();
    }
  });

  it("claims the store slot and reports its capabilities", async () => {
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [sqliteStore({ path: ":memory:" })],
      slots: { store: "@arnilo/prism-extensions/store-sqlite" },
    });

    const view = agent.inspect();
    assert.equal(view.slots.store, "@arnilo/prism-extensions/store-sqlite");
    assert.deepEqual(view.store, {
      owner: "@arnilo/prism-extensions/store-sqlite",
      capabilities: ["listSessions", "deleteSession", "searchSessions", "appendMany", "tipCheck", "listSuspended", "toolResults"],
    });
  });

  it("resumes a session the package store wrote and serves agent.sessions", async () => {
    const path = await tempDb();
    const session = createSessionEntry({
      id: "e1",
      sessionId: "s1",
      kind: "message",
      message: { role: "user", content: [{ type: "text", text: "durable sqlite" }] },
      metadata: { title: "durable sqlite" },
    });
    await createSqlitePersistence({ filename: path }).append(session);

    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [mockProvider(), sqliteStore({ path })],
    });
    const summary = await agent.sessions.get("s1");
    assert.equal(summary?.sessionId, "s1");
    assert.equal(summary?.leafId, "e1");

    const listed = await agent.sessions.list({ limit: 5 });
    assert.deepEqual(
      listed.items.map((item) => item.sessionId),
      ["s1"],
    );

    await agent.sessions.delete("s1");
    assert.equal(await agent.sessions.get("s1"), undefined);
    assert.deepEqual((await agent.sessions.list({ limit: 5 })).items, []);
  });
});
