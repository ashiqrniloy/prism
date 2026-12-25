import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { PersistencePage, SessionEntry, SessionEntryQuery } from "@arnilo/prism";
import {
  AGENT_EVENTS_POSITION_INDEX,
  assertAdapterSchemaMatchesModel,
  assertAppliedPersistenceMigrations,
  assertMigrationUpAndReopen,
  assertParameterizedQuery,
  assertPersistenceMigrationContract,
  assertPersistenceQueryPaginationConforms,
  assertPersistenceSchemaModel,
  assertPersistenceSchemaShape,
  assertTenantScopedQueryIsolation,
  createPersistenceMigrationContract,
  createPersistenceSchemaModel,
  getPersistencePaginationCursors,
  LEGAL_HOLDS_RESOURCE_INDEX,
  PERSISTENCE_SCHEMA_VERSION,
  POLICY_DECISIONS_TENANT_CREATED_INDEX,
  PRISM_RUNS_TRACE_INDEX,
  SESSION_ENTRIES_RUN_INDEX,
  SESSION_ENTRIES_SEQ_INDEX,
  SESSIONS_OWNER_UPDATED_INDEX,
  SESSIONS_RETENTION_POLICY_INDEX,
  SESSIONS_SUSPENDED_INDEX,
  tenantScopedUniqueKey,
} from "../persistence-schema.js";

