import { afterAll as after, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  createAgent,
  createMemorySessionStore,
  createSessionIndex,
  rebuildSessionContext,
  SESSION_LINKS_DATA_KEY,
  type SessionEntry,
} from "@arnilo/prism";
import { assertPersistenceSearchQueryParity, mockProvider, storeConformance } from "@arnilo/prism/testing";
import { runRunLedgerConformance } from "@arnilo/prism/testing/run-ledger-conformance";
import {
  assertAppliedPersistenceMigrations,
  assertPersistenceBranchQueryConforms,
  assertPersistenceQueryPaginationConforms,
  assertTenantScopedQueryIsolation,
  createPersistenceMigrationContract,
  evaluationStoreConformance,
  PersistenceLifecycleError,
  PersistenceMigrationError,
  runFeedbackConformance,
} from "@arnilo/prism-extensions/store-codecs";
import { Pool } from "pg";
import {
  assertStoresAgreeThroughSharedBuilders,
  type BuilderParityStore,
} from "../../../store-codecs/src/__tests__/builder-parity-cases.js";
import { assertOwnerColumnsFollowEveryEntry, OWNER_COLUMN_CASES } from "../../../store-codecs/src/__tests__/owner-columns-cases.js";
import { assertSharedStoresConform, type SharedStoreUnderTest } from "../../../store-codecs/src/__tests__/shared-store-cases.js";
import {
  buildMigration001Ddl,
  buildMigration002Ddl,
  buildMigration003Ddl,
  buildMigration004Ddl,
  buildMigration005Ddl,
  buildMigration006Ddl,
  buildRollback015Ddl,
  buildRollback016Ddl,
  buildRollback017Ddl,
  buildRollback018Ddl,
  buildRollback019Ddl,
  buildRollback020Ddl,
  MIGRATION_017_UNWRITTEN_TABLES,
} from "../ddl.js";
import { HOLD_LOCK_NAMESPACE, qualifyTable, quoteIdentifier, schemaAdvisoryLockKey } from "../identifiers.js";
import { createPostgresPersistence } from "../persistence.js";
import { rewindToSchema20 } from "./rewind.js";

const postgresUrl = process.env.PRISM_TEST_POSTGRES_URL;
const describeIntegration = postgresUrl ? describe : describe.skip;

function uniqueSchema(): string {
  return `prism_t_${randomUUID().replace(/-/g, "")}`;
}

