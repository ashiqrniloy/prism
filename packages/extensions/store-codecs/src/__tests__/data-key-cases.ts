// Per-tenant data keys: one list of cases both SQL stores run (SQLite in data-keys.test.ts, Postgres live in
// store-postgres/src/__tests__/data-keys.integration.test.ts). Each case gets its own empty database.
import assert from "node:assert/strict";
import { createMemoryHostKms, type HostKms } from "@arnilo/prism-extensions/keyring";
import {
  CONTENT_COLUMNS,
  checkpointResourceId,
  isContentEnvelope,
  parseContentEnvelope,
  type ReencryptResult,
  type StoreEncryptionOptions,
  type TenantDataKeys,
} from "../index.js";
import {
  assertReadsBack,
  type CodecHarness,
  type CodecStore,
  ENTRY,
  EVENT,
  failure,
  OWNER,
  plain,
  READS,
  RUN,
  SECRET,
  seed,
  TABLES,
} from "./codec-cases.js";
import { withCode } from "./retention-hold-cases.js";

type KeyedStore = CodecStore & { readonly dataKeys: TenantDataKeys };
const TENANT = OWNER.tenantId;

/** The in-memory key service, with its calls counted and the plaintext keys it was given kept by reference. */
export function countingKms(before: (call: "wrap" | "unwrap") => unknown = () => {}) {
  const inner = createMemoryHostKms("data-key-tests");
  const seen = { wraps: 0, unwraps: 0, given: [] as Uint8Array[], keys: [] as string[] };
  const kms: HostKms = {
    async wrapKey(dek) {
      seen.wraps += 1;
      seen.given.push(dek);
      seen.keys.push(Buffer.from(dek).toString("hex"));
      await before("wrap");
      return inner.wrapKey(dek);
    },
    async unwrapKey(wrapped) {
      seen.unwraps += 1;
      await before("unwrap");
      return inner.unwrapKey(wrapped);
    },
  };
  return { kms, seen };
}

const openKeyed = async ({ open }: CodecHarness, kms: HostKms = countingKms().kms, more: Partial<StoreEncryptionOptions> = {}) =>
  (await open({ kms, ...more } as StoreEncryptionOptions)) as KeyedStore;

const keyRows = ({ sql }: CodecHarness) => sql("SELECT * FROM {prism_data_keys} ORDER BY created_at, key_id");

/** Runs `reencrypt` to the end of a pass, `limit` rows at a time. */
async function reencryptAll(keys: TenantDataKeys, tenantId: string, limit?: number): Promise<ReencryptResult> {
  let total: ReencryptResult = { rewritten: 0, changed: 0, failed: [] };
  let cursor: string | undefined;
  do {
    const batch = await keys.reencrypt({ tenantId, limit, cursor });
    if (limit !== undefined) assert.ok(batch.rewritten <= limit);
    total = {
      rewritten: total.rewritten + batch.rewritten,
      changed: total.changed + batch.changed,
      failed: [...total.failed, ...batch.failed],
    };
    cursor = batch.nextCursor;
  } while (cursor !== undefined);
  return total;
}

/** The ids of the keys in every encrypted column. A content column that is not encrypted fails. */
async function keyIdsInUse({ sql }: CodecHarness): Promise<string[]> {
  const ids = new Set<string>();
  for (const table of TABLES) {
    for (const row of await sql(`SELECT * FROM {${table}}`)) {
      for (const column of CONTENT_COLUMNS[table]) {
        if (row[column] === null) continue;
        assert.ok(isContentEnvelope(row[column]), `${table}.${column} is encrypted`);
        ids.add(parseContentEnvelope(row[column])?.keyId as string);
      }
    }
  }
  return [...ids];
}

const entryOf = (id: string, tenantId: string | undefined, sessionId = `s-${id}`) => ({
  ...ENTRY,
  id,
  sessionId,
  metadata: tenantId === undefined ? {} : { tenantId },
});

