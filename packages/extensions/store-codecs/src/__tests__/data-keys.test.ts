import { Database } from "bun:sqlite";
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, definePackage } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { createMemoryHostKms, type HostKms } from "@arnilo/prism-extensions/keyring";
import {
  createSqlitePersistence,
  type SqlitePersistence,
  type SqlitePersistenceOptions,
  sqliteStore,
} from "../../../store-sqlite/src/index.js";
import { DataKeyCache, type DataKeySource, MAX_CACHED_DATA_KEYS } from "../data-key-cache.js";
import { PERSISTENCE_KMS_SERVICE, resolveStoreEncryption, type StoreEncryptionConfig } from "../index.js";
import { type CodecStore, ENTRY } from "./codec-cases.js";
import { DATA_KEY_CASES } from "./data-key-cases.js";

/** Runs with a new database file; every store opened on it is closed at the end. */
async function withFile(
  run: (open: (options?: Partial<SqlitePersistenceOptions>) => SqlitePersistence, filename: string) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "prism-data-keys-"));
  const filename = join(dir, "db.sqlite");
  const stores: SqlitePersistence[] = [];
  try {
    await run((options) => {
      const store = createSqlitePersistence({ filename, ...options });
      stores.push(store);
      return store;
    }, filename);
  } finally {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("tenant data keys (sqlite)", () => {
  for (const [name, run] of DATA_KEY_CASES) {
    it(name, () =>
      withFile(async (open, filename) => {
        open();
        const db = new Database(filename);
        try {
          await run({
            open: async (encryption, archives) => open({ encryption, archives }) as unknown as CodecStore,
            sql: async (text, params = []) =>
              db.query(text.replace(/\{(\w+)\}/g, "$1")).all(...(params as string[])) as Record<string, unknown>[],
            searchTable: "prism_session_search_fts",
          });
        } finally {
          db.close();
        }
      }),
    );
  }

  it("a_new_key_is_not_written_into_an_open_transaction", async () => {
    // The key row would go with the rollback, and everything encrypted with the cached key would be lost.
    const database = new Database(":memory:");
    const store = createSqlitePersistence({ filename: ":memory:", database, encryption: { kms: createMemoryHostKms() } });
    database.exec("BEGIN IMMEDIATE");
    const append = store.append(ENTRY);
    await new Promise((resolve) => setTimeout(resolve, 30));
    database.exec("ROLLBACK");
    await append;
    store.dataKeys?.evict();
    assert.equal((await store.list("s")).length, 1);
    store.close();
    database.close();
  });
});

describe("data key cache", () => {
  const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /** A source whose keys are `keyId = tenantId`, with every buffer it handed out. */
  function source(before: () => unknown = () => {}) {
    const buffers: Buffer[] = [];
    const wrapped = (id: string) => ({ keyId: id, tenantId: id, wrappedDek: "" });
    const keys: DataKeySource = {
      active: async (tenantId) => wrapped(tenantId),
      byId: async (keyId) => wrapped(keyId),
      async unwrap() {
        const dek = Buffer.alloc(32, 7);
        buffers.push(dek);
        await before();
        return dek;
      },
    };
    return { keys, buffers };
  }
  const first = (_keyId: string, dek: Buffer) => dek[0];
  const zero = (dek: Buffer | undefined) => dek?.every((byte) => byte === 0);

  it("unwrapped_dek_is_zeroed_on_eviction", async () => {
    const { keys, buffers } = source();
    const cache = new DataKeyCache(40, keys);
    assert.equal(await cache.use({ tenantId: "a" }, first), 7);
    assert.equal(await cache.use({ keyId: "a" }, first), 7);
    assert.equal(await cache.use({ tenantId: "b" }, first), 7);
    assert.equal(buffers.length, 2, "one buffer per key, also through both lookups");
    cache.evict("a");
    assert.ok(zero(buffers[0]) && !zero(buffers[1]), "only the tenant's key");
    assert.equal(await cache.use({ tenantId: "a" }, first), 7);
    // The time ends without another call.
    await tick(80);
    assert.ok(buffers.every(zero));
    assert.equal(await cache.use({ keyId: "a" }, first), 7);
    cache.evict();
    assert.ok(buffers.every(zero));
  });

  it("an_eviction_during_a_load_loads_again", async () => {
    let evict: (() => void) | undefined;
    const { keys, buffers } = source(() => evict?.());
    const cache = new DataKeyCache(60_000, keys);
    evict = () => {
      evict = undefined;
      cache.evict("a");
    };
    assert.equal(await cache.use({ tenantId: "a" }, first), 7, "never the zeroed key");
    assert.equal(buffers.length, 2);
    assert.ok(zero(buffers[0]));
    cache.evict();
  });

  it("a_key_that_is_older_than_its_time_is_not_used_when_the_timer_is_late", async () => {
    const { keys, buffers } = source();
    const cache = new DataKeyCache(20, keys);
    await cache.use({ tenantId: "a" }, first);
    // Blocks the timers, as a long synchronous statement does.
    const end = Date.now() + 30;
    while (Date.now() < end);
    await cache.use({ tenantId: "a" }, first);
    assert.equal(buffers.length, 2);
    cache.evict();
  });

  it("the_cache_is_bounded", async () => {
    const { keys, buffers } = source();
    const cache = new DataKeyCache(60_000, keys);
    for (let index = 0; index <= MAX_CACHED_DATA_KEYS; index += 1) await cache.use({ keyId: `k${index}` }, first);
    assert.ok(zero(buffers[0]) && !zero(buffers[1]));
    cache.evict();
  });
});

describe("encryption with a key service: options and package config", () => {
  const kms = createMemoryHostKms();
  const model = { provider: "mock", model: "m" };
  const kmsPackage = (service: unknown) =>
    definePackage({
      name: "@prism-test/kms",
      version: "0.0.0",
      requires: { api: 4 },
      setup: (prism) => prism.services.provide(PERSISTENCE_KMS_SERVICE, service),
    });

  it("the_kms_form_is_checked_and_gets_defaults", () => {
    assert.deepEqual(resolveStoreEncryption({ kms }), { search: "off", keys: { kms, cacheMs: 300_000, kmsTimeoutMs: 10_000 } });
    const codec = { encode: async (value: string) => value, decode: async (value: string) => value };
    for (const bad of [{ kms: {} }, { kms, codec }, { kms: null }, { codec, cacheMs: 5 }, { kms, search: "full" }]) {
      assert.throws(() => resolveStoreEncryption(bad as never), TypeError, JSON.stringify(bad));
    }
    for (const bad of [{ cacheMs: 0 }, { cacheMs: 2 ** 31 }, { kmsTimeoutMs: 1.5 }]) {
      assert.throws(() => resolveStoreEncryption({ kms, ...bad }), RangeError, JSON.stringify(bad));
    }
  });

  it("encryption_enabled_without_kms_service_fails_create_agent", async () => {
    const start = (encryption: unknown, ...before: ReturnType<typeof kmsPackage>[]) =>
      createAgent({
        model,
        packages: [mockProvider(), ...before, sqliteStore({ path: ":memory:", encryption: encryption as StoreEncryptionConfig })],
      });
    await assert.rejects(start({ enabled: true }), { code: "missing_service" });
    await assert.rejects(start({ enabled: true }, kmsPackage({})), /wrapKey/);
    // A config that does not say `enabled` must not run unencrypted.
    await assert.rejects(start({ search: "labels" }), { code: "config_invalid" });
    await (await start({ enabled: false })).dispose();
  });

  it("the_package_encrypts_with_the_service_and_forgets_its_keys_on_dispose", () =>
    withFile(async (open, filename) => {
      let unwraps = 0;
      const service: HostKms = {
        wrapKey: (dek) => kms.wrapKey(dek),
        unwrapKey: (wrapped) => {
          unwraps += 1;
          return kms.unwrapKey(wrapped);
        },
      };
      const agent = await createAgent({
        model,
        packages: [mockProvider(), kmsPackage(service), sqliteStore({ path: filename, encryption: { enabled: true, search: "labels" } })],
      });
      const session = await agent.session({ id: "s1", create: true });
      await session.run("CANARY prompt");
      await session.close();
      await agent.dispose();
      assert.equal(unwraps, 1);
      await assert.rejects(open().list("s1"), { code: "ERR_PRISM_PERSISTENCE_ENCRYPTED" });
      const store = open({ encryption: { kms } });
      assert.ok(JSON.stringify(await store.list("s1")).includes("CANARY prompt"));
    }));
});
