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
| `queryLimits` | object | kernel defaults | Store query limits: `maxListLimit` (100), `maxSearchLimit` (100), `maxSearchQueryBytes`, `maxSearchCursorBytes`, `searchSnippetBytes` (512), `ftsCandidates` (1,000). Host-only; a list or search page above the store's limit is refused. |
| `maxPageSize` | integer | `500` | Largest checkpoint, lifecycle or run-feedback page. |

A missing `url` fails the package load with a field-naming error, and an unresolvable ref fails it
naming the ref — never a value. A literal connection string in an `x-prism-secret` field is refused
by the kernel's config check (`secret_literal`) before any connection.

Pool warnings go to the package's logger (`prism.log`). Code that calls `createPostgresPersistence`
directly passes `logger` (`Pick<Logger, "warn">`); without it, nothing is logged.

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
  filters ownership on the `prism_sessions` owner columns.
- **Ownership.** The kernel's `entriesInScope` rule decides scope: a session is inside a scope only when
  every entry carries each named `tenantId`/`accountId`/`userId` value in its `metadata`. The owner columns
  index those stamps, written by the append statement itself (`appendMany` applies the batch's common
  stamp): an entry-less row with a `NULL` column takes the stamp; otherwise the column stays when it equals
  the stamp and becomes `NULL` when it does not, and `NULL` absorbs. An owner written by `appendSession` on
  an entry-less row counts as one more stamp. `listSessions`, `searchSessions`, `deleteSession`,
  `readBranchPath` and retention discovery (exact owner, `IS NOT DISTINCT FROM`) all read the columns. One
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
  `deleteSession` removes a session's entries, branches, runs, events, tool calls, usage, search rows,
  and idempotency keys in one transaction, after a fail-closed scope check. The transaction first locks the
  session row (`SELECT … FOR UPDATE`); a session under a legal hold placed under **any** scope is not deleted,
  and `deleteSession` throws `PersistenceLifecycleError` with code `ERR_PRISM_SESSION_HELD` (naming the
  session, never the hold's reason), which `agent.sessions.delete` passes through (plan 241 Task 8).
- `lifecycle.applyRetention` deletes through the same function, one transaction per session. Caller-named
  `candidates` pass the same entry-scope check: a candidate outside the caller's scope, or absent, is neither
  deleted nor listed anywhere in the result. Discovered candidates (no `candidates`) are already filtered by
  the owner columns and skip that check, so an entry-less session still expires. A held candidate lands in
  `skippedHeld`, whichever scope placed the hold. `putLegalHold` on a session takes the same row lock before
  its insert, so a hold and a delete of one session serialize: the hold blocks the delete or waits for it.
  Migration `014_legal_hold_resource_index` adds the owner-free `prism_legal_holds (resource_kind,
  resource_id)` index the hold check reads.
- **Event source wakes** (plan 246 Task 4). `createPostgresAgentEventSource` (`persistence.events`)
  holds one `LISTEN prism_agent_events` connection per source. Each `append` sends `pg_notify` with the
  run's wake key, the hex SHA-256 of `sessionId + "\0" + runId`, so another database session listening on
  the channel learns no ids. A notification wakes only the subscribers of its run (one map lookup); any
  other payload (the literal `"wake"` a 0.14.x writer sends during a rolling upgrade) and a listener
  reconnect wake every subscriber. A wake carries no data: the subscriber re-reads from its cursor, which
  rechecks ownership, so a wake is one pending flag and no amount of traffic overflows a subscription.
  `maxQueuedEvents` on `eventSource` limits does not apply to this source (the memory source still uses
  it); `maxSubscribers` still bounds subscriptions with `ERR_PRISM_AGENT_EVENT_SOURCE_OVERFLOW`. After a
  full page the subscriber reads the next page at once instead of waiting for a wake or `pollIntervalMs`.
- `mergeSessionMetadata` merges into the session record's `metadata` and bumps `version`, which is
  what the kernel's title path writes through.
- No `ON DELETE CASCADE` cleanup and no tenant table creation happen implicitly: migrations own the
  schema, this store owns the rows.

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

## Cost, security, failure behavior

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
