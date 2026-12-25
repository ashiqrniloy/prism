/**
 * One data key per tenant for {@link ContentCodec}: AES-256-GCM keys that the host's key service wraps, kept in
 * `prism_data_keys`. A key is unwrapped in memory only, for a limited time ({@link DataKeyCache}).
 */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import {
  type ContentCodec,
  type ContentTable,
  contentAadText,
  type DataKeyOptions,
  formatContentEnvelope,
  PersistenceEncryptionError,
  parseContentEnvelope,
} from "./codec.js";
import { DataKeyCache, type WrappedDataKey } from "./data-key-cache.js";
import { sqlParams } from "./dialect.js";
import type { StoreDriver } from "./driver.js";
import { heldError, heldTenantSql } from "./holds.js";
import type { BoundSql, StoreTables } from "./query-builders.js";
import { countUnprotectedRows, reencryptTenant } from "./reencrypt.js";

const DEK_BYTES = 32;
const IV_BYTES = 12;

/** A tenant whose keys a call works on. `""` names the rows without a tenant; it is never the default. */
export interface TenantKeyInput {
  readonly tenantId: string;
}

export interface TenantKeyRotation {
  /** The key that encrypts from now on. */
  readonly keyId: string;
  /** The key it replaced, kept to decrypt older values. Absent when the tenant had none. */
  readonly retiredKeyId?: string;
  /** Until then (UTC), another process can still encrypt with the key it replaced. */
  readonly cachedUntil: string;
}

export interface TenantKeyDestruction {
  /** How many keys were destroyed by this call. */
  readonly destroyed: number;
  /** Until then (UTC), another process can still decrypt from its cache. This process stopped already. */
  readonly cachedUntil: string;
}

export interface ReencryptInput extends TenantKeyInput {
  /** Most rows this call rewrites. Default {@link DEFAULT_REENCRYPT_LIMIT}. */
  readonly limit?: number;
  /** `nextCursor` of the call before. Without it the pass starts at the first table. */
  readonly cursor?: string;
  readonly signal?: AbortSignal;
}

export interface ReencryptResult {
  readonly rewritten: number;
  /** Rows that something else changed or deleted at the same time. The next pass looks at them again. */
  readonly changed: number;
  /** Rows that cannot be decrypted. They stay as they are, and every pass answers them again. */
  readonly failed: readonly { readonly table: ContentTable; readonly rowId: string; readonly code: string }[];
  /** Where to go on. Absent at the end of a pass. */
  readonly nextCursor?: string;
}

/** The keys of an encrypted store (`persistence.dataKeys`). Host code only: it works on any tenant it is given. */
export interface TenantDataKeys {
  /** The codec the store itself uses, for `readSessionArchive` and standalone event sources. */
  readonly codec: ContentCodec;
  /** Creates the tenant's first key, or a new one after `destroyTenantKeys`. A tenant with an active key keeps it. */
  createTenantKey(input: TenantKeyInput): Promise<{ readonly keyId: string }>;
  /** Replaces the active key. Values of the old key stay readable; `reencrypt` moves them. */
  rotateTenantKey(input: TenantKeyInput): Promise<TenantKeyRotation>;
  /** Rewrites a batch of the tenant's rows under its active key, also rows from before encryption was on. */
  reencrypt(input: ReencryptInput): Promise<ReencryptResult>;
  /**
   * Deletes the tenant's wrapped keys, so its encrypted content can never be read again. Refused while a legal hold
   * covers the tenant (`ERR_PRISM_LIFECYCLE_HELD`), and while rows of the tenant have content that its keys do not
   * protect (`ERR_PRISM_PERSISTENCE_PLAINTEXT`; run `reencrypt` first).
   */
  destroyTenantKeys(input: TenantKeyInput): Promise<TenantKeyDestruction>;
  /** Overwrites every key this process has in memory. The next read or write unwraps again. */
  evict(): void;
}

/** One change of {@link SqlDataKeyStore}. */
export interface DataKeyWrite {
  readonly guard: BoundSql;
  /** Run only when `guard` changed a row. */
  readonly also?: readonly BoundSql[];
  /** Key changes of this tenant must wait for each other. `holds`: legal hold inserts must wait too. */
  readonly lock?: { readonly tenantId: string; readonly holds: boolean };
}

