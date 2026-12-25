import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { AgentEventRecord, DurableAgentEventRecord } from "@arnilo/prism";
import { createSessionRowMappers } from "@arnilo/prism-extensions/store-codecs";
import type { Pool } from "pg";
import { createPostgresAgentEventSource, wakeKey } from "../event-source.js";

// Offline fake pool (plan 246 Task 4): the LISTEN client is an EventEmitter the test
// fires `notification` events on; page reads serve rows from an in-memory table.
const CHANNEL = "prism_agent_events";
const ownership = { tenantId: "tenant-a", accountId: "account-a", userId: "user-a" };
const { agentEventRecordToRow } = createSessionRowMappers<boolean>({ encode: (value) => value, decode: (value) => value });

type Row = Record<string, unknown>;

function record(sessionId: string, runId: string, sequence: number, type = "turn.started"): DurableAgentEventRecord {
  const event =
    type === "run.completed"
      ? { type, sessionId, runId, status: "completed" }
      : { type, sessionId, runId, turn: sequence, metadata: { providerId: "mock", model: { provider: "mock", model: "demo" } } };
  return {
    id: `${runId}-${String(sequence).padStart(6, "0")}`,
    ...ownership,
    sessionId,
    runId,
    type,
    timestamp: "2026-01-01T00:00:00.000Z",
    event,
    redacted: true,
    sequence,
  } as DurableAgentEventRecord;
}