describeIntegration("createPostgresPersistence integration", () => {
  const pools: Pool[] = [];

  after(async () => {
    for (const pool of pools.splice(0)) await pool.end();
  });

  function createPool(): Pool {
    const pool = new Pool({ connectionString: postgresUrl, max: 5 });
    pools.push(pool);
    return pool;
  }

  it("stores_agree_through_shared_builders (postgres; plan 261 Task 15)", async () => {
    const store = await createPostgresPersistence({ pool: createPool(), schema: uniqueSchema() });
    await assertStoresAgreeThroughSharedBuilders(store as unknown as BuilderParityStore);
  });

  it("lifecycle_suite_passes_on_both_stores_through_shared_implementation (postgres; plan 261 Task 16)", async () => {
    const store = await createPostgresPersistence({ pool: createPool(), schema: uniqueSchema() });
    await assertSharedStoresConform(store as unknown as SharedStoreUnderTest);
  });

  it("nul_in_message_text_appends_on_postgres and search_finds_text_around_a_nul", async () => {
    const store = await createPostgresPersistence({ pool: createPool(), schema: uniqueSchema() });
    const entry: SessionEntry = {
      id: "first",
      sessionId: "nul",
      timestamp: "2026-01-01T00:00:00.000Z",
      kind: "message",
      message: { role: "assistant", content: [{ type: "text", text: "a\0b" }] },
      metadata: { note: "a\0b" },
    };
    await store.append(entry);
    const [saved] = await store.list(entry.sessionId);
    assert.deepEqual(saved?.message, entry.message);
    assert.deepEqual(saved?.metadata, entry.metadata);
    assert.ok(store.searchSessions);
    const hits = await store.searchSessions({ query: "ab" });
    assert.deepEqual(
      hits.items.map((hit) => hit.sessionId),
      ["nul"],
    );
  });

  it("search_page_reads_leaves_in_one_query", async () => {
    // Plan 261 Task 10: one DISTINCT ON leaf query for the page, not one findLatestLeafId per hit.
    const pool = createPool();
    const store = await createPostgresPersistence({ pool, schema: uniqueSchema() });
    for (let s = 0; s < 25; s++) {
      const sessionId = `page-${String(s).padStart(2, "0")}`;
      const at = `2026-01-01T00:00:${String(s).padStart(2, "0")}`;
      await store.append({
        id: `${sessionId}-root`,
        sessionId,
        timestamp: `${at}.000Z`,
        kind: "message",
        message: { role: "user", content: [{ type: "text", text: `quarterly budget ${s}` }] },
      });
      for (const branch of ["a", "b"]) {
        await store.append({
          id: `${sessionId}-${branch}`,
          sessionId,
          parentId: `${sessionId}-root`,
          timestamp: `${at}.500Z`,
          kind: "message",
          message: { role: "assistant", content: [{ type: "text", text: "noted" }] },
        });
      }
    }
    const texts: string[] = [];
    const query = pool.query.bind(pool) as (...args: unknown[]) => unknown;
    (pool as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
      if (typeof args[0] === "string") texts.push(args[0]);
      return query(...args);
    };
    try {
      for (const q of [{ query: "budget", limit: 20 }, { limit: 20 }]) {
        texts.length = 0;
        const page = await store.searchSessions?.(q);
        assert.equal(page?.items.length, 20);
        assert.equal(texts.filter((text) => text.includes("NOT EXISTS (SELECT 1 FROM")).length, 1, texts.join("\n---\n"));
        assert.equal(texts.length, 2, "the page query and one leaf query");
        for (const hit of page?.items ?? []) {
          assert.equal(hit.leafId, `${hit.sessionId}-b`);
          if (q.query) assert.equal(hit.turn, 1);
        }
      }
    } finally {
      (pool as unknown as { query: unknown }).query = query;
    }
  });

  it("session metadata with NUL remains filterable and mergeable", async () => {
    const store = await createPostgresPersistence({ pool: createPool(), schema: uniqueSchema() });
    const at = "2026-01-01T00:00:00.000Z";
    assert.ok(store.appendSession);
    await store.appendSession({ id: "s", createdAt: at, updatedAt: at, metadata: { note: "a\0b", literal: "\\u0000" } });
    await store.mergeSessionMetadata("s", { title: "c\0d" });
    await assert.rejects(store.mergeSessionMetadata("s", { nested: { "a\0b": true } }), /keys cannot contain NUL/);
    const page = await store.querySessions({ metadataKey: "note" });
    assert.deepEqual(page.items[0]?.metadata, { note: "ab", literal: "\\u0000", title: "cd" });
  });

  it("passes full session-store conformance with reopen and branch reads", async () => {
    const schema = uniqueSchema();
    const pool = createPool();
    await storeConformance(() => createPostgresPersistence({ pool, schema }), {
      reopen: () => createPostgresPersistence({ pool, schema }),
      exerciseConcurrentParentAppend: true,
    });
  });

  it("honors host query limits (plan 239 Task 5)", async () => {
    const schema = uniqueSchema();
    const pool = createPool();
    const queryLimits = { maxListLimit: 1_000, maxSearchLimit: 250, searchSnippetBytes: 64, ftsCandidates: 50 };
    await storeConformance(() => createPostgresPersistence({ pool, schema, queryLimits }), { queryLimits });
  });

  it("tail read stops at the newest compaction in one walk per side and the session matches the whole branch", async () => {
    // Plan 230 Task 3: 300 entries, a compaction at 250 (throughEntryId e229, keeps e230..e249, pins e5).
    const pool = createPool();
    const persistence = await createPostgresPersistence({ pool, schema: uniqueSchema() });
    const sessionId = "tail";
    const ids: string[] = [];
    let parentId: string | undefined;
    for (let index = 0; index < 300; index += 1) {
      const id = `e${index}`;
      const at = new Date(Date.UTC(2026, 0, 1, 0, 0, 0, index)).toISOString();
      const entry: SessionEntry =
        index === 250
          ? {
              id,
              sessionId,
              parentId,
              timestamp: at,
              kind: "compaction",
              summary: "summary",
              data: {
                throughEntryId: "e229",
                keepEntryIds: ["e5", ...Array.from({ length: 20 }, (_, k) => `e${230 + k}`)],
                checkpoint: { version: 1, branchLength: 250, packageState: [], externalState: [], pinnedEntryIds: ["e5"] },
              },
            }
          : { id, sessionId, parentId, timestamp: at, kind: "message", message: { role: "user", content: [{ type: "text", text: id }] } };
      await persistence.append(entry, parentId === undefined ? undefined : { expectedParentId: parentId });
      ids.push(id);
      parentId = id;
    }
    const read = persistence.readBranchPath;
    if (!read) throw new Error("the Postgres store reads branches");
    const tail = await read({ sessionId, leafId: "e299", from: "compaction" });
    assert.deepEqual(
      tail.items.map((entry) => entry.id),
      ["e5", ...ids.slice(229)],
    );
    const agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [mockProvider()], slots: { store: persistence } });
    const session = await agent.session({ id: sessionId });
    assert.deepEqual(await session.messages(), rebuildSessionContext(await persistence.list(sessionId)).messages);
    await persistence.close();
  });

  it("shares filter-only search ordering, scoping, and cursor semantics", async () => {
    const persistence = await createPostgresPersistence({ pool: createPool(), schema: uniqueSchema() });
    await assertPersistenceSearchQueryParity(persistence);
    await persistence.close();
  });

  it("passes run-ledger conformance with reopen and tenant isolation", async () => {
    const schema = uniqueSchema();
    const pool = createPool();
    await runRunLedgerConformance(
      async () => {
        const persistence = await createPostgresPersistence({ pool, schema });
        return {
          ledger: persistence,
          readRuns: async () => (await persistence.queryRuns({})).items,
          readEvents: async () => (await persistence.queryEvents({})).items,
          readToolCalls: async () => (await persistence.queryToolCalls({})).items,
          readUsage: async () => (await persistence.queryUsage({})).items,
        };
      },
      { exerciseReopen: true, exerciseTenantIsolation: true },
    );
  });

  it("queries runs by trace id", async () => {
    const pool = createPool();
    const schema = uniqueSchema();
    const store = await createPostgresPersistence({ pool, schema });
    await store.appendRun({
      id: "run-trace-a",
      sessionId: "trace-session",
      traceId: "trace-a",
      startedAt: "2026-01-01T00:00:00.000Z",
      tenantId: "tenant-a",
    });
    await store.appendRun({
      id: "run-trace-b",
      sessionId: "trace-session",
      traceId: "trace-b",
      startedAt: "2026-01-01T00:00:01.000Z",
      tenantId: "tenant-a",
    });
    const page = await store.queryRuns({ tenantId: "tenant-a", traceId: "trace-a" });
    assert.deepEqual(
      page.items.map((row) => row.id),
      ["run-trace-a"],
    );
    assert.equal(page.items[0]?.traceId, "trace-a");
    assert.equal((await store.queryRuns({ tenantId: "tenant-b", traceId: "trace-a" })).items.length, 0);
    await store.close();
  });

  it("migration_upgrades_existing_database_with_evaluations", async () => {
    const pool = createPool();
    const schema = uniqueSchema();
    await createPostgresPersistence({ pool, schema });
    await pool.query(`DROP TABLE ${qualifyTable(schema, "prism_evaluations")}; DROP TABLE ${qualifyTable(schema, "prism_experiment_reports")};
      DROP INDEX ${quoteIdentifier(schema)}.prism_legal_holds_resource_idx;
      DROP INDEX ${quoteIdentifier(schema)}.prism_tenant_quotas_owner_kind_uidx;
      DROP TABLE ${qualifyTable(schema, "prism_tenant_quota_backup")};
      DELETE FROM ${qualifyTable(schema, "prism_migrations")} WHERE name IN ('011_evaluations', '012_session_entry_linear', '013_session_entry_seq', '014_legal_hold_resource_index', '015_session_owner_columns', '016_store_services', '017_drop_unwritten_tables', '018_session_search_rowid', '019_run_trace_id', '020_session_suspended_marker', '021_policy_decisions', '022_legal_hold_expiry', '023_data_keys', '024_event_position', '025_tool_results')`);
    await pool.query(
      `INSERT INTO ${qualifyTable(schema, "prism_sessions")} (id, created_at, updated_at) VALUES ('old', '2026-01-01', '2026-01-01')`,
    );
    const before = await pool.query(`SELECT name, checksum FROM ${qualifyTable(schema, "prism_migrations")} ORDER BY version`);
    const store = await createPostgresPersistence({ pool, schema });
    assert.equal((await store.querySessions({ id: "old" })).items.length, 1);
    assert.deepEqual(
      (
        await pool.query(
          `SELECT name, checksum FROM ${qualifyTable(schema, "prism_migrations")} WHERE name NOT IN ('011_evaluations', '012_session_entry_linear', '013_session_entry_seq', '014_legal_hold_resource_index', '015_session_owner_columns', '016_store_services', '017_drop_unwritten_tables', '018_session_search_rowid', '019_run_trace_id', '020_session_suspended_marker', '021_policy_decisions', '022_legal_hold_expiry', '023_data_keys', '024_event_position', '025_tool_results') ORDER BY version`,
        )
      ).rows,
      before.rows,
    );
    await store.evaluations.append({
      id: "eval",
      scorerId: "quality",
      status: "scored",
      score: 1,
      sampled: true,
      sessionId: "old",
      createdAt: "2026-10-27T00:00:00Z",
    });
    await store.append({ id: "entry", sessionId: "old", kind: "label", timestamp: "2026-10-27T00:00:00Z", label: "old" });
    assert.equal(await store.deleteSession("old"), true);
    assert.deepEqual((await store.evaluations.query()).items, []);
  });

  it("migration_adds_marker_without_rewriting_entries: a schema-11 database with sibling branches upgrades and reads back identically", async () => {
    // Plan 230 Task 2: migration 012 adds `linear` with a constant default and the partial unique index.
    const pool = createPool();
    const schema = uniqueSchema();
    const entries = qualifyTable(schema, "prism_session_entries");
    await (await createPostgresPersistence({ pool, schema })).close();
    await pool.query(`DROP INDEX ${quoteIdentifier(schema)}.prism_session_entries_linear_parent_unique;
      ALTER TABLE ${entries} DROP COLUMN linear;
      DROP INDEX ${quoteIdentifier(schema)}.prism_legal_holds_resource_idx;
      DELETE FROM ${qualifyTable(schema, "prism_migrations")} WHERE name IN ('012_session_entry_linear', '013_session_entry_seq', '014_legal_hold_resource_index', '015_session_owner_columns', '016_store_services', '017_drop_unwritten_tables', '018_session_search_rowid', '019_run_trace_id', '020_session_suspended_marker', '021_policy_decisions', '022_legal_hold_expiry', '023_data_keys', '024_event_position', '025_tool_results')`);
    await pool.query(
      `INSERT INTO ${qualifyTable(schema, "prism_sessions")} (id, created_at, updated_at) VALUES ('legacy', '2026-01-01', '2026-01-01')`,
    );
    for (const [id, parent] of [
      ["root", null],
      ["left", "root"],
      ["right", "root"],
    ] as const) {
      await pool.query(
        `INSERT INTO ${entries} (id, session_id, parent_id, timestamp, kind, label) VALUES ($1, 'legacy', $2, '2026-01-01T00:00:00.000Z', 'label', $1)`,
        [id, parent],
      );
    }
    const before = (await pool.query(`SELECT * FROM ${entries} ORDER BY id`)).rows;
    const store = await createPostgresPersistence({ pool, schema });
    assert.ok((await store.queryMigrations({})).items.some((row) => row.name === "012_session_entry_linear"));
    const after = (await pool.query(`SELECT * FROM ${entries} ORDER BY id`)).rows as Record<string, unknown>[];
    assert.deepEqual(
      after.map(({ linear: _linear, ...row }) => row),
      before,
      "existing rows are unchanged",
    );
    assert.ok(
      after.every((row) => row.linear === 0),
      "existing rows default to not linear",
    );
    const at = (id: string): SessionEntry => ({
      id,
      parentId: "root",
      sessionId: "legacy",
      timestamp: "2026-01-02T00:00:00.000Z",
      kind: "label",
      label: id,
    });
    await store.append(at("tip-1"), { expectedParentId: "root", tip: true });
    await assert.rejects(
      () => store.append(at("tip-2"), { expectedParentId: "root", tip: true }),
      (error: unknown) =>
        (error as { code?: unknown }).code === "session_append_conflict" &&
        (error as { conflict?: { currentLeafId?: unknown } }).conflict?.currentLeafId !== undefined,
    );
    await store.close();
  });

  // Plan 230 Task 4: one statement per append, `seq` ordering, and migration 013.
  /** A pool whose physical clients count every statement they send. */
  function countingPool(): { pool: Pool; statements: () => number } {
    const pool = createPool();
    let count = 0;
    pool.on("connect", (client) => {
      const query = client.query.bind(client) as (...args: unknown[]) => unknown;
      (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
        count += 1;
        return query(...args);
      };
    });
    return { pool, statements: () => count };
  }

  it("event_append_is_one_statement for durable and legacy events", async () => {
    const { pool, statements } = countingPool();
    const store = await createPostgresPersistence({ pool, schema: uniqueSchema() });
    const sessionId = "s";
    for (const redacted of [true, false]) {
      const runId = redacted ? "durable" : "raw";
      const input = {
        sessionId,
        runId,
        tenantId: "t",
        timestamp: "2026-01-01T00:00:00.000Z",
        type: "run.started",
        event: { type: "run.started", sessionId, runId },
        redacted,
      } as const;
      const before = statements();
      for (let i = 0; i < 100; i++) {
        await store.appendEvent({ ...input, id: runId + i });
      }
      assert.equal(statements() - before, 100);
    }
    await store.close();
  });

  it("run_tool_call_and_usage_rows_are_one_statement_each and ledger_rows_match_the_previous_shape", async () => {
    const { pool, statements } = countingPool();
    const schema = uniqueSchema();
    const store = await createPostgresPersistence({ pool, schema });
    const sessionId = "s";
    const runId = "r";
    const startedAt = "2026-01-01T01:00:00+01:00";
    const before = statements();
    await store.appendRun({ sessionId, id: runId, startedAt });
    assert.equal(statements() - before, 1);
    await store.appendToolCall({
      sessionId,
      runId,
      id: "c",
      toolCallId: "call",
      name: "read",
      arguments: { n: 2 },
      startedAt,
      redacted: true,
    });
    assert.equal(statements() - before, 2);
    await store.appendUsage({ sessionId, runId, id: "u", scope: "run_total", recordedAt: startedAt, usage: { totalTokens: 1 } });
    assert.equal(statements() - before, 3);
    await store.appendEvent({
      sessionId,
      runId,
      id: "e",
      type: "run.started",
      timestamp: startedAt,
      event: { type: "run.started", sessionId, runId },
      redacted: false,
    });
    const rows = [];
    for (const table of ["prism_runs", "prism_tool_calls", "prism_usage", "prism_agent_events", "prism_agent_event_streams"]) {
      rows.push((await pool.query({ text: `SELECT * FROM ${qualifyTable(schema, table)}`, rowMode: "array" })).rows[0]);
    }
    // Columns added later come last: `trace_id` (019) on all four ledger tables, then `position` (024) on events.
    assert.deepEqual(rows, [
      ["r", "s", null, null, null, null, startedAt, null, null, null, null, null, null, null, null, null, null, null, null],
      [
        "c",
        "s",
        "r",
        null,
        "call",
        "read",
        '{"n":2}',
        null,
        null,
        null,
        null,
        null,
        null,
        startedAt,
        null,
        true,
        null,
        null,
        null,
        null,
        null,
      ],
      ["u", "s", "r", null, '{"totalTokens":1}', startedAt, null, null, null, null, "run_total", null, null, null],
      [
        "e",
        "s",
        "r",
        null,
        1,
        "run.started",
        startedAt,
        '{"type":"run.started","sessionId":"s","runId":"r"}',
        false,
        null,
        null,
        null,
        null,
        null,
        "1",
      ],
      ["s", "r", 2, startedAt],
    ]);
    await store.close();
  });

  const msg = (id: string, sessionId: string, parentId?: string, timestamp = "2026-01-01T00:00:00.000Z"): SessionEntry => ({
    id,
    sessionId,
    parentId,
    timestamp,
    kind: "message",
    message: { role: "user", content: [{ type: "text", text: id }] },
  });

  it("append_is_one_round_trip: root, linear, tip, idempotent, and links appends each send one statement", async () => {
    const { pool, statements } = countingPool();
    const persistence = await createPostgresPersistence({ pool, schema: uniqueSchema() });
    const counted = async (run: () => Promise<void>): Promise<number> => {
      const before = statements();
      await run();
      return statements() - before;
    };
    assert.equal(await counted(() => persistence.append(msg("r", "one"))), 1, "root");
    assert.equal(await counted(() => persistence.append(msg("a", "one", "r"), { expectedParentId: "r" })), 1, "linear");
    assert.equal(await counted(() => persistence.append(msg("b", "one", "a"), { expectedParentId: "a", tip: true })), 1, "tip");
    assert.equal(
      await counted(() => persistence.append(msg("c", "one", "b"), { expectedParentId: "b", tip: true, idempotencyKey: "k" })),
      1,
      "tip with an idempotency key",
    );
    const links: SessionEntry = {
      id: "links",
      sessionId: "one",
      parentId: "c",
      timestamp: "2026-01-01T00:00:00.000Z",
      kind: "metadata",
      data: { [SESSION_LINKS_DATA_KEY]: { sessionId: "parent-session", agentId: "agent-1" } },
    };
    assert.equal(await counted(() => persistence.append(links, { expectedParentId: "c", tip: true })), 1, "links entry");
    // The links entry indexes the session row's link columns in the same statement.
    assert.deepEqual(
      (await persistence.listSessions({ parentSessionId: "parent-session", limit: 10 })).items.map((item) => item.sessionId),
      ["one"],
    );
    assert.deepEqual(
      (await persistence.list("one")).map((entry) => entry.id),
      ["r", "a", "b", "c", "links"],
    );
    await persistence.close();
  });

  // Plan 230 Task 5.
  it("append_many_is_one_statement_and_fork_uses_it", async () => {
    const { pool, statements } = countingPool();
    const persistence = await createPostgresPersistence({ pool, schema: uniqueSchema() });
    const appendMany = persistence.appendMany?.bind(persistence);
    if (!appendMany) throw new Error("the Postgres store implements appendMany");
    const linksEntry = (id: string, sessionId: string): SessionEntry => ({
      id,
      sessionId,
      timestamp: "2026-01-01T00:00:00.000Z",
      kind: "metadata",
      data: { [SESSION_LINKS_DATA_KEY]: { sessionId: "batch-parent", agentId: "agent-1" } },
    });
    // 300 entries with equal timestamps: `seq` must follow batch order.
    const batch = [linksEntry("b0", "batch"), ...Array.from({ length: 299 }, (_, i) => msg(`b${i + 1}`, "batch", `b${i}`))];
    const before = statements();
    await appendMany(batch);
    assert.equal(statements() - before, 1, "one statement for the whole batch");
    assert.deepEqual(
      (await persistence.list("batch")).map((entry) => entry.id),
      batch.map((entry) => entry.id),
    );
    assert.deepEqual(
      (await persistence.listSessions({ parentSessionId: "batch-parent", limit: 10 })).items.map((item) => item.sessionId),
      ["batch"],
      "the links entry indexes the session row in the same statement",
    );
    // A rejected batch writes nothing, not even the session row.
    await assert.rejects(appendMany([linksEntry("x0", "rejected"), msg("x1", "rejected", "nowhere")]), (error: unknown) => {
      assert.equal((error as { conflict?: { expectedParentId?: string } }).conflict?.expectedParentId, "nowhere");
      return true;
    });
    assert.deepEqual(await persistence.list("rejected"), []);
    assert.equal((await persistence.listSessions({ parentSessionId: "batch-parent", limit: 10 })).items.length, 1);

    const agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [mockProvider()], slots: { store: persistence } });
    const session = await agent.session({ id: "batch" });
    const forkStart = statements();
    const forked = await session.fork();
    const forkStatements = statements() - forkStart;
    // One branch read plus one batch append; Task 1 measured 30,001 statements for a 5,000-entry fork.
    assert.ok(forkStatements <= 3, `fork sent ${forkStatements} statements`);
    // fork() stamps each copy's `metadata.forkedFrom` with the source entry's id (plan 218.3 Task 4); the rest is identical.
    const source = await persistence.list("batch");
    const copies = await persistence.list(forked.id);
    assert.deepEqual(
      copies.map((entry) => (entry.metadata as { forkedFrom?: readonly string[] } | undefined)?.forkedFrom?.at(-1)),
      source.map((entry) => entry.id),
    );
    const withoutLineage = ({ id: _id, parentId: _parentId, sessionId: _sessionId, metadata, ...rest }: (typeof source)[number]) => {
      const { forkedFrom: _forkedFrom, ...kept } = (metadata ?? {}) as Record<string, unknown>;
      return { ...rest, ...(Object.keys(kept).length ? { metadata: kept } : {}) };
    };
    assert.deepEqual(copies.map(withoutLineage), source.map(withoutLineage));
    assert.deepEqual(await forked.messages(), await session.messages());
    await persistence.close();
  });

  it("append_errors_are_unchanged: missing parent, tip conflict, idempotency duplicate, duplicate id write nothing", async () => {
    const pool = createPool();
    const schema = uniqueSchema();
    const persistence = await createPostgresPersistence({ pool, schema });
    await persistence.append(msg("r", "err"));
    await persistence.append(msg("a", "err", "r"), { expectedParentId: "r", tip: true, idempotencyKey: "k" });
    const conflict = (expect: Record<string, unknown>) => (error: unknown) => {
      assert.equal((error as { name?: unknown }).name, "SessionAppendConflictError");
      assert.equal((error as { code?: unknown }).code, "session_append_conflict");
      const fields = (error as { conflict?: Record<string, unknown> }).conflict ?? {};
      for (const [key, value] of Object.entries(expect)) assert.deepEqual(fields[key], value, key);
      return true;
    };
    await assert.rejects(
      () => persistence.append(msg("x1", "err", "missing"), { expectedParentId: "missing" }),
      conflict({ expectedParentId: "missing" }),
    );
    await assert.rejects(
      () => persistence.append(msg("x2", "err", "r"), { expectedParentId: "r", tip: true }),
      conflict({ expectedParentId: "r", currentLeafId: "a" }),
    );
    await assert.rejects(
      () => persistence.append(msg("x3", "err", "r"), { expectedParentId: "r", idempotencyKey: "k" }),
      conflict({ idempotencyDuplicate: true }),
    );
    await assert.rejects(() => persistence.append(msg("a", "err", "r"), { expectedParentId: "r" }), /Duplicate session entry id: a/);
    // A missing parent never creates the session row.
    await assert.rejects(
      () => persistence.append(msg("y", "ghost", "nope"), { expectedParentId: "nope" }),
      conflict({ expectedParentId: "nope" }),
    );
    assert.equal((await persistence.querySessions({ id: "ghost" })).items.length, 0);
    assert.deepEqual(
      (await persistence.list("err")).map((entry) => entry.id),
      ["r", "a"],
    );
    const search = await pool.query(`SELECT entry_id FROM ${qualifyTable(schema, "prism_session_search")} ORDER BY entry_id`);
    assert.deepEqual(
      search.rows.map((row) => row.entry_id),
      ["a", "r"],
    );
    const keys = await pool.query(`SELECT entry_id FROM ${qualifyTable(schema, "prism_session_append_idempotency")}`);
    assert.deepEqual(
      keys.rows.map((row) => row.entry_id),
      ["a"],
    );
    await persistence.close();
  });

  it("statement_failure_surfaces_the_original_error and writes nothing", async () => {
    const pool = createPool();
    const schema = uniqueSchema();
    const persistence = await createPostgresPersistence({ pool, schema });
    await persistence.append(msg("r", "fail"));
    // A search row that violates its own check fails the statement after the entry insert ran.
    await pool.query(
      `ALTER TABLE ${qualifyTable(schema, "prism_session_search")} ADD CONSTRAINT no_boom CHECK (body IS NULL OR body NOT LIKE '%boom%')`,
    );
    await assert.rejects(
      () => persistence.append(msg("boom", "fail", "r"), { expectedParentId: "r", tip: true }),
      (error: unknown) => (error as { code?: unknown }).code === "23514" && (error as { constraint?: unknown }).constraint === "no_boom",
    );
    assert.deepEqual(
      (await persistence.list("fail")).map((entry) => entry.id),
      ["r"],
    );
    await persistence.append(msg("ok", "fail", "r"), { expectedParentId: "r", tip: true });
    await persistence.close();
  });

  it("seq_orders_entries_written_in_the_same_millisecond", async () => {
    const persistence = await createPostgresPersistence({ pool: createPool(), schema: uniqueSchema() });
    // Ids sort opposite to insertion order, and every timestamp is equal.
    const ids = Array.from({ length: 40 }, (_, index) => `z${String(99 - index).padStart(2, "0")}`);
    let parentId: string | undefined;
    for (const id of ids) {
      await persistence.append(msg(id, "same-ms", parentId), parentId === undefined ? undefined : { expectedParentId: parentId });
      parentId = id;
    }
    assert.deepEqual(
      (await persistence.list("same-ms")).map((entry) => entry.id),
      ids,
    );
    // Two root siblings in one millisecond: the latest leaf is the later insert, not the larger id.
    await persistence.append(msg("b-root", "siblings"));
    await persistence.append(msg("a-root", "siblings"));
    const read = persistence.readBranchPath;
    if (!read) throw new Error("the Postgres store reads branches");
    assert.deepEqual(
      (await read({ sessionId: "siblings" })).items.map((entry) => entry.id),
      ["a-root"],
    );
    await persistence.close();
  });

  it("migration_backfills_seq_in_existing_order: a schema-12 database upgrades, keeps rows, and continues after them", async () => {
    const pool = createPool();
    const schema = uniqueSchema();
    const entries = qualifyTable(schema, "prism_session_entries");
    await (await createPostgresPersistence({ pool, schema })).close();
    await pool.query(`ALTER TABLE ${entries} DROP COLUMN seq;
      DROP INDEX ${quoteIdentifier(schema)}.prism_legal_holds_resource_idx;
      DELETE FROM ${qualifyTable(schema, "prism_migrations")} WHERE name IN ('013_session_entry_seq', '014_legal_hold_resource_index', '015_session_owner_columns', '016_store_services', '017_drop_unwritten_tables', '018_session_search_rowid', '019_run_trace_id', '020_session_suspended_marker', '021_policy_decisions', '022_legal_hold_expiry', '023_data_keys', '024_event_position', '025_tool_results')`);
    await pool.query(
      `INSERT INTO ${qualifyTable(schema, "prism_sessions")} (id, created_at, updated_at) VALUES ('legacy', '2026-01-01', '2026-01-01')`,
    );
    // Insert order differs from both timestamp and id order; same-timestamp rows keep physical order.
    const legacy = [
      ["m", null, "2026-01-01T00:00:00.000Z"],
      ["c", "m", "2026-01-01T00:00:00.001Z"],
      ["x", "c", "2026-01-01T00:00:00.001Z"],
      ["a", "x", "2026-01-01T00:00:00.002Z"],
    ] as const;
    for (const [id, parent, at] of legacy) {
      await pool.query(
        `INSERT INTO ${entries} (id, session_id, parent_id, timestamp, kind, label) VALUES ($1, 'legacy', $2, $3, 'label', $1)`,
        [id, parent, at],
      );
    }
    const before = (await pool.query(`SELECT * FROM ${entries} ORDER BY timestamp ASC, ctid ASC`)).rows as Record<string, unknown>[];
    const store = await createPostgresPersistence({ pool, schema });
    assert.ok((await store.queryMigrations({})).items.some((row) => row.name === "013_session_entry_seq"));
    const after = (await pool.query(`SELECT * FROM ${entries} ORDER BY seq ASC`)).rows as Record<string, unknown>[];
    assert.deepEqual(
      after.map(({ seq: _seq, ...row }) => row),
      before,
      "rows are unchanged and seq follows the old list() order",
    );
    assert.deepEqual(
      after.map((row) => Number(row.seq)),
      [1, 2, 3, 4],
    );
    await store.append(msg("next", "legacy", "a"), { expectedParentId: "a", tip: true });
    assert.deepEqual(
      (await store.list("legacy")).map((entry) => entry.id),
      ["m", "c", "x", "a", "next"],
    );
    assert.equal(Number((await pool.query(`SELECT seq FROM ${entries} WHERE id = 'next'`)).rows[0]?.seq), 5);
    // Re-running 013 (its history row removed, and 014's after it) keeps the attached identity and every seq.
    await pool.query(
      `DELETE FROM ${qualifyTable(schema, "prism_migrations")} WHERE name IN ('013_session_entry_seq', '014_legal_hold_resource_index', '015_session_owner_columns', '016_store_services', '017_drop_unwritten_tables', '018_session_search_rowid', '019_run_trace_id', '020_session_suspended_marker', '021_policy_decisions', '022_legal_hold_expiry', '023_data_keys', '024_event_position', '025_tool_results')`,
    );
    await (await createPostgresPersistence({ pool, schema })).close();
    assert.deepEqual(
      (await pool.query(`SELECT id, seq FROM ${entries} ORDER BY seq`)).rows.map((row) => [row.id, Number(row.seq)]),
      [
        ["m", 1],
        ["c", 2],
        ["x", 3],
        ["a", 4],
        ["next", 5],
      ],
    );
    await store.close();
  });

  it("postgres_evaluation_store_conformance", async () => {
    const pool = createPool();
    const schema = uniqueSchema();
    const store = await createPostgresPersistence({ pool, schema });
    await evaluationStoreConformance(() => store);
    const reopened = await createPostgresPersistence({ pool, schema });
    assert.equal(
      (await reopened.evaluations.query({ tenantId: "eval-tenant", accountId: "eval-account", userId: "eval-user" })).items.length,
      4,
    );
    const plan = await pool.query(`EXPLAIN SELECT * FROM ${qualifyTable(schema, "prism_evaluations")}
      WHERE tenant_id = 'eval-tenant' AND account_id = 'eval-account' AND user_id = 'eval-user'
      ORDER BY created_at, id LIMIT 10`);
    assert.match(plan.rows.map((row) => row["QUERY PLAN"]).join("\n"), /prism_evaluations_owner_created_idx/);
  });

  it("persists ownership-scoped run feedback across instances", async () => {
    const schema = uniqueSchema();
    const pool = createPool();
    const persistence = await createPostgresPersistence({ pool, schema });
    await persistence.appendRun({
      id: "feedback-run-a",
      sessionId: "feedback-session",
      startedAt: "2026-01-01T00:00:00Z",
      tenantId: "feedback-tenant",
      userId: "feedback-user",
    });
    await runFeedbackConformance(() => persistence.feedback);
    const reopened = await createPostgresPersistence({ pool, schema });
    assert.equal((await reopened.feedback.query({ tenantId: "feedback-tenant", userId: "feedback-user" })).items.length, 1);
  });

  it("keeps session activity monotonic across run, usage, and event writes", async () => {
    const pool = createPool();
    const schema = uniqueSchema();
    const persistence = await createPostgresPersistence({ pool, schema });
    const appendSession = persistence.appendSession;
    if (!appendSession) throw new Error("appendSession required");
    const sessionId = "activity-session";
    const old = "2026-01-01T00:00:00.000Z";
    const recent = "2026-01-03T00:00:00.001Z";
    await appendSession({
      id: sessionId,
      tenantId: "tenant-a",
      createdAt: old,
      updatedAt: "2026-01-01T01:00:00+01:00",
      metadata: { title: "first" },
    });
    assert.equal((await persistence.querySessions({ id: sessionId })).items[0]?.updatedAt, old);
    await persistence.appendRun({ id: "new-run", sessionId, startedAt: recent });
    await persistence.appendUsage({
      id: "older-usage",
      sessionId,
      runId: "new-run",
      scope: "run_total",
      recordedAt: "2026-01-03T00:30:00+01:00",
      usage: { totalTokens: 1 },
    });
    await persistence.appendEvent({
      id: "older-event",
      sessionId,
      runId: "new-run",
      tenantId: "tenant-a",
      timestamp: old,
      type: "run.started",
      redacted: true,
      event: { type: "run.started", sessionId, runId: "new-run" },
    });
    assert.equal((await persistence.querySessions({ id: sessionId, tenantId: "tenant-a" })).items[0]?.updatedAt, recent);

    // A pre-existing non-canonical row must compare as an instant, not lexically.
    const legacy = "2026-01-03T01:00:00.001+01:00";
    await pool.query(`UPDATE "${schema}".prism_sessions SET updated_at = $1 WHERE id = $2`, [legacy, sessionId]);
    await persistence.appendRun({ id: "older-run", sessionId, startedAt: "2026-01-03T00:00:00.000Z" });
    assert.equal((await persistence.querySessions({ id: sessionId })).items[0]?.updatedAt, legacy);

    // Metadata CAS remains caller-authoritative, including an explicit backdated timestamp.
    assert.deepEqual(
      await appendSession({
        id: sessionId,
        tenantId: "tenant-a",
        createdAt: old,
        updatedAt: old,
        expectedVersion: 1,
        metadata: { title: "second" },
      }),
      { version: 2 },
    );
    assert.equal((await persistence.querySessions({ id: sessionId })).items[0]?.updatedAt, old);
    await Promise.all([
      persistence.appendRun({ id: "racing-new", sessionId, startedAt: "2026-01-04T00:00:00.000Z" }),
      persistence.appendUsage({
        id: "racing-old",
        sessionId,
        runId: "new-run",
        scope: "run_total",
        recordedAt: old,
        usage: { totalTokens: 1 },
      }),
    ]);
    await persistence.appendUsage({
      id: "same-instant",
      sessionId,
      runId: "new-run",
      scope: "run_total",
      recordedAt: "2026-01-04T01:00:00+01:00",
      usage: { totalTokens: 1 },
    });
    await persistence.appendUsage({
      id: "newer-millisecond",
      sessionId,
      runId: "new-run",
      scope: "run_total",
      recordedAt: "2026-01-04T01:00:00.002+01:00",
      usage: { totalTokens: 1 },
    });
    await persistence.appendEvent({
      id: "newer-event",
      sessionId,
      runId: "new-run",
      tenantId: "tenant-a",
      timestamp: "2026-01-04T00:00:00.003Z",
      type: "turn.started",
      redacted: true,
      event: {
        type: "turn.started",
        sessionId,
        runId: "new-run",
        turn: 1,
        metadata: { providerId: "mock", model: { provider: "mock", model: "demo" } },
      },
    });
    const current = (await persistence.querySessions({ id: sessionId, tenantId: "tenant-a" })).items[0];
    assert.equal(current?.updatedAt, "2026-01-04T00:00:00.003Z");
    assert.deepEqual(current?.metadata, { title: "second" });
    assert.equal((await persistence.querySessions({ id: sessionId, tenantId: "tenant-b" })).items.length, 0);
    await assert.rejects(appendSession({ id: "invalid-time", createdAt: old, updatedAt: "2026-01-04T00:00:00" }), RangeError);
    assert.equal((await persistence.querySessions({ id: "invalid-time" })).items.length, 0);
  });

  it("exposes durable generic checkpoints across persistence instances", async () => {
    const schema = uniqueSchema();
    const pool = createPool();
    const first = await createPostgresPersistence({ pool, schema });
    await first.checkpoints.saveCheckpoint({
      namespace: "workflow",
      key: "wf/run",
      version: 1,
      value: { status: "running" },
      metadata: { gitCommit: "abc123", docVersion: "v12" },
      tenantId: "tenant-a",
    });
    const reopened = await createPostgresPersistence({ pool, schema });
    assert.deepEqual((await reopened.checkpoints.loadCheckpoint({ namespace: "workflow", key: "wf/run", tenantId: "tenant-a" }))?.value, {
      status: "running",
    });
    assert.deepEqual(
      (await reopened.checkpoints.loadCheckpoint({ namespace: "workflow", key: "wf/run", tenantId: "tenant-a" }))?.metadata,
      { gitCommit: "abc123", docVersion: "v12" },
    );
    // Plan 080 Task 3: a foreign scope is a miss and a foreign write is a generic
    // CAS conflict; neither distinguishes "other tenant owns this key" from "missing".
    assert.equal(await reopened.checkpoints.loadCheckpoint({ namespace: "workflow", key: "wf/run", tenantId: "tenant-b" }), null);
    await assert.rejects(
      reopened.checkpoints.saveCheckpoint({
        namespace: "workflow",
        key: "wf/run",
        version: 9,
        value: { status: "evil" },
        tenantId: "tenant-b",
      }),
      /compare-and-swap failed/,
    );
    await reopened.checkpoints.saveCheckpoint({
      namespace: "workflow",
      key: "wf/run",
      version: 2,
      expectedVersion: 1,
      fencingToken: 2,
      value: { status: "claimed" },
      tenantId: "tenant-a",
    });
    await assert.rejects(
      reopened.checkpoints.saveCheckpoint({
        namespace: "workflow",
        key: "wf/run",
        version: 3,
        expectedVersion: 2,
        fencingToken: 1,
        value: null,
        tenantId: "tenant-a",
      }),
      /fencing token/,
    );
  });

  it("coordinates atomic leases across persistence instances", async () => {
    const schema = uniqueSchema();
    const pool = createPool();
    const first = await createPostgresPersistence({ pool, schema });
    const second = await createPostgresPersistence({ pool, schema });
    const claim1 = await first.leases.tryAcquireLease({
      namespace: "workflow",
      key: "wf/run",
      ownerId: "worker-a",
      ttlMs: 3000,
      tenantId: "tenant-a",
    });
    assert.ok(claim1);
    assert.equal(
      await second.leases.tryAcquireLease({ namespace: "workflow", key: "wf/run", ownerId: "worker-b", ttlMs: 3000, tenantId: "tenant-a" }),
      null,
    );
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Date.parse(claim1.expiresAt) - Date.now()) + 30));
    const claim2 = await second.leases.tryAcquireLease({
      namespace: "workflow",
      key: "wf/run",
      ownerId: "worker-b",
      ttlMs: 100,
      tenantId: "tenant-a",
    });
    assert.ok(claim2);
    assert.equal(claim2.fencingToken, claim1.fencingToken + 1);
  });

  it("applies migrations once and matches shared schema on reopen", async () => {
    const schema = uniqueSchema();
    const pool = createPool();
    const first = await createPostgresPersistence({ pool, schema });
    const firstMigrations = await first.queryMigrations({});
    assert.deepEqual(firstMigrations.items.map((row) => row.name).sort(), [
      "001_init",
      "002_usage_scope",
      "003_run_feedback",
      "004_session_search",
      "005_lifecycle_hold_quota",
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
    ]);

    const reopened = await createPostgresPersistence({ pool, schema });
    const secondMigrations = await reopened.queryMigrations({});
    assert.deepEqual(
      secondMigrations.items.map((row) => row.name),
      firstMigrations.items.map((row) => row.name),
    );
    await reopened.close();
  });

  it("backfills complete legacy migration checksums and rejects shape drift", async () => {
    const schema = uniqueSchema();
    const pool = createPool();
    await createPostgresPersistence({ pool, schema });
    await pool.query(`UPDATE ${qualifyTable(schema, "prism_migrations")} SET checksum = NULL`);
    const backfilled = await createPostgresPersistence({ pool, schema });
    assert.equal(
      (await backfilled.queryMigrations({})).items.every((row) => typeof row.checksum === "string" && row.checksum.length === 64),
      true,
    );
    await pool.query(`DROP INDEX ${quoteIdentifier(schema)}.${quoteIdentifier("prism_usage_session_scope_recorded_idx")}`);
    await assert.rejects(createPostgresPersistence({ pool, schema }), /missing required index/);
  });

  it("upgrades an older shipped schema (v6) to the current contract without rewriting history", async () => {
    const schema = uniqueSchema();
    const pool = createPool();
    const contract = createPersistenceMigrationContract();
    // Simulate a store shipped before the v7 retention index: apply DDL for steps 001-006
    // and seed checksum-protected migration history rows exactly as the adapter would.
    const ddlBuilders = [
      buildMigration001Ddl,
      buildMigration002Ddl,
      buildMigration003Ddl,
      buildMigration004Ddl,
      buildMigration005Ddl,
      buildMigration006Ddl,
    ];
    for (let index = 0; index < 6; index += 1) {
      const step = contract.steps[index];
      const buildDdl = ddlBuilders[index];
      assert.ok(step, `migration step ${index} exists`);
      assert.ok(buildDdl, `migration ${index} has a DDL builder`);
      await pool.query(buildDdl(schema));
      await pool.query(
        `INSERT INTO ${qualifyTable(schema, "prism_migrations")} (id, name, version, applied_at, applied_by, checksum)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), step.name, String(step.version), new Date(Date.now() + step.version).toISOString(), "test-seed", step.checksum],
      );
    }

    const upgraded = await createPostgresPersistence({ pool, schema });
    const rows = (await upgraded.queryMigrations({})).items;
    assert.deepEqual(
      rows.map((row) => row.name),
      contract.steps.map((step) => step.name),
    );
    assert.equal(
      rows.every((row) => typeof row.checksum === "string" && row.checksum.length === 64 && row.checksum !== ""),
      true,
      "upgraded history must keep intact SHA-256 checksums",
    );

    // Idempotent re-run: reopening must not rewrite or duplicate history.
    const reopened = await createPostgresPersistence({ pool, schema });
    assert.deepEqual((await reopened.queryMigrations({})).items, rows);
    await reopened.close();
    await upgraded.close();
  });

  it("refuses foreign or corrupt migration history with no partial apply", async () => {
    const schema = uniqueSchema();
    const pool = createPool();
    const contract = createPersistenceMigrationContract();
    const ddlBuilders = [
      buildMigration001Ddl,
      buildMigration002Ddl,
      buildMigration003Ddl,
      buildMigration004Ddl,
      buildMigration005Ddl,
      buildMigration006Ddl,
    ];
    for (let index = 0; index < 6; index += 1) {
      const step = contract.steps[index];
      const buildDdl = ddlBuilders[index];
      assert.ok(step, `migration step ${index} exists`);
      assert.ok(buildDdl, `migration ${index} has a DDL builder`);
      await pool.query(buildDdl(schema));
      await pool.query(
        `INSERT INTO ${qualifyTable(schema, "prism_migrations")} (id, name, version, applied_at, applied_by, checksum)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), step.name, String(step.version), new Date(Date.now() + step.version).toISOString(), "test-seed", step.checksum],
      );
    }
    // Foreign row: a migration the contract does not know.
    await pool.query(
      `INSERT INTO ${qualifyTable(schema, "prism_migrations")} (id, name, version, applied_at, applied_by, checksum)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), "999_foreign", "999", new Date(Date.now() + 999).toISOString(), "test-seed", "0".repeat(64)],
    );
    await assert.rejects(createPostgresPersistence({ pool, schema }), /does not match|unknown rows/);
    // No partial apply: history is unchanged and no v7 retention index was created.
    const history = await pool.query(`SELECT name FROM ${qualifyTable(schema, "prism_migrations")} ORDER BY applied_at ASC, id ASC`);
    assert.equal(history.rowCount, 7);
    const index = await pool.query(`SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname = 'prism_agent_events_retention_idx'`, [
      schema,
    ]);
    assert.equal(index.rowCount, 0, "refused migration must not apply partial DDL");

    // Corrupt checksum on a known row is also refused, leaving history untouched.
    const corruptSchema = uniqueSchema();
    const corruptPool = createPool();
    await createPostgresPersistence({ pool: corruptPool, schema: corruptSchema });
    await corruptPool.query(`UPDATE ${qualifyTable(corruptSchema, "prism_migrations")} SET checksum = 'deadbeef'`);
    await assert.rejects(createPostgresPersistence({ pool: corruptPool, schema: corruptSchema }), /checksum mismatch/);
    const after = await corruptPool.query(
      `SELECT checksum FROM ${qualifyTable(corruptSchema, "prism_migrations")} WHERE name = '001_init'`,
    );
    assert.equal(after.rows[0]?.checksum, "deadbeef", "refused migration must not rewrite corrupt history");
  });

  it("honors entry pagination cursors without overlap", async () => {
    const schema = uniqueSchema();
    const persistence = await createPostgresPersistence({ pool: createPool(), schema });
    await assertPersistenceQueryPaginationConforms({
      seedEntries: async (entries) => {
        for (const entry of entries) {
          await persistence.append(entry);
        }
      },
      queryEntries: (query) => persistence.queryEntries(query),
    });
    await persistence.close();
  });

  it("limits SQL branch-path pages while preserving root-to-leaf offset cursors", async () => {
    const pool = createPool();
    const schema = uniqueSchema();
    const persistence = await createPostgresPersistence({ pool, schema });
    if (!persistence.readBranchPath) throw new Error("readBranchPath required");
    const queryPool = pool.query.bind(pool);
    const counts: number[] = [];
    const sql: string[] = [];
    pool.query = ((text: string, params?: unknown[]) =>
      queryPool(text, params).then((result) => {
        if (text.includes("WITH RECURSIVE branch_path")) {
          sql.push(text);
          counts.push(result.rows.length);
        }
        return result;
      })) as typeof pool.query;
    for (let i = 0; i < 300; i++) {
      await persistence.append({
        id: `entry-${i}`,
        sessionId: "long-branch",
        parentId: i ? `entry-${i - 1}` : undefined,
        timestamp: "2026-01-01T00:00:00.000Z",
        kind: "label",
        label: `${i}`,
      });
    }
    await pool.query(`ANALYZE ${qualifyTable(schema, "prism_session_entries")}`);
    const query = { sessionId: "long-branch", leafId: "entry-299", limit: 2 };
    const first = await persistence.readBranchPath(query);
    assert.deepEqual(
      first.items.map((entry) => entry.id),
      ["entry-0", "entry-1"],
    );
    assert.equal(first.nextCursor, "2");
    assert.deepEqual(
      (await persistence.readBranchPath({ ...query, cursor: first.nextCursor })).items.map((entry) => entry.id),
      ["entry-2", "entry-3"],
    );
    const deep = await persistence.readBranchPath({ ...query, cursor: "296" });
    assert.deepEqual(
      deep.items.map((entry) => entry.id),
      ["entry-296", "entry-297"],
    );
    assert.equal(deep.nextCursor, "298");
    const last = await persistence.readBranchPath({ ...query, cursor: deep.nextCursor });
    assert.deepEqual(
      last.items.map((entry) => entry.id),
      ["entry-298", "entry-299"],
    );
    assert.equal(last.nextCursor, undefined);
    assert.deepEqual(counts.slice(0, 4), [3, 3, 3, 2]);
    assert.ok(sql.every((text) => /LIMIT \$4 OFFSET \$5/.test(text)));
    assert.deepEqual((await persistence.readBranchPath({ ...query, cursor: "300" })).items, []);
    assert.deepEqual((await persistence.readBranchPath({ ...query, cursor: String(Number.MAX_SAFE_INTEGER) })).items, []);
    assert.deepEqual((await persistence.readBranchPath({ sessionId: "foreign", leafId: query.leafId, limit: 2 })).items, []);
    assert.deepEqual((await persistence.readBranchPath({ ...query, leafId: "missing" })).items, []);
    for (const cursor of ["", "1e3", "9007199254740992", "-1", "9".repeat(10_000)]) {
      await assert.rejects(persistence.readBranchPath({ ...query, cursor }), /Invalid branch pagination cursor/);
    }
    await assert.rejects(persistence.readBranchPath({ ...query, limit: 0 }), RangeError);
    assert.equal((await persistence.readBranchPath({ sessionId: query.sessionId, leafId: query.leafId })).items.length, 300);
  }, 15_000);

  it("filters and keyset-paginates branch entry queries", async () => {
    const persistence = await createPostgresPersistence({ pool: createPool(), schema: uniqueSchema() });
    await assertPersistenceBranchQueryConforms({
      seedEntries: async (entries) => {
        for (const entry of entries) await persistence.append(entry);
      },
      queryEntries: (query) => persistence.queryEntries(query),
    });
    await persistence.close();
  });

  it("scopes ordinary and leaf entry queries to the owning session", async () => {
    const persistence = await createPostgresPersistence({ pool: createPool(), schema: uniqueSchema() });
    const appendSession = persistence.appendSession;
    if (!appendSession) throw new Error("appendSession required");
    const timestamp = "2026-01-01T00:00:00.000Z";
    for (const [sessionId, tenantId, accountId, userId] of [
      ["session-a", "tenant-a", "account-a", "user-a"],
      ["session-b", "tenant-b", "account-b", "user-b"],
    ] as const) {
      await appendSession({ id: sessionId, tenantId, accountId, userId, createdAt: timestamp, updatedAt: timestamp });
      // Stamped as the kernel stamps entries; the owner columns index the stamps (plan 246 Task 1).
      const metadata = { tenantId, accountId, userId };
      await persistence.append({ id: `${sessionId}-root`, sessionId, timestamp, kind: "label", label: "root", metadata });
      await persistence.append({
        id: `${sessionId}-leaf`,
        sessionId,
        parentId: `${sessionId}-root`,
        timestamp,
        kind: "label",
        label: "leaf",
        metadata,
      });
    }
    const own = { sessionId: "session-a", tenantId: "tenant-a", accountId: "account-a", userId: "user-a" };
    async function assertEmpty(query: Parameters<typeof persistence.queryEntries>[0]) {
      const page = await persistence.queryEntries(query);
      assert.deepEqual(page.items, []);
      assert.equal(page.nextCursor, undefined);
    }
    const first = await persistence.queryEntries({ ...own, limit: 1 });
    assert.deepEqual(
      first.items.map((entry) => entry.id),
      ["session-a-leaf"],
    );
    assert.ok(first.nextCursor);
    assert.deepEqual(
      (await persistence.queryEntries({ ...own, limit: 1, cursor: first.nextCursor })).items.map((entry) => entry.id),
      ["session-a-root"],
    );
    assert.deepEqual(
      (await persistence.queryEntries({ ...own, leafId: "session-a-leaf" })).items.map((entry) => entry.id),
      ["session-a-leaf", "session-a-root"],
    );
    assert.deepEqual(
      (await persistence.queryEntries({ tenantId: "tenant-a" })).items.map((entry) => entry.sessionId),
      ["session-a", "session-a"],
    );
    assert.equal((await persistence.queryEntries({ sessionId: "session-a" })).items.length, 2);
    assert.equal((await persistence.queryEntries({ sessionId: "session-a", leafId: "session-a-leaf" })).items.length, 2);
    for (const mismatch of [
      { tenantId: "tenant-b" },
      { accountId: "account-b" },
      { userId: "user-b" },
      { tenantId: "" },
      { ...own, userId: "user-b" },
      { tenantId: "' OR '1'='1" },
    ]) {
      await assertEmpty({ sessionId: "session-a", ...mismatch });
      await assertEmpty({ sessionId: "session-a", leafId: "session-a-leaf", ...mismatch });
    }
    await assertEmpty({ ...own, sessionId: "session-b" });
    await assertEmpty({ tenantId: "tenant-a", accountId: "account-b" });
    await assertEmpty({ ...own, leafId: "session-b-leaf" });
    await assertEmpty({ ...own, sessionId: "session-a' OR 1=1 --" });
    await persistence.append({
      id: "cross-session-parent",
      sessionId: "session-a",
      parentId: "session-b-root",
      timestamp,
      kind: "label",
      metadata: { tenantId: "tenant-a", accountId: "account-a", userId: "user-a" },
    });
    assert.deepEqual(
      (await persistence.queryEntries({ ...own, leafId: "cross-session-parent" })).items.map((entry) => entry.id),
      ["cross-session-parent"],
    );
    await persistence.close();
  });

  it("isolates tenant-scoped run queries", async () => {
    const schema = uniqueSchema();
    const persistence = await createPostgresPersistence({ pool: createPool(), schema });
    await persistence.appendRun({
      id: "run-a",
      sessionId: "tenant-session-a",
      status: "running",
      startedAt: "2026-01-01T00:00:00.000Z",
      tenantId: "tenant-a",
    });
    await persistence.appendRun({
      id: "run-b",
      sessionId: "tenant-session-b",
      status: "running",
      startedAt: "2026-01-01T00:00:00.000Z",
      tenantId: "tenant-b",
    });

    await assertTenantScopedQueryIsolation(async (tenantId) => {
      const page = await persistence.queryRuns({ tenantId });
      return page.items.map((row) => ({ id: row.id, tenantId: row.tenantId }));
    });
    await persistence.close();
  });

  it("round-trips the prompt provenance ref on run rows", async () => {
    const schema = uniqueSchema();
    const persistence = await createPostgresPersistence({ pool: createPool(), schema });
    const ref = { name: "support-agent", version: 7, hash: `sha256:${"b".repeat(64)}` };
    await persistence.appendRun({
      id: "run-prompt",
      sessionId: "prompt-session",
      status: "succeeded",
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:01.000Z",
      promptVersion: ref,
    });
    await persistence.appendRun({
      id: "run-plain",
      sessionId: "prompt-session",
      status: "succeeded",
      startedAt: "2026-01-01T00:00:02.000Z",
      finishedAt: "2026-01-01T00:00:03.000Z",
    });
    const page = await persistence.queryRuns({ sessionId: "prompt-session" });
    assert.deepEqual(page.items.find((row) => row.id === "run-prompt")?.promptVersion, ref);
    assert.equal(page.items.find((row) => row.id === "run-plain")?.promptVersion, undefined);
    await persistence.close();
  });

  it("binds injection-like session ids and idempotency keys as parameters", async () => {
    const schema = uniqueSchema();
    const persistence = await createPostgresPersistence({ pool: createPool(), schema });
    const maliciousSession = `sess'; DROP TABLE prism_session_entries; --`;
    const maliciousKey = `' OR '1'='1`;
    await persistence.append(
      {
        id: "inj-root",
        sessionId: maliciousSession,
        timestamp: "2026-01-01T00:00:00.000Z",
        kind: "label",
        label: "safe",
      },
      { idempotencyKey: maliciousKey },
    );
    await assert.doesNotReject(async () => {
      await persistence.append(
        {
          id: "inj-child",
          parentId: "inj-root",
          sessionId: maliciousSession,
          timestamp: "2026-01-01T00:00:01.000Z",
          kind: "label",
          label: "still-safe",
        },
        { expectedParentId: "inj-root", idempotencyKey: maliciousKey },
      );
    });
    const relisted = await persistence.list(maliciousSession);
    assert.equal(relisted.length, 2);
    await persistence.close();
  });

  it("serializes concurrent migration setup via advisory locks", async () => {
    const schema = uniqueSchema();
    const pool = createPool();
    await Promise.all([
      createPostgresPersistence({ pool, schema }),
      createPostgresPersistence({ pool, schema }),
      createPostgresPersistence({ pool, schema }),
    ]);
    const persistence = await createPostgresPersistence({ pool, schema });
    const migrations = await persistence.queryMigrations({});
    // Every canonical migration is applied once, even under concurrent setup.
    assert.equal(migrations.items.length, createPersistenceMigrationContract().steps.length);
    await persistence.close();
  });

  it("upserts session records and filters querySessions by id and metadata key under ownership", async () => {
    const schema = uniqueSchema();
    const pool = createPool();
    const persistence = await createPostgresPersistence({ pool, schema });
    const now = new Date().toISOString();
    const appendSession = persistence.appendSession;
    assert.ok(appendSession, "appendSession is part of the production persistence contract");

    await appendSession.call(persistence, {
      id: "conv-1",
      tenantId: "tenant-a",
      userId: "user-1",
      createdAt: now,
      updatedAt: now,
      metadata: { prismConversation: { state: "active", title: "first" } },
    });
    await appendSession.call(persistence, {
      id: "conv-2",
      tenantId: "tenant-a",
      userId: "user-1",
      createdAt: now,
      updatedAt: now,
      metadata: { prismConversation: { state: "active" } },
    });
    await appendSession.call(persistence, { id: "plain-1", tenantId: "tenant-a", userId: "user-1", createdAt: now, updatedAt: now });

    // Upsert updates metadata/updatedAt but never ownership columns.
    await appendSession.call(persistence, {
      id: "conv-1",
      tenantId: "tenant-evil",
      userId: "user-evil",
      createdAt: now,
      updatedAt: "2026-01-01T00:00:00.000Z",
      metadata: { prismConversation: { state: "archived", title: "updated" } },
    });
    const byId = await persistence.querySessions({ id: "conv-1", tenantId: "tenant-a", userId: "user-1" });
    assert.equal(byId.items.length, 1);
    assert.equal(byId.items[0]?.tenantId, "tenant-a");
    assert.equal(byId.items[0]?.userId, "user-1");
    assert.equal(byId.items[0]?.updatedAt, "2026-01-01T00:00:00.000Z");
    assert.deepEqual(byId.items[0]?.metadata, { prismConversation: { state: "archived", title: "updated" } });

    const marked = await persistence.querySessions({ tenantId: "tenant-a", userId: "user-1", metadataKey: "prismConversation" });
    assert.deepEqual(marked.items.map((item) => item.id).sort(), ["conv-1", "conv-2"]);

    const foreign = await persistence.querySessions({ tenantId: "tenant-a", userId: "user-2", metadataKey: "prismConversation" });
    assert.equal(foreign.items.length, 0);

    await assert.rejects(
      () => persistence.querySessions({ tenantId: "tenant-a", metadataKey: "bad\"'; DROP TABLE prism_sessions;--" }),
      RangeError,
    );

    await persistence.close();
  });

  // Plan 246 Task 1: the owner columns index the entry stamps, written in the append statement itself.
  describe("owner columns", () => {
    const stamped = (sessionId: string, n: number, tenantId: string): SessionEntry => ({
      id: `${sessionId}-e${n}`,
      sessionId,
      parentId: n > 0 ? `${sessionId}-e${n - 1}` : undefined,
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(),
      kind: "message",
      message: { role: "user", content: [{ type: "text", text: "budget review" }] },
      metadata: { tenantId },
    });
    async function openOwned() {
      const pool = createPool();
      const schema = uniqueSchema();
      const persistence = await createPostgresPersistence({ pool, schema });
      const owner = async (sessionId: string) => {
        const row = (
          await pool.query(`SELECT tenant_id, account_id, user_id FROM ${qualifyTable(schema, "prism_sessions")} WHERE id = $1`, [
            sessionId,
          ])
        ).rows[0] as { tenant_id: string | null; account_id: string | null; user_id: string | null };
        return { tenantId: row.tenant_id, accountId: row.account_id, userId: row.user_id };
      };
      return { persistence, owner };
    }

    it("postgres_scoped_search_finds_kernel_written_session", async () => {
      const { persistence } = await openOwned();
      await persistence.append(stamped("sess-A", 0, "tenantA"));
      await persistence.append(stamped("sess-B", 0, "tenantB"));
      const scoped = createSessionIndex(persistence, { ownership: { tenantId: "tenantA" } });
      assert.deepEqual(
        (await scoped.search({ query: "budget" })).items.map((hit) => hit.sessionId),
        ["sess-A"],
      );
      assert.deepEqual(
        (await scoped.list()).items.map((item) => item.sessionId),
        ["sess-A"],
      );
      await persistence.close();
    });

    it("postgres_tenant_retention_finds_kernel_written_session", async () => {
      const { persistence } = await openOwned();
      await persistence.append(stamped("sess-A", 0, "tenantA"));
      await persistence.append(stamped("sess-B", 0, "tenantB"));
      const policy = { id: "now", createdAt: "2026-01-01T00:00:00.000Z", maxAgeDays: 0 };
      assert.deepEqual((await persistence.lifecycle.applyRetention({ tenantId: "tenantA", policy })).deleted, ["sess-A"]);
      assert.equal((await persistence.list("sess-B")).length, 1);
      await persistence.close();
    });

    it("owner_columns_follow_every_entry and append_many_projects_the_batch_owner (postgres)", async () => {
      const { persistence, owner } = await openOwned();
      const { appendSession, appendRun, appendMany } = persistence;
      if (!appendSession || !appendRun || !appendMany) throw new Error("appendSession, appendRun and appendMany required");
      await assertOwnerColumnsFollowEveryEntry(
        {
          append: (entry) => persistence.append(entry),
          appendMany: (entries) => appendMany(entries),
          appendSession: async (session) => {
            await appendSession(session);
          },
          appendRun: async (run) => appendRun(run),
          owner,
        },
        "pg",
      );
      await persistence.close();
    });

    it("older_timestamp_append_still_updates_owner", async () => {
      const { persistence, owner } = await openOwned();
      // The row's updated_at is ahead of the append's wall clock, so only the owner change can fire the update.
      await persistence.appendSession?.({ id: "future", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2099-01-01T00:00:00.000Z" });
      await persistence.append(stamped("future", 0, "tenantA"));
      assert.equal((await owner("future")).tenantId, "tenantA");
      await persistence.append(stamped("future", 1, "tenantB"));
      assert.equal((await owner("future")).tenantId, null);
      await persistence.close();
    });

    // Plan 246 Task 2: migration 015 backfills rows written before the append rule.
    async function schema14Fixture() {
      const pool = createPool();
      const schema = uniqueSchema();
      const sessions = qualifyTable(schema, "prism_sessions");
      const persistence = await createPostgresPersistence({ pool, schema });
      const memory = createMemorySessionStore();
      const unstamped = (sessionId: string, n: number): SessionEntry => {
        const { metadata: _metadata, ...entry } = stamped(sessionId, n, "");
        return entry;
      };
      for (const id of ["R1", "R2", "R3"])
        await persistence.appendSession?.({
          id,
          tenantId: "tenantA",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        });
      for (const store of [persistence, memory]) {
        await store.append(stamped("A", 0, "tenantA"));
        await store.append(stamped("A", 1, "tenantA"));
        await store.append(stamped("M", 0, "tenantA"));
        await store.append(stamped("M", 1, "tenantB"));
        await store.append(unstamped("U", 0));
        await store.append(unstamped("U", 1));
        await store.append(stamped("R1", 0, "tenantA"));
        await store.append(unstamped("R2", 0));
      }
      await persistence.close();
      // The 0.14.x state: only appendSession wrote owner values; no 015/016/017 objects or history rows.
      await rewindToSchema20(pool, schema);
      await pool.query(buildRollback020Ddl(schema));
      await pool.query(buildRollback019Ddl(schema));
      await pool.query(buildRollback018Ddl(schema));
      await pool.query(buildRollback017Ddl(schema));
      await pool.query(buildRollback016Ddl(schema));
      await pool.query(`UPDATE ${sessions} SET tenant_id = CASE WHEN id IN ('R1', 'R2', 'R3') THEN 'tenantA' END, account_id = NULL, user_id = NULL;
        DROP INDEX ${quoteIdentifier(schema)}.prism_sessions_owner_updated_idx;
        DROP TABLE ${qualifyTable(schema, "prism_session_owner_backup")};
        DELETE FROM ${qualifyTable(schema, "prism_migrations")} WHERE name = '015_session_owner_columns'`);
      const sessionRows = async () => (await pool.query(`SELECT * FROM ${sessions} ORDER BY id`)).rows;
      const entryRows = async () => (await pool.query(`SELECT * FROM ${qualifyTable(schema, "prism_session_entries")} ORDER BY seq`)).rows;
      const objects = async () =>
        (
          await pool.query(
            "SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND relname = ANY($2)",
            [schema, ["prism_sessions_owner_updated_idx", "prism_session_owner_backup"]],
          )
        ).rows.length;
      return { pool, schema, memory, sessionRows, entryRows, objects };
    }

    it("migration_015_backfills_owner_columns_postgres", async () => {
      const { pool, schema, memory, sessionRows, entryRows, objects } = await schema14Fixture();
      const entriesBefore = await entryRows();
      const persistence = await createPostgresPersistence({ pool, schema });
      const tenants = Object.fromEntries((await sessionRows()).map((row) => [row.id, row.tenant_id]));
      assert.deepEqual(tenants, { A: "tenantA", M: null, R1: "tenantA", R2: null, R3: "tenantA", U: null });
      assert.deepEqual(
        (await pool.query(`SELECT session_id, tenant_id FROM ${qualifyTable(schema, "prism_session_owner_backup")} ORDER BY session_id`))
          .rows,
        [
          { session_id: "A", tenant_id: null },
          { session_id: "R2", tenant_id: "tenantA" },
        ],
      );
      assert.deepEqual(await entryRows(), entriesBefore, "entries are unchanged");
      assert.equal(await objects(), 2);
      const scope = { tenantId: "tenantA" };
      const ids = (items: readonly { sessionId: string }[]) => items.map((item) => item.sessionId).sort();
      assert.deepEqual(
        ids((await createSessionIndex(persistence, { ownership: scope }).search({ query: "budget" })).items),
        ids((await createSessionIndex(memory, { ownership: scope }).search({ query: "budget" })).items),
      );
      const policy = { id: "now", createdAt: "2026-01-01T00:00:00.000Z", maxAgeDays: 0 };
      assert.deepEqual([...(await persistence.lifecycle.applyRetention({ tenantId: "tenantA", policy })).deleted].sort(), [
        "A",
        "R1",
        "R3",
      ]);
      await persistence.close();
    });

    it("migration_015_rollback_restores_the_014_state_postgres", async () => {
      const { pool, schema, sessionRows, objects } = await schema14Fixture();
      const before = await sessionRows();
      await (await createPostgresPersistence({ pool, schema })).close();
      const migrated = await sessionRows();
      assert.notDeepEqual(migrated, before);
      await rewindToSchema20(pool, schema);
      await pool.query(buildRollback020Ddl(schema));
      await pool.query(buildRollback019Ddl(schema));
      await pool.query(buildRollback018Ddl(schema));
      await pool.query(buildRollback017Ddl(schema));
      await pool.query(buildRollback016Ddl(schema));
      await pool.query(buildRollback015Ddl(schema));
      assert.deepEqual(await sessionRows(), before, "every prism_sessions row is back to its pre-migration value");
      assert.equal(await objects(), 0);
      const contract = createPersistenceMigrationContract();
      assert.deepEqual(
        (await pool.query(`SELECT name, version, checksum FROM ${qualifyTable(schema, "prism_migrations")} ORDER BY applied_at, id`)).rows,
        contract.steps.slice(0, 14).map((step) => ({ name: step.name, version: String(step.version), checksum: step.checksum })),
      );
      await (await createPostgresPersistence({ pool, schema })).close();
      assert.deepEqual(await sessionRows(), migrated, "re-applying 015 gives the same values");
    });

    it("backfill_reproduces_the_append_rule_postgres (the shared case table is the oracle)", async () => {
      const pool = createPool();
      const schema = uniqueSchema();
      const sessions = qualifyTable(schema, "prism_sessions");
      const persistence = await createPostgresPersistence({ pool, schema });
      const owner = async (sessionId: string) =>
        (await pool.query(`SELECT tenant_id, account_id, user_id FROM ${sessions} WHERE id = $1`, [sessionId])).rows[0] as Record<
          string,
          string | null
        >;
      await assertOwnerColumnsFollowEveryEntry(
        {
          append: (entry) => persistence.append(entry),
          appendMany: async (entries) => persistence.appendMany?.(entries),
          appendSession: async (session) => {
            await persistence.appendSession?.(session);
          },
          appendRun: async (run) => persistence.appendRun?.(run),
          owner: async (sessionId) => {
            const row = await owner(sessionId);
            return { tenantId: row.tenant_id ?? null, accountId: row.account_id ?? null, userId: row.user_id ?? null };
          },
        },
        "pg",
      );
      await persistence.close();
      await rewindToSchema20(pool, schema);
      await pool.query(buildRollback020Ddl(schema));
      await pool.query(buildRollback019Ddl(schema));
      await pool.query(buildRollback018Ddl(schema));
      await pool.query(buildRollback017Ddl(schema));
      await pool.query(buildRollback016Ddl(schema));
      await pool.query(`UPDATE ${sessions} SET tenant_id = NULL, account_id = NULL, user_id = NULL;
        DROP INDEX ${quoteIdentifier(schema)}.prism_sessions_owner_updated_idx;
        DROP TABLE ${qualifyTable(schema, "prism_session_owner_backup")};
        DELETE FROM ${qualifyTable(schema, "prism_migrations")} WHERE name = '015_session_owner_columns'`);
      for (const [index, testCase] of OWNER_COLUMN_CASES.entries())
        for (const step of testCase.steps)
          if ("appendSession" in step)
            await pool.query(`UPDATE ${sessions} SET tenant_id = $1 WHERE id = $2`, [step.appendSession, `pg-owner-${index}`]);
      await (await createPostgresPersistence({ pool, schema })).close();
      for (const [index, testCase] of OWNER_COLUMN_CASES.entries()) {
        const wroteEntries = testCase.steps.some((step) => "append" in step || "appendMany" in step);
        assert.deepEqual(
          await owner(`pg-owner-${index}`),
          { tenant_id: testCase.tenant, account_id: null, user_id: wroteEntries ? "U" : null },
          testCase.name,
        );
      }
    });

    it("concurrent_open_applies_015_once", async () => {
      const { pool, schema, sessionRows } = await schema14Fixture();
      const second = createPool();
      const stores = await Promise.all([createPostgresPersistence({ pool, schema }), createPostgresPersistence({ pool: second, schema })]);
      for (const store of stores) await store.close();
      assert.equal(
        Number(
          (
            await pool.query(
              `SELECT count(*) AS n FROM ${qualifyTable(schema, "prism_migrations")} WHERE name = '015_session_owner_columns'`,
            )
          ).rows[0]?.n,
        ),
        1,
      );
      assert.deepEqual(Object.fromEntries((await sessionRows()).map((row) => [row.id, row.tenant_id])), {
        A: "tenantA",
        M: null,
        R1: "tenantA",
        R2: null,
        R3: "tenantA",
        U: null,
      });
    });
  });
});