/** What a SQL store brings to {@link createSqlDataKeys}. */
export interface SqlDataKeyStore {
  /** Reads. */
  readonly driver: StoreDriver;
  readonly tables: StoreTables;
  /** The qualified `prism_checkpoints` and `prism_data_keys`. */
  readonly checkpointsTable: string;
  readonly keysTable: string;
  /** Reads whole tables for `reencrypt` and `destroyTenantKeys`. Default `driver`. */
  readonly scanDriver?: StoreDriver;
  /**
   * Runs the change in one transaction of its own and answers how many rows `guard` changed. It must be committed when
   * the promise resolves: content is encrypted with a key as soon as its row is written.
   */
  write(change: DataKeyWrite): Promise<number>;
  /** The statements that take the content of these entries out of the search table, by entry id. */
  clearSearch(entries: readonly { readonly id: string; readonly session_id: string }[]): Promise<(id: string) => readonly BoundSql[]>;
}

interface KeyRow {
  readonly key_id: string;
  readonly tenant_id: string | null;
  readonly wrapped_dek: string | null;
  readonly retired_at: string | null;
  readonly destroyed_at: string | null;
}

/** The data keys of one store and the codec over them. Both SQL stores use it. */
export function createSqlDataKeys(store: SqlDataKeyStore, options: DataKeyOptions): TenantDataKeys {
  const { driver, keysTable } = store;
  const { dialect } = driver;
  const { kms, cacheMs, kmsTimeoutMs } = options;

  const cache = new DataKeyCache(cacheMs, {
    active: async (tenantId) => (await transient(() => readActive(tenantId))) ?? (await createKey(tenantId, false)),
    async byId(keyId) {
      const row = await transient(() => driver.get<KeyRow>(`SELECT * FROM ${keysTable} WHERE key_id = ${dialect.param(1)}`, [keyId]));
      if (!row) throw new PersistenceEncryptionError(`there is no data key ${keyId}`, "ERR_PRISM_PERSISTENCE_DECRYPT");
      return usable(row);
    },
    async unwrap({ keyId, wrappedDek }) {
      const bytes = await callKms("unwrap", (signal) => kms.unwrapKey(Buffer.from(wrappedDek, "base64"), signal));
      if (bytes.byteLength !== DEK_BYTES) throw keyServiceError(`the key service answered no data key for ${keyId}`);
      // A copy, because this one is overwritten later and the key service may keep its own.
      return Buffer.from(bytes);
    },
  });

  const codec: ContentCodec = {
    encode: (value, aad) =>
      cache.use({ tenantId: aad.tenantId }, (keyId, dek) => {
        const iv = randomBytes(IV_BYTES);
        const cipher = createCipheriv("aes-256-gcm", dek, iv).setAAD(Buffer.from(contentAadText(aad)));
        const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
        return formatContentEnvelope({ keyId, iv, tag: cipher.getAuthTag(), ciphertext });
      }),
    async decode(value, aad) {
      const parts = parseContentEnvelope(value);
      if (!parts) throw new TypeError("not an encrypted value");
      return cache.use({ keyId: parts.keyId }, (_keyId, dek) => {
        const decipher = createDecipheriv("aes-256-gcm", dek, parts.iv).setAAD(Buffer.from(contentAadText(aad)));
        decipher.setAuthTag(parts.tag);
        return Buffer.concat([decipher.update(parts.ciphertext), decipher.final()]).toString("utf8");
      });
    },
  };

  /** Every key of the tenant, newest first. */
  function readKeys(tenantId: string): Promise<KeyRow[]> {
    return driver.all<KeyRow>(
      `SELECT * FROM ${keysTable} WHERE COALESCE(tenant_id, '') = ${dialect.param(1)} ORDER BY created_at DESC, key_id`,
      [tenantId],
    );
  }

  /** The active key. A tenant without one that has a destroyed key was shredded, and must not get a new key by itself. */
  async function readActive(tenantId: string): Promise<WrappedDataKey | undefined> {
    const rows = await readKeys(tenantId);
    const active = rows.find((row) => row.retired_at === null && row.destroyed_at === null);
    if (active) return usable(active);
    if (rows.some((row) => row.destroyed_at !== null)) throw keyDestroyed(tenantId);
    return undefined;
  }

  /** Stores a new wrapped key unless another writer was first, and answers the key that is active then. */
  async function createKey(tenantId: string, afterDestruction: boolean): Promise<WrappedDataKey> {
    await insertKey(tenantId, (row) => ({
      guard: {
        ...row,
        sql: `${row.sql} WHERE ${
          afterDestruction
            ? "1 = 1"
            : `NOT EXISTS (SELECT 1 FROM ${keysTable} WHERE COALESCE(tenant_id, '') = ${placeholder(1)} AND destroyed_at IS NOT NULL)`
        } ON CONFLICT DO NOTHING`,
      },
    }));
    const active = await transient(() => readActive(tenantId));
    if (!active) throw keyServiceError("the new data key was not stored");
    return active;
  }

  /** Wraps a new key outside every transaction, then writes its row with the statements `write` makes of the insert. */
  async function insertKey(tenantId: string, write: (row: BoundSql) => Pick<DataKeyWrite, "guard" | "also">): Promise<number> {
    const dek = randomBytes(DEK_BYTES);
    let wrappedDek: string;
    try {
      const wrapped = await callKms("wrap", (signal) => kms.wrapKey(dek, signal));
      if (wrapped.byteLength === 0) throw keyServiceError("the key service answered an empty wrapped key");
      wrappedDek = Buffer.from(wrapped).toString("base64");
    } finally {
      dek.fill(0);
    }
    const params = [tenantId, randomUUID(), wrappedDek, new Date().toISOString()];
    const [tenant, keyId, wrapped, createdAt] = params.map((_, index) => placeholder(index + 1));
    const sql = `INSERT INTO ${keysTable} (tenant_id, key_id, wrapped_dek, created_at) SELECT NULLIF(${tenant}, ''), ${keyId}, ${wrapped}, ${createdAt}`;
    return transient(() => store.write({ ...write({ sql, params }), lock: { tenantId, holds: false } }));
  }

  /** Numbered in both dialects, so a parameter can be used twice. `pg` cannot infer a type in a `SELECT` list. */
  const placeholder = (index: number) => (dialect.name === "sqlite" ? `?${index}` : `$${index}::text`);

  /** Each call of the key service has its own time limit, and its error never leaves this function. */
  async function callKms(action: string, call: (signal: AbortSignal) => Promise<Uint8Array>): Promise<Uint8Array> {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(keyServiceError(`the key service did not ${action} a data key within ${kmsTimeoutMs} ms`));
        abort.abort();
      }, kmsTimeoutMs);
    });
    try {
      const bytes = await Promise.race([(async () => call(abort.signal))(), late]);
      if (!(bytes instanceof Uint8Array)) throw new TypeError("not bytes");
      return bytes;
    } catch (error) {
      if (error instanceof PersistenceEncryptionError) throw error;
      throw keyServiceError(`the key service failed to ${action} a data key`);
    } finally {
      clearTimeout(timer);
    }
  }

  const cachedUntil = () => new Date(Date.now() + cacheMs + kmsTimeoutMs).toISOString();

  return {
    codec,

    async createTenantKey(input) {
      const tenantId = assertTenant(input);
      const rows = await readKeys(tenantId);
      const active = rows.find((row) => row.retired_at === null && row.destroyed_at === null);
      return { keyId: active?.key_id ?? (await createKey(tenantId, true)).keyId };
    },

    async rotateTenantKey(input) {
      const tenantId = assertTenant(input);
      const previous = await readActive(tenantId);
      if (!previous) return { keyId: (await createKey(tenantId, false)).keyId, cachedUntil: cachedUntil() };
      await insertKey(tenantId, (row) => ({
        guard: {
          sql: `UPDATE ${keysTable} SET retired_at = ${dialect.param(1)} WHERE key_id = ${dialect.param(2)} AND retired_at IS NULL AND destroyed_at IS NULL`,
          params: [new Date().toISOString(), previous.keyId],
        },
        also: [row],
      }));
      cache.evict(tenantId);
      // When another process rotated first, its key is the active one and this call's key was never stored.
      const active = await readActive(tenantId);
      if (!active) throw keyServiceError("the new data key was not stored");
      return { keyId: active.keyId, retiredKeyId: previous.keyId, cachedUntil: cachedUntil() };
    },

    async reencrypt(input) {
      const tenantId = assertTenant(input);
      // The key can be another one than this process has cached: another process can have rotated it.
      cache.evict(tenantId);
      await readActive(tenantId);
      return reencryptTenant(
        store,
        codec,
        input,
        protectedBy(await readKeys(tenantId), (row) => row.retired_at === null),
      );
    },

    async destroyTenantKeys(input) {
      const tenantId = assertTenant(input);
      const rows = await countUnprotectedRows(
        store,
        tenantId,
        protectedBy(await readKeys(tenantId), () => true),
      );
      if (rows > 0) {
        throw new PersistenceEncryptionError(
          `${rows} rows of the tenant have content that its keys do not protect; run reencrypt first`,
          "ERR_PRISM_PERSISTENCE_PLAINTEXT",
        );
      }
      const params = sqlParams(dialect);
      const now = new Date().toISOString();
      const set = `destroyed_at = ${params.bind(now)}, retired_at = COALESCE(retired_at, ${params.bind(now)}), wrapped_dek = NULL`;
      const ofTenant = `COALESCE(tenant_id, '') = ${params.bind(tenantId)} AND destroyed_at IS NULL`;
      const held = heldTenantSql(params, store.tables, store.checkpointsTable, tenantId);
      const destroyed = await store.write({
        guard: { sql: `UPDATE ${keysTable} SET ${set} WHERE ${ofTenant} AND NOT ${held}`, params: params.values },
        lock: { tenantId, holds: true },
      });
      cache.evict(tenantId);
      // Keys that are still there were refused, also when the hold ended a moment later.
      if (destroyed === 0 && ((await readKeys(tenantId)).some((row) => row.destroyed_at === null) || (await isHeld(tenantId)))) {
        throw heldError("the data of tenant", tenantId);
      }
      return { destroyed, cachedUntil: cachedUntil() };
    },

    evict: () => cache.evict(),
  };

  async function isHeld(tenantId: string): Promise<boolean> {
    const params = sqlParams(dialect);
    const held = heldTenantSql(params, store.tables, store.checkpointsTable, tenantId);
    return (await (store.scanDriver ?? driver).get(`SELECT 1 AS held WHERE ${held}`, params.values)) !== undefined;
  }
}

