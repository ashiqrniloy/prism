/** Which content of a tenant its keys do not protect, and the rewrite that puts it under the active key. */
import {
  CONTENT_COLUMNS,
  type ContentCodec,
  type ContentTable,
  contentRowId,
  decodeRow,
  encodeRow,
  hasEnvelopeHead,
  isPermanentEncryptionError,
} from "./codec.js";
import type { ReencryptInput, ReencryptResult, SqlDataKeyStore } from "./data-keys.js";
import { type SqlParams, type StoreDialect, sqlParams } from "./dialect.js";
import { rowTenantSql } from "./holds.js";
import type { BoundSql } from "./query-builders.js";
import { throwIfAborted } from "./util.js";

/** Most rows one `reencrypt` call rewrites when the caller names no `limit`. */
export const DEFAULT_REENCRYPT_LIMIT = 500;
/** Rows read at a time: each one is in memory with all of its content. */
const PAGE_ROWS = 50;
/** The start of a value under one of our keys: `pe1:<uuid>:`. */
const keyPrefix = (keyId: string) => `pe1:${keyId}:`;
const KEY_PREFIX_LENGTH = keyPrefix("00000000-0000-0000-0000-000000000000").length;

const TABLES = Object.keys(CONTENT_COLUMNS) as ContentTable[];
type Row = Record<string, string | null>;

const identityOf = (table: ContentTable) => (table === "prism_checkpoints" ? ["namespace", "key"] : ["id"]);
/** The JSONB columns: `pg` would parse them, and a parsed number can lose digits. */
const isJsonb = (dialect: StoreDialect, table: ContentTable) => dialect.name === "postgres" && table === "prism_checkpoints";
const storedText = (dialect: StoreDialect, table: ContentTable, column: string) => (isJsonb(dialect, table) ? `${column}::text` : column);

function tableName({ tables, checkpointsTable }: SqlDataKeyStore, table: ContentTable): string {
  const names: Readonly<Record<ContentTable, string>> = {
    prism_session_entries: tables.entries,
    prism_runs: tables.runs,
    prism_agent_events: tables.events,
    prism_tool_calls: tables.toolCalls,
    prism_evaluations: tables.evaluations,
    prism_run_feedback: tables.feedback,
    prism_checkpoints: checkpointsTable,
    prism_tool_results: tables.toolResults,
  };
  return names[table];
}

/** The row is the tenant's and a content column holds something that none of `keyIds` encrypted: plaintext, or another key's. */
function unprotectedSql(params: SqlParams, table: ContentTable, tenantId: string, keyIds: readonly string[]): string {
  const { dialect } = params;
  // Bound first, because it is first in the text: SQLite binds by position.
  const owned = `${rowTenantSql(dialect, table)} = ${params.bind(tenantId)}`;
  const columns = CONTENT_COLUMNS[table].map((column) => {
    // A JSONB envelope is a JSON string, so it starts with a quote.
    const start = isJsonb(dialect, table)
      ? `left(ltrim(left(${column}::text, ${KEY_PREFIX_LENGTH + 1}), '"'), ${KEY_PREFIX_LENGTH})`
      : `substr(${column}, 1, ${KEY_PREFIX_LENGTH})`;
    const other = keyIds.length ? ` AND ${start} NOT IN (${keyIds.map((id) => params.bind(keyPrefix(id))).join(", ")})` : "";
    return `(${column} IS NOT NULL${other})`;
  });
  return `${owned} AND (${columns.join(" OR ")})`;
}

/** How many rows of the tenant would keep readable content if `keyIds` were destroyed. Reads every content table. */
export async function countUnprotectedRows(store: SqlDataKeyStore, tenantId: string, keyIds: readonly string[]): Promise<number> {
  let rows = 0;
  for (const table of TABLES) {
    const params = sqlParams(store.driver.dialect);
    const where = unprotectedSql(params, table, tenantId, keyIds);
    rows += Number(
      (
        await (store.scanDriver ?? store.driver).get<{ rows: unknown }>(
          `SELECT COUNT(*) AS rows FROM ${tableName(store, table)} WHERE ${where}`,
          params.values,
        )
      )?.rows,
    );
  }
  return rows;
}

