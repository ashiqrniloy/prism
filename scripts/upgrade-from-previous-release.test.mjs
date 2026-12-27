// Plan 278 Task 14: stores written by the published previous release (Prism 0.16.1 kernel and
// @arnilo/prism-extensions 0.16.0, schema 15) open under this candidate with every entry,
// branch and owner intact on SQLite and Postgres, and the documented rollback to schema 15
// opens again under the published packages.

import { Database } from "bun:sqlite";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildRollback016Ddl,
  buildRollback017Ddl,
  buildRollback018Ddl,
  buildRollback019Ddl,
  buildRollback020Ddl,
  buildRollback021Ddl,
  buildRollback022Ddl,
  buildRollback023Ddl,
  buildRollback024Ddl,
  buildRollback025Ddl,
  createPostgresPersistence,
} from "@arnilo/prism-extensions/store-postgres";
import { createSqlitePersistence } from "@arnilo/prism-extensions/store-sqlite";
import { Pool } from "pg";

const SESSION_ID = "previous-release-session";
const OWNER = { tenantId: "previous-tenant", accountId: "previous-account", userId: "previous-user" };

const OLD_PACKAGE_SCRIPT = `
import assert from "node:assert/strict";
import { createSqlitePersistence } from "@arnilo/prism-extensions/store-sqlite";
import { createPostgresPersistence } from "@arnilo/prism-extensions/store-postgres";

const config = JSON.parse(process.argv[2]);
const sessionId = config.sessionId;
const owner = config.owner;

async function verify(store) {
  const entries = await store.list(sessionId);
  assert.deepEqual(
    entries.map((entry) => [entry.id, entry.parentId ?? null]).sort(),
    [["branch-a", "root"], ["branch-b", "root"], ["root", null]],
    "every entry and branch link survives",
  );
  for (const [leaf, expected] of [["branch-a", ["root", "branch-a"]], ["branch-b", ["root", "branch-b"]]]) {
    const page = await store.readBranchPath?.({ sessionId, leafId: leaf });
    assert.ok(page, "readBranchPath available");
    assert.deepEqual(page.items.map((entry) => entry.id), expected, \`branch \${leaf} intact\`);
  }
  const sessions = await store.querySessions({ id: sessionId });
  assert.equal(sessions.items.length, 1);
  assert.deepEqual(
    {
      tenantId: sessions.items[0].tenantId,
      accountId: sessions.items[0].accountId,
      userId: sessions.items[0].userId,
    },
    owner,
    "owner columns intact",
  );
  const listed = await store.listSessions({ ...owner, limit: 10 });
  assert.ok(listed.items.some((item) => item.sessionId === sessionId), "scoped session listing finds the owner");
  const migrations = await store.queryMigrations({ limit: 100 });
  assert.equal(migrations.items.length, 15, "published store stays on schema 15");
}

async function seed(store) {
  await store.appendSession({
    id: sessionId,
    ...owner,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const entry = (id, parentId, n) => ({
    id,
    sessionId,
    ...(parentId ? { parentId } : {}),
    timestamp: \`2026-01-01T00:00:0\${n}.000Z\`,
    kind: "message",
    message: { role: "user", content: [{ type: "text", text: \`entry \${id}\` }] },
    metadata: owner,
  });
  await store.append(entry("root", null, 0));
  await store.append(entry("branch-a", "root", 1));
  await store.append(entry("branch-b", "root", 2));
  await verify(store);
}

if (config.store === "sqlite") {
  const store = createSqlitePersistence({ filename: config.filename });
  try {
    if (config.action === "seed") await seed(store);
    else await verify(store);
  } finally {
    store.close();
  }
} else {
  const store = await createPostgresPersistence({ connectionString: config.url, schema: config.schema });
  try {
    if (config.action === "seed") await seed(store);
    else await verify(store);
  } finally {
    await store.close();
  }
}
`;

