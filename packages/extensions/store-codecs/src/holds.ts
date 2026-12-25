/**
 * The legal-hold rules every store delete path reads: which holds are active, which rows a hold covers, and how a
 * refused delete looks. The SQL here carries no values, so a caller can put it into any statement without moving
 * its parameters. The hold relation is always named by the caller and is read by three columns only
 * (`resource_kind`, `resource_id`, `expires_at`), so a view with those columns can stand in for the table.
 */
import type { SqlParams, StoreDialect } from "./dialect.js";
import { PersistenceLifecycleError, type PersistenceResourceKind } from "./lifecycle.js";
import type { StoreTables } from "./query-builders.js";

/** The code of a single-item delete that a legal hold refuses (sessions keep `ERR_PRISM_SESSION_HELD`). */
export const LIFECYCLE_HELD_CODE = "ERR_PRISM_LIFECYCLE_HELD";

/** The refusal of a held checkpoint, feedback record or key. It names the resource, never the hold or its reason. */
export function heldError(kind: string, id: string): PersistenceLifecycleError {
  return new PersistenceLifecycleError(`${kind} ${id} is under a legal hold`, LIFECYCLE_HELD_CODE);
}

/**
 * The hold `resourceId` of a checkpoint. A checkpoint is identified by its namespace and key together, so the id
 * is the JSON array of both.
 */
export function checkpointResourceId(input: { readonly namespace: string; readonly key: string }): string {
  return JSON.stringify([input.namespace, input.key]);
}

/** Refuses a checkpoint hold whose id {@link checkpointResourceId} did not make: it would protect nothing. */
export function assertHoldResourceId(kind: PersistenceResourceKind, resourceId: string): void {
  if (kind !== "checkpoint") return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(resourceId);
  } catch {
    parsed = undefined;
  }
  const valid =
    Array.isArray(parsed) &&
    parsed.length === 2 &&
    parsed.every((part) => typeof part === "string") &&
    JSON.stringify(parsed) === resourceId;
  if (!valid) {
    throw new PersistenceLifecycleError(
      "a checkpoint hold needs resourceId from checkpointResourceId({ namespace, key })",
      "ERR_PRISM_LIFECYCLE_HOLD",
    );
  }
}

/**
 * The hold row `alias` has no end date or has not reached it. The database clock decides, in the same UTC text
 * form the stores write (`YYYY-MM-DDTHH:MM:SS.sssZ`), so hosts with different clocks agree.
 */