/** One batch of `reencrypt`. `currentKeyIds` are the keys whose values stay as they are. */
export async function reencryptTenant(
  store: SqlDataKeyStore,
  codec: ContentCodec,
  input: ReencryptInput,
  currentKeyIds: readonly string[],
): Promise<ReencryptResult> {
  const limit = input.limit ?? DEFAULT_REENCRYPT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
  const start = input.cursor === undefined ? undefined : decodeCursor(input.cursor);
  const failed: { table: ContentTable; rowId: string; code: string }[] = [];
  let rewritten = 0;
  let changed = 0;
  let left = limit;
  for (const table of TABLES.slice(start ? TABLES.indexOf(start.table) : 0)) {
    let after = start?.table === table ? start.after : undefined;
    for (;;) {
      throwIfAborted(input.signal);
      const size = Math.min(left, PAGE_ROWS);
      const rows = await readPage(store, table, input.tenantId, currentKeyIds, after, size);
      const clearSearch =
        table === "prism_session_entries" && rows.length > 0
          ? await store.clearSearch(rows.map((row) => ({ id: String(row.id), session_id: String(row.session_id) })))
          : () => [];
      for (const row of rows) {
        throwIfAborted(input.signal);
        const guard = await rewriteSql(store, codec, table, row).catch((error: unknown) => {
          // A failing key service stops the batch. A row that no key opens must not stop the others.
          if (!isPermanentEncryptionError(error)) throw error;
          failed.push({ table, rowId: contentRowId(table, row), code: error.code });
          return undefined;
        });
        if (guard) {
          if ((await store.write({ guard, also: clearSearch(String(row.id)) })) > 0) rewritten += 1;
          else changed += 1;
        }
        after = identityOf(table).map((column) => String(row[column]));
        left -= 1;
      }
      if (left === 0 && after) return { rewritten, changed, failed, nextCursor: encodeCursor({ table, after }) };
      if (rows.length < size) break;
    }
  }
  return { rewritten, changed, failed };
}

function readPage(
  store: SqlDataKeyStore,
  table: ContentTable,
  tenantId: string,
  keyIds: readonly string[],
  after: readonly string[] | undefined,
  size: number,
): Promise<Row[]> {
  const driver = store.scanDriver ?? store.driver;
  const params = sqlParams(driver.dialect);
  const identity = identityOf(table);
  const columns = [
    ...identity,
    ...(table === "prism_session_entries" ? ["session_id", "metadata"] : ["tenant_id"]),
    ...(table === "prism_checkpoints" ? ["version"] : []),
    ...CONTENT_COLUMNS[table].map((column) => `${storedText(driver.dialect, table, column)} AS ${column}`),
  ];
  const where = unprotectedSql(params, table, tenantId, keyIds);
  const from = after ? ` AND (${identity.join(", ")}) > (${after.map((value) => params.bind(value)).join(", ")})` : "";
  return driver.all<Row>(
    `SELECT ${columns.join(", ")} FROM ${tableName(store, table)} WHERE ${where}${from} ORDER BY ${identity.join(", ")} LIMIT ${params.bind(size)}`,
    params.values,
  );
}

/** The update of one row. It matches the values that were read, so a change since then is kept and the update misses. */
async function rewriteSql(store: SqlDataKeyStore, codec: ContentCodec, table: ContentTable, row: Row): Promise<BoundSql> {
  const { dialect } = store.driver;
  const jsonb = isJsonb(dialect, table);
  const columns = CONTENT_COLUMNS[table].filter((column) => row[column] !== null);
  const content = jsonb ? { ...row, ...Object.fromEntries(columns.map((column) => [column, envelopeOrJson(String(row[column]))])) } : row;
  const encoded = (await encodeRow(codec, table, await decodeRow(codec, table, content))) as Row;
  const params = sqlParams(dialect);
  const set = columns.map((column) =>
    jsonb ? `${column} = ${params.bind(JSON.stringify(encoded[column]))}::jsonb` : `${column} = ${params.bind(encoded[column])}`,
  );
  const same = [
    ...identityOf(table).map((column) => `${column} = ${params.bind(row[column])}`),
    ...(table === "prism_checkpoints" ? [`version = ${params.bind(row.version)}`] : []),
    ...columns.map((column) => `${storedText(dialect, table, column)} = ${params.bind(row[column])}`),
  ];
  return { sql: `UPDATE ${tableName(store, table)} SET ${set.join(", ")} WHERE ${same.join(" AND ")}`, params: params.values };
}

/** JSONB text: a JSON string that holds an envelope is the envelope. Everything else is the JSON text itself. */
function envelopeOrJson(text: string): string {
  const value: unknown = text.startsWith('"') ? JSON.parse(text) : undefined;
  return hasEnvelopeHead(value) ? value : text;
}

interface Position {
  readonly table: ContentTable;
  /** The identity of the last row that was looked at. */
  readonly after: readonly string[];
}

const encodeCursor = ({ table, after }: Position) => Buffer.from(JSON.stringify([table, ...after])).toString("base64url");

function decodeCursor(cursor: string): Position {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    parsed = undefined;
  }
  const [table, ...after] = Array.isArray(parsed) ? parsed : [];
  const known = TABLES.find((name) => name === table);
  if (!known || after.length !== identityOf(known).length || !after.every((part) => typeof part === "string")) {
    throw new TypeError("Invalid reencrypt cursor");
  }
  return { table: known, after };
}
