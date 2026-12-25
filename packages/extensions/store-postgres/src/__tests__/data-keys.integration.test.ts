import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createAgent, definePackage } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { createMemoryHostKms } from "@arnilo/prism-extensions/keyring";
import { PERSISTENCE_KMS_SERVICE } from "@arnilo/prism-extensions/store-codecs";
import { Pool } from "pg";
import { type CodecStore, ENTRY, OWNER } from "../../../store-codecs/src/__tests__/codec-cases.js";
import { DATA_KEY_CASES } from "../../../store-codecs/src/__tests__/data-key-cases.js";
import { clientDriver } from "../driver.js";
import { lockPostgresHolds } from "../hold-lock.js";
import { createPostgresPersistence, type PostgresPersistence, postgresStore, qualifyTable } from "../index.js";

const url = process.env.PRISM_TEST_POSTGRES_URL;
const describeLive = url ? describe : describe.skip;

/** Runs with a new schema; every store opened on it is closed at the end. */
async function withSchema(
  run: (open: (options?: object) => Promise<PostgresPersistence>, pool: Pool, schema: string) => Promise<void>,
): Promise<void> {
  const pool = new Pool({ connectionString: url, max: 5 });
  const schema = `prism_t_${randomUUID().replace(/-/g, "")}`;
  const stores: PostgresPersistence[] = [];
  try {
    await run(
      async (options) => {
        const store = await createPostgresPersistence({ pool, schema, ...options });
        stores.push(store);
        return store;
      },
      pool,
      schema,
    );
  } finally {
    for (const store of stores) await store.close();
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  }
}

describe("postgres store package encryption", () => {
  it("encryption_enabled_without_kms_service_fails_create_agent", async () => {
    // Refused before the url ref is resolved, so no database is needed.
    const packages = [mockProvider(), postgresStore({ url: "env:PRISM_TEST_NO_SUCH_URL", encryption: { enabled: true } })];
    await assert.rejects(createAgent({ model: { provider: "mock", model: "m" }, packages }), { code: "missing_service" });
  });
});

describeLive("tenant data keys (postgres)", () => {
  for (const [name, run] of DATA_KEY_CASES) {
    it(name, () =>
      withSchema(async (open, pool, schema) => {
        await open();
        await run({
          open: async (encryption, archives) => (await open({ encryption, archives })) as unknown as CodecStore,
          sql: async (text, params = []) => {
            let index = 0;
            const bound = text.replace(/\{(\w+)\}/g, (_, table) => qualifyTable(schema, table)).replace(/\?/g, () => `$${++index}`);
            return (await pool.query(bound, [...params])).rows;
          },
          searchTable: "prism_session_search",
        });
      }),
    );
  }

  it("a_hold_that_is_being_placed_stops_the_destruction", () =>
    withSchema(async (open, pool, schema) => {
      const store = await open({ encryption: { kms: createMemoryHostKms() } });
      await store.append(ENTRY);
      const client = await pool.connect();
      try {
        // The hold's transaction as `putLegalHold` runs it, not committed yet.
        await client.query("BEGIN");
        await lockPostgresHolds(clientDriver(client), schema, "exclusive");
        await client.query(
          `INSERT INTO ${qualifyTable(schema, "prism_legal_holds")} (id, tenant_id, resource_kind, resource_id, reason, created_at) VALUES ('h', 'other', 'session', 's', 'case', '2026-01-01T00:00:00.000Z')`,
        );
        const refused = assert.rejects(async () => store.dataKeys?.destroyTenantKeys({ tenantId: OWNER.tenantId }), {
          code: "ERR_PRISM_LIFECYCLE_HELD",
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        await client.query("COMMIT");
        await refused;
      } finally {
        client.release();
      }
      assert.equal((await store.list("s")).length, 1);
    }));

  it("the_package_encrypts_with_the_service", () =>
    withSchema(async (open, _pool, schema) => {
      const kms = createMemoryHostKms();
      const kmsPackage = definePackage({
        name: "@prism-test/kms",
        version: "0.0.0",
        requires: { api: 3 },
        setup: (prism) => prism.services.provide(PERSISTENCE_KMS_SERVICE, kms),
      });
      const agent = await createAgent({
        model: { provider: "mock", model: "m" },
        packages: [
          mockProvider(),
          kmsPackage,
          postgresStore({ url: "env:PRISM_TEST_POSTGRES_URL", schema, encryption: { enabled: true, search: "labels" } }),
        ],
      });
      const session = await agent.session({ id: "s1", create: true });
      await session.run("CANARY prompt");
      await session.close();
      await agent.dispose();
      await assert.rejects((await open()).list("s1"), { code: "ERR_PRISM_PERSISTENCE_ENCRYPTED" });
      const entries = await (await open({ encryption: { kms } })).list("s1");
      assert.ok(JSON.stringify(entries).includes("CANARY prompt"));
    }));
});
