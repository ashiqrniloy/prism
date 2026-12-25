import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AgentEventRecord, RunRecord } from "@arnilo/prism";
import { checkpointResourceId, heldSessionsSql, postgresDialect, storeTables } from "@arnilo/prism-extensions/store-codecs";
import { Pool } from "pg";
import {
  daysFromNow,
  type GovernedHarness,
  type GovernedStore,
  HOLD_CASES,
  RETENTION_POLICY_CASES,
} from "../../../store-codecs/src/__tests__/retention-hold-cases.js";
import { HOLD_LOCK_NAMESPACE, schemaAdvisoryLockKey } from "../identifiers.js";
import { createPostgresPersistence, type PostgresPersistence, type PostgresPersistenceOptions, qualifyTable } from "../index.js";

const url = process.env.PRISM_TEST_POSTGRES_URL;
const describeLive = url ? describe : describe.skip;

type Live = GovernedHarness & { readonly pg: PostgresPersistence; readonly pool: Pool; readonly schema: string };

async function withStore(run: (live: Live) => Promise<void>, options: Partial<PostgresPersistenceOptions> = {}): Promise<void> {
  const pool = new Pool({ connectionString: url, max: 5 });
  const schema = `prism_t_${randomUUID().replace(/-/g, "")}`;
  try {
    const store = await createPostgresPersistence({ pool, schema, ...options });
    await run({
      store: store as unknown as GovernedStore,
      pg: store,
      pool,
      schema,
      sql: async (text, params = []) => {
        let index = 0;
        const bound = text.replace(/\{(\w+)\}/g, (_, table) => qualifyTable(schema, table)).replace(/\?/g, () => `$${++index}`);
        return (await pool.query(bound, [...params])).rows;
      },
    });
    await store.close();
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  }
}

const ownership = { tenantId: "tenant-a", accountId: "account-a", userId: "user-a" };

function event(id: string, sessionId: string, runId: string, timestamp: string): AgentEventRecord {
  return {
    id,
    sessionId,
    runId,
    type: "turn.started",
    timestamp,
    event: { type: "turn.started", sessionId, runId } as unknown as AgentEventRecord["event"],
    redacted: false,
    ...ownership,
  };
}

const eventIds = async (live: Live) => (await live.sql("SELECT id FROM {prism_agent_events} ORDER BY id")).map((row) => row.id);

describeLive("postgres stored retention policies and session expiry", () => {
  for (const [name, run] of RETENTION_POLICY_CASES) it(name, () => withStore(run));
});