void describe("persistence schema model", () => {
  it("canonical model validates and includes required tables", () => {
    const model = createPersistenceSchemaModel();
    assert.equal(model.version, PERSISTENCE_SCHEMA_VERSION);
    assertPersistenceSchemaModel(model);
    assert.ok(model.tables.some((table) => table.name === "prism_session_append_idempotency"));
    assert.deepEqual(model.tables.find((table) => table.name === "prism_session_append_idempotency")?.primaryKey, [
      "session_id",
      "expected_parent_id",
      "idempotency_key",
    ]);
  });

  it("documents pagination cursors for indexed reads", () => {
    const cursors = getPersistencePaginationCursors();
    assert.ok(cursors.some((cursor) => cursor.columns.includes("sequence")));
    assert.ok(cursors.some((cursor) => cursor.table === "prism_session_entries"));
  });

  it("migration contract is strictly increasing and ends at target version", () => {
    const contract = createPersistenceMigrationContract();
    assertPersistenceMigrationContract(contract);
    assertMigrationUpAndReopen(
      contract,
      contract.steps.map((step) => ({ name: step.name, version: String(step.version), checksum: step.checksum })),
      contract.steps.map((step) => ({ name: step.name, version: String(step.version), checksum: step.checksum })),
    );
  });

  it("rejects migration history drift and permits only complete legacy checksum backfill", () => {
    const contract = createPersistenceMigrationContract();
    const valid = contract.steps.map((step) => ({ name: step.name, version: String(step.version), checksum: step.checksum }));
    assert.deepEqual(assertAppliedPersistenceMigrations(contract, valid), { legacyChecksums: false });
    assert.deepEqual(
      assertAppliedPersistenceMigrations(
        contract,
        valid.map((step) => ({ ...step, checksum: null })),
      ),
      { legacyChecksums: true },
    );
    assert.throws(() => assertAppliedPersistenceMigrations(contract, [{ ...valid[0]!, checksum: "bad" }]), /checksum mismatch/);
    assert.throws(() => assertAppliedPersistenceMigrations(contract, [valid[1]!, valid[0]!]), /does not match/);
    assert.throws(
      () => assertAppliedPersistenceMigrations(contract, [...valid.slice(0, 2), { ...valid[2]!, checksum: null }]),
      /incomplete legacy/,
    );
  });

  it("compares complete normalized schema shape", () => {
    const model = createPersistenceSchemaModel();
    const shape = {
      tables: model.tables.map((table) => ({
        name: table.name,
        // Plan 230 Task 4: `seq` and its index are PostgreSQL-only.
        columns: table.columns
          .filter((column) => column.dialects === undefined || column.dialects.includes("sqlite"))
          .map((column) => ({
            name: column.name,
            type:
              column.type === "integer" || column.type === "bigint" || column.type === "boolean"
                ? "INTEGER"
                : column.type === "number"
                  ? "REAL"
                  : "TEXT",
            nullable: column.nullable === true,
            defaultValue: column.defaultValue,
          })),
        primaryKey: table.primaryKey,
        uniqueKeys: table.uniqueKeys ?? [],
        foreignKeys: table.foreignKeys ?? [],
      })),
      indexes: model.indexes
        .filter((index) => index.dialects === undefined || index.dialects.includes("sqlite"))
        .map((index) => ({
          name: index.name,
          table: index.table,
          columns: index.columns,
          unique: index.unique === true,
        })),
    };
    assert.doesNotThrow(() => assertPersistenceSchemaShape(shape, "sqlite", model));
    // The same shape lacks PostgreSQL's `seq`, so it is not a PostgreSQL schema.
    assert.throws(() => assertPersistenceSchemaShape(shape, "postgres", model), /prism_\w+ has unexpected columns|incompatible type/);
    const drifted = structuredClone(shape);
    drifted.tables.find((table) => table.name === "prism_usage")!.columns.find((column) => column.name === "scope")!.defaultValue =
      "'turn'";
    assert.throws(() => assertPersistenceSchemaShape(drifted, "sqlite", model), /incompatible default/);
  });

  it("session_entry_seq_is_postgres_only: migration 013 and the seq index apply to PostgreSQL alone", () => {
    const model = createPersistenceSchemaModel();
    const entries = model.tables.find((table) => table.name === "prism_session_entries");
    assert.deepEqual(
      entries?.columns.find((column) => column.name === "seq"),
      { name: "seq", type: "bigint", dialects: ["postgres"] },
    );
    assert.deepEqual(model.indexes.find((index) => index.name === SESSION_ENTRIES_SEQ_INDEX)?.dialects, ["postgres"]);
    const step = createPersistenceMigrationContract().steps.find((candidate) => candidate.version === 13);
    assert.equal(step?.name, "013_session_entry_seq");
    const withoutSeq = model.indexes.filter((index) => index.name !== SESSION_ENTRIES_SEQ_INDEX).map((index) => index.name);
    const tables = model.tables.map((table) => table.name);
    // A SQLite adapter (no dialect named) needs no seq index; a PostgreSQL adapter does.
    assert.doesNotThrow(() => assertAdapterSchemaMatchesModel(tables, withoutSeq, model));
    assert.doesNotThrow(() => assertAdapterSchemaMatchesModel(tables, withoutSeq, model, "sqlite"));
    assert.throws(() => assertAdapterSchemaMatchesModel(tables, withoutSeq, model, "postgres"), /prism_session_entries_session_seq_idx/);
  });

  it("legal_hold_resource_index_is_migration_014: an owner-free hold lookup for every dialect", () => {
    const model = createPersistenceSchemaModel();
    const index = model.indexes.find((candidate) => candidate.name === LEGAL_HOLDS_RESOURCE_INDEX);
    assert.deepEqual(index?.columns, ["resource_kind", "resource_id"]);
    assert.equal(index?.dialects, undefined);
    const step = createPersistenceMigrationContract().steps.find((candidate) => candidate.version === 14);
    assert.equal(step?.name, "014_legal_hold_resource_index");
  });

  it("session_owner_columns_is_migration_015: an owner-scoped session page index for every dialect", () => {
    const model = createPersistenceSchemaModel();
    const index = model.indexes.find((candidate) => candidate.name === SESSIONS_OWNER_UPDATED_INDEX);
    assert.deepEqual(index?.columns, ["tenant_id", "account_id", "user_id", "updated_at", "id"]);
    assert.equal(index?.dialects, undefined);
    const step = createPersistenceMigrationContract().steps.find((candidate) => candidate.version === 15);
    assert.equal(step?.name, "015_session_owner_columns");
  });

  it("store_services_is_migration_016: lease and checkpoint tables join the schema model and migration contract", () => {
    const model = createPersistenceSchemaModel();
    assert.ok(model.tables.some((table) => table.name === "prism_leases"));
    assert.ok(model.tables.some((table) => table.name === "prism_checkpoints"));
    assert.deepEqual(model.indexes.find((index) => index.name === "prism_leases_expiry_idx")?.columns, ["namespace", "expires_at"]);
    assert.deepEqual(model.indexes.find((index) => index.name === "prism_checkpoints_list_idx")?.columns, [
      "namespace",
      "category",
      "tenant_id",
      "updated_at",
      "key",
    ]);
    const step = createPersistenceMigrationContract().steps.find((candidate) => candidate.version === 16);
    assert.equal(step?.name, "016_store_services");
  });

  it("drop_unwritten_tables_is_migration_017: five never-written tables and their indexes leave the live schema model", () => {
    const model = createPersistenceSchemaModel();
    const tableNames = new Set(model.tables.map((table) => table.name));
    for (const dropped of ["prism_branches", "prism_agent_definitions", "prism_tenants", "prism_accounts", "prism_users"]) {
      assert.equal(tableNames.has(dropped as never), false, `${dropped} must leave the live schema model`);
    }
    assert.equal(tableNames.has("prism_retention_policies"), true, "prism_retention_policies stays for plan 272");
    const indexNames = new Set(model.indexes.map((index) => index.name));
    for (const dropped of ["prism_branches_session_name_idx", "prism_branches_leaf_idx", "prism_agent_definitions_name_version_idx"]) {
      assert.equal(indexNames.has(dropped), false, `${dropped} must leave the live schema model`);
    }
    const step = createPersistenceMigrationContract().steps.find((candidate) => candidate.version === 17);
    assert.equal(step?.name, "017_drop_unwritten_tables");
  });

  it("adapter schema matcher requires canonical tables and indexes", () => {
    const model = createPersistenceSchemaModel();
    assertAdapterSchemaMatchesModel(
      model.tables.map((table) => table.name),
      model.indexes.map((index) => index.name),
      model,
    );
  });

  it("tenantScopedUniqueKey prefixes tenant columns", () => {
    assert.deepEqual(tenantScopedUniqueKey(["idempotency_key"]), ["tenant_id", "idempotency_key"]);
  });

  it("rejects interpolated SQL values", () => {
    assert.throws(() => assertParameterizedQuery("SELECT * FROM t WHERE id = 'abc'", ["abc"]), /interpolate a bound string value/);
    assert.doesNotThrow(() => assertParameterizedQuery("SELECT * FROM t WHERE id = $1", ["abc"]));
  });

  it("pagination conformance detects overlapping cursor pages", async () => {
    const rows = new Map<string, SessionEntry>();
    const fixture = {
      seedEntries(entries: readonly SessionEntry[]) {
        for (const entry of entries) rows.set(entry.id, entry);
      },
      async queryEntries(query: SessionEntryQuery): Promise<PersistencePage<SessionEntry>> {
        const items = [...rows.values()]
          .filter((row) => row.sessionId === query.sessionId)
          .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
        const start = query.cursor ? items.findIndex((row) => row.id === query.cursor) + 1 : 0;
        const page = items.slice(start, start + (query.limit ?? items.length));
        const next = items[start + page.length];
        return { items: page, nextCursor: next?.id };
      },
    };
    await assertPersistenceQueryPaginationConforms(fixture);
  });

  it("tenant query isolation rejects cross-tenant primary id collisions", async () => {
    await assertTenantScopedQueryIsolation(async (tenantId) => {
      if (tenantId === "tenant-a") return [{ id: "run-a", tenantId: "tenant-a" }];
      return [{ id: "run-b", tenantId: "tenant-b" }];
    });
    await assert.rejects(() => assertTenantScopedQueryIsolation(async (tenantId) => [{ id: "shared", tenantId }]), /Tenant collision/);
  });
});

