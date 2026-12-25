import type { CheckpointQuery, CheckpointRecord, CheckpointStore } from "@arnilo/prism-extensions/workflows";
import {
  assertCheckpointInput,
  decodeCheckpointCursor,
  encodeCheckpointJson,
  staleCheckpoint,
  staleCheckpointExpected,
  staleCheckpointFence,
} from "./checkpoint.js";
import { type ContentCodec, decodeRow, encodeRow, hasEnvelopeHead, plainRow } from "./codec.js";
import { sqlParams } from "./dialect.js";
import type { StoreDriver } from "./driver.js";
import { checkpointResourceId, heldError, heldSql, notHeldSql } from "./holds.js";
import { DEFAULT_LIFECYCLE_PAGE_SIZE, DEFAULT_MAX_STORE_PAGE_SIZE } from "./lifecycle.js";
import { ownershipScopeMatches } from "./ownership.js";
import { timestampDecoder } from "./timestamps.js";
import { throwIfAborted } from "./util.js";

/** Options of {@link createSqlCheckpointStore}. */
export interface SqlCheckpointStoreOptions {
  /** The checkpoints table name, already qualified (Postgres) and taken from the store's constants. */
  readonly table: string;
  /** The largest `listCheckpoints` page (default 500); a larger `limit` is clamped to it. */
  readonly maxQueryLimit?: number;
  /** Awaited before every statement: a standalone store's table setup. A migrated database passes none. */
  readonly ready?: () => Promise<void>;
  /**
   * The legal-hold relation `deleteCheckpoint` checks. Only a store over a migrated database has one; without it a
   * delete checks no hold.
   */
  readonly holds?: string;
  /** Encrypts `value` and `metadata`. A save only encrypts and an owner's read decrypts; a delete or a refused save needs no key. */
  readonly codec?: ContentCodec;
  /** Runs first in the delete's transaction, so a concurrent `putLegalHold` waits. SQLite passes none. */
  lockHolds?(tx: StoreDriver): Promise<void>;
}

/**
 * Plan 261 Task 16: the checkpoint store both SQL stores run, over their {@link StoreDriver}. A save is a
 * read, the version/fence/ownership checks, then one conditional upsert that repeats the checks in SQL, so a
 * concurrent writer that won between the two loses the upsert and the caller gets a stale-checkpoint error.
 * A foreign-owned record is a miss on load and delete and a CAS conflict on save (plan 080 Task 3).
 */