describeIntegration("appendSession metadata CAS (008_session_version)", () => {
  const pools: Pool[] = [];

  after(async () => {
    for (const pool of pools.splice(0)) await pool.end();
  });

  function createPool(): Pool {
    const pool = new Pool({ connectionString: postgresUrl, max: 10 });
    pools.push(pool);
    return pool;
  }

  it("create-only, exact-version CAS, ownership guard, and delete-never-resurrects", async () => {
    const schema = uniqueSchema();
    const pool = createPool();
    const persistence = await createPostgresPersistence({ pool, schema });
    const appendSession = persistence.appendSession;
    assert.ok(appendSession, "appendSession is part of the production persistence contract");
    const record = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      tenantId: "cas-tenant",
      userId: "cas-user",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      metadata: { note: "first" },
      ...extra,
    });
    // create-only: inserts at version 1; a duplicate create conflicts without overwriting.
    assert.deepEqual(await appendSession(record("pg-cas-1", { expectedVersion: 0 })), { version: 1 });
    await assert.rejects(appendSession(record("pg-cas-1", { expectedVersion: 0, metadata: { note: "second" } })), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "metadata_conflict");
      assert.equal((error as { conflict?: { currentVersion?: number } }).conflict?.currentVersion, 1);
      return true;
    });
    // Exact-version CAS update.
    assert.deepEqual(await appendSession(record("pg-cas-1", { expectedVersion: 1, metadata: { note: "second" } })), {
      version: 2,
    });
    await assert.rejects(
      appendSession(record("pg-cas-1", { expectedVersion: 1, metadata: { note: "stale" } })),
      (error: unknown) => (error as { conflict?: { currentVersion?: number } }).conflict?.currentVersion === 2,
    );
    // Cross-ownership CAS write is rejected before the version guard.
    await assert.rejects(
      appendSession(record("pg-cas-1", { tenantId: "other-tenant", expectedVersion: 2, metadata: { note: "stolen" } })),
      (error: unknown) => (error as { code?: string }).code === "metadata_conflict",
    );
    // Delete + positive expectedVersion = conflict with currentVersion 0, never a resurrection. A
    // caller-named retention candidate must be inside the caller's entry scope (plan 241 Task 8).
    await persistence.append({
      id: "pg-cas-1-entry",
      sessionId: "pg-cas-1",
      kind: "label",
      timestamp: "2026-01-01T00:00:00.000Z",
      label: "scope",
      metadata: { tenantId: "cas-tenant", userId: "cas-user" },
    });
    const lifecycle = persistence.lifecycle;
    assert.ok(lifecycle, "the durable store provides the lifecycle companion");
    await lifecycle.applyRetention({
      policy: { id: "p", name: "p", createdAt: "1970-01-01T00:00:00.000Z" },
      candidates: ["pg-cas-1"],
      tenantId: "cas-tenant",
      userId: "cas-user",
    });
    await assert.rejects(
      appendSession(record("pg-cas-1", { expectedVersion: 2, metadata: { note: "zombie" } })),
      (error: unknown) => (error as { conflict?: { currentVersion?: number } }).conflict?.currentVersion === 0,
    );
    assert.equal((await persistence.querySessions({ id: "pg-cas-1" })).items.length, 0);
    // Legacy (no expectedVersion) stays last-write-wins and bumps the version.
    await appendSession(record("pg-cas-2"));
    await appendSession(record("pg-cas-2", { metadata: { note: "legacy" } }));
    assert.equal((await persistence.querySessions({ id: "pg-cas-2" })).items[0]?.version, 2);
    await persistence.close();
  });

  it("N concurrent create-only writes admit exactly one; N concurrent CAS branches admit exactly one", async () => {
    const schema = uniqueSchema();
    const pool = createPool();
    const persistence = await createPostgresPersistence({ pool, schema });
    const appendSession = persistence.appendSession;
    assert.ok(appendSession, "appendSession is part of the production persistence contract");
    const record = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      tenantId: "cas-tenant",
      userId: "cas-user",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      ...extra,
    });
    const creates = await Promise.allSettled(Array.from({ length: 8 }, () => appendSession(record("pg-cas-race", { expectedVersion: 0 }))));
    assert.equal(creates.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(creates.filter((r) => r.status === "rejected").length, 7);
    // One winner, then 8 concurrent CAS branches: exactly one succeeds, 7 conflict.
    const branches = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => appendSession(record("pg-cas-race", { expectedVersion: 1, metadata: { note: `b${i}` } }))),
    );
    assert.equal(branches.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(branches.filter((r) => r.status === "rejected").length, 7);
    await persistence.close();
  });
});