export function activeHoldSql(dialect: StoreDialect, alias: string): string {
  const now =
    dialect.name === "sqlite"
      ? "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
      : `to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
  return `(${alias}.expires_at IS NULL OR ${alias}.expires_at > ${now})`;
}

/** The hold kinds that cover a row, each with the SQL expression of the id to look up. */
export type HoldKeys = readonly (readonly [kind: PersistenceResourceKind, id: string])[];

/** The hold kinds that cover a stored event: its own id, its run and its session. `alias` is `""` or `"e."`. */
export const eventHoldKeys = (alias = ""): HoldKeys => [
  ["event", `${alias}id`],
  ["run", `${alias}run_id`],
  ["session", `${alias}session_id`],
];

/** The hold kinds that cover a feedback record: its own id, its run and its session. */
export const feedbackHoldKeys = (table: string): HoldKeys => [
  ["feedback", `${table}.id`],
  ["run", `${table}.run_id`],
  ["session", `${table}.session_id`],
];

const holdExists = (dialect: StoreDialect, holds: string, [kind, id]: HoldKeys[number]) =>
  `EXISTS (SELECT 1 FROM ${holds} h WHERE h.resource_kind = '${kind}' AND h.resource_id = ${id} AND ${activeHoldSql(dialect, "h")})`;

/** An active hold of any scope covers the row: one `(resource_kind, resource_id)` index lookup per kind. */
export function heldSql(dialect: StoreDialect, holds: string, keys: HoldKeys): string {
  return `(${keys.map((key) => holdExists(dialect, holds, key)).join(" OR ")})`;
}

/** No active hold covers the row. One `NOT EXISTS` per kind, so Postgres can plan each as an anti-join. */
export function notHeldSql(dialect: StoreDialect, holds: string, keys: HoldKeys): string {
  return keys.map((key) => `NOT ${holdExists(dialect, holds, key)}`).join(" AND ");
}

/** A bulk path's first question: is there an active hold of any of these kinds at all? */
export function anyHoldSql(dialect: StoreDialect, holds: string, kinds: readonly PersistenceResourceKind[]): string {
  return `SELECT 1 FROM ${holds} h WHERE h.resource_kind IN (${kinds.map((kind) => `'${kind}'`).join(", ")}) AND ${activeHoldSql(dialect, "h")} LIMIT 1`;
}

/**
 * `SELECT session_id` of every session an active hold protects: a hold on the session, or on any row its delete
 * would remove. A run hold is found through every table with a `run_id`, because those rows can exist without a run
 * record; an evaluation can also belong to a run of another session.
 * `session` (a placeholder) limits the set to one session. `CROSS JOIN` makes SQLite start from the holds, which
 * are few; Postgres plans it as a plain join.
 */
export function heldSessionsSql(dialect: StoreDialect, tables: StoreTables, session?: string): string {
  const active = activeHoldSql(dialect, "h");
  const only = (column: string) => (session === undefined ? "" : ` AND ${column} = ${session}`);
  const through = (kind: PersistenceResourceKind, table: string, column = "id") =>
    `SELECT r.session_id FROM ${tables.holds} h CROSS JOIN ${table} r WHERE h.resource_kind = '${kind}' AND r.${column} = h.resource_id AND ${active}${only("r.session_id")}`;
  const throughRun = (table: string) => through("run", table, "run_id");
  return [
    `SELECT h.resource_id AS session_id FROM ${tables.holds} h WHERE h.resource_kind = 'session' AND ${active}${only("h.resource_id")}`,
    through("entry", tables.entries),
    through("run", tables.runs),
    ...[tables.entries, tables.events, tables.toolCalls, tables.usage].map(throughRun),
    // Its session is optional, and one NULL would empty every `NOT IN` over this set.
    `${throughRun(tables.evaluations)} AND r.session_id IS NOT NULL`,
    through("event", tables.events),
    through("tool_call", tables.toolCalls),
    through("usage", tables.usage),
    through("feedback", tables.feedback),
  ].join("\n     UNION ALL ");
}

/**
 * The tenant of a content row as SQL text, `''` when it has none. It is the tenant a store binds to the row's encrypted
 * values: an entry's own stamp (a string `tenantId` in its metadata), every other row's `tenant_id`.
 */
export function rowTenantSql(dialect: StoreDialect, table: string, alias = ""): string {
  const column = (name: string) => (alias ? `${alias}.${name}` : name);
  if (table !== "prism_session_entries") return `COALESCE(${column("tenant_id")}, '')`;
  const metadata = column("metadata");
  // Postgres decodes every escape of the document, and fails on a NUL or half a surrogate pair, which `text` cannot
  // hold. One such row would stop the work for every tenant, so those escapes become U+FFFD first.
  const json = `regexp_replace(${metadata}, '(?<!\\\\)((\\\\\\\\)*)\\\\u(0000|d[89a-f][0-9a-f]{2})', '\\1\\\\ufffd', 'g')::json`;
  return dialect.name === "sqlite"
    ? `(CASE WHEN json_type(${metadata}, '$.tenantId') = 'text' THEN json_extract(${metadata}, '$.tenantId') ELSE '' END)`
    : `(SELECT CASE WHEN json_typeof(m.value -> 'tenantId') = 'string' THEN m.value ->> 'tenantId' ELSE '' END FROM (SELECT ${json} AS value) m)`;
}

/**
 * An active hold protects something of the tenant: the hold has its `tenant_id`, or it covers a row of the tenant,
 * whatever scope placed it. `''` stands for the rows and holds without a tenant.
 */
export function heldTenantSql(params: SqlParams, tables: StoreTables, checkpoints: string, tenantId: string): string {
  const { dialect } = params;
  const held = (table: string, name: string, covered: string) =>
    `EXISTS (SELECT 1 FROM ${table} t WHERE ${covered} AND ${rowTenantSql(dialect, name, "t")} = ${params.bind(tenantId)})`;
  const inHeldSession = (column = "t.session_id") => `${column} IN (${heldSessionsSql(dialect, tables)})`;
  // The text `checkpointResourceId` makes.
  const checkpointId =
    dialect.name === "sqlite"
      ? "json_array(t.namespace, t.key)"
      : "('[' || to_json(t.namespace)::text || ',' || to_json(t.key)::text || ']')";
  return `(${[
    `EXISTS (SELECT 1 FROM ${tables.holds} h WHERE COALESCE(h.tenant_id, '') = ${params.bind(tenantId)} AND ${activeHoldSql(dialect, "h")})`,
    held(tables.sessions, "prism_sessions", inHeldSession("t.id")),
    held(tables.entries, "prism_session_entries", inHeldSession()),
    held(tables.runs, "prism_runs", inHeldSession()),
    held(tables.events, "prism_agent_events", inHeldSession()),
    held(tables.toolCalls, "prism_tool_calls", inHeldSession()),
    held(tables.toolResults, "prism_tool_results", inHeldSession()),
    held(tables.usage, "prism_usage", inHeldSession()),
    held(tables.evaluations, "prism_evaluations", `(${inHeldSession()} OR ${heldSql(dialect, tables.holds, [["run", "t.run_id"]])})`),
    held(tables.feedback, "prism_run_feedback", `(${inHeldSession()} OR ${heldSql(dialect, tables.holds, feedbackHoldKeys("t"))})`),
    held(checkpoints, "prism_checkpoints", heldSql(dialect, tables.holds, [["checkpoint", checkpointId]])),
  ].join("\n OR ")})`;
}