describeLive("postgres legal holds in every delete path", () => {
  for (const [name, run] of HOLD_CASES) it(name, () => withStore(run));

  it("event_cleanup_and_sweep_skip_held_sessions_events", () =>
    withStore(
      async (live) => {
        const { store, pg, sql } = live;
        const old = daysFromNow(-10);
        const hold = (resourceKind: "event" | "run" | "session", resourceId: string) =>
          store.lifecycle.putLegalHold({ tenantId: "legal", resourceKind, resourceId, reason: "r" });
        await store.appendEvent(event("a-held-session", "held", "r1", old));
        await store.appendEvent(event("b-held-run", "s", "held-run", old));
        await store.appendEvent(event("c-held-event", "s", "r2", old));
        for (const id of ["d", "e", "f"]) await store.appendEvent(event(id, "s", "r2", old));
        await store.appendEvent(event("g-expired-hold", "s", "r3", old));
        await hold("session", "held");
        await hold("run", "held-run");
        await hold("event", "c-held-event");
        const expired = await hold("event", "g-expired-hold");
        await sql("UPDATE {prism_legal_holds} SET expires_at = ? WHERE id = ?", [daysFromNow(-1), expired.id]);
        await sql("UPDATE {prism_agent_events} SET redacted = TRUE");

        // Two held rows sort first (by run sequence): a batch of 2 still removes 2 unheld ones.
        const cleanup = (limit: number) => pg.events.cleanup({ ownership, before: daysFromNow(-9), limit });
        assert.deepEqual(await cleanup(2), { deleted: 2, skippedHeld: 3 });
        assert.deepEqual(await eventIds(live), ["a-held-session", "b-held-run", "c-held-event", "e", "f"]);
        assert.deepEqual(await pg.events.sweep({ limit: 1 }), { deleted: 2, skippedHeld: 3 });
        assert.deepEqual(await eventIds(live), ["a-held-session", "b-held-run", "c-held-event"]);
        assert.deepEqual(await pg.events.sweep({ signal: AbortSignal.abort() }), { deleted: 0, skippedHeld: 0 });
      },
      { eventSource: { maxRetentionAgeMs: 9 * 86_400_000 } },
    ));

  it("sweep_ranks_held_events_with_the_rest", () =>
    withStore(
      async (live) => {
        const { store, pg } = live;
        for (let i = 1; i <= 5; i++) await store.appendEvent(event(`e${i}`, "s", "r", daysFromNow(0)));
        for (const resourceId of ["e1", "e5"]) {
          await store.lifecycle.putLegalHold({ tenantId: "legal", resourceKind: "event", resourceId, reason: "r" });
        }
        // The run keeps its newest two (e4, e5) and the held e1; e5 is within the limit, so only e1 was skipped.
        assert.deepEqual(await pg.events.sweep(), { deleted: 2, skippedHeld: 1 });
        assert.deepEqual(await eventIds(live), ["e1", "e4", "e5"]);
        assert.deepEqual(await pg.events.sweep(), { deleted: 0, skippedHeld: 1 });
      },
      { eventSource: { maxRetainedEventsPerRun: 2 } },
    ));

  it("every_delete_path_waits_for_a_hold_in_progress", () =>
    withStore(async ({ store, pg, pool, schema }) => {
      const checkpoint = { namespace: "n", key: "k" };
      await store.checkpoints.saveCheckpoint({ ...checkpoint, version: 1, value: 1, ...ownership });
      await store.appendEvent({ ...event("e", "s", "r", daysFromNow(-10)), redacted: true });
      await store.appendRun({ id: "r", sessionId: "s", status: "succeeded", startedAt: daysFromNow(0), ...ownership } as RunRecord);
      await store.feedback.append({ id: "fb", runId: "r", rating: 1, createdAt: daysFromNow(0), ...ownership });
      // A hold insert in progress, for ids no delete has looked at yet.
      const holdTx = await pool.connect();
      await holdTx.query("BEGIN");
      await holdTx.query("SELECT pg_advisory_xact_lock($1, $2)", [HOLD_LOCK_NAMESPACE, schemaAdvisoryLockKey(schema)]);
      await holdTx.query(
        `INSERT INTO ${qualifyTable(schema, "prism_legal_holds")} (id, tenant_id, resource_kind, resource_id, reason, created_at)
         VALUES ('h1', 'legal', 'checkpoint', $1, 'r', now()::text), ('h2', 'legal', 'run', 'r', 'r', now()::text)`,
        [checkpointResourceId(checkpoint)],
      );
      const settled: string[] = [];
      const outcome = (name: string, work: Promise<unknown>) =>
        work.catch((error: { code?: string }) => error.code).finally(() => settled.push(name));
      const deletes = [
        outcome("checkpoint", store.checkpoints.deleteCheckpoint({ ...checkpoint, ...ownership })),
        outcome("feedback", store.feedback.delete({ id: "fb", ...ownership })),
        outcome("cleanup", pg.events.cleanup({ ownership, before: daysFromNow(-1) })),
      ];
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.deepEqual(settled, [], "every delete waits for the hold");
      await holdTx.query("COMMIT");
      holdTx.release();
      assert.deepEqual(await Promise.all(deletes), [
        "ERR_PRISM_LIFECYCLE_HELD",
        "ERR_PRISM_LIFECYCLE_HELD",
        { deleted: 0, skippedHeld: 1 },
      ]);
    }));

  it("a_stricter_default_isolation_level_does_not_let_a_delete_miss_a_hold", () =>
    withStore(async ({ store, schema }) => {
      const strict = new Pool({ connectionString: url, max: 5, options: "-c default_transaction_isolation=repeatable\\ read" });
      const deleting = await createPostgresPersistence({ pool: strict, schema });
      const holding = await strict.connect();
      try {
        assert.equal((await holding.query("SHOW default_transaction_isolation")).rows[0].default_transaction_isolation, "repeatable read");
        for (const id of ["asked", "swept"]) {
          await store.append({
            id: `e-${id}`,
            sessionId: id,
            kind: "label",
            label: "x",
            timestamp: daysFromNow(-10),
            metadata: { ...ownership },
          } as never);
          await store.lifecycle.setSessionExpiry({ ...ownership, sessionId: id, expiresAt: daysFromNow(-1) });
        }
        await holding.query("BEGIN");
        await holding.query("SELECT pg_advisory_xact_lock($1, $2)", [HOLD_LOCK_NAMESPACE, schemaAdvisoryLockKey(schema)]);
        await holding.query(
          `INSERT INTO ${qualifyTable(schema, "prism_legal_holds")} (id, tenant_id, resource_kind, resource_id, reason, created_at)
           VALUES ('h1', 'legal', 'session', 'asked', 'r', now()::text), ('h2', 'legal', 'session', 'swept', 'r', now()::text)`,
        );
        const deletes = [
          deleting.deleteSession("asked", ownership).catch((error: { code?: string }) => error.code),
          deleting.lifecycle.sweep().then(({ deleted, skippedHeld }) => ({ deleted, skippedHeld })),
        ];
        await new Promise((resolve) => setTimeout(resolve, 200));
        await holding.query("COMMIT");
        assert.deepEqual(await Promise.all(deletes), ["ERR_PRISM_SESSION_HELD", { deleted: 0, skippedHeld: 2 }]);
      } finally {
        holding.release();
        await deleting.close();
        await strict.end();
      }
    }));

  it("the held session set of a 20,000-session store stays a hashed lookup", () =>
    withStore(async ({ sql, pool, schema }) => {
      const at = daysFromNow(-100);
      await sql(
        "INSERT INTO {prism_sessions} (id, tenant_id, created_at, updated_at) SELECT 's' || n, 'acme', ?, ? FROM generate_series(1, 20000) n",
        [at, at],
      );
      await sql(
        "INSERT INTO {prism_legal_holds} (id, resource_kind, resource_id, reason, created_at) SELECT 'h' || n, 'session', 's' || n, 'r', ? FROM generate_series(1, 5000) n",
        [at],
      );
      await sql("ANALYZE {prism_sessions}");
      await sql("ANALYZE {prism_legal_holds}");
      const tables = storeTables((table) => qualifyTable(schema, table));
      const plan = (
        await pool.query(
          `EXPLAIN (ANALYZE) SELECT s.id FROM ${tables.sessions} s WHERE s.id NOT IN (${heldSessionsSql(postgresDialect, tables)}) ORDER BY s.updated_at, s.id LIMIT 100`,
        )
      ).rows.map((row) => row["QUERY PLAN"]);
      assert.match(plan.join("\n"), /hashed SubPlan/);
    }));
});
