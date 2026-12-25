import {
  type AgentEventEnvelope,
  type AgentEventRecord,
  type AgentEventSource,
  AgentEventSourceError,
  type AgentEventSourcePage,
  type DurableAgentEventRecord,
  isTerminalAgentEventType,
} from "@arnilo/prism";
import { type ContentCodec, decodeRow, isPermanentEncryptionError, plainRow } from "./codec.js";
import { sqlParams } from "./dialect.js";
import type { StoreDriver } from "./driver.js";
import {
  type AgentEventSourceLimits,
  bounded,
  createRunCursorCodec,
  encodeTailCursor,
  inputError,
  type NormalizedEventRead,
  normalizeEventOwnership,
  normalizeEventRead,
  normalizeEventRecord,
  normalizeTailRead,
  parseEventTimestamp,
  retentionError,
  sameEventRecord,
  storedEvent,
  throwIfEventReadAborted,
} from "./event-records.js";
import type { EventWakeSubscription } from "./event-wakes.js";
import { anyHoldSql, eventHoldKeys, heldSql, notHeldSql } from "./holds.js";
import type { AgentEventRow, SessionRowMappers } from "./index.js";

const EVENTS = "prism_agent_events";
const DEFAULT_CLEANUP_BATCH = 100;
const DEFAULT_SWEEP_BATCH = 1_000;
const DAY_MS = 86_400_000;
/** The end of the year 9999: the text of a later time does not sort. */
const LAST_SORTABLE_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

/** Where to start a tenant tail and how much to read at a time. */
export interface TenantEventTailRead {
  readonly tenantId: string;
  /** The `cursor` of the last event the consumer finished. Without it the tail starts at the oldest stored event. */
  readonly after?: string;
  /** Events per read, at most the host's `maxPageSize` (the default). It does not limit the tail. */
  readonly limit?: number;
  /** Ends the tail: the pending `next()` rejects with the signal's reason. */
  readonly signal?: AbortSignal;
}

/** Host only: change-data-capture over every run of one tenant. Never put it on a tool or a remote method. */
export interface TenantEventTail {
  /**
   * Every redacted event of the tenant in append order, across runs, users and accounts: the stored ones, then new
   * ones as they are appended. It does not end by itself. Store `cursor` after the event is processed; a restart then
   * repeats at most the events after it. An event that retention deletes before it is read is skipped silently.
   */
  tail(input: TenantEventTailRead): AsyncIterable<AgentEventEnvelope>;
}

/** What a bulk event delete did. */
export interface HeldEventDeletion {
  readonly deleted: number;
  readonly skippedHeld: number;
}

/** The durable event source both SQL stores build: the kernel contract, the tenant tail and retention. */
export interface SqlAgentEventSource extends AgentEventSource, TenantEventTail {
  /** `skippedHeld` counts every matching event a legal hold keeps, not only one batch. */
  cleanup(input: Parameters<AgentEventSource["cleanup"]>[0]): Promise<HeldEventDeletion>;
  /**
   * Host only. Enforces retention across all tenants, including unredacted ledger events. `skippedHeld` counts the
   * events past a limit that a legal hold keeps; it is 0 when `signal` stopped the sweep before the count.
   */
  sweep(input?: { limit?: number; signal?: AbortSignal }): Promise<HeldEventDeletion>;
}

