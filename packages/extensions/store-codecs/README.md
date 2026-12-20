# @arnilo/prism-extensions/store-codecs

The row codecs, cursor codecs, ownership-scope helpers, and SQL query-semantics helpers that the
SQL session-store packages (`@arnilo/prism-extensions/store-sqlite`, `@arnilo/prism-extensions/store-postgres`) share, so
two adapters cannot drift on how a session entry becomes a row and back.

This is a **plain library**: it is not an agent package, default-exports no `definePackage`, claims
no slot, and changes nothing on its own. Nothing in the kernel imports it.

## Install

```bash
bun add @arnilo/prism-extensions
```

Hosts and evals also use its evaluation codecs and memory stores; `@arnilo/prism-extensions/store-sqlite`
and `@arnilo/prism-extensions/store-postgres` depend on it themselves.

## Usage

```ts
import { createSessionRowMappers, entrySearchFields, ownershipColumns } from "@arnilo/prism-extensions/store-codecs";

// The one store-specific seam is how the dialect represents the `redacted` boolean.
const mappers = createSessionRowMappers<number>({ encode: (redacted) => (redacted ? 1 : 0), decode: (row) => row === 1 });
const row = mappers.sessionEntryToRow(entry);
const roundTripped = mappers.rowToSessionEntry(row);
```

## What it changes

Nothing on an agent. It now also owns `prepareRunFeedback`, the in-memory feedback store, and the shared persistence-schema contract the SQL stores migrate against.

## What it provides

