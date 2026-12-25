/**
 * Row-level security as an option: the statements a host runs once, the relations they cover, and the check at open that
 * they are in force. `tenant-pool.ts` sets the tenant of each transaction.
 */
import { activeHoldSql, postgresDialect } from "@arnilo/prism-extensions/store-codecs";
import type { Pool } from "pg";
import { inTransaction } from "./driver.js";
import { qualifyTable, quoteIdentifier } from "./identifiers.js";
import { DEFAULT_SCHEMA } from "./types.js";

/** The setting that holds the tenant of the current transaction. */
export const TENANT_SETTING = "prism.tenant_id";
const POLICY = "prism_tenant";
/** The holds of every scope, without owner and reason: what a delete under a tenant checks. */
export const ACTIVE_HOLDS_VIEW = "prism_active_holds";

/** The row has the tenant itself, or belongs to a session of the tenant. */
type Coverage = "tenant" | "session";

/** Every table with rows of a tenant. The DDL and the check at open both read this list. */
export const ROW_LEVEL_SECURITY_TABLES: Readonly<Record<string, Coverage>> = {
  prism_sessions: "tenant",
  prism_runs: "tenant",
  prism_agent_events: "tenant",
  prism_tool_calls: "tenant",
  prism_usage: "tenant",
  prism_evaluations: "tenant",
  prism_experiment_reports: "tenant",
  prism_run_feedback: "tenant",
  prism_legal_holds: "tenant",
  prism_tenant_quotas: "tenant",
  prism_retention_policies: "tenant",
  prism_policy_decisions: "tenant",
  prism_data_keys: "tenant",
  prism_checkpoints: "tenant",
  prism_leases: "tenant",
  prism_session_entries: "session",
  prism_agent_event_streams: "session",
  prism_tool_results: "session",
  prism_session_search: "session",
  // It has owner columns, but nothing writes them.
  prism_session_append_idempotency: "session",
};
/** Tables without rows of a tenant that the store reads. */
export const READ_ONLY_TABLES = ["prism_migrations"];
/** Copies that migrations and rollbacks keep. They hold rows of every tenant, and the store never reads them. */
export const CLOSED_TABLES = ["prism_session_owner_backup", "prism_tenant_quota_backup", "prism_data_keys_backup"];
/** An audit record is never changed or deleted. */
const APPEND_ONLY_TABLES = new Set(["prism_policy_decisions"]);

export type PostgresRowLevelSecurityErrorCode =
  /** The call names no tenant, or another one than the current tenant, or met a row of another tenant. */
  | "ERR_PRISM_PERSISTENCE_RLS_SCOPE"
  /** The database would not separate tenants for the role of the store. */
  | "ERR_PRISM_PERSISTENCE_RLS_NOT_ENFORCED"
  /** The work crosses tenants or changes the schema, and there is no `adminConnectionString` that can do it. */
  | "ERR_PRISM_PERSISTENCE_RLS_ADMIN";

/** A refusal of row-level security. It names methods, tables and roles, never an id, a tenant or a value of a row. */
export class PostgresRowLevelSecurityError extends Error {
  constructor(
    message: string,
    readonly code: PostgresRowLevelSecurityErrorCode,
  ) {
    super(message);
    this.name = "PostgresRowLevelSecurityError";
  }
}

export interface PostgresRowLevelSecurityDdlOptions {
  /** The schema of the Prism tables. Default `prism`. */
  readonly schema?: string;
  /** The role the store connects with. It must have neither `SUPERUSER` nor `BYPASSRLS`. */
  readonly appRole: string;
  /** The role of `adminConnectionString`. It must have `BYPASSRLS`, and it will own the view of active holds. */
  readonly adminRole: string;
}

/** The rows of a table that the current tenant can see and write. */
function policyRule(schema: string, table: string, coverage: Coverage): string {
  // After a transaction that set it, the setting is `''` on that connection, not NULL: `NULLIF` makes both match no row.
  const current = `NULLIF(current_setting('${TENANT_SETTING}', true), '')`;
  return coverage === "tenant"
    ? `tenant_id = ${current}`
    : `EXISTS (SELECT 1 FROM ${qualifyTable(schema, "prism_sessions")} s WHERE s.id = ${quoteIdentifier(table)}.session_id AND s.tenant_id = ${current})`;
}

const activeHoldsSelect = (schema: string) =>
  `SELECT h.resource_kind, h.resource_id, h.expires_at FROM ${qualifyTable(schema, "prism_legal_holds")} h WHERE ${activeHoldSql(postgresDialect, "h")}`;

