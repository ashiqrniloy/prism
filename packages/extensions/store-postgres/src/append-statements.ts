/** Plan 230 Tasks 4–5: the one-statement Postgres `append` and `appendMany`, and the owner-column updates they share. */
import { type SessionEntry } from "@arnilo/prism";
import { SESSION_LINK_COLUMN_NAMES } from "@arnilo/prism-extensions/store-codecs";
import type { Pool } from "pg";
import { inTransaction, transactionScope } from "./driver.js";

/** A `pg` unique violation (`23505`) on the named constraint or index. */
export function isUniqueViolation(error: unknown, constraint: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "23505" &&
    (error as { constraint?: unknown }).constraint === constraint
  );
}

/** The session row a first append creates: id, creation time, tenant, account, user. */
type SessionSeed = readonly unknown[];

/**
 * Sends an insert that also creates or updates its session row, and answers its rows. Without row-level security it is
 * one statement. With it, the policy of the child table looks for the session, and a statement does not see its own
 * inserts, so the session row is inserted first, in the same transaction. `wrote` answers whether the insert did
 * something; when it did not, the session row is rolled back too.
 */
export async function insertAfterSession<Row>(
  pool: Pool,
  sessions: string,
  session: SessionSeed,
  statement: string,
  params: unknown[],
  wrote: (rows: readonly Row[]) => boolean = () => true,
): Promise<readonly Row[]> {
  if (!transactionScope(pool)) return (await pool.query(statement, params)).rows as Row[];
  let refused: readonly Row[] | undefined;
  try {
    return await inTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO ${sessions} (id, created_at, updated_at, tenant_id, account_id, user_id) VALUES ($1, $2, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
        [...session],
      );
      const rows = (await client.query(statement, params)).rows as Row[];
      if (!wrote(rows)) {
        refused = rows;
        throw new Error("the insert wrote nothing");
      }
      return rows;
    });
  } catch (error) {
    if (refused) return refused;
    throw error;
  }
}

export interface AppendStatementRow {
  readonly inserted: boolean;
  readonly parent_found: boolean;
  readonly key_found: boolean;
  /** With `visibleParent` only: the entry has no parent, or one that the statement can see. */
  readonly entry_parent_found?: boolean;
}

/** Default PostgreSQL primary-key constraint names (`<table>_pkey`); the append maps their violations. */
export const entriesPrimaryKey = "prism_session_entries_pkey";
export const idempotencyPrimaryKey = "prism_session_append_idempotency_pkey";

/**
 * Plan 230 Task 4: the whole append as one statement of data-modifying CTEs. `ok` holds a row only when the
 * parent exists (if one is expected), the idempotency key is unused, and the entry id is new; every write
 * selects from it, so a failed check writes nothing. All CTEs share one snapshot, so a concurrent writer that
 * passes the same checks surfaces as a unique violation (primary key or the linear index) and aborts the
 * statement. Foreign keys are checked at the end of the statement, after the session row exists.
 *
 * Parameters: $1-$15 entry columns, $16 linear, $17 now, $18 expected parent (or null), $19 idempotency
 * parent key, $20 idempotency key (or null), $21 links present, $22-$28 link columns, $29-$31 search fields (a
 * NULL label writes no search row),
 * $32-$34 the entry's owner stamps (tenant, account, user; see {@link ownerColumnUpdates}).
 *
 * `visibleParent` is for row-level security, whose policies do not apply to a foreign key: it also refuses a parent that
 * the tenant cannot see. A parent of another tenant would keep that tenant from deleting its session.
 */
