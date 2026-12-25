import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { drain, EVENT_CASES, TENANT, tailEvent, take } from "../../../store-codecs/src/__tests__/event-source-cases.js";
import { createPostgresAgentEventSource, createPostgresPersistence, type PostgresPersistence, qualifyTable } from "../index.js";

const url = process.env.PRISM_TEST_POSTGRES_URL;
const describeLive = url ? describe : describe.skip;

/** Polling is off for these tests: a tail moves only when a notification wakes it. */
async function withStore(run: (store: PostgresPersistence, pool: Pool, schema: string) => Promise<void>): Promise<void> {
  const pool = new Pool({ connectionString: url, max: 10 });
  const schema = `prism_t_${randomUUID().replace(/-/g, "")}`;
  try {
    const store = await createPostgresPersistence({ pool, schema, eventSource: { pollIntervalMs: 60_000 } });
    await run(store, pool, schema);
    await store.close();
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  }
}

describeLive("postgres tenant event tail", () => {
  for (const [name, run] of EVENT_CASES) it(name, () => withStore((store) => run(store)));

  for (const end of ["COMMIT", "ROLLBACK"] as const) {
    it(`tail_waits_for_a_writer_held_open_in_a_transaction (${end})`, () =>
      withStore(async (store, pool, schema) => {
        // The first writer took the lower position and is still open when a second one commits a higher position.
        const client = await pool.connect();
        const held = createPostgresAgentEventSource({ pool: { query: client.query.bind(client) } as unknown as Pool, schema });
        try {
          await client.query("BEGIN");
          await held.append(tailEvent("open", "a"));
          await store.events.append(tailEvent("later", "b"));
          await store.events.append(tailEvent("foreign", "c", { tenantId: "tenant-b" }));

          const tail = store.events.tail({ tenantId: TENANT })[Symbol.asyncIterator]();
          const first = tail.next();
          let settled = false;
          void first.then(() => {
            settled = true;
          });
          // Another tenant's tail does not wait for this writer.
          assert.equal((await take(store.events.tail({ tenantId: "tenant-b" }), 1))[0]?.record.id, "foreign");
          await new Promise((resolve) => setTimeout(resolve, 300));
          assert.equal(settled, false, "the tail must not pass a position that is still being written");
          await client.query(end);
          if (end === "COMMIT") {
            assert.equal((await first).value?.record.id, "open");
            assert.equal((await tail.next()).value?.record.id, "later");
          } else assert.equal((await first).value?.record.id, "later");
          await tail.return?.();
        } finally {
          client.release();
          await held.close();
        }
      }));
  }

  it("tail_misses_nothing_under_concurrent_writers_from_several_pools", () =>
    withStore(async (store, _pool, schema) => {
      const writers = 8;
      const each = 60;
      const pools = [0, 1].map(() => new Pool({ connectionString: url, max: writers }));
      const sources = pools.map((pool) => createPostgresAgentEventSource({ pool, schema }));
      try {
        const read = take(store.events.tail({ tenantId: TENANT, limit: 7 }), writers * each);
        // Writers share runs, so they also wait for each other's row locks: the tail lock must not deadlock with those.
        await Promise.all(
          Array.from({ length: writers }, async (_, writer) => {
            for (let i = 0; i < each; i++) await sources[writer % 2]?.append(tailEvent(`${writer}-${i}`, `run-${(writer + i) % 3}`));
          }),
        );
        const seen = (await read).map((item) => item.record.id);
        assert.equal(new Set(seen).size, writers * each);
        // Each writer's events arrive in the order it wrote them.
        for (let writer = 0; writer < writers; writer++) {
          assert.deepEqual(
            seen.filter((id) => id.startsWith(`${writer}-`)),
            Array.from({ length: each }, (_, i) => `${writer}-${i}`),
          );
        }
      } finally {
        for (const source of sources) await source.close();
        for (const pool of pools) await pool.end();
      }
    }));

  it("a_tail_cursor_works_in_another_process_without_a_shared_secret", () =>
    withStore(async (store, pool, schema) => {
      for (const id of ["1", "2"]) await store.events.append(tailEvent(id, "a"));
      const after = (await take(store.events.tail({ tenantId: TENANT }), 1))[0]?.cursor;
      const other = createPostgresAgentEventSource({ pool, schema });
      assert.deepEqual(
        (await drain(other, after)).map((item) => item.record.id),
        ["2"],
      );
      await other.close();
    }));

  it("a tail reads by the tenant position index", () =>
    withStore(async (store, pool, schema) => {
      const events = qualifyTable(schema, "prism_agent_events");
      await store.events.append(tailEvent("1", "a"));
      const client = await pool.connect();
      const statements: [string, unknown[]][] = [];
      const recorded = {
        query: (sql: string, params: unknown[]) => {
          if (sql.includes(events)) statements.push([sql, params]);
          return client.query(sql, params);
        },
        connect: () => pool.connect(),
      } as unknown as Pool;
      const source = createPostgresAgentEventSource({ pool: recorded, schema });
      try {
        await take(source.tail({ tenantId: TENANT }), 1);
        assert.equal(statements.length, 2);
        await client.query("SET enable_seqscan = off");
        for (const [sql, params] of statements) {
          const plan = (await client.query(`EXPLAIN ${sql}`, params)).rows.map((row) => row["QUERY PLAN"]).join("\n");
          assert.match(plan, /Index Scan (Backward )?using prism_agent_events_tenant_position_idx/, plan);
          assert.doesNotMatch(plan, /Sort/);
        }
      } finally {
        await source.close();
        client.release(true);
      }
    }));
});