// Plan 241 Task 8: one scoped, hold-checked, row-locked delete behind `deleteSession` and `applyRetention`.
describeIntegration("deletion respects scope and every legal hold", () => {
  const pools: Pool[] = [];
  after(async () => {
    for (const pool of pools.splice(0)) await pool.end();
  });
  const policy = { id: "p", createdAt: new Date().toISOString(), maxAgeDays: 1 };

  async function open() {
    const pool = new Pool({ connectionString: postgresUrl, max: 5 });
    pools.push(pool);
    const schema = uniqueSchema();
    const store = await createPostgresPersistence({ pool, schema });
    await store.append(stamped("a-1", "sess-A", { tenantId: "tenantA" }));
    await store.append(stamped("b-1", "sess-B", { tenantId: "tenantB" }));
    return { pool, schema, store };
  }

  function stamped(id: string, sessionId: string, scope: { tenantId?: string }): SessionEntry {
    return { id, sessionId, kind: "label", timestamp: new Date().toISOString(), label: id, metadata: scope } as SessionEntry;
  }

  const held = (error: unknown) =>
    (error as { code?: string }).code === "ERR_PRISM_SESSION_HELD" &&
    (error as Error).message.includes("sess-A") &&
    !(error as Error).message.includes("secret reason");

  it("retention_candidates_cannot_cross_tenants", async () => {
    const { store } = await open();
    await store.lifecycle.putLegalHold({ tenantId: "tenantB", resourceKind: "session", resourceId: "sess-B", reason: "litigation" });
    assert.deepEqual(await store.lifecycle.applyRetention({ tenantId: "tenantA", policy, candidates: ["sess-B", "absent"] }), {
      deleted: [],
      skippedHeld: [],
    });
    assert.equal((await store.list("sess-B")).length, 1);
    await store.close();
  });

  it("retention_skips_a_hold_placed_under_another_scope", async () => {
    const { store } = await open();
    await store.lifecycle.putLegalHold({ userId: "ops", resourceKind: "session", resourceId: "sess-A", reason: "audit" });
    assert.deepEqual(await store.lifecycle.applyRetention({ tenantId: "tenantA", policy, candidates: ["sess-A"] }), {
      deleted: [],
      skippedHeld: ["sess-A"],
    });
    assert.equal((await store.list("sess-A")).length, 1);
    await store.close();
  });

  it("delete_session_refuses_a_held_session", async () => {
    const { store } = await open();
    await store.lifecycle.putLegalHold({ userId: "ops", resourceKind: "session", resourceId: "sess-A", reason: "secret reason" });
    await assert.rejects(() => store.deleteSession("sess-A", { tenantId: "tenantA" }), held);
    assert.equal((await store.list("sess-A")).length, 1);
    assert.equal(await store.deleteSession("sess-A", { tenantId: "tenantB" }), false);
    assert.equal(await store.deleteSession("absent", { tenantId: "tenantA" }), false);
    await store.close();
  });

  it("released_hold_allows_delete", async () => {
    const { store } = await open();
    const hold = await store.lifecycle.putLegalHold({ userId: "ops", resourceKind: "session", resourceId: "sess-A", reason: "audit" });
    await assert.rejects(() => store.deleteSession("sess-A", { tenantId: "tenantA" }), held);
    assert.equal(await store.lifecycle.releaseLegalHold({ userId: "ops", id: hold.id }), true);
    assert.equal(await store.deleteSession("sess-A", { tenantId: "tenantA" }), true);
    assert.equal((await store.list("sess-A")).length, 0);
    await store.close();
  });

  it("hold_and_delete_serialize", async () => {
    const { pool, schema, store } = await open();
    const lock = (mode: string) => `SELECT pg_advisory_xact_lock${mode}(${HOLD_LOCK_NAMESPACE}, ${schemaAdvisoryLockKey(schema)})`;
    // A hold placed while a delete is in progress waits for it, and lands after the delete commits.
    const blocker = await pool.connect();
    await blocker.query("BEGIN");
    await blocker.query(lock("_shared"));
    let holdDone = false;
    const hold = store.lifecycle
      .putLegalHold({ tenantId: "tenantB", resourceKind: "session", resourceId: "sess-B", reason: "late" })
      .then(() => {
        holdDone = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(holdDone, false, "the hold waits for the delete's lock");
    await blocker.query("ROLLBACK");
    blocker.release();
    await hold;
    // Now a hold in flight blocks a delete: the delete waits on the hold's lock and then sees it.
    const holdTx = await pool.connect();
    await holdTx.query("BEGIN");
    await holdTx.query(lock(""));
    await holdTx.query(
      `INSERT INTO ${qualifyTable(schema, "prism_legal_holds")} (id, user_id, resource_kind, resource_id, reason, created_at)
       VALUES ('h-race', 'ops', 'session', 'sess-A', 'race', now()::text)`,
    );
    const deletion = store.deleteSession("sess-A", { tenantId: "tenantA" });
    deletion.catch(() => undefined); // asserted below; the hold commits first
    await new Promise((resolve) => setTimeout(resolve, 150));
    await holdTx.query("COMMIT");
    holdTx.release();
    await assert.rejects(deletion, (error: unknown) => (error as { code?: string }).code === "ERR_PRISM_SESSION_HELD");
    assert.equal((await store.list("sess-A")).length, 1, "the session survives the race");
    await store.close();
  });

  it("retention discovery skips a foreign-scope hold and expires entry-less sessions", async () => {
    const { pool, schema, store } = await open();
    const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
    await pool.query(
      `INSERT INTO ${qualifyTable(schema, "prism_sessions")} (id, tenant_id, created_at, updated_at) VALUES ('old-held', 'tenantA', $1, $1), ('old-empty', 'tenantA', $1, $1)`,
      [old],
    );
    await store.lifecycle.putLegalHold({ userId: "ops", resourceKind: "session", resourceId: "old-held", reason: "audit" });
    assert.deepEqual(await store.lifecycle.applyRetention({ tenantId: "tenantA", policy }), {
      deleted: ["old-empty"],
      skippedHeld: [],
    });
    assert.equal((await store.querySessions({ id: "old-held" })).items.length, 1);
    await store.close();
  });

  // Phase 21 Part I Task 6: SQL hold anti-join, last-activity age, keyset cursor, fail-closed policy fields.
  it("held_sessions_do_not_starve_retention", async () => {
    const { pool, schema, store } = await open();
    const baseMs = Date.now() - 30 * 86_400_000;
    const sessions = qualifyTable(schema, "prism_sessions");
    for (let i = 0; i < 5; i++) {
      const ts = new Date(baseMs + i * 1_000).toISOString();
      await pool.query(`INSERT INTO ${sessions} (id, tenant_id, created_at, updated_at) VALUES ($1, 't-starve', $2, $2)`, [
        `held-${i}`,
        ts,
      ]);
      await store.lifecycle.putLegalHold({
        ...(i === 0 ? { userId: "ops" } : { tenantId: "t-starve" }),
        resourceKind: "session",
        resourceId: `held-${i}`,
        reason: "hold",
      });
    }
    const freeTs = new Date(baseMs + 10_000).toISOString();
    await pool.query(`INSERT INTO ${sessions} (id, tenant_id, created_at, updated_at) VALUES ('free-1', 't-starve', $1, $1)`, [freeTs]);

    const result = await store.lifecycle.applyRetention({
      tenantId: "t-starve",
      policy: { id: "p-starve", createdAt: new Date().toISOString(), maxAgeDays: 1 },
      limit: 2,
    });
    assert.deepEqual(result, { deleted: ["free-1"], skippedHeld: [] });
    assert.equal((await store.querySessions({ tenantId: "t-starve", limit: 20 })).items.length, 5);
    await store.close();
  });

  it("retention_age_uses_last_activity", async () => {
    const { pool, schema, store } = await open();
    const now = Date.now();
    const hundredDaysAgo = new Date(now - 100 * 86_400_000).toISOString();
    const yesterday = new Date(now - 1 * 86_400_000).toISOString();
    await pool.query(
      `INSERT INTO ${qualifyTable(schema, "prism_sessions")} (id, tenant_id, created_at, updated_at, expires_at) VALUES
       ('active-old-created', 't-age', $1, $2, NULL),
       ('inactive-old', 't-age', $1, $1, NULL),
       ('explicit-expired', 't-age', $2, $2, $1)`,
      [hundredDaysAgo, yesterday],
    );

    const result = await store.lifecycle.applyRetention({
      tenantId: "t-age",
      policy: { id: "p-age", createdAt: new Date(now).toISOString(), maxAgeDays: 90 },
    });
    assert.deepEqual([...result.deleted].sort(), ["explicit-expired", "inactive-old"]);
    assert.deepEqual(result.skippedHeld, []);
    assert.deepEqual(
      (await store.querySessions({ tenantId: "t-age" })).items.map((item) => item.id),
      ["active-old-created"],
    );
    await store.close();
  });

  it("discovery_cursor_pages_by_keyset", async () => {
    const { pool, schema, store } = await open();
    const baseMs = Date.now() - 20 * 86_400_000;
    const sessions = qualifyTable(schema, "prism_sessions");
    const fixtures: [string, number][] = [
      ["s-1", 1000],
      ["s-2", 2000],
      ["s-3", 2000],
      ["s-4", 3000],
      ["s-5", 4000],
      ["s-6", 5000],
      ["s-7", 6000],
    ];
    for (const [id, offset] of fixtures) {
      const ts = new Date(baseMs + offset).toISOString();
      await pool.query(`INSERT INTO ${sessions} (id, tenant_id, created_at, updated_at) VALUES ($1, 't-page', $2, $2)`, [id, ts]);
    }

    const pagePolicy = { id: "p-page", createdAt: new Date().toISOString(), maxAgeDays: 1 };
    const visited: string[] = [];
    const pages: string[][] = [];
    let cursor: string | undefined;
    do {
      const page = await store.lifecycle.applyRetention({
        tenantId: "t-page",
        policy: pagePolicy,
        limit: 3,
        ...(cursor === undefined ? {} : { cursor }),
      });
      pages.push([...page.deleted]);
      visited.push(...page.deleted);
      cursor = page.nextCursor;
    } while (cursor !== undefined);

    assert.equal(pages.length, 3);
    assert.deepEqual(pages, [["s-1", "s-2", "s-3"], ["s-4", "s-5", "s-6"], ["s-7"]]);
    assert.deepEqual(visited, ["s-1", "s-2", "s-3", "s-4", "s-5", "s-6", "s-7"]);
    assert.equal((await store.querySessions({ tenantId: "t-page" })).items.length, 0);

    await assert.rejects(
      () => store.lifecycle.applyRetention({ tenantId: "t-page", policy: pagePolicy, cursor: "not-a-valid-cursor!!!" }),
      (error: unknown) => error instanceof PersistenceLifecycleError && /cursor/i.test(error.message),
    );
    await store.close();
  });

  it("unenforced_policy_fields_are_refused", async () => {
    const { pool, schema, store } = await open();
    const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
    await pool.query(
      `INSERT INTO ${qualifyTable(schema, "prism_sessions")} (id, tenant_id, created_at, updated_at) VALUES ('s-1', 't-pol', $1, $1)`,
      [old],
    );
    const base = { id: "p-unsupported", createdAt: new Date().toISOString(), maxAgeDays: 1 };
    const cases: [string, Record<string, unknown>][] = [
      ["maxEntriesPerSession", { maxEntriesPerSession: 100 }],
      ["maxTotalBytes", { maxTotalBytes: 1e9 }],
      ["appliedKinds", { appliedKinds: ["message"] }],
    ];
    for (const [field, extra] of cases) {
      await assert.rejects(
        () => store.lifecycle.applyRetention({ tenantId: "t-pol", policy: { ...base, ...extra } }),
        (error: unknown) =>
          error instanceof PersistenceLifecycleError &&
          error.code === "ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED" &&
          error.message.includes(field),
      );
    }
    await assert.rejects(
      () => store.lifecycle.applyRetention({ tenantId: "t-pol", policy: { ...base, archiveStore: "s3://bucket" } }),
      (error: unknown) => error instanceof PersistenceLifecycleError && error.code === "ERR_PRISM_LIFECYCLE_ARCHIVE_UNKNOWN",
    );
    assert.equal((await store.querySessions({ tenantId: "t-pol" })).items.length, 1);
    await store.close();
  });
});

describeIntegration("owned pool error listener (plan 246 Task 5)", () => {
  it("terminated_idle_connection_does_not_crash", async () => {
    const applicationName = `prism_t5_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const warnings: { message: string; data?: Readonly<Record<string, unknown>> }[] = [];
    const store = await createPostgresPersistence({
      connectionString: postgresUrl,
      schema: uniqueSchema(),
      poolConfig: { application_name: applicationName },
      logger: { warn: (message, data) => warnings.push({ message, data }) },
    });
    const admin = new Pool({ connectionString: postgresUrl, max: 1 });
    try {
      await store.list("warm-up");
      const killed = await admin.query(
        "SELECT pg_terminate_backend(pid) AS ok FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()",
        [applicationName],
      );
      assert.ok(killed.rowCount && killed.rowCount > 0, "an idle backend of the owned pool was terminated");
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.ok(warnings.length >= 1, "the failure was logged");
      assert.equal(warnings[0]?.data?.code, "57P01");
      assert.ok(!JSON.stringify(warnings).includes(postgresUrl ?? "\u0000"));
      assert.deepEqual(await store.list("after-terminate"), []);
    } finally {
      await admin.end();
      await store.close();
    }
  });
});

describeIntegration("Postgres ledger query page limits (plan 261 Task 3)", () => {
  const pools: Pool[] = [];

  after(async () => {
    for (const pool of pools.splice(0)) await pool.end();
  });

  function createPool(): Pool {
    const pool = new Pool({ connectionString: postgresUrl, max: 5 });
    pools.push(pool);
    return pool;
  }

  const allLedgerQueries = (store: Awaited<ReturnType<typeof createPostgresPersistence>>, limit: number | undefined) =>
    [
      ["queryRuns", () => store.queryRuns({ limit })],
      ["queryEvents", () => store.queryEvents({ limit })],
      ["queryToolCalls", () => store.queryToolCalls({ limit })],
      ["queryUsage", () => store.queryUsage({ limit })],
      ["queryEntries", () => store.queryEntries({ limit })],
      ["querySessions", () => store.querySessions({ limit })],
      ["queryRetentionPolicies", () => store.queryRetentionPolicies({ limit })],
      ["queryMigrations", () => store.queryMigrations({ limit })],
    ] as const;

  it("negative_limit_is_refused", async () => {
    const store = await createPostgresPersistence({ pool: createPool(), schema: uniqueSchema() });
    try {
      for (let i = 0; i < 7; i += 1) {
        const at = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
        await store.appendRun({ id: `run-${i}`, sessionId: "s1", status: "succeeded", startedAt: at });
      }
      for (const bad of [-2, -1, 0, 1.5, Number.NaN]) {
        for (const [name, run] of allLedgerQueries(store, bad)) {
          await assert.rejects(
            run,
            { name: "RangeError", message: "limit must be an integer from 1 to 500" },
            `${name} must refuse limit=${String(bad)}`,
          );
        }
      }
    } finally {
      await store.close();
    }
  });

  it("oversized_limit_is_refused", async () => {
    const store = await createPostgresPersistence({ pool: createPool(), schema: uniqueSchema() });
    try {
      for (const bad of [501, 1e9, Number.POSITIVE_INFINITY]) {
        for (const [name, run] of allLedgerQueries(store, bad)) {
          await assert.rejects(
            run,
            { name: "RangeError", message: "limit must be an integer from 1 to 500" },
            `${name} must refuse limit=${String(bad)}`,
          );
        }
      }
      for (const [name, run] of allLedgerQueries(store, 500)) {
        await assert.doesNotReject(run, `${name} must accept limit=500`);
      }
    } finally {
      await store.close();
    }
  });

  it("limit_is_bounded_by_host_max_page_size", async () => {
    await assert.rejects(() => createPostgresPersistence({ pool: createPool(), schema: uniqueSchema(), maxPageSize: 0 }), {
      name: "RangeError",
      message: "maxPageSize must be a positive safe integer",
    });

    const store = await createPostgresPersistence({ pool: createPool(), schema: uniqueSchema(), maxPageSize: 50 });
    try {
      for (let i = 0; i < 60; i += 1) {
        const at = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
        await store.appendRun({ id: `run-${String(i).padStart(3, "0")}`, sessionId: "s1", status: "succeeded", startedAt: at });
      }
      const defaultPage = await store.queryRuns({});
      assert.equal(defaultPage.items.length, 50);
      assert.ok(defaultPage.nextCursor);

      for (const [name, run] of allLedgerQueries(store, 50)) {
        await assert.doesNotReject(run, `${name} must accept limit=50`);
      }
      for (const [name, run] of allLedgerQueries(store, 51)) {
        await assert.rejects(run, { name: "RangeError", message: "limit must be an integer from 1 to 50" }, `${name} must refuse limit=51`);
      }
    } finally {
      await store.close();
    }
  });

  it("default_limit_is_100", async () => {
    const store = await createPostgresPersistence({ pool: createPool(), schema: uniqueSchema() });
    try {
      let parentId: string | undefined;
      for (let i = 0; i < 105; i += 1) {
        const id = `row-${String(i).padStart(3, "0")}`;
        const at = new Date(Date.UTC(2026, 0, 1, 0, 0, 0, i)).toISOString();
        await store.appendRun({ id, sessionId: "s1", status: "succeeded", startedAt: at });
        await store.append({
          id,
          sessionId: "s1",
          parentId,
          timestamp: at,
          kind: "message",
          message: { role: "user", content: [{ type: "text", text: id }] },
        });
        parentId = id;
      }

      const runsPage1 = await store.queryRuns({});
      assert.equal(runsPage1.items.length, 100);
      assert.ok(runsPage1.nextCursor);
      const runsPage2 = await store.queryRuns({ cursor: runsPage1.nextCursor });
      assert.equal(runsPage2.items.length, 5);
      assert.equal(runsPage2.nextCursor, undefined);

      const entriesPage1 = await store.queryEntries({ sessionId: "s1" });
      assert.equal(entriesPage1.items.length, 100);
      assert.ok(entriesPage1.nextCursor);
      const entriesPage2 = await store.queryEntries({ sessionId: "s1", cursor: entriesPage1.nextCursor });
      assert.equal(entriesPage2.items.length, 5);
      assert.equal(entriesPage2.nextCursor, undefined);
    } finally {
      await store.close();
    }
  });

  // Phase 21 Part I Task 4: migration 016 (leases/checkpoints under lock, deduplicated quotas, atomic consume).
  describe("migration 016_store_services and atomic quotas (Phase 21 Part I Task 4)", () => {
    it("concurrent_quota_consumes_do_not_lose_updates", async () => {
      const pool = createPool();
      const schema = uniqueSchema();
      const store = await createPostgresPersistence({ pool, schema });
      try {
        await store.lifecycle.setTenantQuota({ tenantId: "t-conc", resourceKind: "run", limit: 40 });
        const outcomes = await Promise.all(
          Array.from({ length: 50 }, async () => {
            try {
              await store.lifecycle.consumeTenantQuota({ tenantId: "t-conc", resourceKind: "run", delta: 1 });
              return "ok";
            } catch (error) {
              if (error instanceof PersistenceLifecycleError && error.code === "ERR_PRISM_LIFECYCLE_QUOTA_EXHAUSTED") {
                return "exhausted";
              }
              throw error;
            }
          }),
        );
        assert.equal(outcomes.filter((x) => x === "ok").length, 40);
        assert.equal(outcomes.filter((x) => x === "exhausted").length, 10);
        const quota = await store.lifecycle.getTenantQuota({ tenantId: "t-conc", resourceKind: "run" });
        assert.equal(quota?.used, 40);
        assert.equal(quota?.limit, 40);
      } finally {
        await store.close();
      }
    });

    it("quota_rows_with_null_owner_keys_are_unique", async () => {
      const pool = createPool();
      const schema = uniqueSchema();
      const store = await createPostgresPersistence({ pool, schema });
      try {
        await store.lifecycle.setTenantQuota({ tenantId: "t1", resourceKind: "session", limit: 10 });
        await store.lifecycle.setTenantQuota({ tenantId: "t1", resourceKind: "session", limit: 20 });
        // NULL and empty-string owner component map to the same coalesced key.
        await store.lifecycle.setTenantQuota({ tenantId: "t1", accountId: "", resourceKind: "session", limit: 25 });
        const consumed = await store.lifecycle.consumeTenantQuota({ tenantId: "t1", resourceKind: "session", delta: 5 });
        assert.equal(consumed.used, 5);
        assert.equal(consumed.limit, 25);
        const consumedAlias = await store.lifecycle.consumeTenantQuota({
          tenantId: "t1",
          accountId: "",
          resourceKind: "session",
          delta: 3,
        });
        assert.equal(consumedAlias.used, 8);
        assert.equal(consumedAlias.limit, 25);

        await assert.rejects(
          () => store.lifecycle.setTenantQuota({ tenantId: "t1", resourceKind: "session", limit: 7 }),
          (error: unknown) =>
            error instanceof PersistenceLifecycleError &&
            error.code === "ERR_PRISM_LIFECYCLE_QUOTA" &&
            /quota already exceeded/.test(error.message),
        );
        await assert.rejects(
          () => store.lifecycle.consumeTenantQuota({ tenantId: "t-missing", resourceKind: "session", delta: 1 }),
          (error: unknown) =>
            error instanceof PersistenceLifecycleError &&
            error.code === "ERR_PRISM_LIFECYCLE_QUOTA" &&
            /not configured/.test(error.message),
        );

        const count = Number((await pool.query(`SELECT COUNT(*) AS n FROM ${qualifyTable(schema, "prism_tenant_quotas")}`)).rows[0]?.n);
        assert.equal(count, 1);
      } finally {
        await store.close();
      }
    });

    it("migration_016_merges_duplicate_quota_rows_and_rollback_restores_015", async () => {
      const pool = createPool();
      const schema = uniqueSchema();
      const quotas = qualifyTable(schema, "prism_tenant_quotas");
      const backup = qualifyTable(schema, "prism_tenant_quota_backup");
      await (await createPostgresPersistence({ pool, schema })).close();
      await rewindToSchema20(pool, schema);
      await pool.query(buildRollback020Ddl(schema));
      await pool.query(buildRollback019Ddl(schema));
      await pool.query(buildRollback018Ddl(schema));
      await pool.query(buildRollback017Ddl(schema));
      await pool.query(buildRollback016Ddl(schema));

      await pool.query(
        `INSERT INTO ${quotas} (id, tenant_id, account_id, user_id, resource_kind, limit_count, used_count, updated_at) VALUES
         ('q1-a', 'tenantA', NULL, NULL, 'sessions', 10, 7, '2026-01-01T00:00:01.000Z'),
         ('q1-b', 'tenantA', '', NULL, 'sessions', 15, 9, '2026-01-01T00:00:02.000Z'),
         ('q1-c', 'tenantA', NULL, NULL, 'sessions', 30, 3, '2026-01-01T00:00:03.000Z'),
         ('q2-b', 'tenantB', NULL, NULL, 'runs', 40, 2, '2026-01-01T00:00:05.000Z'),
         ('q2-a', 'tenantB', NULL, NULL, 'runs', 20, 8, '2026-01-01T00:00:05.000Z'),
         ('q3-solo', 'tenantC', 'acctC', 'userC', 'sessions', 50, 5, '2026-01-01T00:00:01.000Z')`,
      );
      const readQuotas = async () =>
        (
          await pool.query(
            `SELECT id, tenant_id, account_id, user_id, resource_kind, limit_count, used_count, updated_at FROM ${quotas} ORDER BY id`,
          )
        ).rows;
      const before = await readQuotas();

      await (await createPostgresPersistence({ pool, schema })).close();
      const migrated = await readQuotas();
      assert.deepEqual(migrated, [
        {
          id: "q1-a",
          tenant_id: "tenantA",
          account_id: null,
          user_id: null,
          resource_kind: "sessions",
          limit_count: 30,
          used_count: 9,
          updated_at: "2026-01-01T00:00:03.000Z",
        },
        {
          id: "q2-a",
          tenant_id: "tenantB",
          account_id: null,
          user_id: null,
          resource_kind: "runs",
          limit_count: 40,
          used_count: 8,
          updated_at: "2026-01-01T00:00:05.000Z",
        },
        {
          id: "q3-solo",
          tenant_id: "tenantC",
          account_id: "acctC",
          user_id: "userC",
          resource_kind: "sessions",
          limit_count: 50,
          used_count: 5,
          updated_at: "2026-01-01T00:00:01.000Z",
        },
      ]);

      const backedUp = (await pool.query(`SELECT id, limit_count, used_count, updated_at FROM ${backup} ORDER BY id`)).rows;
      assert.deepEqual(backedUp, [
        { id: "q1-a", limit_count: 10, used_count: 7, updated_at: "2026-01-01T00:00:01.000Z" },
        { id: "q1-b", limit_count: 15, used_count: 9, updated_at: "2026-01-01T00:00:02.000Z" },
        { id: "q1-c", limit_count: 30, used_count: 3, updated_at: "2026-01-01T00:00:03.000Z" },
        { id: "q2-a", limit_count: 20, used_count: 8, updated_at: "2026-01-01T00:00:05.000Z" },
        { id: "q2-b", limit_count: 40, used_count: 2, updated_at: "2026-01-01T00:00:05.000Z" },
      ]);

      const indexDef = (
        await pool.query("SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = 'prism_tenant_quotas_owner_kind_uidx'", [
          schema,
        ])
      ).rows[0]?.indexdef as string | undefined;
      assert.ok(indexDef);
      assert.match(indexDef, /CREATE UNIQUE INDEX prism_tenant_quotas_owner_kind_uidx/i);

      await rewindToSchema20(pool, schema);
      await pool.query(buildRollback020Ddl(schema));
      await pool.query(buildRollback019Ddl(schema));
      await pool.query(buildRollback018Ddl(schema));

      await pool.query(buildRollback017Ddl(schema));
      await pool.query(buildRollback016Ddl(schema));
      assert.deepEqual(await readQuotas(), before, "rollback restores every original quota row and counter");
      const objectsAfterRollback = (
        await pool.query(
          "SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND relname = ANY($2)",
          [schema, ["prism_tenant_quotas_owner_kind_uidx", "prism_tenant_quota_backup"]],
        )
      ).rows;
      assert.deepEqual(objectsAfterRollback, []);

      const contract = createPersistenceMigrationContract();
      const applied = (
        await pool.query(`SELECT name, version, checksum FROM ${qualifyTable(schema, "prism_migrations")} ORDER BY applied_at, id`)
      ).rows;
      assert.deepEqual(
        applied,
        contract.steps.slice(0, 15).map((step) => ({ name: step.name, version: String(step.version), checksum: step.checksum })),
      );
      assert.doesNotThrow(() => assertAppliedPersistenceMigrations(contract, applied));

      await (await createPostgresPersistence({ pool, schema })).close();
      assert.deepEqual(await readQuotas(), migrated, "re-applying 016 gives the same merged rows");
    });

    it("migration_016_keeps_existing_lease_and_checkpoint_rows_and_applies_once_concurrently", async () => {
      const pool = createPool();
      const second = createPool();
      const schema = uniqueSchema();
      const checkpoints = qualifyTable(schema, "prism_checkpoints");
      const leases = qualifyTable(schema, "prism_leases");
      await (await createPostgresPersistence({ pool, schema })).close();
      await rewindToSchema20(pool, schema);
      await pool.query(buildRollback020Ddl(schema));
      await pool.query(buildRollback019Ddl(schema));
      await pool.query(buildRollback018Ddl(schema));
      await pool.query(buildRollback017Ddl(schema));
      await pool.query(buildRollback016Ddl(schema));

      // Simulate a pre-fencing 0.15.x checkpoint table plus existing lease and checkpoint rows.
      await pool.query(`ALTER TABLE ${checkpoints} DROP COLUMN fencing_token`);
      await pool.query(
        `INSERT INTO ${checkpoints} (namespace, key, version, category, tenant_id, value, created_at, updated_at)
         VALUES ('wf', 'cp-1', 3, 'state', 'tenantA', '{"step":3}'::jsonb, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z')`,
      );
      const future = new Date(Date.now() + 60_000).toISOString();
      await pool.query(
        `INSERT INTO ${leases} (namespace, key, owner_id, token, fencing_token, tenant_id, acquired_at, expires_at, updated_at)
         VALUES ('wf', 'lock-1', 'worker-1', 'tok-1', 5, 'tenantA', '2026-01-01T00:00:00.000Z', $1::timestamptz, '2026-01-01T00:00:00.000Z')`,
        [future],
      );

      // Concurrent opens race through the advisory lock and apply 016 once.
      const stores = await Promise.all([createPostgresPersistence({ pool, schema }), createPostgresPersistence({ pool: second, schema })]);
      try {
        const appliedCount = Number(
          (await pool.query(`SELECT count(*) AS n FROM ${qualifyTable(schema, "prism_migrations")} WHERE name = '016_store_services'`))
            .rows[0]?.n,
        );
        assert.equal(appliedCount, 1);

        const checkpoint = await stores[0].checkpoints.loadCheckpoint({ namespace: "wf", key: "cp-1", tenantId: "tenantA" });
        assert.equal(checkpoint?.version, 3);
        assert.deepEqual(checkpoint?.value, { step: 3 });

        const lease = await stores[0].leases.getLease({ namespace: "wf", key: "lock-1", tenantId: "tenantA" });
        assert.equal(lease?.ownerId, "worker-1");
        assert.equal(lease?.fencingToken, 5);
      } finally {
        for (const store of stores) await store.close();
      }
    });
  });

  // Phase 21 Part I Task 5: migration 017 verifies the five never-written tables are empty and drops them.
  describe("migration 017_drop_unwritten_tables (Phase 21 Part I Task 5)", () => {
    const DROPPED_INDEXES = [
      "prism_branches_session_name_idx",
      "prism_branches_leaf_idx",
      "prism_agent_definitions_name_version_idx",
    ] as const;

    async function existingObjects(pool: Pool, schema: string, names: readonly string[]): Promise<string[]> {
      const result = await pool.query(
        "SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND relname = ANY($2::text[]) ORDER BY relname",
        [schema, [...names]],
      );
      return result.rows.map((row) => String(row.relname));
    }

    it("migration_017_drops_empty_unwritten_tables", async () => {
      const pool = createPool();
      const schema = uniqueSchema();
      // Fresh install applies 001..017 and ends with none of the five tables or their three indexes.
      await (await createPostgresPersistence({ pool, schema })).close();
      assert.deepEqual(await existingObjects(pool, schema, MIGRATION_017_UNWRITTEN_TABLES), []);
      assert.deepEqual(await existingObjects(pool, schema, DROPPED_INDEXES), []);
      assert.deepEqual(await existingObjects(pool, schema, ["prism_retention_policies"]), ["prism_retention_policies"]);

      // Upgrade from schema 16 drops all five tables and their indexes cleanly.
      await rewindToSchema20(pool, schema);
      await pool.query(buildRollback020Ddl(schema));
      await pool.query(buildRollback019Ddl(schema));
      await pool.query(buildRollback018Ddl(schema));
      await pool.query(buildRollback017Ddl(schema));
      assert.equal((await existingObjects(pool, schema, MIGRATION_017_UNWRITTEN_TABLES)).length, 5);
      await (await createPostgresPersistence({ pool, schema })).close();
      assert.deepEqual(await existingObjects(pool, schema, MIGRATION_017_UNWRITTEN_TABLES), []);
      assert.deepEqual(await existingObjects(pool, schema, DROPPED_INDEXES), []);
    });

    it("migration_017_refuses_a_non_empty_table_and_avoids_cascading_host_objects", async () => {
      const pool = createPool();
      const schema = uniqueSchema();
      await (await createPostgresPersistence({ pool, schema })).close();
      await rewindToSchema20(pool, schema);
      await pool.query(buildRollback020Ddl(schema));
      await pool.query(buildRollback019Ddl(schema));
      await pool.query(buildRollback018Ddl(schema));
      await pool.query(buildRollback017Ddl(schema));

      await pool.query(
        `INSERT INTO ${qualifyTable(schema, "prism_agent_definitions")} (id, name, version, agent_definition, created_at)
         VALUES ('def-1', 'custom', '1.0.0', '{}', '2026-01-01T00:00:00.000Z')`,
      );

      await assert.rejects(
        () => createPostgresPersistence({ pool, schema }),
        (error: unknown) =>
          error instanceof PersistenceMigrationError &&
          error.code === "ERR_PRISM_PERSISTENCE_MIGRATION" &&
          error.message.includes("prism_agent_definitions"),
      );

      // Nothing was dropped and 017 was not recorded.
      assert.equal((await existingObjects(pool, schema, MIGRATION_017_UNWRITTEN_TABLES)).length, 5);
      const count017 = Number(
        (await pool.query(`SELECT count(*) AS n FROM ${qualifyTable(schema, "prism_migrations")} WHERE name = '017_drop_unwritten_tables'`))
          .rows[0]?.n,
      );
      assert.equal(count017, 0);

      // Emptying the table but keeping a host-owned dependent view must NOT cascade-drop the host view.
      await pool.query(`DELETE FROM ${qualifyTable(schema, "prism_agent_definitions")}`);
      await pool.query(
        `CREATE VIEW ${qualifyTable(schema, "host_custom_view")} AS SELECT id FROM ${qualifyTable(schema, "prism_tenants")}`,
      );
      await assert.rejects(
        () => createPostgresPersistence({ pool, schema }),
        (error: unknown) => (error as { code?: string }).code === "2BP01",
      );
      assert.deepEqual(await existingObjects(pool, schema, ["host_custom_view"]), ["host_custom_view"]);
      assert.equal((await existingObjects(pool, schema, MIGRATION_017_UNWRITTEN_TABLES)).length, 5);

      // Dropping the host view lets 017 succeed.
      await pool.query(`DROP VIEW ${qualifyTable(schema, "host_custom_view")}`);
      await (await createPostgresPersistence({ pool, schema })).close();
      assert.deepEqual(await existingObjects(pool, schema, MIGRATION_017_UNWRITTEN_TABLES), []);
    });

    it("migration_017_rollback_recreates_the_tables", async () => {
      const pool = createPool();
      const schema = uniqueSchema();
      await (await createPostgresPersistence({ pool, schema })).close();
      await rewindToSchema20(pool, schema);
      await pool.query(buildRollback020Ddl(schema));
      await pool.query(buildRollback019Ddl(schema));
      await pool.query(buildRollback018Ddl(schema));
      await pool.query(buildRollback017Ddl(schema));

      assert.equal((await existingObjects(pool, schema, MIGRATION_017_UNWRITTEN_TABLES)).length, 5);
      assert.equal((await existingObjects(pool, schema, DROPPED_INDEXES)).length, 3);

      const contract = createPersistenceMigrationContract();
      const applied = (
        await pool.query(`SELECT name, version, checksum FROM ${qualifyTable(schema, "prism_migrations")} ORDER BY applied_at, id`)
      ).rows;
      assert.deepEqual(
        applied,
        contract.steps.slice(0, 16).map((step) => ({ name: step.name, version: String(step.version), checksum: step.checksum })),
      );
      assert.doesNotThrow(() => assertAppliedPersistenceMigrations(contract, applied));

      // Re-opening re-applies 017 cleanly.
      await (await createPostgresPersistence({ pool, schema })).close();
      assert.deepEqual(await existingObjects(pool, schema, MIGRATION_017_UNWRITTEN_TABLES), []);
    });

    it("delete_session_no_longer_touches_prism_branches", async () => {
      const pool = createPool();
      const schema = uniqueSchema();
      const store = await createPostgresPersistence({ pool, schema });
      try {
        assert.deepEqual(await existingObjects(pool, schema, ["prism_branches"]), []);

        await store.append({
          id: "e-del",
          sessionId: "s-del",
          timestamp: "2026-01-01T00:00:00.000Z",
          kind: "label",
          label: "delete-me",
          metadata: { tenantId: "t1" },
        });
        await store.append({
          id: "e-ret",
          sessionId: "s-ret",
          timestamp: "2020-01-01T00:00:00.000Z",
          kind: "label",
          label: "expire-me",
          metadata: { tenantId: "t1" },
        });

        assert.equal(await store.deleteSession("s-del", { tenantId: "t1" }), true);
        assert.equal((await store.list("s-del")).length, 0);

        const retention = await store.lifecycle.applyRetention({
          tenantId: "t1",
          policy: { id: "p1", createdAt: "2026-01-01T00:00:00.000Z", maxAgeDays: 0 },
        });
        assert.deepEqual(retention.deleted, ["s-ret"]);
      } finally {
        await store.close();
      }
    });
  });
});
