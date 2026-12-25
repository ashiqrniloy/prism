import { createHash } from "node:crypto";
import type { AgentEventRecord, AgentEventSourceOptions } from "@arnilo/prism";
import {
  type AgentEventSourceLimits,
  type ContentCodec,
  canonicalSessionTimestamp,
  createSqlAgentEventSource,
  EVERY_EVENT_WAKE,
  EventWakeHub,
  type EventWakeSubscription,
  encodeRow,
  type HeldEventDeletion,
  resolveEventSourceLimits,
  type SqlAgentEventSource,
  type StoreDriver,
} from "@arnilo/prism-extensions/store-codecs";
import type { Pool, PoolClient } from "pg";
import { insertAfterSession } from "./append-statements.js";
import { createPostgresDriver, createUntimedPostgresDriver, transactionScope } from "./driver.js";
import { lockPostgresHolds } from "./hold-lock.js";
import { EVENT_TAIL_LOCK_NAMESPACE, eventTailAdvisoryLockKey, qualifyTable } from "./identifiers.js";
import { postgresRows, postgresTables } from "./store-context.js";

const CHANNEL = "prism_agent_events";
const DEFAULT_POLL_INTERVAL_MS = 1000;

export type { HeldEventDeletion };

export interface PostgresAgentEventSourceOptions {
  readonly pool: Pool;
  readonly schema: string;
  readonly limits?: AgentEventSourceOptions;
  /** Reuse this secret on every replica to make source cursors resumable across them. */
  readonly cursorSecret?: string | Uint8Array;
  /** Encrypts and decrypts the events. Give it when the store that owns the table has `encryption`. */
  readonly codec?: ContentCodec;
}

/** `persistence.events`: the durable event source, the tenant tail and event retention. */
export type PostgresAgentEventSource = SqlAgentEventSource;

export interface ClosablePostgresAgentEventSource extends PostgresAgentEventSource {
  /** Compatibility path for legacy RunLedger records that were not redacted. */
  appendLedger(record: AgentEventRecord): Promise<void>;
  close(): Promise<void>;
}

/**
 * Ledger inserts bind the session id at $2 and canonical activity separately from the original timestamp.
 *
 * `owner` is for row-level security: the parameters of the record's tenant, account and user. PostgreSQL checks the
 * proposed row even when the session exists, so it must carry the tenant. It also checks the existing row, before the
 * `WHERE`, so a record cannot point to a session of another tenant.
 */
export function sessionActivityCte(sessions: string, activity: number, owner?: readonly [number, number, number]): string {
  return `WITH session_row AS (
    INSERT INTO ${sessions} (id, created_at, updated_at${owner ? ", tenant_id, account_id, user_id" : ""})
    VALUES (${["$2", ...[activity, activity, ...(owner ?? [])].map((index) => `$${index}`)].join(", ")})
    ON CONFLICT(id) DO UPDATE SET updated_at = EXCLUDED.updated_at
    WHERE EXCLUDED.updated_at::timestamptz > ${sessions}.updated_at::timestamptz
  )`;
}

