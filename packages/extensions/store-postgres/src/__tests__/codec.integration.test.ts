import { describe, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { sessionStoreCapabilities } from "@arnilo/prism";
import { assertAgentEventSourceConforms, storeConformance } from "@arnilo/prism/testing";
import { runRunLedgerConformance } from "@arnilo/prism/testing/run-ledger-conformance";
import { evaluationStoreConformance, type StoreEncryptionOptions } from "@arnilo/prism-extensions/store-codecs";
import { Pool } from "pg";
import {
  assertStoresAgreeThroughSharedBuilders,
  type BuilderParityStore,
} from "../../../store-codecs/src/__tests__/builder-parity-cases.js";
import { CODEC_CASES, type CodecStore, testCodec } from "../../../store-codecs/src/__tests__/codec-cases.js";
import { EVENT_CASES } from "../../../store-codecs/src/__tests__/event-source-cases.js";
import { assertSharedStoresConform, type SharedStoreUnderTest } from "../../../store-codecs/src/__tests__/shared-store-cases.js";
import { createPostgresPersistence, type PostgresPersistence, type PostgresPersistenceOptions, qualifyTable } from "../index.js";

const url = process.env.PRISM_TEST_POSTGRES_URL;
const describeLive = url ? describe : describe.skip;

type Open = (options?: Partial<PostgresPersistenceOptions>) => Promise<PostgresPersistence>;

/** Runs with a new schema; every store opened on it is closed at the end. */
async function withSchema(run: (open: Open, pool: Pool, schema: string) => Promise<void>): Promise<void> {
  const pool = new Pool({ connectionString: url, max: 5 });
  const schema = `prism_t_${randomUUID().replace(/-/g, "")}`;
  const stores: PostgresPersistence[] = [];
  try {
    await run(
      async (options) => {
        const store = await createPostgresPersistence({ pool, schema, eventSource: { pollIntervalMs: 20 }, ...options });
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

describeLive("content codec (postgres)", () => {
  for (const [name, run] of CODEC_CASES) {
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

  // `"labels"` stores do search, but not message text, so conformance runs them without that capability.
  for (const search of ["off", "labels"] as const) {
    it(`store_conformance_with_a_codec (search ${search})`, () =>
      withSchema(async (open) => {
        const encryption: StoreEncryptionOptions = { codec: testCodec(), search };
        const capabilities = sessionStoreCapabilities(await open({ encryption })).filter((name) => name !== "searchSessions");
        const factory = async () => {
          const store = await open({ encryption });
          return search === "off" ? store : { ...store, searchSessions: undefined };
        };
        await storeConformance(factory, { reopen: factory, exerciseConcurrentParentAppend: true, capabilities });
      }));
  }

  it("the other store suites pass with a codec", async () => {
    const encryption: StoreEncryptionOptions = { codec: testCodec(), search: "labels" };
    await withSchema(async (open) =>
      assertStoresAgreeThroughSharedBuilders((await open({ encryption })) as unknown as BuilderParityStore, "labels"),
    );
    await withSchema(async (open) => assertSharedStoresConform((await open({ encryption })) as unknown as SharedStoreUnderTest));
    await withSchema((open) => assertAgentEventSourceConforms(async () => (await open({ encryption })).events));
    await withSchema((open) => evaluationStoreConformance(() => open({ encryption })));
    await withSchema(async (open) => {
      const store = await open({ encryption });
      await runRunLedgerConformance(() => ({
        ledger: store,
        readRuns: async () => (await store.queryRuns({})).items,
        readEvents: async () => (await store.queryEvents({})).items,
        readToolCalls: async () => (await store.queryToolCalls({})).items,
        readUsage: async () => (await store.queryUsage({})).items,
      }));
    });
    for (const [, run] of EVENT_CASES) await withSchema(async (open) => run(await open({ encryption })));
  });
});
