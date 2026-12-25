/** The stored tool results of both SQL stores: one row for each result, owned and deleted with its session. */
import { type OwnershipScope, SessionNotFoundError, type SessionStore } from "@arnilo/prism";
import { type ContentCodec, decodeRow, encodeRow, plainRow } from "./codec.js";
import { sqlParams } from "./dialect.js";
import type { StoreDriver } from "./driver.js";
import type { StoreTables } from "./query-builders.js";
import { ownershipColumns } from "./query-semantics.js";

const TABLE = "prism_tool_results";
/** The fixed shape also keeps the row id `<ref>:<sessionId>` unique for each pair. */
const REF = /^prism-result:[0-9a-f]{32}$/;

interface ToolResultRow {
  readonly id: string;
  readonly tenant_id: string | null;
  readonly content: string;
}

/** `putToolResult` and `readToolResult` of a session store. `driver` must be the primary: a replica can miss a row just written. */
export function createSqlToolResults(
  driver: StoreDriver,
  tables: StoreTables,
  codec: ContentCodec | undefined,
): Required<Pick<SessionStore, "putToolResult" | "readToolResult">> {
  /** The session row `s` of a session that has entries, when each of them is in `ownership`. */
  const inScope = (bind: (value: unknown) => string, sessionId: string, ownership: OwnershipScope = {}) =>
    [
      `s.id = ${bind(sessionId)}`,
      ...ownershipColumns(ownership).map(([column, value]) => `s.${column} = ${bind(value)}`),
      `EXISTS (SELECT 1 FROM ${tables.entries} e WHERE e.session_id = s.id)`,
    ].join(" AND ");

  return {
    async putToolResult({ ref, sessionId, toolCallId, body, ownership }) {
      if (!REF.test(ref)) throw new TypeError("Invalid tool result ref");
      const lookup = sqlParams(driver.dialect);
      const session = await driver.get<Record<"tenant_id" | "account_id" | "user_id", string | null>>(
        `SELECT s.tenant_id, s.account_id, s.user_id FROM ${tables.sessions} s WHERE ${inScope(lookup.bind, sessionId, ownership)}`,
        lookup.values,
      );
      if (!session) throw new SessionNotFoundError(sessionId);
      const plain = {
        id: `${ref}:${sessionId}`,
        session_id: sessionId,
        ref,
        tool_call_id: toolCallId,
        tenant_id: session.tenant_id,
        account_id: session.account_id,
        user_id: session.user_id,
        content: body,
        created_at: new Date().toISOString(),
      };
      const row = codec ? await encodeRow(codec, TABLE, plain) : plainRow(TABLE, plain);
      const insert = sqlParams(driver.dialect);
      const values = Object.values(row).map(insert.bind).join(", ");
      // Checked again with the insert: the session can change or go while a key service encrypts the body.
      const { changes } = await driver.run(
        `INSERT INTO ${tables.toolResults} (${Object.keys(row).join(", ")})
         SELECT ${values} FROM ${tables.sessions} s WHERE ${inScope(insert.bind, sessionId, ownership)}
         ON CONFLICT DO NOTHING`,
        insert.values,
      );
      if (changes > 0) return;
      const stored = sqlParams(driver.dialect);
      const taken = await driver.get(`SELECT 1 FROM ${tables.toolResults} WHERE id = ${stored.bind(row.id)}`, stored.values);
      throw taken ? new Error(`Duplicate tool result ref: ${ref}`) : new SessionNotFoundError(sessionId);
    },

    async readToolResult({ ref, sessionId, ownership }) {
      if (!REF.test(ref)) return undefined;
      const params = sqlParams(driver.dialect);
      const row = await driver.get<ToolResultRow>(
        `SELECT r.id, r.tenant_id, r.content FROM ${tables.toolResults} r JOIN ${tables.sessions} s ON s.id = r.session_id
         WHERE r.ref = ${params.bind(ref)} AND ${inScope(params.bind, sessionId, ownership)}`,
        params.values,
      );
      if (!row) return undefined;
      return (codec ? await decodeRow(codec, TABLE, row) : plainRow(TABLE, row)).content;
    },
  };
}
