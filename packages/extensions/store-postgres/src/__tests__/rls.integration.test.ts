import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createAgent, definePackage, type RunRecord, type SessionEntry } from "@arnilo/prism";
import { assertAgentEventSourceConforms, mockProvider } from "@arnilo/prism/testing";
import { createMemoryHostKms } from "@arnilo/prism-extensions/keyring";
import { Pool } from "pg";
import { ledgerDecision } from "../../../store-codecs/src/__tests__/policy-ledger-cases.js";
import {
  ADAPTER_TABLE_NAMES,
  createPostgresPersistence,
  PERSISTENCE_TENANT_SERVICE,
  PostgresRowLevelSecurityError,
  postgresRowLevelSecurityDdl,
  postgresStore,
  qualifyTable,
} from "../index.js";
import { CLOSED_TABLES, READ_ONLY_TABLES, ROW_LEVEL_SECURITY_TABLES } from "../rls.js";
import { assertDatabaseSeparates, type Rls, seedTenant, twoPrincipals, url, withRls } from "./rls-harness.js";

const describeLive = url ? describe : describe.skip;
const AT = "2026-03-01T00:00:00.000Z";
const SCOPE = { name: "PostgresRowLevelSecurityError", code: "ERR_PRISM_PERSISTENCE_RLS_SCOPE" };
const NOT_ENFORCED = "ERR_PRISM_PERSISTENCE_RLS_NOT_ENFORCED";
const ADMIN = { name: "PostgresRowLevelSecurityError", code: "ERR_PRISM_PERSISTENCE_RLS_ADMIN" };

const entry = (id: string, sessionId: string, tenantId?: string, metadata = {}): SessionEntry => ({
  id,
  sessionId,
  timestamp: AT,
  kind: "message",
  message: { role: "user", content: [{ type: "text", text: "CANARY" }] },
  metadata: { ...metadata, ...(tenantId === undefined ? {} : { tenantId }) },
});
const run = (id: string, sessionId: string, tenantId?: string): RunRecord => ({
  id,
  sessionId,
  status: "running",
  startedAt: AT,
  ...(tenantId === undefined ? {} : { tenantId }),
});

describe("row-level security options", () => {
  it("the_ddl_and_the_open_check_know_every_table", () => {
    const known = [...Object.keys(ROW_LEVEL_SECURITY_TABLES), ...READ_ONLY_TABLES];
    assert.deepEqual(
      ADAPTER_TABLE_NAMES.filter((table) => !known.includes(table)),
      [],
    );
  });

  it("the_ddl_refuses_names_it_would_have_to_escape", () => {
    assert.throws(() => postgresRowLevelSecurityDdl({ appRole: 'a"; DROP', adminRole: "b" }), /Invalid PostgreSQL identifier/);
    assert.throws(() => postgresRowLevelSecurityDdl({ appRole: "a", adminRole: "b c" }), /Invalid PostgreSQL identifier/);
  });

  it("options_that_would_do_nothing_are_refused", async () => {
    const connectionString = "postgres://127.0.0.1:1/none";
    await assert.rejects(
      createPostgresPersistence({ connectionString, adminConnectionString: connectionString }),
      /only with rowLevelSecurity/,
    );
    await assert.rejects(createPostgresPersistence({ connectionString, rowLevelSecurity: {} as never }), /needs a tenant function/);
  });

  it("rls_enabled_without_tenant_service_fails_create_agent", async () => {
    const packages = [mockProvider(), postgresStore({ url: "env:PRISM_TEST_NO_SUCH_URL", rowLevelSecurity: { enabled: true } })];
    await assert.rejects(createAgent({ model: { provider: "mock", model: "m" }, packages }), { code: "missing_service" });
  });
});

