/**
 * Plan 261 Task 15: what differs between the SQLite and Postgres stores' query text, as one object per dialect.
 * The shared builders (`query-builders.ts`) write every query once and call these for the parts the two SQL
 * dialects spell differently. Identifiers passed in are always the stores' own table and column constants; every
 * value goes through {@link SqlParams.bind}, never into the text.
 */
export interface StoreDialect {
  readonly name: "sqlite" | "postgres";
  /** The placeholder for the 1-based parameter `index`: `?` (SQLite binds by position) or `$index`. */
  param(index: number): string;
  /** Equality that treats two NULLs as equal: `column IS param` / `column IS NOT DISTINCT FROM param`. */
  nullSafeEq(column: string, param: string): string;
  /** The text value of the top-level `key` of a JSON text column. `key` is a constant, never a value. */
  jsonText(column: string, key: string): string;
  /** The JSON array text column holds `value` as an element. */
  jsonArrayHas(params: SqlParams, column: string, value: string): string;
  /** The JSON text column's top-level object has `key` (SQLite also requires a non-null value, as it always has). */
  jsonHasKey(params: SqlParams, column: string, key: string): string;
  /** The `member` object of a JSON text column maps `key` to `value`. `member` is a constant. */
  jsonMemberEquals(params: SqlParams, column: string, member: string, key: string, value: unknown): string;
  /** `needle` occurs in the text column. */
  contains(params: SqlParams, column: string, needle: string): string;
  /** `LIMIT … OFFSET …`; an undefined `limit` reads to the end. */
  limitOffset(params: SqlParams, limit: number | undefined, offset: number): string;
  /**
   * The `branch_path(id …)` recursive CTE from the seed entry up through its ancestors in one session. `seedWhere`
   * is the seed row's condition (it binds the leaf, session and owner parameters); `sessionParam` binds the session
   * the walk stays in. SQLite walks by primary key through the carried `parent_id` (`+parent.session_id` keeps the
   * planner off the `(session_id, id)` index); Postgres joins the current row.
   */
  ancestorsCte(entries: string, seedWhere: string, sessionParam: string): string;
}

/** Positional parameters for one statement: `bind` appends a value and answers its placeholder. */
export interface SqlParams {
  readonly dialect: StoreDialect;
  readonly values: unknown[];
  bind(value: unknown): string;
}

/** A parameter list for one statement; `initial` holds parameters the caller already wrote placeholders for. */
export function sqlParams(dialect: StoreDialect, initial: readonly unknown[] = []): SqlParams {
  const values: unknown[] = [...initial];
  return {
    dialect,
    values,
    bind(value) {
      values.push(value);
      return dialect.param(values.length);
    },
  };
}

const JSON_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** JSON keys reach the SQL text only as constants; refuse anything that is not a plain identifier. */
function constantKey(key: string): string {
  if (!JSON_KEY.test(key)) throw new TypeError(`Invalid constant JSON key: ${key}`);
  return key;
}

export const sqliteDialect: StoreDialect = Object.freeze({
  name: "sqlite" as const,
  param: () => "?",
  nullSafeEq: (column: string, param: string) => `${column} IS ${param}`,
  jsonText: (column: string, key: string) => `json_extract(${column}, '$.${constantKey(key)}')`,
  jsonArrayHas: (params: SqlParams, column: string, value: string) =>
    `EXISTS (SELECT 1 FROM json_each(${column}) WHERE value = ${params.bind(value)})`,
  jsonHasKey: (params: SqlParams, column: string, key: string) => `json_extract(${column}, ${params.bind(`$.${key}`)}) IS NOT NULL`,
  jsonMemberEquals: (params: SqlParams, column: string, member: string, key: string, value: unknown) =>
    `EXISTS (SELECT 1 FROM json_each(${column}, '$.${constantKey(member)}') WHERE key = ${params.bind(key)} AND value = ${params.bind(value)})`,
  contains: (params: SqlParams, column: string, needle: string) => `instr(${column}, ${params.bind(needle)}) > 0`,
  limitOffset: (params: SqlParams, limit: number | undefined, offset: number) =>
    `LIMIT ${params.bind(limit ?? -1)} OFFSET ${params.bind(offset)}`,
  ancestorsCte: (entries: string, seedWhere: string, sessionParam: string) => `WITH RECURSIVE branch_path(id, parent_id) AS (
          SELECT seed.id, seed.parent_id FROM ${entries} seed WHERE ${seedWhere}
          UNION ALL
          SELECT parent.id, parent.parent_id FROM branch_path bp
          JOIN ${entries} parent ON parent.id = bp.parent_id
          WHERE +parent.session_id = ${sessionParam}
        )`,
});

export const postgresDialect: StoreDialect = Object.freeze({
  name: "postgres" as const,
  param: (index: number) => `$${index}`,
  nullSafeEq: (column: string, param: string) => `${column} IS NOT DISTINCT FROM ${param}`,
  jsonText: (column: string, key: string) => `${column}::jsonb ->> '${constantKey(key)}'`,
  jsonArrayHas: (params: SqlParams, column: string, value: string) => `${column}::jsonb @> ${params.bind(JSON.stringify([value]))}::jsonb`,
  jsonHasKey: (params: SqlParams, column: string, key: string) => `(${column} IS NOT NULL AND (${column}::jsonb) ? ${params.bind(key)})`,
  jsonMemberEquals: (params: SqlParams, column: string, member: string, key: string, value: unknown) =>
    `${column}::jsonb->'${constantKey(member)}'->>${params.bind(key)} = ${params.bind(value)}`,
  contains: (params: SqlParams, column: string, needle: string) => `position(${params.bind(needle)} in ${column}) > 0`,
  limitOffset: (params: SqlParams, limit: number | undefined, offset: number) =>
    `LIMIT ${params.bind(limit ?? null)} OFFSET ${params.bind(offset)}`,
  ancestorsCte: (entries: string, seedWhere: string, sessionParam: string) => `WITH RECURSIVE branch_path(id) AS (
          SELECT seed.id FROM ${entries} seed WHERE ${seedWhere}
          UNION ALL
          SELECT parent.id FROM branch_path bp
          JOIN ${entries} current ON current.id = bp.id
          JOIN ${entries} parent ON parent.id = current.parent_id AND parent.session_id = current.session_id
          WHERE current.session_id = ${sessionParam}
        )`,
});