| Export group | Symbols | Purpose |
| --- | --- | --- |
| Row codecs | `createSessionRowMappers`, `canonicalSessionTimestamp`, `SessionEntryRow`, `RunRow`, `AgentEventRow`, `ToolCallRow`, `UsageRow`, `SessionRowMappers`, `RedactedCodec` | Session/run/event/tool-call/usage row encoding, with the dialect's `redacted` representation injected. |
| Cursors | `encodeBranchCursor`, `decodeBranchCursor` (entry cursors ride on the mappers) | Opaque keyset-pagination cursors used by entry, branch, and session pages. |
| Ownership | `ownershipColumns`, `ownershipScopeMatches`, `assertOwnershipScope`, `assertOwnershipRequired`, `ownershipScope` | The single ownership-scope comparison both SQL adapters route through. |
| Search | `entrySearchFields`, `clipSearchSnippet`, `parseSessionMetadata`, `safeSearchMetadata` | FTS dual-write fields and the safe (title/workspace-only) metadata subset in search hits. |
| Query builders | `StoreDialect`, `sqliteDialect`, `postgresDialect`, `sqlParams`, `storeTables`, `tablePageQuery`, `toKeysetPage`, `sessionEntryQuery`, `sessionListQuery`, `sessionSearchTail`, `runQuery`, `agentEventQuery`, `toolCallQuery`, `usageQuery`, `sessionRecordQuery`, `evaluationQuery`, `experimentReportQuery`, `runFeedbackQuery`, … | The query text both SQL stores run, written once; see [Store dialect and query builders](#store-dialect-and-query-builders). |
| Shared stores | `StoreDriver`, `createSqlLeaseStore`, `createSqlCheckpointStore`, `createSqlLifecycleStore`, `SqlLeaseStoreOptions`, `SqlCheckpointStoreOptions`, `SqlLifecycleStoreOptions`, `SqlSessionDeleteOutcome` | The lease, checkpoint and lifecycle stores both SQL stores run, over a small driver; see [Store driver and shared stores](#store-driver-and-shared-stores). |
| Companion rows | `assertCheckpointInput`, `assertLeaseInput`, `encodeCheckpointJson`, `decodeCheckpointCursor`, `parseStringArray`, `deepFreeze`, `throwIfAborted`, … | Checkpoint, lease, feedback, and lifecycle row helpers. |

## Store dialect and query builders

The SQLite and Postgres stores write each read query once, through these builders. A builder takes a
`StoreDialect` and the store's table names and returns bound SQL: `{ sql, params }`, plus the page limit
and cursor fields for a keyset page. The store runs it on its own driver and maps the rows. The dialect
holds what the two SQL languages spell differently: the placeholder (`?` or `$n`), null-safe equality,
JSON reads, substring match, `LIMIT … OFFSET`, and the recursive branch walk. The full-text match (FTS5
or tsvector) and the search select list stay in each store.

```ts
import { postgresDialect, runQuery, storeTables, toKeysetPage } from "@arnilo/prism-extensions/store-codecs";

const tables = storeTables((table) => `"app"."${table}"`); // SQLite: storeTables()
const page = runQuery(postgresDialect, tables, { sessionId, status: ["failed"], limit: 50 }, 500);
// page.sql: SELECT * FROM "app"."prism_runs" WHERE session_id = $1 AND status IN ($2) ORDER BY started_at ASC, id ASC LIMIT $3
const result = toKeysetPage(page, (await pool.query(page.sql, [...page.params])).rows, mapRow);
```

Table and column names come only from the stores' constants, and JSON keys in the text must be plain
identifiers (anything else throws). Every value from a query object is a bound parameter. The page
limit is checked with `storePageLimit` (evaluations and experiment reports keep their own 1–1000 check).

## Store driver and shared stores

The lease, checkpoint and lifecycle (legal hold, retention, tenant quota) stores are written once and run on
both SQL stores. Each takes a `StoreDriver`: `run(sql, params)` (answers `{ changes }`), `all`, `get`,
`transaction(fn)`, and the driver's `StoreDialect`. `@arnilo/prism-extensions/store-sqlite` and
`@arnilo/prism-extensions/store-postgres` build their own driver (`bun:sqlite`, a `pg` pool) and keep their
exported constructors (`createSqliteLeaseStore`, `createPostgresCheckpointStore`,
`createPostgresPersistenceLifecycle`, …), which now pass that driver to these stores.

```ts
import { createSqlLeaseStore, postgresDialect, type StoreDriver } from "@arnilo/prism-extensions/store-codecs";

const driver: StoreDriver = {
  dialect: postgresDialect,
  run: async (sql, params = []) => ({ changes: (await pool.query(sql, [...params])).rowCount ?? 0 }),
  all: async (sql, params = []) => (await pool.query(sql, [...params])).rows,
  get: async (sql, params = []) => (await pool.query(sql, [...params])).rows[0],
  transaction: async (fn) => fn(driver), // a real driver checks out one client for BEGIN … COMMIT
};
const leases = createSqlLeaseStore(driver, { table: '"app"."prism_leases"' });
```

The table names are the store's own constants, already qualified. `ready` (lease and checkpoint stores) is
awaited before each statement; a standalone store uses it for its table setup. The lifecycle store takes the
store's session delete (`deleteSession`) and, where a hold and a delete must serialize, `lockSession`, which
runs inside the hold insert's `transaction` (Postgres takes the session row lock; SQLite passes none, since its
writers are already serialized). The time arithmetic of a lease is the database's own clock in both dialects.

## Cost, security, and failure behavior

- **No I/O.** Codecs are pure; the optional memory stores hold detached, frozen records. The package opens no database and holds no client.
- **Bounded search fields.** `entrySearchFields` caps the indexed message body at 64 KiB and
  `clipSearchSnippet` caps snippets at the contract's byte limit, so a huge message cannot inflate the
  FTS index or a search page.
- **Safe metadata only.** `safeSearchMetadata` reduces session metadata to `title` and
  `workspaceRoot`, so a search hit can never carry another metadata key (or a credential) that a host
  wrote.
- **Fail closed.** `decodeEntryCursor`/`decodeBranchCursor` reject malformed cursors with a
  `TypeError`/`Error` instead of guessing, and a row whose JSON does not parse throws rather than
  returning a partial entry.

## License

MIT

## Evaluation records and experiment summaries

`prepareEvaluationRecord` and `prepareExperimentReportRecord` validate and freeze JSON snapshots,
apply an optional `{ redactor }` to content/metadata, and cap each row at 1 MiB.
`HARD_EVALUATION_RECORD_BYTES` and `HARD_EXPERIMENT_REPORT_BYTES` expose these fixed record-shape bounds. Listing pages
are bounded by the SQL store's `maxPageSize` (default 500, `DEFAULT_MAX_STORE_PAGE_SIZE`), and the run-feedback bounds
(`maxCommentBytes`, `maxTags`, `maxLinks`, `maxMetadataBytes`) by the host's values with no ceiling above them.
Evaluation ids, statuses, timestamps, scores and sampled flags are validated; experiment means
must be finite scores in [0, 1]. Aggregate text is limited to statistic methods and currency labels.
`EvaluationStoreError.code` distinguishes store validation (`ERR_PRISM_EVAL_STORE`), evaluation size
(`ERR_PRISM_EVAL_STORE_BOUNDS`), and summary size (`ERR_PRISM_EVAL_REPORT_BOUNDS`) failures.

`createMemoryEvaluationStore(initial = [], options = {})` and
`createMemoryExperimentReportStore(initial = [], options = {})` use these codecs for initial rows
and appends, reject duplicate ids, and enforce exact ownership on every query. Optional ownership
supports isolated unowned records; omitted owner fields never act as wildcards. Queries sort by
`createdAt` then `id`, support ascending/descending cursor pages (default 100, hard 1,000), and
honor abort signals. Experiment `latest({ datasetId, ...ownership, manifestMatch? })` returns the
newest matching summary, or `undefined`. Summary `metadata` is capped/redacted when explicitly
provided; evals' converter excludes per-record metadata and content.

`evaluationStoreConformance(factory)` exercises both evaluation and experiment capabilities
against the same ownership, filter, pagination, duplicate, bounds and summary contract.
