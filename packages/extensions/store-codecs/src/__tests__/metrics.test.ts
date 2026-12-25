import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createSessionEntry } from "@arnilo/prism";
import { createSqlitePersistence } from "@arnilo/prism-extensions/store-sqlite";
import { createStoreCallCounter } from "../metrics.js";

const entry = (id: string) => createSessionEntry({ id, sessionId: "s1", kind: "label", label: id });

describe("store metrics", () => {
  it("metrics_count_queries_and_errors", async () => {
    const store = createSqlitePersistence({ filename: ":memory:" });
    try {
      assert.deepEqual(store.metrics(), { queries: {} });
      await store.append(entry("e1"));
      await store.append(entry("e2"));
      await assert.rejects(store.append(entry("e1")));
      await store.list("s1");
      await store.leases.tryAcquireLease({ namespace: "n", key: "k", ownerId: "o", ttlMs: 1000 });
      await assert.rejects(store.queryRuns({ limit: 100_000 }), RangeError);

      const { queries, pool } = store.metrics();
      assert.equal(pool, undefined);
      assert.deepEqual(
        Object.entries(queries).map(([name, { count, errors }]) => [name, count, errors]),
        [
          ["append", 3, 1],
          ["list", 1, 0],
          ["leases.tryAcquireLease", 1, 0],
          ["queryRuns", 1, 1],
        ],
      );
      const append = queries.append;
      assert.ok(append && append.maxMs > 0 && append.totalMs >= append.maxMs && append.totalMs <= 3 * append.maxMs);
      // A snapshot: later calls do not change it.
      await store.append(entry("e3"));
      assert.equal(append.count, 3);
      assert.equal(store.metrics().queries.append?.count, 4);
    } finally {
      store.close();
    }
  });

  it("counted_store_keeps_every_member_and_its_kind", async () => {
    const codec = { encode: async (value: string) => `x${value}`, decode: async (value: string) => value.slice(1) };
    const open = createSqlitePersistence({ filename: ":memory:" });
    const encrypted = createSqlitePersistence({ filename: ":memory:", encryption: { codec } });
    try {
      // The kernel reads these flags and the presence of the methods as capabilities.
      assert.equal(open.tipCheck, true);
      assert.equal(open.listSuspended, true);
      assert.equal(typeof open.searchSessions, "function");
      assert.equal("searchSessions" in encrypted, false);
      assert.deepEqual(open.metadata, { kind: "sqlite", multiProcess: true, driver: "bun:sqlite" });
      await open.append(entry("e1"));
      const merged = open.mergeSessionMetadata("s1", { title: "t" });
      assert.equal(merged instanceof Promise, false);
      assert.ok(merged && merged.version > 0);
      assert.equal(open.metrics().queries.mergeSessionMetadata?.count, 1);
    } finally {
      open.close();
      encrypted.close();
    }
  });

  it("iterables_close_and_the_results_pass_through", async () => {
    const calls = createStoreCallCounter();
    const answer = Promise.resolve(1);
    const failure = new Error("sync failure");
    const wrapped = calls.wrap({
      flag: true,
      absent: undefined,
      close: () => "closed",
      load: () => answer,
      save: (_id: string, _value: string) => undefined,
      fail: (): number => {
        throw failure;
      },
      events: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }), page: async () => [], close: async () => undefined },
    });
    assert.deepEqual([wrapped.load.name, wrapped.load.length, wrapped.save.length], ["load", 0, 2]);
    assert.equal(wrapped.load(), answer);
    assert.throws(() => wrapped.fail(), failure);
    wrapped.events.subscribe();
    await wrapped.events.page();
    wrapped.close();
    await wrapped.events.close();
    const counted = calls.read();
    assert.deepEqual(Object.keys(counted).sort(), ["events.page", "fail", "load"]);
    assert.equal(counted.fail?.errors, 1);
    assert.deepEqual([wrapped.flag, "absent" in wrapped, wrapped.absent], [true, true, undefined]);
  });
});