/** What a store brings to {@link createSqlAgentEventSource}. Relation names are the store's own, already qualified. */
export interface SqlAgentEventSourceOptions<R> {
  readonly eventsTable: string;
  readonly holdsTable: string;
  readonly limits: AgentEventSourceLimits;
  readonly cursorSecret?: string | Uint8Array;
  readonly toRecord: SessionRowMappers<R>["rowToAgentEventRecord"];
  /** Decrypts the rows of an encrypted store. `insert` encrypts. The size limit applies to the plaintext. */
  readonly codec?: ContentCodec;
  /** Apply the append rules to rows again when a page reads them. A store whose ledger writes wider rows sets `false`. */
  readonly strictRows: boolean;
  /** Throws the closed error once the source is closed. */
  readonly assertOpen: () => void;
  /** Stores the event at the next sequence of its run, which must be `expected` when given, and answers it. */
  readonly insert: (record: AgentEventRecord, expected: number | undefined) => Promise<number>;
  /** Why {@link insert} failed: the id or sequence is taken, or the sequence is not the next one. */
  readonly insertConflict: (error: unknown) => "duplicate" | "sequence" | undefined;
  /** Runs one delete batch so that it sees every hold placed before it, and answers the rows it deleted. */
  readonly deleteUnheld: (sql: string, params: readonly unknown[]) => Promise<number>;
  /** The event timestamp `column` is before the epoch milliseconds in `param`. */
  readonly olderThanSql: (column: string, param: string) => string;
  /** Opens the wake of one run, or of every event for a tail. */
  readonly openWake: (
    run: { readonly sessionId: string; readonly runId: string } | undefined,
    signal?: AbortSignal,
  ) => Promise<EventWakeSubscription>;
  /** A waiting consumer keeps the process running (see {@link EventWakeSubscription.wait}). */
  readonly keepAlive: boolean;
  /**
   * Answers what `newest` answers (the tenant's newest stored position), but only once every append that got a lower
   * position has finished. A tail reads up to it, so it never passes an event that is still being written.
   * `undefined` means nothing to read yet.
   */
  readonly settledPosition: (tenantId: string, newest: () => Promise<number | undefined>) => Promise<number | undefined>;
}

interface FollowPage<Cursor> {
  readonly items: Iterable<{ readonly item: AgentEventEnvelope; readonly after: Cursor }>;
  /** `"more"` reads again at once, `"wait"` waits for a wake, `"end"` ends the iteration. */
  readonly then: "more" | "wait" | "end";
}

type TailRow<R> = AgentEventRow<R> & { readonly position: string | number };