describeLive("row-level security: opening", () => {
  it("rls_open_fails_when_not_forced", () =>
    withRls(async (rls) => {
      const table = (name: string) => qualifyTable(rls.schema, name);
      const refusedAfter = async (change: string, undo: string, message: RegExp) => {
        await rls.root.query(change);
        await assert.rejects(rls.open(), (error: unknown) => {
          assert.ok(error instanceof PostgresRowLevelSecurityError, String(error));
          assert.equal(error.code, NOT_ENFORCED);
          assert.match(error.message, message);
          return true;
        });
        await rls.root.query(undo);
      };
      const runs = `ALTER TABLE ${table("prism_runs")}`;
      await refusedAfter(`${runs} NO FORCE ROW LEVEL SECURITY`, `${runs} FORCE ROW LEVEL SECURITY`, /prism_runs/);
      await refusedAfter(`${runs} DISABLE ROW LEVEL SECURITY`, `${runs} ENABLE ROW LEVEL SECURITY`, /prism_runs/);
      const open = `POLICY everyone ON ${table("prism_leases")}`;
      await refusedAfter(`CREATE ${open} USING (true)`, `DROP ${open}`, /prism_leases has another permissive policy/);
      const policy = `POLICY prism_tenant ON ${table("prism_usage")}`;
      await refusedAfter(`DROP ${policy}; CREATE ${policy} USING (true)`, rls.ddl.join(";"), /prism_usage has no valid/);
      // Policies that name the setting and still show every tenant.
      const wide = (name: string, rule: string) =>
        `DROP POLICY prism_tenant ON ${table(name)}; CREATE POLICY prism_tenant ON ${table(name)} USING (${rule}) WITH CHECK (${rule})`;
      const own = "tenant_id = NULLIF(current_setting('prism.tenant_id', true), '')";
      await refusedAfter(wide("prism_runs", `${own} OR tenant_id IS NOT NULL`), rls.ddl.join(";"), /prism_runs has no valid/);
      const session = `EXISTS (SELECT 1 FROM ${table("prism_sessions")} s WHERE s.id = session_id AND s.${own})`;
      await refusedAfter(wide("prism_session_entries", `${session} OR true`), rls.ddl.join(";"), /prism_session_entries has no valid/);
      const alter = `ALTER POLICY prism_tenant ON ${table("prism_runs")}`;
      await refusedAfter(`${alter} WITH CHECK (true)`, rls.ddl.join(";"), /prism_runs has no valid/);
      const view = table("prism_active_holds");
      const fewer = `CREATE OR REPLACE VIEW ${view} AS SELECT resource_kind, resource_id, expires_at FROM ${table("prism_legal_holds")} WHERE expires_at IS NOT NULL`;
      await refusedAfter(fewer, rls.ddl.join(";"), /prism_active_holds has another query/);
      await refusedAfter(`DROP VIEW ${view}`, rls.ddl.join(";"), /prism_active_holds is missing/);
      await refusedAfter(`ALTER VIEW ${view} SET (security_invoker = true)`, rls.ddl.join(";"), /every tenant/);
      await refusedAfter(`ALTER VIEW ${view} OWNER TO ${rls.appRole}`, rls.ddl.join(";"), /every tenant/);
      const backup = table("prism_session_owner_backup");
      await refusedAfter(`GRANT SELECT ON ${backup} TO ${rls.appRole}`, rls.ddl.join(";"), /prism_session_owner_backup/);
      // Rights that everybody has are rights of the app role too. The statements take them away.
      const ledger = table("prism_policy_decisions");
      for (const [right, name, message] of [
        ["ALL", ledger, /more rights on table prism_policy_decisions/],
        ["UPDATE (record)", ledger, /more rights on table prism_policy_decisions/],
        ["TRUNCATE", table("prism_runs"), /more rights on table prism_runs/],
        ["INSERT", table("prism_migrations"), /can change table prism_migrations/],
        ["SELECT", backup, /prism_session_owner_backup/],
      ] as const) {
        await refusedAfter(`GRANT ${right} ON ${name} TO PUBLIC`, rls.ddl.join(";"), message);
      }
      // The list of the open check has every table that a live schema has.
      const { rows } = await rls.root.query("SELECT tablename FROM pg_tables WHERE schemaname = $1", [rls.schema]);
      const known = [...Object.keys(ROW_LEVEL_SECURITY_TABLES), ...READ_ONLY_TABLES, ...CLOSED_TABLES];
      assert.deepEqual(
        rows.map((row) => String(row.tablename)).filter((name) => !known.includes(name)),
        [],
      );
      // The check does not depend on the search path of the role.
      await rls.root.query(`ALTER ROLE ${rls.appRole} SET search_path TO "${rls.schema}"`);
      await rls.open();
    }));

  it("rls_open_without_admin_reports_an_unreachable_database_as_it_is", async () => {
    // Nothing listens on this port.
    const connectionString = "postgres://user:secret@127.0.0.1:1/none";
    await assert.rejects(createPostgresPersistence({ connectionString, rowLevelSecurity: { tenant: () => "ta" } }), {
      code: "ECONNREFUSED",
    });
  });

  it("rls_open_fails_for_bypassrls_role", () =>
    withRls(async (rls) => {
      await assert.rejects(rls.open({ connectionString: rls.adminUrl }), { code: NOT_ENFORCED, message: /has BYPASSRLS/ });
      await assert.rejects(rls.open({ connectionString: url }), { code: NOT_ENFORCED, message: /has SUPERUSER/ });
      await assert.rejects(rls.open({ readConnectionString: rls.adminUrl }), { code: NOT_ENFORCED, message: /has BYPASSRLS/ });
      await assert.rejects(rls.open({ adminConnectionString: rls.appUrl }), ADMIN);
    }));

  it("rls_open_without_admin_needs_a_current_schema", () =>
    withRls(async (rls) => {
      await (await rls.open({ adminConnectionString: undefined })).append(entry("e", "s", "ta"));
      const migrations = qualifyTable(rls.schema, "prism_migrations");
      await rls.root.query(`DELETE FROM ${migrations} WHERE name = '025_tool_results'`);
      await assert.rejects(rls.open({ adminConnectionString: undefined }), { ...ADMIN, message: /24 of 25 migrations/ });
      // An own error of the database is not an old schema either.
      const usage = `USAGE ON SCHEMA "${rls.schema}"`;
      await rls.root.query(`REVOKE ${usage} FROM ${rls.appRole}`);
      await assert.rejects(rls.open({ adminConnectionString: undefined }), { code: "42501" });
      await rls.root.query(`GRANT ${usage} TO ${rls.appRole}`);
      // The admin role migrates (the step can run again on this schema).
      await rls.open();
      assert.equal((await rls.root.query(`SELECT 1 FROM ${migrations}`)).rowCount, 25);
    }));
});

