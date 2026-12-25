# `@arnilo/prism-extensions/store-postgres`

The PostgreSQL session store — sessions, runs, checkpoints, leases, feedback, lifecycle, and the
durable event source — as the Prism `store` slot, over `pg`.

## Install

```bash
prism add @arnilo/prism-extensions/store-postgres
```

```jsonc
// prism.config.json
{
  "packages": {
    "@arnilo/prism-extensions/store-postgres": {
      "config": { "url": "env:PRISM_DATABASE_URL", "schema": "prism" }
    }
  },
  "slots": { "store": "@arnilo/prism-extensions/store-postgres" }
}
```

## Configuration

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `url` | string (`x-prism-secret`, ref only) | — | `env:`/`keyring:` ref for the connection string. One string, so a password never lands in the manifest; resolved through `prism.credentials.resolve` once at `setup`, and the value joins the agent's secret set. |
| `schema` | string | `prism` | Schema holding the Prism tables. Created by the migrations if it is absent. |
| `pool` | object | — | Pool tuning for the pool this package creates: `max` (default `10`), `connectionTimeoutMillis`, `idleTimeoutMillis`. Anything else (`ssl`, certificates, a caller-owned `Pool`) stays code-only. |
| `statementTimeoutMs` | integer | the server's setting | PostgreSQL cancels a statement that runs longer. See [Timeouts](#timeouts). |
| `lockTimeoutMs` | integer | the server's setting | PostgreSQL cancels a statement that waits longer for a lock. |
| `queryTimeoutMs` | integer | no limit | `pg` stops waiting for an answer after this time. Needs a `statementTimeoutMs` that is lower. |
| `readUrl` | string (`x-prism-secret`, ref only) | — | `env:`/`keyring:` ref to a second connection string, usually a replica. See [Read pool](#read-pool). |
| `queryLimits` | object | kernel defaults | Store query limits: `maxListLimit` (100), `maxSearchLimit` (100), `maxSearchQueryBytes`, `maxSearchCursorBytes`, `searchSnippetBytes` (512), `ftsCandidates` (1,000). Host-only; a list or search page above the store's limit is refused. |
| `maxPageSize` | integer | `500` | Largest checkpoint, lifecycle, run-feedback, or ledger query page (`queryRuns`, `queryEvents`, `queryToolCalls`, `queryUsage`, `queryEntries`, `querySessions`, `queryRetentionPolicies`, `queryMigrations`). Out-of-range ledger limits throw `RangeError`. |
| `ledger` | boolean | `false` | Provides the store's policy ledger as the `governance.ledger` service. See [Policy ledger](#policy-ledger). |
| `encryption` | object | — | `{ enabled, search, cacheMs, kmsTimeoutMs }`. Encrypts stored content with one key per tenant, wrapped by the `persistence.kms` service. Host or user scope only. See [Tenant data keys](#tenant-data-keys). |
| `rowLevelSecurity` | object | — | `{ enabled, adminUrl }`. PostgreSQL itself separates tenants. Needs the `persistence.tenant` service. Host or user scope only. See [Row-level security](#row-level-security). |

A missing `url` fails the package load with a field-naming error, and an unresolvable ref fails it
naming the ref — never a value. A literal connection string in an `x-prism-secret` field is refused
by the kernel's config check (`secret_literal`) before any connection.

Pool warnings go to the package's logger (`prism.log`). Code that calls `createPostgresPersistence`
directly passes `logger` (`Pick<Logger, "warn">`); without it, nothing is logged.

### Timeouts

```jsonc
{
  "url": "env:DATABASE_URL",
  "readUrl": "env:DATABASE_READ_URL",
  "statementTimeoutMs": 5000,
  "lockTimeoutMs": 1000,
  "queryTimeoutMs": 10000
}
```

Without these keys the store sets nothing, and the timeouts of the server and of the database role apply. The
same names are options of `createPostgresPersistence`; there the read pool is `readConnectionString`.

- The store sends `SET statement_timeout` and `SET lock_timeout` once on each new connection of its pools, before the
  connection is used. If that fails, the connection is not used and the call fails.
- A cancelled statement wrote nothing. The call rejects with the `pg` code: `57014` for `statementTimeoutMs`,
  `55P03` for `lockTimeoutMs`.
- `queryTimeoutMs` is for a server or network that does not answer. It works in the client only and does not cancel the
  statement, which can still commit. That is why `statementTimeoutMs` must be set too, and be lower. The error is
  `Query read timeout`. After it, the store cannot know if the write was stored.
- `lockTimeoutMs` also bounds the wait for the store's own locks. An append to the [policy ledger](#policy-ledger)
  waits for the other appends of its tenant, so under load it can now fail, and when the audit record is required the
  tool call is then denied. A legal hold waits for the deletes in progress, and can fail the same way.
- Waiting for a free connection is not part of any of these. `pool.connectionTimeoutMillis` bounds that wait.
- These run without the statement and lock timeouts and without `queryTimeoutMs`, because they can take long and must
  finish: migrations, `lifecycle.sweep`, `lifecycle.applyRetention`, `events.sweep`, `events.cleanup`, and the table
  scans of `dataKeys.reencrypt` and `dataKeys.destroyTenantKeys`. They switch off the timeouts of the server and of the
  role too, for their own transactions only. Stop a sweep with its `signal`.
- With a `pool` of your own the timeouts and the read pool are refused: set the timeouts on your pool.
- **PgBouncer in transaction mode:** do not use `statementTimeoutMs` or `lockTimeoutMs`. A `SET` stays on a server
  connection that other clients share. Set them on the role: `ALTER ROLE prism SET statement_timeout = '5s'`.

### Closing

`agent.dispose()` does not end the pools, because `agent.reload()` disposes the package too, and an open session keeps
the store that it started with. Idle connections close by themselves after `pool.idleTimeoutMillis` (default 10 seconds).
**Do not set it to `0` when the process creates many agents: their connections then stay open.** To close at a known
moment, create a `Pool`, pass it with `postgresStore({}, { pool })`, and call `pool.end()` after `agent.dispose()`.

### Read pool

`readUrl` opens a second pool with the same `pool` settings and timeouts, so the store can use up to twice as many
connections. Only these calls use it:

- `listSessions`, but not with `suspended: true`
- `searchSessions`
- `queryEvents`, `queryToolCalls` and `queryUsage`

Everything else uses `url`: all writes, reads of one session, `queryRuns` (crash recovery needs it), entries,
sessions, checkpoints, leases, holds, the policy ledger, data keys, and the event source with its tail.

**The answers are as old as the replica.** A new session can be missing from `agent.sessions.list()` for a moment, and a
deleted one can still be there. The same is true for the callers of these methods: session export by listing, the AG-UI
replay, and evals that read a trace. A replay right after a run can miss the last events. Do not set `readUrl` when that
is a problem.

The store does not check the replica when it opens and does not fall back to the primary: when the replica is down or
points to another database, these calls fail or answer wrong data. A replica can also cancel a query that conflicts with
replication (code `40001`).

### Metrics

`persistence.metrics()` answers counters since the store was opened. It reads no database and starts no timer.

```ts
const { pool, readPool, queries } = persistence.metrics();
// pool:     { total: 4, idle: 3, waiting: 0 }
// queries:  { append: { count: 120, errors: 1, totalMs: 402.5, maxMs: 31.2 }, "leases.tryAcquireLease": { … } }
```

- `pool` and `readPool` are the connections now. `waiting` above 0 for long means that the pool is too small.
- `queries` has one entry for each store method that was called: `append`, `queryRuns`, and for the companion stores
  `checkpoints.*`, `leases.*`, `events.*`, `lifecycle.*` and so on. It counts calls, not SQL statements: one
  `listSessions` is one call and three statements.
- The `adminUrl` pool of [row-level security](#row-level-security) is not in these numbers.
- The time is for the whole call, with the wait for a connection and with decryption. `errors` counts every
  failed call, also a conflict (`session_conflict`), a refused input and an abort.
- `events.subscribe`, `events.tail` and `close` are not counted. Calls inside the store are not counted again.
- There are only method names and numbers: no ids, no tenant, no SQL.
- An agent built from JSON config has no access to this object. Create the store with `createPostgresPersistence` to
  read it. [docs/operations.md](../../../docs/operations.md#store-timeouts-and-metrics) has an export example.

## What it changes

- Claims the `store` slot (`prism.slots.store.provide`) with the whole persistence object, so
  `agent.sessions` (list, get, delete, search, title) and the run ledger light up.
- Runs the numbered schema migrations on open (advisory-locked, checksum-verified, idempotent) unless
  the caller passes `skipMigrations`. The companion stores are named exports:
  `createPostgresCheckpointStore`, `createPostgresLeaseStore`, `createPostgresPersistenceLifecycle`,
  `createPostgresAgentEventSource`, plus the DDL builders and migration appliers. Their contracts
  (`CheckpointStore`, `LeaseStore`) are the `checkpoints`/`leases` service contracts in
  `@arnilo/prism-extensions/workflows`; this package depends on them with `import type` only.
- Registers `prism.services.provide("checkpoints", …)` and `prism.services.provide("leases", …)` over the
  same pool the store slot uses, so a listed workflows package gets durable checkpoints and leases with
  no second connection.
- `listSessions` pages newest-first over `prism_sessions(updated_at, id)` with a keyset cursor, and
  filters ownership on the `prism_sessions` owner columns. It declares `listSuspended`: with
  `suspended: true` it filters `prism_sessions.suspended_at IS NOT NULL` and marks summaries `suspended: true`.
  `suspended_at` is maintained in the same append statement/transaction as the entry: a `suspended_run` tip
  sets it, a later non-`package_state` entry clears it, and `package_state` preserves it.
- **Ownership.** The kernel's `entriesInScope` rule decides scope: a session is inside a scope only when
  every entry carries each named `tenantId`/`accountId`/`userId` value in its `metadata`. The owner columns
  index those stamps, written by the append statement itself (`appendMany` applies the batch's common
  stamp): an entry-less row with a `NULL` column takes the stamp; otherwise the column stays when it equals
  the stamp and becomes `NULL` when it does not, and `NULL` absorbs. An owner written by `appendSession` on
  an entry-less row counts as one more stamp. `listSessions`, `searchSessions`, `deleteSession`,
  `readBranchPath` and retention discovery (exact owner per key over `prism_sessions_owner_updated_idx`) all read the columns. One
  race is accepted: two writers appending the *first* entries of the same new session id at the same
  moment under different stamps can leave the second stamp in the column, because the second statement's
  snapshot does not see the first entry. Kernel session ids are random and one kernel session writes a
  session at a time (the tip check), so the race needs a caller that already holds the session id.
- **Migration `015_session_owner_columns`** (plan 246 Task 2) fills the owner columns of sessions written
  before the rule above. On the first open after the upgrade, under the migration advisory lock, one
  `UPDATE` reads every `prism_session_entries` row once (about 0.3–0.4 s for 10,000 entries in 500
  sessions) and sets each owner column of a session that has entries by the same rule applied to all its
  entries at once (a non-null column already on the row counts as one more stamp). Entry-less rows are
  untouched, and the backfill can only narrow a scope. The step first copies the previous owner values of
  every row it changes to `prism_session_owner_backup` (owner ids only, same schema and grants as
  `prism_sessions`), and adds `prism_sessions_owner_updated_idx (tenant_id, account_id, user_id,
  updated_at, id)`. To go back to 0.14.x, stop every store on the schema and run the text of
  `buildRollback015Ddl(schema)` (exported; one `BEGIN … COMMIT`): it restores the backed-up values, drops
  the index and the backup table, and deletes the 015 history row, so a 0.14.x store opens the schema.
  The backup table stays after the migration; once a rollback to 0.14.x is no longer wanted, drop it with
  `DROP TABLE "<schema>".prism_session_owner_backup;`.
- **Migration `016_store_services`** (Phase 21 Part I Task 4, `PERSISTENCE_SCHEMA_VERSION` 15 → 16) creates
  `prism_leases` and `prism_checkpoints` (plus `prism_leases_expiry_idx`, `prism_checkpoints_list_idx`, and
  `fencing_token`) under the migration advisory lock and adds both tables to the shared schema model and
  shape check. Persistence-owned lease and checkpoint stores skip their own DDL setup; standalone
  `createPostgresLeaseStore(pool, schema)` and `createPostgresCheckpointStore(pool, schema)` keep their
  shared DDL setup and clear their cached readiness promise on rejection so the next call retries instead of
  sticking until restart. In the same step, one scan of `prism_tenant_quotas` merges duplicate logical rows
  sharing `(COALESCE(tenant_id, ''), COALESCE(account_id, ''), COALESCE(user_id, ''), resource_kind)` into
  the oldest row (earliest `updated_at`, tie-broken by smallest `id`) with the largest `used_count` and the
  most recently updated `limit_count` (and `updated_at`), backs up every original row of each merged group to
  `prism_tenant_quota_backup`, and creates `prism_tenant_quotas_owner_kind_uidx`. `lifecycle.consumeTenantQuota`
  is now a single conditional `UPDATE … RETURNING` (one round trip on success; a second `SELECT` decides
  unconfigured vs. exhausted on refusal) and `lifecycle.setTenantQuota` is a single `INSERT … ON CONFLICT`
  upsert, preventing lost increments under concurrent consumers. To roll back to schema 15 before serving
  quota writes on schema 16, stop every store on the schema and run `buildRollback016Ddl(schema)` (exported;
  one `BEGIN … COMMIT`): it drops `prism_tenant_quotas_owner_kind_uidx`, restores every backed-up row and its
  original counters, drops `prism_tenant_quota_backup`, and deletes the `016_store_services` history row while
  leaving `prism_leases` and `prism_checkpoints` in place for 0.15.x stores. Once rollback is no longer
  needed, drop the backup table with `DROP TABLE "<schema>".prism_tenant_quota_backup;`.
- **Migration `017_drop_unwritten_tables`** (Phase 21 Part I Task 5, `PERSISTENCE_SCHEMA_VERSION` 16 → 17)
  drops the five tables nothing in Prism wrote (`prism_branches`, `prism_agent_definitions`,
  `prism_accounts`, `prism_users`, and `prism_tenants`) and their three indexes
  (`prism_branches_session_name_idx`, `prism_branches_leaf_idx`,
  `prism_agent_definitions_name_version_idx`); `prism_retention_policies` stays. Inside the advisory-locked
  migration transaction, step 017 locks all existing target tables in `ACCESS EXCLUSIVE` mode, verifies every
  one is empty before dropping any of them, and drops them in FK-safe order (`prism_accounts` before
  `prism_tenants`) without `CASCADE` so host-owned dependent objects (views, foreign keys) are never dropped
  silently. If any target table holds rows written outside Prism, the migration fails closed with
  `PersistenceMigrationError` (`ERR_PRISM_PERSISTENCE_MIGRATION`) naming the non-empty table(s) and drops
  nothing. Export and empty any reported table before retrying (for example, in `psql`:
  `\copy "<schema>"."prism_agent_definitions" TO 'prism_agent_definitions.csv' CSV HEADER` followed by
  `DELETE FROM "<schema>"."prism_agent_definitions";`). To roll back to schema 16, stop every store on the
  schema and run `buildRollback017Ddl(schema)` (exported; one `BEGIN … COMMIT`), which recreates the five
  tables and three indexes empty and deletes the `017_drop_unwritten_tables` history row.
- **Migration `018_session_search_rowid`** (plan 261 Task 10, `PERSISTENCE_SCHEMA_VERSION` 17 → 18) is
  SQLite-only (an FTS5 rowid map for session deletes); on PostgreSQL the step changes no object and only
  records its history row. `buildRollback018Ddl(schema)` (exported) deletes that row to return to schema 17;
  run it before `buildRollback017Ddl(schema)` when rolling back further.
- **Migration `019_run_trace_id`** (plan 269 Task 2, `PERSISTENCE_SCHEMA_VERSION` 18 → 19) adds a nullable
  `trace_id` column to `prism_runs`, `prism_agent_events`, `prism_tool_calls` and `prism_usage`, and the
  `prism_runs_tenant_trace_idx (tenant_id, trace_id)` index backing `queryRuns({ traceId })`. To roll back to
  schema 18, stop every store on the schema and run `buildRollback019Ddl(schema)` (exported; one
  `BEGIN … COMMIT`); it drops the index and columns and deletes the `019_run_trace_id` history row. Run it
  before `buildRollback018Ddl(schema)` when rolling back further.
- **Migration `020_session_suspended_marker`** (plan 269 Task 5, `PERSISTENCE_SCHEMA_VERSION` 19 → 20) adds
  nullable `prism_sessions.suspended_at`, backfills it from each session's latest non-`package_state` entry
  (in `seq` order), and adds the partial owner-scoped `prism_sessions_suspended_updated_idx (tenant_id,
  account_id, user_id, updated_at, id) WHERE suspended_at IS NOT NULL`. To roll back to schema 19 run
  `buildRollback020Ddl(schema)` (exported; one `BEGIN … COMMIT`): it drops the index and column and deletes
  the 020 history row. Run it before `buildRollback019Ddl(schema)` when rolling back further.
- **Migrations 021–024** (plan 272, `PERSISTENCE_SCHEMA_VERSION` 20 → 24) run on the first open. To roll back, stop
  every store on the schema and run the exported rollbacks from the newest step down to the one you want to undo:
  `buildRollback024Ddl(schema)`, `buildRollback023Ddl(schema)`, `buildRollback022Ddl(schema)`,
  `buildRollback021Ddl(schema)`. Each one is one `BEGIN … COMMIT`.
  - **`021_policy_decisions`** creates `prism_policy_decisions`, the policy ledger with one chain per tenant.
    `record` holds the exact JSON that the chain digest covers; the other columns only filter.
    `UNIQUE (tenant_id, sequence)` stops two writers from giving one chain two ends. `id` and `created_at` use
    `COLLATE "C"`, so pages sort the same in every database. **The rollback deletes every audit record in the
    table. Export the ledger first.**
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
  - **`024_event_position`** adds `prism_agent_events.position`, a `BIGINT` identity that orders events across all
    runs, and the partial index `prism_agent_events_tenant_position_idx (tenant_id, position) WHERE redacted`. Old
    events are numbered by timestamp, session, run, sequence and id. Positions can have gaps, and a lower position
    can commit after a higher one. The migration rewrites every event row and locks `prism_agent_events` while it
    runs, so plan a quiet moment for a large table. Applying 024 again after a rollback gives the events new
    numbers, so a position saved before the rollback is no longer valid.
- **Migration `025_tool_results`** (`PERSISTENCE_SCHEMA_VERSION` 25) runs on the first open. It creates the empty table
  `prism_tool_results` and changes no row. To go back to schema 24, stop every store on the schema and run
  `buildRollback025Ddl(schema)` (exported; one `BEGIN … COMMIT`), before any rollback above. **It drops the stored tool
  results**; the sessions keep the short text that the model saw, but the full text is gone.
- `deleteSession` removes a session's entries, runs, events, tool calls, stored tool results, usage, search rows,
  and idempotency keys in one transaction, after a fail-closed scope check. The transaction first locks the
  session row (`SELECT … FOR UPDATE`); a session under a legal hold placed under **any** scope, on the
  session or on a row in it, is not deleted,
  and `deleteSession` throws `PersistenceLifecycleError` with code `ERR_PRISM_SESSION_HELD` (naming the
  session, never the hold's reason), which `agent.sessions.delete` passes through (plan 241 Task 8).
- `lifecycle.applyRetention` deletes through the same function, one transaction per session. Caller-named
  `candidates` pass the same entry-scope check: a candidate outside the caller's scope, or absent, is neither
  deleted nor listed anywhere in the result, and a held candidate lands in `skippedHeld`, whichever scope
  placed the hold. Discovered candidates (no `candidates`) are already filtered by exact owner columns and
  skip the entry-scope check so an entry-less session still expires. Discovery measures session age from
  last activity (`updated_at <= cutoff`); a session whose own `expires_at` has passed is also due, whatever the
  policy's age and even when the policy has none. It excludes every session a legal hold protects, under any
  scope, in SQL (over `prism_legal_holds_resource_idx`) so held sessions never starve unheld ones, orders by `(updated_at, id)` over `prism_sessions_owner_updated_idx`, and pages with a
  keyset `cursor`; the deletion-time hold check still runs in case a hold lands concurrently between
  discovery and delete. `applyRetention` enforces
  `maxAgeDays` (and `expires_at`) and fails closed before reading with `PersistenceLifecycleError`
  (`ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED`, naming the field) if `maxEntriesPerSession`, `maxTotalBytes`,
  or `appliedKinds` is set on `policy`. See [Retention policies](#retention-policies).
- **Event source wakes** (plan 246 Task 4). `createPostgresAgentEventSource` (`persistence.events`)
  holds one `LISTEN prism_agent_events` connection per source. Each `append` sends `pg_notify` with the
  run's wake key, the hex SHA-256 of `sessionId + "\0" + runId`, so another database session listening on
  the channel learns no ids. A notification wakes only the subscribers of its run (one map lookup); any
  other payload (the literal `"wake"` a 0.14.x writer sends during a rolling upgrade) and a listener
  reconnect wake every subscriber. A wake carries no data: the subscriber re-reads from its cursor, which
  rechecks ownership, so a wake is one pending flag and no amount of traffic overflows a subscription.
  A [tenant tail](#tenant-tail-change-data-capture) wakes for every append, also one of another tenant.
  `maxQueuedEvents` on `eventSource` limits does not apply to this source (the memory source still uses
  it); `maxSubscribers` still bounds subscriptions with `ERR_PRISM_AGENT_EVENT_SOURCE_OVERFLOW`. After a
  full page the subscriber reads the next page at once instead of waiting for a wake or `pollIntervalMs`.
- `mergeSessionMetadata` merges into the session record's `metadata` and bumps `version`, which is
  what the kernel's title path writes through.
- No `ON DELETE CASCADE` cleanup and no tenant table creation happen implicitly: migrations own the
  schema, this store owns the rows.

## Legal holds

`lifecycle.putLegalHold({ tenantId, resourceKind, resourceId, reason, expiresAt? })` stops deletes. The hold works
whatever scope placed it. Every delete in this store checks it:

| Delete | Held by a hold on | What happens |
| --- | --- | --- |
| `deleteSession`, `applyRetention`, `sweep` | the session, any entry, run, event, tool call, usage or feedback row in it, or a run that one of its entries, events, tool calls, usage or evaluation rows names | `ERR_PRISM_SESSION_HELD`; retention skips it |
| `checkpoints.deleteCheckpoint` | the checkpoint | `ERR_PRISM_LIFECYCLE_HELD` |
| `feedback.delete` | the feedback record, its run or its session | `ERR_PRISM_LIFECYCLE_HELD` |
| `events.cleanup`, `events.sweep` | the event, its run or its session | the event stays and is counted |

- `resourceId` is the row's id. For a checkpoint it is `checkpointResourceId({ namespace, key })` from
  `@arnilo/prism-extensions/store-codecs`, because the namespace and the key together name a checkpoint.
  `putLegalHold` refuses any other id for that kind. For a tool call it is the record id, not the model's call id.
- `expiresAt` is optional: a future ISO 8601 time with a time zone. After it the hold no longer blocks.
  `listLegalHolds` still lists it, with `expired: true`. The database clock decides. A time after the year 9999 in UTC
  is refused here and in `setSessionExpiry`.
- `events.cleanup` and `events.sweep` leave out an event under a hold on the event, its run or its session. They
  answer `{ deleted, skippedHeld }`. `skippedHeld` counts every such event past the limit, not only one batch.
  The count is one more query, and it runs only when a hold on an event, a run or a session exists. For `sweep` it
  ranks the whole event table once more.
- **Races.** `putLegalHold` takes one advisory lock for the schema (`pg_advisory_xact_lock`), and every delete takes
  it shared as the first statement of its transaction. So a hold either stops a delete or is placed after it,
  for every kind. Deletes do not wait for each other. A hold waits for deletes in progress, and new deletes wait
  for that hold, so keep sweep batches small. A checkpoint or feedback delete runs in a transaction, which costs three
  extra round trips. These transactions are always `READ COMMITTED`.
- A hold does not stop a write: `saveCheckpoint` can still replace the value of a held checkpoint.
- Holds of kind `audit`, `work_artifact` and `connector_operation` are recorded, but this store keeps no such rows,
  so nothing enforces them. A checkpoint store made with `createPostgresCheckpointStore` has no hold table and checks nothing.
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
  `maxAgeDays`, also when nothing is due. **Deletes get slower as the database grows**: there is no index for
  the link between an entry and its parent, so Postgres scans `prism_session_entries` once for each deleted entry.
  Measured with 40,000 stored entries: about 17 ms for a session of 20 entries. `deleteSession` costs the same.

### Archive before delete

A policy with `archiveStore: "<name>"` has each session written to that archive first. The session is deleted only
after the archive answers the same SHA-256. Prism has no archive of its own; the host gives it.

```ts
const persistence = await createPostgresPersistence({
  connectionString,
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

const persistence = await createPostgresPersistence({
  connectionString,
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

An encrypted value is `pe1:<keyId>:<iv>:<tag>:<ciphertext>`, the last three in base64 (a JSON
string in the `jsonb` columns of `prism_checkpoints`). The codec gets the place of each
value: table, column, row id and tenant. Bind it to the ciphertext, as above. Then a value that somebody moves to another
row, column or tenant does not decrypt.

- **Rows from before.** They stay plaintext and readable. Turning encryption on encrypts new writes only. With data keys,
  [`reencrypt`](#tenant-data-keys) encrypts the old rows and clears their search text. Nothing cleans backups or free
  database pages.
- **Search.** The search index is plaintext, so with a codec it is off: no search row is written and the store has no
  `searchSessions`. `search: "labels"` indexes and matches entry labels only. Each hit then has `metadata.search`
  set to `"labels"` and no `summary`, and a `summary` filter throws `UnsupportedStoreCapabilityError`. Search rows from before
  stay in `prism_session_search`; only their labels match.
- **Without the codec.** Every read of an encrypted row throws `ERR_PRISM_PERSISTENCE_ENCRYPTED`, so give the codec to
  every process that opens the database, and to `createPostgresAgentEventSource`. A store without a codec also
  refuses to write a summary, abort reason or comment that starts like an encrypted value.
- **Not covered.** The standalone `createPostgresCheckpointStore` takes no codec and writes plaintext. Use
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
  It adds no round trip to the database.

### Tenant data keys

The store makes one AES-256-GCM key per tenant. Your key service (a cloud KMS or an HSM) wraps it, and only the wrapped
key is stored, in `prism_data_keys`. Rows without a tenant share one key, which the calls below name `""`.

```ts
import type { HostKms } from "@arnilo/prism-extensions/keyring";

const kms: HostKms = {
  wrapKey: (dek, signal) => myCloudKms.encrypt(dek, { signal }),
  unwrapKey: (wrapped, signal) => myCloudKms.decrypt(wrapped, { signal }),
};
const persistence = await createPostgresPersistence({ connectionString, encryption: { kms } });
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
  answers 0 for `rewritten` and `changed` and an empty `failed`.** Old row versions stay in the table files until `VACUUM`, and the old text stays in the write-ahead log, replicas and
  backups.
- **`destroyTenantKeys`** deletes the wrapped keys. Reads and writes of the tenant's content then fail with
  `ERR_PRISM_PERSISTENCE_KEY_DESTROYED`, until `createTenantKey` makes a new key for new content. This process forgets the
  keys at once. Another one can still read until `cachedUntil` (its `cacheMs` plus `kmsTimeoutMs`). A write that is in
  progress at that moment can store a row that nobody can read.
- **It is refused** with `ERR_PRISM_LIFECYCLE_HELD` while a legal hold has the tenant's id or covers a row of the tenant,
  whatever scope placed the hold. In one transaction it first waits for legal holds that are being placed. It is refused with `ERR_PRISM_PERSISTENCE_PLAINTEXT` while a row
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
  stored entry. `destroyTenantKeys` makes the same scan once.
- **Archives.** Read one with `readSessionArchive(bytes, { codec: persistence.dataKeys.codec })`.

## Tenant tail (change data capture)

`persistence.events.tail` returns every event of one tenant, across all runs, and then waits for new ones.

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
- **No gaps.** Positions can commit out of order. Every event append therefore holds a shared advisory lock for its
  tenant until it commits, and a tail that found new events takes the exclusive form once, and releases it at once,
  before it reads up to the newest position. So it never passes an event that is still being written.
- **Cost.** An append takes one more lock, with no extra round trip. The tail's lock waits for appends of its tenant in
  progress, and new appends of that tenant wait behind it. Appends are single statements, so this is short; with 8
  busy writers on one tenant, one tail lowered append throughput by about a quarter on a busy test machine. An append
  that stays open (for example on a stopped backend) holds up the tail and the tenant's appends until it ends.
- **Wakes.** A notification does not name the tenant, so activity of any tenant makes each tail run one indexed query.
- All its queries need the primary: a replica can be behind the lock.
- **Rolling upgrade.** Processes of an older version append without the lock. Start a tail only when all writers run
  this version.

## Event retention

Call `persistence.events.sweep()` from trusted host code only. It deletes events across **all tenants**,
including unredacted and tenant-less ledger rows. The store never schedules a sweep. For example,
run this hourly on one host and clear the timer on shutdown.

```ts
const persistence = await createPostgresPersistence({
  connectionString,
  eventSource: { maxRetentionAgeMs: 7 * 86_400_000, maxRetainedEventsPerRun: 10_000 },
});
const timer = setInterval(() => {
  void persistence.events.sweep({ limit: 1_000 }).catch(console.error);
}, 3_600_000);
```

Each call first removes events older than `maxRetentionAgeMs` (default 30 days), then keeps the newest
`maxRetainedEventsPerRun` events (default 100,000) by sequence and ID per session and run.
Each delete handles at most `limit` rows (default 1,000). Age checks can scan the table and each
per-run batch ranks events with a window function, so allow time for multiple scans between sweeps.
An optional `signal` stops work between batches. The returned `deleted` counts completed deletions, and
`skippedHeld` the events a legal hold keeps (see [Legal holds](#legal-holds)).
Resuming from a deleted cursor raises `ERR_PRISM_AGENT_EVENT_SOURCE_RETENTION`.

## Capabilities

`slot:store`, `credentials` (to resolve the `url` ref).

The store declares `tipCheck` (plan 230 Task 2): a `tip: true` append is inserted with `linear = 1`, and the
partial unique index `prism_session_entries_linear_parent_unique` on `(session_id, parent_id) WHERE linear =
1` rejects a second one at the same parent inside the insert, with no extra round trip. The `23505` on that
index becomes `SessionAppendConflictError`; the current leaf is read only on that failure path. Migration
`012_session_entry_linear` adds the column with a constant `DEFAULT 0` (a catalog-only change, no table
rewrite) and builds the index; existing sibling branches stay valid. Several processes can safely run one
session: the second writer's run fails with `session_conflict` instead of forking the branch.

`readBranchPath({ from: "compaction" })` (plan 230 Task 3) reads only the branch's tail in two recursive
statements: the walk from the leaf stops at the newest compaction, the second goes on to its `throughEntryId`;
a third statement reads the older entries its `keepEntryIds` name, when there are any. The kernel uses it for
every session snapshot (5,000 entries compacted at 4,800: 221 rows and ~2.7 ms instead of 5,000 rows and ~36 ms
over a local socket). No schema change.

`append` is one statement (plan 230 Task 4): data-modifying CTEs check the parent, the idempotency key, and the
entry id, then upsert the session row (and its link columns, for the links entry), insert the entry, upsert its
search row, and record the key. A failed check writes nothing and maps to the same error as before. A
concurrent writer that passed the same checks hits a unique index instead: the linear index is
`SessionAppendConflictError`, the idempotency primary key an idempotency duplicate, the entry primary key a
duplicate id. There is no explicit transaction, so no `ROLLBACK` can hide the original error. Migration
`013_session_entry_seq` adds `prism_session_entries.seq`, a `BIGINT` identity backfilled in the old
`timestamp, ctid` order, and the `(session_id, seq)` index; `list()`, the latest-leaf lookup, and the session
index order by it instead of `ctid`, which `VACUUM FULL` and `CLUSTER` rewrite. The backfill updates every
entry row once, under the migration lock.

`appendMany` (plan 230 Task 5) writes a batch in one statement: each column is one array parameter (`unnest …
WITH ORDINALITY`), so the parameter count does not grow with the batch, and rows are inserted in batch order so
`seq` follows the branch. An `ok` CTE checks that every parent outside the batch is in the session and no id is
taken; a failed check writes nothing, not even the session row. Batch rows are not linear. `session.fork()`
uses it: a 5,000-entry fork is 2 statements (~0.43 s over a local socket) instead of one per entry (5,001
statements, ~5.0 s; 30,001 statements and 9.85 s before plan 230 Task 4).

`putToolResult` and `readToolResult` keep the full text of a tool result that is too long for the model (the
`toolResults` capability): one row for each result in `prism_tool_results`, deleted with its session. `putToolResult`
fails when the session has no entries or is outside `ownership`, and when the session already has the ref.
`readToolResult` gives `undefined` for an unknown ref, a ref of another session and a session outside `ownership`.
The read uses the primary connection, not `readUrl`: a replica can miss a result that was just stored. The store does not limit the size of a result: it is one text value, held in memory for each write and read.

## Policy ledger

`persistence.policyDecisions` is a governance `PolicyDecisionStore` over the `prism_policy_decisions` table
(migration `021_policy_decisions`). It keeps one hash chain per tenant, as the governance file ledger does. With
`ledger: true` the package provides it as the `governance.ledger` service, and governance uses it with
`audit.store: "service"`. **List the store package before governance**; otherwise `createAgent` fails with
`missing_service`.

```jsonc
{ "name": "@arnilo/prism-extensions/store-postgres", "config": { "url": "env:DATABASE_URL", "ledger": true } }
{ "name": "@arnilo/prism-extensions/governance", "config": { "audit": { "store": "service" } } }
```

`createPostgresPolicyDecisionStore(pool, { schema? })` builds the same ledger on a pool of your own and creates the table in an existing schema when it is missing.
Several processes may do that at the same time. When the table exists, the store sends no DDL.

- **Several processes.** One append is one transaction on one pool connection: it takes an advisory lock for the
  tenant, reads the tenant's last record, and inserts the next one. Two processes or pools never fork a chain.
  Appends of one tenant wait for each other, and each waiting append holds a pool connection. This needs the isolation
  level `READ COMMITTED`. The store sets it for each of its transactions, whatever the default of the database or role is.
- **Changed rows.** A record is read only from its `record` column, and its digest is checked on each read. A row whose
  record or other columns were changed fails the query, and the next append when it is the tenant's last record,
  with `ERR_PRISM_POLICY_LEDGER_TAMPERED`. The error names the sequence, never the record. A deleted row is found by
  `verifyPolicyLedger` or the audit export, not by a query.
- **Least privilege.** Appends and queries need only `INSERT` and `SELECT` on `prism_policy_decisions`. Give the
  runtime role nothing else on that table, so the agent's own connection cannot change its audit trail.
- **Nothing is deleted.** `deleteSession`, retention and cleanup leave the ledger alone. It grows by one row, about 1 KB, for
  each decision. A page holds at most 100 records.
- **Cost.** Measured on a local server: about 2 ms for one append (480 a second for one tenant, 770 with 1,000 at
  once). An append does not get slower as the ledger grows. A query also counts all matching records for `total`,
  so it does get slower: with 100,000 records in the tenant, a tenant page takes about 17 ms and a page of one user
  about 35 ms.

## Row-level security

Without this option the store separates tenants with conditions in its own SQL. With it, PostgreSQL does it a second time:
a bug in a filter then shows an empty page, not the rows of another customer. It is off by default. It is worth its cost
when one database holds the data of several customers.

**It separates tenants only.** The account and the user of a row are still separated by the store's own SQL.

### Set it up

You need two roles. The app role is what the store connects with. The admin role owns the tables.

```sql
CREATE ROLE prism_app LOGIN PASSWORD '…';                 -- no SUPERUSER, no BYPASSRLS
CREATE ROLE prism_admin LOGIN BYPASSRLS PASSWORD '…';
GRANT CREATE ON DATABASE app TO prism_admin;              -- the migrations create the schema
```

On an existing database, make `prism_admin` the owner of the Prism schema and of its tables first. Then run this once
with the admin connection, and **again after each Prism upgrade**, because a new version can bring new tables:

```ts
import { Pool } from "pg";
import { applyPostgresMigrations, postgresRowLevelSecurityDdl } from "@arnilo/prism-extensions/store-postgres";

const admin = new Pool({ connectionString: process.env.ADMIN_DATABASE_URL });
await applyPostgresMigrations(admin, "prism");
const client = await admin.connect();
await client.query("BEGIN");
for (const statement of postgresRowLevelSecurityDdl({ appRole: "prism_app", adminRole: "prism_admin" })) await client.query(statement);
await client.query("COMMIT");
client.release();
await admin.end();
```

The statements switch the policies on for every table with tenant data and give the app role the rights it needs. On
`prism_policy_decisions` it gets only `SELECT` and `INSERT`. They also take away the rights that `PUBLIC` (every role) has
on the Prism tables, so give another role that reads them its own rights. They lock each table for a short time.

Then open the store:

```ts
const store = await createPostgresPersistence({
  connectionString: process.env.DATABASE_URL,            // prism_app
  adminConnectionString: process.env.ADMIN_DATABASE_URL, // prism_admin, optional
  rowLevelSecurity: { tenant: () => requestContext.getStore()?.tenantId },
});
```

In a config it is `"rowLevelSecurity": { "enabled": true, "adminUrl": "env:ADMIN_DATABASE_URL" }`. The function comes from
the service `persistence.tenant` (`PERSISTENCE_TENANT_SERVICE`). List the package that provides it before the store.
Without the service the agent is not created (`missing_service`).

The store checks the database each time it opens, also through `readUrl`. It fails with
`ERR_PRISM_PERSISTENCE_RLS_NOT_ENFORCED` when:

- a table has no forced policy, or a policy that is not exactly the one of the statements;
- another policy could show more rows;
- the app role has `SUPERUSER` or `BYPASSRLS`, can empty a table with `TRUNCATE` or add a trigger to it, or can change
  `prism_policy_decisions` or `prism_migrations`;
- the view for legal holds is missing or was changed.

Run the statements again to repair the policies, the rights and the view. The store does not check again later. An
unreachable database fails with its own error, such as `ECONNREFUSED`.

### The tenant of a call

- The store asks `tenant()` at every call. A call that names a tenant itself (`tenantId`, or the ownership of a session)
  does not need it.
- What is written must name its tenant. Give every session an `ownership` with a `tenantId`.
- A call without a tenant, or with another tenant than the current one, fails before anything is sent:
  `ERR_PRISM_PERSISTENCE_RLS_SCOPE`.
- Work outside a request has no current tenant: a scheduler, a channel, crash recovery, lease renewal. Run it inside
  your context, once for each tenant, or use a scoped store.
- `store.scoped({ tenantId })` is the same store for one tenant, whatever `tenant()` answers. Use it when each tenant has an
  agent of its own. It shares the connections and has no `close` or `metrics`.

### Work across tenants

These use the admin connection: migrations, `lifecycle.sweep`, `events.sweep`, `dataKeys.reencrypt`,
`dataKeys.destroyTenantKeys`, and legal holds for no tenant or for another tenant than the current one. Without
`adminConnectionString` they fail with `ERR_PRISM_PERSISTENCE_RLS_ADMIN`, and the store opens only on a schema that is
already current. A scoped store always refuses them.

`rowLevelSecurity` binds the store, not the process: code that has the admin connection string can read everything. For
the strictest setup, leave it out of the process that runs agents and sweep from another one.

### Costs and limits

- **Round trips.** Each statement runs in a transaction that first sets the tenant: three more round trips, and four more
  for `append`, `appendMany` and an event. With the database on the same host, an append took about 5-7 ms without the
  option and 14-17 ms with it, and a page of `listSessions` 10-19 ms and 19-26 ms (medians on a busy test machine). With
  1 ms of network time, add 3 to 4 ms for each statement.
- **Search is slower.** PostgreSQL does not use the text index under a policy, because it must check the tenant first. It
  reads the search rows of all tenants for each `searchSessions`. Test this with your data before you turn it on for a
  large database.
- **Connections.** The admin pool can open up to `pool.max` more.
- **Rows without a tenant disappear.** Rows that were stored without a `tenant_id` are visible to nobody but the admin
  role, and a session that has such rows of its own cannot be deleted by its tenant. Count them first as the admin role, for example with
  `SELECT count(*) FROM prism.prism_sessions WHERE tenant_id IS NULL`, and the same for each other table with a `tenant_id`.
- **Ids are shared by all tenants.** Writing with an id that another tenant uses fails, so a tenant can learn that an id
  exists. It learns nothing else. An entry whose parent belongs to another tenant is refused with
  `SessionAppendConflictError`. This is also true for a lease or a checkpoint: put the tenant in its key.
- **Holds.** A delete must respect the holds of every scope, so the app role can read the kind and the id of each held
  record (`prism_active_holds`), but not the reason or the owner.
- **Upgrade.** A new table has no policy yet, so after migration 025 (`prism_tool_results`) the store fails to open with
  `ERR_PRISM_PERSISTENCE_RLS_NOT_ENFORCED`. Migrate, then run the statements of `postgresRowLevelSecurityDdl` again.
- **SQL injection.** The tenant is a setting of the transaction. Code that can run its own SQL as the app role can set
  another one. The policies protect against a wrong filter, not against that.
- **PgBouncer in transaction mode:** the setting ends with its transaction, so it does not reach another client. This is
  not tested with PgBouncer.

### Turn it off

Do not only remove the option: the policies stay, and the app role then sees no rows. Run
`ALTER TABLE … NO FORCE ROW LEVEL SECURITY` and `ALTER TABLE … DISABLE ROW LEVEL SECURITY` on each table too. Before you
roll back migration 022, run `DROP VIEW prism.prism_active_holds`, because the view reads a column of that migration.

## Cost, security, failure behavior

- Entry JSON preserves NUL characters, including those in message text. The store replaces each
  NUL in an entry's plain-text `label` and `summary` with U+FFFD (�). Search omits NUL from all three
  fields, so `ab` matches `a\u0000b`.
- Session-level metadata filters and merges use `jsonb`. Session writes and patches strip NUL from
  string values and reject keys containing NUL to prevent key collisions.
- If opening the store fails, it closes any pool it created. The caller retains ownership of a supplied pool.
- The counts below are without [row-level security](#row-level-security), which adds round trips.
- Each new ledger event, run, tool call or usage row takes one statement and one round trip,
  including session activity. Replaying a duplicate durable event ID takes one extra read to
  verify the stored event and return its original sequence.
- Each `append` is one statement and one round trip (1 ms RTT: ~3 ms instead of ~19–23 ms; 20 ms RTT: ~22 ms
  instead of ~145–186 ms); a page of `listSessions` is three queries
  (the page, its leaves, its message counts) regardless of page size. The default pool is 10
  connections (`DEFAULT_POOL_MAX`), created once per agent unless the host passes one.
- `pg` is a dependency of this package only and is loaded lazily: importing the package (or running an
  agent without it) never loads the driver. The kernel never names it.
- Every statement is parameterized; schema and table names are validated identifiers, never
  interpolated values. The connection string never appears in events, `inspect()`, status notes, or
  errors — a failed connection reports the host and the `pg` code, not the DSN.
- An idle connection that fails (the server restarts, `pg_terminate_backend`, a network drop) emits
  `error` on its pool, and a pool with no `error` listener crashes the process. A pool the store creates
  has a listener: it logs one `warn` with the `pg` code and a message with the connection string and
  password replaced by `[redacted]`, and `pg` replaces the client on the next query. A caller-owned `pool`
  is the caller's to guard: the store adds no listener to it and logs one `warn` at open when it has none.
- Fail closed: an unreachable database, an unresolvable `url` ref, or an unknown schema fails the
  package's `setup`, so the agent is not created (an `optional` entry is skipped instead).

## Example

```ts
import { createAgent } from "@arnilo/prism";
import postgresStore from "@arnilo/prism-extensions/store-postgres";

const agent = await createAgent({
  model: { provider: "mock", model: "demo" },
  packages: [postgresStore({ url: "env:PRISM_DATABASE_URL" })],
});
```

## Tests

`bun test` runs the package's definition checks without a database; `PRISM_TEST_POSTGRES_URL=… bun run
test:postgres` runs the full session-store conformance (including reopen, concurrent parent append,
and the listing/delete/title legs), the run-ledger conformance, and the migration checks against a
real server.

- Session links (`SessionOptions.parent` / `actor`): migration `010_session_links` adds nullable, indexed `agent_id`, `workflow_run_id`, `delegation_id`, `actor_kind`, `actor_agent`, and `actor_vendor` columns to `prism_sessions` (beside `parent_session_id`). The session's first `metadata` entry stays the source of truth and `append` mirrors it into the row in the same transaction. `listSessions` and `searchSessions` filter on the columns. Existing databases migrate forward without data loss and list old sessions with absent links.

## Durable evaluations

`createPostgresPersistence` returns `evaluations` and `experiments`. Migration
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

## Optional peer

Install the optional peer with `bun add pg` unless you supply a pool. Without it, setup records a status note and registers no store.
