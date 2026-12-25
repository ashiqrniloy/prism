// Encryption at rest: one list of cases both SQL stores run (SQLite in codec.test.ts, Postgres live in
// store-postgres/src/__tests__/codec.integration.test.ts). Each case gets its own empty database.
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { AgentEventRecord, RunRecord, SessionEntry, ToolCallRecord } from "@arnilo/prism";
import { SessionNotFoundError, UnsupportedStoreCapabilityError } from "@arnilo/prism";
import {
  CONTENT_COLUMNS,
  type ContentAad,
  type ContentCodec,
  type ContentTable,
  contentAadText,
  formatContentEnvelope,
  isContentEnvelope,
  PersistenceEncryptionError,
  parseContentEnvelope,
  type RetentionArchive,
  type RetentionArchiveItem,
  readSessionArchive,
  type SqlAgentEventSource,
  type StoreEncryptionOptions,
  type TenantDataKeys,
} from "../index.js";
import { drain, TENANT, tailEvent, take } from "./event-source-cases.js";
import type { GovernedStore } from "./retention-hold-cases.js";

const KEY = Buffer.alloc(32, 7);

/** AES-256-GCM under one fixed key. Tests only. */
export function testCodec(before: (aad: ContentAad, call: "encode" | "decode") => unknown = () => {}): ContentCodec {
  return {
    async encode(value, aad) {
      await before(aad, "encode");
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", KEY, iv).setAAD(Buffer.from(contentAadText(aad)));
      const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return formatContentEnvelope({ keyId: "test-key", iv, tag: cipher.getAuthTag(), ciphertext });
    },
    async decode(value, aad) {
      await before(aad, "decode");
      const parts = parseContentEnvelope(value);
      assert.ok(parts);
      const decipher = createDecipheriv("aes-256-gcm", KEY, parts.iv).setAAD(Buffer.from(contentAadText(aad)));
      decipher.setAuthTag(parts.tag);
      return Buffer.concat([decipher.update(parts.ciphertext), decipher.final()]).toString("utf8");
    },
  };
}

export type CodecStore = GovernedStore & { readonly events: SqlAgentEventSource; readonly dataKeys?: TenantDataKeys; close(): unknown };

export interface CodecHarness {
  /** Another store on the case's own database. */
  open(encryption?: StoreEncryptionOptions, archives?: Record<string, RetentionArchive>): Promise<CodecStore>;
  /** Runs SQL on that database; `{table}` is qualified for the store and `?` is a parameter. */
  sql(text: string, params?: readonly unknown[]): Promise<Record<string, unknown>[]>;
  /** Every row of the full-text search table. */
  readonly searchTable: string;
}

export const OWNER = { tenantId: TENANT, userId: "user-a" } as const;
const AT = "2026-03-01T00:00:00.000Z";
export const SECRET = "CANARY";

export const failure = (code: string, row?: string) => (error: unknown) => {
  assert.ok(error instanceof PersistenceEncryptionError, String(error));
  assert.equal(error.code, code);
  assert.ok(!error.message.includes(SECRET), "no content in the message");
  if (row !== undefined) assert.ok(error.message.includes(row), error.message);
  return true;
};