function fakePool() {
  const rows: Row[] = [];
  const listeners: EventEmitter[] = [];
  const notifies: unknown[][] = [];
  let pageQueries = 0;
  const pool = {
    async connect() {
      const client = Object.assign(new EventEmitter(), {
        async query(sql: string) {
          if (sql.startsWith("LISTEN")) listeners.push(client);
          return { rows: [] };
        },
        release() {},
      });
      return client;
    },
    async query(sql: string, params: unknown[]) {
      if (sql.includes("pg_notify")) {
        notifies.push(params.slice(-2));
        return { rows: [{ sequence: 1 }] };
      }
      if (sql.includes("WHERE id = $1")) return { rows: rows.filter((row) => row.id === params[0]) };
      if (!sql.includes("ORDER BY sequence ASC")) return { rows: [] };
      pageQueries += 1;
      const [sessionId, runId] = params;
      const limit = params.at(-1) as number;
      const afterSequence = params.length === 8 ? (params[5] as number) : 0;
      return {
        rows: rows
          .filter((row) => row.session_id === sessionId && row.run_id === runId && (row.sequence as number) > afterSequence)
          .sort((left, right) => (left.sequence as number) - (right.sequence as number))
          .slice(0, limit),
      };
    },
  };
  return {
    pool: pool as unknown as Pool,
    rows,
    notifies,
    pageQueries: () => pageQueries,
    store(value: DurableAgentEventRecord) {
      rows.push(agentEventRecordToRow(value as AgentEventRecord, value.sequence) as unknown as Row);
    },
    notify(payload: string) {
      for (const listener of listeners) listener.emit("notification", { channel: CHANNEL, payload });
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Wait until the subscribers have read their first pages and parked (the listener's connect wake costs one more read). */
async function settled(fake: { pageQueries(): number }): Promise<void> {
  await waitFor(() => fake.pageQueries() > 0);
  let last = -1;
  while (last !== fake.pageQueries()) {
    last = fake.pageQueries();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitFor(check: () => boolean, ms = 1000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("PostgreSQL event source wakes (offline)", () => {
  it("sweep_stops_on_abort_and_pages_by_limit", async () => {
    const controller = new AbortController();
    const batches: number[] = [];
    const statements: string[] = [];
    const pool = {
      async connect() {
        return {
          async query(sql: string, params: [number, number]) {
            statements.push(sql.split(" ").slice(0, 2).join(" "));
            if (!sql.startsWith("DELETE")) return { rowCount: 1, rows: [] };
            batches.push(params[1]);
            if (batches.length === 2) controller.abort();
            return { rowCount: 2, rows: [] };
          },
          release() {},
        };
      },
    } as unknown as Pool;
    const source = createPostgresAgentEventSource({ pool, schema: "public" });
    await assert.rejects(source.sweep({ limit: 0 }), { code: "ERR_PRISM_AGENT_EVENT_SOURCE_INPUT" });
    assert.deepEqual(await source.sweep({ limit: 2, signal: controller.signal }), { deleted: 4, skippedHeld: 0 });
    assert.deepEqual(await source.sweep({ signal: controller.signal }), { deleted: 0, skippedHeld: 0 });
    assert.deepEqual(batches, [2, 2]);
    // Each batch is one transaction that switches the timeouts off and then takes the shared hold lock.
    const batch = ["BEGIN ISOLATION", "SELECT pg_advisory_xact_lock_shared($1,", "DELETE FROM", "COMMIT"];
    assert.deepEqual(statements, [...batch, ...batch]);
    await source.close();
  });

  it("subscriber_never_yields_an_event_twice_without_a_seen_set", async () => {
    const fake = fakePool();
    const source = createPostgresAgentEventSource({ pool: fake.pool, schema: "public", limits: { pollIntervalMs: 60_000 } });
    const sequences: number[] = [];
    const reading = (async () => {
      for await (const item of source.subscribe({ ownership, sessionId: "s", runId: "r", limit: 2 })) {
        sequences.push(item.record.sequence);
        if (item.record.sequence === 2) fake.notify(wakeKey("s", "r"));
      }
    })();
    await settled(fake);
    for (let i = 1; i <= 5; i++) fake.store(record("s", "r", i, i === 5 ? "run.completed" : "turn.started"));
    fake.notify(wakeKey("s", "r"));
    await reading;
    assert.deepEqual(sequences, [1, 2, 3, 4, 5]);
    await source.close();
  });

  it("idle_subscriber_survives_a_burst_of_foreign_wakes", async () => {
    const fake = fakePool();
    const source = createPostgresAgentEventSource({ pool: fake.pool, schema: "public", limits: { pollIntervalMs: 60_000 } });
    const iterator = source.subscribe({ ownership, sessionId: "quiet", runId: "quiet-run" })[Symbol.asyncIterator]();
    let outcome: string | undefined;
    iterator.next().then(
      () => {
        outcome = "resolved";
      },
      (error: unknown) => {
        outcome = `rejected: ${(error as { code?: string }).code}`;
      },
    );
    await settled(fake);
    const before = fake.pageQueries();
    for (let index = 0; index < 200; index += 1) fake.notify(wakeKey("busy", `busy-run-${index}`));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(outcome, undefined, "the quiet subscriber is still waiting");
    assert.equal(fake.pageQueries(), before, "no foreign wake issued a page query");
    await source.close();
  });

  it("own_run_wake_burst_does_not_overflow", async () => {
    const fake = fakePool();
    const source = createPostgresAgentEventSource({ pool: fake.pool, schema: "public", limits: { pollIntervalMs: 60_000 } });
    const iterator = source.subscribe({ ownership, sessionId: "s", runId: "r" })[Symbol.asyncIterator]();
    const first = iterator.next();
    await settled(fake);
    for (let sequence = 1; sequence <= 200; sequence += 1) {
      fake.store(record("s", "r", sequence, sequence === 200 ? "run.completed" : "turn.started"));
      fake.notify(wakeKey("s", "r"));
    }
    const ids: string[] = [];
    const head = await first;
    if (head.value) ids.push(head.value.record.id);
    while (true) {
      await new Promise((resolve) => setTimeout(resolve, 1)); // slow consumer
      const next = await iterator.next();
      if (next.done) break;
      ids.push(next.value.record.id);
    }
    assert.deepEqual(
      ids,
      Array.from({ length: 200 }, (_, index) => record("s", "r", index + 1).id),
    );
    await source.close();
  });

  it("legacy_wake_payload_wakes_every_subscriber", async () => {
    const fake = fakePool();
    const source = createPostgresAgentEventSource({ pool: fake.pool, schema: "public", limits: { pollIntervalMs: 60_000 } });
    const left = source.subscribe({ ownership, sessionId: "s1", runId: "r1" })[Symbol.asyncIterator]();
    const right = source.subscribe({ ownership, sessionId: "s2", runId: "r2" })[Symbol.asyncIterator]();
    const leftNext = left.next();
    const rightNext = right.next();
    await settled(fake);
    fake.store(record("s1", "r1", 1));
    fake.store(record("s2", "r2", 1));
    fake.notify("wake");
    assert.equal((await leftNext).value?.record.id, record("s1", "r1", 1).id);
    assert.equal((await rightNext).value?.record.id, record("s2", "r2", 1).id);
    await source.close();
  });

  it("full_page_reads_again_without_waiting", async () => {
    const fake = fakePool();
    const source = createPostgresAgentEventSource({
      pool: fake.pool,
      schema: "public",
      limits: { pollIntervalMs: 60_000, maxPageSize: 5 },
    });
    const iterator = source.subscribe({ ownership, sessionId: "s", runId: "r" })[Symbol.asyncIterator]();
    const first = iterator.next();
    await settled(fake);
    for (let sequence = 1; sequence <= 15; sequence += 1) fake.store(record("s", "r", sequence));
    fake.notify(wakeKey("s", "r"));
    const ids = [(await first).value?.record.id];
    for (let index = 1; index < 15; index += 1) {
      const next = await Promise.race([
        iterator.next(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("waited for a second wake")), 500)),
      ]);
      ids.push(next.value?.record.id);
    }
    assert.equal(ids.length, 15);
    assert.equal(ids.at(-1), record("s", "r", 15).id);
    await iterator.return?.();
    await source.close();
  });

  it("notify_payload_carries_no_ids", async () => {
    const fake = fakePool();
    const source = createPostgresAgentEventSource({ pool: fake.pool, schema: "public" });
    const { sequence: _sequence, ...input } = record("session-secret-id", "run-secret-id", 1);
    await source.append(input);
    assert.equal(fake.notifies.length, 1);
    const [channel, payload] = fake.notifies[0] as [string, string];
    assert.equal(channel, CHANNEL);
    assert.match(payload, /^[0-9a-f]{64}$/);
    assert.equal(payload, wakeKey("session-secret-id", "run-secret-id"));
    assert.ok(!payload.includes("session-secret-id") && !payload.includes("run-secret-id"));
    await settle();
    await source.close();
  });

  it("max_subscribers_still_bounds_subscriptions", async () => {
    const fake = fakePool();
    const source = createPostgresAgentEventSource({
      pool: fake.pool,
      schema: "public",
      limits: { maxSubscribers: 1, pollIntervalMs: 60_000 },
    });
    const first = source.subscribe({ ownership, sessionId: "s", runId: "r" })[Symbol.asyncIterator]();
    void first.next().catch(() => {});
    await settled(fake);
    const second = source.subscribe({ ownership, sessionId: "s", runId: "r" })[Symbol.asyncIterator]();
    await assert.rejects(second.next(), (error: unknown) => (error as { code?: string }).code === "ERR_PRISM_AGENT_EVENT_SOURCE_OVERFLOW");
    await source.close();
  });
});
