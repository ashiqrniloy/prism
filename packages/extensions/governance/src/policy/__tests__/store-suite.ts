/**
 * The ledger contract every `PolicyDecisionStore` Prism ships must meet: the memory and file stores
 * (store-suite.test.ts) and the SQL stores (the store packages' own tests import this file). Ids and
 * tenants are random, so one database can serve a whole run. Error codes are read from the property, not
 * with `instanceof`, because a store package may hold its own copy of the class.
 */

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AgentIdentity } from "../../identity/index.js";
import {
  type AppendPolicyDecisionInput,
  createPolicyEvaluator,
  evaluateAndAppend,
  exportPolicyDecisions,
  type PolicyDecisionQuery,
  type PolicyDecisionRecord,
  type PolicyDecisionStore,
  type PreparePolicyDecisionOptions,
  policyDecisionAuditSource,
  verifyPolicyLedger,
} from "../index.js";

export interface PolicyLedgerUnderTest {
  readonly store: PolicyDecisionStore;
  /** A second store over the same records, as after a restart. Absent when the records live in memory. */
  readonly reopen?: () => PolicyDecisionStore | Promise<PolicyDecisionStore>;
  readonly close?: () => void | Promise<void>;
}

export interface PolicyLedgerSuiteOptions {
  create(options: PreparePolicyDecisionOptions): PolicyLedgerUnderTest | Promise<PolicyLedgerUnderTest>;
  /** `true` registers the cases as skipped (no database configured). */
  readonly skip?: boolean;
}

const code = (expected: string) => (error: unknown) => (error as { code?: string } | undefined)?.code === expected;

function decision(tenantId: string, id: string, over: Partial<AppendPolicyDecisionInput> = {}): AppendPolicyDecisionInput {
  const userId = over.userId ?? "u1";
  const identity: AgentIdentity = {
    tenantId,
    userId,
    principal: { kind: "user", id: userId },
    scopes: ["s"],
    issuedAt: "2026-07-23T00:00:00.000Z",
    verified: true,
  };
  return {
    id,
    policyId: "p",
    policyVersion: "1",
    outcome: "allow",
    identity,
    target: { kind: "tool", id: "read_file" },
    tenantId,
    ...over,
    userId,
  };
}

/** Every record of the tenant in append order, read in pages. */
async function chainOf(store: PolicyDecisionStore, tenantId: string, limit = 100): Promise<PolicyDecisionRecord[]> {
  const records: PolicyDecisionRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.query({ tenantId, scope: "tenant", orderBy: "append", order: "asc", limit, ...(cursor ? { cursor } : {}) });
    records.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}