/**
 * SQL without what PostgreSQL adds or leaves out when it prints a stored expression, which differs between its versions:
 * spaces, parentheses, quotes of names, casts of literals to text, and the alias of the only table of a view.
 */
const canonicalSql = (sql: string) => sql.replace(/\bh\./g, "").replace(/::text|["()\s;]/g, "");

/**
 * The statements that turn row-level security on, for a database whose migrations have run. Run them in order in one
 * transaction, as the owner of the schema, and again after each Prism upgrade. Running them again changes nothing else.
 * They also give `appRole` the rights it needs on the tables.
 */
export function postgresRowLevelSecurityDdl(options: PostgresRowLevelSecurityDdlOptions): string[] {
  const { schema = DEFAULT_SCHEMA } = options;
  const app = quoteIdentifier(options.appRole);
  const admin = quoteIdentifier(options.adminRole);
  const table = (name: string) => qualifyTable(schema, name);
  const holds = table(ACTIVE_HOLDS_VIEW);
  return [
    `GRANT USAGE ON SCHEMA ${quoteIdentifier(schema)} TO ${app}`,
    ...Object.entries(ROW_LEVEL_SECURITY_TABLES).flatMap(([name, coverage]) => [
      `ALTER TABLE ${table(name)} ENABLE ROW LEVEL SECURITY`,
      `ALTER TABLE ${table(name)} FORCE ROW LEVEL SECURITY`,
      `DROP POLICY IF EXISTS ${POLICY} ON ${table(name)}`,
      `CREATE POLICY ${POLICY} ON ${table(name)} USING (${policyRule(schema, name, coverage)}) WITH CHECK (${policyRule(schema, name, coverage)})`,
      `REVOKE ALL ON ${table(name)} FROM PUBLIC, ${app}`,
      `GRANT SELECT, INSERT${APPEND_ONLY_TABLES.has(name) ? "" : ", UPDATE, DELETE"} ON ${table(name)} TO ${app}`,
    ]),
    ...READ_ONLY_TABLES.flatMap((name) => [`REVOKE ALL ON ${table(name)} FROM PUBLIC, ${app}`, `GRANT SELECT ON ${table(name)} TO ${app}`]),
    // A backup exists only after its migration or rollback had something to keep.
    ...CLOSED_TABLES.map(
      (name) => `DO $$ BEGIN
  IF to_regclass('${table(name)}') IS NOT NULL THEN
    REVOKE ALL ON ${table(name)} FROM PUBLIC, ${app};
  END IF;
END $$`,
    ),
    `CREATE OR REPLACE VIEW ${holds} AS ${activeHoldsSelect(schema)}`,
    `ALTER VIEW ${holds} RESET (security_invoker)`,
    `ALTER VIEW ${holds} OWNER TO ${admin}`,
    `REVOKE ALL ON ${holds} FROM PUBLIC, ${app}`,
    `GRANT SELECT ON ${holds} TO ${app}`,
  ];
}

const notEnforced = (problem: string) =>
  new PostgresRowLevelSecurityError(
    `row-level security is not in force: ${problem}. Run the statements of postgresRowLevelSecurityDdl`,
    "ERR_PRISM_PERSISTENCE_RLS_NOT_ENFORCED",
  );

interface RelationRow {
  readonly name: string;
  readonly rls: boolean;
  readonly forced: boolean;
  readonly granted: boolean;
  readonly readable: boolean;
  /** The role can empty the table, which no policy filters, or add a trigger to it. */
  readonly truncates: boolean;
  /** The role can change or delete rows, or some columns of them. */
  readonly rewrites: boolean;
  readonly inserts: boolean;
  readonly invoker: boolean;
  readonly owner_bypasses: boolean;
  /** The conditions of our policy, when it is one for every command. */
  readonly using: string | null;
  readonly checking: string | null;
  /** The query of a view. */
  readonly definition: string | null;
  /** Another permissive policy: PostgreSQL shows a row that any one of them allows. */
  readonly widened: boolean;
}

/**
 * Fails unless the database separates tenants for the role of `pool`: its attributes and rights, and the policy of every
 * table and the hold view, which must be exactly those of {@link postgresRowLevelSecurityDdl}.
 */
export async function assertRowLevelSecurity(pool: Pool, schema: string): Promise<void> {
  const attribute = await bypassAttribute(pool);
  if (attribute) {
    throw new PostgresRowLevelSecurityError(
      `row-level security is not in force: the role of the store has ${attribute}. Connect with a role that has neither SUPERUSER nor BYPASSRLS`,
      "ERR_PRISM_PERSISTENCE_RLS_NOT_ENFORCED",
    );
  }
  const covered = Object.keys(ROW_LEVEL_SECURITY_TABLES);
  // PostgreSQL prints a table with its schema only when the search path does not lead to it.
  const { rows } = await inTransaction(pool, async (client) => {
    await client.query("SET LOCAL search_path TO pg_catalog");
    return client.query(
      `SELECT c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
            has_table_privilege(c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') AS granted,
            has_table_privilege(c.oid, 'SELECT') AS readable,
            has_table_privilege(c.oid, 'TRUNCATE, TRIGGER') AS truncates,
            has_table_privilege(c.oid, 'DELETE') OR has_any_column_privilege(c.oid, 'UPDATE') AS rewrites,
            has_any_column_privilege(c.oid, 'INSERT') AS inserts,
            COALESCE((SELECT o.option_value::boolean FROM pg_options_to_table(c.reloptions) o WHERE o.option_name = 'security_invoker'), false) AS invoker,
            (SELECT r.rolsuper OR r.rolbypassrls FROM pg_roles r WHERE r.oid = c.relowner) AS owner_bypasses,
            own.qual AS using, own.with_check AS checking,
            CASE WHEN c.relkind = 'v' THEN pg_get_viewdef(c.oid) END AS definition,
            EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = n.nspname AND p.tablename = c.relname AND p.policyname <> $3
              AND p.permissive = 'PERMISSIVE') AS widened
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_policies own ON own.schemaname = n.nspname AND own.tablename = c.relname AND own.policyname = $3 AND own.cmd = 'ALL'
     WHERE n.nspname = $1 AND c.relname = ANY($2::text[])`,
      [schema, [...covered, ...READ_ONLY_TABLES, ...CLOSED_TABLES, ACTIVE_HOLDS_VIEW], POLICY],
    );
  });
  const relations = new Map((rows as RelationRow[]).map((row) => [row.name, row]));
  const same = (stored: string | null, expected: string) => stored !== null && canonicalSql(stored) === canonicalSql(expected);
  for (const [name, coverage] of Object.entries(ROW_LEVEL_SECURITY_TABLES)) {
    const row = relations.get(name);
    if (!row?.rls) throw notEnforced(`table ${name} does not have it enabled`);
    if (!row.forced) throw notEnforced(`table ${name} does not have it forced, so the table's owner is not bound by it`);
    const rule = policyRule(schema, name, coverage);
    if (!same(row.using, rule) || !same(row.checking, rule)) throw notEnforced(`table ${name} has no valid ${POLICY} policy`);
    if (row.widened) throw notEnforced(`table ${name} has another permissive policy, which can show rows of other tenants`);
    if (row.truncates || (row.rewrites && APPEND_ONLY_TABLES.has(name))) {
      throw notEnforced(`the role of the store has more rights on table ${name} than it needs`);
    }
  }
  for (const name of READ_ONLY_TABLES) {
    const row = relations.get(name);
    if (row?.truncates || row?.rewrites || row?.inserts) throw notEnforced(`the role of the store can change table ${name}`);
  }
  for (const name of CLOSED_TABLES) {
    if (relations.get(name)?.granted) throw notEnforced(`the role of the store has rights on table ${name}`);
  }
  // Without the view, a delete would not see the holds of other scopes and would remove held data.
  const holds = relations.get(ACTIVE_HOLDS_VIEW);
  if (!holds) throw notEnforced(`view ${ACTIVE_HOLDS_VIEW} is missing`);
  if (!same(holds.definition, activeHoldsSelect(schema))) throw notEnforced(`view ${ACTIVE_HOLDS_VIEW} has another query`);
  if (!holds.owner_bypasses || holds.invoker) {
    throw notEnforced(`view ${ACTIVE_HOLDS_VIEW} does not show the holds of every tenant; its owner needs BYPASSRLS`);
  }
  if (!holds.readable) throw notEnforced(`the role of the store cannot read view ${ACTIVE_HOLDS_VIEW}`);
}

/** Fails unless the role of the admin pool sees every tenant: a sweep under policies would do nothing and report success. */
export async function assertAdminRole(pool: Pool): Promise<void> {
  if (await bypassAttribute(pool)) return;
  throw new PostgresRowLevelSecurityError("the role of adminConnectionString needs BYPASSRLS", "ERR_PRISM_PERSISTENCE_RLS_ADMIN");
}

async function bypassAttribute(pool: Pool): Promise<"SUPERUSER" | "BYPASSRLS" | undefined> {
  const { rows } = await pool.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user");
  const role = rows[0] as { rolsuper: boolean; rolbypassrls: boolean } | undefined;
  return role?.rolsuper ? "SUPERUSER" : role?.rolbypassrls ? "BYPASSRLS" : undefined;
}