export function createSqlCheckpointStore(driver: StoreDriver, options: SqlCheckpointStoreOptions): CheckpointStore {
  const { dialect } = driver;
  const { table, codec } = options;
  const maxQueryLimit = options.maxQueryLimit ?? DEFAULT_MAX_STORE_PAGE_SIZE;
  const ready = options.ready ?? (() => Promise.resolve());
  const decodeTime = timestampDecoder(dialect);
  // SQLite keeps JSON as text; `pg` parses `jsonb` itself (a JSON string value arrives as a JS string).
  const decodeJson = dialect.name === "sqlite" ? (value: unknown) => JSON.parse(String(value)) : (value: unknown) => value;
  const p = (index: number) => (dialect.name === "sqlite" ? `?${index}` : `$${index}`);
  const json = (index: number) => (dialect.name === "sqlite" ? p(index) : `${p(index)}::jsonb`);
  const time = (index: number) => (dialect.name === "sqlite" ? p(index) : `${p(index)}::timestamptz`);
  const expected = dialect.name === "sqlite" ? p(13) : `${p(13)}::bigint`;
  const byKey = `FROM ${table} WHERE namespace = ${p(1)} AND key = ${p(2)}`;
  const select = `SELECT * ${byKey}`;
  const upsert = `
INSERT INTO ${table} AS current_checkpoint (
  namespace, key, version, fencing_token, category, tenant_id, account_id, user_id,
  value, metadata, created_at, updated_at
) VALUES (${[1, 2, 3, 4, 5, 6, 7, 8].map(p).join(", ")}, ${json(9)}, ${json(10)}, ${time(11)}, ${time(12)})
ON CONFLICT(namespace, key) DO UPDATE SET
  version = excluded.version, fencing_token = excluded.fencing_token, category = excluded.category,
  tenant_id = excluded.tenant_id, account_id = excluded.account_id, user_id = excluded.user_id,
  value = excluded.value, metadata = excluded.metadata, updated_at = excluded.updated_at
WHERE current_checkpoint.version < excluded.version
  AND (${expected} IS NULL OR current_checkpoint.version = ${p(13)})
  AND (current_checkpoint.fencing_token IS NULL OR excluded.fencing_token >= current_checkpoint.fencing_token)
RETURNING *`;

  type Row = Record<string, unknown>;
  /** The record without its content. */
  const toHeader = (row: Row): Omit<CheckpointRecord, "value" | "metadata"> => ({
    namespace: String(row.namespace),
    key: String(row.key),
    version: Number(row.version),
    ...(row.fencing_token == null ? {} : { fencingToken: Number(row.fencing_token) }),
    ...(row.category == null ? {} : { category: String(row.category) }),
    ...(row.tenant_id == null ? {} : { tenantId: String(row.tenant_id) }),
    ...(row.account_id == null ? {} : { accountId: String(row.account_id) }),
    ...(row.user_id == null ? {} : { userId: String(row.user_id) }),
    createdAt: decodeTime(row.created_at),
    updatedAt: decodeTime(row.updated_at),
  });
  const toRecord = (row: Row, parse: (value: unknown) => unknown = decodeJson): CheckpointRecord => ({
    ...toHeader(row),
    value: parse(row.value),
    ...(row.metadata == null ? {} : { metadata: parse(row.metadata) as Record<string, unknown> }),
  });
  const parseText = (value: unknown) => JSON.parse(String(value));
  // `jsonb` holds an envelope as a JSON string. Any other value it holds becomes its JSON text again, as in SQLite, so a
  // decrypted value and a plaintext one are read the same way.
  const toText = (value: unknown) => (value == null || hasEnvelopeHead(value) ? value : JSON.stringify(value));
  const contentText = (row: Row): Row =>
    dialect.name === "sqlite" ? row : { ...row, value: toText(row.value) ?? "null", metadata: toText(row.metadata) };
  const readRecord = (row: Row): CheckpointRecord | Promise<CheckpointRecord> =>
    codec
      ? decodeRow(codec, "prism_checkpoints", contentText(row)).then((decoded) => toRecord(decoded, parseText))
      : toRecord(plainRow("prism_checkpoints", row));
  const load = async (namespace: string, key: string): Promise<Row | undefined> => {
    await ready();
    return driver.get(select, [namespace, key]);
  };

  interface CheckpointContent {
    readonly value: string;
    readonly metadata: string | null;
  }

  /** `value` and `metadata` as the JSON text the upsert binds. */
  function storedContent(input: Parameters<CheckpointStore["saveCheckpoint"]>[0], text: CheckpointContent) {
    const identity = { namespace: input.namespace, key: input.key };
    if (!codec) {
      // In `jsonb`, a string that looks like an envelope could not be told from one.
      if (dialect.name === "postgres") plainRow("prism_checkpoints", { ...identity, value: input.value });
      return text;
    }
    const bound = (envelope: string) => (dialect.name === "sqlite" ? envelope : JSON.stringify(envelope));
    return encodeRow(codec, "prism_checkpoints", { ...identity, tenant_id: input.tenantId ?? null, ...text }).then(
      ({ value, metadata }): CheckpointContent => ({ value: bound(value), metadata: metadata === null ? null : bound(metadata) }),
    );
  }

  return {
    async saveCheckpoint(input) {
      throwIfAborted(input.signal);
      assertCheckpointInput(input);
      const previousRow = await load(input.namespace, input.key);
      const previous = previousRow && toHeader(previousRow);
      // A foreign-owned record reads as a CAS miss, never an ownership-shaped error
      // (plan 080 Task 3: no cross-tenant existence leak).
      if (previous && !ownershipScopeMatches(input, previous)) {
        throw staleCheckpointExpected(input.expectedVersion ?? 0, previous.version);
      }
      if (input.expectedVersion !== undefined && input.expectedVersion !== (previous?.version ?? 0))
        throw staleCheckpointExpected(input.expectedVersion, previous?.version ?? 0);
      if (previous && input.version <= previous.version) throw staleCheckpoint(input.version, previous.version);
      if (previous?.fencingToken !== undefined && (input.fencingToken === undefined || input.fencingToken < previous.fencingToken))
        throw staleCheckpointFence(input.fencingToken, previous.fencingToken);
      const text: CheckpointContent = {
        value: encodeCheckpointJson(input.value, "Checkpoint value"),
        metadata: input.metadata === undefined ? null : encodeCheckpointJson(input.metadata, "Checkpoint metadata"),
      };
      const encoding = storedContent(input, text);
      const content = encoding instanceof Promise ? await encoding : encoding;
      const now = new Date().toISOString();
      const row = await driver.get(upsert, [
        input.namespace,
        input.key,
        input.version,
        input.fencingToken ?? null,
        input.category ?? null,
        input.tenantId ?? null,
        input.accountId ?? null,
        input.userId ?? null,
        content.value,
        content.metadata,
        previous?.createdAt ?? now,
        now,
        input.expectedVersion ?? null,
      ]);
      if (!row) throw staleCheckpoint(input.version, previous?.version);
      // The save is committed, so a codec must not get the chance to fail it by decrypting it again.
      return codec ? toRecord({ ...row, ...text }, parseText) : toRecord(row);
    },

    async loadCheckpoint(input) {
      throwIfAborted(input.signal);
      const row = await load(input.namespace, input.key);
      return row && ownershipScopeMatches(input, toHeader(row)) ? readRecord(row) : null;
    },

    async listCheckpoints(query: CheckpointQuery = {}) {
      throwIfAborted(query.signal);
      await ready();
      const params = sqlParams(dialect);
      const clauses: string[] = [];
      if (query.namespace !== undefined) clauses.push(`namespace = ${params.bind(query.namespace)}`);
      if (query.keyPrefix !== undefined) {
        const low = params.bind(query.keyPrefix);
        const high = params.bind(`${query.keyPrefix}￿`);
        // Postgres: `COLLATE "C"` is load-bearing. The high sentinel only sorts last by code point, and a locale
        // collation (en_US.utf8, the default in the CI image) treats U+FFFF as ignorable, so `key < prefix +
        // U+FFFF` is false and the page comes back empty. SQLite's default collation is already binary.
        clauses.push(
          dialect.name === "sqlite"
            ? `key >= ${low} AND key < ${high}`
            : `key COLLATE "C" >= ${low} COLLATE "C" AND key COLLATE "C" < ${high} COLLATE "C"`,
        );
      }
      if (query.tenantId !== undefined) clauses.push(`tenant_id = ${params.bind(query.tenantId)}`);
      if (query.accountId !== undefined) clauses.push(`account_id = ${params.bind(query.accountId)}`);
      if (query.userId !== undefined) clauses.push(`user_id = ${params.bind(query.userId)}`);
      const categories = query.category === undefined ? [] : Array.isArray(query.category) ? query.category : [query.category];
      if (categories.length) clauses.push(`category IN (${categories.map((category) => params.bind(category)).join(", ")})`);
      const offset = decodeCheckpointCursor(query.cursor);
      const limit = Math.min(Math.max(1, query.limit ?? DEFAULT_LIFECYCLE_PAGE_SIZE), maxQueryLimit);
      const rows = await driver.all(
        `SELECT * FROM ${table} ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY updated_at DESC, key ASC ${dialect.limitOffset(params, limit + 1, offset)}`,
        params.values,
      );
      const items: CheckpointRecord[] = [];
      for (const row of rows.slice(0, limit)) {
        const record = readRecord(row);
        items.push(record instanceof Promise ? await record : record);
      }
      return {
        items,
        ...(rows.length > limit ? { nextCursor: String(offset + limit) } : {}),
      };
    },

    async deleteCheckpoint(input) {
      throwIfAborted(input.signal);
      const row = await load(input.namespace, input.key);
      if (!row || !ownershipScopeMatches(input, toHeader(row))) return false;
      const { holds, lockHolds } = options;
      const params = [input.namespace, input.key];
      if (holds === undefined) return (await driver.run(`DELETE ${byKey}`, params)).changes > 0;
      const resourceId = checkpointResourceId(input);
      const checkpoint = [["checkpoint", p(3)]] as const;
      const remove = async (target: StoreDriver): Promise<boolean> => {
        const deleted = await target.run(`DELETE ${byKey} AND ${notHeldSql(dialect, holds, checkpoint)}`, [...params, resourceId]);
        if (deleted.changes > 0) return true;
        if (await target.get(`SELECT 1 ${byKey} AND ${heldSql(dialect, holds, checkpoint)}`, [...params, resourceId])) {
          throw heldError("checkpoint", resourceId);
        }
        return false;
      };
      if (!lockHolds) return remove(driver);
      return driver.transaction(async (tx) => {
        await lockHolds(tx);
        return remove(tx);
      });
    },
  };
}