/** Append, page, subscribe, tail, cleanup and sweep over the shared event table, on either SQL store. */
export function createSqlAgentEventSource<R>(driver: StoreDriver, options: SqlAgentEventSourceOptions<R>): SqlAgentEventSource {
  const { dialect } = driver;
  const { eventsTable: events, holdsTable: holds, limits, toRecord, codec, assertOpen, deleteUnheld } = options;
  const held = heldSql(dialect, holds, eventHoldKeys("e."));
  const notHeld = notHeldSql(dialect, holds, eventHoldKeys("e."));
  // The form both planners match to the partial index of redacted events.
  const redacted = dialect.name === "sqlite" ? "redacted = 1" : "redacted = TRUE";
  const maxStoredBytes = options.strictRows ? limits.maxEventBytes : undefined;
  const cursors = createRunCursorCodec(options.cursorSecret, limits.maxCursorBytes);

  /** Outside `storedEvent`, whose one error would hide why a row cannot be decrypted. */
  function readRow(row: AgentEventRow<R>): DurableAgentEventRecord | Promise<DurableAgentEventRecord> {
    if (!codec) return storedEvent(toRecord, plainRow(EVENTS, row), maxStoredBytes);
    return decodeRow(codec, EVENTS, row).then((decoded) => storedEvent(toRecord, decoded, maxStoredBytes));
  }

  /** Runs the count of held events only when some hold could cover an event. */
  async function countHeld(sql: string, params: readonly unknown[]): Promise<number> {
    if (!(await driver.get(anyHoldSql(dialect, holds, ["event", "run", "session"])))) return 0;
    return Number((await driver.get<{ held: string | number }>(sql, params))?.held ?? 0);
  }

  /** The conditions of one exact owner, session and run. */
  function runWhere(params: ReturnType<typeof sqlParams>, read: NormalizedEventRead): string {
    return [
      `session_id = ${params.bind(read.sessionId)}`,
      `run_id = ${params.bind(read.runId)}`,
      `tenant_id = ${params.bind(read.ownership.tenantId)}`,
      dialect.nullSafeEq("account_id", params.bind(read.ownership.accountId ?? null)),
      dialect.nullSafeEq("user_id", params.bind(read.ownership.userId ?? null)),
      redacted,
    ].join(" AND ");
  }

  /** The stored event a cursor names; it must still exist. */
  async function readCursor(encoded: string, read: NormalizedEventRead): Promise<DurableAgentEventRecord> {
    const cursor = cursors.decode(encoded, read);
    const params = sqlParams(dialect);
    const sql = `SELECT * FROM ${events} WHERE id = ${params.bind(cursor.id)} AND sequence = ${params.bind(cursor.sequence)} AND ${runWhere(params, read)}`;
    const row = await driver.get<AgentEventRow<R>>(sql, params.values);
    if (!row) throw retentionError();
    return readRow(row);
  }

  /**
   * One subscription: read from the last cursor, yield, and wait for a wake when nothing is left. A read that fails for
   * any other reason than the source's own rules, or content that no retry can decrypt, is tried again after the next
   * wake.
   */
  async function* follow<Cursor>(
    wake: EventWakeSubscription,
    start: Cursor,
    read: (after: Cursor) => Promise<FollowPage<Cursor>>,
  ): AsyncGenerator<AgentEventEnvelope> {
    let after = start;
    try {
      while (true) {
        let page: FollowPage<Cursor>;
        try {
          page = await read(after);
        } catch (error) {
          if (error instanceof AgentEventSourceError || isPermanentEncryptionError(error)) throw error;
          await wake.wait(limits.pollIntervalMs, options.keepAlive);
          continue;
        }
        for (const next of page.items) {
          wake.throwIfEnded();
          after = next.after;
          yield next.item;
        }
        if (page.then === "end") return;
        if (page.then === "wait") await wake.wait(limits.pollIntervalMs, options.keepAlive);
        // A driver that answers at once (SQLite) would read a whole backlog without a turn for timers or other I/O.
        else await new Promise((resolve) => setImmediate(resolve));
      }
    } finally {
      await wake.return();
    }
  }

  /** The tenant's events a tail returns after a position. An event without a run has no envelope, so it is left out. */
  function tailWhere(params: ReturnType<typeof sqlParams>, tenantId: string, after: number): string {
    return `tenant_id = ${params.bind(tenantId)} AND ${redacted} AND run_id <> '' AND position > ${params.bind(after)}`;
  }

  async function newestPosition(tenantId: string, after: number): Promise<number | undefined> {
    const params = sqlParams(dialect);
    const sql = `SELECT position FROM ${events} WHERE ${tailWhere(params, tenantId, after)} ORDER BY position DESC LIMIT 1`;
    const row = await driver.get<{ position: string | number }>(sql, params.values);
    return row && Number(row.position);
  }

  /**
   * The rows of one tail read, decrypted up to the first one that fails. A permanent failure is answered with the rows
   * before it, so they still reach the consumer; after a failing key service the next read starts at the failed row.
   */
  async function decodeTail(content: ContentCodec, rows: readonly TailRow<R>[]): Promise<{ rows: TailRow<R>[]; failure?: Error }> {
    const decoded: TailRow<R>[] = [];
    for (const row of rows) {
      try {
        decoded.push(await decodeRow(content, EVENTS, row));
      } catch (error) {
        if (isPermanentEncryptionError(error)) return { rows: decoded, failure: error };
        if (decoded.length === 0) throw error;
        break;
      }
    }
    return { rows: decoded };
  }

  /** Reads one row at a time, so the events before an unreadable one still reach the consumer. */
  function* tailItems(rows: readonly TailRow<R>[], tenantId: string, failure?: Error) {
    for (const row of rows) {
      const after = Number(row.position);
      // No size rule: a stored event the tail refuses would stop it for good.
      const record = storedEvent(toRecord, codec ? row : plainRow(EVENTS, row), undefined);
      yield { item: { record, cursor: encodeTailCursor(tenantId, after, limits.maxCursorBytes) }, after };
    }
    if (failure) throw failure;
  }

  const source: SqlAgentEventSource = {
    async append(input) {
      assertOpen();
      const record = normalizeEventRecord(input, limits.maxEventBytes);
      // A record whose cursor would not fit must fail before it is stored.
      cursors.encode({ ...record, sequence: record.sequence ?? 1 });
      try {
        return { ...record, sequence: await options.insert(record, record.sequence) };
      } catch (error) {
        const conflict = options.insertConflict(error);
        if (!conflict) throw error;
        const row = await driver.get<AgentEventRow<R>>(`SELECT * FROM ${events} WHERE id = ${dialect.param(1)}`, [record.id]);
        if (row) {
          const existing = await readRow(row);
          if (sameEventRecord(existing, record)) return existing;
          throw inputError();
        }
        if (conflict === "sequence") throw inputError("Agent event sequence mismatch");
        throw error;
      }
    },

    async page(input) {
      assertOpen();
      throwIfEventReadAborted(input.signal);
      const read = normalizeEventRead(input, limits.maxPageSize);
      const after = read.after === undefined ? undefined : await readCursor(read.after, read);
      const params = sqlParams(dialect);
      let where = runWhere(params, read);
      if (after) where += ` AND (sequence, id) > (${params.bind(after.sequence)}, ${params.bind(after.id)})`;
      const rows = await driver.all<AgentEventRow<R>>(
        `SELECT * FROM ${events} WHERE ${where} ORDER BY sequence ASC, id ASC LIMIT ${params.bind(read.limit + 1)}`,
        params.values,
      );
      const hasMore = rows.length > read.limit;
      const selected: DurableAgentEventRecord[] = [];
      for (const row of rows.slice(0, read.limit)) {
        const record = readRow(row);
        selected.push(record instanceof Promise ? await record : record);
      }
      const lastSelected = selected.at(-1);
      const last = lastSelected ?? after;
      return {
        items: selected.map((record) => ({ record, cursor: cursors.encode(record) })),
        ...(hasMore && lastSelected ? { nextCursor: cursors.encode(lastSelected) } : {}),
        terminal: !hasMore && last !== undefined && isTerminalAgentEventType(last.type),
      } satisfies AgentEventSourcePage;
    },

    subscribe(input) {
      return {
        async *[Symbol.asyncIterator]() {
          assertOpen();
          const read = normalizeEventRead(input, limits.maxPageSize);
          const wake = await options.openWake(read, read.signal);
          yield* follow(wake, read.after, async (after) => {
            const page = await source.page({ ...read, after });
            return {
              items: page.items.map((item) => ({ item, after: item.cursor })),
              // A full page means more rows are already stored: read on without waiting for a wake.
              then: page.terminal ? "end" : page.nextCursor === undefined ? "wait" : "more",
            };
          });
        },
      };
    },

    tail(input) {
      const { tenantId, after: start, limit } = normalizeTailRead(input, limits);
      return {
        async *[Symbol.asyncIterator]() {
          assertOpen();
          const wake = await options.openWake(undefined, input.signal);
          let settled = 0;
          yield* follow(wake, start, async (after) => {
            assertOpen();
            throwIfEventReadAborted(input.signal);
            if (after >= settled) {
              const next = await options.settledPosition(tenantId, () => newestPosition(tenantId, after));
              if (next === undefined) return { items: [], then: "wait" };
              settled = next;
            }
            const params = sqlParams(dialect);
            const rows = await driver.all<TailRow<R>>(
              `SELECT * FROM ${events} WHERE ${tailWhere(params, tenantId, after)} AND position <= ${params.bind(settled)}
               ORDER BY position ASC LIMIT ${params.bind(limit)}`,
              params.values,
            );
            // Rows up to `settled` can be deleted before they are read: then ask for the next settled position.
            if (rows.length === 0) settled = 0;
            const { rows: readable, failure } = codec ? await decodeTail(codec, rows) : { rows, failure: undefined };
            return { items: tailItems(readable, tenantId, failure), then: "more" };
          });
        },
      };
    },

    async cleanup(input) {
      assertOpen();
      throwIfEventReadAborted(input.signal);
      const ownership = normalizeEventOwnership(input.ownership);
      const before = parseEventTimestamp(input.before);
      const limit = bounded(input.limit, DEFAULT_CLEANUP_BATCH, "cleanup limit");
      const params = sqlParams(dialect);
      const matching = [
        `tenant_id = ${params.bind(ownership.tenantId)}`,
        ownership.accountId === undefined ? "account_id IS NULL" : `account_id = ${params.bind(ownership.accountId)}`,
        ownership.userId === undefined ? "user_id IS NULL" : `user_id = ${params.bind(ownership.userId)}`,
        ...(options.strictRows
          ? [`timestamp < ${params.bind(new Date(before).toISOString())}`]
          : [
              // The text of an older event with a UTC offset is less than a day ahead. This part is for the index.
              `timestamp < ${params.bind(new Date(Math.min(before + DAY_MS, LAST_SORTABLE_MS)).toISOString())}`,
              options.olderThanSql("timestamp", params.bind(before)),
            ]),
        redacted,
      ].join(" AND ");
      const matchingParams = [...params.values];
      const deleted = await deleteUnheld(
        `DELETE FROM ${events} WHERE id IN (
           SELECT e.id FROM ${events} e
           WHERE ${matching} AND ${notHeld}
           ORDER BY timestamp ASC, sequence ASC, id ASC
           LIMIT ${params.bind(limit)}
         )`,
        params.values,
      );
      const skippedHeld = await countHeld(`SELECT count(*) AS held FROM ${events} e WHERE ${matching} AND ${held}`, matchingParams);
      return { deleted, skippedHeld };
    },

    async sweep({ limit: requested, signal } = {}) {
      assertOpen();
      const limit = bounded(requested, DEFAULT_SWEEP_BATCH, "sweep limit");
      const cutoff = Date.now() - limits.maxRetentionAgeMs;
      const tooOld = options.olderThanSql("e.timestamp", dialect.param(1));
      // Held events are ranked with the rest and left out afterwards, so a hold never shifts what the limit keeps.
      const ranked = `(
             SELECT id, session_id, run_id, timestamp,
               row_number() OVER (PARTITION BY session_id, run_id ORDER BY sequence DESC, id DESC) AS rank
             FROM ${events}
           ) e`;
      let deleted = 0;
      for (const [selection, threshold] of [
        [`SELECT e.id FROM ${events} e WHERE ${tooOld} AND ${notHeld}`, cutoff],
        [`SELECT e.id FROM ${ranked} WHERE e.rank > ${dialect.param(1)} AND ${notHeld}`, limits.maxRetainedEventsPerRun],
      ] as const) {
        while (!signal?.aborted) {
          assertOpen();
          const count = await deleteUnheld(`DELETE FROM ${events} WHERE id IN (${selection} LIMIT ${dialect.param(2)})`, [
            threshold,
            limit,
          ]);
          deleted += count;
          if (count < limit) break;
        }
      }
      if (signal?.aborted) return { deleted, skippedHeld: 0 };
      const skippedHeld = await countHeld(
        `SELECT count(*) AS held FROM ${ranked} WHERE (${tooOld} OR e.rank > ${dialect.param(2)}) AND ${held}`,
        [cutoff, limits.maxRetainedEventsPerRun],
      );
      return { deleted, skippedHeld };
    },
  };
  return source;
}