/** PostgreSQL durable source. Notifications only wake indexed durable reads. */
export function createPostgresAgentEventSource(options: PostgresAgentEventSourceOptions): ClosablePostgresAgentEventSource {
  const { pool, schema, codec } = options;
  const limits = resolveEventSourceLimits(options.limits ?? {}, DEFAULT_POLL_INTERVAL_MS);
  const events = qualifyTable(schema, "prism_agent_events");
  const streams = qualifyTable(schema, "prism_agent_event_streams");
  const sessions = qualifyTable(schema, "prism_sessions");
  const driver = createPostgresDriver(pool);
  const scope = transactionScope(pool);
  const hub = new ListenerHub(scope?.listenPool ?? pool, limits);

  // A rejected sequence must abort the entire statement. The event sequence is NOT NULL.
  // The tenant's shared tail lock comes before the position and before every row lock: `seq` reads it, and the insert
  // reads `seq`. A tail waits for that lock, so it never passes a position whose event is not committed yet.
  const appendStatement = `${sessionActivityCte(sessions, 15, scope && [11, 12, 13])}, tail_lock AS MATERIALIZED (
    SELECT pg_advisory_xact_lock_shared(${EVENT_TAIL_LOCK_NAMESPACE}, $16)
  ), seq AS (
    INSERT INTO ${streams} (session_id, run_id, next_sequence, updated_at)
    SELECT $2, COALESCE($3, ''), 2, $8 FROM tail_lock
    ON CONFLICT(session_id, run_id) DO UPDATE SET
      next_sequence = ${streams}.next_sequence + 1,
      updated_at = EXCLUDED.updated_at
    RETURNING next_sequence - 1 AS sequence
  ), inserted AS (
    INSERT INTO ${events} (
      id, session_id, run_id, trace_id, entry_id, sequence, type, timestamp, event,
      redacted, tenant_id, account_id, user_id, metadata
    )
    SELECT $1, $2, $3, $4, $5,
      CASE WHEN sequence > 0 AND ($6::bigint IS NULL OR sequence = $6) THEN sequence END,
      $7, $8, $9, $10, $11, $12, $13, $14 FROM seq
    RETURNING sequence
  )
  SELECT sequence, pg_notify($17, $18) FROM inserted`;

  async function insertEvent(record: AgentEventRecord, expected?: number): Promise<number> {
    const plain = postgresRows.agentEventRecordToRow(record, expected ?? 0);
    const row = codec ? await encodeRow(codec, "prism_agent_events", plain) : plain;
    const activity = canonicalSessionTimestamp(record.timestamp);
    const owner = [row.tenant_id, row.account_id, row.user_id];
    const rows = await insertAfterSession<{ sequence: number }>(pool, sessions, [row.session_id, activity, ...owner], appendStatement, [
      row.id,
      row.session_id,
      row.run_id,
      row.trace_id,
      row.entry_id,
      expected,
      row.type,
      row.timestamp,
      row.event,
      row.redacted,
      row.tenant_id,
      row.account_id,
      row.user_id,
      row.metadata,
      activity,
      eventTailAdvisoryLockKey(schema, record.tenantId ?? ""),
      CHANNEL,
      wakeKey(record.sessionId, record.runId ?? ""),
    ]);
    return rows[0]?.sequence as number;
  }

  const eventSource = (over: StoreDriver) =>
    createSqlAgentEventSource<boolean>(over, {
      eventsTable: events,
      holdsTable: postgresTables(pool, schema).holds,
      limits,
      cursorSecret: options.cursorSecret,
      toRecord: postgresRows.rowToAgentEventRecord,
      codec,
      strictRows: true,
      assertOpen: () => hub.assertOpen(),
      insert: insertEvent,
      insertConflict(error) {
        const { code, column } = (error ?? {}) as { code?: unknown; column?: unknown };
        if (code === "23505") return "duplicate";
        // A replay with an explicit sequence can fail the sequence check before the unique index.
        return code === "23502" && column === "sequence" ? "sequence" : undefined;
      },
      // One delete batch: the shared hold lock first, so the delete's snapshot has every hold placed before it.
      deleteUnheld: (sql, params) =>
        over.transaction(async (tx) => {
          await lockPostgresHolds(tx, schema, "shared");
          return (await tx.run(sql, params)).changes;
        }),
      olderThanSql: (column, param) => `EXTRACT(EPOCH FROM ${column}::timestamptz) * 1000 < ${param}`,
      openWake: (run, signal) => hub.open(run ? wakeKey(run.sessionId, run.runId) : EVERY_EVENT_WAKE, signal),
      keepAlive: false,
      // An append takes its position under the tenant's shared lock and holds the lock until it commits. Taking the
      // exclusive form after reading the newest position therefore waits for every append that got a lower one. The lock
      // is released with its own statement: no read runs while appends wait for it.
      async settledPosition(tenantId, newest) {
        const position = await newest();
        if (position !== undefined) {
          await driver.run("SELECT pg_advisory_xact_lock($1, $2)", [EVENT_TAIL_LOCK_NAMESPACE, eventTailAdvisoryLockKey(schema, tenantId)]);
        }
        return position;
      },
    });
  const source = eventSource(driver);
  // Retention reads and deletes a lot on the host's request, so no statement or lock timeout applies to it.
  const { cleanup, sweep } = eventSource(createUntimedPostgresDriver(pool));

  return {
    ...source,
    cleanup,
    sweep,
    async appendLedger(record) {
      if (record.redacted) await source.append(record);
      else await insertEvent(record);
    },
    close: () => hub.close(),
  };
}

/**
 * One LISTEN connection per source. A NOTIFY payload is the run's `wakeKey`, so a notification wakes only that run's
 * subscribers and the tenant tails (the payload names no tenant, so a tail wakes for every append); any other payload
 * (the literal `"wake"` of a 0.14.x writer) and a listener (re)connect wake every subscriber.
 */
