/**
 * Archive before delete: a retention policy that names an `archiveStore` has each session written to that host
 * archive, and the session is deleted only when the archive answers the same SHA-256.
 *
 * The archive holds the stored rows as they are, read by the lifecycle store's own driver and never through a
 * content codec, so an encrypted column stays encrypted in it.
 */
import { createHash } from "node:crypto";
import type { OwnershipScope, RetentionPolicy, SessionEntry } from "@arnilo/prism";
import { isRecord } from "@arnilo/prism/util";
import { CONTENT_COLUMNS, type ContentCodec, type ContentTable, decodeRow, plainRow } from "./codec.js";
import type { StoreDriver } from "./driver.js";
import { heldSessionsSql } from "./holds.js";
import { createSessionRowMappers, type SessionEntryRow } from "./index.js";
import { PersistenceLifecycleError } from "./lifecycle.js";
import type { SqlLifecycleStoreOptions, SqlSessionDeleteOutcome } from "./lifecycle-store.js";
import { PERSISTENCE_SCHEMA_VERSION } from "./persistence-schema.js";
import type { StoreTables } from "./query-builders.js";
import {
  type StoredSessionState,
  sessionEvaluationsWhere,
  sessionFeedbackWhere,
  sessionRunsDigest,
  sessionRunsSql,
} from "./session-state.js";

/** The first line of every archive names this format. A change that an old reader cannot read gets a new name. */
export const SESSION_ARCHIVE_FORMAT = "prism-session-archive-v2";
/** The format without stored tool results. It is still read. */
const ARCHIVE_FORMAT_V1 = "prism-session-archive-v1";
type SessionArchiveFormat = typeof SESSION_ARCHIVE_FORMAT | typeof ARCHIVE_FORMAT_V1;

/** One session to archive. The owner fields are absent for a session that has none. */
export interface RetentionArchiveItem extends OwnershipScope {
  readonly sessionId: string;
  /** The policy that names the archive. */
  readonly policyId: string;
  readonly format: typeof SESSION_ARCHIVE_FORMAT;
  /** The whole archive: JSON lines in UTF-8. `readSessionArchive` reads it. */
  readonly bytes: Uint8Array;
  /** Lower-case hex SHA-256 of `bytes`. The same stored rows always give the same bytes. */
  readonly sha256: string;
  readonly signal?: AbortSignal;
}

/** Where the archive keeps the session, and the SHA-256 of what it stored. */
export interface RetentionArchiveReceipt {
  readonly ref: string;
  /** Lower-case hex, computed by the archive from what it stored. The session is deleted only when it matches. */
  readonly sha256: string;
}

/** A host's archive. Resolve only when the bytes are stored durably: the session is deleted right after. */
export interface RetentionArchive {
  write(item: RetentionArchiveItem): Promise<RetentionArchiveReceipt>;
}

/** Archives by the name a policy's `archiveStore` uses, or a function that looks one up at each use. */
export type RetentionArchives = Readonly<Record<string, RetentionArchive>> | ((name: string) => RetentionArchive | undefined);

/** The archive called `name`. An unknown name throws: a policy that wants an archive never deletes without it. */
export function resolveRetentionArchive(archives: RetentionArchives | undefined, name: string): RetentionArchive {
  const archive = typeof archives === "function" ? archives(name) : archives && Object.hasOwn(archives, name) ? archives[name] : undefined;
  if (typeof archive?.write !== "function") {
    throw new PersistenceLifecycleError(`retention archive "${name}" is not registered`, "ERR_PRISM_LIFECYCLE_ARCHIVE_UNKNOWN");
  }
  return archive;
}

/** The archived ledger tables, by the name {@link SessionArchive.ledger} gives them. */
const LEDGER_TABLES = {
  runs: "prism_runs",
  events: "prism_agent_events",
  toolCalls: "prism_tool_calls",
  toolResults: "prism_tool_results",
  usage: "prism_usage",
  evaluations: "prism_evaluations",
  feedback: "prism_run_feedback",
} as const;
type LedgerName = keyof typeof LEDGER_TABLES;
const LEDGER_NAMES = Object.keys(LEDGER_TABLES) as LedgerName[];

const SESSION_TABLE = "prism_sessions";
const ENTRY_TABLE = "prism_session_entries";

/** A stored row with the database's own column names and values. */
export type StoredRow = Readonly<Record<string, unknown>>;