it("evaluation migration preserves shipped checksums for steps 1–10", () => {
  assert.deepEqual(
    createPersistenceMigrationContract()
      .steps.slice(0, 10)
      .map((step) => step.checksum),
    [
      "1076a7ec27098334a839403e1eaa401ece2fbb7079647d8c60669a315a797aed",
      "611372c6b892358a43138cc051330be68a2761eb745a75f8467d13a591ab3196",
      "c851934ffe7efe005504c80ace432143b09e9fd55f677d3169535477a640e1e1",
      "b5dab838ef42a425ea878c78b14322e64ccacd427ffede54ffeef74429c90335",
      "8548b1e5e5ceeb29042522c9679319b20214a483f49bb059ad203f32c4ebc27c",
      "12b4a8281cd7b0ff60db51cbdca8012c4ebd459f07f14301588fde5703dbc6d9",
      "7301f3ba7598ff5a12069e9243e21799c7a6616f4f8efc1b13acecf62fff990e",
      "f4b7bb20e97dcadfbf3dd921f3c762659c1f4f8271fea15290adbaaa22d85f99",
      "4e0cd1848160a1209f7de80141d1dcd400ee5aa625a22942a8f6b5a95d5a1e6b",
      "871434bf1c688a29f8d0e437ccfd2f213b5ca360df267215fad0642d07eac7f5",
    ],
  );
});

