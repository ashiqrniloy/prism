// A live schema with row-level security: an admin role that owns it, and an app role with neither SUPERUSER nor BYPASSRLS.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { SessionStore } from "@arnilo/prism";
import { principalIsolationConformance } from "@arnilo/prism/testing";
import type { TenantDataKeys } from "@arnilo/prism-extensions/store-codecs";
import { Pool } from "pg";
import { sessionStoreCapabilities } from "../../../../../src/session-stores.js";
import { storePrincipalIsolationAdapter } from "../../../../../src/testing/store-conformance.js";
import { ledgerDecision } from "../../../store-codecs/src/__tests__/policy-ledger-cases.js";
import {
  applyPostgresMigrations,
  createPostgresPersistence,
  type PostgresPersistence,
  type PostgresPersistenceOptions,
  type PostgresTenantPersistence,
  postgresRowLevelSecurityDdl,
  qualifyTable,
} from "../index.js";
import { ROW_LEVEL_SECURITY_TABLES } from "../rls.js";

export const url = process.env.PRISM_TEST_POSTGRES_URL as string;

export type RlsStore = PostgresPersistence & { scoped(input: { readonly tenantId: string }): PostgresTenantPersistence };

export interface Rls {
  readonly schema: string;
  readonly appRole: string;
  readonly adminRole: string;
  readonly appUrl: string;
  readonly adminUrl: string;
  /** The superuser of the server, which no policy binds. */
  readonly root: Pool;
  /** A pool of the app role that sets no tenant. */
  readonly app: Pool;
  readonly ddl: readonly string[];
  /** The current tenant of the host, which each opened store asks for. */
  tenant: string | undefined;
  /** Opens a store as the app role, with the admin connection unless `adminConnectionString` is `undefined`. */
  open(options?: Partial<PostgresPersistenceOptions>): Promise<RlsStore>;
}

/** Runs `run` on a schema of its own whose migrations and policies are in place. */
export async function withRls(run: (rls: Rls) => Promise<void>): Promise<void> {
  const id = randomUUID().replaceAll("-", "").slice(0, 16);
  const schema = `prism_t_${id}`;
  const [appRole, adminRole] = [`prism_rls_app_${id}`, `prism_rls_admin_${id}`];
  const root = new Pool({ connectionString: url, max: 3 });
  const urlOf = (role: string) => {
    const own = new URL(url);
    own.username = role;
    own.password = id;
    return own.href;
  };
  const [appUrl, adminUrl] = [urlOf(appRole), urlOf(adminRole)];
  const app = new Pool({ connectionString: appUrl, max: 2 });
  const stores: PostgresPersistence[] = [];
  try {
    await root.query(`CREATE ROLE ${appRole} LOGIN PASSWORD '${id}'; CREATE ROLE ${adminRole} LOGIN BYPASSRLS PASSWORD '${id}'`);
    await root.query(`GRANT CREATE ON DATABASE "${new URL(url).pathname.slice(1)}" TO ${adminRole}`);
    const ddl = postgresRowLevelSecurityDdl({ schema, appRole, adminRole });
    const owner = new Pool({ connectionString: adminUrl, max: 1 });
    try {
      await applyPostgresMigrations(owner, schema);
      await owner.query(["BEGIN", ...ddl, "COMMIT"].join(";\n"));
    } finally {
      await owner.end();
    }
    const rls: Rls = {
      schema,
      appRole,
      adminRole,
      appUrl,
      adminUrl,
      root,
      app,
      ddl,
      tenant: undefined,
      async open(options = {}) {
        const store = await createPostgresPersistence({
          connectionString: appUrl,
          schema,
          poolMax: 4,
          rowLevelSecurity: { tenant: () => rls.tenant },
          adminConnectionString: adminUrl,
          ...options,
        });
        stores.push(store);
        return store as RlsStore;
      },
    };
    await run(rls);
  } finally {
    for (const store of stores) await store.close();
    await app.end();
    await root.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await root.query(`DROP OWNED BY ${appRole}, ${adminRole}; DROP ROLE ${appRole}, ${adminRole}`);
    await root.end();
  }
}

/** The kernel's two-principal leg, each principal on the store `storeFor` gives its tenant. */
export async function twoPrincipals(storeFor: (tenantId: string) => SessionStore, root: Pool, schema: string) {
  return principalIsolationConformance(
    storePrincipalIsolationAdapter({
      storeFor,
      // Read by a role that sees every tenant, so a change by the wrong principal cannot hide.
      snapshot: async (id) =>
        (await root.query(`SELECT * FROM ${qualifyTable(schema, "prism_session_entries")} WHERE session_id = $1 ORDER BY seq`, [id])).rows,
      capabilities: new Set(sessionStoreCapabilities(storeFor("probe"))),
      suffix: randomUUID().slice(0, 8),
    }),
  );
}

const AT = "2026-03-01T00:00:00.000Z";

