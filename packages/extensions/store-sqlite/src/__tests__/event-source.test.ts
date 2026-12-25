import { Database } from "bun:sqlite";
import { describe, it, spyOn } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEventSourceOptions } from "@arnilo/prism";
import { assertAgentEventSourceConforms } from "@arnilo/prism/testing";
import { code, drain, EVENT_CASES, TENANT, tailEvent, take } from "../../../store-codecs/src/__tests__/event-source-cases.js";
import { createSqliteAgentEventSource, createSqlitePersistence, type SqlitePersistence } from "../index.js";

const limits: AgentEventSourceOptions = { pollIntervalMs: 10 };

async function withStore(
  run: (store: SqlitePersistence, filename: string) => Promise<void>,
  eventSource: AgentEventSourceOptions = limits,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "prism-events-"));
  const filename = join(dir, "db.sqlite");
  const store = createSqlitePersistence({ filename, eventSource });
  try {
    await run(store, filename);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("sqlite agent event source", () => {
  for (const [name, run] of EVENT_CASES) it(name, () => withStore((store) => run(store)));

  it("sqlite_event_source_passes_conformance", () => withStore((store) => assertAgentEventSourceConforms(() => store.events)));

  it("sqlite_source_does_not_poll_without_subscribers", async () => {
    const db = new Database(":memory:");
    const store = createSqlitePersistence({ filename: ":memory:", database: db, eventSource: limits });
    await store.events.append(tailEvent("1", "a"));
    const query = spyOn(db, "query");
    try {
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(query.mock.calls.length, 0, "nothing reads before the first subscriber");
      const tail = store.events.tail({ tenantId: TENANT })[Symbol.asyncIterator]();
      await tail.next();
      const waiting = tail.next();
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.ok(query.mock.calls.length > 2, "a waiting tail polls");
      await store.events.append(tailEvent("2", "a"));
      await waiting;
      const before = query.mock.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(query.mock.calls.length, before, "a tail whose consumer is busy does not poll");
      await tail.return?.();
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(query.mock.calls.length, before, "an ended tail does not poll");
    } finally {
      query.mockRestore();
      store.close();
      db.close();
    }
  });

  it("an_append_replay_is_idempotent_and_a_wrong_sequence_stores_nothing", () =>
    withStore(async ({ events }) => {
      const first = await events.append(tailEvent("1", "a"));
      assert.deepEqual(await events.append(first), await events.append(tailEvent("1", "a")));
      await assert.rejects(events.append(tailEvent("1", "b")), code("INPUT"));
      await assert.rejects(events.append(tailEvent("2", "a", { sequence: 3 })), /sequence mismatch/);
      assert.equal((await events.append(tailEvent("2", "a", { sequence: 2 }))).sequence, 2);
      assert.deepEqual(
        (await drain(events)).map((item) => item.record.id),
        ["1", "2"],
      );
    }));

  it("reads_return_ledger_events_that_the_append_rules_would_refuse", () =>
    withStore(async (store) => {
      // The run ledger has no size limit, so neither a page nor a tail may stop at a large event.
      const metadata = { text: "x".repeat(200_000) };
      await assert.rejects(store.events.append(tailEvent("1", "a", { metadata })), code("INPUT"));
      store.appendEvent(tailEvent("1", "a", { metadata }));
      const page = await store.events.page({ ownership: { tenantId: TENANT }, sessionId: "session-a", runId: "a" });
      assert.deepEqual(page.items[0]?.record.metadata, metadata);
      assert.deepEqual((await take(store.events.tail({ tenantId: TENANT }), 1))[0]?.record.metadata, metadata);
    }));

  it("an_unreadable_row_stops_the_tail_after_the_events_before_it", () =>
    withStore(async (store, filename) => {
      for (const id of ["1", "2"]) await store.events.append(tailEvent(id, "a"));
      const db = new Database(filename);
      db.exec("UPDATE prism_agent_events SET event = '{' WHERE id = '2'");
      db.close();
      const tail = store.events.tail({ tenantId: TENANT })[Symbol.asyncIterator]();
      assert.equal((await tail.next()).value?.record.id, "1");
      await assert.rejects(tail.next(), code("INPUT"));
    }));

  it("a_long_backlog_leaves_room_for_timers_between_pages", () =>
    withStore(
      async (store) => {
        for (let i = 0; i < 400; i++) store.appendEvent(tailEvent(`e${i}`, "a"));
        const run = { ownership: { tenantId: TENANT }, sessionId: "session-a", runId: "a" };
        for (const open of [
          (signal: AbortSignal) => store.events.tail({ tenantId: TENANT, signal }),
          (signal: AbortSignal) => store.events.subscribe({ ...run, signal }),
        ]) {
          const controller = new AbortController();
          let seen = 0;
          const reading = (async () => {
            for await (const _event of open(controller.signal)) {
              // Due before the next page is read: the timer runs only when the loop gives the process a turn.
              if (seen++ === 0) setTimeout(() => controller.abort(new Error("timer")), 0);
            }
          })();
          await assert.rejects(reading, /timer/);
          assert.ok(seen < 400, `the timer waited for the whole backlog (${seen} events)`);
        }
      },
      { ...limits, maxPageSize: 2 },
    ));

  it("cleanup_compares_times_and_not_their_text", () =>
    withStore(async (store) => {
      const before = "2026-01-01T00:00:00.000Z";
      for (const [id, timestamp] of [
        ["newer", "2025-12-31T22:00:00.000-05:00"],
        ["exact", "2025-12-31T19:00:00-05:00"],
        ["older", "2026-01-01T02:00:00.000+05:00"],
        ["older-short", "2025-12-31T23:59:59Z"],
      ] as const) {
        store.appendEvent(tailEvent(id, "a", { timestamp }));
      }
      assert.deepEqual(await store.events.cleanup({ ownership: { tenantId: TENANT }, before }), { deleted: 2, skippedHeld: 0 });
      assert.deepEqual((await store.queryEvents({})).items.map((row) => row.id).sort(), ["exact", "newer"]);
    }));

  it("sweep_trims_each_run_and_removes_unredacted_events", () =>
    withStore(
      async (store) => {
        const now = new Date().toISOString();
        for (const run of ["a", "b"]) {
          for (let i = 1; i <= 4; i++) store.appendEvent(tailEvent(`${run}${i}`, run, { timestamp: now, redacted: i !== 2 }));
        }
        store.appendEvent(tailEvent("old", "c", { timestamp: "2020-01-01T02:00:00+02:00", redacted: false }));
        assert.deepEqual(await store.events.sweep({ limit: 2 }), { deleted: 5, skippedHeld: 0 });
        assert.deepEqual((await store.queryEvents({})).items.map((row) => row.id).sort(), ["a3", "a4", "b3", "b4"]);
        const controller = new AbortController();
        controller.abort();
        assert.deepEqual(await store.events.sweep({ signal: controller.signal }), { deleted: 0, skippedHeld: 0 });
      },
      { ...limits, maxRetainedEventsPerRun: 2 },
    ));

  it("close_ends_subscribers_and_refuses_new_ones", async () => {
    const db = new Database(":memory:");
    const store = createSqlitePersistence({ filename: ":memory:", database: db, eventSource: { ...limits, maxSubscribers: 2 } });
    const run = { ownership: { tenantId: TENANT }, sessionId: "s", runId: "r" };
    const waiting = [
      store.events.tail({ tenantId: TENANT })[Symbol.asyncIterator]().next(),
      store.events.subscribe(run)[Symbol.asyncIterator]().next(),
    ];
    await assert.rejects(store.events.tail({ tenantId: TENANT })[Symbol.asyncIterator]().next(), code("OVERFLOW"));
    store.close();
    for (const next of waiting) await assert.rejects(next, code("CLOSED"));
    await assert.rejects(store.events.append(tailEvent("1", "a")), code("CLOSED"));
    await assert.rejects(store.events.tail({ tenantId: TENANT })[Symbol.asyncIterator]().next(), code("CLOSED"));
    db.close();
  });

  it("tail_waits_for_an_open_transaction_of_its_own_connection", async () => {
    // `driver.transaction` keeps a transaction open across awaits. Its events can be rolled back, and SQLite then gives
    // their positions out again: a tail that had read them would skip the events that take them.
    const db = new Database(":memory:");
    const store = createSqlitePersistence({ filename: ":memory:", database: db, eventSource: limits });
    const next = store.events.tail({ tenantId: TENANT })[Symbol.asyncIterator]().next();
    db.exec("BEGIN IMMEDIATE");
    store.appendEvent(tailEvent("rolled-back", "a"));
    await new Promise((resolve) => setTimeout(resolve, 60));
    db.exec("ROLLBACK");
    store.appendEvent(tailEvent("kept", "a"));
    assert.equal((await next).value?.record.id, "kept");
    store.close();
    db.close();
  });

  it("a_tail_resumes_in_a_new_process_and_keeps_it_running_while_it_waits", () =>
    withStore(async (store, filename) => {
      for (const id of ["1", "2"]) await store.events.append(tailEvent(id, "a"));
      const after = (await take(store.events.tail({ tenantId: TENANT }), 1))[0]?.cursor;
      const script = `
        import { createSqlitePersistence } from ${JSON.stringify(join(import.meta.dir, "../index.ts"))};
        const store = createSqlitePersistence({ filename: process.argv[1] });
        for await (const { record } of store.events.tail({ tenantId: ${JSON.stringify(TENANT)}, after: process.argv[2] })) {
          console.log(record.id);
          if (record.id === "3") break;
        }
        store.close();`;
      const child = Bun.spawn([process.execPath, "-e", script, filename, after as string], { stdout: "pipe", stderr: "inherit" });
      const reader = child.stdout.getReader();
      const text = async () => new TextDecoder().decode((await reader.read()).value).trim();
      assert.equal(await text(), "2");
      // Nothing but the waiting tail keeps the child alive over several polls.
      await new Promise((resolve) => setTimeout(resolve, 700));
      assert.equal(child.exitCode, null);
      await store.events.append(tailEvent("3", "new-run"));
      assert.equal(await text(), "3");
      assert.equal(await child.exited, 0);
    }));

  it("tail_and_page_read_by_index", () =>
    withStore(async (_store, filename) => {
      const db = new Database(filename);
      const statements: string[] = [];
      const query = db.query.bind(db);
      db.query = ((sql: string) => {
        statements.push(sql);
        return query(sql);
      }) as typeof db.query;
      const source = createSqliteAgentEventSource(db, { limits });
      await source.append(tailEvent("1", "a"));
      await take(source.tail({ tenantId: TENANT }), 1);
      await source.page({ ownership: { tenantId: TENANT }, sessionId: "session-a", runId: "a" });
      source.close();
      const plans = statements.map((sql) => (query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail));
      db.close();
      assert.equal(plans.length, 3);
      for (const plan of plans.slice(0, 2)) {
        assert.equal(plan.length, 1, plan.join("\n"));
        assert.match(
          plan[0] ?? "",
          /^SEARCH prism_agent_events USING INDEX prism_agent_events_tenant_position_idx \(tenant_id=\? AND position>/,
        );
      }
      assert.match(plans[2]?.[0] ?? "", /USING INDEX prism_agent_events_run_sequence_idx/);
    }));
});