it("migration_history_checksums_1_to_17_unchanged: tables and indexes added or dropped later never leak into an earlier step", () => {
  // Steps 11–14 pinned before plan 246 Task 2; step 15 pinned before Task 4; step 16 pinned before Task 5 dropped the unwritten tables;
  // step 17 pinned before plan 261 Task 10 added 018_session_search_rowid.
  assert.deepEqual(
    createPersistenceMigrationContract()
      .steps.slice(10, 17)
      .map((step) => step.checksum),
    [
      "c5246a4fe37400b0263d4845010c7b5c6311adcaaef280b8667c4abec737c865",
      "7af62dddcf47cb896693a8dd81785bc1b0c207ec12449ed9e1a42f51f0a0a39f",
      "937f41738ce5e2f439cd2fbf9bff1c103bc740a0f93e8ee19ecc4bb27bd9529b",
      "67fc6c4e867882554ec35271f6d09ebadfa68d67f22baed2646e9daa54d143cd",
      "d88ea7549c099610b884df1e56cf154fea8390367ced66e6423f8a2813ffec9f",
      "466ed59ca44d551b2660829dd98d7c71d4dafc92802d8242a06bd8047ce7bfd8",
      "64c38d49d5b3e9d53f4eb1d1850101b91ffdb26a2f6c0be84fc4283d740edc55",
    ],
  );
});

it("session_search_rowid_is_migration_018: SQLite-only and adds no shared table", () => {
  const step = createPersistenceMigrationContract().steps.find((candidate) => candidate.version === 18);
  assert.equal(step?.name, "018_session_search_rowid");
  const tableNames = new Set<string>(createPersistenceSchemaModel().tables.map((table) => table.name));
  assert.equal(tableNames.has("prism_session_search_rowid"), false, "the rowid map is adapter-local, like the FTS table");
});

it("run_trace_id_is_migration_019: trace columns on all four ledger tables and the run trace index", () => {
  const model = createPersistenceSchemaModel();
  for (const tableName of ["prism_runs", "prism_agent_events", "prism_tool_calls", "prism_usage"] as const) {
    const column = model.tables.find((table) => table.name === tableName)?.columns.find((candidate) => candidate.name === "trace_id");
    assert.deepEqual(column, { name: "trace_id", type: "text", nullable: true });
  }
  const index = model.indexes.find((candidate) => candidate.name === PRISM_RUNS_TRACE_INDEX);
  assert.deepEqual(index?.columns, ["tenant_id", "trace_id"]);
  const step = createPersistenceMigrationContract().steps.find((candidate) => candidate.version === 19);
  assert.equal(step?.name, "019_run_trace_id");
});