/** One row of `tenantId` in every table; ids start with the tenant. The store runs as that tenant. */
export async function seedTenant(store: PostgresTenantPersistence, tenantId: string): Promise<void> {
  const owner = { tenantId };
  const id = (name: string) => `${tenantId}-${name}`;
  const [sessionId, runId] = [id("s"), id("r")];
  const entry = (name: string, parentId?: string) => ({
    id: id(name),
    sessionId,
    parentId,
    timestamp: AT,
    kind: "message" as const,
    message: { role: "user" as const, content: [{ type: "text" as const, text: `needle ${tenantId}` }] },
    metadata: owner,
  });
  await store.append(entry("e1"));
  await store.append(entry("e2", id("e1")), { expectedParentId: id("e1"), idempotencyKey: "k" });
  await store.appendRun({ id: runId, sessionId, status: "succeeded", startedAt: AT, userId: "u", ...owner });
  const event = { sessionId, runId, timestamp: AT, redacted: true, ...owner };
  await store.appendEvent({ ...event, id: id("ev"), type: "run.started", event: { type: "run.started", sessionId, runId } as never });
  await store.appendToolCall({
    id: id("tc"),
    sessionId,
    runId,
    toolCallId: "c",
    name: "t",
    arguments: {},
    status: "finished",
    startedAt: AT,
    redacted: true,
    ...owner,
  });
  const result = { ref: `prism-result:${"a".repeat(32)}`, sessionId, toolCallId: "c", body: JSON.stringify(tenantId), ownership: owner };
  await store.putToolResult?.(result);
  await store.appendUsage({ id: id("us"), sessionId, runId, scope: "run_total", usage: {}, recordedAt: AT, ...owner });
  const evaluation = {
    id: id("va"),
    scorerId: "q",
    sessionId,
    runId,
    status: "scored",
    score: 1,
    sampled: true,
    createdAt: AT,
    ...owner,
  } as const;
  await store.evaluations.append(evaluation);
  const aggregate = { itemCount: 0, scoredCount: 0, skippedCount: 0, failedCount: 0, scorers: {} };
  await store.experiments.append({ id: id("xp"), createdAt: AT, datasetId: "d", aggregate, itemMeans: {}, ...owner });
  await store.feedback.append({ id: id("fb"), runId, rating: 1, tags: [], createdAt: AT, userId: "u", ...owner });
  await store.checkpoints.saveCheckpoint({ namespace: "ns", key: id("cp"), version: 1, value: { tenantId }, ...owner });
  await store.leases.tryAcquireLease({ namespace: "ns", key: id("le"), ownerId: "o", ttlMs: 60_000, ...owner });
  await store.lifecycle.putLegalHold({
    resourceKind: "checkpoint",
    resourceId: JSON.stringify(["ns", id("cp")]),
    reason: "case",
    ...owner,
  });
  await store.lifecycle.putRetentionPolicy({ id: id("rp"), maxAgeDays: 30, ...owner });
  await store.lifecycle.setTenantQuota({ resourceKind: "run", limit: 5, ...owner });
  await store.policyDecisions.append(ledgerDecision(tenantId, id("pd")));
  await (store.dataKeys as TenantDataKeys | undefined)?.createTenantKey(owner);
}

/** Every row the app role gets from a table without any filter, as text, while `tenantId` is the tenant. */
export async function visibleRows(rls: Pick<Rls, "app" | "schema">, tenantId: string | undefined): Promise<Record<string, string[]>> {
  const client = await rls.app.connect();
  const rows: Record<string, string[]> = {};
  try {
    await client.query("BEGIN");
    if (tenantId !== undefined) await client.query("SELECT set_config('prism.tenant_id', $1, true)", [tenantId]);
    for (const table of Object.keys(ROW_LEVEL_SECURITY_TABLES)) {
      const result = await client.query(`SELECT row_to_json(t)::text AS row FROM ${qualifyTable(rls.schema, table)} t`);
      rows[table] = result.rows.map((row) => String(row.row));
    }
    await client.query("COMMIT");
  } finally {
    client.release();
  }
  return rows;
}

/** An unfiltered SELECT of every table shows each of two seeded tenants its own rows, never the other's, and nobody none. */
export async function assertDatabaseSeparates(rls: Pick<Rls, "app" | "schema">, a: string, b: string): Promise<void> {
  for (const [own, other] of [
    [a, b],
    [b, a],
  ] as const) {
    for (const [table, rows] of Object.entries(await visibleRows(rls, own))) {
      assert.ok(rows.length > 0, `${table} shows ${own} its rows`);
      assert.deepEqual(
        rows.filter((row) => row.includes(other)),
        [],
        `${table} shows ${own} a row of ${other}`,
      );
      assert.ok(
        rows.every((row) => row.includes(own)),
        `${table} rows name their tenant`,
      );
    }
  }
  for (const [table, rows] of Object.entries(await visibleRows(rls, undefined))) assert.deepEqual(rows, [], table);
}
