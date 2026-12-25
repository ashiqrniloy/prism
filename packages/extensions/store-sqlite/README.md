# @arnilo/prism-extensions/store-sqlite

The SQLite session store — sessions, entries, branches, runs, checkpoints, leases, and lifecycle,
with numbered schema migrations — as the `store` slot, over Bun's built-in `bun:sqlite`.

## Install

```bash
prism add @arnilo/prism-extensions/store-sqlite
```

```jsonc
// manifest entry, with every config field that has no default
{
  "name": "@arnilo/prism-extensions/store-sqlite",
  "version": "^0.13.0",
  "integrity": "sha512-…",
  "config": { "path": ".prism/sessions.db" }
}
```

## Configuration

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `path` | `string` | none (required) | SQLite database file. A relative path resolves against the process cwd; `:memory:` is supported for tests. Missing `path` fails the package load with a field-naming error. Host or user scope only. |
| `busyTimeoutMs` | `integer` | `5000` (`DEFAULT_BUSY_TIMEOUT_MS`) | `busy_timeout` pragma: how long a statement waits, in milliseconds, for a database that another connection has locked. An integer from `0` to `2147483647`. See [Busy timeout](#busy-timeout). |
| `queryLimits` | `object` | kernel defaults | Store query limits: `maxListLimit` (100), `maxSearchLimit` (100), `maxSearchQueryBytes`, `maxSearchCursorBytes`, `searchSnippetBytes` (512), `ftsCandidates` (1,000). Host-only; a list or search page above the store's limit is refused. |
| `maxPageSize` | `integer` | `500` | Largest checkpoint, lifecycle, run-feedback, or ledger query page (`queryRuns`, `queryEvents`, `queryToolCalls`, `queryUsage`, `queryEntries`, `querySessions`, `queryRetentionPolicies`, `queryMigrations`). Out-of-range ledger limits throw `RangeError`. |
| `ledger` | `boolean` | `false` | Provides the store's policy ledger as the `governance.ledger` service. See [Policy ledger](#policy-ledger). |
| `encryption` | object | — | `{ enabled, search, cacheMs, kmsTimeoutMs }`. Encrypts stored content with one key per tenant, wrapped by the `persistence.kms` service. Host or user scope only. See [Tenant data keys](#tenant-data-keys). |

The factory options that are not JSON — `wal`, `fileMode`, `skipMigrations`, `database`,
`feedbackRedactor`, `archives`, `encryption` — stay code-only on `createSqlitePersistence(options)`.

### Busy timeout

SQLite lets one connection write at a time. A statement that finds the database locked waits up to `busyTimeoutMs`, then
fails with `SQLITE_BUSY` and writes nothing.

- **The wait blocks the process.** `bun:sqlite` is synchronous, so no other work of the process runs meanwhile. In a
  server, a lower value fails faster; the default of 5 seconds can stop every request for that long.
- `0` does not wait: any conflict fails at once.
- A migration of a large database can hold the lock for longer than this. Another process that opens the file meanwhile
  then fails. Start it again.
- SQLite has no other timeout here. A statement that runs cannot be cancelled.
- With a `database` of your own the option is not used: set the pragma on that connection.

### Metrics

`persistence.metrics()` answers `{ queries }`, counters since the store was opened. It reads no database and starts no
timer.

```ts
const { queries } = persistence.metrics();
// { append: { count: 120, errors: 1, totalMs: 40.5, maxMs: 3.2 }, "leases.tryAcquireLease": { … } }
```

- There is one entry for each store method that was called: `append`, `queryRuns`, and for the companion stores
  `checkpoints.*`, `leases.*`, `events.*`, `lifecycle.*` and so on. It counts calls, not SQL statements.
- The time is for the whole call, with the wait for a lock and with decryption. A high `maxMs` on writes often means
  that another process holds the lock. `errors` counts every failed call, also a conflict, a refused input and an abort.
- `events.subscribe`, `events.tail` and `close` are not counted. Calls inside the store are not counted again.
- There are only method names and numbers: no ids, no tenant, no SQL. There is no `pool`: SQLite has one connection.
- An agent built from JSON config has no access to this object. Create the store with `createSqlitePersistence` to read
  it. [docs/operations.md](../../../docs/operations.md#store-timeouts-and-metrics) has an export example.

### Closing

`agent.dispose()` does not close the database, because `agent.reload()` disposes the package too, and an open session
keeps the store that it started with. The file handle closes when the garbage collector finds the store unused. To close
at a known moment, open the store in code with `createSqlitePersistence`, pass it with `slots: { store }`, and call
`close()` after `agent.dispose()`.

## What it changes

Claims the `store` slot with the `SessionStore` facet of `createSqlitePersistence({ filename: path, busyTimeoutMs })`.
Migrations run on open (idempotent across reopen, verified against the shared
`@arnilo/prism-extensions/store-codecs` persistence-schema contract), the database file is created mode `0600` on Unix,
and `PRAGMA foreign_keys = ON` is always set.

The store implements the full `SessionStore` contract plus the optional capabilities:

- `readBranchPath` reads one branch's ancestor chain with a recursive CTE and an ownership-scope
  filter, so a branch read never scans the session.
- `listSessions` returns one indexed page (keyset cursor on `prism_sessions(updated_at, id)`, newest
  first, `limit` 1–100, default 20) of scope-filtered session summaries with the branch tip, the
  message count, the title, and `workspaceRoot` — plus one leaf query and one count query per page,
  never a transcript and never a per-row query. It declares `listSuspended`: `listSessions({ suspended: true })`
  filters the partial `prism_sessions_suspended_updated_idx` (`suspended_at IS NOT NULL`) and marks summaries
  `suspended: true`.
- `listSuspended` is maintained in the same transaction/statement as every entry write: a `suspended_run`
  entry at the tip sets nullable `prism_sessions.suspended_at` (its timestamp), a later non-`package_state`
  entry clears it, and `package_state` leaves it unchanged (the kernel's tip rule). Migration
  `020_session_suspended_marker` adds the column and index and backfills existing rows from each session's
  latest non-`package_state` entry; to roll back to schema 19 run `ROLLBACK_020_SESSION_SUSPENDED_MARKER`.
- `deleteSession` removes every row the session owns — entries (and their FTS rows and idempotency
  keys), runs (feedback cascades from the run foreign key), events, tool calls, stored tool results, usage, and
  the session record — inside one immediate transaction, and answers `false` without writing anything
  when the session is absent, entry-less, or outside the requested scope. A session under a legal hold
  placed under **any** scope, on the session or on a row in it, is not deleted: `deleteSession` throws `PersistenceLifecycleError` with code
  `ERR_PRISM_SESSION_HELD` (naming the session, never the hold's reason), and `agent.sessions.delete`
  passes it through (plan 241 Task 8).
- `lifecycle.applyRetention` deletes through the same function, one transaction per session. Caller-named
  `candidates` pass the same entry-scope check: a candidate outside the caller's scope, or absent, is neither
  deleted nor listed anywhere in the result, and a held candidate lands in `skippedHeld`, whichever scope
  placed the hold. Discovered candidates (no `candidates`) are already filtered by exact owner columns and
  skip the entry-scope check so an entry-less session still expires. Discovery measures session age from
  last activity (`updated_at <= cutoff`); a session whose own `expires_at` has passed is also due, whatever the
  policy's age and even when the policy has none. It excludes every session a legal hold protects, under any
  scope, in SQL (over `prism_legal_holds_resource_idx`) so held sessions never starve unheld ones, orders by `(updated_at, id)` over `prism_sessions_owner_updated_idx`, and pages with a
  keyset `cursor`; the deletion-time hold check still runs in case a hold lands concurrently between
  discovery and delete. `applyRetention` enforces `maxAgeDays` (and `expires_at`) and fails closed before
  reading with `PersistenceLifecycleError` (`ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED`, naming the field) if
  `maxEntriesPerSession`, `maxTotalBytes`, or `appliedKinds` is set on `policy`. See [Retention policies](#retention-policies).

Ownership scope follows the kernel's `entriesInScope` rule: a session is inside a scope only when
**every** entry carries each named `tenantId`/`accountId`/`userId` value (the runtime stamps them in entry
`metadata`). The entries are the source of truth; the `prism_sessions` owner columns only index them.
`append` and `appendMany` update the columns in the same transaction as the entry insert: per key, an
entry-less row with a `NULL` column takes the entry's stamp, and otherwise the column stays when it equals
the stamp and becomes `NULL` when it does not. `NULL` absorbs, so a session whose entries disagree on a key
(or that holds an unstamped entry) is in no named scope for that key. An owner written by `appendSession`
on an entry-less row counts as one more stamp: a later entry with another stamp, or none, clears it.
`listSessions`, `searchSessions`, `deleteSession`'s scope check, `readBranchPath` and retention discovery
all read the columns, so they agree with each other and with the kernel memory store (plan 246 Task 1).
Retention discovery keeps the exact-owner rule (`tenant_id = ?` / `IS NULL` per key, served by
`prism_sessions_owner_updated_idx`).

**Migration `015_session_owner_columns`** (plan 246 Task 2) fills the owner columns of sessions written
before the rule above existed. On the first open after the upgrade, one `UPDATE` reads every
`prism_session_entries` row once (about 60 ms for 10,000 entries in 500 sessions) and sets each owner column
of a session that has entries by the same rule applied to all its entries at once: the value every entry
carries for that key, a non-null column already on the row counting as one more stamp, else `NULL`.
Entry-less rows are untouched, and the backfill can only narrow a scope. Before it writes, the step copies
the previous owner values of every row it changes to `prism_session_owner_backup (session_id, tenant_id,
account_id, user_id, migrated_at)`, and it adds `prism_sessions_owner_updated_idx (tenant_id, account_id,
user_id, updated_at, id)`. To go back to 0.14.x, close every store on the file and run the exported
rollback, one transaction that restores the backed-up values, drops the index and the backup table, and
deletes the 015 history row:

```ts
import { Database } from "bun:sqlite";
import { ROLLBACK_015_SESSION_OWNER_COLUMNS } from "@arnilo/prism-extensions/store-sqlite";

new Database("prism.sqlite").exec(ROLLBACK_015_SESSION_OWNER_COLUMNS); // then a 0.14.x store opens the file
```

The backup table stays after the migration. Once a rollback to 0.14.x is no longer wanted, drop it with
`DROP TABLE prism_session_owner_backup;` (the rollback then cannot restore the pre-0.15.0 owner values).

**Migration `016_store_services`** (Phase 21 Part I Task 4, `PERSISTENCE_SCHEMA_VERSION` 15 → 16) brings
`prism_leases` and `prism_checkpoints` (including their indexes and the `fencing_token` column guard for
pre-fencing checkpoint tables) under the migration `BEGIN IMMEDIATE` lock and into the shared schema model
and shape check. When `createSqlitePersistence` builds the lease and checkpoint stores, they skip their own
DDL setup; the standalone `createSqliteLeaseStore` / `createSqliteCheckpointStore` exports retain their own
setup using the shared DDL for databases that never ran persistence migrations. The step also reads
`prism_tenant_quotas` once, merges any duplicate logical rows sharing `(COALESCE(tenant_id, ''),
COALESCE(account_id, ''), COALESCE(user_id, ''), resource_kind)` into the oldest row (earliest `updated_at`,
tie-broken by smallest `id`) with the largest `used_count` and the most recently updated `limit_count` (and
`updated_at`), backs up every original row of each merged group to `prism_tenant_quota_backup`, and creates
the unique expression index `prism_tenant_quotas_owner_kind_uidx`. `lifecycle.consumeTenantQuota` now runs as
one atomic conditional `UPDATE … RETURNING` (one round trip on success; a second `SELECT` distinguishes
unconfigured vs. exhausted on refusal) and `lifecycle.setTenantQuota` runs as one `INSERT … ON CONFLICT`
upsert, so concurrent consumers across connections or processes cannot lose increments or exceed a quota. To
roll back to schema 15 before serving quota writes on schema 16, close every store on the file and run the
exported `ROLLBACK_016_STORE_SERVICES` transaction:

```ts
import { Database } from "bun:sqlite";
import { ROLLBACK_016_STORE_SERVICES } from "@arnilo/prism-extensions/store-sqlite";

new Database("prism.sqlite").exec(ROLLBACK_016_STORE_SERVICES); // then a 0.15.x store opens the file
```

**Migration `017_drop_unwritten_tables`** (Phase 21 Part I Task 5, `PERSISTENCE_SCHEMA_VERSION` 16 → 17)
drops the five tables nothing in Prism wrote (`prism_branches`, `prism_agent_definitions`, `prism_accounts`,
`prism_users`, and `prism_tenants`) together with their three indexes (`prism_branches_session_name_idx`,
`prism_branches_leaf_idx`, `prism_agent_definitions_name_version_idx`); `prism_retention_policies` stays.
Inside the `BEGIN IMMEDIATE` migration transaction, step 017 checks every target table is empty before
dropping any of them. If a host wrote rows to one of those tables outside Prism, the migration fails closed
with `PersistenceMigrationError` (`ERR_PRISM_PERSISTENCE_MIGRATION`) naming the non-empty table(s) and drops
nothing. Export and empty any reported table before retrying:

```bash
sqlite3 prism.sqlite ".mode insert prism_agent_definitions" "SELECT * FROM prism_agent_definitions;" > prism_agent_definitions.sql
sqlite3 prism.sqlite "DELETE FROM prism_agent_definitions;"
```

To roll back to schema 16, close every store on the file and run the exported
`ROLLBACK_017_DROP_UNWRITTEN_TABLES` transaction, which recreates the five tables and three indexes empty
and removes the `017_drop_unwritten_tables` history row:

```ts
import { Database } from "bun:sqlite";
import { ROLLBACK_017_DROP_UNWRITTEN_TABLES } from "@arnilo/prism-extensions/store-sqlite";

new Database("prism.sqlite").exec(ROLLBACK_017_DROP_UNWRITTEN_TABLES); // then a schema-16 store opens the file
```

**Migration `018_session_search_rowid`** (plan 261 Task 10, `PERSISTENCE_SCHEMA_VERSION` 17 → 18) adds
`prism_session_search_rowid (session_id, fts_rowid)` and backfills it from `prism_session_search_fts`.
FTS5 cannot index `session_id`, so a session delete reads its FTS rowids from this map by primary key and
deletes the search rows by rowid, with no scan of the search table. To roll back to schema 17, close every
store on the file and run the exported `ROLLBACK_018_SESSION_SEARCH_ROWID` transaction (it drops the map and
removes the `018_session_search_rowid` history row); re-applying 018 maps every search row again. Rolling
back further (to schema 16 or earlier) runs this rollback first, then the older ones in descending order.

**Migration `019_run_trace_id`** (plan 269 Task 2, `PERSISTENCE_SCHEMA_VERSION` 18 → 19) adds a nullable
`trace_id` column to `prism_runs`, `prism_agent_events`, `prism_tool_calls` and `prism_usage`, and the
`prism_runs_tenant_trace_idx (tenant_id, trace_id)` index backing `queryRuns({ traceId })`. To roll back to
schema 18, close every store on the file and run the exported `ROLLBACK_019_RUN_TRACE_ID` transaction; it
drops the index and columns and removes the `019_run_trace_id` history row. Rolling back further runs this
rollback before the 018 rollback.

**Migrations 021–024** (plan 272, `PERSISTENCE_SCHEMA_VERSION` 20 → 24) run on the first open. To roll back,
close every store on the file and run the exported rollbacks from the newest step down to the one you want to
undo: `ROLLBACK_024_EVENT_POSITION`, `ROLLBACK_023_DATA_KEYS`, `ROLLBACK_022_LEGAL_HOLD_EXPIRY`,
`ROLLBACK_021_POLICY_DECISIONS`. Each one is one transaction.

- **`021_policy_decisions`** creates `prism_policy_decisions`, the policy ledger with one chain per tenant.
  `record` holds the exact JSON that the chain digest covers; the other columns only filter.
  `UNIQUE (tenant_id, sequence)` stops two writers from giving one chain two ends. **The rollback deletes every
  audit record in the table. Export the ledger first.**
- **`022_legal_hold_expiry`** adds nullable `prism_legal_holds.expires_at`, and the partial index
  `prism_sessions_retention_policy_idx (retention_policy_id, updated_at, id) WHERE retention_policy_id IS NOT
  NULL`. Existing holds get no end date. The rollback removes the end dates, so an expired hold blocks deletes
  again. A second partial index, `prism_session_entries_run_idx (run_id) WHERE run_id IS NOT NULL`, finds the
  entries of a held run. The migration also rewrites each `prism_sessions.expires_at` that is not UTC text with
  milliseconds, because the sweep compares text: a time with an offset is converted, and one without a zone is read
  as UTC. **A value that is no time, or is after the year 9999, becomes `NULL`, so that session does not expire.** The
  rollback does not bring the old text back. A
  session whose expiry an older version, still running after the upgrade, wrote in another form does not expire: set
  it again with `setSessionExpiry`.
- **`023_data_keys`** creates `prism_data_keys`: data keys wrapped by the host's KMS, at most one active key per
  tenant. The rollback does not drop the keys. It renames the table to `prism_data_keys_backup`, and applying 023
  again renames it back. **Do not drop the backup while any stored value starts with `pe1:`. Without the keys
  those values can never be read again.** A store older than schema 23 cannot read them either.
- **`024_event_position`** adds `prism_agent_events.position`, the append order of events across all runs, and the
  partial index `prism_agent_events_tenant_position_idx (tenant_id, position) WHERE redacted = 1`. Old events are
  numbered by timestamp, session, run, sequence and id. The number comes from the one-row table
  `prism_agent_event_position`, in the same transaction as the event, so a deleted event's number is never used
  again. Cost: one small extra update per event append (about 7 µs on a file database). The migration rewrites
  every event row while it holds the write lock: 200,000 events took about 8 seconds on a busy machine, and
  another process that opens the file waits only `busyTimeoutMs`. Applying 024 again after a rollback gives the
  events new numbers, so a position saved before the rollback is no longer valid. An older store that still has the
  file open does not write a position, so the trigger `prism_agent_events_position_ai` gives its events one.

**Migration `025_tool_results`** (`PERSISTENCE_SCHEMA_VERSION` 25) runs on the first open. It creates the empty table
`prism_tool_results` and changes no row. To go back to schema 24, close every store on the file and run the exported
`ROLLBACK_025_TOOL_RESULTS`, before any rollback above. **It drops the stored tool results**; the sessions keep the short
text that the model saw, but the full text is gone.

`prism_leases` and `prism_checkpoints` remain in place on rollback (0.15.x stores create them on demand).
Once rollback to schema 15 is no longer needed, drop the backup table with
`DROP TABLE prism_tenant_quota_backup;`.

Companion stores ship as named exports from the same persistence object, because they share one
database and one migration history: `createSqliteCheckpointStore`, `createSqliteLeaseStore`,
`createSqlitePersistenceLifecycle`, the migration/DDL constants (`MIGRATION_001_INIT` …
`MIGRATION_011_EVALUATIONS`, `ROLLBACK_015_SESSION_OWNER_COLUMNS` … `ROLLBACK_025_TOOL_RESULTS`,
`ADAPTER_TABLE_NAMES`, `ADAPTER_INDEX_NAMES`), and
`applySqliteMigrations`/`assertSqliteSchemaReady`. Their *contracts*
(`CheckpointStore`, `LeaseStore`) are the `checkpoints`/`leases` service contracts in
`@arnilo/prism-extensions/workflows`; this package depends on them with `import type` only.

Setup also registers `prism.services.provide("checkpoints", …)` and `prism.services.provide("leases", …)`
over the same `SqlitePersistence` it puts in the store slot, so a listed workflows package (or any other
consumer) gets durable checkpoints and leases with no second database handle.

## Capabilities

`["slot:store"]`. The package depends on `@arnilo/prism-extensions/store-codecs` for the shared row codecs and
ownership helpers.

The store declares `tipCheck` (plan 230 Task 2): a `tip: true` append is stored with `linear = 1`, and a second
one at the same parent fails with `SessionAppendConflictError` naming the current leaf, inside the append
transaction. The partial unique index `prism_session_entries_linear_parent_unique` on `(session_id,
parent_id) WHERE linear = 1` backs the check across connections and processes. Migration
`012_session_entry_linear` adds the column with `DEFAULT 0` (no row rewrite) and the index; existing sibling
branches stay valid.

`readBranchPath({ from: "compaction" })` (plan 230 Task 3) reads only the branch's tail: one primary-key walk from
the leaf stops at the newest compaction, a second goes on to its `throughEntryId`, and the older entries its
`keepEntryIds` name are read by id. The kernel uses it for every session snapshot, so a long compacted session
no longer reads its whole branch per run (5,000 entries compacted at 4,800: 221 rows and ~1.6 ms instead of
5,000 rows and ~48 ms). No schema change.

Entries are listed, and the latest leaf chosen, in insertion order by `rowid` (plan 230 Task 4), so entries
written in the same millisecond keep their order. Migration `013_session_entry_seq` is a no-op here: it adds
PostgreSQL's `seq` column, which SQLite's stable `rowid` already provides.

`appendMany` (plan 230 Task 5) writes a batch in one transaction: the parents outside the batch and the ids are
checked first, and a failure writes nothing. Batch rows are not linear. `session.fork()` uses it, so a fork is
one transaction instead of one per copied entry.

`putToolResult` and `readToolResult` keep the full text of a tool result that is too long for the model (the
`toolResults` capability): one row for each result in `prism_tool_results`, deleted with its session. `putToolResult`
fails when the session has no entries or is outside `ownership`, and when the session already has the ref.
`readToolResult` gives `undefined` for an unknown ref, a ref of another session and a session outside `ownership`.
The store does not limit the size of a result: it is one text value, held in memory for each write and read.

## Event source

`persistence.events` is a durable `AgentEventSource` over the run ledger's event table: `append`, `page`, `subscribe`
and `cleanup`, as on Postgres, plus `tail` and `sweep`. Code that has its own migrated `Database` can use
`createSqliteAgentEventSource(db, { limits?, cursorSecret? })`.

- `append` takes only redacted events with a tenant, a session and a run, up to `maxEventBytes`. The same event again
  returns the stored one. The run ledger (`appendEvent`) still takes any event; reads return only its redacted events
  with a tenant, and a large one is returned in full.
- **Polling.** SQLite cannot notify another process, so a waiting subscriber or tail runs one indexed query every
  `pollIntervalMs` (default 250 ms; about 25 µs per query with 100,000 events). Nothing runs without a waiting
  subscriber. While it waits, it keeps the process running.
- Set limits with `createSqlitePersistence({ eventSource: { … } })`. `maxQueuedEvents` and `reconnect*Ms` do nothing
  here. The cursors of `page` and `subscribe` are signed: set `eventCursorSecret` to use them in another process.
- `persistence.close()` ends every subscriber and tail with `ERR_PRISM_AGENT_EVENT_SOURCE_CLOSED`.

### Tenant tail (change data capture)

`events.tail` returns every event of one tenant, across all runs, and then waits for new ones.

```ts
for await (const { record, cursor } of persistence.events.tail({ tenantId: "acme", after: savedCursor, signal })) {
  await warehouse.write(record);
  savedCursor = await saveCursor(cursor); // after the write
}
```

- **Host only.** Every user and account of the tenant is in the stream. Do not put `tail` on a tool or a remote
  method. An empty `tenantId` is refused.
- Order is append order (`position`, migration 024), not `sequence` (which starts at 1 in every run) and not
  `timestamp`. Without `after` the tail starts at the oldest stored event.
- Save `cursor` **after** the event is processed. A restart then repeats the events after the saved cursor and loses
  none (at least once), so make the write idempotent by `record.id`.
- The cursor holds the tenant and a position. It is not signed and works in any process. It works only for its own
  tenant. It stays valid when its event is deleted. It is no longer valid after migration 024 is rolled back and
  applied again, or after an older backup is restored.
- **Retention does not wait for a tail.** Events that `cleanup`, `sweep` or a session delete removes before the tail
  reads them are lost to it without an error.
- Only redacted events with a tenant and a run are returned. The tail has no event size limit: `limit` (default and
  maximum `maxPageSize`) events are in memory at once.
- The tail never ends by itself. `signal`, `break` or `persistence.close()` ends it. A tail counts toward
  `maxSubscribers`. A failed database read is tried again after `pollIntervalMs`, without an error or a log line. A
  stored event that cannot be decoded ends the tail with `ERR_PRISM_AGENT_EVENT_SOURCE_INPUT`.
- A tail does not read while a transaction is open on its own connection, because those events can still be rolled back.

### Event retention

`events.sweep({ limit?, signal? })` is for trusted host code only. It deletes events of **all tenants**, unredacted and
owner-less ones too: first those older than `maxRetentionAgeMs` (default 30 days), then all but the newest
`maxRetainedEventsPerRun` (default 100,000) of each run. The store never starts it. Each batch deletes at most `limit`
rows (default 1,000), scans the event table and holds the write lock while it runs; other work gets a turn between
batches. `events.cleanup({ ownership, before, limit? })` deletes one owner's old redacted events (default 100). Both
answer `{ deleted, skippedHeld }`.

## Legal holds

`lifecycle.putLegalHold({ tenantId, resourceKind, resourceId, reason, expiresAt? })` stops deletes. The hold works
whatever scope placed it. Every delete in this store checks it:

| Delete | Held by a hold on | What happens |
| --- | --- | --- |
| `deleteSession`, `applyRetention`, `sweep` | the session, any entry, run, event, tool call, usage or feedback row in it, or a run that one of its entries, events, tool calls, usage or evaluation rows names | `ERR_PRISM_SESSION_HELD`; retention skips it |
| `checkpoints.deleteCheckpoint` | the checkpoint | `ERR_PRISM_LIFECYCLE_HELD` |
| `feedback.delete` | the feedback record, its run or its session | `ERR_PRISM_LIFECYCLE_HELD` |
| `events.cleanup`, `events.sweep` | the event, its run or its session | the event stays and is counted in `skippedHeld` |

- `resourceId` is the row's id. For a checkpoint it is `checkpointResourceId({ namespace, key })` from
  `@arnilo/prism-extensions/store-codecs`, because the namespace and the key together name a checkpoint.
  `putLegalHold` refuses any other id for that kind. For a tool call it is the record id, not the model's call id.
- `expiresAt` is optional: a future ISO 8601 time with a time zone. After it the hold no longer blocks.
  `listLegalHolds` still lists it, with `expired: true`. The database clock decides. A time after the year 9999 in UTC
  is refused here and in `setSessionExpiry`.
- **Races.** Every hold and every delete runs as one statement or one immediate transaction, so SQLite's write lock
  orders them, also between processes.
- A hold does not stop a write: `saveCheckpoint` can still replace the value of a held checkpoint.
- Holds of kind `audit`, `work_artifact` and `connector_operation` are recorded, but this store keeps no such rows,
  so nothing enforces them. A checkpoint store made with `createSqliteCheckpointStore` has no hold table and checks nothing.
- Cost: one index lookup per hold kind and delete. A session delete and a retention page read the active holds once,
  so their cost grows with the number of holds.

## Retention policies

```ts
const policy = await persistence.lifecycle.putRetentionPolicy({ tenantId: "acme", name: "90d", maxAgeDays: 90, metadata: { default: true } });
await persistence.lifecycle.assignRetentionPolicy({ tenantId: "acme", sessionId, policyId: policy.id });
await persistence.lifecycle.setSessionExpiry({ tenantId: "acme", sessionId, expiresAt: "2027-01-01T00:00:00Z" });
await persistence.lifecycle.applyRetention({ tenantId: "acme", policyId: policy.id });
```

- A policy covers the sessions it is assigned to. **With `metadata: { default: true }` it is also the default for its
  owner**: it covers every session without an assigned policy that has the owner keys the policy names. When several
  defaults cover a session, the one that names the most owner keys wins, then the newest, then the greatest id.
- A session with an assigned policy follows only that one. If the policy is deleted, the session does not go back
  to a default: only its own expiry applies. `policyId: null` removes the assignment.
- An assigned policy stays when an entry with another or no owner stamp clears an owner column of the session. If the
  column names another owner than the policy (only SQL can write that), the policy does not apply, and `sweep` keeps the
  session also after its own expiry and reports `ERR_PRISM_LIFECYCLE_OWNERSHIP`: the policy may ask for an archive.
- Nothing runs by itself. A stored policy deletes nothing until the host calls `applyRetention` or `sweep`.
- `putRetentionPolicy` with an existing `id` replaces the policy of the same owner. Another owner gets
  `ERR_PRISM_LIFECYCLE_OWNERSHIP`. `queryRetentionPolicies` lists the stored policies.
- `maxEntriesPerSession`, `maxTotalBytes` and `appliedKinds` are refused with
  `ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED`, because nothing enforces them.
- `assignRetentionPolicy`, `setSessionExpiry` and `deleteRetentionPolicy` answer `false` when the row is absent or
  not in the caller's scope. The first two do not count as session activity.
- `applyRetention` takes exactly one of `policy` (inline, for the sessions of exactly the caller's owner) and
  `policyId`. `candidates` works only with `policy`. A session that changed after it was found due stays and is in
  `skippedChanged`.

### The sweep

`lifecycle.sweep()` applies every stored policy and every session expiry, for all owners at once. Only the host
calls it. The store starts no timer, and no tool or remote method reaches it.

```ts
const timer = setInterval(() => {
  persistence.lifecycle.sweep({ limit: 500 }).then(
    (result) => log.info("retention sweep", { ...result }),
    (error) => log.error("retention sweep failed", { code: error.code }),
  );
}, 3_600_000);
```

- It goes through the policies by id: first the sessions assigned to a policy, then the ones it is the default for,
  the longest inactive first. After the policies it deletes every session whose own `expires_at` has passed, with or
  without an owner.
- It answers `{ deleted, archived, skippedHeld, skippedChanged, failed, failures }`. `skippedHeld` counts the due
  sessions that a legal hold keeps, for the policies it reached. `skippedChanged` counts the sessions that changed
  between the check and the delete: they stay, and the next sweep looks at them again. `failures` has session ids,
  policy ids and error codes, never a message.
- `limit` is the most sessions it deletes (default 500). When `deleted` equals `limit`, there can be more to do.
  `maxFailures` (default 100) is the most failures of one policy in the whole sweep, so one broken archive does not stop
  the others. After that the sweep leaves the other sessions of that policy, also the expired ones. Sessions without a
  policy count together. The sweep starts with the oldest each time, so `maxFailures` sessions that always fail keep the
  rest of their policy waiting: repair them, or raise the number. `signal` stops it between two sessions. `now` sets the time to compare with.
- Two sweeps at the same time are safe. Each session is deleted once, but it can be archived twice.
- **Headless scheduler.** Its targets are agents, workflows and package commands. To run the sweep there, register
  a command that calls `persistence.lifecycle.sweep()` on a store that your host opened
  (`prism.commands.register`), and schedule that command. The package entry keeps its own store object private.
- **Cost.** One transaction for each deleted session, and about two short queries for each policy that has
  `maxAgeDays`, also when nothing is due. **Deletes get slower as the database grows**: SQLite has no index for
  the link between an entry and its parent, so it scans `prism_session_entries` once for each deleted entry.
  Measured with 40,000 stored entries: about 45 ms for a session of 20 entries, nearly all of it that scan. `deleteSession`
  costs the same. Other writers wait during a delete, so use a small `limit` on a large database.

### Archive before delete

A policy with `archiveStore: "<name>"` has each session written to that archive first. The session is deleted only
after the archive answers the same SHA-256. Prism has no archive of its own; the host gives it.

```ts
const persistence = createSqlitePersistence({
  filename: "sessions.db",
  archives: {
    "s3-archive": {
      async write({ sessionId, sha256, bytes, signal }) {
        const ref = `sessions/${encodeURIComponent(sessionId)}/${sha256}.jsonl`;
        await bucket.put(ref, bytes, { signal });
        return { ref, sha256: await bucket.sha256(ref) }; // the digest of what is stored, not of what was sent
      },
    },
  },
});
await persistence.lifecycle.putRetentionPolicy({ tenantId: "acme", maxAgeDays: 90, archiveStore: "s3-archive", metadata: { default: true } });
```

- With the package entry, the archive is the service `retention.archive.<name>`. The store looks it up each time a
  policy is stored or applied.
- `putRetentionPolicy` refuses an unknown name with `ERR_PRISM_LIFECYCLE_ARCHIVE_UNKNOWN`. A store opened without
  `archives` stores the name, because another process can run the sweep. Retention never deletes a session whose archive
  is unknown, failed or answered another digest: `sweep` keeps it and counts it in `failed`.
- `applyRetention` archives in the same way. It throws when the name is unknown, and lists sessions whose archive failed
  in `failed`.
- No transaction or lock is open while the archive writes. If the session changes in that time, or gets a legal hold,
  it stays, and the archive keeps a copy of a live session. Give the write your own timeout: the sweep waits for it.
- **Format.** `item.bytes` is JSON lines, `prism-session-archive-v2`: a header, then one `{ table, row }` line for
  each stored row: the session, its entries in append order, runs, events, tool calls, stored tool results, usage,
  evaluations and feedback. The same rows always give the same bytes. Checkpoints and the policy ledger are not part of
  a session, so they are not in it.
- **Reading it back.** `readSessionArchive(bytes)` from `@arnilo/prism-extensions/store-codecs` checks the archive and
  gives `entries` that `importSession` accepts. It also reads the older
  `prism-session-archive-v1`. The other rows are for audit: nothing imports them. For an archive of
  an [encrypted store](#content-encryption), pass the store's codec: `readSessionArchive(bytes, { codec })`. Without it
  the call throws `ERR_PRISM_PERSISTENCE_ENCRYPTED`.
- **What it holds.** The stored rows as they are, so all text that the store keeps. Protect the archive like the
  database. A later `deleteSession` does not reach it: delete old archives yourself.
- **Archives of an encrypted store.** The encrypted columns are ciphertext in the archive too, and the archive holds no
  key. So keep the keys as long as the archives: when the keys of a tenant are gone, its archives cannot be read
  either. Every other column is plaintext in the archive.
- `deleteSession` never archives. A session whose assigned policy was deleted has no archive name left, so its own
  expiry deletes it without one.
- **Cost.** One export and one archive write for each deleted session, with the whole session in memory.

## Content encryption

With `encryption`, the store encrypts the columns that hold content before it writes them, and decrypts them after it
reads them. There are two forms: [data keys that your key service wraps](#tenant-data-keys), or your own codec.

### Your own codec

This form is code-only. Prism brings the seam, not the cipher or the keys.

```ts
import { contentAadText, formatContentEnvelope, parseContentEnvelope } from "@arnilo/prism-extensions/store-codecs";

const persistence = createSqlitePersistence({
  filename: "sessions.db",
  encryption: {
    codec: {
      async encode(value, aad) {
        const { iv, tag, ciphertext } = await seal(value, contentAadText(aad)); // your AES-256-GCM
        return formatContentEnvelope({ keyId: "2026-01", iv, tag, ciphertext });
      },
      async decode(value, aad) {
        return open(parseContentEnvelope(value), contentAadText(aad)); // must throw when the tag does not match
      },
    },
    search: "off", // the default; or "labels"
  },
});
```

### What is encrypted

| Table | Encrypted columns |
| --- | --- |
| `prism_session_entries` | `message`, `event`, `data`, `summary` |
| `prism_runs` | `error`, `abort_reason` |
| `prism_agent_events` | `event`, `metadata` |
| `prism_tool_calls` | `arguments`, `result`, `progress`, `progress_metadata` |
| `prism_evaluations` | `record` |
| `prism_run_feedback` | `comment`, `metadata` |
| `prism_checkpoints` | `value`, `metadata` |
| `prism_tool_results` | `content` |

**Everything else stays plaintext**, because queries read it or because it is not content. Do not put secrets there:

- ids, times, status, owner (`tenant_id`, `account_id`, `user_id`);
- the `label` and `metadata` of an entry, and the `metadata` of a session (its title and workspace);
- the model, provider and `metadata` of a run;
- the name, `reason` and `metadata` of a tool call, and all of `prism_usage`;
- experiment reports, the tags, rating and id lists of feedback, the policy ledger, and the reasons of legal holds.

An encrypted value is `pe1:<keyId>:<iv>:<tag>:<ciphertext>`, the last three in base64. The codec gets the place of each
value: table, column, row id and tenant. Bind it to the ciphertext, as above. Then a value that somebody moves to another
row, column or tenant does not decrypt.

- **Rows from before.** They stay plaintext and readable. Turning encryption on encrypts new writes only. With data keys,
  [`reencrypt`](#tenant-data-keys) encrypts the old rows and clears their search text. Nothing cleans backups or free
  database pages.
- **Search.** The search index is plaintext, so with a codec it is off: no search row is written and the store has no
  `searchSessions`. `search: "labels"` indexes and matches entry labels only. Each hit then has `metadata.search`
  set to `"labels"` and no `summary`, and a `summary` filter throws `UnsupportedStoreCapabilityError`. Search rows from before
  stay in the full-text table; only their labels match.
- **Without the codec.** Every read of an encrypted row throws `ERR_PRISM_PERSISTENCE_ENCRYPTED`, so give the codec to
  every process that opens the database, and to `createSqliteAgentEventSource`. A store without a codec also
  refuses to write a summary, abort reason or comment that starts like an encrypted value.
- **Not covered.** The standalone `createSqliteCheckpointStore` takes no codec and writes plaintext. Use
  `persistence.checkpoints`.
- **Errors.** `PersistenceEncryptionError` has a `code` and names the row id only. `ERR_PRISM_PERSISTENCE_DECRYPT`: the
  value was changed, cut or moved, or its key is unknown; one such row fails its whole page. A summary, abort reason or
  comment that lost its start too (everything before the last `:`) cannot be told from text, and is read as text.
  `ERR_PRISM_PERSISTENCE_ENCRYPT`: the codec failed or answered no envelope, and nothing was written.
  `ERR_PRISM_PERSISTENCE_TENANT`: a run id is in use by another tenant. `ERR_PRISM_PERSISTENCE_KMS`: the
  key service failed or was too slow; event subscribers and the tail then try again, and end on every other code. Throw
  it from your own codec for the same reason.
- **Cost.** One codec call for each encrypted column of each row, written or read; a stored value grows by about a third.
  The codec runs outside the store's transactions. Pages decrypt row by row, so a slow codec makes long reads slow.
  With a codec, the run-ledger methods (`appendRun`, `appendEvent`, `appendToolCall`) answer a promise. Without one
  they stay synchronous.

### Tenant data keys

The store makes one AES-256-GCM key per tenant. Your key service (a cloud KMS or an HSM) wraps it, and only the wrapped
key is stored, in `prism_data_keys`. Rows without a tenant share one key, which the calls below name `""`.

```ts
import type { HostKms } from "@arnilo/prism-extensions/keyring";

const kms: HostKms = {
  wrapKey: (dek, signal) => myCloudKms.encrypt(dek, { signal }),
  unwrapKey: (wrapped, signal) => myCloudKms.decrypt(wrapped, { signal }),
};
const persistence = createSqlitePersistence({ filename: "sessions.db", encryption: { kms } });
```

In a manifest or `packageConfig`, set `encryption: { "enabled": true }`. The key service then comes from the service
`persistence.kms`. **List the package that provides it before the store.** Without it, `createAgent` fails with
`missing_service`. A project manifest cannot set `encryption`.

| Option | Default | Meaning |
| --- | --- | --- |
| `search` | `"off"` | `"off"` or `"labels"`; see [What is encrypted](#what-is-encrypted). |
| `cacheMs` | `300000` (5 min) | How long a process keeps an unwrapped key in memory. Give every process of one database the same value. |
| `kmsTimeoutMs` | `10000` (10 s) | The time one wrap or unwrap call can take. |

`persistence.dataKeys` manages the keys. It works on any tenant, so call it from host code only, never from a tool. An
agent does not give it out: for key maintenance, open a store of your own on the same database with the same `kms`.

```ts
const keys = persistence.dataKeys;
await keys.rotateTenantKey({ tenantId: "acme" }); // new writes use the new key; old rows stay readable

let cursor;
do {
  const batch = await keys.reencrypt({ tenantId: "acme", limit: 500, cursor });
  cursor = batch.nextCursor;
} while (cursor);

await keys.destroyTenantKeys({ tenantId: "acme" }); // the encrypted content can never be read again
```

- **Creation.** The first write of a tenant creates its key. Processes that write at the same time agree on one key.
- **Rotation.** Another process can go on with the old key from its cache until `cachedUntil`. The result has this time.
  One key should encrypt far fewer than 2^32 values (a limit of AES-GCM with random nonces), so rotate very busy tenants.
- **`reencrypt`** rewrites the rows that are not under the active key, also plaintext rows from before encryption, and
  takes their text out of the search table. It answers `rewritten`, `changed` (something else changed the row at the same
  time) and `failed` (rows that no key opens; they stay as they are).
  It does not look at rows that are under the active key already, so a damaged one of those is not in `failed`. Without `nextCursor` the pass is at its end. **The
  work is complete when a whole pass that you start after `cachedUntil`, and after every process has encryption on,
  answers 0 for `rewritten` and `changed` and an empty `failed`.** Old text can stay in free pages of the file, in the full-text index and in the `-wal` file. After the last batch run
  `INSERT INTO prism_session_search_fts(prism_session_search_fts) VALUES('optimize')`, then `VACUUM`, then
  `PRAGMA wal_checkpoint(TRUNCATE)`. Old backups keep it.
- **`destroyTenantKeys`** deletes the wrapped keys. Reads and writes of the tenant's content then fail with
  `ERR_PRISM_PERSISTENCE_KEY_DESTROYED`, until `createTenantKey` makes a new key for new content. This process forgets the
  keys at once. Another one can still read until `cachedUntil` (its `cacheMs` plus `kmsTimeoutMs`). A write that is in
  progress at that moment can store a row that nobody can read.
- **It is refused** with `ERR_PRISM_LIFECYCLE_HELD` while a legal hold has the tenant's id or covers a row of the tenant,
  whatever scope placed the hold. The check and the change are one statement. It is refused with `ERR_PRISM_PERSISTENCE_PLAINTEXT` while a row
  of the tenant has content that its keys do not protect. Run `reencrypt` first.
- **What destruction does not reach.** The plaintext columns [listed above](#what-is-encrypted): delete the sessions for
  those. A database backup still has the wrapped keys, and your key service can still unwrap them. So the content is gone
  only when those backups are gone too, or the wrapping key. The archives of retention policies hold no keys, so they
  become unreadable with the tenant.
- **A failing key service** fails the read or the write with `ERR_PRISM_PERSISTENCE_KMS`. Nothing is written as plaintext.
  Losing the wrapping key loses all content.
- **Cost.** One unwrap call per tenant and process every `cacheMs`, and one wrap call per new key. Then encryption is
  local. An unwrapped key is in process memory for that time and is overwritten when it is dropped. `reencrypt` reads the
  tenant's rows in every content table: a pass scans them all, and finding a tenant's entries reads the metadata of every
  stored entry. `destroyTenantKeys` makes the same scan once. The scan is synchronous, so on a large file run it in a process of its own.
  Measured on a file database with 2 KB messages, on a busy machine: about 2,000 to 5,000 re-encrypted rows per second,
  and reading long sessions took 2 to 3 times as long as without encryption.
- **Archives.** Read one with `readSessionArchive(bytes, { codec: persistence.dataKeys.codec })`.

## Policy ledger

`persistence.policyDecisions` is a governance `PolicyDecisionStore` over the `prism_policy_decisions` table
(migration `021_policy_decisions`). It keeps one hash chain per tenant, as the governance file ledger does. With
`ledger: true` the package provides it as the `governance.ledger` service, and governance uses it with
`audit.store: "service"`. **List the store package before governance**; otherwise `createAgent` fails with
`missing_service`.

```jsonc
{ "name": "@arnilo/prism-extensions/store-sqlite", "config": { "path": ".prism/sessions.db", "ledger": true } }
{ "name": "@arnilo/prism-extensions/governance", "config": { "audit": { "store": "service" } } }
```

`createSqlitePolicyDecisionStore(db)` builds the same ledger on a database handle of your own and creates the table when it is missing.

- **Several processes.** One append is one `BEGIN IMMEDIATE` transaction that reads the tenant's last record and
  inserts the next one, so two processes on one file never fork a chain. SQLite has one writer at a time: an append
  waits up to `busyTimeoutMs` for it and then fails.
- **Changed rows.** A record is read only from its `record` column, and its digest is checked on each read. A row whose
  record or other columns were changed fails the query, and the next append when it is the tenant's last record,
  with `ERR_PRISM_POLICY_LEDGER_TAMPERED`. The error names the sequence, never the record. A deleted row is found by
  `verifyPolicyLedger` or the audit export, not by a query.
- **Who can write the file.** Anyone who can write the database file can also rewrite the whole chain. Keep a copy of
  the tail, or use the audit export, to find that.
- **Nothing is deleted.** `deleteSession`, retention and cleanup leave the ledger alone. It grows by one row, about 1 KB, for
  each decision. A page holds at most 100 records.
- **Cost.** Measured on a local disk: about 3.6 ms for one append (280 a second), nearly all of it the disk sync of the
  commit. An append does not get slower as the ledger grows. A query also counts all matching records for `total`,
  so it does get slower: with 100,000 records in the tenant, a tenant page takes about 10 ms and a page of one user
  about 80 ms.

## Cost, security, and failure behavior

- Entry JSON preserves NUL characters, including those in message text. The store replaces each
  NUL in an entry's plain-text `label` and `summary` with U+FFFD (�). Search omits NUL from all three
  fields, so `ab` matches `a\u0000b`.
- **Bun only.** Importing the package outside Bun fails closed with
  `@arnilo/prism-extensions/store-sqlite requires the Bun runtime (bun:sqlite).` An agent that does not list this
  package never loads `bun:sqlite`.
- **One database, one handle.** The `checkpoints` and `leases` services are the store slot's own
  companions, so listing this package opens exactly one `Database` however many services it provides.
- **Parameterized SQL.** Every statement binds values; no query interpolates a session id, a cursor,
  or a scope value.
- **One writer, many readers.** SQLite serializes writers; WAL mode (default) keeps readers
  unblocked. `busyTimeoutMs` bounds how long a lock wait takes before failing.
- **Concurrent first opens wait.** Migrations run in one `BEGIN IMMEDIATE` transaction, so processes
  that open the same new file at once take turns: each waits up to `busyTimeoutMs` for the one
  migrating, then finds the schema current. Switching a new file to WAL can fail at once while
  another connection converts it (SQLite skips the busy handler there), so `PRAGMA journal_mode = WAL`
  is retried up to three times (25, 50 and 100 ms) on `SQLITE_BUSY` before the error is thrown.
- **No secrets.** The store persists session entries and metadata it is given; redaction runs in the
  kernel *before* append, and feedback redaction is the optional `feedbackRedactor`. Search hits carry
  only `title` and `workspaceRoot` from metadata.

## Example

```ts
import sqliteStore, { createSqlitePersistence } from "@arnilo/prism-extensions/store-sqlite";
import { createAgent } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta } from "@arnilo/prism/testing";

const agent = await createAgent({
  model: { provider: "mock", model: "demo" },
  packages: [mockProvider([[providerTextDelta("hello"), providerDone()]]), sqliteStore({ path: ".prism/sessions.db" })],
});

// Or drive the persistence object directly (companions included):
const persistence = createSqlitePersistence({ filename: ".prism/sessions.db" });
await persistence.append({ id: "e1", sessionId: "s1", timestamp: new Date().toISOString(), kind: "label", label: "start" });
```

## License

MIT

- Session links (`SessionOptions.parent` / `actor`): migration `010_session_links` adds nullable, indexed `agent_id`, `workflow_run_id`, `delegation_id`, `actor_kind`, `actor_agent`, and `actor_vendor` columns to `prism_sessions` (beside `parent_session_id`). The session's first `metadata` entry stays the source of truth and `append` mirrors it into the row, so `fork` and export carry it. `listSessions` and `searchSessions` filter on the columns. A database from before the migration opens, gains the columns, and lists old sessions with absent links.

## Durable evaluations

`createSqlitePersistence` returns `evaluations` and `experiments`. Migration
`011_evaluations` adds `prism_evaluations` and `prism_experiment_reports` in place,
with owner/created and dataset indexes, plus evaluation run, experiment, session,
and scorer indexes. Each append is one insert (one row per evaluation or experiment
summary), validated and capped at 1 MiB by `@arnilo/prism-extensions/store-codecs`.
`evaluationRedactor` is a code-only factory option for reasons, errors and metadata.

Queries match all three ownership fields exactly; omitted fields match only absent
fields, so an unscoped query sees only unowned records. Queries default to 100 rows
(maximum 1,000); use the returned opaque `nextCursor` for the next page.
`experiments.latest({ datasetId, ...ownership, manifestMatch })` returns the newest
matching content-free summary. Session deletion and retention remove associated
evaluations; experiment summaries remain independent of session lifetime.