/** The rows a session delete removes, each table in the order it was written. Search and sequence rows are derived and left out. */
function archiveQueries(driver: StoreDriver, tables: StoreTables): readonly (readonly [table: string, sql: string])[] {
  const sqlite = driver.dialect.name === "sqlite";
  // Every statement has one parameter, used more than once.
  const session = sqlite ? "?1" : "$1";
  const ledger: Record<Exclude<LedgerName, "runs">, readonly [where: string, order: string]> = {
    events: [`session_id = ${session}`, "position, id"],
    toolCalls: [`session_id = ${session}`, "started_at, id"],
    toolResults: [`session_id = ${session}`, "created_at, id"],
    usage: [`session_id = ${session}`, "recorded_at, id"],
    evaluations: [sessionEvaluationsWhere(tables, session), "created_at, id"],
    feedback: [sessionFeedbackWhere(tables, session), "created_at, id"],
  };
  return [
    [SESSION_TABLE, `SELECT * FROM ${tables.sessions} WHERE id = ${session}`],
    [ENTRY_TABLE, `SELECT * FROM ${tables.entries} WHERE session_id = ${session} ORDER BY ${sqlite ? "rowid" : "seq"}`],
    ...LEDGER_NAMES.map((name) => {
      if (name === "runs") return [LEDGER_TABLES[name], sessionRunsSql(tables, session)] as const;
      const [where, order] = ledger[name];
      return [LEDGER_TABLES[name], `SELECT * FROM ${tables[name]} WHERE ${where} ORDER BY ${order}`] as const;
    }),
  ];
}

/** What {@link createArchivingDelete} did with one session. */
export interface ArchivingDeleteOutcome {
  readonly outcome: SqlSessionDeleteOutcome;
  /** The archive was written first. With an outcome other than `"deleted"`, the archive keeps a copy of a live session. */
  readonly archived: boolean;
}

/**
 * The delete that retention uses: with `policy.archiveStore`, check holds, read the rows, write the archive and
 * compare its digest; then the store's own delete, which checks the hold and `session` again. No transaction or lock
 * is open while the host's archive works, so a session that changed meanwhile is `"changed"` and stays.
 */
