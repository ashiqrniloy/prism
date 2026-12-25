#!/usr/bin/env node
// Plan 060 migration rollback/restore drill (release evidence, not prose).
// Postgres: apply → seed via the real store → downgrade one version (the newest
// step's tables + its history row) → verify the older-shape store still works and
// seeded data survived → re-apply → verify idempotency + data → tamper a
// checksum row and prove the runner fails closed. SQLite: same flow
// in-process on a temp file. Imports the store packages by name (no build step).
//
// The drill targets the NEWEST migration and fails closed when that is not the
// step it knows how to invert: it read `010_session_links` (and a hard-coded count
// of 9) while the store shipped 011, so it failed every scheduled run (plan 215
// Task 36). Retarget it here when a migration lands.
//
// Safety: refuses any URL whose host is not localhost/127.0.0.1/::1 — CI and
// throwaway local databases only. `--self-test` checks that refusal without
// touching a database.
//
// Usage: bun scripts/drill-migration-rollback.mjs --url "postgres://prism:prism@localhost:5432/prism"

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
// Lazy deps: assigned only when run as a CLI (repo hygiene tests import this
// file to inspect its imports — no side effects, no database access).
let pgMigrations,
  createPostgresPersistence,
  createSqlitePersistence,
  ROLLBACK_025_TOOL_RESULTS,
  buildRollback025Ddl,
  Pool,
  Database,
  expectedStepCount,
  createPersistenceMigrationContract;
if (invokedDirectly) {
  const postgres = await import("@arnilo/prism-extensions/store-postgres");
  // The step count comes from the store's own contract: hard-coded, it read 9 while the store
  // shipped 11 migrations, so this drill failed every scheduled run (plan 215 Task 36).
  ({ createPersistenceMigrationContract } = await import("@arnilo/prism-extensions/store-codecs"));
  expectedStepCount = createPersistenceMigrationContract().steps.length;
  pgMigrations = postgres;
  ({ createPostgresPersistence, buildRollback025Ddl } = postgres);
  ({ createSqlitePersistence, ROLLBACK_025_TOOL_RESULTS } = await import("@arnilo/prism-extensions/store-sqlite"));
  Pool = (await import("pg")).Pool;
  Database = (await import("bun:sqlite")).Database;
}

// 025_tool_results: creates prism_tool_results, the full tool results a session keeps. The drill rolls one version back
// with each store's published rollback (`buildRollback025Ddl` / `ROLLBACK_025_TOOL_RESULTS`), checks seeded data at the
// previous shape, then re-applies and checks that the old results are gone, a new one is kept, and events keep their order.
const LAST_STEP = "025_tool_results";

function parseArgs(argv) {
  const args = { selfTest: false, url: undefined };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--self-test") args.selfTest = true;
    else if (argv[i] === "--url") args.url = argv[++i];
  }
  return args;
}

/** Fails closed on anything that is not a loopback CI/local database URL. */
export function assertCiUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("--url is not a valid URL");
  }
  if (!/^postgres(ql)?:$/.test(parsed.protocol)) throw new Error("--url must be a postgres:// URL");
  if (!["localhost", "127.0.0.1", "::1"].includes(parsed.hostname)) {
    throw new Error(`--url host "${parsed.hostname}" is not a loopback CI database (refusing production-looking URL)`);
  }
}

function seedEntries(sessionId) {
  return [
    { id: "drill-root", sessionId, timestamp: "2026-01-01T00:00:00.000Z", kind: "label", label: "drill-root" },
    { id: "drill-child", parentId: "drill-root", sessionId, timestamp: "2026-01-01T00:00:01.000Z", kind: "label", label: "drill-child" },
  ];
}

/** One redacted event of its own run: `position` must rise across runs. */
function drillEvent(sessionId, n) {
  const runId = `drill-run-${n}`;
  return {
    id: `drill-event-${n}`,
    sessionId,
    runId,
    tenantId: "drill-tenant",
    type: "run.started",
    timestamp: `2026-01-01T00:00:0${n}.000Z`,
    event: { type: "run.started", sessionId, runId },
    redacted: true,
  };
}

const drillResult = (sessionId) => ({
  ref: `prism-result:${"d".repeat(32)}`,
  sessionId,
  toolCallId: "drill-call",
  body: JSON.stringify("drill result"),
});

const POSITIONS_AFTER_REAPPLY = [
  ["drill-event-1", 1],
  ["drill-event-2", 2],
  ["drill-event-3", 3],
];

