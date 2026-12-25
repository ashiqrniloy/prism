import { afterAll as after, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AgentEventRecord } from "@arnilo/prism";
import { assertAgentEventSourceConforms } from "@arnilo/prism/testing";
import { Pool } from "pg";
import { wakeKey } from "../event-source.js";
import { qualifyTable } from "../identifiers.js";
import { createPostgresPersistence } from "../persistence.js";

const postgresUrl = process.env.PRISM_TEST_POSTGRES_URL;
const describeIntegration = postgresUrl ? describe : describe.skip;
const ownership = { tenantId: "tenant-a", accountId: "account-a", userId: "user-a" };
const cursorSecret = "phase7-event-source-integration-secret";

function schema(): string {
  return `prism_t_${randomUUID().replaceAll("-", "")}`;
}

function event(
  id: string,
  type: "run.started" | "turn.started" | "run.completed",
  sessionId: string,
  runId: string,
  timestamp = "2026-01-01T00:00:00.000Z",
): AgentEventRecord {
  return {
    id,
    ...ownership,
    sessionId,
    runId,
    type,
    timestamp,
    event:
      type === "turn.started"
        ? { type, sessionId, runId, turn: 1, metadata: { providerId: "mock", model: { provider: "mock", model: "demo" } } }
        : type === "run.completed"
          ? { type, sessionId, runId, status: "completed" }
          : { type, sessionId, runId },
    redacted: true,
  };
}