export function buildAppendStatement(
  sessions: string,
  entries: string,
  idempotency: string,
  searchTable: string,
  visibleParent: boolean,
): string {
  const linkParams = SESSION_LINK_COLUMN_NAMES.map((_, index) => `$${22 + index}::text`);
  const owner = ownerColumnUpdates(entries, "$2::text", (index) => `$${32 + index}::text`);
  const entryParent = `($3::text IS NULL OR EXISTS (SELECT 1 FROM ${entries} WHERE id = $3::text))`;
  const insertMarker = `CASE WHEN $6::text = 'suspended_run' THEN $5::text ELSE NULL END`;
  const updateMarker = `CASE WHEN $6::text = 'suspended_run' THEN $5::text WHEN $6::text <> 'package_state' THEN NULL ELSE s.suspended_at END`;
  return `WITH
  parent AS (
    SELECT 1 FROM ${entries} WHERE $18::text IS NOT NULL AND id = $18::text AND session_id = $2::text LIMIT 1
  ),
  prior_key AS (
    SELECT 1 FROM ${idempotency}
    WHERE $20::text IS NOT NULL AND session_id = $2::text AND expected_parent_id = $19::text AND idempotency_key = $20::text
  ),
  ok AS (
    SELECT 1 WHERE ($18::text IS NULL OR EXISTS (SELECT 1 FROM parent))
      ${visibleParent ? `AND ${entryParent}` : ""}
      AND NOT EXISTS (SELECT 1 FROM prior_key)
      AND NOT EXISTS (SELECT 1 FROM ${entries} WHERE id = $1::text)
  ),
  session_row AS (
    INSERT INTO ${sessions} AS s (id, created_at, updated_at, suspended_at, ${SESSION_LINK_COLUMN_NAMES.join(", ")}, ${OWNER_COLUMN_NAMES.join(", ")})
    SELECT $2::text, $17::text, $17::text, ${insertMarker}, ${linkParams.join(", ")}, ${owner.map(({ initial }) => initial).join(", ")} FROM ok
    ON CONFLICT (id) DO UPDATE SET
      updated_at = CASE WHEN EXCLUDED.updated_at::timestamptz > s.updated_at::timestamptz THEN EXCLUDED.updated_at ELSE s.updated_at END,
      suspended_at = ${updateMarker},
      ${owner.map(({ column, next }) => `${column} = ${next}`).join(",\n      ")},
      ${SESSION_LINK_COLUMN_NAMES.map((column) => `${column} = CASE WHEN $21::boolean THEN EXCLUDED.${column} ELSE s.${column} END`).join(",\n      ")}
    WHERE EXCLUDED.updated_at::timestamptz > s.updated_at::timestamptz OR $21::boolean
      OR (${updateMarker}) IS DISTINCT FROM s.suspended_at
      ${owner.map(({ column, next }) => `OR (${next}) IS DISTINCT FROM s.${column}`).join("\n      ")}
    RETURNING s.id
  ),
  entry AS (
    INSERT INTO ${entries} (
      id, session_id, parent_id, run_id, timestamp, kind, schema_version,
      message, event, model, previous_model, label, summary, data, metadata, linear
    )
    SELECT $1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::integer,
      $8::text, $9::text, $10::text, $11::text, $12::text, $13::text, $14::text, $15::text, $16::integer
    FROM ok
    RETURNING id
  ),
  search AS (
    INSERT INTO ${searchTable} (entry_id, session_id, label, summary, body)
    SELECT entry.id, $2::text, $29::text, $30::text, $31::text FROM entry WHERE $29::text IS NOT NULL
    ON CONFLICT (entry_id) DO UPDATE SET label = EXCLUDED.label, summary = EXCLUDED.summary, body = EXCLUDED.body
    RETURNING entry_id
  ),
  recorded_key AS (
    INSERT INTO ${idempotency} (session_id, expected_parent_id, idempotency_key, entry_id, created_at)
    SELECT $2::text, $19::text, $20::text, entry.id, $17::text FROM entry WHERE $20::text IS NOT NULL
    RETURNING entry_id
  )
SELECT EXISTS (SELECT 1 FROM entry) AS inserted,
  EXISTS (SELECT 1 FROM parent) AS parent_found,
  EXISTS (SELECT 1 FROM prior_key) AS key_found${visibleParent ? `,\n  ${entryParent} AS entry_parent_found` : ""}`;
}

export interface AppendManyStatementRow {
  readonly inserted: number;
  readonly missing_parent: string | null;
  readonly taken_id: string | null;
}

