import { Database } from "bun:sqlite";
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionStoreCapabilities } from "@arnilo/prism";
import { assertAgentEventSourceConforms, storeConformance } from "@arnilo/prism/testing";
import { runRunLedgerConformance } from "@arnilo/prism/testing/run-ledger-conformance";
import { createSqlitePersistence, type SqlitePersistence, type SqlitePersistenceOptions } from "../../../store-sqlite/src/index.js";
import {
  evaluationStoreConformance,
  formatContentEnvelope,
  isContentEnvelope,
  parseContentEnvelope,
  resolveStoreEncryption,
  type StoreEncryptionOptions,
} from "../index.js";
import { assertStoresAgreeThroughSharedBuilders, type BuilderParityStore } from "./builder-parity-cases.js";
import { CODEC_CASES, type CodecStore, testCodec } from "./codec-cases.js";
import { EVENT_CASES } from "./event-source-cases.js";
import { assertSharedStoresConform, type SharedStoreUnderTest } from "./shared-store-cases.js";

/** Runs with a new database file; every store opened on it is closed at the end. */
async function withFile(
  run: (open: (options?: Partial<SqlitePersistenceOptions>) => SqlitePersistence, filename: string) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "prism-codec-"));
  const filename = join(dir, "db.sqlite");
  const stores: SqlitePersistence[] = [];
  try {
    await run((options) => {
      const store = createSqlitePersistence({ filename, eventSource: { pollIntervalMs: 20 }, ...options });
      stores.push(store);
      return store;
    }, filename);
  } finally {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("content codec (sqlite)", () => {
  for (const [name, run] of CODEC_CASES) {
    it(name, () =>
      withFile(async (open, filename) => {
        open();
        const db = new Database(filename);
        try {
          await run({
            open: async (encryption, archives) => open({ encryption, archives }) as unknown as CodecStore,
            sql: async (text, params = []) =>
              db.prepare(text.replace(/\{(\w+)\}/g, "$1")).all(...(params as string[])) as Record<string, unknown>[],
            searchTable: "prism_session_search_fts",
          });
        } finally {
          db.close();
        }
      }),
    );
  }

  // `"labels"` stores do search, but not message text, so conformance runs them without that capability.
  for (const search of ["off", "labels"] as const) {
    it(`store_conformance_with_a_codec (search ${search})`, () =>
      withFile(async (open) => {
        const encryption: StoreEncryptionOptions = { codec: testCodec(), search };
        const capabilities = sessionStoreCapabilities(open({ encryption })).filter((name) => name !== "searchSessions");
        const factory = () => {
          const store = open({ encryption });
          return search === "off" ? store : { ...store, searchSessions: undefined };
        };
        await storeConformance(factory, { reopen: factory, exerciseConcurrentParentAppend: true, capabilities });
      }));
  }

  it("the other store suites pass with a codec", async () => {
    const encryption: StoreEncryptionOptions = { codec: testCodec(), search: "labels" };
    await withFile((open) => assertStoresAgreeThroughSharedBuilders(open({ encryption }) as unknown as BuilderParityStore, "labels"));
    await withFile((open) => assertSharedStoresConform(open({ encryption }) as unknown as SharedStoreUnderTest));
    await withFile((open) => assertAgentEventSourceConforms(() => open({ encryption }).events));
    await withFile(async (open) => evaluationStoreConformance(() => open({ encryption })));
    await withFile(async (open) => {
      const store = open({ encryption });
      await runRunLedgerConformance(() => ({
        ledger: store,
        readRuns: async () => (await store.queryRuns({})).items,
        readEvents: async () => (await store.queryEvents({})).items,
        readToolCalls: async () => (await store.queryToolCalls({})).items,
        readUsage: async () => (await store.queryUsage({})).items,
      }));
    });
    for (const [, run] of EVENT_CASES) await withFile((open) => run(open({ encryption })));
  });

  it("a store without a codec keeps its synchronous ledger", () =>
    withFile(async (open) => {
      const run = { id: "r", sessionId: "s", startedAt: "2026-01-01T00:00:00.000Z" };
      assert.equal(open().appendRun(run), undefined);
      assert.ok(open({ encryption: { codec: testCodec() } }).appendRun({ ...run, id: "r2" }) instanceof Promise);
    }));
});

describe("content envelope", () => {
  const parts = {
    keyId: "tenant.key-1",
    iv: new Uint8Array(12).fill(1),
    tag: new Uint8Array(16).fill(2),
    ciphertext: new Uint8Array([3, 4]),
  };

  it("round-trips and accepts only its full form", () => {
    const envelope = formatContentEnvelope(parts);
    assert.match(envelope, /^pe1:tenant\.key-1:[^:]+:[^:]+:[^:]+$/);
    const parsed = parseContentEnvelope(envelope);
    assert.deepEqual(
      [parsed?.keyId, ...[parsed?.iv, parsed?.tag, parsed?.ciphertext].map((bytes) => [...(bytes ?? [])])],
      [parts.keyId, [...parts.iv], [...parts.tag], [...parts.ciphertext]],
    );
    assert.ok(isContentEnvelope(formatContentEnvelope({ ...parts, ciphertext: new Uint8Array() })), "an encrypted empty string");
    assert.ok(isContentEnvelope(formatContentEnvelope({ ...parts, ciphertext: new Uint8Array(8_000_000) })), "a large value");
    const [, keyId, iv, tag, ciphertext] = envelope.split(":") as string[];
    for (const text of [
      "pe1:",
      "pe1:{",
      `pe2:${keyId}:${iv}:${tag}:${ciphertext}`,
      `pe1::${iv}:${tag}:${ciphertext}`,
      `pe1:a b:${iv}:${tag}:${ciphertext}`,
      `pe1:${keyId}:${iv}A:${tag}:${ciphertext}`,
      `pe1:${keyId}:${iv}:${ciphertext}:${ciphertext}`,
      `pe1:${keyId}:${iv}:${tag}:${ciphertext}=`,
      `pe1:${keyId}:${iv}:${tag}:*${ciphertext?.slice(1)}`,
      `${envelope}:`,
      `${envelope}\n`,
      ` ${envelope}`,
      `"${envelope}"`,
    ]) {
      assert.equal(isContentEnvelope(text), false, text);
      assert.equal(parseContentEnvelope(text), undefined);
    }
    assert.equal(isContentEnvelope(undefined), false);
    assert.throws(() => formatContentEnvelope({ ...parts, keyId: "a:b" }), TypeError);
    assert.throws(() => formatContentEnvelope({ ...parts, iv: new Uint8Array(16) }), TypeError);
  });
});

describe("encryption option", () => {
  it("anything_but_a_complete_option_is_refused", () => {
    for (const bad of [{}, null, { search: "labels" }, { codec: {} }, { codec: { encode() {} } }, { codec: testCodec(), search: "full" }]) {
      assert.throws(() => resolveStoreEncryption(bad as never), TypeError, JSON.stringify(bad));
    }
    assert.throws(() => createSqlitePersistence({ filename: ":memory:", encryption: {} as never }), TypeError);
    assert.deepEqual(resolveStoreEncryption(undefined), { search: "full" });
    assert.equal(resolveStoreEncryption({ codec: testCodec() }).search, "off");
  });
});