export function describePolicyLedgerStore(name: string, options: PolicyLedgerSuiteOptions): void {
  const run =
    (work: (ledger: PolicyLedgerUnderTest, ids: { tenant: string; id: (label: string) => string }) => Promise<void>, prepare = {}) =>
    async () => {
      const ledger = await options.create(prepare);
      const suffix = randomUUID().slice(0, 8);
      try {
        await work(ledger, { tenant: `acme-${suffix}`, id: (label) => `${label}-${suffix}` });
      } finally {
        await ledger.close?.();
      }
    };

  describe.skipIf(options.skip === true)(`policy ledger store: ${name}`, () => {
    it(
      "chains each tenant on its own, from sequence 1",
      run(async ({ store }, { tenant, id }) => {
        const other = `${tenant}-b`;
        for (const [label, tenantId] of [
          ["a1", tenant],
          ["b1", other],
          ["a2", tenant],
          ["b2", other],
          ["a3", tenant],
        ] as const) {
          await store.append(decision(tenantId, id(label), { userId: label }));
        }
        for (const [tenantId, count] of [
          [tenant, 3],
          [other, 2],
        ] as const) {
          const records = await chainOf(store, tenantId, 2);
          assert.deepEqual(
            records.map((record) => record.sequence),
            Array.from({ length: count }, (_, i) => i + 1),
          );
          assert.equal(records[0]?.previousDigest, "0".repeat(64));
          const result = verifyPolicyLedger({ records, tenantId });
          assert.deepEqual([result.ok, result.checked, result.unchained], [true, count, 0]);
          assert.deepEqual(result.tail, { sequence: count, digest: records.at(-1)?.digest });
        }
      }),
    );

    it(
      "keeps one gap-free chain under concurrent appends",
      run(async ({ store }, { tenant, id }) => {
        await Promise.all(Array.from({ length: 20 }, (_, i) => store.append(decision(tenant, id(`c${i}`), { userId: `u${i % 3}` }))));
        const records = await chainOf(store, tenant, 7);
        assert.equal(records.length, 20);
        assert.equal(verifyPolicyLedger({ records, tenantId: tenant }).ok, true);
      }),
    );

    it(
      "keeps append order when createdAt goes backwards",
      run(async ({ store }, { tenant, id }) => {
        for (const second of [5, 1, 3]) {
          await store.append(decision(tenant, id(`t${second}`), { createdAt: `2026-07-23T00:00:0${second}.000Z` }));
        }
        const records = await chainOf(store, tenant);
        assert.deepEqual(
          records.map((record) => record.id),
          [id("t5"), id("t1"), id("t3")],
        );
        assert.equal(verifyPolicyLedger({ records, tenantId: tenant }).ok, true);
        const byTime = await store.query({ tenantId: tenant, scope: "tenant" });
        assert.deepEqual(
          byTime.items.map((record) => record.id),
          [id("t1"), id("t3"), id("t5")],
        );
        const newestFirst = await store.query({ tenantId: tenant, scope: "tenant", orderBy: "append", order: "desc" });
        assert.deepEqual(
          newestFirst.items.map((record) => record.sequence),
          [3, 2, 1],
        );
      }),
    );

    it(
      "refuses a duplicate or invalid append without using a sequence",
      run(async ({ store }, { tenant, id }) => {
        await store.append(decision(tenant, id("d1")));
        await assert.rejects(store.append(decision(tenant, id("d1"), { outcome: "deny" })), code("ERR_PRISM_POLICY_DUPLICATE"));
        await assert.rejects(store.append(decision(`${tenant}-b`, id("d1"))), code("ERR_PRISM_POLICY_DUPLICATE"));
        await assert.rejects(store.append(decision(tenant, id("d2"), { outcome: "maybe" as never })), code("ERR_PRISM_POLICY_VALIDATION"));
        await assert.rejects(store.append({ ...decision(tenant, id("d2")), payload: "x" } as never), code("ERR_PRISM_POLICY_PAYLOAD"));
        await store.append(decision(tenant, id("d3")));
        const records = await chainOf(store, tenant);
        assert.deepEqual(
          records.map((record) => [record.id, record.outcome, record.sequence]),
          [
            [id("d1"), "allow", 1],
            [id("d3"), "allow", 2],
          ],
        );
        assert.equal(verifyPolicyLedger({ records, tenantId: tenant }).ok, true);
      }),
    );

    it(
      "assigns the chain fields itself, and returns what it stores",
      run(async ({ store }, { tenant, id }) => {
        const forged = { sequence: 9, previousDigest: "f".repeat(64), digest: "f".repeat(64) };
        const appended = await store.append({
          ...decision(tenant, id("f1"), {
            outcome: "approval",
            reason: 'needs "two" leads – ünïcode \u2028 \ud83d\ude80',
            evidenceRefs: ["rule:1", "rule:2"],
            resolvedBy: { kind: "user", id: "lead", displayName: "Lead" },
            expiresAt: "2999-01-01T00:00:00.000Z",
            createdAt: "2026-07-23T02:00:00+02:00",
            enforced: false,
          }),
          ...forged,
        } as AppendPolicyDecisionInput);
        assert.equal(appended.sequence, 1);
        assert.equal(appended.previousDigest, "0".repeat(64));
        assert.notEqual(appended.digest, forged.digest);
        const [stored] = await chainOf(store, tenant);
        assert.deepEqual(stored, appended);
        assert.equal(stored?.createdAt, "2026-07-23T02:00:00+02:00");
        assert.equal(verifyPolicyLedger({ records: [stored as PolicyDecisionRecord], tenantId: tenant }).ok, true);
      }),
    );

    it(
      "pages in both directions, with filters and a total",
      run(async ({ store }, { tenant, id }) => {
        for (let i = 0; i < 5; i++) {
          await store.append(
            decision(tenant, id(`m${i}`), { outcome: i % 2 === 0 ? "allow" : "deny", createdAt: `2026-07-23T00:00:0${i}.000Z` }),
          );
        }
        const walk = async (query: Omit<PolicyDecisionQuery, "cursor">) => {
          const pages: string[][] = [];
          let cursor: string | undefined;
          let total: number | undefined;
          do {
            const page = await store.query({ ...query, ...(cursor ? { cursor } : {}) });
            pages.push(page.items.map((record) => record.id));
            total = page.total;
            cursor = page.nextCursor;
          } while (cursor);
          return { pages, total };
        };
        const owner = { tenantId: tenant, userId: "u1", limit: 2 };
        const m = (...numbers: number[]) => numbers.map((n) => id(`m${n}`));
        for (const query of [owner, { ...owner, scope: "tenant" }, { ...owner, scope: "tenant", orderBy: "append" }] as const) {
          assert.deepEqual(await walk(query), { pages: [m(0, 1), m(2, 3), m(4)], total: 5 });
          assert.deepEqual(await walk({ ...query, order: "desc" }), { pages: [m(4, 3), m(2, 1), m(0)], total: 5 });
          assert.deepEqual(await walk({ ...query, outcome: "allow" }), { pages: [m(0, 2), m(4)], total: 3 });
          assert.deepEqual(await walk({ ...query, policyId: "p", policyVersion: "2" }), { pages: [[]], total: 0 });
        }
        const exported: number[] = [];
        for await (const page of exportPolicyDecisions({ store, tenantId: tenant, scope: "tenant", limit: 2 }))
          exported.push(page.items.length);
        assert.deepEqual(exported, [2, 2, 1]);
      }),
    );

    it(
      "keeps owners and tenants apart",
      run(async ({ store }, { tenant, id }) => {
        await store.append(decision(tenant, id("o1"), { userId: "u1" }));
        await store.append(decision(tenant, id("o2"), { userId: "u2" }));
        await store.append(decision(`${tenant}-b`, id("o3"), { userId: "u1" }));
        const ids = async (query: PolicyDecisionQuery) => (await store.query(query)).items.map((record) => record.id);
        assert.deepEqual(await ids({ tenantId: tenant, userId: "u1" }), [id("o1")]);
        assert.deepEqual(await ids({ tenantId: tenant, userId: "u1", accountId: "a" }), []);
        assert.deepEqual((await ids({ tenantId: tenant, scope: "tenant" })).sort(), [id("o1"), id("o2")]);
        assert.deepEqual(await ids({ tenantId: tenant, scope: "tenant", userId: "u2", orderBy: "append" }), [id("o2")]);
        for (const query of [{ tenantId: tenant }, { scope: "tenant" }, { tenantId: tenant, scope: "all" }]) {
          await assert.rejects(store.query(query as PolicyDecisionQuery), code("ERR_PRISM_POLICY_OWNERSHIP"));
        }
      }),
    );

    it(
      "refuses unknown and foreign cursors, bad limits and a misplaced orderBy",
      run(async ({ store }, { tenant, id }) => {
        await store.append(decision(tenant, id("q1"), { outcome: "deny" }));
        await store.append(decision(`${tenant}-b`, id("q2")));
        for (const orderBy of ["createdAt", "append"] as const) {
          const query = { tenantId: tenant, scope: "tenant", orderBy } as const;
          await assert.rejects(store.query({ ...query, cursor: id("none") }), code("ERR_PRISM_POLICY_CURSOR"));
          await assert.rejects(store.query({ ...query, cursor: id("q2") }), code("ERR_PRISM_POLICY_CURSOR"));
          await assert.rejects(store.query({ ...query, outcome: "allow", cursor: id("q1") }), code("ERR_PRISM_POLICY_CURSOR"));
        }
        for (const limit of [0, 1.5, 101]) {
          await assert.rejects(store.query({ tenantId: tenant, scope: "tenant", limit }), code("ERR_PRISM_POLICY_BOUNDS"));
        }
        await assert.rejects(store.query({ tenantId: tenant, userId: "u1", orderBy: "append" }), code("ERR_PRISM_POLICY_VALIDATION"));
        await assert.rejects(
          store.query({ tenantId: tenant, scope: "tenant", orderBy: "id" as never }),
          code("ERR_PRISM_POLICY_VALIDATION"),
        );
        await assert.rejects(store.query({ tenantId: tenant, scope: "tenant", signal: AbortSignal.abort() }));
        await assert.rejects(store.append(decision(tenant, id("q3"), { signal: AbortSignal.abort() })));
      }),
    );

    it(
      "applies the host's limits and pinned policy version",
      run(
        async ({ store }, { tenant, id }) => {
          const evaluator = createPolicyEvaluator({
            policyId: "p",
            policyVersion: "1",
            evaluate: () => ({ outcome: "deny", reason: "no" }),
          });
          const { identity } = decision(tenant, "x");
          const record = await evaluateAndAppend(
            { identity, action: "read", resource: { kind: "tool", id: "read_file" } },
            { store, evaluator, id: id("v1") },
          );
          assert.deepEqual([record.outcome, record.reason], ["deny", "no"]);
          await assert.rejects(store.append(decision(tenant, id("v2"), { policyVersion: "2" })), code("ERR_PRISM_POLICY_VERSION"));
          await assert.rejects(store.append(decision(tenant, id("v3"), { reason: "x".repeat(11) })), code("ERR_PRISM_POLICY_BOUNDS"));
          await store.append(decision(tenant, id("v4")));
          await store.append(decision(tenant, id("v5")));
          assert.equal((await store.query({ tenantId: tenant, scope: "tenant" })).items.length, 2);
          await assert.rejects(store.query({ tenantId: tenant, scope: "tenant", limit: 3 }), code("ERR_PRISM_POLICY_BOUNDS"));
        },
        { requirePolicyVersion: "1", limits: { maxExportPageSize: 2, maxReasonBytes: 10 } } satisfies PreparePolicyDecisionOptions,
      ),
    );

    it(
      "serves the audit page source",
      run(async ({ store }, { tenant, id }) => {
        for (let i = 0; i < 3; i++) await store.append(decision(tenant, id(`s${i}`), { userId: `u${i}` }));
        const source = policyDecisionAuditSource(store, { pageSize: 2 });
        const first = await source.read({ tenantId: tenant, limit: 1000 });
        const second = await source.read({ tenantId: tenant, cursor: first.nextCursor, limit: 1000 });
        assert.deepEqual(
          [...first.items, ...second.items].map((item) => item.record.id),
          [id("s0"), id("s1"), id("s2")],
        );
        assert.deepEqual(await source.read({ tenantId: tenant, cursor: second.nextCursor, limit: 1000 }), { items: [] });
      }),
    );

    it(
      "goes on with the same chain after a reopen",
      run(async (ledger, { tenant, id }) => {
        if (!ledger.reopen) return;
        await ledger.store.append(decision(tenant, id("r1")));
        const reopened = await ledger.reopen();
        const next = await reopened.append(decision(tenant, id("r2")));
        assert.equal(next.sequence, 2);
        await assert.rejects(reopened.append(decision(tenant, id("r1"))), code("ERR_PRISM_POLICY_DUPLICATE"));
        assert.equal(verifyPolicyLedger({ records: await chainOf(reopened, tenant), tenantId: tenant }).checked, 2);
      }),
    );
  });
}
