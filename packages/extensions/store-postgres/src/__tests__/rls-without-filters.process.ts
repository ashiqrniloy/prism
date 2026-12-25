// Run by rls.integration.test.ts in a process of its own: the store with every tenant filter of its SQL switched off, so
// only the database is left to separate tenants. A mock here can never reach another test.
import { describe, it, mock } from "bun:test";
import assert from "node:assert/strict";
import { SessionNotFoundError } from "@arnilo/prism";

mock.module("../../../store-codecs/src/query-semantics.js", () => ({ ownershipColumns: () => [] }));
mock.module("../../../store-codecs/src/ownership.js", () => ({
  ownershipScopeMatches: () => true,
  assertOwnershipScope: () => {},
  assertOwnershipRequired: () => {},
  ownershipScope: (input: { tenantId?: string }) => (input.tenantId === undefined ? {} : { tenantId: input.tenantId }),
}));
const { seedTenant, twoPrincipals, withRls } = await import("./rls-harness.js");
const { createPostgresPersistence } = await import("../index.js");

describe("row-level security without the filters of the store", () => {
  it("rls_two_principal_leg_passes_without_app_filters", () =>
    withRls(async (rls) => {
      const store = await rls.open();
      const result = await twoPrincipals((tenantId) => store.scoped({ tenantId }), rls.root, rls.schema);
      assert.deepEqual(result.failures, []);
      assert.deepEqual(result.skipped, []);

      const [a, b] = [store.scoped({ tenantId: "ta" }), store.scoped({ tenantId: "tb" })];
      await seedTenant(a, "ta");
      await seedTenant(b, "tb");
      assert.deepEqual(
        (await b.listSessions({ limit: 50 })).items.map((item) => item.sessionId),
        ["tb-s"],
      );
      assert.deepEqual(
        (await b.searchSessions?.({ query: "needle", limit: 50 }))?.items.map((hit) => hit.sessionId),
        ["tb-s"],
      );
      assert.deepEqual(await b.list("ta-s"), []);
      assert.equal(await b.get?.("ta-e1"), undefined);
      assert.deepEqual((await b.readBranchPath?.({ sessionId: "ta-s", leafId: "ta-e2" }))?.items, []);
      assert.equal(await b.deleteSession("ta-s"), false);
      const foreign = { ref: `prism-result:${"a".repeat(32)}`, sessionId: "ta-s", ownership: { tenantId: "tb" } };
      assert.equal(await a.readToolResult?.({ ...foreign, ownership: { tenantId: "ta" } }), '"ta"');
      assert.equal(await b.readToolResult?.(foreign), undefined);
      const forged = { ...foreign, ref: `prism-result:${"b".repeat(32)}`, toolCallId: "c", body: "x" };
      await assert.rejects(async () => b.putToolResult?.(forged), SessionNotFoundError);
      assert.deepEqual(
        (await b.queryRuns({})).items.map((run) => run.id),
        ["tb-r"],
      );
      assert.deepEqual(
        (await b.queryEntries({})).items.map((entry) => entry.id),
        ["tb-e1", "tb-e2"],
      );
      assert.equal(await b.checkpoints.loadCheckpoint({ namespace: "ns", key: "ta-cp", tenantId: "tb" }), null);
      assert.equal(await b.leases.getLease({ namespace: "ns", key: "ta-le", tenantId: "tb" }), null);
    }));

  it("the_filters_really_are_off", () =>
    withRls(async ({ root, schema }) => {
      const store = await createPostgresPersistence({ pool: root, schema, skipMigrations: true });
      const result = await twoPrincipals(() => store, root, schema);
      const failed = new Set(result.failures.map((check) => check.operation));
      assert.ok(failed.has("list") && failed.has("search") && failed.has("delete"), JSON.stringify([...failed]));
      await store.close();
    }));
});