describeIntegration("PostgreSQL durable agent event source", () => {
  const pools: Pool[] = [];

  after(async () => {
    for (const pool of pools.splice(0)) await pool.end();
  });

  function pool(): Pool {
    const value = new Pool({ connectionString: postgresUrl, max: 8 });
    pools.push(value);
    return value;
  }

  async function persistence(value: Pool, valueSchema: string) {
    return createPostgresPersistence({
      pool: value,
      schema: valueSchema,
      eventCursorSecret: cursorSecret,
      eventSource: { pollIntervalMs: 30_000 },
    });
  }

  it("duplicate_event_id_replay_returns_the_stored_record without consuming a sequence", async () => {
    const store = await persistence(pool(), schema());
    const input = event("one", "run.started", "s", "r");
    const first = await store.events.append(input);
    const [stored] = (await store.queryEvents({})).items;
    assert.deepEqual(await store.events.append(input), stored);
    assert.deepEqual(await store.events.append(first), stored);
    const later = event("two", "turn.started", "s", "r", "2026-01-02T00:00:00.000Z");
    await assert.rejects(store.events.append({ ...later, id: input.id }), /Invalid agent event source input/);
    await assert.rejects(store.events.append({ ...later, sequence: 3 }), /sequence mismatch/);
    assert.equal((await store.querySessions({ id: "s" })).items[0]?.updatedAt, input.timestamp);
    assert.equal((await store.events.append(later)).sequence, 2);
    await store.close();
  });

  it("sweep_deletes_events_older_than_max_retention_age", async () => {
    const store = await createPostgresPersistence({ pool: pool(), schema: schema(), eventSource: { maxRetentionAgeMs: 60_000 } });
    const old = new Date(Date.now() - 120_000).toISOString();
    await store.events.append(event("old", "run.started", "s", "r", old));
    await store.appendEvent({ ...event("raw", "turn.started", "s", "r", old), tenantId: "tenant-b", redacted: false });
    const { tenantId, accountId, userId, ...unowned } = event("unowned", "turn.started", "s", "r", old);
    await store.appendEvent({ ...unowned, redacted: false });
    await store.events.append(event("fresh", "turn.started", "s", "r", new Date().toISOString()));
    assert.equal((await store.queryEvents({})).items.length, 4);
    assert.deepEqual(await store.events.sweep({ limit: 2 }), { deleted: 3, skippedHeld: 0 });
    assert.deepEqual(
      (await store.queryEvents({})).items.map((row) => row.id),
      ["fresh"],
    );
    await store.close();
  });

  it("sweep_trims_each_run_to_max_retained_events", async () => {
    const store = await createPostgresPersistence({ pool: pool(), schema: schema(), eventSource: { maxRetainedEventsPerRun: 2 } });
    const now = new Date().toISOString();
    for (const [session, run] of [
      ["a", "x"],
      ["a", "y"],
      ["b", "z"],
    ] as const) {
      for (let i = 1; i <= 4; i++) {
        await store.appendEvent({ ...event(session + run + i, "turn.started", session, run, now), redacted: i !== 2 });
      }
    }
    assert.deepEqual(await store.events.sweep({ limit: 2 }), { deleted: 6, skippedHeld: 0 });
    assert.deepEqual((await store.queryEvents({})).items.map((row) => row.id).sort(), ["ax3", "ax4", "ay3", "ay4", "bz3", "bz4"]);
    assert.deepEqual(await store.events.sweep(), { deleted: 0, skippedHeld: 0 });
    await store.close();
  });

  it("conforms with durable append, page, handoff, and retention behavior", async () => {
    const store = await persistence(pool(), schema());
    await assertAgentEventSourceConforms(() => store.events);
    const input = { ownership, sessionId: "session-a", runId: "run-a" };
    const firstPage = (await store.events.page(input)).items[0];
    assert.ok(firstPage, "the first page carries the appended event");
    const cursor = firstPage.cursor;
    assert.equal((await store.events.cleanup({ ownership, before: "2026-01-01T00:00:01.000Z", limit: 100 })).deleted, 1);
    await assert.rejects(store.events.page({ ...input, after: cursor }), (error: unknown) => {
      return Boolean(error && typeof error === "object" && "code" in error && error.code === "ERR_PRISM_AGENT_EVENT_SOURCE_RETENTION");
    });
    await store.close();
  });

  it("allocates contiguous sequences across pools and resumes cursor on another replica", async () => {
    const valueSchema = schema();
    const first = await persistence(pool(), valueSchema);
    const second = await persistence(pool(), valueSchema);
    const input = { ownership, sessionId: "session-concurrent", runId: "run-concurrent" };
    const appended = await Promise.all(
      Array.from({ length: 16 }, (_, index) =>
        (index % 2 === 0 ? first : second).events.append(event(`event-${index}`, "turn.started", input.sessionId, input.runId)),
      ),
    );
    assert.deepEqual(
      appended.map((item) => item.sequence).sort((left, right) => left - right),
      Array.from({ length: 16 }, (_, index) => index + 1),
    );
    const firstPage = await first.events.page({ ...input, limit: 8 });
    const firstTip = firstPage.items.at(-1);
    assert.ok(firstTip, "the first page is not empty");
    const secondPage = await second.events.page({ ...input, after: firstTip.cursor, limit: 8 });
    assert.deepEqual(
      [...firstPage.items, ...secondPage.items].map((item) => item.record.sequence),
      Array.from({ length: 16 }, (_, index) => index + 1),
    );
    await first.close();
    await second.close();
  });

  it("backfills the v5 counter before allocating the next durable sequence", async () => {
    const valueSchema = schema();
    const valuePool = pool();
    const first = await persistence(valuePool, valueSchema);
    const input = { ownership, sessionId: "session-backfill", runId: "run-backfill" };
    await first.events.append(event("event-a", "run.started", input.sessionId, input.runId));
    await first.events.append(event("event-b", "turn.started", input.sessionId, input.runId, "2026-01-01T00:00:01.000Z"));
    await first.close();

    const migrations = qualifyTable(valueSchema, "prism_migrations");
    const streams = qualifyTable(valueSchema, "prism_agent_event_streams");
    const index = qualifyTable(valueSchema, "prism_agent_events_run_sequence_idx");
    const retentionIndex = qualifyTable(valueSchema, "prism_agent_events_owner_timestamp_sequence_idx");
    const events = qualifyTable(valueSchema, "prism_agent_events");
    await valuePool.query(
      `DELETE FROM ${migrations} WHERE name IN ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)`,
      [
        "006_agent_event_source",
        "007_agent_event_retention_index",
        "008_session_version",
        "009_run_prompt_version",
        "010_session_links",
        "011_evaluations",
        "012_session_entry_linear",
        "013_session_entry_seq",
        "014_legal_hold_resource_index",
        "015_session_owner_columns",
        "016_store_services",
        "017_drop_unwritten_tables",
        "018_session_search_rowid",
        "019_run_trace_id",
        "020_session_suspended_marker",
        "021_policy_decisions",
        "022_legal_hold_expiry",
        "023_data_keys",
        "024_event_position",
        "025_tool_results",
      ],
    );
    await valuePool.query(`DROP TABLE ${streams}`);
    await valuePool.query(`DROP INDEX ${index}`);
    await valuePool.query(`DROP INDEX ${retentionIndex}`);
    await valuePool.query(`CREATE INDEX prism_agent_events_run_sequence_idx ON ${events} (run_id, sequence)`);

    const reopened = await persistence(valuePool, valueSchema);
    assert.equal(
      (await reopened.events.append(event("event-c", "turn.started", input.sessionId, input.runId, "2026-01-01T00:00:02.000Z"))).sequence,
      3,
    );
    await reopened.close();
  });

  it("fails migration instead of choosing an order for duplicate legacy sequences", async () => {
    const valueSchema = schema();
    const valuePool = pool();
    const first = await persistence(valuePool, valueSchema);
    const input = { ownership, sessionId: "session-duplicate", runId: "run-duplicate" };
    await first.events.append(event("event-a", "run.started", input.sessionId, input.runId));
    await first.close();

    const migrations = qualifyTable(valueSchema, "prism_migrations");
    const streams = qualifyTable(valueSchema, "prism_agent_event_streams");
    const index = qualifyTable(valueSchema, "prism_agent_events_run_sequence_idx");
    const retentionIndex = qualifyTable(valueSchema, "prism_agent_events_owner_timestamp_sequence_idx");
    const events = qualifyTable(valueSchema, "prism_agent_events");
    await valuePool.query(
      `DELETE FROM ${migrations} WHERE name IN ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)`,
      [
        "006_agent_event_source",
        "007_agent_event_retention_index",
        "008_session_version",
        "009_run_prompt_version",
        "010_session_links",
        "011_evaluations",
        "012_session_entry_linear",
        "013_session_entry_seq",
        "014_legal_hold_resource_index",
        "015_session_owner_columns",
        "016_store_services",
        "017_drop_unwritten_tables",
        "018_session_search_rowid",
        "019_run_trace_id",
        "020_session_suspended_marker",
        "021_policy_decisions",
        "022_legal_hold_expiry",
        "023_data_keys",
        "024_event_position",
        "025_tool_results",
      ],
    );
    await valuePool.query(`DROP TABLE ${streams}`);
    await valuePool.query(`DROP INDEX ${index}`);
    await valuePool.query(`DROP INDEX ${retentionIndex}`);
    await valuePool.query(`CREATE INDEX prism_agent_events_run_sequence_idx ON ${events} (run_id, sequence)`);
    await valuePool.query(
      `INSERT INTO ${events} (
      id, session_id, run_id, entry_id, sequence, type, timestamp, event,
      redacted, tenant_id, account_id, user_id, metadata
    ) SELECT $1, session_id, run_id, entry_id, sequence, type, timestamp, event,
      redacted, tenant_id, account_id, user_id, metadata
      FROM ${events} WHERE id = $2`,
      ["event-b", "event-a"],
    );
    await assert.rejects(persistence(valuePool, valueSchema), /unique/i);
  });

  it("purges event counters before deleting a retained session", async () => {
    const store = await persistence(pool(), schema());
    const input = { ownership, sessionId: "session-purge", runId: "run-purge" };
    await store.events.append(event("event-purge", "run.started", input.sessionId, input.runId));
    // A caller-named candidate must be inside the caller's entry scope (plan 241 Task 8).
    await store.append({
      id: "entry-purge",
      sessionId: input.sessionId,
      kind: "label",
      timestamp: "2026-01-01T00:00:00.000Z",
      label: "scope",
      metadata: { ...ownership },
    });
    assert.deepEqual(
      await store.lifecycle.applyRetention({
        ...ownership,
        candidates: [input.sessionId],
        policy: { id: "retention", createdAt: "2026-01-01T00:00:00.000Z" },
      }),
      {
        deleted: [input.sessionId],
        skippedHeld: [],
      },
    );
    assert.equal((await store.events.page(input)).items.length, 0);
    await store.close();
  });

  it("delivers a committed cross-pool append through one LISTEN wake before polling", async () => {
    const valueSchema = schema();
    const subscriber = await persistence(pool(), valueSchema);
    const producer = await persistence(pool(), valueSchema);
    const input = { ownership, sessionId: "session-listen", runId: "run-listen" };
    const iterator = subscriber.events.subscribe(input)[Symbol.asyncIterator]();
    const pending = iterator.next();
    await producer.events.append(event("event-listen", "run.started", input.sessionId, input.runId));
    const received = await Promise.race([
      pending,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("LISTEN wake timed out")), 2000)),
    ]);
    assert.equal(received.value?.record.id, "event-listen");
    await iterator.return?.();
    await subscriber.close();
    await producer.close();
  });

  it("postgres_subscriber_survives_200_busy_runs", async () => {
    // Plan 246 Task 4: wakes are routed by run and collapse into a flag, so other runs' traffic never overflows a subscriber.
    const valueSchema = schema();
    const subscriber = await persistence(pool(), valueSchema);
    const producer = await persistence(pool(), valueSchema);
    const quiet = subscriber.events.subscribe({ ownership, sessionId: "session-quiet", runId: "run-quiet" })[Symbol.asyncIterator]();
    let quietOutcome: string | undefined;
    quiet.next().then(
      () => {
        quietOutcome = "resolved";
      },
      (error: unknown) => {
        quietOutcome = `rejected: ${(error as { code?: string }).code}`;
      },
    );
    const busy = { ownership, sessionId: "session-busy", runId: "run-busy-0" };
    const busyIterator = subscriber.events.subscribe(busy)[Symbol.asyncIterator]();
    const busyIds: string[] = [];
    const draining = (async () => {
      while (true) {
        const next = await busyIterator.next();
        if (next.done) return;
        busyIds.push(next.value.record.id);
      }
    })();
    await new Promise((resolve) => setTimeout(resolve, 100));
    // 200 runs, 3 events each, 8 runs in flight at a time: 600 notifications, far past the old 128-wake queue.
    for (let batch = 0; batch < 200; batch += 8) {
      await Promise.all(
        Array.from({ length: 8 }, async (_, offset) => {
          const run = batch + offset;
          const runId = `run-busy-${run}`;
          await producer.events.append(event(`busy-${run}-start`, "run.started", busy.sessionId, runId));
          await producer.events.append(event(`busy-${run}-turn`, "turn.started", busy.sessionId, runId));
          await producer.events.append(event(`busy-${run}-end`, "run.completed", busy.sessionId, runId));
        }),
      );
    }
    await Promise.race([
      draining,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("busy subscriber did not finish")), 10_000)),
    ]);
    // Spread over seconds, 600 wakes drain between page reads; 200 runs committing together arrive in one read.
    // One transaction NOTIFYs the 200 busy runs' keys, which overflowed the 0.14.x counting queue.
    const burst = await pool().connect();
    try {
      const keys = Array.from({ length: 200 }, (_, run) => wakeKey(busy.sessionId, `run-busy-${run}`));
      await burst.query("BEGIN");
      await burst.query("SELECT pg_notify($1, key) FROM unnest($2::text[]) AS key", ["prism_agent_events", keys]);
      await burst.query("COMMIT");
    } finally {
      burst.release();
    }
    assert.deepEqual(busyIds, ["busy-0-start", "busy-0-turn", "busy-0-end"]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(quietOutcome, undefined, "the quiet run's subscriber is still waiting");
    // return() would queue behind the pending next(); closing the source ends the parked subscription.
    await subscriber.close();
    await producer.close();
  }, 60_000);

  it("uses named indexes for durable replay and exact-owner retention cleanup", async () => {
    const valueSchema = schema();
    const database = pool();
    const store = await persistence(database, valueSchema);
    const input = { ownership, sessionId: "session-plan", runId: "run-plan" };
    await store.events.append(event("event-plan", "run.started", input.sessionId, input.runId));
    const events = qualifyTable(valueSchema, "prism_agent_events");
    const sessions = qualifyTable(valueSchema, "prism_sessions");
    await database.query(
      `INSERT INTO ${sessions} (id, created_at, updated_at)
       SELECT 'noise-session-' || value, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
       FROM generate_series(1, 1000) AS value`,
    );
    await database.query(
      `INSERT INTO ${events} (id, session_id, run_id, sequence, type, timestamp, event, redacted, tenant_id, account_id, user_id)
       SELECT 'noise-event-' || value, 'noise-session-' || value, 'noise-run-' || value, 1, 'turn.started',
              '2026-01-01T00:00:00.000Z', '{}', TRUE, $1, $2, $3
       FROM generate_series(1, 1000) AS value`,
      [ownership.tenantId, ownership.accountId, ownership.userId],
    );
    await database.query(`ANALYZE ${events}`);
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      const plans = await Promise.all([
        client.query(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
           SELECT id FROM ${events}
           WHERE session_id = $1 AND run_id = $2 AND tenant_id = $3
             AND account_id IS NOT DISTINCT FROM $4 AND user_id IS NOT DISTINCT FROM $5 AND redacted = TRUE
           ORDER BY sequence ASC, id ASC LIMIT 100`,
          [input.sessionId, input.runId, ownership.tenantId, ownership.accountId, ownership.userId],
        ),
        client.query(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
           SELECT id FROM ${events}
           WHERE tenant_id = $1 AND account_id = $2 AND user_id = $3
             AND timestamp < $4 AND redacted = TRUE
           ORDER BY timestamp ASC, sequence ASC, id ASC LIMIT 100`,
          [ownership.tenantId, ownership.accountId, ownership.userId, "2026-01-01T00:00:01.000Z"],
        ),
      ]);
      const text = plans.map((plan) => JSON.stringify(plan.rows[0]?.["QUERY PLAN"]));
      assert.match(text[0] ?? "", /prism_agent_events_run_sequence_idx/);
      assert.match(text[1] ?? "", /prism_agent_events_owner_timestamp_sequence_idx/);
      assert.ok(text.every((plan) => !plan.includes("Seq Scan")));
      await client.query("COMMIT");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
      await store.close();
    }
  });
});
