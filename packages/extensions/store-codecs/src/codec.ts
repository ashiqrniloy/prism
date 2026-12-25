/**
 * Encryption at rest: the one map of the columns that hold content, and the seam a host's codec plugs into. The row
 * mappers know nothing of it: a store encodes a row before its statement or transaction and decodes the rows after the
 * read. A store without a codec still checks every row it reads, so ciphertext never leaves it as content.
 */
import type { PersistencePage } from "@arnilo/prism";
import { isRecord } from "@arnilo/prism/util";
import type { HostKms } from "@arnilo/prism-extensions/keyring";
import { checkpointResourceId } from "./holds.js";
import { type PageSql, toKeysetPage } from "./query-builders.js";
import type { SessionSearchText } from "./search.js";

/**
 * The encrypted columns of each table: content that no SQL statement reads. A column a query filters on, or a search
 * indexes, cannot be here. Every other column stays plaintext.
 */
export const CONTENT_COLUMNS = {
  prism_session_entries: ["message", "event", "data", "summary"],
  prism_runs: ["error", "abort_reason"],
  prism_agent_events: ["event", "metadata"],
  prism_tool_calls: ["arguments", "result", "progress", "progress_metadata"],
  prism_evaluations: ["record"],
  prism_run_feedback: ["comment", "metadata"],
  prism_checkpoints: ["value", "metadata"],
  prism_tool_results: ["content"],
} as const;

/** A table with encrypted columns, by its plain name. */
export type ContentTable = keyof typeof CONTENT_COLUMNS;

/** The place of one stored value. A codec must bind it to the ciphertext, so a value moved elsewhere does not decrypt. */
export interface ContentAad {
  readonly table: ContentTable;
  readonly column: string;
  /** The row's `id`; for a checkpoint, `checkpointResourceId` of its namespace and key. */
  readonly rowId: string;
  /** The row's tenant, or `""` for a row without one. An entry's tenant is the stamp in its metadata. */
  readonly tenantId: string;
}

/**
 * Encrypts and decrypts one value. `encode` answers an envelope ({@link formatContentEnvelope}); any other answer fails
 * the write. The store calls it outside its transactions.
 *
 * Throw a {@link PersistenceEncryptionError} to choose the code: `ERR_PRISM_PERSISTENCE_KMS` means "try again later",
 * and an event subscriber does. Any other error of `decode` is reported as `ERR_PRISM_PERSISTENCE_DECRYPT` and any
 * other error of `encode` as `ERR_PRISM_PERSISTENCE_ENCRYPT`, without its message.
 */
export interface ContentCodec {
  encode(value: string, aad: ContentAad): Promise<string>;
  decode(value: string, aad: ContentAad): Promise<string>;
}

/** Encryption with the host's own codec. */
export interface ContentCodecEncryption {
  readonly codec: ContentCodec;
  /**
   * What `searchSessions` can match. `"off"` (the default) writes no search row, and the store has no `searchSessions`.
   * `"labels"` indexes and matches entry labels only; a `summary` filter throws `UnsupportedStoreCapabilityError`.
   */
  readonly search?: "labels" | "off";
}

/** Default of `encryption.cacheMs`: how long a process keeps an unwrapped data key, in milliseconds. */
export const DEFAULT_DATA_KEY_CACHE_MS = 300_000;
/** Default of `encryption.kmsTimeoutMs`: the time one wrap or unwrap call can take, in milliseconds. */
export const DEFAULT_DATA_KEY_KMS_TIMEOUT_MS = 10_000;
/** The longest `setTimeout` delay. A longer one would fire at once. */
const MAX_TIMER_MS = 2_147_483_647;

/** Encryption with one data key per tenant, which the host's key service wraps. The store builds the codec. */
export interface ContentKmsEncryption {
  /** Wraps and unwraps the data keys. It never gets content. */
  readonly kms: HostKms;
  /** As in {@link ContentCodecEncryption.search}. */
  readonly search?: "labels" | "off";
  /**
   * How long an unwrapped key stays in memory. Default {@link DEFAULT_DATA_KEY_CACHE_MS}. It is also how long another
   * process can go on with a key that was rotated or destroyed, so give every process of one database the same value.
   */
  readonly cacheMs?: number;
  /** The time one call of `kms` can take. Default {@link DEFAULT_DATA_KEY_KMS_TIMEOUT_MS}. */
  readonly kmsTimeoutMs?: number;
}

