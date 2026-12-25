/**
 * What a retention delete saw of a session when it decided to delete it. The store's delete reads the same values
 * again inside its transaction and leaves the session alone when one differs.
 */
import { createHash } from "node:crypto";
import type { OwnershipScope } from "@arnilo/prism";
import type { StoreTables } from "./query-builders.js";

/** A session's activity, owner and retention settings, and how many rows it owns, at one moment. */
export interface StoredSessionState extends OwnershipScope {
  readonly id: string;
  readonly updatedAt: string;
  readonly expiresAt?: string;
  readonly retentionPolicyId?: string;
  readonly version: number;
  /** An entry with an older timestamp does not move `updatedAt`, so the rows are counted too. */
  readonly entryCount: number;
  /** Runs, finished runs, events, tool calls, stored tool results, usage and feedback of the session, added up. */
  readonly ledgerCount: number;
  /** Counted alone: an evaluation has no foreign key, so no row lock keeps a new one out (see the Postgres delete). */
  readonly evaluationCount: number;
  /** {@link sessionRunsDigest} of the runs in the archive. Only a delete that archived the session has it. */
  readonly runsDigest?: string;
}

/** The feedback and evaluation rows a session delete removes, as conditions on the session id expression. */
export const sessionFeedbackWhere = (tables: StoreTables, session: string) =>
  `run_id IN (SELECT id FROM ${tables.runs} WHERE session_id = ${session})`;
export const sessionEvaluationsWhere = (tables: StoreTables, session: string) =>
  `session_id = ${session} OR ${sessionFeedbackWhere(tables, session)}`;

/** The select list of a {@link StoredSessionState} over session alias `s`; every count is an index lookup by session or run. */
export function sessionStateColumns(tables: StoreTables): string {
  const count = (table: string, where = "session_id = s.id") => `(SELECT COUNT(*) FROM ${table} WHERE ${where})`;
  const ledger = [
    // A run row is updated when the run ends, so a finished run counts twice.
    `(SELECT COUNT(*) + COUNT(finished_at) FROM ${tables.runs} WHERE session_id = s.id)`,
    count(tables.events),
    count(tables.toolCalls),
    count(tables.toolResults),
    count(tables.usage),
    count(tables.feedback, sessionFeedbackWhere(tables, "s.id")),
  ];
  return `s.id, s.tenant_id, s.account_id, s.user_id, s.updated_at, s.expires_at, s.retention_policy_id, s.version,
         ${count(tables.entries)} AS entry_count, ${ledger.join(" + ")} AS ledger_count,
         ${count(tables.evaluations, sessionEvaluationsWhere(tables, "s.id"))} AS evaluation_count`;
}

/** The state of the session whose id is the placeholder `session`. */
export const sessionStateSql = (tables: StoreTables, session: string) =>
  `SELECT ${sessionStateColumns(tables)} FROM ${tables.sessions} s WHERE s.id = ${session}`;

export function rowToSessionState(row: Record<string, unknown>): StoredSessionState {
  const text = (value: unknown) => (value == null ? undefined : String(value));
  return {
    id: String(row.id),
    tenantId: text(row.tenant_id),
    accountId: text(row.account_id),
    userId: text(row.user_id),
    updatedAt: String(row.updated_at),
    expiresAt: text(row.expires_at),
    retentionPolicyId: text(row.retention_policy_id),
    version: Number(row.version),
    entryCount: Number(row.entry_count),
    ledgerCount: Number(row.ledger_count),
    evaluationCount: Number(row.evaluation_count),
  };
}

/** The runs of the session whose id is the placeholder `session`, in the order of the archive. */
export const sessionRunsSql = (tables: StoreTables, session: string) =>
  `SELECT * FROM ${tables.runs} WHERE session_id = ${session} ORDER BY started_at, id`;

/** A run is the one ledger row that a later write can change without a new row, so its content is compared too. */
export const sessionRunsDigest = (runs: readonly unknown[]) => createHash("sha256").update(JSON.stringify(runs)).digest("hex");

/** Nothing the state records has changed between `before` and `after`. `runs` are the rows of {@link sessionRunsSql} now. */
export function sameSessionState(before: StoredSessionState, after: StoredSessionState, runs: () => readonly unknown[]): boolean {
  return (
    (Object.keys(after) as (keyof StoredSessionState)[]).every((key) => before[key] === after[key]) &&
    (before.runsDigest === undefined || before.runsDigest === sessionRunsDigest(runs()))
  );
}