describeLive("row-level security: isolation", () => {
  it("rls_two_principal_leg_passes", () =>
    withRls(async (rls) => {
      const store = await rls.open();
      const result = await twoPrincipals((tenantId) => store.scoped({ tenantId }), rls.root, rls.schema);
      assert.deepEqual(result.failures, []);
      assert.deepEqual(result.skipped, []);
    }));

  it("rls_two_principal_leg_passes_without_app_filters (in a process of its own)", async () => {
    const cwd = fileURLToPath(new URL("../../..", import.meta.url));
    const file = "./store-postgres/src/__tests__/rls-without-filters.process.ts";
    const child = spawn("bun", ["test", "--timeout=120000", file], { cwd, env: { ...process.env, CLAUDECODE: undefined } });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));
    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 0, output);
    assert.match(output, /\b2 pass\b/);
  }, 180_000);

  it("rls_every_table_is_separated_with_ledger_keys_tail_and_read_pool", () =>
    withRls(async (rls) => {
      const store = await rls.open({ encryption: { kms: createMemoryHostKms(), search: "labels" }, readConnectionString: rls.appUrl });
      const tenants = [store.scoped({ tenantId: "acme" }), store.scoped({ tenantId: "zorg" })] as const;
      await Promise.all([seedTenant(tenants[0], "acme"), seedTenant(tenants[1], "zorg")]);
      // An encrypted store with "labels" writes no search row for a message.
      for (const [index, id] of ["acme", "zorg"].entries()) {
        await tenants[index]?.append({
          id: `${id}-label`,
          sessionId: `${id}-s`,
          timestamp: AT,
          kind: "label",
          label: `label ${id}`,
          metadata: { tenantId: id },
        });
      }
      await assertDatabaseSeparates(rls, "acme", "zorg");

      rls.tenant = "zorg";
      // The read pool: listing, search and the ledger queries.
      assert.deepEqual(
        (await store.listSessions({ limit: 10 })).items.map((item) => item.sessionId),
        ["zorg-s"],
      );
      assert.deepEqual(
        (await store.searchSessions?.({ query: "label", limit: 10 }))?.items.map((hit) => hit.sessionId),
        ["zorg-s"],
      );
      assert.deepEqual(
        (await store.queryEvents({})).items.map((item) => item.id),
        ["zorg-ev"],
      );
      assert.deepEqual(
        (await store.queryToolCalls({})).items.map((item) => item.id),
        ["zorg-tc"],
      );
      assert.deepEqual(
        (await store.queryUsage({})).items.map((item) => item.id),
        ["zorg-us"],
      );
      // Decrypted with the tenant's own key.
      assert.match(JSON.stringify(await store.list("zorg-s")), /needle zorg/);
      assert.deepEqual(await store.list("acme-s"), []);
      const result = { ref: `prism-result:${"a".repeat(32)}`, sessionId: "zorg-s", ownership: { tenantId: "zorg" } };
      assert.equal(await store.readToolResult?.(result), '"zorg"');
      assert.equal(await store.readToolResult?.({ ...result, sessionId: "acme-s" }), undefined);
      const scope = { code: "ERR_PRISM_PERSISTENCE_RLS_SCOPE" };
      await assert.rejects(async () => store.readToolResult?.({ ...result, ownership: { tenantId: "acme" } }), scope);
      await assert.rejects(async () => store.putToolResult?.({ ...result, ownership: {}, toolCallId: "c", body: "x" }), scope);
      assert.equal((await store.policyDecisions.query({ tenantId: "zorg", scope: "tenant" })).total, 1);
      assert.equal((await store.queryMigrations({})).items.length, 25);

      const counted = store.metrics();
      assert.ok((counted.queries.append?.count ?? 0) >= 6);
      assert.equal(counted.queries["dataKeys.createTenantKey"]?.count, 2);
      assert.ok(counted.readPool);

      // Rotation runs as the tenant; re-encryption and destruction as the admin.
      rls.tenant = undefined;
      assert.ok(await store.dataKeys?.rotateTenantKey({ tenantId: "acme" }));
      assert.ok(((await store.dataKeys?.reencrypt({ tenantId: "acme" }))?.rewritten ?? 0) > 0);
      await assert.rejects(async () => store.dataKeys?.destroyTenantKeys({ tenantId: "acme" }), { code: "ERR_PRISM_LIFECYCLE_HELD" });
      for (const hold of (await store.lifecycle.listLegalHolds({ tenantId: "acme" })).items) {
        assert.equal(await store.lifecycle.releaseLegalHold({ tenantId: "acme", id: hold.id }), true);
      }
      assert.equal((await store.dataKeys?.destroyTenantKeys({ tenantId: "acme" }))?.destroyed, 2);
      await assert.rejects(tenants[0].list("acme-s"), { code: "ERR_PRISM_PERSISTENCE_KEY_DESTROYED" });
      assert.match(JSON.stringify(await tenants[1].list("zorg-s")), /needle zorg/);
    }));

  it("rls_events_conform_and_the_tail_sees_one_tenant", () =>
    withRls(async (rls) => {
      const store = await rls.open({ eventSource: { pollIntervalMs: 60_000 } });
      // The calls name their tenant, so the host needs no current one.
      await assertAgentEventSourceConforms(() => store.events);
      const tail = store.events.tail({ tenantId: "tb" })[Symbol.asyncIterator]();
      const next = tail.next();
      const event = (id: string, tenantId: string) => ({
        id,
        sessionId: `${tenantId}-s`,
        runId: `${tenantId}-r`,
        timestamp: AT,
        type: "turn.started" as const,
        event: { type: "turn.started", sessionId: `${tenantId}-s`, runId: `${tenantId}-r` } as never,
        redacted: true,
        tenantId,
      });
      await store.events.append(event("a1", "ta"));
      await store.events.append(event("b1", "tb"));
      assert.equal((await next).value?.record.id, "b1");
      const later = tail.next();
      await store.events.append(event("b2", "tb"));
      assert.equal((await later).value?.record.id, "b2");
      await tail.return?.();
      assert.throws(() => store.scoped({ tenantId: "ta" }).events.tail({ tenantId: "tb" }), SCOPE);
    }));

  it("rls_ids_of_another_tenant_are_refused_without_naming_it", () =>
    withRls(async (rls) => {
      const store = await rls.open();
      const [a, b] = [store.scoped({ tenantId: "ta" }), store.scoped({ tenantId: "tb" })];
      await seedTenant(a, "ta");
      const refusedWrite = (call: unknown) =>
        assert.rejects(call as Promise<unknown>, (error: unknown) => {
          assert.ok(error instanceof PostgresRowLevelSecurityError, String(error));
          assert.equal(error.code, SCOPE.code);
          assert.doesNotMatch(`${error.message}${JSON.stringify(error)}`, /ta-|CANARY|\bta\b/);
          return true;
        });
      await refusedWrite(b.append(entry("b1", "ta-s", "tb")));
      await refusedWrite(b.appendMany?.([entry("b1", "ta-s", "tb")]) as Promise<void>);
      await refusedWrite(b.appendRun(run("ta-r", "other", "tb")));
      // Also with a time at which the update of the session's last activity would change nothing.
      await refusedWrite(b.appendRun(run("b-run", "ta-s", "tb")));
      await refusedWrite(b.appendRun({ ...run("b-run", "ta-s", "tb"), startedAt: "2020-01-01T00:00:00.000Z" }));
      await refusedWrite(b.appendSession?.({ id: "ta-s", createdAt: AT, updatedAt: AT, tenantId: "tb" }));
      await refusedWrite(
        b.appendEvent({
          id: "b",
          sessionId: "ta-s",
          type: "turn.started",
          timestamp: AT,
          event: {} as never,
          redacted: false,
          tenantId: "tb",
        }),
      );
      const saved = b.checkpoints.saveCheckpoint({ namespace: "ns", key: "ta-cp", version: 2, value: 1, tenantId: "tb" });
      await assert.rejects(saved, { code: "ERR_PRISM_CHECKPOINT_CONFLICT" });
      assert.equal(await b.checkpoints.deleteCheckpoint({ namespace: "ns", key: "ta-cp", tenantId: "tb" }), false);
      await refusedWrite(b.leases.tryAcquireLease({ namespace: "ns", key: "ta-le", ownerId: "x", ttlMs: 1000, tenantId: "tb" }));
      await assert.rejects(b.policyDecisions.append(ledgerDecision("tb", "ta-pd")), { code: "ERR_PRISM_POLICY_DUPLICATE" });
      await assert.rejects(b.append(entry("ta-e1", "b-s", "tb")), /Duplicate session entry id/);
      // As a parent, which would keep the other tenant from deleting its session.
      const foreignParent = { ...entry("b1", "b-s", "tb"), parentId: "ta-e2" };
      await assert.rejects(b.append(foreignParent), { code: "session_append_conflict" });
      await assert.rejects(b.appendMany?.([foreignParent]) as Promise<void>, { code: "session_append_conflict" });
      assert.deepEqual(await b.list("b-s"), [], "a refused first append leaves no session");
      const sessions = await rls.root.query(`SELECT id, tenant_id FROM ${qualifyTable(rls.schema, "prism_sessions")}`);
      assert.deepEqual(sessions.rows, [{ id: "ta-s", tenant_id: "ta" }]);
      assert.equal((await a.list("ta-s")).length, 2);
      // The audit records of a tenant can only be added.
      const ledger = qualifyTable(rls.schema, "prism_policy_decisions");
      await assert.rejects(rls.app.query(`DELETE FROM ${ledger}`), { code: "42501" });
      await assert.rejects(rls.app.query(`UPDATE ${ledger} SET outcome = 'deny'`), { code: "42501" });
    }));
});