/** Entry columns `appendMany` passes as arrays, in `unnest` order; `schema_version` is the one integer array. */
export const APPEND_MANY_COLUMNS = [
  "id",
  "parent_id",
  "run_id",
  "timestamp",
  "kind",
  "schema_version",
  "message",
  "event",
  "model",
  "previous_model",
  "label",
  "summary",
  "data",
  "metadata",
  "search_label",
  "search_summary",
  "search_body",
] as const;

/**
 * Plan 230 Task 5: a whole `appendMany` batch as one statement. Each column is one array parameter (`unnest
 * … WITH ORDINALITY`), so the parameter count does not grow with the batch. `ok` holds a row only when every
 * parent outside the batch is in the session and no batch id is taken; every write selects from it. Rows are
 * inserted in batch order, so `seq` follows branch order. Copies are not linear.
 *
 * Parameters: $1-$17 column arrays ({@link APPEND_MANY_COLUMNS}; a NULL search label writes no search row), $18 session id, $19 now, $20 external parent
 * ids, $21 links present, $22-$28 link columns, $29-$31 the batch's common owner stamps, $32-$34 whether the
 * batch agrees on each key ({@link commonOwner}).
 */
export function buildAppendManyStatement(sessions: string, entries: string, searchTable: string): string {
  const arrays = APPEND_MANY_COLUMNS.map((column, index) => `$${index + 1}::${column === "schema_version" ? "integer" : "text"}[]`);
  const linkParams = SESSION_LINK_COLUMN_NAMES.map((_, index) => `$${22 + index}::text`);
  const owner = ownerColumnUpdates(
    entries,
    "$18::text",
    (index) => `$${29 + index}::text`,
    (index) => `$${32 + index}::boolean`,
  );
  const insertMarker = `(SELECT CASE WHEN m.kind = 'suspended_run' THEN m.timestamp ELSE NULL END FROM marker m)`;
  const updateMarker = `CASE WHEN EXISTS (SELECT 1 FROM marker) THEN (SELECT CASE WHEN m.kind = 'suspended_run' THEN m.timestamp ELSE NULL END FROM marker m) ELSE s.suspended_at END`;
  return `WITH
  input AS (
    SELECT * FROM unnest(${arrays.join(", ")}) WITH ORDINALITY AS t(${APPEND_MANY_COLUMNS.join(", ")}, ord)
  ),
  missing_parent AS (
    SELECT p.id FROM unnest($20::text[]) AS p(id)
    WHERE NOT EXISTS (SELECT 1 FROM ${entries} e WHERE e.id = p.id AND e.session_id = $18::text)
    LIMIT 1
  ),
  taken AS (
    SELECT e.id FROM ${entries} e JOIN input i ON i.id = e.id LIMIT 1
  ),
  ok AS (
    SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM missing_parent) AND NOT EXISTS (SELECT 1 FROM taken)
  ),
  marker AS (
    SELECT kind, timestamp FROM input WHERE kind <> 'package_state' ORDER BY ord DESC LIMIT 1
  ),
  session_row AS (
    INSERT INTO ${sessions} AS s (id, created_at, updated_at, suspended_at, ${SESSION_LINK_COLUMN_NAMES.join(", ")}, ${OWNER_COLUMN_NAMES.join(", ")})
    SELECT $18::text, $19::text, $19::text, ${insertMarker}, ${linkParams.join(", ")}, ${owner.map(({ initial }) => initial).join(", ")} FROM ok
    ON CONFLICT (id) DO UPDATE SET
      updated_at = CASE WHEN EXCLUDED.updated_at::timestamptz > s.updated_at::timestamptz THEN EXCLUDED.updated_at ELSE s.updated_at END,
      suspended_at = ${updateMarker},
      ${owner.map(({ column, next }) => `${column} = ${next}`).join(",\n      ")},
      ${SESSION_LINK_COLUMN_NAMES.map((column) => `${column} = CASE WHEN $21::boolean THEN EXCLUDED.${column} ELSE s.${column} END`).join(",\n      ")}
    WHERE EXCLUDED.updated_at::timestamptz > s.updated_at::timestamptz OR $21::boolean
      OR (${updateMarker}) IS DISTINCT FROM s.suspended_at
      ${owner.map(({ column, next }) => `OR (${next}) IS DISTINCT FROM s.${column}`).join("\n      ")}
    RETURNING s.id
  ),
  entry AS (
    INSERT INTO ${entries} (
      id, session_id, parent_id, run_id, timestamp, kind, schema_version,
      message, event, model, previous_model, label, summary, data, metadata, linear
    )
    SELECT i.id, $18::text, i.parent_id, i.run_id, i.timestamp, i.kind, i.schema_version,
      i.message, i.event, i.model, i.previous_model, i.label, i.summary, i.data, i.metadata, 0
    FROM input i CROSS JOIN ok
    ORDER BY i.ord
    RETURNING id
  ),
  search AS (
    INSERT INTO ${searchTable} (entry_id, session_id, label, summary, body)
    SELECT i.id, $18::text, i.search_label, i.search_summary, i.search_body FROM input i JOIN entry ON entry.id = i.id
    WHERE i.search_label IS NOT NULL
    ON CONFLICT (entry_id) DO UPDATE SET label = EXCLUDED.label, summary = EXCLUDED.summary, body = EXCLUDED.body
    RETURNING entry_id
  )
SELECT (SELECT count(*) FROM entry)::integer AS inserted,
  (SELECT id FROM missing_parent) AS missing_parent,
  (SELECT id FROM taken) AS taken_id`;
}