export const ENTRY: SessionEntry = {
  id: "en",
  sessionId: "s",
  runId: "ru",
  timestamp: AT,
  kind: "label",
  message: { role: "user", content: [{ type: "text", text: `${SECRET} message` }] },
  event: { type: "run.started", sessionId: "s", runId: "ru", note: SECRET } as never,
  label: "release label",
  summary: `${SECRET} summary`,
  data: { note: `${SECRET} data` },
  metadata: { ...OWNER },
};
export const RUN: RunRecord = {
  id: "ru",
  sessionId: "s",
  status: "failed",
  startedAt: AT,
  provider: "mock",
  model: { provider: "mock", model: "m" },
  abortReason: `${SECRET} reason`,
  error: { message: `${SECRET} error` },
  metadata: { kind: "job" },
  ...OWNER,
};
export const EVENT: AgentEventRecord = {
  ...tailEvent("ev", "ru", { sessionId: "s", ...OWNER }),
  event: { type: "run.started", sessionId: "s", runId: "ru", note: SECRET } as never,
  metadata: { note: SECRET },
};
const TOOL: ToolCallRecord = {
  id: "tc",
  sessionId: "s",
  runId: "ru",
  toolCallId: "call",
  name: "bash",
  arguments: { command: SECRET },
  result: { content: [{ type: "text", text: SECRET }] } as never,
  progress: { text: SECRET } as never,
  progressMetadata: { note: SECRET },
  status: "finished",
  startedAt: AT,
  redacted: true,
  ...OWNER,
};
const EVALUATION = {
  id: "va",
  scorerId: "quality",
  sessionId: "s",
  runId: "ru",
  status: "scored",
  score: 0.5,
  sampled: true,
  createdAt: AT,
  reason: `${SECRET} judged`,
  metadata: { note: SECRET },
  ...OWNER,
} as const;
const FEEDBACK = { id: "fb", runId: "ru", rating: 1, tags: ["good"], comment: SECRET, metadata: { note: SECRET }, createdAt: AT, ...OWNER };
export const CHECKPOINT = { namespace: "ns", key: "k", version: 1, value: { note: SECRET }, metadata: { note: SECRET }, ...OWNER };

const RESULT = {
  ref: `prism-result:${"a".repeat(32)}`,
  sessionId: "s",
  toolCallId: "call",
  body: JSON.stringify({ content: SECRET }),
  ownership: OWNER,
};

/** One row in every table with encrypted columns. */
export async function seed(store: CodecStore): Promise<void> {
  await store.append(ENTRY);
  await store.appendRun(RUN);
  await store.appendEvent(EVENT);
  await store.appendToolCall(TOOL);
  await store.evaluations.append(EVALUATION);
  await store.feedback.append(FEEDBACK);
  await store.checkpoints.saveCheckpoint(CHECKPOINT);
  await store.putToolResult(RESULT);
}

export const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

/** Reads the seeded rows through every read path and checks that they are what was written. */
export async function assertReadsBack(store: CodecStore): Promise<void> {
  assert.deepEqual(plain(await store.get("en")), plain(ENTRY));
  assert.deepEqual(plain(await store.list("s")), [plain(ENTRY)]);
  assert.deepEqual(plain((await store.queryEntries({ sessionId: "s" })).items), [plain(ENTRY)]);
  for (const read of [{}, { limit: 1 }, { from: "compaction" as const }]) {
    assert.deepEqual(plain((await store.readBranchPath({ sessionId: "s", leafId: "en", ...read })).items), [plain(ENTRY)]);
  }
  assert.deepEqual(plain((await store.queryRuns({ sessionId: "s" })).items), [plain(RUN)]);
  const { sequence: _sequence, ...event } = plain((await store.queryEvents({ sessionId: "s" })).items[0]);
  assert.deepEqual(event, plain(EVENT));
  const page = await store.events.page({ ownership: OWNER, sessionId: "s", runId: "ru" });
  assert.deepEqual(plain(page.items[0]?.record.event), plain(EVENT.event));
  assert.deepEqual(page.items[0]?.record.metadata, EVENT.metadata);
  assert.deepEqual(plain((await store.queryToolCalls({ sessionId: "s" })).items), [plain(TOOL)]);
  assert.deepEqual(plain((await store.evaluations.query({ ...OWNER })).items), [plain(EVALUATION)]);
  const [feedback] = (await store.feedback.query({ ...OWNER })).items;
  assert.deepEqual([feedback?.comment, feedback?.metadata], [FEEDBACK.comment, FEEDBACK.metadata]);
  const loaded = await store.checkpoints.loadCheckpoint({ namespace: "ns", key: "k", ...OWNER });
  assert.deepEqual([loaded?.value, loaded?.metadata], [CHECKPOINT.value, CHECKPOINT.metadata]);
  assert.deepEqual((await store.checkpoints.listCheckpoints({ namespace: "ns" })).items, [loaded]);
  assert.equal(await store.readToolResult(RESULT), RESULT.body);
}

