import type {
  ChainedPolicyDecisionRecord,
  ChainedPolicyDecisionStore,
  PolicyDecisionQuery,
  PolicyDecisionRecord,
  PreparePolicyDecisionOptions,
} from "@arnilo/prism-extensions/governance";
import { type SqlParams, type StoreDialect, sqlParams } from "./dialect.js";
import type { StoreDriver } from "./driver.js";
import type { BoundSql } from "./query-builders.js";
import { throwIfAborted } from "./util.js";

/**
 * Governance's runtime half (prepare, chain, limits, errors). It is loaded at the first append or query, so a store
 * without a ledger never loads the policy engine. The module system keeps the one copy.
 */
const governance = () => import("@arnilo/prism-extensions/governance");
type Governance = Awaited<ReturnType<typeof governance>>;

/** One `prism_policy_decisions` row. `pg` returns the BIGINT `sequence` as a string. */
export interface PolicyDecisionRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly account_id: string | null;
  readonly user_id: string | null;
  readonly sequence: number | string;
  readonly digest: string;
  readonly policy_id: string;
  readonly policy_version: string;
  readonly outcome: string;
  readonly created_at: string;
  readonly record: string;
}

/**
 * One append. The store runs it as one transaction that no other append of the tenant can enter: read the row of
 * `tail`, then run the statement `insertAfter` answers for it. It is synchronous, for SQLite.
 */
export interface PolicyDecisionAppend {
  readonly tenantId: string;
  readonly tail: BoundSql;
  insertAfter(tail: PolicyDecisionRow | undefined): BoundSql;
}

/** Options of {@link createSqlPolicyDecisionStore}. */
export interface SqlPolicyDecisionStoreOptions extends PreparePolicyDecisionOptions {
  /** The policy decisions table name, already qualified (Postgres) and taken from the store's constants. */
  readonly table: string;
  /** Runs one append in its transaction and answers the rows the insert added. */
  readonly append: (append: PolicyDecisionAppend) => { readonly changes: number } | Promise<{ readonly changes: number }>;
  /** Awaited before every statement: a standalone store's table setup. A migrated database passes none. */
  readonly ready?: () => Promise<void>;
}

/** The columns a record is found by, as its row must hold them. `record` alone is what a reader gets back. */
function filterColumns(record: ChainedPolicyDecisionRecord) {
  return {
    id: record.id,
    tenant_id: record.tenantId as string,
    account_id: record.accountId ?? null,
    user_id: record.userId ?? null,
    sequence: record.sequence,
    digest: record.digest,
    policy_id: record.policyId,
    policy_version: record.policyVersion,
    outcome: record.outcome,
    created_at: record.createdAt,
  };
}

const LONE_SURROGATE = /\p{Surrogate}/u;

function insertStatement(gov: Governance, dialect: StoreDialect, table: string, record: ChainedPolicyDecisionRecord): BoundSql {
  const row = { ...filterColumns(record), record: gov.canonicalJson(record) };
  for (const [column, value] of Object.entries(row)) {
    // A database changes or refuses such text, and the changed column would then read as tampered.
    if (typeof value === "string" && (value.includes("\0") || LONE_SURROGATE.test(value))) {
      throw new gov.PolicyError(`${column} must be valid text without NUL`, "ERR_PRISM_POLICY_VALIDATION");
    }
  }
  const params = sqlParams(dialect);
  const values = Object.values(row).map((value) => params.bind(value));
  // The primary key finds a duplicate id, also one of a tenant this connection may not read.
  const sql = `INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${values.join(", ")}) ON CONFLICT (id) DO NOTHING`;
  return { sql, params: params.values };
}

/** The record of a row. Its digest must fit its content, and its filter columns must say what the record says. */
function decodeRow(gov: Governance, row: PolicyDecisionRow): ChainedPolicyDecisionRecord {
  const sequence = Number(row.sequence);
  let record: ChainedPolicyDecisionRecord | undefined;
  try {
    record = JSON.parse(row.record) as ChainedPolicyDecisionRecord;
    const stored = { ...row, sequence } as Readonly<Record<string, unknown>>;
    const same = Object.entries(filterColumns(record)).every(([column, value]) => stored[column] === value);
    const from = { sequence: sequence - 1, digest: record.previousDigest };
    if (!same || !gov.verifyPolicyLedger({ records: [record], tenantId: row.tenant_id, from }).ok) record = undefined;
  } catch {
    // Text that is not a chained record: reported below, without its content.
    record = undefined;
  }
  if (record === undefined) {
    throw new gov.PolicyError(`policy ledger row at sequence ${sequence} was changed`, "ERR_PRISM_POLICY_LEDGER_TAMPERED");
  }
  return Object.freeze(record);
}