it("session_suspended_marker_is_migration_020: nullable suspended_at and owner-scoped partial index", () => {
  const model = createPersistenceSchemaModel();
  const column = model.tables
    .find((table) => table.name === "prism_sessions")
    ?.columns.find((candidate) => candidate.name === "suspended_at");
  assert.deepEqual(column, { name: "suspended_at", type: "timestamp", nullable: true });
  const index = model.indexes.find((candidate) => candidate.name === SESSIONS_SUSPENDED_INDEX);
  assert.deepEqual(index?.columns, ["tenant_id", "account_id", "user_id", "updated_at", "id"]);
  const step = createPersistenceMigrationContract().steps.find((candidate) => candidate.version === 20);
  assert.equal(step?.name, "020_session_suspended_marker");
});

it("migration_history_checksums_18_to_20_unchanged: plan 272's tables, columns and indexes never leak into an earlier step", () => {
  // Read from the contract before plan 272 changed the schema model.
  assert.deepEqual(
    createPersistenceMigrationContract()
      .steps.slice(17, 20)
      .map((step) => step.checksum),
    [
      "011dc39df3b8b1ca395bce2ef03d914abe4195bf7f6762f830185912240b1955",
      "7372a906239bb52dfcc5c73cfb08de3c92f2c7f9bd3873c0b1641d9df27ab763",
      "e7fcee04e5088de095fa44efd0b416e843362226625c0f5d85fc5b9e41b0a40f",
    ],
  );
});

it("governance_steps_are_migrations_021_to_024: ledger, hold expiry, data keys and event position", () => {
  const steps = createPersistenceMigrationContract().steps.slice(20, 24);
  assert.deepEqual(
    steps.map((step) => step.name),
    ["021_policy_decisions", "022_legal_hold_expiry", "023_data_keys", "024_event_position"],
  );
  // Read from the contract before step 025 changed the schema model.
  assert.deepEqual(
    steps.map((step) => step.checksum),
    [
      "374ae20fdbe23ae87994fcadd2c947ea5a5aef673ada81f9defd107e9fa88bee",
      "e46db953ac525b5206ba18d9a25ad3d45ca6494e3d07aea1866b10db44d03c45",
      "1fa1c8324cd95ab4ee72452ed2a675bf79f645dcd7102259c90edd788332551f",
      "5723c9e11471a12018048e6d5a1087761b825735bae0ead39534e0d073f3b68d",
    ],
  );
  const model = createPersistenceSchemaModel();
  const table = (name: string) => model.tables.find((candidate) => candidate.name === name);
  const index = (name: string) => model.indexes.find((candidate) => candidate.name === name)?.columns;
  assert.deepEqual(table("prism_policy_decisions")?.uniqueKeys, [["tenant_id", "sequence"]]);
  assert.equal(table("prism_policy_decisions")?.columns.find((column) => column.name === "tenant_id")?.nullable, undefined);
  assert.equal(table("prism_legal_holds")?.columns.find((column) => column.name === "expires_at")?.nullable, true);
  assert.deepEqual(table("prism_data_keys")?.primaryKey, ["key_id"]);
  assert.deepEqual(index(POLICY_DECISIONS_TENANT_CREATED_INDEX), ["tenant_id", "created_at", "id"]);
  assert.deepEqual(index(SESSIONS_RETENTION_POLICY_INDEX), ["retention_policy_id", "updated_at", "id"]);
  assert.deepEqual(index(SESSION_ENTRIES_RUN_INDEX), ["run_id"]);
  assert.deepEqual(index(AGENT_EVENTS_POSITION_INDEX), ["tenant_id", "position"]);
});

it("tool_results_step_is_migration_025: one row per session and ref, tied to its session", () => {
  assert.deepEqual(
    createPersistenceMigrationContract()
      .steps.slice(24)
      .map((step) => step.name),
    ["025_tool_results"],
  );
  assert.equal(PERSISTENCE_SCHEMA_VERSION, 25);
  const table = createPersistenceSchemaModel().tables.find((candidate) => candidate.name === "prism_tool_results");
  assert.deepEqual(table?.uniqueKeys, [["session_id", "ref"]]);
  assert.deepEqual(table?.foreignKeys, [{ columns: ["session_id"], referencesTable: "prism_sessions", referencesColumns: ["id"] }]);
});