export const READS: Readonly<Record<ContentTable, (store: CodecStore) => Promise<unknown>>> = {
  prism_session_entries: (store) => store.list("s"),
  prism_runs: (store) => store.queryRuns({ sessionId: "s" }),
  prism_agent_events: (store) => store.queryEvents({ sessionId: "s" }),
  prism_tool_calls: (store) => store.queryToolCalls({ sessionId: "s" }),
  prism_evaluations: (store) => store.evaluations.query({ ...OWNER }),
  prism_run_feedback: (store) => store.feedback.query({ ...OWNER }),
  prism_checkpoints: (store) => store.checkpoints.loadCheckpoint({ namespace: "ns", key: "k", ...OWNER }),
  prism_tool_results: (store) => store.readToolResult(RESULT),
};
export const TABLES = Object.keys(CONTENT_COLUMNS) as ContentTable[];

export const CODEC_CASES: readonly (readonly [name: string, run: (harness: CodecHarness) => Promise<void>])[] = [
  [
    "codec_encodes_listed_columns_only",
    async ({ open, sql }) => {
      const store = await open({ codec: testCodec() });
      await seed(store);
      for (const table of TABLES) {
        const [row] = await sql(`SELECT * FROM {${table}}`);
        assert.ok(row, table);
        const encrypted = Object.keys(row).filter((column) => isContentEnvelope(row[column]));
        assert.deepEqual(encrypted.sort(), [...CONTENT_COLUMNS[table]].sort(), table);
        // The seeded content is nowhere else in the row.
        assert.ok(!JSON.stringify(row).includes(SECRET), table);
      }
      await assertReadsBack(store);
      // A finished run rewrites its encrypted columns.
      await store.appendRun({ ...RUN, status: "succeeded", abortReason: undefined, error: { message: "second" } });
      const [run] = (await store.queryRuns({ sessionId: "s" })).items;
      assert.deepEqual([run?.abortReason, run?.error], [undefined, { message: "second" }]);
    },
  ],
  [
    "append_many_encrypts_the_batch_and_reads_in_order",
    async ({ open, sql }) => {
      const store = await open({ codec: testCodec() });
      const batch = [0, 1, 2].map((index) => ({ ...ENTRY, id: `e${index}`, parentId: index === 0 ? undefined : `e${index - 1}` }));
      await store.appendMany(batch);
      assert.deepEqual(plain(await store.list("s")), plain(batch));
      const rows = await sql("SELECT message FROM {prism_session_entries}");
      assert.ok(rows.length === 3 && rows.every((row) => isContentEnvelope(row.message)));
    },
  ],
  [
    "moved_ciphertext_fails_aad",
    async ({ open, sql }) => {
      const store = await open({ codec: testCodec() });
      await seed(store);
      await store.append({ ...ENTRY, id: "en2", parentId: "en" });
      const list = () => store.list("s");
      const decrypt = (row: string) => failure("ERR_PRISM_PERSISTENCE_DECRYPT", row);
      const original = (await sql("SELECT * FROM {prism_session_entries} WHERE id = 'en'"))[0] as Record<string, string>;
      const set = (column: string, value: unknown) => sql(`UPDATE {prism_session_entries} SET ${column} = ? WHERE id = 'en'`, [value]);
      // From another row, another column, and with another tenant's stamp on the row.
      await sql(
        "UPDATE {prism_session_entries} SET message = (SELECT message FROM {prism_session_entries} WHERE id = 'en2') WHERE id = 'en'",
      );
      await assert.rejects(list(), decrypt("en"));
      await set("message", original.data);
      await assert.rejects(list(), decrypt("en"));
      await set("message", original.message);
      await set("metadata", JSON.stringify({ tenantId: "tenant-b" }));
      await assert.rejects(list(), decrypt("en"));
      await set("metadata", original.metadata);
      assert.equal((await list()).length, 2);
      // One changed character of the ciphertext.
      const parts = parseContentEnvelope(original.message as string);
      assert.ok(parts);
      const changed = Buffer.from(parts.ciphertext);
      changed[0] = (changed[0] as number) ^ 1;
      await set("message", formatContentEnvelope({ ...parts, ciphertext: changed }));
      await assert.rejects(list(), decrypt("en"));
      // From one table to another, and a tenant column changed.
      await sql("UPDATE {prism_runs} SET error = (SELECT arguments FROM {prism_tool_calls})");
      await assert.rejects(READS.prism_runs(store), decrypt("ru"));
      await sql("UPDATE {prism_tool_calls} SET tenant_id = 'tenant-b'");
      await assert.rejects(READS.prism_tool_calls(store), decrypt("tc"));
    },
  ],
  [
    "a_stored_tool_result_is_bound_to_its_session",
    async ({ open, sql }) => {
      const store = await open({ codec: testCodec() });
      await store.append(ENTRY);
      await store.append({ ...ENTRY, id: "en2", sessionId: "s2" });
      await store.putToolResult(RESULT);
      const other = { ...RESULT, sessionId: "s2", body: "other" };
      await store.putToolResult(other);
      assert.deepEqual([await store.readToolResult(RESULT), await store.readToolResult(other)], [RESULT.body, "other"]);
      await sql(
        "UPDATE {prism_tool_results} SET content = (SELECT content FROM {prism_tool_results} WHERE session_id = 's') WHERE session_id = 's2'",
      );
      await assert.rejects(store.readToolResult(other), failure("ERR_PRISM_PERSISTENCE_DECRYPT"));
    },
  ],
  [
    "a_session_that_changes_while_a_result_is_encrypted_refuses_it",
    async ({ open, sql }) => {
      const store = await open();
      let change: () => Promise<unknown> = async () => {};
      const slow = await open({ codec: testCodec((_aad, call) => (call === "encode" ? change() : undefined)) });
      for (const [sessionId, run] of [
        ["mixed", () => store.append({ ...ENTRY, id: "en2", sessionId: "mixed", metadata: { tenantId: "tenant-b" } })],
        ["deleted", () => store.deleteSession("deleted", OWNER)],
      ] as const) {
        await store.append({ ...ENTRY, id: `en-${sessionId}`, sessionId });
        change = run;
        await assert.rejects(slow.putToolResult({ ...RESULT, sessionId }), SessionNotFoundError, sessionId);
        assert.deepEqual(await sql("SELECT 1 FROM {prism_tool_results}"), [], sessionId);
      }
    },
  ],
  [
    "a_tool_result_ref_of_another_shape_is_refused",
    async ({ open, sql }) => {
      const store = await open();
      await store.append(ENTRY);
      // `<ref>:<session>` is the row id, so a free ref could name the row of another session.
      for (const ref of ["", "x", `${RESULT.ref}:s2`, RESULT.ref.toUpperCase(), `${RESULT.ref}\n`]) {
        await assert.rejects(store.putToolResult({ ...RESULT, ref }), TypeError);
        assert.equal(await store.readToolResult({ ...RESULT, ref }), undefined);
      }
      assert.deepEqual(await sql("SELECT 1 FROM {prism_tool_results}"), []);
    },
  ],
  [
    "damaged_ciphertext_is_never_content",
    async ({ open, sql }) => {
      const store = await open({ codec: testCodec() });
      await seed(store);
      const without = await open();
      for (const table of TABLES) {
        const name = `{${table}}`;
        // Postgres keeps an envelope of a checkpoint as a JSON string, and refuses any other text there.
        for (const column of CONTENT_COLUMNS[table]) {
          const [row] = await sql(`SELECT ${column} AS value FROM ${name}`);
          const value = String(row?.value);
          const update = (text: string) => sql(`UPDATE ${name} SET ${column} = ?`, [text]);
          const set = (next: string) => update(next).catch(() => update(JSON.stringify(next)));
          for (const damaged of [
            value.slice(0, -1),
            `${value.slice(0, -1)}*`,
            `${value}:x`,
            value.replace(/:.{16}:/, ":****************:"),
          ]) {
            await set(damaged);
            await assert.rejects(READS[table](store), failure("ERR_PRISM_PERSISTENCE_DECRYPT"), `${table}.${column}`);
            await assert.rejects(READS[table](without), failure("ERR_PRISM_PERSISTENCE_ENCRYPTED"), `${table}.${column}`);
          }
          // Cut so short that only JSON columns can tell it from text.
          if (!["summary", "abort_reason", "comment"].includes(column) && table !== "prism_checkpoints") {
            await set("pe1:test");
            await assert.rejects(READS[table](store), failure("ERR_PRISM_PERSISTENCE_DECRYPT"), `${table}.${column}`);
            await assert.rejects(READS[table](without), failure("ERR_PRISM_PERSISTENCE_ENCRYPTED"), `${table}.${column}`);
          }
          await set(value);
        }
        await READS[table](store);
      }
      // A store without a codec does not write what it could not read again.
      const [summary] = await sql("SELECT summary FROM {prism_session_entries}");
      const cut = String(summary?.summary).slice(0, -1);
      await assert.rejects(without.append({ ...ENTRY, id: "en2", summary: cut }), failure("ERR_PRISM_PERSISTENCE_ENCRYPTED", "en2"));
    },
  ],
  [
    "plaintext_rows_read_through_a_codec",
    async ({ open }) => {
      await seed(await open());
      const store = await open({ codec: testCodec(() => assert.fail("a plaintext row needs no key")), search: "labels" });
      await assertReadsBack(store);
      // A checkpoint value of every JSON type, plaintext and then encrypted.
      const before = await open();
      const after = await open({ codec: testCodec() });
      for (const [index, value] of ["text", 7, null, false, ["a"], { a: { b: null } }].entries()) {
        const at = { namespace: "types", key: String(index), version: 1 };
        for (const writer of [before, after]) {
          const saved = await writer.checkpoints.saveCheckpoint({ ...at, version: writer === before ? 1 : 2, value });
          assert.deepEqual(saved.value, value);
          assert.deepEqual((await after.checkpoints.loadCheckpoint(at))?.value, value);
        }
      }
    },
  ],
  [
    "encoded_row_without_codec_fails_closed",
    async ({ open }) => {
      await seed(await open({ codec: testCodec() }));
      const store = await open();
      const refused = failure("ERR_PRISM_PERSISTENCE_ENCRYPTED");
      for (const table of TABLES) await assert.rejects(READS[table](store), refused, table);
      for (const read of [{}, { limit: 1 }, { from: "compaction" as const }]) {
        await assert.rejects(store.readBranchPath({ sessionId: "s", leafId: "en", ...read }), refused);
      }
      await assert.rejects(store.get("en"), refused);
      await assert.rejects(store.queryEntries({ sessionId: "s" }), refused);
      // A hit shows the stored summary.
      await assert.rejects(store.searchSessions({ ...OWNER }), refused);
      await assert.rejects(store.searchSessions({ label: "release" }), refused);
      await assert.rejects(store.checkpoints.listCheckpoints(), refused);
      await assert.rejects(store.events.page({ ownership: OWNER, sessionId: "s", runId: "ru" }), refused);
      // Reads of no content still work, and so does a delete.
      assert.equal((await store.listSessions({ ...OWNER })).items.length, 1);
      assert.equal(await store.checkpoints.deleteCheckpoint({ namespace: "ns", key: "k", ...OWNER }), true);
      assert.equal(await store.deleteSession("s", OWNER), true);
    },
  ],
  [
    "an_unencrypted_store_refuses_content_that_looks_encrypted",
    async ({ open }) => {
      // A caller's text must not make a row, or the page it is on, unreadable.
      const store = await open();
      const envelope = formatContentEnvelope({
        keyId: "k",
        iv: new Uint8Array(12),
        tag: new Uint8Array(16),
        ciphertext: new Uint8Array(3),
      });
      const refused = failure("ERR_PRISM_PERSISTENCE_ENCRYPTED");
      await assert.rejects(store.append({ ...ENTRY, summary: envelope }), refused);
      await assert.rejects(store.appendMany([{ ...ENTRY, summary: envelope }]), refused);
      await assert.rejects(async () => store.appendRun({ ...RUN, abortReason: envelope }), refused);
      await store.append({ ...ENTRY, summary: `pe1:${SECRET}`, message: { role: "user", content: [{ type: "text", text: envelope }] } });
      await store.appendRun(RUN);
      await assert.rejects(store.feedback.append({ ...FEEDBACK, comment: envelope }), refused);
      assert.equal((await store.list("s"))[0]?.summary, `pe1:${SECRET}`);
      // An encrypted store takes the same text: it decrypts once.
      const encrypted = await open({ codec: testCodec() });
      await encrypted.append({ ...ENTRY, id: "en2", summary: envelope });
      assert.equal((await encrypted.get("en2"))?.summary, envelope);
      await encrypted.checkpoints.saveCheckpoint({ namespace: "ns", key: "k", version: 1, value: envelope });
      assert.equal((await encrypted.checkpoints.loadCheckpoint({ namespace: "ns", key: "k" }))?.value, envelope);
    },
  ],
  [
    "a_failing_codec_writes_nothing",
    async ({ open, sql }) => {
      const answers: readonly (readonly [string, ContentCodec["encode"]])[] = [
        ["ERR_PRISM_PERSISTENCE_ENCRYPT", async () => Promise.reject(new Error(`${SECRET} key`))],
        ["ERR_PRISM_PERSISTENCE_ENCRYPT", async (value) => value],
        [
          "ERR_PRISM_PERSISTENCE_KMS",
          async () => Promise.reject(new PersistenceEncryptionError("no key service", "ERR_PRISM_PERSISTENCE_KMS")),
        ],
      ];
      for (const [code, encode] of answers) {
        const store = await open({ codec: { ...testCodec(), encode } });
        const refused = failure(code);
        await assert.rejects(store.append(ENTRY), refused);
        await assert.rejects(store.appendMany([ENTRY]), refused);
        await assert.rejects(async () => store.appendRun(RUN), refused);
        await assert.rejects(async () => store.appendEvent(EVENT), refused);
        await assert.rejects(async () => store.appendToolCall(TOOL), refused);
        await assert.rejects(async () => store.evaluations.append(EVALUATION), refused);
        await assert.rejects(store.checkpoints.saveCheckpoint(CHECKPOINT), refused);
      }
      for (const table of TABLES) assert.deepEqual(await sql(`SELECT 1 FROM {${table}}`), [], table);
      // An abort while the entry is encrypted stops the write.
      const abort = new AbortController();
      const slow = await open({ codec: testCodec(() => abort.abort(new Error("stopped"))) });
      await assert.rejects(slow.append(ENTRY, { signal: abort.signal }), /stopped/);
      assert.deepEqual(await sql("SELECT 1 FROM {prism_session_entries}"), []);
    },
  ],
  [
    "an_encrypted_run_keeps_its_tenant",
    async ({ open }) => {
      const store = await open({ codec: testCodec() });
      await store.appendRun(RUN);
      for (const tenantId of ["tenant-b", undefined]) {
        await assert.rejects(async () => store.appendRun({ ...RUN, tenantId }), failure("ERR_PRISM_PERSISTENCE_TENANT", "ru"));
      }
      assert.deepEqual(plain((await store.queryRuns({ sessionId: "s" })).items), [plain(RUN)]);
    },
  ],
  [
    "a_checkpoint_needs_its_key_only_to_read_its_value",
    async ({ open }) => {
      const writer = await open({ codec: testCodec() });
      await writer.checkpoints.saveCheckpoint(CHECKPOINT);
      const store = await open({
        codec: testCodec((_aad, call) => {
          if (call === "decode") throw new PersistenceEncryptionError("destroyed", "ERR_PRISM_PERSISTENCE_KEY_DESTROYED");
        }),
      });
      const at = { namespace: "ns", key: "k" };
      await assert.rejects(store.checkpoints.loadCheckpoint({ ...at, ...OWNER }), failure("ERR_PRISM_PERSISTENCE_KEY_DESTROYED"));
      // Another owner gets a miss, not the state of this owner's key.
      assert.equal(await store.checkpoints.loadCheckpoint({ ...at, tenantId: "tenant-b" }), null);
      await assert.rejects(store.checkpoints.saveCheckpoint(CHECKPOINT), { code: "ERR_PRISM_CHECKPOINT_CONFLICT" });
      assert.equal(await store.checkpoints.deleteCheckpoint({ ...at, ...OWNER }), true);
    },
  ],
  [
    "search_off_with_codec_is_unsupported",
    async ({ open, sql, searchTable }) => {
      const store = await open({ codec: testCodec() });
      await seed(store);
      await store.appendMany([{ ...ENTRY, id: "en2", parentId: "en" }]);
      assert.equal(store.searchSessions, undefined);
      assert.deepEqual(await sql(`SELECT * FROM {${searchTable}}`), []);
    },
  ],
  [
    "search_labels_matches_labels_only",
    async ({ open, sql, searchTable }) => {
      // One session from before encryption: its search row still has the message and the summary.
      await (await open()).append({ ...ENTRY, id: "old", sessionId: "old", label: "archived label" });
      const store = await open({ codec: testCodec(), search: "labels" });
      await store.append(ENTRY);
      await store.appendMany([
        { ...ENTRY, id: "en2", parentId: "en", label: undefined },
        { ...ENTRY, id: "en3", parentId: "en2", label: "another label" },
      ]);
      const rows = await sql(`SELECT entry_id, label, summary, body FROM {${searchTable}} WHERE session_id = 's' ORDER BY entry_id`);
      assert.deepEqual(
        rows.map((row) => [row.entry_id, row.label, row.summary, row.body]),
        [
          ["en", "release label", "", ""],
          ["en3", "another label", "", ""],
        ],
      );
      const search = store.searchSessions;
      for (const query of [SECRET, "summary", "message"]) assert.deepEqual((await search({ query })).items, [], query);
      const [hit] = (await search({ query: "release" })).items;
      assert.equal(hit?.entryId, "en");
      assert.equal(hit.metadata?.search, "labels", "a hit says what was searched");
      const every = [
        ...(await search({ query: "label" })).items,
        ...(await search({})).items,
        ...(await search({ label: "archived" })).items,
      ];
      assert.equal(every.length, 5);
      for (const item of every) {
        assert.equal(item.summary, undefined);
        assert.ok(!/pe1:|CANARY/.test(JSON.stringify(item)), JSON.stringify(item));
      }
      await assert.rejects(search({ summary: "anything" }), UnsupportedStoreCapabilityError);
    },
  ],
  [
    "event_size_limit_applies_to_the_plaintext",
    async ({ open }) => {
      // The envelope is a third longer than the event, so a limit on the stored text would refuse it.
      const event = { ...EVENT, event: { ...EVENT.event, note: "x".repeat(60_000) } as never };
      const store = await open({ codec: testCodec() });
      const appended = await store.events.append(event);
      const page = await store.events.page({ ownership: OWNER, sessionId: "s", runId: "ru" });
      assert.deepEqual(plain(page.items[0]?.record), plain(appended));
      assert.deepEqual(plain(await store.events.append(event)), plain(appended), "a replay answers the stored event");
    },
  ],
  [
    "encryption_errors_reach_event_readers",
    async ({ open, sql }) => {
      const writer = await open({ codec: testCodec() });
      const append = (id: string) => writer.events.append(tailEvent(id, "a"));
      for (const id of ["1", "2", "3"]) await append(id);
      const first = await take(writer.events.tail({ tenantId: TENANT }), 1);
      const page = await writer.events.page({ ownership: { tenantId: TENANT }, sessionId: "session-a", runId: "a", limit: 1 });
      await sql("UPDATE {prism_agent_events} SET event = (SELECT event FROM {prism_agent_events} WHERE id = '1') WHERE id = '3'");
      const read = { ownership: { tenantId: TENANT }, sessionId: "session-a", runId: "a" };
      const plainStore = await open();
      for (const [store, code, readable] of [
        [writer, "ERR_PRISM_PERSISTENCE_DECRYPT", ["1", "2"]],
        [plainStore, "ERR_PRISM_PERSISTENCE_ENCRYPTED", []],
      ] as const) {
        const refused = failure(code);
        await assert.rejects(store.events.page(read), refused);
        await assert.rejects(take(store.events.subscribe(read), 9), refused);
        // The replay of an appended event compares it with the stored one.
        await assert.rejects(store.events.append(tailEvent("3", "a", { metadata: { again: true } })), refused);
        // A tail gives the events before the unreadable one, then ends.
        const seen: string[] = [];
        await assert.rejects(async () => {
          for await (const item of store.events.tail({ tenantId: TENANT })) seen.push(item.record.id);
        }, refused);
        assert.deepEqual(seen, readable);
      }
      assert.equal(first[0]?.record.id, "1");
      // The row behind a cursor is read again, so it must decrypt too.
      await sql("UPDATE {prism_agent_events} SET event = (SELECT event FROM {prism_agent_events} WHERE id = '2') WHERE id = '1'");
      await assert.rejects(writer.events.page({ ...read, after: page.nextCursor }), failure("ERR_PRISM_PERSISTENCE_DECRYPT", "1"));
    },
  ],
  [
    "event_readers_wait_for_a_failing_key_service",
    async ({ open }) => {
      const writer = await open({ codec: testCodec() });
      for (const id of ["1", "2", "3"]) await writer.events.append(tailEvent(id, "a"));
      let failures = 0;
      const store = await open({
        codec: testCodec((aad, call) => {
          if (call !== "decode" || aad.rowId === "1" || failures >= 2) return;
          failures += 1;
          throw new PersistenceEncryptionError("no key service", "ERR_PRISM_PERSISTENCE_KMS");
        }),
      });
      const ids = (items: Awaited<ReturnType<typeof take>>) => items.map((item) => item.record.id);
      assert.deepEqual(ids(await take(store.events.tail({ tenantId: TENANT }), 3)), ["1", "2", "3"]);
      assert.equal(failures, 2);
      failures = 0;
      const read = { ownership: { tenantId: TENANT }, sessionId: "session-a", runId: "a" };
      assert.deepEqual(ids(await take(store.events.subscribe(read), 3)), ["1", "2", "3"]);
      assert.equal(failures, 2);
      assert.equal((await drain(writer.events)).length, 3);
    },
  ],
  [
    "an_archive_of_an_encrypted_store_needs_its_codec",
    async ({ open }) => {
      const items: RetentionArchiveItem[] = [];
      const vault: RetentionArchive = {
        async write(item) {
          items.push(item);
          return { ref: "r", sha256: item.sha256 };
        },
      };
      const store = await open(
        { codec: testCodec((_aad, call) => assert.equal(call, "encode", "the archive copies the stored values")) },
        { vault },
      );
      await seed(store);
      await store.appendUsage({ id: "us", sessionId: "s", scope: "provider_turn", usage: { inputTokens: 1 }, recordedAt: AT, ...OWNER });
      await store.lifecycle.applyRetention({
        ...OWNER,
        policy: { id: "p", createdAt: AT, maxAgeDays: 0, archiveStore: "vault" },
        candidates: ["s"],
      });
      const [item] = items;
      assert.ok(item);
      const text = Buffer.from(item.bytes).toString("utf8");
      assert.ok(!text.includes(SECRET) && text.includes("pe1:test-key:"));
      await assert.rejects(readSessionArchive(item.bytes), failure("ERR_PRISM_PERSISTENCE_ENCRYPTED"));
      const read = await readSessionArchive(item.bytes, { codec: testCodec() });
      assert.deepEqual(plain(read.entries), [plain(ENTRY)]);
      assert.equal(read.ledger.runs[0]?.abort_reason, RUN.abortReason);
      assert.deepEqual(JSON.parse(String(read.ledger.toolCalls[0]?.arguments)), TOOL.arguments);
      assert.equal(read.ledger.feedback[0]?.comment, FEEDBACK.comment);
      assert.equal(read.ledger.toolResults[0]?.content, RESULT.body);
    },
  ],
];