class ListenerHub {
  private readonly wakes: EventWakeHub;
  private listener: PoolClient | undefined;
  private starting: Promise<void> | undefined;
  private stopping: Promise<void> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectDelay: number;

  constructor(
    private readonly pool: Pool,
    private readonly limits: AgentEventSourceLimits,
  ) {
    this.reconnectDelay = limits.reconnectInitialMs;
    this.wakes = new EventWakeHub(limits.maxSubscribers, () => this.idle());
  }

  assertOpen(): void {
    this.wakes.assertOpen();
  }

  async open(key: string, signal?: AbortSignal): Promise<EventWakeSubscription> {
    const subscription = this.wakes.open(key, signal);
    await this.ensureListening();
    return subscription;
  }

  async close(): Promise<void> {
    if (this.wakes.closed) return;
    this.stopReconnect();
    this.wakes.close();
    await this.stopListener();
    await this.starting;
  }

  private idle(): void {
    this.stopReconnect();
    void this.stopListener();
  }

  private stopReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  /** Nobody waits for a notification: no connection is needed. */
  private get unused(): boolean {
    return this.wakes.closed || this.wakes.size === 0;
  }

  private async ensureListening(): Promise<void> {
    if (this.unused || this.listener) return;
    if (this.stopping) await this.stopping;
    if (this.unused || this.listener) return;
    if (!this.starting) {
      this.starting = this.start().finally(() => {
        this.starting = undefined;
      });
    }
    await this.starting;
  }

  private async start(): Promise<void> {
    let client: PoolClient | undefined;
    try {
      client = await this.pool.connect();
      client.on("notification", this.onNotification);
      client.on("error", this.onFailure);
      client.on("end", this.onFailure);
      await client.query(`LISTEN ${CHANNEL}`);
      if (this.unused) {
        detachListener(client, this.onNotification, this.onFailure);
        await releaseListener(client, false);
        return;
      }
      this.listener = client;
      this.reconnectDelay = this.limits.reconnectInitialMs;
      this.wakes.wakeAll();
    } catch {
      if (client) {
        detachListener(client, this.onNotification, this.onFailure);
        await releaseListener(client, true);
      }
      this.wakes.wakeAll();
      this.scheduleReconnect();
    }
  }

  private readonly onNotification = (notification: { channel: string; payload?: string }) => {
    if (notification.channel !== CHANNEL) return;
    const payload = notification.payload;
    if (typeof payload === "string" && WAKE_KEY.test(payload)) this.wakes.wake(payload);
    else this.wakes.wakeAll();
  };

  private readonly onFailure = () => {
    void this.loseListener();
  };

  private async loseListener(): Promise<void> {
    if (!this.listener) return;
    const client = this.listener;
    this.listener = undefined;
    detachListener(client, this.onNotification, this.onFailure);
    client.release(true);
    this.wakes.wakeAll();
    this.scheduleReconnect();
  }

  private async stopListener(): Promise<void> {
    if (this.stopping) return this.stopping;
    const client = this.listener;
    if (!client) return;
    this.listener = undefined;
    detachListener(client, this.onNotification, this.onFailure);
    this.stopping = releaseListener(client, false).finally(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }

  private scheduleReconnect(): void {
    if (this.unused || this.listener || this.reconnectTimer) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.limits.reconnectMaxMs, this.reconnectDelay * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.ensureListening();
    }, delay);
    this.reconnectTimer.unref?.();
  }
}

const WAKE_KEY = /^[0-9a-f]{64}$/;

/** The NOTIFY payload for a run: a hash, so a database session listening on the channel learns no ids. */
export function wakeKey(sessionId: string, runId: string): string {
  return createHash("sha256").update(`${sessionId}\0${runId}`).digest("hex");
}

async function releaseListener(client: PoolClient, destroy: boolean): Promise<void> {
  if (destroy) {
    client.release(true);
    return;
  }
  try {
    await client.query(`UNLISTEN ${CHANNEL}`);
  } catch {
    client.release(true);
    return;
  }
  client.release();
}

function detachListener(
  client: PoolClient,
  notification: (notification: { channel: string; payload?: string }) => void,
  failure: () => void,
): void {
  client.removeListener("notification", notification);
  client.removeListener("error", failure);
  client.removeListener("end", failure);
}
