import { afterAll, beforeAll, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createAgent, definePackage } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { Pool } from "pg";
import { describePolicyLedgerStore } from "../../../governance/src/policy/__tests__/store-suite.js";
import {
  assertOneChain,
  assertTamperingIsFound,
  assertUnstorableTextIsRefused,
  ledgerDecision,
} from "../../../store-codecs/src/__tests__/policy-ledger-cases.js";
import postgresStore, { createPostgresPersistence, createPostgresPolicyDecisionStore, qualifyTable } from "../index.js";

// Plan 272 Task 4: the governance ledger on a live Postgres.

const postgresUrl = process.env.PRISM_TEST_POSTGRES_URL;
const schema = `prism_ledger_${randomUUID().replaceAll("-", "")}`;
const table = qualifyTable(schema, "prism_policy_decisions");

const pools: Pool[] = [];
function openPool(max = 4): Pool {
  const pool = new Pool({ connectionString: postgresUrl, max });
  pools.push(pool);
  return pool;
}

beforeAll(async () => {
  if (postgresUrl) await createPostgresPersistence({ pool: openPool(), schema });
});

afterAll(async () => {
  if (postgresUrl) await pools[0]?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  for (const pool of pools.splice(0)) await pool.end();
});

describePolicyLedgerStore("postgres", {
  skip: !postgresUrl,
  create(options) {
    const open = () => createPostgresPolicyDecisionStore(openPool(), { ...options, schema });
    return { store: open(), reopen: open };
  },
});

describe.skipIf(!postgresUrl)("postgres policy ledger (plan 272 Task 4)", () => {
  it("postgres_concurrent_appends_one_chain", async () => {
    const stores = [openPool(), openPool()].map((pool) => createPostgresPolicyDecisionStore(pool, { schema }));
    const appends = Array.from({ length: 100 }, (_, i) => stores[i % 2]?.append(ledgerDecision("two-pools", `two-pools-${i}`)));
    await Promise.all(appends);
    const records = await assertOneChain(stores[0] as (typeof stores)[number], "two-pools", 100);
    assert.equal(new Set(records.map((record) => record.id)).size, 100);
  });

  it("changed_rows_are_tamper_errors (postgres)", async () => {
    const pool = openPool();
    const store = createPostgresPolicyDecisionStore(pool, { schema });
    await assertTamperingIsFound(store, "tampered", (sql, params) => {
      let index = 0;
      return pool.query(
        sql.replace(" T ", ` ${table} `).replaceAll("?", () => `$${++index}`),
        [...params],
      );
    });
    await assertUnstorableTextIsRefused(store, "text");
  });

  it("first_appends_of_several_pools_create_the_table_once", async () => {
    const fresh = `${schema}_new`;
    const pools = Array.from({ length: 4 }, () => openPool(1));
    await Promise.all(pools.map((pool) => pool.query("SELECT 1")));
    // A race: several rounds, so that the pools do meet in one of them.
    for (let round = 0; round < 5; round++) {
      await pools[0]?.query(`CREATE SCHEMA "${fresh}"`);
      try {
        const stores = pools.map((pool) => createPostgresPolicyDecisionStore(pool, { schema: fresh }));
        await Promise.all(stores.map((store, i) => store.append(ledgerDecision("first", `first-${i}`))));
        await assertOneChain(stores[0] as (typeof stores)[number], "first", 4);
      } finally {
        await pools[0]?.query(`DROP SCHEMA "${fresh}" CASCADE`);
      }
    }
  });

  it("appends_keep_one_chain_when_the_database_defaults_to_repeatable_read", async () => {
    const pool = new Pool({ connectionString: postgresUrl, max: 4, options: "-c default_transaction_isolation=repeatable\\ read" });
    pools.push(pool);
    assert.equal((await pool.query("SHOW transaction_isolation")).rows[0]?.transaction_isolation, "repeatable read");
    const store = createPostgresPolicyDecisionStore(pool, { schema });
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.append(ledgerDecision("repeatable", `repeatable-${i}`))));
    await assertOneChain(store, "repeatable", 20);
  });

  it("ledger_needs_only_insert_and_select", async () => {
    const admin = openPool();
    const role = `prism_ledger_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE ROLE ${role}; GRANT USAGE ON SCHEMA "${schema}" TO ${role}; GRANT SELECT, INSERT ON ${table} TO ${role}`);
    try {
      const pool = new Pool({ connectionString: postgresUrl, max: 2, options: `-c role=${role}` });
      pools.push(pool);
      const { policyDecisions } = await createPostgresPersistence({ pool, schema, skipMigrations: true });
      await policyDecisions.append(ledgerDecision("least", "least-1"));
      await assert.rejects(policyDecisions.append(ledgerDecision("least", "least-1")), { code: "ERR_PRISM_POLICY_DUPLICATE" });
      await policyDecisions.append(ledgerDecision("least", "least-2"));
      const standalone = createPostgresPolicyDecisionStore(pool, { schema });
      await standalone.append(ledgerDecision("least", "least-3"));
      for (const store of [policyDecisions, standalone]) await assertOneChain(store, "least", 3);
      await assert.rejects(pool.query(`UPDATE ${table} SET outcome = 'deny'`), { code: "42501" });
      await assert.rejects(pool.query(`DELETE FROM ${table}`), { code: "42501" });
    } finally {
      await admin.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
    }
  });

  it("ledger_service_is_provided_with_ledger_true (postgres)", async () => {
    let seen: unknown;
    const agent = await createAgent({
      model: { provider: "mock", model: "demo" },
      packages: [
        mockProvider(),
        postgresStore({ url: "env:PRISM_TEST_POSTGRES_URL", schema, ledger: true }),
        definePackage({
          name: "@prism-test/ledger-spy",
          version: "0.0.0",
          requires: { api: 2 },
          setup(prism) {
            seen = prism.services.consume("governance.ledger");
          },
        }),
      ],
    });
    await agent.dispose();
    assert.equal(typeof (seen as { append?: unknown } | undefined)?.append, "function");
  });
});