describeLive("row-level security: the tenant of a call", () => {
  it("rls_call_without_tenant_is_refused_before_sending", () =>
    withRls(async (rls) => {
      const pool = new Pool({ connectionString: rls.appUrl, max: 2 });
      pool.on("error", () => {});
      const store = await rls.open({ connectionString: undefined, pool });
      let sent = 0;
      const { connect, query } = pool;
      const counted = (method: unknown) =>
        function (this: Pool, ...args: unknown[]) {
          sent += 1;
          return (method as (...all: unknown[]) => unknown).apply(this, args);
        } as never;
      pool.connect = counted(connect);
      pool.query = counted(query);
      await assert.rejects(store.list("s"), SCOPE);
      await assert.rejects(store.listSessions({}), SCOPE);
      assert.throws(() => store.events.subscribe({ sessionId: "s", runId: "r", ownership: {} as never }), SCOPE);
      rls.tenant = "";
      await assert.rejects(store.list("s"), SCOPE);
      rls.tenant = "ta";
      // The host's tenant does not stand in for a missing or a different owner on what is written.
      await assert.rejects(store.append(entry("e", "s")), SCOPE);
      await assert.rejects(store.append(entry("e", "s", "tb")), SCOPE);
      await assert.rejects(store.appendMany?.([entry("e", "s", "ta"), entry("f", "s")]) as Promise<void>, SCOPE);
      await assert.rejects(async () => store.appendRun(run("r", "s")), SCOPE);
      await assert.rejects(store.leases.tryAcquireLease({ namespace: "n", key: "k", ownerId: "o", ttlMs: 1000 }), SCOPE);
      await assert.rejects(store.listSessions({ tenantId: "tb" }), SCOPE);
      await assert.rejects(store.deleteSession("s", { tenantId: "tb" }), SCOPE);
      await assert.rejects(
        store.lifecycle.applyRetention({ policy: { id: "p", createdAt: AT, maxAgeDays: 0, tenantId: "tb" }, tenantId: "ta" }),
        SCOPE,
      );
      await store.appendMany?.([]);
      assert.equal(sent, 0);

      await store.append(entry("e", "s", "ta", { note: 1 }));
      // Metadata of the host that has a `tenantId` key does not choose the tenant.
      assert.ok(await store.mergeSessionMetadata("s", { tenantId: "tb" }));
      // One transaction for the append, one for the merge.
      assert.equal(sent, 2);
      await pool.end();
    }));

  it("rls_calls_at_the_same_time_keep_their_tenant", () =>
    withRls(async (rls) => {
      const store = await rls.open({ poolMax: 2 });
      const names = ["ta", "tb", "tc", "td"];
      await Promise.all(names.flatMap((name) => [1, 2, 3].map((n) => store.append(entry(`${name}-${n}`, `${name}-${n}`, name)))));
      const lists = await Promise.all(names.map((tenantId) => store.listSessions({ tenantId, limit: 10 })));
      for (const [index, name] of names.entries()) {
        assert.deepEqual(
          lists[index]?.items.map((item) => item.sessionId).sort(),
          [1, 2, 3].map((n) => `${name}-${n}`),
        );
      }
    }));

  it("rls_scoped_store_refuses_work_across_tenants", () =>
    withRls(async (rls) => {
      const store = await rls.open();
      const a = store.scoped({ tenantId: "ta" });
      rls.tenant = "tb";
      await a.append(entry("e", "s", "ta"));
      assert.equal((await a.list("s")).length, 1);
      assert.throws(() => store.scoped({ tenantId: "" }), SCOPE);
      await assert.rejects(a.lifecycle.sweep(), SCOPE);
      await assert.rejects(a.events.sweep(), SCOPE);
      await assert.rejects(a.lifecycle.putLegalHold({ tenantId: "tb", resourceKind: "session", resourceId: "s", reason: "r" }), SCOPE);
      assert.ok(a.tipCheck && a.listSuspended && !("close" in a) && !("metrics" in a));
      // Nor a way to end the events of every tenant, or to write one past the tenant's own methods.
      for (const { events } of [store, a]) assert.ok(!("close" in events) && !("appendLedger" in events));
    }));
});

