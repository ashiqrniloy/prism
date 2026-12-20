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
| `busyTimeoutMs` | `number` | `5000` (`DEFAULT_BUSY_TIMEOUT_MS`) | `busy_timeout` pragma, in milliseconds, before a locked database fails. |
| `queryLimits` | `object` | kernel defaults | Store query limits: `maxListLimit` (100), `maxSearchLimit` (100), `maxSearchQueryBytes`, `maxSearchCursorBytes`, `searchSnippetBytes` (512), `ftsCandidates` (1,000). Host-only; a list or search page above the store's limit is refused. |
| `maxPageSize` | `integer` | `500` | Largest checkpoint, lifecycle, run-feedback, or ledger query page (`queryRuns`, `queryEvents`, `queryToolCalls`, `queryUsage`, `queryEntries`, `querySessions`, `queryRetentionPolicies`, `queryMigrations`). Out-of-range ledger limits throw `RangeError`. |

The factory options that are not JSON — `wal`, `fileMode`, `skipMigrations`, `database`,
`feedbackRedactor` — stay code-only on `createSqlitePersistence(options)`.

## What it changes

Claims the `store` slot with the `SessionStore` facet of `createSqlitePersistence({ filename: path, busyTimeoutMs })`.
Migrations run on open (idempotent across reopen, verified against the shared
`@arnilo/prism-extensions/store-codecs` persistence-schema contract), the database file is created mode `0600` on Unix,
and `PRAGMA foreign_keys = ON` is always set.

The store implements the full `SessionStore` contract plus the two optional capabilities:

- `readBranchPath` reads one branch's ancestor chain with a recursive CTE and an ownership-scope
  filter, so a branch read never scans the session.
- `listSessions` returns one indexed page (keyset cursor on `prism_sessions(updated_at, id)`, newest
  first, `limit` 1–100, default 20) of scope-filtered session summaries with the branch tip, the
  message count, the title, and `workspaceRoot` — plus one leaf query and one count query per page,
  never a transcript and never a per-row query.
- `deleteSession` removes every row the session owns — entries (and their FTS rows and idempotency
  keys), runs (feedback cascades from the run foreign key), events, tool calls, usage, and
  the session record — inside one immediate transaction, and answers `false` without writing anything
  when the session is absent, entry-less, or outside the requested scope. A session under a legal hold
  placed under **any** scope is not deleted: `deleteSession` throws `PersistenceLifecycleError` with code
  `ERR_PRISM_SESSION_HELD` (naming the session, never the hold's reason), and `agent.sessions.delete`
  passes it through (plan 241 Task 8).
- `lifecycle.applyRetention` deletes through the same function, one transaction per session. Caller-named
  `candidates` pass the same entry-scope check: a candidate outside the caller's scope, or absent, is neither
  deleted nor listed anywhere in the result, and a held candidate lands in `skippedHeld`, whichever scope
  placed the hold. Discovered candidates (no `candidates`) are already filtered by exact owner columns and
  skip the entry-scope check so an entry-less session still expires. Discovery measures session age from
  last activity (`updated_at <= cutoff`, or `expires_at <= cutoff`), excludes every session with a
  `resource_kind = 'session'` legal hold under any scope in SQL (`NOT EXISTS` over
  `prism_legal_holds_resource_idx` from migration `014_legal_hold_resource_index`) so held sessions never
  starve unheld ones, orders by `(updated_at, id)` over `prism_sessions_owner_updated_idx`, and pages with a
  keyset `cursor`; the deletion-time hold check still runs in case a hold lands concurrently between
  discovery and delete. `applyRetention` enforces `maxAgeDays` (and `expires_at`) and fails closed before
  reading with `PersistenceLifecycleError` (`ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED`, naming the field) if
  `maxEntriesPerSession`, `maxTotalBytes`, `archiveStore`, or `appliedKinds` is set on `policy`.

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

`prism_leases` and `prism_checkpoints` remain in place on rollback (0.15.x stores create them on demand).
Once rollback to schema 15 is no longer needed, drop the backup table with
`DROP TABLE prism_tenant_quota_backup;`.

Companion stores ship as named exports from the same persistence object, because they share one
database and one migration history: `createSqliteCheckpointStore`, `createSqliteLeaseStore`,
`createSqlitePersistenceLifecycle`, the migration/DDL constants (`MIGRATION_001_INIT` …
`MIGRATION_011_EVALUATIONS`, `ROLLBACK_015_SESSION_OWNER_COLUMNS`, `ROLLBACK_016_STORE_SERVICES`,
`ADAPTER_TABLE_NAMES`, `ADAPTER_INDEX_NAMES`), and
`applySqliteMigrations`/`assertSqliteSchemaReady`/`verifyMigrationIdempotency`. Their *contracts*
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