const OWNER_KEYS = ["tenantId", "accountId", "userId"] as const;
const OWNER_COLUMN_NAMES = ["tenant_id", "account_id", "user_id"] as const;

/** An entry's owner stamps in column order; a missing or non-string stamp is `NULL` (it matches no named scope). */
export function ownerStamps(entry: SessionEntry): (string | null)[] {
  return OWNER_KEYS.map((key) => {
    const value = entry.metadata?.[key];
    return typeof value === "string" ? value : null;
  });
}

/**
 * Per owner key, what a batch's entries share: `stamps[i]` is the common stamp (or `NULL`) and `agree[i]` is
 * false when two entries differ, in which case the column becomes `NULL` whatever it held.
 */
export function commonOwner(entries: readonly SessionEntry[]): { stamps: (string | null)[]; agree: boolean[] } {
  const all = entries.map(ownerStamps);
  const first = all[0] ?? OWNER_KEYS.map(() => null);
  const agree = OWNER_KEYS.map((_, index) => all.every((stamps) => stamps[index] === first[index]));
  return { stamps: first.map((stamp, index) => (agree[index] ? stamp : null)), agree };
}

/**
 * Plan 246 Task 1: the owner columns index the entry stamps. Per key, an entry-less row with a `NULL` column
 * takes the stamp; otherwise the column stays when it equals the stamp and becomes `NULL` when it does not, so
 * `NULL` absorbs and a session whose entries disagree is in no named scope for that key (the kernel's
 * `entriesInScope`). The `NOT EXISTS` reads the statement's snapshot, before this statement's entries.
 * `initial` is the value a new row takes; `next` the `DO UPDATE` value. `agree` (appendMany) forces `NULL`.
 */
function ownerColumnUpdates(
  entries: string,
  sessionId: string,
  stamp: (index: number) => string,
  agree?: (index: number) => string,
): { column: string; initial: string; next: string }[] {
  return OWNER_COLUMN_NAMES.map((column, index) => {
    const value = stamp(index);
    const disagree = agree ? `WHEN NOT ${agree(index)} THEN NULL ` : "";
    return {
      column,
      initial: agree ? `CASE WHEN ${agree(index)} THEN ${value} END` : value,
      next: `CASE ${disagree}WHEN s.${column} IS NULL AND NOT EXISTS (SELECT 1 FROM ${entries} owned WHERE owned.session_id = ${sessionId}) THEN ${value} WHEN s.${column} IS NOT DISTINCT FROM ${value} THEN s.${column} ELSE NULL END`,
    };
  });
}
