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
  ROLLBACK_018_SESSION_SEARCH_ROWID,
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
  ({ createPostgresPersistence } = postgres);
  ({ createSqlitePersistence, ROLLBACK_018_SESSION_SEARCH_ROWID } = await import("@arnilo/prism-extensions/store-sqlite"));
  Pool = (await import("pg")).Pool;
  Database = (await import("bun:sqlite")).Database;
}

// 018_session_search_rowid (Phase 21 Part I Task 10): SQLite adds `prism_session_search_rowid`, the FTS5 rowid
// map a session delete reads instead of scanning the search table; PostgreSQL changes nothing. The drill rolls
// the schema back one version with each store's published rollback (`buildRollback018Ddl` /
// `ROLLBACK_018_SESSION_SEARCH_ROWID`), checks the data with raw SQL at the previous shape, then re-applies.
const LAST_STEP = "018_session_search_rowid";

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
    assert.equal((await store.list(sessionId)).length, 2, "seed must land");
    mark("seed");

    const before = (await store.list(sessionId)).map((entry) => entry.id);

    // Downgrade one version: 018's published rollback (no Postgres object; removes the 018 history row).
    await pool.query(pgMigrations.buildRollback018Ddl(schema));
    mark("downgrade-last");

    // At the previous shape the seeded rows survive.
    const raw = await pool.query(`SELECT count(*)::int AS n FROM ${schema}.prism_session_entries WHERE session_id = $1`, [sessionId]);
    assert.equal(raw.rows[0].n, 2, "seeded durable data must survive the downgrade");
    mark("verify-previous-shape");

    // Re-apply restores the index; the store works and keeps the order.
    const reapplied = await pgMigrations.applyPostgresMigrations(pool, schema);
    assert.equal(reapplied.length, expectedStepCount, "re-apply must restore the contract");
    await pgMigrations.verifyMigrationIdempotency(pool, schema);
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
    assert.equal((await store.list(sessionId)).length, 2, "seed must land");
    store.close();
    steps.push("apply+seed");

    // Downgrade one version (018's published rollback: drop the FTS rowid map) on the raw handle.
    const raw = new Database(filename);
    raw.exec(ROLLBACK_018_SESSION_SEARCH_ROWID);
    assert.equal(raw.prepare("SELECT count(*) AS n FROM prism_migrations WHERE name = ?").get(LAST_STEP).n, 0);
    raw.close();
    steps.push("downgrade-last");

    const reopened = createSqlitePersistence({ filename }); // re-applies the newest step
    const survived = await reopened.list(sessionId);
    assert.equal(survived.length, 2, "seeded durable data must survive the downgrade/re-apply");
    await reopened.append({ ...seedEntries("x")[0], id: "drill-post", sessionId, timestamp: "2026-01-01T00:00:02.000Z" });
    assert.equal((await reopened.list(sessionId)).length, 3, "store must work after re-apply");
    assert.equal(await reopened.deleteSession(sessionId), true, "the re-applied map must serve a session delete");
    reopened.close();
    const check = new Database(filename);
    assert.equal(check.prepare("SELECT count(*) AS n FROM prism_session_search_fts").get().n, 0, "the delete must leave no search row");
    assert.equal(
      check.prepare("SELECT count(*) AS n FROM prism_session_search_rowid").get().n,
      0,
      "the delete must leave no rowid map row",
    );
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