async function drillPostgres(url) {
  assertCiUrl(url);
  // Fail closed on drift: a new migration must retarget this drill, not silently break it.
  const newest = createPersistenceMigrationContract().steps.at(-1).name;
  assert.equal(newest, LAST_STEP, `drill must invert the newest migration (${newest}), not ${LAST_STEP}`);
  const pool = new Pool({ connectionString: url, max: 2 });
  const schema = `prism_drill_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const steps = [];
  const mark = (name) => {
    steps.push(name);
    if (process.env.PRISM_DRILL_DEBUG) console.error(`[drill] step: ${name}`);
  };
  try {
    const applied = await pgMigrations.applyPostgresMigrations(pool, schema);
    assert.equal(applied.length, expectedStepCount, `expected ${expectedStepCount} applied migrations, got ${applied.length}`);
    mark("apply-all");

    const sessionId = "drill-session";
    const store = await createPostgresPersistence({ pool, schema, skipMigrations: true }); // drill owns migrations
    for (const entry of seedEntries(sessionId)) await store.append(entry);
    for (const n of [1, 2]) await store.appendEvent(drillEvent(sessionId, n));
    await store.putToolResult(drillResult(sessionId));
    assert.equal((await store.list(sessionId)).length, 2, "seed must land");
    mark("seed");

    const before = (await store.list(sessionId)).map((entry) => entry.id);

    // Downgrade one version: 025's published rollback drops the tool-results table and its history row.
    await pool.query(buildRollback025Ddl(schema));
    mark("downgrade-last");

    // At the previous shape the seeded rows survive.
    const raw = await pool.query(`SELECT count(*)::int AS n FROM ${schema}.prism_session_entries WHERE session_id = $1`, [sessionId]);
    assert.equal(raw.rows[0].n, 2, "seeded durable data must survive the downgrade");
    const oldEvents = await pool.query(`SELECT * FROM ${schema}.prism_agent_events ORDER BY id`);
    assert.equal(oldEvents.rows.length, 2, "seeded events must survive the downgrade");
    const table = await pool.query("SELECT to_regclass($1) AS name", [`${schema}.prism_tool_results`]);
    assert.equal(table.rows[0].name, null, "the downgrade must remove the tool-results table");
    mark("verify-previous-shape");

    // Re-apply creates an empty table; the store works and keeps the order.
    const reapplied = await pgMigrations.applyPostgresMigrations(pool, schema);
    assert.equal(reapplied.length, expectedStepCount, "re-apply must restore the contract");
    await pgMigrations.assertPostgresSchemaReady(pool, schema);
    const restored = await createPostgresPersistence({ pool, schema, skipMigrations: true });
    assert.deepEqual(
      (await restored.list(sessionId)).map((entry) => entry.id),
      before,
      "re-apply must keep the data and its order",
    );
    await restored.append({
      ...seedEntries("x")[0],
      id: "drill-post",
      sessionId,
      parentId: before.at(-1),
      timestamp: "2026-01-01T00:00:02.000Z",
    });
    assert.equal((await restored.list(sessionId)).length, 3, "the store must work after re-apply");
    await restored.appendEvent(drillEvent(sessionId, 3));
    const numbered = await pool.query(`SELECT id, position FROM ${schema}.prism_agent_events ORDER BY position`);
    assert.deepEqual(
      numbered.rows.map((row) => [row.id, Number(row.position)]),
      POSITIONS_AFTER_REAPPLY,
      "events must keep their order and continue after it",
    );
    assert.equal(await restored.readToolResult(drillResult(sessionId)), undefined, "a dropped result must read as absent");
    await restored.putToolResult(drillResult(sessionId));
    assert.equal(await restored.readToolResult(drillResult(sessionId)), drillResult(sessionId).body, "a new result must be kept");
    mark("re-apply");

    // Breakage canary: tamper a checksum row; the runner must fail closed.
    const original = await pool.query(`SELECT checksum FROM ${schema}.prism_migrations WHERE name = '008_session_version'`);
    await pool.query(`UPDATE ${schema}.prism_migrations SET checksum = 'tampered' WHERE name = '008_session_version'`);
    await assert.rejects(() => pgMigrations.applyPostgresMigrations(pool, schema), "tampered checksum must fail closed");
    await pool.query(`UPDATE ${schema}.prism_migrations SET checksum = $1 WHERE name = '008_session_version'`, [original.rows[0].checksum]);
    await pgMigrations.applyPostgresMigrations(pool, schema);
    mark("checksum-fail-closed");

    return { store: "postgres", schema, steps };
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    await pool.end();
  }
}

async function drillSqlite() {
  const dir = mkdtempSync(join(tmpdir(), "prism-drill-sqlite-"));
  const filename = join(dir, "drill.sqlite");
  const steps = [];
  try {
    const sessionId = "drill-session";
    const store = createSqlitePersistence({ filename });
    for (const entry of seedEntries(sessionId)) await store.append(entry);
    for (const n of [1, 2]) store.appendEvent(drillEvent(sessionId, n));
    await store.putToolResult(drillResult(sessionId));
    assert.equal((await store.list(sessionId)).length, 2, "seed must land");
    store.close();
    steps.push("apply+seed");

    // Downgrade one version (025's published rollback: drop the tool-results table) on the raw handle.
    const raw = new Database(filename);
    raw.exec(ROLLBACK_025_TOOL_RESULTS);
    assert.equal(raw.prepare("SELECT count(*) AS n FROM prism_migrations WHERE name = ?").get(LAST_STEP).n, 0);
    const oldEvents = raw.prepare("SELECT * FROM prism_agent_events ORDER BY id").all();
    assert.equal(oldEvents.length, 2, "seeded events must survive the downgrade");
    const table = raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'prism_tool_results'").get();
    assert.equal(table.n, 0, "the downgrade must remove the tool-results table");
    raw.close();
    steps.push("downgrade-last");

    const reopened = createSqlitePersistence({ filename }); // re-applies the newest step
    const survived = await reopened.list(sessionId);
    assert.equal(survived.length, 2, "seeded durable data must survive the downgrade/re-apply");
    await reopened.append({ ...seedEntries("x")[0], id: "drill-post", sessionId, timestamp: "2026-01-01T00:00:02.000Z" });
    assert.equal((await reopened.list(sessionId)).length, 3, "store must work after re-apply");
    reopened.appendEvent(drillEvent(sessionId, 3));
    const events = new Database(filename, { readonly: true });
    assert.deepEqual(
      events
        .prepare("SELECT id, position FROM prism_agent_events ORDER BY position")
        .all()
        .map((row) => [row.id, row.position]),
      POSITIONS_AFTER_REAPPLY,
      "events must keep their order and continue after it",
    );
    events.close();
    assert.equal(await reopened.readToolResult(drillResult(sessionId)), undefined, "a dropped result must read as absent");
    await reopened.putToolResult(drillResult(sessionId));
    assert.equal(await reopened.readToolResult(drillResult(sessionId)), drillResult(sessionId).body, "a new result must be kept");
    assert.equal(await reopened.deleteSession(sessionId), true, "a session delete must work after re-apply");
    reopened.close();
    const check = new Database(filename);
    assert.equal(check.prepare("SELECT count(*) AS n FROM prism_session_search_fts").get().n, 0, "the delete must leave no search row");
    assert.equal(
      check.prepare("SELECT count(*) AS n FROM prism_session_search_rowid").get().n,
      0,
      "the delete must leave no rowid map row",
    );
    assert.equal(check.prepare("SELECT count(*) AS n FROM prism_tool_results").get().n, 0, "the delete must leave no tool result");
    check.close();
    steps.push("verify-compat+re-apply");
    return { store: "sqlite", steps };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (invokedDirectly) {
  const args = parseArgs(process.argv.slice(2));
  if (args.selfTest) {
    for (const [url, shouldPass] of [
      ["postgres://u:p@db.prod.example.com:5432/prism", false],
      ["postgres://prism:prism@localhost:5432/prism", true],
      ["postgres://prism:prism@127.0.0.1:5432/prism", true],
      ["mysql://a@localhost/x", false],
    ]) {
      try {
        assertCiUrl(url);
        assert.ok(shouldPass, `safety must refuse ${url}`);
      } catch (error) {
        assert.ok(!shouldPass, `safety must accept ${url}: ${error.message}`);
      }
    }
    console.log("self-test: URL safety refusals verified (no database touched)");
    process.exit(0);
  }
  if (!args.url) {
    console.error("usage: drill-migration-rollback.mjs --url postgres://user:pass@localhost:5432/db [--self-test]");
    process.exit(2);
  }

  const started = Date.now();
  try {
    const postgres = await drillPostgres(args.url);
    const sqlite = await drillSqlite();
    console.log(JSON.stringify({ ok: true, durationMs: Date.now() - started, postgres, sqlite }, null, 2));
  } catch (error) {
    console.error(`drill FAILED after ${Date.now() - started}ms:`, error.message || error);
    process.exit(1);
  }
}