export const DATA_KEY_CASES: readonly (readonly [name: string, run: (harness: CodecHarness) => Promise<void>])[] = [
  [
    "tenant_keys_are_distinct_and_wrapped",
    async (harness) => {
      const { kms, seen } = countingKms();
      const store = await openKeyed(harness, kms);
      const tenants = ["a", "b", undefined];
      // Many first writes at the same time share one new key per tenant.
      await Promise.all(tenants.flatMap((tenant) => [1, 2, 3, 4].map((n) => store.append(entryOf(`${tenant}-${n}`, tenant)))));
      const rows = await keyRows(harness);
      assert.deepEqual(rows.map((row) => row.tenant_id).sort(), ["a", "b", null].sort());
      assert.deepEqual([seen.wraps, seen.unwraps], [3, 3]);
      assert.equal(new Set(seen.keys).size, 3);
      const stored = JSON.stringify(rows);
      for (const [index, hex] of seen.keys.entries()) {
        assert.ok(!stored.includes(hex) && !stored.includes(Buffer.from(hex, "hex").toString("base64")), "no plaintext key is stored");
        assert.ok(
          seen.given[index]?.every((byte) => byte === 0),
          "the new key is overwritten once it is wrapped",
        );
      }
      for (const tenant of tenants) {
        const [row] = await harness.sql("SELECT message FROM {prism_session_entries} WHERE id = ?", [`${tenant}-1`]);
        const keyId = rows.find((key) => key.tenant_id === (tenant ?? null))?.key_id;
        assert.equal(parseContentEnvelope(String(row?.message))?.keyId, keyId);
        assert.equal((await store.list(`s-${tenant}-1`)).length, 1);
      }
      assert.deepEqual([seen.wraps, seen.unwraps], [3, 3], "a cached key needs no call");
      // Another process unwraps each key once.
      const other = countingKms();
      const reader = await openKeyed(harness, other.kms);
      await Promise.all([1, 2, 3, 4].map((n) => reader.list(`s-a-${n}`)));
      await reader.append(entryOf("a-5", "a"));
      assert.deepEqual([other.seen.wraps, other.seen.unwraps], [0, 1]);
    },
  ],
  [
    "two_processes_create_one_key",
    async (harness) => {
      // Both have wrapped a key of their own before either row is written.
      let waiting: (() => void)[] = [];
      const kms = () =>
        countingKms(async (call) => {
          if (call !== "wrap") return;
          await new Promise<void>((resolve) => {
            waiting.push(resolve);
            if (waiting.length < 2) return;
            for (const go of waiting) go();
            waiting = [];
          });
        }).kms;
      const [one, two] = [await openKeyed(harness, kms()), await openKeyed(harness, kms())];
      await Promise.all([one.append(entryOf("1", "a")), two.append(entryOf("2", "a"))]);
      assert.equal((await keyRows(harness)).length, 1);
      assert.equal((await one.list("s-2")).length, 1);
      assert.equal((await two.list("s-1")).length, 1);
    },
  ],
  [
    "a_first_key_does_not_come_back_after_a_destruction",
    async (harness) => {
      // Another process creates and destroys the tenant's key while this one waits for the key service.
      const other = await openKeyed(harness);
      const { kms } = countingKms(async (call) => {
        if (call !== "wrap") return;
        await other.append(entryOf("1", "a"));
        await other.dataKeys.destroyTenantKeys({ tenantId: "a" });
      });
      const store = await openKeyed(harness, kms);
      await assert.rejects(store.append(entryOf("2", "a")), failure("ERR_PRISM_PERSISTENCE_KEY_DESTROYED"));
      assert.equal((await keyRows(harness)).length, 1);
    },
  ],
  [
    "every_store_path_works_with_data_keys",
    async (harness) => {
      const store = await openKeyed(harness);
      await seed(store);
      await assertReadsBack(store);
      assert.equal((await keyIdsInUse(harness)).length, 1);
      await assertReadsBack((await harness.open({ codec: store.dataKeys.codec })) as CodecStore);
    },
  ],
  [
    "rotation_keeps_old_rows_readable_and_reencrypt_moves_them",
    async (harness) => {
      const store = await openKeyed(harness);
      await seed(store);
      await store.append(entryOf("other", "tenant-b"));
      const [otherKey] = (await keyRows(harness)).filter((row) => row.tenant_id === "tenant-b");
      const [first] = (await keyRows(harness)).filter((row) => row.tenant_id === TENANT);
      const rotated = await store.dataKeys.rotateTenantKey({ tenantId: TENANT });
      assert.equal(rotated.retiredKeyId, first?.key_id);
      assert.ok(Date.parse(rotated.cachedUntil) > Date.now());
      await assertReadsBack(store);
      await store.append(entryOf("new", TENANT));
      const [fresh] = await harness.sql("SELECT message FROM {prism_session_entries} WHERE id = 'new'");
      assert.equal(parseContentEnvelope(String(fresh?.message))?.keyId, rotated.keyId);
      const moved = await reencryptAll(store.dataKeys, TENANT, 2);
      assert.deepEqual(moved, { rewritten: TABLES.length, changed: 0, failed: [] });
      assert.deepEqual((await keyIdsInUse(harness)).sort(), [rotated.keyId, otherKey?.key_id].sort());
      assert.equal((await reencryptAll(store.dataKeys, TENANT)).rewritten, 0, "nothing is left to do");
      // The old key is not needed any more.
      await harness.sql("DELETE FROM {prism_data_keys} WHERE key_id = ?", [rotated.retiredKeyId]);
      await assertReadsBack(await openKeyed(harness));
      // Two rotations at the same time leave one active key, and each caller gets a key that exists.
      const twice = await Promise.all([1, 2].map(async () => (await openKeyed(harness)).dataKeys.rotateTenantKey({ tenantId: TENANT })));
      const active = (await keyRows(harness)).filter((row) => row.tenant_id === TENANT && row.retired_at === null);
      assert.equal(active.length, 1);
      const known = (await keyRows(harness)).map((row) => row.key_id);
      assert.ok(twice.every(({ keyId }) => known.includes(keyId)));
      await assert.rejects(store.dataKeys.reencrypt({ tenantId: TENANT, cursor: "nonsense" }), TypeError);
      await assert.rejects(store.dataKeys.reencrypt({ tenantId: TENANT, limit: 0 }), RangeError);
      await assert.rejects(store.dataKeys.rotateTenantKey({} as never), TypeError);
    },
  ],
  [
    "reencrypt_encrypts_rows_from_before_encryption",
    async (harness) => {
      const { sql, searchTable } = harness;
      for (const search of ["labels", "off"] as const) {
        const before = await harness.open();
        if (search === "labels") await seed(before);
        const id = `old-${search}`;
        await before.append({ ...entryOf(id, TENANT), label: undefined });
        if (search === "off") await before.append(entryOf("new-label", TENANT));
        await before.append(entryOf(`b-${search}`, "tenant-b"));
        // JSONB would round this number if it were parsed on the way. An encrypted text must keep its digits.
        const exact = { namespace: search, key: "number", version: 1, value: "text", ...OWNER };
        await before.checkpoints.saveCheckpoint(exact);
        await sql("UPDATE {prism_checkpoints} SET value = ? WHERE namespace = ?", ["12345678901234567890", search]);
        const store = await openKeyed(harness, undefined, { search });
        const result = await reencryptAll(store.dataKeys, TENANT, 3);
        assert.deepEqual([result.changed, result.failed], [0, []]);
        if (search === "labels") await assertReadsBack(store);
        for (const table of TABLES) {
          const rows = (await sql(`SELECT * FROM {${table}}`)).filter((row) => !String(row.id).startsWith("b-"));
          assert.ok(!JSON.stringify(rows).includes(SECRET), table);
        }
        const [checkpoint] = await sql("SELECT value FROM {prism_checkpoints} WHERE namespace = ?", [search]);
        const aad = {
          table: "prism_checkpoints",
          column: "value",
          rowId: checkpointResourceId(exact),
          tenantId: TENANT,
        } as const;
        assert.equal(await store.dataKeys.codec.decode(String(checkpoint?.value), aad), "12345678901234567890");
        const rows = await sql(`SELECT entry_id, label, summary, body FROM {${searchTable}} ORDER BY entry_id`);
        const labels = rows.filter((row) => !String(row.entry_id).startsWith("b-"));
        // In the second round "en" is encrypted already, so its label stays, and "new-label" loses its row.
        assert.deepEqual(
          labels.map((row) => [row.entry_id, row.label, row.summary, row.body]),
          [["en", ENTRY.label, "", ""]],
        );
        // The other tenant's row was not touched.
        const [other] = await sql("SELECT message FROM {prism_session_entries} WHERE id = ?", [`b-${search}`]);
        assert.ok(String(other?.message).includes(SECRET));
        assert.ok(rows.some((row) => row.entry_id === `b-${search}` && String(row.body).includes(SECRET)));
        // The session still deletes, with the search rows that are left.
        assert.equal(await store.deleteSession(`s-${id}`), true);
      }
    },
  ],
  [
    "reencrypt_keeps_a_change_made_at_the_same_time",
    async (harness) => {
      await (await harness.open()).appendRun(RUN);
      let change: (() => Promise<unknown>) | undefined;
      const { kms } = countingKms(async (call) => {
        if (call === "unwrap") await change?.();
      });
      const store = await openKeyed(harness, kms);
      change = async () => {
        change = undefined;
        await harness.sql("UPDATE {prism_runs} SET abort_reason = 'newer'");
      };
      assert.deepEqual(await reencryptAll(store.dataKeys, TENANT), { rewritten: 0, changed: 1, failed: [] });
      assert.equal((await store.queryRuns({ sessionId: "s" })).items[0]?.abortReason, "newer");
      assert.equal((await reencryptAll(store.dataKeys, TENANT)).rewritten, 1);
      assert.equal((await store.queryRuns({ sessionId: "s" })).items[0]?.abortReason, "newer");
    },
  ],
  [
    "reencrypt_reports_rows_it_cannot_read",
    async (harness) => {
      const store = await openKeyed(harness);
      for (const id of ["1", "2", "3"]) await store.append(entryOf(id, TENANT));
      await harness.sql(
        "UPDATE {prism_session_entries} SET message = (SELECT message FROM {prism_session_entries} WHERE id = '1') WHERE id = '2'",
      );
      const [cut] = await harness.sql("SELECT summary FROM {prism_session_entries} WHERE id = '3'");
      await harness.sql("UPDATE {prism_session_entries} SET summary = ? WHERE id = '3'", [String(cut?.summary).slice(0, -1)]);
      await store.dataKeys.rotateTenantKey({ tenantId: TENANT });
      const result = await reencryptAll(store.dataKeys, TENANT, 1);
      assert.equal(result.rewritten, 1);
      assert.deepEqual(
        result.failed,
        ["2", "3"].map((rowId) => ({ table: "prism_session_entries", rowId, code: "ERR_PRISM_PERSISTENCE_DECRYPT" })),
      );
    },
  ],
  [
    "destroyed_tenant_rows_fail_with_key_destroyed",
    async (harness) => {
      const store = await openKeyed(harness);
      await seed(store);
      await store.append(entryOf("other", "tenant-b"));
      await store.dataKeys.rotateTenantKey({ tenantId: TENANT });
      await store.append(entryOf("new", TENANT));
      const result = await store.dataKeys.destroyTenantKeys({ tenantId: TENANT });
      assert.equal(result.destroyed, 2, "the active and the retired key");
      assert.ok(Date.parse(result.cachedUntil) > Date.now());
      const destroyed = failure("ERR_PRISM_PERSISTENCE_KEY_DESTROYED");
      // This process forgot its cached keys at once.
      for (const table of TABLES) await assert.rejects(READS[table](store), destroyed, table);
      const reopened = await openKeyed(harness);
      for (const table of TABLES) await assert.rejects(READS[table](reopened), destroyed, table);
      for (const row of await keyRows(harness)) {
        assert.equal(row.wrapped_dek === null, row.tenant_id === TENANT);
        assert.equal(row.destroyed_at !== null, row.tenant_id === TENANT);
      }
      assert.equal((await store.list("s-other")).length, 1, "another tenant is not affected");
      // No new key appears by itself.
      await assert.rejects(store.append(entryOf("late", TENANT)), destroyed);
      await assert.rejects(async () => store.appendEvent(EVENT), destroyed);
      await assert.rejects(store.dataKeys.rotateTenantKey({ tenantId: TENANT }), destroyed);
      await assert.rejects(store.dataKeys.reencrypt({ tenantId: TENANT }), destroyed);
      assert.equal((await store.dataKeys.destroyTenantKeys({ tenantId: TENANT })).destroyed, 0);
      const { keyId } = await store.dataKeys.createTenantKey({ tenantId: TENANT });
      assert.deepEqual(await store.dataKeys.createTenantKey({ tenantId: TENANT }), { keyId }, "an active key is kept");
      await store.append(entryOf("late", TENANT));
      assert.equal((await store.list("s-late")).length, 1);
      await assert.rejects(store.list("s"), destroyed, "a new key does not bring old content back");
      assert.deepEqual(await reencryptAll(store.dataKeys, TENANT), { rewritten: 0, changed: 0, failed: [] });
      assert.equal((await store.dataKeys.destroyTenantKeys({ tenantId: TENANT })).destroyed, 1);
      // Rows without content are still there, and the session still deletes.
      assert.equal(await store.deleteSession("s", OWNER), true);
    },
  ],
  [
    "destroy_refused_under_hold",
    async (harness) => {
      const store = await openKeyed(harness);
      await seed(store);
      // A checkpoint whose id needs every kind of JSON escape.
      const odd = { namespace: 'a"\\/\n\u0001é\u007f', key: "k\t\u2028😀" };
      await store.checkpoints.saveCheckpoint({ ...odd, version: 1, value: 1, ...OWNER });
      const refused = withCode("ERR_PRISM_LIFECYCLE_HELD");
      const FOREIGN = { tenantId: "tenant-b" };
      const holds = [
        { tenantId: TENANT, resourceKind: "audit", resourceId: "x" },
        ...(
          [
            ["session", "s"],
            ["entry", "en"],
            ["run", "ru"],
            ["event", "ev"],
            ["tool_call", "tc"],
            ["feedback", "fb"],
            ["checkpoint", checkpointResourceId({ namespace: "ns", key: "k" })],
            ["checkpoint", checkpointResourceId(odd)],
          ] as const
        ).map(([resourceKind, resourceId]) => ({ ...FOREIGN, resourceKind, resourceId })),
      ] as const;
      for (const hold of holds) {
        const { id } = await store.lifecycle.putLegalHold({ ...hold, reason: "case" });
        await assert.rejects(store.dataKeys.destroyTenantKeys({ tenantId: TENANT }), refused, JSON.stringify(hold));
        await assertReadsBack(store);
        assert.equal(await store.lifecycle.releaseLegalHold({ id, tenantId: hold.tenantId }), true);
      }
      // A session of nobody that has one entry of the tenant.
      await store.append(entryOf("m1", "tenant-b", "mixed"));
      await store.append(entryOf("m2", TENANT, "mixed"));
      const mixed = await store.lifecycle.putLegalHold({ ...FOREIGN, resourceKind: "session", resourceId: "mixed", reason: "case" });
      await assert.rejects(store.dataKeys.destroyTenantKeys({ tenantId: TENANT }), refused);
      await assert.rejects(store.dataKeys.destroyTenantKeys({ tenantId: "tenant-b" }), refused);
      await harness.sql("UPDATE {prism_legal_holds} SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?", [mixed.id]);
      // A session where only a stored tool result is still of the tenant.
      await store.append(entryOf("r1", TENANT, "result"));
      await store.putToolResult({ ref: `prism-result:${"c".repeat(32)}`, sessionId: "result", toolCallId: "call", body: "1" });
      await store.append(entryOf("r2", "tenant-b", "result"));
      await harness.sql("DELETE FROM {prism_session_entries} WHERE id = 'r1'");
      const result = await store.lifecycle.putLegalHold({ ...FOREIGN, resourceKind: "session", resourceId: "result", reason: "case" });
      await assert.rejects(store.dataKeys.destroyTenantKeys({ tenantId: TENANT }), refused);
      await harness.sql("UPDATE {prism_legal_holds} SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?", [result.id]);
      // A hold that covers nothing of the tenant does not stop it.
      await store.append(entryOf("b1", "tenant-b"));
      await store.lifecycle.putLegalHold({ ...FOREIGN, resourceKind: "session", resourceId: "s-b1", reason: "case" });
      assert.equal((await store.dataKeys.destroyTenantKeys({ tenantId: TENANT })).destroyed, 1);
    },
  ],
  [
    "text_that_postgres_cannot_decode_blocks_no_tenant",
    async (harness) => {
      // A NUL and half a surrogate pair, alone, repeated, in a key, after a backslash, and as plain text.
      const metadata = {
        tenantId: "tenant-b",
        note: "a\u0000\u0000b\\\u0000\ud83dc\udc00",
        "k\u0000": 1,
        text: "\\u0000 \\\\ud83d",
      };
      const before = await harness.open();
      await before.append({ ...entryOf("odd", "tenant-b"), metadata });
      await before.append(entryOf("mine", TENANT));
      // A tenant whose name has the characters of an escape.
      await before.append(entryOf("name", "x\\u0000"));
      const store = await openKeyed(harness);
      for (const tenantId of [TENANT, "tenant-b", "x\\u0000"]) {
        assert.deepEqual(await reencryptAll(store.dataKeys, tenantId), { rewritten: 1, changed: 0, failed: [] }, tenantId);
      }
      assert.deepEqual((await store.list("s-odd"))[0]?.metadata, metadata);
      const hold = { resourceKind: "session", resourceId: "s-odd", reason: "case", tenantId: "legal" } as const;
      const { id } = await store.lifecycle.putLegalHold(hold);
      assert.equal((await store.dataKeys.destroyTenantKeys({ tenantId: TENANT })).destroyed, 1);
      await assert.rejects(store.dataKeys.destroyTenantKeys({ tenantId: "tenant-b" }), withCode("ERR_PRISM_LIFECYCLE_HELD"));
      await store.lifecycle.releaseLegalHold({ id, tenantId: "legal" });
      assert.equal((await store.dataKeys.destroyTenantKeys({ tenantId: "tenant-b" })).destroyed, 1);
    },
  ],
  [
    "destroy_refused_while_plaintext_rows_remain",
    async (harness) => {
      const before = await harness.open();
      await seed(before);
      const store = await openKeyed(harness);
      const refused = (error: unknown) => {
        failure("ERR_PRISM_PERSISTENCE_PLAINTEXT")(error);
        assert.match((error as Error).message, new RegExp(`^${TABLES.length} rows`));
        return true;
      };
      await assert.rejects(store.dataKeys.destroyTenantKeys({ tenantId: TENANT }), refused, "a tenant without a key");
      await store.append(entryOf("new", TENANT));
      await assert.rejects(store.dataKeys.destroyTenantKeys({ tenantId: TENANT }), refused);
      await reencryptAll(store.dataKeys, TENANT);
      // Text that only starts like an encrypted value is plaintext.
      await before.append({ ...entryOf("trick", TENANT), message: undefined, event: undefined, data: undefined, summary: "pe1:x" });
      await assert.rejects(store.dataKeys.destroyTenantKeys({ tenantId: TENANT }), failure("ERR_PRISM_PERSISTENCE_PLAINTEXT"));
      await reencryptAll(store.dataKeys, TENANT);
      assert.equal((await store.dataKeys.destroyTenantKeys({ tenantId: TENANT })).destroyed, 1);
    },
  ],
  [
    "kms_failure_fails_closed",
    async (harness) => {
      const inner = createMemoryHostKms("data-key-tests");
      let mode: "ok" | "reject" | "throw" | "hang" | "short" = "reject";
      const answer = (good: Promise<Uint8Array>): Promise<Uint8Array> => {
        good.catch(() => {});
        if (mode === "throw") throw new Error(SECRET);
        if (mode === "reject") return Promise.reject(new Error(SECRET));
        if (mode === "hang") return new Promise(() => {});
        return mode === "short" ? Promise.resolve(new Uint8Array(0)) : good;
      };
      const kms: HostKms = { wrapKey: (dek) => answer(inner.wrapKey(dek)), unwrapKey: (wrapped) => answer(inner.unwrapKey(wrapped)) };
      const store = await openKeyed(harness, kms, { kmsTimeoutMs: 30 });
      const refused = failure("ERR_PRISM_PERSISTENCE_KMS");
      for (mode of ["reject", "throw", "hang", "short"] as const) {
        await assert.rejects(store.append(ENTRY), refused, mode);
        await assert.rejects(async () => store.appendEvent(EVENT), refused, mode);
      }
      assert.deepEqual(await harness.sql("SELECT id FROM {prism_session_entries}"), []);
      assert.deepEqual(await keyRows(harness), []);
      mode = "ok";
      await store.append(ENTRY);
      store.dataKeys.evict();
      for (mode of ["reject", "throw", "hang", "short"] as const) await assert.rejects(store.list("s"), refused, mode);
      await assert.rejects(store.dataKeys.rotateTenantKey({ tenantId: TENANT }), refused);
      mode = "ok";
      assert.deepEqual(plain(await store.list("s")), [plain(ENTRY)], "the same store works again");
      // A key table that cannot be read is a failure of the key service too, not a value nobody can decrypt.
      store.dataKeys.evict();
      await harness.sql("ALTER TABLE {prism_data_keys} RENAME COLUMN key_id TO gone");
      await assert.rejects(store.list("s"), refused);
      await harness.sql("ALTER TABLE {prism_data_keys} RENAME COLUMN gone TO key_id");
      assert.equal((await store.list("s")).length, 1);
    },
  ],
  [
    "another_process_uses_a_destroyed_key_only_until_its_cache_ends",
    async (harness) => {
      const encryption = { cacheMs: 400, kmsTimeoutMs: 100 };
      const [one, two] = [await openKeyed(harness, undefined, encryption), await openKeyed(harness, undefined, encryption)];
      await one.append(ENTRY);
      assert.equal((await two.list("s")).length, 1);
      const { cachedUntil } = await one.dataKeys.destroyTenantKeys({ tenantId: TENANT });
      const destroyed = failure("ERR_PRISM_PERSISTENCE_KEY_DESTROYED");
      await assert.rejects(one.list("s"), destroyed);
      await new Promise((resolve) => setTimeout(resolve, Date.parse(cachedUntil) - Date.now()));
      await assert.rejects(two.list("s"), destroyed);
    },
  ],
];