/** The `encryption` option of the SQL stores: the host's key service, or its own codec. */
export type StoreEncryptionOptions = ContentKmsEncryption | ContentCodecEncryption;

/** What a store's modules get from its `encryption` option. */
export interface StoreContentOptions {
  readonly codec?: ContentCodec;
  readonly search: SessionSearchText;
}

/** {@link ContentKmsEncryption} with its defaults: what a store builds its data keys from. */
export type DataKeyOptions = Required<Omit<ContentKmsEncryption, "search">>;

export type PersistenceEncryptionCode =
  /** The stored value is encrypted and the store has no codec, or a plaintext value looks like an envelope. */
  | "ERR_PRISM_PERSISTENCE_ENCRYPTED"
  /** The codec did not encrypt a value. Nothing was written. */
  | "ERR_PRISM_PERSISTENCE_ENCRYPT"
  /** The value was changed, cut or moved, or the codec has no key for it. */
  | "ERR_PRISM_PERSISTENCE_DECRYPT"
  /** The key service failed. The same call can work later. */
  | "ERR_PRISM_PERSISTENCE_KMS"
  /** The tenant's keys were destroyed, so its content cannot be read any more. */
  | "ERR_PRISM_PERSISTENCE_KEY_DESTROYED"
  /** Rows of the tenant have content that its keys do not protect, so destroying the keys would not remove it. */
  | "ERR_PRISM_PERSISTENCE_PLAINTEXT"
  /** An encrypted run belongs to another tenant than the record that would replace it. */
  | "ERR_PRISM_PERSISTENCE_TENANT";

/** An encryption failure of a store. The message names the row id at most, never content or key material. */
export class PersistenceEncryptionError extends Error {
  constructor(
    message: string,
    readonly code: PersistenceEncryptionCode,
  ) {
    super(message);
    this.name = "PersistenceEncryptionError";
  }
}

/** An encryption failure that a retry cannot fix: everything except a failing key service. */
export function isPermanentEncryptionError(error: unknown): error is PersistenceEncryptionError {
  return error instanceof PersistenceEncryptionError && error.code !== "ERR_PRISM_PERSISTENCE_KMS";
}

/**
 * Checks the option. A value that is not one of its forms throws: a store must not fall back to plaintext. With `kms`
 * the answer has `keys` and no codec, because the store builds the codec over its own key table.
 */
export function resolveStoreEncryption(
  options: StoreEncryptionOptions | undefined,
): StoreContentOptions & { readonly keys?: DataKeyOptions } {
  if (options === undefined) return { search: "full" };
  const { codec, kms, search = "off", cacheMs, kmsTimeoutMs } = (options ?? {}) as Partial<ContentCodecEncryption & ContentKmsEncryption>;
  if ((codec === undefined) === (kms === undefined)) throw new TypeError("encryption needs either kms or codec");
  if (search !== "labels" && search !== "off") throw new TypeError('encryption.search must be "labels" or "off"');
  if (codec !== undefined) {
    if (typeof codec?.encode !== "function" || typeof codec.decode !== "function") {
      throw new TypeError("encryption.codec needs encode and decode");
    }
    if (cacheMs !== undefined || kmsTimeoutMs !== undefined) throw new TypeError("encryption.cacheMs and kmsTimeoutMs need kms");
    return { codec, search };
  }
  if (typeof kms?.wrapKey !== "function" || typeof kms.unwrapKey !== "function") {
    throw new TypeError("encryption.kms needs wrapKey and unwrapKey");
  }
  return {
    search,
    keys: {
      kms,
      cacheMs: timerMs("cacheMs", cacheMs ?? DEFAULT_DATA_KEY_CACHE_MS),
      kmsTimeoutMs: timerMs("kmsTimeoutMs", kmsTimeoutMs ?? DEFAULT_DATA_KEY_KMS_TIMEOUT_MS),
    },
  };
}

function timerMs(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMER_MS) {
    throw new RangeError(`encryption.${name} must be an integer from 1 to ${MAX_TIMER_MS}`);
  }
  return value;
}

/** The parts of an encrypted value: AES-GCM sizes, a 12-byte `iv` and a 16-byte `tag`. */
export interface ContentEnvelope {
  /** 1 to 128 letters, digits, `.`, `_` or `-`. */
  readonly keyId: string;
  readonly iv: Uint8Array;
  readonly tag: Uint8Array;
  readonly ciphertext: Uint8Array;
}