function runOld(consumer, payload) {
  const result = spawnSync("bun", ["old-store.mjs", JSON.stringify(payload)], {
    cwd: consumer,
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(
    result.status,
    0,
    `published 0.16.1 packages failed (${payload.store}/${payload.action}):\n${result.stdout}\n${result.stderr}`,
  );
}

async function verifyCandidate(store) {
  const entries = await store.list(SESSION_ID);
  assert.deepEqual(
    entries.map((entry) => [entry.id, entry.parentId ?? null]).sort(),
    [
      ["branch-a", "root"],
      ["branch-b", "root"],
      ["root", null],
    ],
    "candidate keeps every entry and branch link",
  );
  const read = store.readBranchPath;
  assert.equal(typeof read, "function", "candidate readBranchPath available");
  assert.deepEqual(
    (await read({ sessionId: SESSION_ID, leafId: "branch-a" })).items.map((entry) => entry.id),
    ["root", "branch-a"],
  );
  assert.deepEqual(
    (await read({ sessionId: SESSION_ID, leafId: "branch-b" })).items.map((entry) => entry.id),
    ["root", "branch-b"],
  );
  const { items } = await store.querySessions({ id: SESSION_ID });
  assert.equal(items.length, 1);
  assert.deepEqual(
    { tenantId: items[0].tenantId, accountId: items[0].accountId, userId: items[0].userId },
    OWNER,
    "candidate keeps the owner columns",
  );
  const listed = await store.listSessions({ ...OWNER, limit: 10 });
  assert.ok(
    listed.items.some((item) => item.sessionId === SESSION_ID),
    "candidate scoped listing finds the session",
  );
  const migrations = await store.queryMigrations({ limit: 100 });
  assert.equal(migrations.items.length, 25, "candidate migrated schema 15 to 25");
}

async function withOldConsumer(run) {
  const dir = mkdtempSync(join(tmpdir(), "prism-upgrade-from-previous-"));
  try {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "prism-upgrade-from-previous",
        private: true,
        type: "module",
        dependencies: { "@arnilo/prism": "0.16.1", "@arnilo/prism-extensions": "0.16.0", pg: "8.23.1" },
      }),
    );
    const install = spawnSync("bun", ["install", "--ignore-scripts", "--no-audit", "--no-fund"], {
      cwd: dir,
      encoding: "utf8",
      timeout: 180_000,
    });
    assert.equal(install.status, 0, `bun install published 0.16.1 failed:\n${install.stdout}\n${install.stderr}`);
    writeFileSync(join(dir, "old-store.mjs"), OLD_PACKAGE_SCRIPT);
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("store_written_by_previous_release_opens", async () => {
  const postgresUrl = process.env.PRISM_TEST_POSTGRES_URL;
  assert.ok(postgresUrl, "PRISM_TEST_POSTGRES_URL is required for the Postgres half of the previous-release upgrade check");
  const dir = mkdtempSync(join(tmpdir(), "prism-upgrade-store-"));
  const sqliteFile = join(dir, "previous.sqlite");
  const schema = `prism_upgrade_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  try {
    await withOldConsumer(async (consumer) => {
      runOld(consumer, { store: "sqlite", action: "seed", filename: sqliteFile, sessionId: SESSION_ID, owner: OWNER });
      runOld(consumer, { store: "postgres", action: "seed", url: postgresUrl, schema, sessionId: SESSION_ID, owner: OWNER });

      const sqlite = createSqlitePersistence({ filename: sqliteFile });
      try {
        await verifyCandidate(sqlite);
      } finally {
        sqlite.close();
      }

      const postgres = await createPostgresPersistence({ connectionString: postgresUrl, schema });
      try {
        await verifyCandidate(postgres);
      } finally {
        await postgres.close();
      }

      // Documented rollback to schema 15: run the candidate's published rollbacks newest-first.
      const db = new Database(sqliteFile);
      try {
        for (const ddl of [
          "ROLLBACK_025_TOOL_RESULTS",
          "ROLLBACK_024_EVENT_POSITION",
          "ROLLBACK_023_DATA_KEYS",
          "ROLLBACK_022_LEGAL_HOLD_EXPIRY",
          "ROLLBACK_021_POLICY_DECISIONS",
          "ROLLBACK_020_SESSION_SUSPENDED_MARKER",
          "ROLLBACK_019_RUN_TRACE_ID",
          "ROLLBACK_018_SESSION_SEARCH_ROWID",
          "ROLLBACK_017_DROP_UNWRITTEN_TABLES",
          "ROLLBACK_016_STORE_SERVICES",
        ]) {
          const { [ddl]: sql } = await import("@arnilo/prism-extensions/store-sqlite");
          assert.equal(typeof sql, "string", `${ddl} exported`);
          db.exec(sql);
        }
      } finally {
        db.close();
      }

      const pool = new Pool({ connectionString: postgresUrl, max: 2 });
      try {
        for (const rollback of [
          buildRollback025Ddl,
          buildRollback024Ddl,
          buildRollback023Ddl,
          buildRollback022Ddl,
          buildRollback021Ddl,
          buildRollback020Ddl,
          buildRollback019Ddl,
          buildRollback018Ddl,
          buildRollback017Ddl,
          buildRollback016Ddl,
        ]) {
          await pool.query(rollback(schema));
        }
      } finally {
        await pool.end();
      }

      // The published 0.16.1 packages open the rolled-back stores with every row intact.
      runOld(consumer, { store: "sqlite", action: "verify", filename: sqliteFile, sessionId: SESSION_ID, owner: OWNER });
      runOld(consumer, { store: "postgres", action: "verify", url: postgresUrl, schema, sessionId: SESSION_ID, owner: OWNER });
    });
  } finally {
    const pool = new Pool({ connectionString: postgresUrl, max: 2 });
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
    await pool.end().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});