/** The ids of the keys whose values need no rewrite: those that pass, and destroyed ones, whose values are gone. */
function protectedBy(rows: readonly KeyRow[], passes: (row: KeyRow) => boolean): string[] {
  return rows.filter((row) => row.destroyed_at !== null || passes(row)).map((row) => row.key_id);
}

function assertTenant({ tenantId }: TenantKeyInput): string {
  if (typeof tenantId !== "string") throw new TypeError('tenantId must be a string ("" for rows without a tenant)');
  return tenantId;
}

function usable(row: KeyRow): WrappedDataKey {
  if (row.destroyed_at !== null || row.wrapped_dek === null) throw keyDestroyed(row.tenant_id ?? "");
  return { keyId: row.key_id, tenantId: row.tenant_id ?? "", wrappedDek: row.wrapped_dek };
}

const keyDestroyed = (tenantId: string) =>
  new PersistenceEncryptionError(
    `the data keys of tenant ${JSON.stringify(tenantId)} were destroyed`,
    "ERR_PRISM_PERSISTENCE_KEY_DESTROYED",
  );

const keyServiceError = (message: string) => new PersistenceEncryptionError(message, "ERR_PRISM_PERSISTENCE_KMS");

/** The key table is part of the key service: when it cannot be read, the same call can work later. */
async function transient<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof PersistenceEncryptionError) throw error;
    const code = (error as { code?: unknown } | null)?.code;
    const named = typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? ` (${code})` : "";
    throw keyServiceError(`cannot use the data key table${named}`);
  }
}
