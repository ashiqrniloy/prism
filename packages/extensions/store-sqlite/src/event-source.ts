import type { Database } from "bun:sqlite";
import type { AgentEventSourceOptions } from "@arnilo/prism";
import {
  type ContentCodec,
  createSqlAgentEventSource,
  EVERY_EVENT_WAKE,
  EventWakeHub,
  resolveEventSourceLimits,
  type SqlAgentEventSource,
} from "@arnilo/prism-extensions/store-codecs";
import { createSqliteDriver } from "./driver.js";
import { createSqliteEventAppend, SqliteEventSequenceError } from "./ledger.js";
import { sqliteRows } from "./store-context.js";
import { DEFAULT_EVENT_POLL_INTERVAL_MS } from "./types.js";

export interface SqliteAgentEventSourceOptions {
  /** `maxQueuedEvents` and `reconnect*Ms` do not apply: this source has no queue and no connection to lose. */
  readonly limits?: AgentEventSourceOptions;
  /** Reuse this secret to make run cursors valid in another process. Tail cursors need none. */
  readonly cursorSecret?: string | Uint8Array;
  /** Encrypts and decrypts the events. Give it when the store that owns the table has `encryption`. */
  readonly codec?: ContentCodec;
}

/** `persistence.events`: the durable event source, the tenant tail and event retention. */
export interface SqliteAgentEventSource extends SqlAgentEventSource {
  /** Ends every subscription and tail with `ERR_PRISM_AGENT_EVENT_SOURCE_CLOSED`. The database stays open. */
  close(): void;
}

/**
 * The durable event source over a migrated database. SQLite has no notification that crosses processes, so a waiting
 * subscriber or tail reads again every `pollIntervalMs`; without one, nothing runs.
 */
export function createSqliteAgentEventSource(db: Database, options: SqliteAgentEventSourceOptions = {}): SqliteAgentEventSource {
  const limits = resolveEventSourceLimits(options.limits ?? {}, DEFAULT_EVENT_POLL_INTERVAL_MS);
  const hub = new EventWakeHub(limits.maxSubscribers);
  const append = createSqliteEventAppend(db, options.codec);
  const driver = createSqliteDriver(db);
  const source = createSqlAgentEventSource<number>(driver, {
    eventsTable: "prism_agent_events",
    holdsTable: "prism_legal_holds",
    limits,
    cursorSecret: options.cursorSecret,
    toRecord: sqliteRows.rowToAgentEventRecord,
    codec: options.codec,
    // The run ledger stores events of any size and time format in this table, and a reader must get them.
    strictRows: false,
    assertOpen: () => hub.assertOpen(),
    insert: async (record, expected) => append(record, expected),
    insertConflict(error) {
      if (error instanceof SqliteEventSequenceError) return "sequence";
      return error instanceof Error && error.message.startsWith("UNIQUE constraint failed: prism_agent_events.") ? "duplicate" : undefined;
    },
    // A delete is one statement, so the write lock orders it with every hold. The batches of a sweep would otherwise
    // follow each other without a pause: this one lets the process do other work, and see an abort, in between.
    async deleteUnheld(sql, params) {
      const { changes } = await driver.run(sql, params);
      await new Promise((resolve) => setImmediate(resolve));
      return changes;
    },
    olderThanSql: (column, param) => `julianday(${column}) < julianday(${param} / 1000.0, 'unixepoch')`,
    openWake: async (run, signal) => hub.open(run ? JSON.stringify([run.sessionId, run.runId]) : EVERY_EVENT_WAKE, signal),
    keepAlive: true,
    // One writer at a time takes positions, so every committed position is settled. This connection also sees its own
    // open transaction, whose events can still be rolled back and their positions used again: read after it ends.
    settledPosition: async (_tenantId, newest) => (db.inTransaction ? undefined : newest()),
  });
  return { ...source, close: () => hub.close() };
}