const ENVELOPE_PREFIX = "pe1:";
const KEY_ID = /^[A-Za-z0-9._-]{1,128}$/;
const IV_TEXT = /^[A-Za-z0-9+/]{16}$/;
const TAG_TEXT = /^[A-Za-z0-9+/]{21}[AQgw]==$/;
const BASE64_TEXT = /^[A-Za-z0-9+/]*={0,2}$/;
/** Everything before the ciphertext, by its lengths only: a value with it is an encrypted one, whole or damaged. */
const ENVELOPE_HEAD = /^pe1:[A-Za-z0-9._-]{1,128}:[^:]{16}:[^:]{24}:/;
/** The content columns that hold text. The others hold JSON, which never starts like an envelope. */
const TEXT_COLUMNS: ReadonlySet<string> = new Set(["summary", "abort_reason", "comment"]);

/** `pe1:<keyId>:<iv>:<tag>:<ciphertext>`, the last three in base64. */
export function formatContentEnvelope({ keyId, iv, tag, ciphertext }: ContentEnvelope): string {
  if (!KEY_ID.test(keyId) || iv.length !== 12 || tag.length !== 16) throw new TypeError("Invalid content envelope parts");
  return ENVELOPE_PREFIX + [keyId, ...[iv, tag, ciphertext].map((bytes) => Buffer.from(bytes).toString("base64"))].join(":");
}

/** The parts of an envelope, or `undefined` for any other text. */
export function parseContentEnvelope(value: string): ContentEnvelope | undefined {
  const parts = envelopeParts(value);
  if (!parts) return undefined;
  const [, keyId, iv, tag, ciphertext] = parts as [string, string, string, string, string];
  const bytes = (text: string) => Buffer.from(text, "base64");
  return { keyId, iv: bytes(iv), tag: bytes(tag), ciphertext: bytes(ciphertext) };
}

/** `value` is an encrypted value. The whole form must match, so content that only starts like one is content. */
export function isContentEnvelope(value: unknown): value is string {
  return envelopeParts(value) !== undefined;
}

/** `value` starts like an encrypted value, so it is one, or was one before something damaged it. */
export function hasEnvelopeHead(value: unknown): value is string {
  return typeof value === "string" && ENVELOPE_HEAD.test(value);
}

function envelopeParts(value: unknown): string[] | undefined {
  if (typeof value !== "string" || !value.startsWith(ENVELOPE_PREFIX)) return undefined;
  const parts = value.split(":");
  const [, keyId = "", iv = "", tag = "", ciphertext = ""] = parts;
  const matches =
    parts.length === 5 &&
    KEY_ID.test(keyId) &&
    IV_TEXT.test(iv) &&
    TAG_TEXT.test(tag) &&
    ciphertext.length % 4 === 0 &&
    BASE64_TEXT.test(ciphertext);
  return matches ? parts : undefined;
}

/** The additional authenticated data of a value, as text: a JSON array, so no two places give the same text. */
export function contentAadText(aad: ContentAad): string {
  return JSON.stringify([aad.table, aad.column, aad.rowId, aad.tenantId]);
}

type Columns = Readonly<Record<string, unknown>>;

/** The row with its content columns encrypted. NULL stays NULL. */
export async function encodeRow<R extends object>(codec: ContentCodec, table: ContentTable, row: R): Promise<R> {
  return mapContent(
    table,
    row,
    (value) => typeof value === "string",
    async (value, aad) => {
      let encoded: string;
      try {
        encoded = await codec.encode(value, aad);
      } catch (error) {
        throw encryptionError(error, "ERR_PRISM_PERSISTENCE_ENCRYPT", `cannot encrypt row ${aad.rowId}`);
      }
      // Anything else would be read back as plaintext, and an answer that is the input would be stored as plaintext.
      if (!isContentEnvelope(encoded)) {
        throw new PersistenceEncryptionError(`the codec answered no envelope for row ${aad.rowId}`, "ERR_PRISM_PERSISTENCE_ENCRYPT");
      }
      return encoded;
    },
  );
}

/**
 * The row with its content columns decrypted. A plaintext column, written before encryption was on, stays as it is. A
 * damaged encrypted value fails like one that does not decrypt.
 */
export async function decodeRow<R extends object>(codec: ContentCodec, table: ContentTable, row: R): Promise<R> {
  const encrypted = (value: unknown, column: string) =>
    hasEnvelopeHead(value) || (!TEXT_COLUMNS.has(column) && typeof value === "string" && value.startsWith(ENVELOPE_PREFIX));
  return mapContent(table, row, encrypted, async (value, aad) => {
    try {
      if (!isContentEnvelope(value)) throw new TypeError("damaged envelope");
      return await codec.decode(value, aad);
    } catch (error) {
      throw encryptionError(error, "ERR_PRISM_PERSISTENCE_DECRYPT", `cannot decrypt row ${aad.rowId}`);
    }
  });
}