describeLive("row-level security: work across tenants", () => {
  const old = { createdAt: "2020-01-01T00:00:00.000Z", updatedAt: "2020-01-01T00:00:00.000Z" };
  const seedExpired = async (store: Awaited<ReturnType<Rls["open"]>>) => {
    for (const tenantId of ["ta", "tb"]) await store.appendSession?.({ id: `${tenantId}-old`, tenantId, ...old, expiresAt: old.updatedAt });
  };

  it("rls_sweep_needs_admin_connection", () =>
    withRls(async (rls) => {
      const without = await rls.open({ adminConnectionString: undefined });
      await seedExpired(without);
      await assert.rejects(without.lifecycle.sweep(), ADMIN);
      await assert.rejects(without.events.sweep(), ADMIN);
      await assert.rejects(without.lifecycle.putLegalHold({ userId: "u", resourceKind: "session", resourceId: "s", reason: "r" }), ADMIN);
      const store = await rls.open();
      assert.deepEqual(await store.events.sweep(), { deleted: 0, skippedHeld: 0 });
      const swept = await store.lifecycle.sweep();
      assert.equal(swept.deleted, 2);
      assert.equal((await rls.root.query(`SELECT 1 FROM ${qualifyTable(rls.schema, "prism_sessions")}`)).rowCount, 0);
    }));

  it("rls_sweep_archives_every_tenant", () =>
    withRls(async (rls) => {
      const written: string[] = [];
      const store = await rls.open({
        archives: {
          cold: {
            async write(item) {
              written.push(item.sessionId);
              return { ref: item.sessionId, sha256: item.sha256 };
            },
          },
        },
      });
      for (const tenantId of ["ta", "tb"]) {
        await store.append({ ...entry(`${tenantId}-e`, `${tenantId}-s`, tenantId), timestamp: old.updatedAt });
        await store.lifecycle.putRetentionPolicy({ tenantId, maxAgeDays: 0, archiveStore: "cold", metadata: { default: true } });
      }
      const swept = await store.lifecycle.sweep({ now: new Date(Date.now() + 86_400_000) });
      assert.deepEqual([swept.deleted, swept.archived, swept.failed], [2, 2, 0]);
      assert.deepEqual(written.sort(), ["ta-s", "tb-s"]);
    }));

  it("rls_hold_from_another_scope_still_blocks_delete", () =>
    withRls(async (rls) => {
      const store = await rls.open();
      const a = store.scoped({ tenantId: "ta" });
      await seedTenant(a, "ta");
      // Placed by legal under a tenant of its own, and one without a tenant.
      const held = await store.lifecycle.putLegalHold({
        tenantId: "legal",
        resourceKind: "session",
        resourceId: "ta-s",
        reason: "SECRET case",
      });
      await assert.rejects(a.deleteSession("ta-s"), { code: "ERR_PRISM_SESSION_HELD" });
      assert.deepEqual(
        (await a.lifecycle.applyRetention({ tenantId: "ta", policy: { id: "p", createdAt: AT, maxAgeDays: 0 }, candidates: ["ta-s"] }))
          .skippedHeld,
        ["ta-s"],
      );
      assert.equal(await store.lifecycle.releaseLegalHold({ tenantId: "legal", id: held.id }), true);
      const run = await store.lifecycle.putLegalHold({ userId: "counsel", resourceKind: "run", resourceId: "ta-r", reason: "SECRET case" });
      await assert.rejects(a.deleteSession("ta-s"), { code: "ERR_PRISM_SESSION_HELD" });
      await assert.rejects(a.feedback.delete({ id: "ta-fb", tenantId: "ta", userId: "u" }), { code: "ERR_PRISM_LIFECYCLE_HELD" });
      assert.equal(await store.lifecycle.releaseLegalHold({ userId: "counsel", id: run.id }), true);
      const checkpoint = JSON.stringify(["ns", "ta-cp"]);
      const own = (await a.lifecycle.listLegalHolds({ tenantId: "ta" })).items[0];
      assert.equal(await a.lifecycle.releaseLegalHold({ tenantId: "ta", id: own?.id as string }), true);
      rls.tenant = "ta";
      // Another tenant than the current one: through the admin role.
      await store.lifecycle.putLegalHold({ tenantId: "legal", resourceKind: "checkpoint", resourceId: checkpoint, reason: "SECRET case" });
      const cp = { namespace: "ns", key: "ta-cp", tenantId: "ta" };
      await assert.rejects(store.checkpoints.deleteCheckpoint(cp), { code: "ERR_PRISM_LIFECYCLE_HELD" });

      // The app role reads what is held, never why or for whom.
      const { rows } = await rls.app.query(`SELECT * FROM ${qualifyTable(rls.schema, "prism_active_holds")}`);
      assert.deepEqual(rows, [{ resource_kind: "checkpoint", resource_id: checkpoint, expires_at: null }]);
      assert.equal(await store.deleteSession("ta-s"), true);
    }));

  it("the_package_reads_the_tenant_from_its_service", () =>
    withRls(async (rls) => {
      const names = [`PRISM_TEST_RLS_APP_${randomUUID().slice(0, 8)}`, `PRISM_TEST_RLS_ADMIN_${randomUUID().slice(0, 8)}`].map((name) =>
        name.replaceAll("-", "_"),
      ) as [string, string];
      process.env[names[0]] = rls.appUrl;
      process.env[names[1]] = rls.adminUrl;
      try {
        const tenantPackage = definePackage({
          name: "@prism-test/tenant",
          version: "0.0.0",
          requires: { api: 4 },
          setup: (prism) => prism.services.provide(PERSISTENCE_TENANT_SERVICE, () => rls.tenant),
        });
        const agent = await createAgent({
          model: { provider: "mock", model: "m" },
          ownership: { tenantId: "ta" },
          packages: [
            mockProvider(),
            tenantPackage,
            postgresStore({ url: `env:${names[0]}`, schema: rls.schema, rowLevelSecurity: { enabled: true, adminUrl: `env:${names[1]}` } }),
          ],
        });
        rls.tenant = "ta";
        const session = await agent.session({ id: "s1", create: true });
        assert.equal((await session.run("hello")).status, "completed");
        await session.close();
        assert.deepEqual(
          (await agent.sessions.list({ limit: 5 })).items.map((item) => item.sessionId),
          ["s1"],
        );
        rls.tenant = "tb";
        await assert.rejects(agent.sessions.list({ limit: 5 }), SCOPE);
        await agent.dispose();
      } finally {
        for (const name of names) delete process.env[name];
      }
      const { rows } = await rls.root.query(`SELECT tenant_id FROM ${qualifyTable(rls.schema, "prism_sessions")}`);
      assert.deepEqual(rows, [{ tenant_id: "ta" }]);
    }));
});