/** The records a query may see: the owner columns, exact unless `scope` is `"tenant"`, and the policy filters. */
function recordFilters(params: SqlParams, query: PolicyDecisionQuery): string {
  const filters = [`tenant_id = ${params.bind(query.tenantId)}`];
  for (const [column, value] of [
    ["account_id", query.accountId],
    ["user_id", query.userId],
  ] as const) {
    if (value !== undefined) filters.push(`${column} = ${params.bind(value)}`);
    else if (query.scope !== "tenant") filters.push(`${column} IS NULL`);
  }
  for (const [column, value] of [
    ["policy_id", query.policyId],
    ["policy_version", query.policyVersion],
    ["outcome", query.outcome],
  ] as const) {
    if (value !== undefined) filters.push(`${column} = ${params.bind(value)}`);
  }
  return filters.join(" AND ");
}

function inAppendOrder(gov: Governance, query: PolicyDecisionQuery): boolean {
  if (query.orderBy === undefined || query.orderBy === "createdAt") return false;
  if (query.orderBy !== "append") {
    throw new gov.PolicyError('orderBy must be "createdAt" or "append"', "ERR_PRISM_POLICY_VALIDATION");
  }
  if (query.scope !== "tenant") throw new gov.PolicyError('orderBy "append" needs scope "tenant"', "ERR_PRISM_POLICY_VALIDATION");
  return true;
}

/**
 * The governance ledger both SQL stores run: a chained `PolicyDecisionStore` over `prism_policy_decisions`. It answers
 * queries as governance's own memory and file ledgers do. Each store brings the transaction an append runs in.
 */
export function createSqlPolicyDecisionStore(driver: StoreDriver, options: SqlPolicyDecisionStoreOptions): ChainedPolicyDecisionStore {
  const { dialect } = driver;
  const { table, append: runAppend, ready = () => Promise.resolve(), ...prepareOptions } = options;

  return {
    async append(input) {
      throwIfAborted(input.signal);
      const gov = await governance();
      await ready();
      const prepared = gov.preparePolicyDecision(input, prepareOptions);
      const tenantId = prepared.tenantId as string;
      const tailParams = sqlParams(dialect);
      let record: ChainedPolicyDecisionRecord | undefined;
      const { changes } = await runAppend({
        tenantId,
        tail: {
          sql: `SELECT * FROM ${table} WHERE tenant_id = ${tailParams.bind(tenantId)} ORDER BY sequence DESC LIMIT 1`,
          params: tailParams.values,
        },
        insertAfter(tail) {
          record = gov.chainRecord(tail && decodeRow(gov, tail), prepared);
          return insertStatement(gov, dialect, table, record);
        },
      });
      if (changes === 0 || record === undefined) {
        throw new gov.PolicyError("Duplicate policy decision id", "ERR_PRISM_POLICY_DUPLICATE");
      }
      return record;
    },

    async query(query) {
      throwIfAborted(query.signal);
      const gov = await governance();
      await ready();
      throwIfAborted(query.signal);
      gov.requireOwnership(query, { scope: query.scope });
      const maxLimit = gov.resolvePolicyLimits(prepareOptions.limits).maxExportPageSize;
      const limit = query.limit ?? maxLimit;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit) {
        throw new gov.PolicyError(`limit must be 1..${maxLimit}`, "ERR_PRISM_POLICY_BOUNDS");
      }
      const sortColumns = inAppendOrder(gov, query) ? ["sequence"] : ["created_at", "id"];
      const direction = query.order === "desc" ? "DESC" : "ASC";

      const pageParams = sqlParams(dialect);
      let where = recordFilters(pageParams, query);
      if (query.cursor) {
        const params = sqlParams(dialect);
        const sql = `SELECT sequence, created_at, id FROM ${table} WHERE ${recordFilters(params, query)} AND id = ${params.bind(query.cursor)}`;
        const after = await driver.get<Record<string, unknown>>(sql, params.values);
        if (!after) throw new gov.PolicyError("Unknown policy cursor", "ERR_PRISM_POLICY_CURSOR");
        const place = sortColumns.map((column) => pageParams.bind(after[column]));
        where += ` AND (${sortColumns.join(", ")}) ${direction === "DESC" ? "<" : ">"} (${place.join(", ")})`;
      }
      const order = sortColumns.map((column) => `${column} ${direction}`).join(", ");
      const rows = await driver.all<PolicyDecisionRow>(
        `SELECT * FROM ${table} WHERE ${where} ORDER BY ${order} LIMIT ${pageParams.bind(limit + 1)}`,
        pageParams.values,
      );
      const countParams = sqlParams(dialect);
      const count = await driver.get<{ total: number | string }>(
        `SELECT COUNT(*) AS total FROM ${table} WHERE ${recordFilters(countParams, query)}`,
        countParams.values,
      );
      const items: PolicyDecisionRecord[] = rows.slice(0, limit).map((row) => decodeRow(gov, row));
      return { items, nextCursor: rows.length > limit ? items.at(-1)?.id : undefined, total: Number(count?.total ?? 0) };
    },
  };
}