export function createArchivingDelete(driver: StoreDriver, options: SqlLifecycleStoreOptions) {
  const { tables } = options;
  const queries = archiveQueries(driver, tables);
  const heldSql = `${heldSessionsSql(driver.dialect, tables, driver.dialect.name === "sqlite" ? "?1" : "$1")} LIMIT 1`;

  /** Answers the digest of the runs it archived. */
  async function archiveSession(session: StoredSessionState, policyId: string, name: string, signal?: AbortSignal): Promise<string> {
    const archive = resolveRetentionArchive(options.archives, name);
    const { bytes, runsDigest } = await exportRows(session, policyId);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const { tenantId, accountId, userId } = session;
    let receipt: RetentionArchiveReceipt;
    try {
      receipt = await archive.write({
        ...(tenantId === undefined ? {} : { tenantId }),
        ...(accountId === undefined ? {} : { accountId }),
        ...(userId === undefined ? {} : { userId }),
        sessionId: session.id,
        policyId,
        format: SESSION_ARCHIVE_FORMAT,
        bytes,
        sha256,
        ...(signal === undefined ? {} : { signal }),
      });
    } catch {
      // The host's own message can hold a URL or a credential, so only the code goes on.
      throw new PersistenceLifecycleError(`retention archive "${name}" failed`, "ERR_PRISM_LIFECYCLE_ARCHIVE_FAILED");
    }
    if (receipt?.sha256 !== sha256) {
      throw new PersistenceLifecycleError(`retention archive "${name}" answered another digest`, "ERR_PRISM_LIFECYCLE_ARCHIVE_DIGEST");
    }
    return runsDigest;
  }

  async function exportRows(session: StoredSessionState, policyId: string): Promise<{ bytes: Uint8Array; runsDigest: string }> {
    const lines: Buffer[] = [];
    let runsDigest = "";
    const counts: Record<string, number> = {};
    for (const [table, sql] of queries) {
      const rows = await driver.all(sql, [session.id]);
      counts[table] = rows.length;
      if (table === LEDGER_TABLES.runs) runsDigest = sessionRunsDigest(rows);
      for (const row of rows) lines.push(Buffer.from(`${JSON.stringify({ table, row })}\n`, "utf8"));
    }
    // No time of writing: the same rows give the same bytes, so a second write after a failed delete is the same object.
    const header: ArchiveHeader = {
      format: SESSION_ARCHIVE_FORMAT,
      store: driver.dialect.name,
      schemaVersion: PERSISTENCE_SCHEMA_VERSION,
      sessionId: session.id,
      policyId,
      rows: counts,
    };
    return { bytes: Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`, "utf8"), ...lines]), runsDigest };
  }

  return async function archiveAndDelete(
    session: StoredSessionState,
    policy: Pick<RetentionPolicy, "id" | "archiveStore"> | undefined,
    context: { readonly scope?: OwnershipScope; readonly checkScope?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<ArchivingDeleteOutcome> {
    const archiveStore = policy?.archiveStore;
    const archived = policy !== undefined && archiveStore !== undefined;
    let expected = session;
    if (archived) {
      if (await driver.get(heldSql, [session.id])) return { outcome: "held", archived: false };
      expected = { ...session, runsDigest: await archiveSession(session, policy.id, archiveStore, context.signal) };
    }
    const outcome = await options.deleteSession(session.id, {
      scope: context.scope ?? {},
      checkScope: context.checkScope ?? false,
      expected,
    });
    return { outcome, archived };
  };
}

interface ArchiveHeader {
  readonly format: SessionArchiveFormat;
  readonly store: "sqlite" | "postgres";
  readonly schemaVersion: number;
  readonly sessionId: string;
  readonly policyId: string;
  /** Rows per table, so a cut-off archive is refused. */
  readonly rows: Readonly<Record<string, number>>;
}

export interface ReadSessionArchiveOptions {
  /** The codec of the store that wrote the archive. Without it, an archive with encrypted values is refused. */
  readonly codec?: ContentCodec;
}

/** A session read back from its archive. */
export interface SessionArchive {
  readonly format: SessionArchiveFormat;
  readonly store: "sqlite" | "postgres";
  readonly schemaVersion: number;
  readonly sessionId: string;
  readonly policyId: string;
  /** The `prism_sessions` row. */
  readonly session: StoredRow;
  /** The entries in append order, as `importSession` takes them. Empty for a session that had none. */
  readonly entries: readonly SessionEntry[];
  /** The other rows of the session, for audit. No store imports them. */
  readonly ledger: Readonly<Record<LedgerName, readonly StoredRow[]>>;
}

/**
 * Reads what a {@link RetentionArchive} got. It checks the format, the row counts and that every entry belongs to the
 * session, and throws `ERR_PRISM_LIFECYCLE_ARCHIVE_INVALID` without any archived text. An encrypted value throws
 * `ERR_PRISM_PERSISTENCE_ENCRYPTED` without a codec, and the codec's own error when it cannot be decrypted. Compare the
 * SHA-256 yourself before you trust the bytes.
 */
export async function readSessionArchive(bytes: Uint8Array | string, options: ReadSessionArchiveOptions = {}): Promise<SessionArchive> {
  const text = typeof bytes === "string" ? bytes : new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  const lines = text.split("\n");
  if (lines.pop() !== "") throw invalid("the last line is cut off");
  const header = parseLine(lines[0] ?? "", 1) as Partial<ArchiveHeader>;
  const { format } = header;
  if (format !== SESSION_ARCHIVE_FORMAT && format !== ARCHIVE_FORMAT_V1) {
    throw invalid(`the first line does not name ${SESSION_ARCHIVE_FORMAT} or ${ARCHIVE_FORMAT_V1}`);
  }
  const { store, schemaVersion, sessionId, policyId, rows: counts } = header;
  if (
    (store !== "sqlite" && store !== "postgres") ||
    typeof schemaVersion !== "number" ||
    typeof sessionId !== "string" ||
    typeof policyId !== "string" ||
    !isRecord(counts)
  ) {
    throw invalid("the header is not complete");
  }

  const rows = new Map<string, StoredRow[]>([SESSION_TABLE, ENTRY_TABLE, ...Object.values(LEDGER_TABLES)].map((table) => [table, []]));
  if (format === ARCHIVE_FORMAT_V1) rows.delete(LEDGER_TABLES.toolResults);
  for (let index = 1; index < lines.length; index++) {
    const { table, row } = parseLine(lines[index] ?? "", index + 1);
    const list = typeof table === "string" ? rows.get(table) : undefined;
    if (!list || !isRecord(row)) throw invalid(`line ${index + 1} is not a stored row`);
    list.push(await readRow(table as string, row, options.codec));
  }
  for (const [table, list] of rows) {
    if (counts[table] !== list.length) throw invalid(`${table} does not have the number of rows in the header`);
  }
  const [session] = rows.get(SESSION_TABLE) ?? [];
  if (session?.id !== sessionId) throw invalid("the session row is missing");
  const entries = (rows.get(ENTRY_TABLE) ?? []).map((row, index) => {
    if (row.session_id !== sessionId || typeof row.id !== "string") throw invalid(`entry ${index + 1} is not of this session`);
    return decodeEntry(row, index);
  });
  const ledger = Object.fromEntries(
    LEDGER_NAMES.map((name) => [name, rows.get(LEDGER_TABLES[name]) ?? []]),
  ) as unknown as SessionArchive["ledger"];
  return { format, store, schemaVersion, sessionId, policyId, session, entries, ledger };
}

async function readRow(table: string, row: StoredRow, codec: ContentCodec | undefined): Promise<StoredRow> {
  if (!Object.hasOwn(CONTENT_COLUMNS, table)) return row;
  return codec ? decodeRow(codec, table as ContentTable, row) : plainRow(table as ContentTable, row);
}

function decodeEntry(row: StoredRow, index: number): SessionEntry {
  // An entry has no `redacted` flag, so the codec of that flag is never called.
  const mappers = createSessionRowMappers<boolean>({ encode: (value) => value, decode: (value) => value });
  try {
    return mappers.rowToSessionEntry(row as unknown as SessionEntryRow);
  } catch {
    // The parser's message can quote the stored text.
    throw invalid(`entry ${index + 1} cannot be read`);
  }
}

function parseLine(line: string, number: number): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    value = undefined;
  }
  if (!isRecord(value)) throw invalid(`line ${number} is not a JSON object`);
  return value;
}

const invalid = (reason: string) =>
  new PersistenceLifecycleError(`invalid session archive: ${reason}`, "ERR_PRISM_LIFECYCLE_ARCHIVE_INVALID");