/** {@link decodeRow} for each row, one after the other: a page never starts more work than one row has columns. */
export async function decodeRows<R extends object>(codec: ContentCodec, table: ContentTable, rows: readonly R[]): Promise<R[]> {
  const decoded: R[] = [];
  for (const row of rows) decoded.push(await decodeRow(codec, table, row));
  return decoded;
}

/**
 * The row as it is, for a store without a codec. An envelope in a content column, whole or damaged, throws
 * `ERR_PRISM_PERSISTENCE_ENCRYPTED`: on a read it would go out as content, and written as content it would make the row
 * unreadable.
 */
export function plainRow<R extends object>(table: ContentTable, row: R): R {
  for (const column of CONTENT_COLUMNS[table]) {
    const value = (row as Columns)[column];
    // A checkpoint can come here parsed, and then a short string that starts like an envelope is content.
    const json = !TEXT_COLUMNS.has(column) && table !== "prism_checkpoints";
    if (hasEnvelopeHead(value) || (json && typeof value === "string" && value.startsWith(ENVELOPE_PREFIX))) {
      throw new PersistenceEncryptionError(
        `row ${contentRowId(table, row as Columns)} has an encrypted value, and this store has no encryption`,
        "ERR_PRISM_PERSISTENCE_ENCRYPTED",
      );
    }
  }
  return row;
}

/**
 * The stored summary a search hit shows, or `undefined`: an encrypted store never answers it, because it is ciphertext,
 * or plaintext from before. Without encryption an encrypted one throws, as on every other read.
 */
export function searchHitSummary(sessionId: string, summary: string | null, text: SessionSearchText): string | undefined {
  if (text !== "full" || summary === null) return undefined;
  return plainRow("prism_session_entries", { id: `of session ${sessionId}`, summary }).summary;
}

/** `toKeysetPage` for a table with encrypted columns. Without a codec the answer is not a promise. */
export function contentPage<R extends object, T>(
  codec: ContentCodec | undefined,
  table: ContentTable,
  page: PageSql,
  rows: readonly R[],
  mapRow: (row: R) => T,
): PersistencePage<T> | Promise<PersistencePage<T>> {
  if (!codec) return toKeysetPage(page, rows, (row) => mapRow(plainRow(table, row)));
  // The row after the page only says that there is more, so it is not decrypted.
  return decodeRows(codec, table, rows.slice(0, page.limit)).then((decoded) =>
    toKeysetPage(page, [...decoded, ...rows.slice(page.limit)], mapRow),
  );
}

async function mapContent<R extends object>(
  table: ContentTable,
  row: R,
  applies: (value: unknown, column: string) => boolean,
  map: (value: string, aad: ContentAad) => Promise<string>,
): Promise<R> {
  const source = row as Columns;
  const columns = CONTENT_COLUMNS[table].filter((column) => applies(source[column], column));
  if (columns.length === 0) return row;
  const rowId = contentRowId(table, source);
  const tenantId = contentTenantId(table, source);
  const values = await Promise.all(
    columns.map(async (column) => [column, await map(String(source[column]), { table, column, rowId, tenantId })] as const),
  );
  return { ...row, ...Object.fromEntries(values) };
}

/** The `rowId` of a row's {@link ContentAad}. */
export function contentRowId(table: ContentTable, row: Readonly<Record<string, unknown>>): string {
  if (table !== "prism_checkpoints") return String(row.id);
  return checkpointResourceId({ namespace: String(row.namespace), key: String(row.key) });
}

/** An entry has no owner column, and its session's can become NULL later, so its tenant is its own stamp. */
function contentTenantId(table: ContentTable, row: Columns): string {
  if (table !== "prism_session_entries") return row.tenant_id == null ? "" : String(row.tenant_id);
  if (typeof row.metadata !== "string") return "";
  const metadata: unknown = JSON.parse(row.metadata);
  return isRecord(metadata) && typeof metadata.tenantId === "string" ? metadata.tenantId : "";
}

function encryptionError(error: unknown, code: PersistenceEncryptionCode, message: string): PersistenceEncryptionError {
  return error instanceof PersistenceEncryptionError ? error : new PersistenceEncryptionError(message, code);
}
