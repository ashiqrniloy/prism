# Phase 21 Part I — stores and knowledge: bounded ledger pages, atomic quotas, retention that does not starve, RAG deletes and filters, and a store dialect

## Objectives

- Fix the remaining store defects of the 2026-12-05 review: the JSONL idempotency key written before the entry (`packages/extensions/store-jsonl/src/jsonl-store.ts:323-328`), lease and checkpoint table setup that caches a rejected promise (`packages/extensions/store-postgres/src/leases.ts:21-32`, `checkpoints.ts:34-47`), tenant quota updates that lose increments (`store-postgres/src/lifecycle.ts:228-252`, `store-sqlite/src/lifecycle.ts:239-265`), retention discovery that starves behind held sessions (`store-postgres/src/lifecycle.ts:256-271`), ledger pages with no validated or capped limit (`store-sqlite/src/persistence.ts:1600-1621`), Postgres event retention options that nothing enforces (`store-postgres/src/event-source.ts:682-683`), query APIs over tables nothing writes (`src/contracts-core/persistence.ts:420, 426`), NUL characters that fail a Postgres append (`packages/extensions/store-codecs/src/search.ts:11-22`), and an owned pool left open when the first migration throws (`store-postgres/src/persistence.ts:157-188`).
- Fix the remaining RAG defects: deleted files stay retrievable (`packages/knowledge/rag/src/index-sources.ts:44-108`), the chunker degenerates when overlap exceeds half the window (`rag/src/chunk.ts:92, 97-105`), the metadata filter runs after the candidate cut (`rag/src/retrieve.ts:217`), and byte caps are checked after the whole body is in memory (`rag/src/connectors/google-drive.ts:274-276, 303-306`; `rag/src/index-sources.ts:194-200`).
- Remove the measured costs: JSONL `get(id)` scans every session file (`jsonl-store.ts:385-391`), Postgres ledger writes take six round trips per event (`event-source.ts:88-203`), scoped search does a leaf query per hit (`store-postgres/src/persistence.ts:1661-1664`), and RAG indexing is serial, restarts from zero and is aborted by the first caller's signal (`rag/src/index.ts:104-129`).
- Replace the two parallel 1,000-line SQL store bodies with a small dialect object and shared query builders in `@arnilo/prism-extensions/store-codecs` (REPORT §6.1 "Store dialect object"), and split each store into session, ledger, evaluation/feedback and query modules.

## Expected Outcome

- A JSONL append that fails leaves no idempotency key behind, so its retry writes the entry. `get(id)` answers from an id index for every session this store instance has read or written, and the parse cache holds a bounded number of sessions.
- Every SQL ledger query rejects a limit that is not an integer from 1 to the store's `maxPageSize` (default 500).
- `prism_leases` and `prism_checkpoints` are created by numbered migration 015 under the migration lock, and a failed standalone table setup is retried on the next call. One quota row exists per owner and resource kind, and `consumeTenantQuota` is one conditional `UPDATE`.
- `queryBranches` and `queryAgentDefinitions` leave the kernel's `ProductionPersistenceStore` and both stores; their never-written tables are dropped by migration 016 (with a rollback statement).
- Retention discovery skips held sessions in SQL, orders by last activity, pages with a keyset cursor, and refuses policy fields it does not enforce.
- `createPostgresPersistence(...).events.sweep()` enforces `maxRetentionAgeMs` and `maxRetainedEventsPerRun` for every event row, and the subscriber's 100,000-id `seen` set is gone.
- A message with a NUL character appends on Postgres; a failed first open closes the pool it created.
- Postgres writes one statement per ledger event and per run, tool-call and usage row; search hits get their leaf ids from one query per page.
- A re-index purges sources whose files are gone, skips unchanged files by content hash, indexes up to four files at once, survives the first caller's abort, and `rag:reindex` replaces the cached index promise. Chunking advances by at least `size - overlap`; filtered retrieval over-fetches until `topK` hits survive; byte caps are checked before a body is read.
- `createSqlitePersistence` and `createPostgresPersistence` are thin compositions of shared modules over a `StoreDialect`; `persistence.ts` in each store drops below 400 lines; parity tests prove both stores still answer every query identically.

This plan implements roadmap **Phase 21 Part I** (entry written by plan 253 Task 2; Phase 21 is not in `roadmap.md` until that task lands). Released after 0.15.0; no version bump or publish. It removes two members and four exported types from a kernel contract (`ProductionPersistenceStore.queryBranches`, `queryAgentDefinitions`, `BranchRecord`, `BranchQuery`, `AgentDefinitionRecord`, `AgentDefinitionQuery`) and adds a public library export to `@arnilo/prism-extensions/store-codecs`, so **Task 1 is the phase review**. It runs after plans 241 (Task 8: one scoped, hold-checked delete per store), 246 (owner columns and migration 014, keyed NOTIFY wakes, the JSONL parse cache, RAG per-file skips) and 254 (ownership end to end, the two-principal conformance leg), and keeps their tests green; it changes the same functions. Findings placed elsewhere: `stores-knowledge SK-S3` (wiki source paths) is plan 253's; `stores-knowledge SK-S5` (RAG ownership) is plan 254's; `verifyMigrationIdempotency` (area simplification item, also REPORT §6.2) is plan 267's, which names it; legal-hold and retention policy storage, archive-before-delete and RAG background indexing with connectors are plans 272 and 274. Backlog: "Append-only JSONL `appendMany` for an existing session" (`plans/backlog.md:1735`, P3) is **not planned** here: an `appendFile` of a batch can leave part of the batch on disk after a crash, and plan 246 Task 6 then repairs only the torn last line, so the earlier complete lines of a half-written batch would survive, which breaks `appendMany`'s all-or-nothing rule; the entry stays open. "RAG indexes lazily, not in the background" (`plans/backlog.md:506`) stays with plan 274. Postgres findings are read, not run, in the review (except `SK-3`); every Postgres task has a live leg on the repo's path: `podman run -d --rm --name prism-pg -e POSTGRES_PASSWORD=prism -p 5432:5432 docker.io/library/postgres:17`, `export PRISM_TEST_POSTGRES_URL=postgres://postgres:prism@localhost:5432/postgres`, `env -u CLAUDECODE bun run test:postgres`. The probes lived in a git-ignored folder (`code-reviews/2026-12-05-non-memory/probes/stores-knowledge/`), so each task restates its scenario.

Cost knobs: Task 8's `events.sweep()` deletes rows only when the host calls it (one bounded `DELETE` per batch); Task 11's indexing concurrency (`indexConcurrency`, default 4) trades embedder request rate for indexing time; Task 13's filtered over-fetch adds at most three extra store queries per filtered retrieval. Each is stated in its README.

## Tasks

- [ ] Task 1: Phase review (read-only)
  - Acceptance Criteria:
    - Functional: The task note records, citing `file:line` on the tree after plans 241, 246 and 254:
      - (a) **Dead query members.** Every caller of `queryBranches`, `queryAgentDefinitions`, `BranchRecord`, `BranchQuery`, `AgentDefinitionRecord`, `AgentDefinitionQuery` (`timeout 60 graft callers queryBranches --depth all`, the same for the others): today `src/contracts-core/persistence.ts:318-324, 377-385, 420, 426`, both stores (`store-sqlite/src/persistence.ts:938, 1128`; `store-postgres/src/persistence.ts:933, 1132`), `src/__tests__/persistence-contracts.types.test.ts:43, 70, 330, 345`, `examples/external-app-db-backed.ts:166, 202` and its copy under `packages/hosts/host-builder/data/examples/`, and `scripts/compat-baseline/arnilo__prism.txt:346`. Any non-test caller outside these stops Task 5.
      - (b) **Never-written tables.** For `prism_branches`, `prism_agent_definitions`, `prism_tenants`, `prism_accounts`, `prism_users`: every `INSERT`/`UPDATE` in `src/ packages/ apps/ scripts/ examples/`; every foreign key that references them from a table something writes (`store-sqlite/src/ddl.ts:3-30`, `store-postgres/src/ddl.ts:11-40`); their entries in the schema model (`store-codecs/src/persistence-schema.ts`), `ADAPTER_INDEX_NAMES`, `leastPrivilegeGuidance`, and step 001's content; and whether a drop step can leave the checksums of steps 1–14 unchanged (the plan 246 Task 2 technique).
      - (c) **Migration state.** `PERSISTENCE_SCHEMA_VERSION` after plan 246 (expected 14), so Task 4 adds step 015 and Task 5 adds step 016; how each runner dispatches steps (`store-sqlite/src/migrations.ts:51-66`, `store-postgres/src/migrations.ts:45-59`) and whether a SQLite step can run conditional DDL (SQLite has no `ADD COLUMN IF NOT EXISTS`).
      - (d) **Quota duplicates.** Whether existing databases can hold more than one `prism_tenant_quotas` row per `(COALESCE(tenant_id,''), COALESCE(account_id,''), COALESCE(user_id,''), resource_kind)` (the `UNIQUE` at `persistence-schema.ts:488` does not stop rows whose owner keys are `NULL`), and whether the schema model can express an expression index or must list it as adapter-local.
      - (e) **Store-codecs surface.** Exports of `@arnilo/prism-extensions/store-codecs` today (`store-codecs/src/index.ts`), what the dialect export adds, the existing parity tests (`store-codecs/src/__tests__/parity.test.ts`) and what they cover; the function boundaries of `createSqlitePersistence` (`store-sqlite/src/persistence.ts:150-1174`) and `createPostgresPersistence` (`store-postgres/src/persistence.ts:157-1197`) for the module split of Task 16.
      - (f) **RAG stores.** That `createMemoryVectorStore` and `createPostgresVectorStore` (`packages/memory/core/src/vector-memory.ts`, `packages/memory/core/src/postgres/index.ts`) implement `listByThread` (`packages/memory/core/src/types.ts:320`) for a RAG scope's thread (`threadId = corpusId`, `rag/src/sources.ts`), and what `replaceSource` does with `contentHash` (`rag/src/sources.ts:42-80`).
      - (g) **JSONL `get`.** Every kernel caller of `SessionStore.get` (`src/agent-session/session.ts:1729-1741`, snapshot revalidation) and whether the store has always read or written the session before such a call in the same process.
    - Performance: n/a — read-only.
    - Code Quality: Each finding that changes Tasks 2–16 is written as "Task N assumed X; the code does Y; Task N changes to Z". A finding in (a) or (b) that invalidates Task 5 stops the plan for a re-cut before any code.
    - Security: Records whether any dropped table or removed member is named in `docs/host-security.md` least-privilege guidance, so Task 5 corrects the docs with the code.
  - Approach:
    - Documentation Reviewed:
      - `code-reviews/2026-12-05-non-memory/areas/stores-knowledge.md` (SK-8 to SK-19, SK-S4, SK-P2 to SK-P5, SK-C1, simplification list); REPORT §3.9, §4, §5, §6.1
      - Plans 241 Task 8, 246 Tasks 1–8, 254 (ownership leg)
      - `docs/testing.md` (store conformance legs), `docs/migration.md`, `docs/limits.md`
    - Options Considered:
      - Skip the review and let each task check its own assumptions — rejected: Tasks 4, 5 and 16 change a kernel contract, the schema and a public library surface; a wrong assumption there leaves migrations that cannot be undone.
    - Chosen Approach:
      - Read, record, confirm or re-cut Tasks 2–16.
    - API Notes and Examples:
      ```bash
      timeout 60 graft callers queryBranches --depth all
      timeout 60 graft grep "prism_branches"
      timeout 60 graft skeleton packages/extensions/store-postgres/src/persistence.ts
      ```
    - Files to Create/Edit:
      - `plans/261-…md`: the task note only
    - References:
      - stores-knowledge SK-9, SK-10, SK-18, SK-C1, SK-P2, SK-14; REPORT §6.1 (store dialect object)
  - Test Cases to Write:
    - none — read-only
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — the review changes no behavior
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 2: JSONL: the idempotency key is recorded after the write, and `get(id)` does not scan the directory
  - Acceptance Criteria:
    - Functional:
      - Scenario (probe `jsonl-probe.ts` part 2): append `b1`, make `s1.jsonl` read-only (`chmod 0444`), append `b2` with `{ expectedParentId: "b1", tip: true, idempotencyKey: "run-1" }` → `EACCES`; restore the mode and retry the same call → today `SessionAppendConflictError` with `idempotencyDuplicate: true`, and `b2` is never written. After: the retry writes `b2`.
      - `append` adds the key to `idempotencySeen` and persists the key file only after `appendFile` returned and the size check passed (`jsonl-store.ts:323-336`). A crash between the entry write and the key write leaves the entry without a durable key; a retry then fails the duplicate-id check (`:320-322`) or the tip check, as an exact retry already does in the same process, and the README says so.
      - `get(id)` first looks in an in-memory `id → sessionId` index filled from every parse (`readEntries`, `readParsed`) and every successful `append`/`appendMany` of this instance; on a hit it reads that one session through the cache. On a miss it scans as today and fills the index as it reads. Scenario (probe `jsonl-probe.ts` part 4): one `get("g299")` in a 300-session directory read 300 files (116 ms), and each later call still stat'ed 300 files; after, a `get` of an id this instance appended reads at most one file.
      - The parse cache (`jsonl-store.ts:133`) holds at most `maxCachedSessions` sessions (new option, default 64), least recently used first out; the id index drops a session's ids when its cache entry is evicted or the session is deleted. `deleteSession` clears both.
    - Performance: A kernel snapshot revalidation (`src/agent-session/session.ts:1732`) reads one session file at most, not the whole directory. Memory is bounded by `maxCachedSessions` parsed sessions plus their id index.
    - Code Quality: The index lives beside the cache and is maintained in the two functions that fill the cache; no second cache.
    - Security: n/a — no new input crosses a trust boundary; the key file format is unchanged.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/store-jsonl/src/jsonl-store.ts:125-175` (cache, `readParsed`, `readEntries`), `:252-275` (key file), `:279-339` (`append`), `:381-391` (`list`, `get`), `:432-440` (`deleteSession`); plan 246 Tasks 6–7 (torn tail, cached parse for append)
      - `src/agent-session/session.ts:1723-1741` (`revalidateSnapshot`), `src/contracts-core/session.ts:68` (`get?(id)`)
      - Task 1 (g)
      - `plans/backlog.md:1735` "Append-only JSONL `appendMany` for an existing session": not planned (header paragraph).
    - Options Considered:
      - Add a `sessionId` hint to `SessionStore.get` — rejected: a kernel contract change for one store's cost, and the index answers the kernel's only caller.
      - Persist the id index to disk — rejected: a second file to keep consistent; the single-process store rebuilds it from what it reads.
      - Write the key before the entry and delete it on failure — rejected: a crash between the two still leaves a key without an entry, the case being fixed.
    - Chosen Approach:
      - Key after write; an in-memory id index and an LRU-bounded parse cache.
    - API Notes and Examples:
      ```ts
      const store = createJsonlSessionStore({ dir: ".prism/sessions", maxCachedSessions: 64 });
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-jsonl/src/jsonl-store.ts`, `packages/extensions/store-jsonl/src/index.ts` (config schema `maxCachedSessions`)
      - `packages/extensions/store-jsonl/src/__tests__/jsonl-store.test.ts`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive option): `bun scripts/release.mjs gate --update-baseline`, diff in the task note
      - `scripts/limits-inventory.json`, `docs/limits.md` (`bun scripts/limits-inventory.mjs --update`, then `--emit-docs`)
      - `packages/extensions/store-jsonl/README.md`, `CHANGELOG.md`
    - References:
      - stores-knowledge SK-8, stores-knowledge SK-P2; probe `jsonl-probe.ts` parts 2 and 4; `plans/backlog.md:1735`
  - Test Cases to Write:
    - `failed_append_does_not_record_its_idempotency_key` (the probe, part 2): the retry writes `b2`. Fails while the key is persisted before `appendFile`.
    - `exact_retry_after_success_is_still_a_duplicate`: the existing dedup case stays green.
    - `get_reads_one_file_for_a_known_id` (the probe, part 4): `JSONL_FILE_READS` grows by at most 1. Fails with the directory scan.
    - `get_of_an_unknown_id_scans_and_indexes`.
    - `cache_evicts_beyond_max_cached_sessions`: 70 sessions read with `maxCachedSessions: 64`; the cache size is 64 and the evicted session's ids leave the index.
    - `delete_session_clears_cache_and_index`.
    - `storeConformance` on JSONL stays green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — retry after a failed write now succeeds; a new option
    - Docs pages to create/edit:
      - `packages/extensions/store-jsonl/README.md`: Configuration row `maxCachedSessions`; "Cost, security, and failure behavior" (key after write; crash window; `get` cost)
      - `docs/limits.md`: regenerated row
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed and Performance
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 3: SQL ledger query pages validate and cap their limit
  - Acceptance Criteria:
    - Functional:
      - `queryRuns`, `queryEvents`, `queryToolCalls`, `queryUsage`, `queryEntries`, `querySessions`, `queryBranches`, `queryRetentionPolicies` and `queryMigrations` on SQLite and Postgres resolve `limit` through one helper `storePageLimit(limit, maxPageSize)` in `store-codecs`: `undefined` → 100 (today's `DEFAULT_QUERY_LIMIT`, capped at `maxPageSize`); a value that is not a safe integer from 1 to `maxPageSize` throws `RangeError("limit must be an integer from 1 to <maxPageSize>")`, the error `queryEntries` already throws for non-positive values (`store-sqlite/src/persistence.ts:959-961`).
      - `maxPageSize` is the option the stores already take (`createSqlitePersistence({ maxPageSize })`, default `DEFAULT_MAX_STORE_PAGE_SIZE` = 500, `store-codecs/src/lifecycle.ts:23`), so checkpoint, lifecycle, feedback and ledger pages share one bound.
      - Scenario (probe `sqlite-probe.ts`, limit block): seven runs; `queryRuns({ limit: -2 })` → today `LIMIT -1`, every row read, 5 of 7 returned with `nextCursor` set; `queryRuns({ limit: 1e9 })` accepted. After: both throw `RangeError`.
    - Performance: A ledger page reads at most `maxPageSize + 1` rows.
    - Code Quality: One helper shared by both stores and by `queryTable`; the inline check in `queryEntries` is deleted.
    - Security: A caller cannot make a page read the whole table; the bound is the host's `maxPageSize`, never raised by a query (plan 239 rule: no hard ceiling above the host value).
  - Approach:
    - Documentation Reviewed:
      - `store-sqlite/src/persistence.ts:117` (`DEFAULT_QUERY_LIMIT`), `:938-962`, `:1589-1629` (`queryTable`); `store-postgres/src/persistence.ts:1722-1767` (`queryTable`)
      - `store-codecs/src/lifecycle.ts:18-23, 160-167` (`lifecyclePageLimit`), `store-codecs/src/run-feedback.ts:160-214` (clamping `pageLimit`)
      - `src/contracts-core/persistence.ts:39-45` (`PersistenceQuery.limit`)
      - Probe `sqlite-probe.ts` limit block (scenario above).
    - Options Considered:
      - Clamp an oversized limit to `maxPageSize` as feedback pages do — rejected: a caller asking for 1e9 rows and silently getting 500 cannot tell a short page from the end; `nextCursor` would hide it, but the lifecycle rule (throw) is the stricter existing precedent.
      - A new error class — rejected: `RangeError` is what these methods already throw for a bad limit.
    - Chosen Approach:
      - One validating helper with the existing default and the store's existing bound.
    - API Notes and Examples:
      ```ts
      export function storePageLimit(limit: number | undefined, maxPageSize = DEFAULT_MAX_STORE_PAGE_SIZE): number;
      await db.queryRuns({ limit: -2 }); // RangeError: limit must be an integer from 1 to 500
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-codecs/src/lifecycle.ts` (or a new `store-codecs/src/paging.ts`; tentative — placed where `DEFAULT_MAX_STORE_PAGE_SIZE` lives), `packages/extensions/store-codecs/src/index.ts`
      - `packages/extensions/store-sqlite/src/persistence.ts`, `packages/extensions/store-postgres/src/persistence.ts`
      - `packages/extensions/store-sqlite/src/__tests__/sqlite-persistence.test.ts`, `packages/extensions/store-postgres/src/__tests__/postgres-integration.test.ts`, `packages/extensions/store-codecs/src/__tests__/paging.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive `storePageLimit`)
      - `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`, `CHANGELOG.md`
    - References:
      - stores-knowledge SK-12; probe `sqlite-probe.ts`
  - Test Cases to Write:
    - `negative_limit_is_refused` (the probe): fails with today's `LIMIT -1`.
    - `oversized_limit_is_refused`: `1e9` and `maxPageSize + 1` throw.
    - `limit_is_bounded_by_host_max_page_size`: with `maxPageSize: 50`, `limit: 50` passes and `51` throws.
    - `default_limit_is_100`.
    - The Postgres twins in `postgres-integration.test.ts` (live).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — ledger queries reject out-of-range limits
    - Docs pages to create/edit:
      - `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`: `maxPageSize` now bounds ledger queries too
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 4: Migration 015: lease and checkpoint tables under the migration lock, and one quota row per owner with an atomic consume
  - Acceptance Criteria:
    - Functional:
      - New step `015_store_services` in `createPersistenceMigrationContract`; `PERSISTENCE_SCHEMA_VERSION` 14 → 15. It creates `prism_leases` and `prism_checkpoints` exactly as `createSqliteLeaseStore`/`createPostgresLeaseStore` and the checkpoint stores create them today (columns, `fencing_token`, `prism_leases_expiry_idx`, `prism_checkpoints_list_idx`), idempotently, so a database where the stores already created them migrates without change. Both tables join the schema model and the shape check.
      - When `createSqlitePersistence`/`createPostgresPersistence` build the lease and checkpoint stores (`store-sqlite/src/persistence.ts:666-667`, `store-postgres/src/persistence.ts:539-541`), the stores skip their own setup. The standalone exports (`createPostgresLeaseStore(pool)`, `createPostgresCheckpointStore(pool)`, and the SQLite pair) keep their setup for a database the persistence never migrated, and the Postgres pair clears its cached `ready` promise when it rejects, so the next call retries.
      - Scenario (`SK-9`, read): the first `ensureReady()` fails (a transient error, or two processes racing `CREATE TABLE IF NOT EXISTS`, which can fail with a unique violation on `pg_type`); today every later lease and checkpoint call rejects with that error until restart. After: the next call retries; through the persistence, setup is a migration under the advisory lock (`store-postgres/src/migrations.ts:33-37`).
      - Step 015 also merges duplicate quota rows (same owner keys compared with null-safe equality and same `resource_kind`) into the oldest row with `used_count` = the largest of them and `limit_count` from the most recently updated one, copies each merged-away row into `prism_tenant_quota_backup`, and creates the unique index `prism_tenant_quotas_owner_kind_uidx` on `(COALESCE(tenant_id,''), COALESCE(account_id,''), COALESCE(user_id,''), resource_kind)` (adapter-local if Task 1 (d) finds the model cannot express it).
      - `consumeTenantQuota` is one statement: `UPDATE … SET used_count = used_count + $d, updated_at = $t WHERE <owner null-safe> AND resource_kind = $k AND used_count + $d <= limit_count RETURNING limit_count, used_count`. Zero rows → one `SELECT` decides `ERR_PRISM_LIFECYCLE_QUOTA` (not configured) or `ERR_PRISM_LIFECYCLE_QUOTA_EXHAUSTED`. `setTenantQuota` is one `INSERT … ON CONFLICT` on the new index that updates `limit_count` only where `used_count <= excluded.limit_count`, else throws "quota already exceeded" as today.
      - Scenario (`SK-10`, read): two concurrent `consumeTenantQuota` calls read `used = 5` and both write 6; across processes on SQLite the same. After: 50 concurrent consumes of 1 against limit 40 leave `used = 40` and exactly 10 `ERR_PRISM_LIFECYCLE_QUOTA_EXHAUSTED`.
      - Rollback: `ROLLBACK_015_STORE_SERVICES` (SQLite) and `buildRollback015Ddl(schema)` (Postgres) drop the unique index, restore the backed-up quota rows, drop the backup table, and delete the 015 history row; the lease and checkpoint tables are left in place (0.15.x stores create them on demand). A 0.15.x store then opens the database.
    - Performance: Quota consume is one round trip on the success path (two on refusal). Migration 015 reads `prism_tenant_quotas` once.
    - Code Quality: The DDL lives beside the other migration constants; lease and checkpoint DDL is defined once and used by both the migration and the standalone setup.
    - Security: A quota can no longer be exceeded by concurrent consumers. The backup table holds owner ids and counters only.
  - Approach:
    - Documentation Reviewed:
      - `store-postgres/src/leases.ts:20-40`, `store-postgres/src/checkpoints.ts:33-50`, `store-sqlite/src/leases.ts:19-32`, `store-sqlite/src/checkpoints.ts:32-56`
      - `store-postgres/src/lifecycle.ts:183-252`, `store-sqlite/src/lifecycle.ts:200-265`; `store-codecs/src/persistence-schema.ts:477-488, 715-724` (quota table, `uniqueKeys`, owner index)
      - Plan 246 Task 2 (migration 014 pattern: backup table, rollback export, checksums of earlier steps pinned); Task 1 (c), (d)
      - PostgreSQL `CREATE UNIQUE INDEX` on expressions and `INSERT … ON CONFLICT` with an expression index inference (`ON CONFLICT ((COALESCE(tenant_id,'')), …)`), PostgreSQL 17 docs; SQLite expression indexes and `ON CONFLICT` upsert (SQLite ≥ 3.24, bundled with Bun)
    - Options Considered:
      - `SELECT … FOR UPDATE` before the update — rejected: two round trips and a transaction for what one conditional `UPDATE` does; SQLite has no row lock.
      - Replace `NULL` owner keys with `''` in the column itself — rejected: changes a stored value every reader compares with `IS NULL`.
      - Keep the lease and checkpoint tables outside migrations and only clear `ready` — rejected: they stay outside the shape check and the advisory lock, the other half of the finding.
    - Chosen Approach:
      - One migration step for both, a conditional update for consume, an upsert for set, and a retryable standalone setup.
    - API Notes and Examples:
      ```sql
      UPDATE prism.prism_tenant_quotas SET used_count = used_count + $5, updated_at = $6
       WHERE tenant_id IS NOT DISTINCT FROM $1 AND account_id IS NOT DISTINCT FROM $2
         AND user_id IS NOT DISTINCT FROM $3 AND resource_kind = $4 AND used_count + $5 <= limit_count
      RETURNING limit_count, used_count;
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-codecs/src/persistence-schema.ts` (version 15, step 015, model tables and index)
      - `packages/extensions/store-sqlite/src/{ddl,migrations,leases,checkpoints,lifecycle,persistence,index}.ts`
      - `packages/extensions/store-postgres/src/{ddl,migrations,leases,checkpoints,lifecycle,persistence,index}.ts`
      - Tests: `store-sqlite/src/__tests__/sqlite-persistence.test.ts`, `store-sqlite/src/__tests__/lifecycle.test.ts`, `store-postgres/src/__tests__/postgres-integration.test.ts`, `store-postgres/src/__tests__/leases.test.ts` (new, offline fake pool), `store-codecs/src/__tests__/persistence-schema.test.ts` (checksum pin)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (`PERSISTENCE_SCHEMA_VERSION = 15`, rollback exports, `ADAPTER_INDEX_NAMES`): regenerate, diff in the task note
      - `packages/hosts/host-builder/data/api.json` (regenerated by `bun scripts/host-builder-index.mjs`)
      - `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`, `docs/migration.md`, `CHANGELOG.md`
    - References:
      - stores-knowledge SK-9, stores-knowledge SK-10; plan 246 Task 2
  - Test Cases to Write:
    - `failed_lease_setup_is_retried` (offline fake pool: the first `CREATE TABLE` rejects, the second call succeeds). Fails while `ready` caches the rejection.
    - `persistence_lease_store_skips_table_setup`: no `CREATE TABLE` issued by the lease store when built by the persistence.
    - `concurrent_quota_consumes_do_not_lose_updates` (SQLite, two connections; Postgres live, 50 concurrent): `used = 40`, 10 refusals. Fails with read-then-write.
    - `quota_rows_with_null_owner_keys_are_unique`: a second `setTenantQuota` for the same `NULL`-account owner updates, never inserts.
    - `migration_015_merges_duplicate_quota_rows` and `migration_015_rollback_restores_the_014_state` (both dialects; Postgres live).
    - `migration_015_keeps_existing_lease_and_checkpoint_rows`: tables created by the 0.15.0 stores, rows present → unchanged after the step.
    - `migration_history_checksums_1_to_14_unchanged`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a schema version, a migration, rollback exports, quota semantics under concurrency
    - Docs pages to create/edit:
      - `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`: migration 015, its rollback, quota concurrency
      - `docs/migration.md`: a 015 bullet in the post-0.15.0 section
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed and Changed (migration)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 5: Query APIs over never-written tables are removed, and migration 016 drops the tables
  - Acceptance Criteria:
    - Functional:
      - `ProductionPersistenceStore` (`src/contracts-core/persistence.ts:411-437`) loses `queryBranches` and `queryAgentDefinitions`; `BranchRecord`, `BranchQuery`, `AgentDefinitionRecord`, `AgentDefinitionQuery` leave the kernel exports. Both stores delete their implementations and row mappers (`rowToBranchRecord`, `rowToAgentDefinitionRecord` in `store-codecs`). Every caller from Task 1 (a) is updated in this task (the types test, `examples/external-app-db-backed.ts`, the host-builder example copy).
      - New step `016_drop_unwritten_tables`; `PERSISTENCE_SCHEMA_VERSION` 15 → 16. It drops `prism_branches` and `prism_agent_definitions`, and `prism_tenants`, `prism_accounts`, `prism_users` unless Task 1 (b) finds a writer or a foreign key from a written table (then those three stay and the task note says why). The delete paths stop naming `prism_branches` (`store-sqlite/src/persistence.ts:1262`, the lifecycle purge lists). The schema model and `ADAPTER_INDEX_NAMES` lose the tables and their indexes, with steps 1–15 checksums unchanged.
      - Before dropping, step 016 checks each table is empty; a non-empty table (a host wrote to it outside Prism) fails the migration with `ERR_PRISM_PERSISTENCE_MIGRATION` naming the table, so no data is dropped silently. The README gives the statement to export and empty it.
      - Rollback: `ROLLBACK_016_DROP_UNWRITTEN_TABLES` / `buildRollback016Ddl(schema)` recreate the tables and indexes empty and delete the 016 history row.
      - `queryRetentionPolicies` and `prism_retention_policies` stay: plan 272 adds their writer (retention as a subsystem). Task 6 handles the policy fields `applyRetention` does not read.
      - Owner decision recorded in this task's note before code: the drop is the default; if the owner prefers to keep the tables, step 016 is skipped and the README marks them reserved.
    - Performance: n/a — removes code and empty tables.
    - Code Quality: No alias for the removed members (roadmap rule). The retired names enter the standing sweep.
    - Security: `docs/host-security.md` least-privilege guidance loses the dropped tables (Task 1 security finding).
  - Approach:
    - Documentation Reviewed:
      - `src/contracts-core/persistence.ts:318-324, 377-385, 411-437`; `store-sqlite/src/persistence.ts:938-956, 1128-1150, 1257-1273`; `store-postgres/src/persistence.ts:933-950, 1132-1150`; `store-sqlite/src/ddl.ts:3-30, 394-410`; `store-postgres/src/ddl.ts:11-40`
      - `store-codecs/src/index.ts:395-410` (row mappers)
      - Task 1 (a), (b); `stores-knowledge SK-18` scenario: no `INSERT` exists, so `queryBranches`, `queryAgentDefinitions` and `queryRetentionPolicies` always return empty.
    - Options Considered:
      - Add writers for branches and agent definitions — rejected: nothing in the kernel produces those records (branches are derived from entries; agent definitions are host config), so a writer would be speculative.
      - Remove the methods and keep the tables — rejected as the default: empty tables in the published schema keep implying a feature; kept as the owner's alternative.
    - Chosen Approach:
      - Remove the dead contract members, drop the empty tables behind an emptiness check, keep the retention-policy table for plan 272.
    - API Notes and Examples:
      ```ts
      // removed: store.queryBranches(...), store.queryAgentDefinitions(...)
      ```
    - Files to Create/Edit:
      - `src/contracts-core/persistence.ts`, `src/index.ts` (exports), `src/__tests__/persistence-contracts.types.test.ts`, `src/__tests__/public-export-contract.test.ts` (root-export freeze, deliberately)
      - `packages/extensions/store-codecs/src/{index,persistence-schema}.ts`
      - `packages/extensions/store-sqlite/src/{ddl,migrations,persistence,lifecycle,index}.ts`, `packages/extensions/store-postgres/src/{ddl,migrations,persistence,lifecycle,index}.ts`
      - `examples/external-app-db-backed.ts`; `packages/hosts/host-builder/data/examples/` and `data/api.json` (regenerated by `bun scripts/host-builder-index.mjs`)
      - Tests: `store-sqlite/src/__tests__/sqlite-persistence.test.ts`, `store-postgres/src/__tests__/postgres-integration.test.ts`, `store-codecs/src/__tests__/persistence-schema.test.ts`
      - `scripts/compat-baseline/arnilo__prism.txt`, `scripts/compat-baseline/arnilo__prism-extensions.txt`: `bun scripts/release.mjs gate --update-baseline`; `bun scripts/retired-names.mjs --generate` (`scripts/retired-names.json`); `scripts/retired-names.test.mjs` green; removals attributed to this plan in the task note
      - `docs/host-security.md`, `docs/migration.md`, `docs/testing.md` (if it names the members), `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`, `CHANGELOG.md`
    - References:
      - stores-knowledge SK-18; REPORT §3.9
  - Test Cases to Write:
    - `migration_016_drops_empty_unwritten_tables` (both dialects; Postgres live).
    - `migration_016_refuses_a_non_empty_table`: a row in `prism_agent_definitions` → `ERR_PRISM_PERSISTENCE_MIGRATION` naming it; nothing dropped.
    - `migration_016_rollback_recreates_the_tables`.
    - `delete_session_no_longer_touches_prism_branches`: `deleteSession` and retention succeed on a schema-16 database.
    - `no_retired_name_in_live_tree` (`scripts/retired-names.test.mjs`) green; `examples_demos_run_to_completion_and_emit_no_secret` green with the updated example.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — kernel contract members and types removed; tables dropped
    - Docs pages to create/edit:
      - `docs/migration.md`: removed members and migration 016
      - `docs/host-security.md`: least-privilege table list
      - `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`: migration 016 and its emptiness check
      - `CHANGELOG.md`: `## [Unreleased]`, Removed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 6: Retention discovery skips held sessions in SQL, uses last activity, pages by keyset, and refuses policy fields it does not enforce
  - Acceptance Criteria:
    - Functional:
      - Discovery (`discoverSessions`, `store-postgres/src/lifecycle.ts:256-271`, `store-sqlite/src/lifecycle.ts:269-286`) excludes in SQL every session with a `resource_kind = 'session'` hold, under any scope (plan 241 Task 8's hold rule), and selects exactly `limit` rows; the `limit * 2` over-read and the in-memory `held` filter go.
      - Age is measured from last activity: `updated_at <= cutoff` (or `expires_at <= cutoff`), ordered by `(updated_at, id)`, served by plan 246's `prism_sessions_owner_updated_idx`. Today it is `created_at`, so a session active yesterday but created 100 days ago is purged by `maxAgeDays: 90`.
      - `cursor` is a keyset `(updated_at, id)` token for discovery; today `candidates.indexOf(input.cursor)` (`:125-128`) searches only the current `limit * 2` window, so a cursor that fell out of it restarts from the start.
      - `applyRetention` with any of `maxEntriesPerSession`, `maxTotalBytes`, `archiveStore` or `appliedKinds` set in `policy` throws `PersistenceLifecycleError` with code `ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED` naming the field, before reading anything. Today they are accepted and ignored (`SK-18`).
      - Scenario (`SK-11`, read): more than `2 × limit` held sessions are the oldest; today every call returns `deleted: []` because discovery reads only the oldest `limit * 2` rows, all held, and a deletable session behind them is never reached. After: the deletable session is returned on the first page.
      - `candidates` keeps plan 241 Task 8's behavior (scope check, holds, no foreign ids in the result).
    - Performance: Discovery is one indexed range read of `limit` rows; holds are checked by an indexed `NOT EXISTS`.
    - Code Quality: One discovery query shape per dialect; the cursor encoding is shared through `store-codecs`.
    - Security: Fail closed on unenforced policy fields, so a host never believes a byte or entry cap is applied when it is not.
  - Approach:
    - Documentation Reviewed:
      - `store-postgres/src/lifecycle.ts:112-157, 256-271`; `store-sqlite/src/lifecycle.ts:100-159, 269-286`; plan 241 Task 8 (one delete function, hold rule), plan 246 Task 1 (column scope), Task 2 (`prism_sessions_owner_updated_idx`)
      - `src/contracts-core/persistence.ts:255-266` (`RetentionPolicy` fields), `store-codecs/src/lifecycle.ts:72-84` (`ApplyRetentionInput`, `ApplyRetentionResult`)
      - `docs/host-security.md:174-190` (retention and holds)
    - Options Considered:
      - Keep `created_at` — rejected: retention by age of an active conversation deletes live work; last activity is what "age" means for a session.
      - Implement `maxEntriesPerSession` and `maxTotalBytes` now — rejected: plan 272 makes retention a subsystem with stored policies; here the fields fail closed until then.
    - Chosen Approach:
      - SQL-side hold exclusion, activity-based age, keyset paging, fail-closed policy fields.
    - API Notes and Examples:
      ```ts
      await lifecycle.applyRetention({ tenantId: "t1", policy: { maxAgeDays: 90, maxTotalBytes: 1e9 } });
      // throws PersistenceLifecycleError { code: "ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED" } naming maxTotalBytes
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-postgres/src/lifecycle.ts`, `packages/extensions/store-sqlite/src/lifecycle.ts`, `packages/extensions/store-codecs/src/lifecycle.ts` (cursor codec, error code)
      - `packages/extensions/store-sqlite/src/__tests__/lifecycle.test.ts`, `packages/extensions/store-postgres/src/__tests__/postgres-integration.test.ts`
      - `packages/hosts/host-builder/data/errors.json` (regenerated, new code)
      - `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`, `docs/host-security.md` (retention paragraph), `CHANGELOG.md`
    - References:
      - stores-knowledge SK-11 (starvation half; the transactional half is plan 241 Task 8), stores-knowledge SK-18 (retention fields)
  - Test Cases to Write:
    - `held_sessions_do_not_starve_retention`: `limit: 2`, five held oldest sessions, one deletable → deleted on the first call. Fails with the `limit * 2` window.
    - `retention_age_uses_last_activity`.
    - `discovery_cursor_pages_by_keyset`: three pages over seven sessions visit each once.
    - `unenforced_policy_fields_are_refused` (table-driven over the four fields).
    - Postgres twins (live).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — what retention deletes and when; a new error code
    - Docs pages to create/edit:
      - `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`: retention by last activity; supported policy fields
      - `docs/host-security.md`: the retention paragraph
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed and Changed (age measured from last activity)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 7: Postgres: NUL characters do not fail an append, and a failed first open closes the pool it created
  - Acceptance Criteria:
    - Functional:
      - `entrySearchFields` (`store-codecs/src/search.ts:11-22`) removes `\u0000` from `label`, `summary` and `body`; these only feed the search table, so the entry is unchanged.
      - The plain-text entry columns `label` and `summary` (`sessionEntryToRow`, `store-codecs/src/index.ts:156-172`) carry NUL as U+FFFD in both dialects; the JSON columns are unaffected (`JSON.stringify` escapes NUL as `\u0000`). The README states the replacement. This task first checks whether any `::jsonb` cast in a query path (`store-postgres/src/persistence.ts`, metadata casts) can meet a `\u0000` escape (Postgres `jsonb` rejects it); if one can, the same task makes that path read the column as text or strips the escape on write, and the note records which.
      - Scenario (`SK-17`, read; probe turned test): an assistant message whose text contains `"a\u0000b"` is appended; today the one-statement append fails with Postgres `invalid byte sequence for encoding "UTF8": 0x00` and the run fails with it. After: the append succeeds, `list()` returns the message with its text unchanged, and a search for `"ab"` finds the session.
      - `createPostgresPersistence` checks `pool ?? connectionString` before constructing a pool, and wraps migrations and the schema check (`persistence.ts:182-188`) so that, when the store owns the pool, a throw ends the pool (`await pool.end()`) before rethrowing.
    - Performance: One regex replace per search field and plain-text column.
    - Code Quality: The normalisation sits in the shared codecs, so SQLite and Postgres agree on stored values (parity test).
    - Security: n/a — no trust boundary changes; message JSON is not altered.
  - Approach:
    - Documentation Reviewed:
      - `store-codecs/src/search.ts:11-22`, `store-codecs/src/index.ts:154-190`; `store-postgres/src/persistence.ts:157-188, 547-583`; `store-postgres/src/ddl.ts` (`TEXT` columns)
      - PostgreSQL 17 docs: `TEXT` cannot store the NUL character; `jsonb` rejects `\u0000`
    - Options Considered:
      - Reject the append with a typed error — rejected: model output with a NUL would fail the run, the defect itself.
      - Store `label`/`summary` as bytea — rejected: a schema change for a character no reader needs.
    - Chosen Approach:
      - Strip from search fields, replace in plain-text columns, keep JSON intact; close an owned pool on a failed open.
    - API Notes and Examples:
      ```ts
      const clean = (value: string) => value.replaceAll("\u0000", "");
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-codecs/src/search.ts`, `packages/extensions/store-codecs/src/index.ts`
      - `packages/extensions/store-postgres/src/persistence.ts`
      - `packages/extensions/store-codecs/src/__tests__/parity.test.ts`, `packages/extensions/store-postgres/src/__tests__/postgres-integration.test.ts` (live), `packages/extensions/store-postgres/src/__tests__/postgres-persistence.test.ts` (offline fake pool)
      - `packages/extensions/store-postgres/README.md`, `packages/extensions/store-sqlite/README.md`, `CHANGELOG.md`
    - References:
      - stores-knowledge SK-17, stores-knowledge SK-19
  - Test Cases to Write:
    - `nul_in_message_text_appends_on_postgres` (live): fails today with the encoding error.
    - `nul_in_label_is_replaced_in_both_stores` (parity).
    - `search_finds_text_around_a_nul`.
    - `failed_migration_ends_the_owned_pool` (offline: migrations throw; the fake pool's `end` was called once). Fails without the wrapper.
    - `caller_pool_is_not_ended_on_failure`.
    - `missing_pool_and_connection_string_constructs_no_pool`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — NUL handling; pool lifetime on failure
    - Docs pages to create/edit:
      - `packages/extensions/store-postgres/README.md`, `packages/extensions/store-sqlite/README.md`: NUL replacement in `label`/`summary`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 8: Postgres event retention is enforced by a host-called sweep, and the subscriber keeps no id set
  - Acceptance Criteria:
    - Functional:
      - `createPostgresAgentEventSource` returns a `PostgresAgentEventSource` (the kernel `AgentEventSource` plus `sweep(input?: { limit?: number; signal?: AbortSignal }): Promise<{ deleted: number }>`), reached as `persistence.events.sweep()`. One call deletes, in batches of at most `limit` (default 1,000) and across every tenant, redacted or not: events older than `maxRetentionAgeMs`, and per `(session_id, run_id)` the oldest events beyond `maxRetainedEventsPerRun` (the memory event source's meaning, `src/testing/memory-event-source.ts:87`). It returns when a batch deletes fewer than `limit` rows or the signal aborts.
      - The `postgresStore` package entry does not call `sweep`; the README shows a host schedule (`setInterval` or the headless scheduler) and states the cost.
      - Scenario (`SK-13`, grep): `maxRetentionAgeMs` is resolved (`event-source.ts:683`) and never read; `maxRetainedEventsPerRun` only caps the subscriber's dedup set (`:318`); `cleanup` deletes only `redacted = TRUE` rows of one tenant (`:256-287`), so unredacted and tenant-less ledger rows grow without bound, while `docs/limits.md:352-353` lists both options as policy. After: both options take effect through `sweep`, and the `docs/limits.md` rows say "enforced by `events.sweep()`".
      - The subscriber's `seen` set (`:302-321`) is removed: the page read resumes strictly after the cursor `(sequence, id)`, so an event is never yielded twice. Plan 246 Task 4's full-page re-read keeps that ordering.
    - Performance: `sweep` is one `DELETE … WHERE ctid IN (SELECT … LIMIT n)` per batch for age, and one window-function delete per batch for the per-run cap; nothing runs unless the host calls it. Each subscriber drops up to 100,000 retained ids of memory.
    - Code Quality: The sweep sits beside `cleanup`; no timer inside the store.
    - Security: `sweep` is a host operation across tenants and is not exposed to any tool or remote method; the README says to call it from host code only.
  - Approach:
    - Documentation Reviewed:
      - `store-postgres/src/event-source.ts:22, 205-330, 672-686`; `src/contracts-protocol.ts:823-850` (`AgentEventSourceOptions`, `AgentEventSource`); `src/testing/memory-event-source.ts:80-120, 370-385`
      - `docs/limits.md:115-127, 352-353`; plan 246 Task 4 (wake flag, per-run routing, full-page re-read)
    - Options Considered:
      - Remove both options from the Postgres source — rejected: tenant-less and unredacted ledger rows would still have no bound.
      - Sweep from inside `append` every N events — rejected: puts an unbounded delete on the run's write path and runs without the host's knowledge.
      - Extend `cleanup` to all tenants — rejected: `cleanup` is the per-owner kernel API; a cross-tenant delete belongs to the host.
    - Chosen Approach:
      - A host-called, batched sweep that enforces both options; the redundant dedup set goes.
    - API Notes and Examples:
      ```ts
      const persistence = await createPostgresPersistence({ connectionString, eventSource: { maxRetentionAgeMs: 7 * 86_400_000 } });
      setInterval(() => void persistence.events?.sweep({ limit: 1_000 }), 3_600_000);
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-postgres/src/event-source.ts`, `packages/extensions/store-postgres/src/types.ts`, `packages/extensions/store-postgres/src/index.ts`
      - `packages/extensions/store-postgres/src/__tests__/event-source.test.ts` (offline; created by plan 246 Task 4), `packages/extensions/store-postgres/src/__tests__/event-source.integration.test.ts` (live)
      - `scripts/limits-inventory.json`, `docs/limits.md` (regenerated)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive type), `packages/hosts/host-builder/data/api.json`
      - `packages/extensions/store-postgres/README.md`, `CHANGELOG.md`
    - References:
      - stores-knowledge SK-13; area simplification item "`seen` set redundant with the monotonic cursor" (`event-source.ts:302-321`)
  - Test Cases to Write:
    - `sweep_deletes_events_older_than_max_retention_age` (live): includes an unredacted and a tenant-less row. Fails today (no sweep).
    - `sweep_trims_each_run_to_max_retained_events`.
    - `sweep_stops_on_abort_and_pages_by_limit`.
    - `subscriber_never_yields_an_event_twice_without_a_seen_set`: overlapping pages after a wake.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new method; two options now take effect
    - Docs pages to create/edit:
      - `packages/extensions/store-postgres/README.md`: event retention, `sweep`, a schedule example and its cost
      - `docs/limits.md`: regenerated rows
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 9: Postgres ledger writes are one statement each
  - Acceptance Criteria:
    - Functional:
      - `append` and `appendLedger` (`event-source.ts:88-203`) become one autocommit statement each: a CTE that upserts the session activity, allocates the stream sequence, inserts the event, and calls `pg_notify` with plan 246 Task 4's keyed payload. The idempotent replay on a duplicate id (`:140-147`, `23505`) keeps its result.
      - `appendRun`, `appendToolCall` and `appendUsage` (`store-postgres/src/persistence.ts:683-790`) fold `ensureSession` (`:197-206`) into their insert statement as a CTE, as `append` already does for entries (`buildAppendStatement`).
      - Every row written is byte-identical to today's (sequence, timestamps, `updated_at` monotonic rule `WHERE EXCLUDED.updated_at::timestamptz > …`).
    - Performance: Six statements per emitted event become one; two per run, tool-call and usage row become one. The task note records round trips for a 100-event run before and after (`pg` query counter on the pool), measured on the live leg.
    - Code Quality: Statements are built once per store (as `appendStatement` is), not per call.
    - Security: n/a — the same values are bound as parameters; no string interpolation of input.
  - Approach:
    - Documentation Reviewed:
      - `store-postgres/src/event-source.ts:88-203`; `store-postgres/src/persistence.ts:180-206, 683-790, 1233-1281` (`buildAppendStatement`, the CTE pattern)
      - Plan 230 Task 4 (one-statement append), plan 246 Task 4 (NOTIFY payload)
      - PostgreSQL 17 docs: data-modifying statements in `WITH`; `pg_notify` inside a statement is delivered at commit
    - Options Considered:
      - Keep the transaction and pipeline the statements — rejected: `pg` has no pipelining; a transaction still costs a round trip per statement.
    - Chosen Approach:
      - One CTE statement per write, as the entry append already does.
    - API Notes and Examples:
      ```sql
      WITH session_row AS (INSERT … ON CONFLICT(id) DO UPDATE … WHERE …),
           seq AS (INSERT INTO streams … ON CONFLICT … RETURNING next_sequence - 1 AS sequence),
           event AS (INSERT INTO events … SELECT …, seq.sequence FROM seq RETURNING sequence)
      SELECT event.sequence, pg_notify($channel, $key) FROM event;
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-postgres/src/event-source.ts`, `packages/extensions/store-postgres/src/persistence.ts`
      - `packages/extensions/store-postgres/src/__tests__/event-source.integration.test.ts`, `packages/extensions/store-postgres/src/__tests__/postgres-integration.test.ts` (live)
      - `packages/extensions/store-postgres/README.md` (cost note), `CHANGELOG.md`
    - References:
      - stores-knowledge SK-P3
  - Test Cases to Write:
    - `event_append_is_one_statement` (live, query counter): fails with today's six.
    - `run_tool_call_and_usage_rows_are_one_statement_each`.
    - `duplicate_event_id_replay_returns_the_stored_record`.
    - `ledger_rows_match_the_previous_shape`: a fixture run's rows equal a stored snapshot from before the change.
    - `subscriber_still_woken_by_one_statement_append`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — same rows, fewer round trips
    - Docs pages to create/edit:
      - `packages/extensions/store-postgres/README.md`: ledger write cost sentence
      - `CHANGELOG.md`: `## [Unreleased]`, Performance
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 10: Search hits get their leaf and display data per page, and SQLite statements are prepared once
  - Acceptance Criteria:
    - Functional:
      - Postgres search (`store-postgres/src/persistence.ts:1650-1670`) reads the leaf ids of all hits on a page with one query (`DISTINCT ON (session_id) … WHERE session_id = ANY($1) ORDER BY session_id, seq DESC`) instead of `findLatestLeafId` per hit.
      - SQLite search (`store-sqlite/src/persistence.ts:1500-1520`) reads display rows, turn numbers and leaf ids for the page with one statement each over the page's session ids, not one `get` per row.
      - SQLite deletes search rows by the FTS table's `rowid` through a `prism_session_search_rowid(session_id, fts_rowid)` mapping, or by declaring `session_id` indexed in a contentless-delete FTS5 table, whichever keeps the checksums of steps 1–16 (checked first in this task) (a new migration step if the FTS table must change). Today `DELETE FROM prism_session_search_fts WHERE session_id = ?` (`:1259`) scans the table, because `session_id` is `UNINDEXED`.
      - Statements built inside hot functions (`:565`, `:606`, `:1200`, `:1616`, and `deleteSqliteSessionRows`'s loop) are prepared once per store, or use `db.query` (Bun's cached prepare).
      - Results are identical to today's for the search parity fixtures (plan 246 Task 1 `list_search_delete_retention_agree_with_memory_store`).
    - Performance: A 20-hit page costs 1 leaf query instead of 20 (Postgres) and 3 statements instead of 60 (SQLite); a session delete does not scan the search table. The note records the search time for a 2,000-session fixture before and after.
    - Code Quality: One batched helper per dialect; `findLatestLeafId` stays for single-session reads.
    - Security: n/a — the scope filter (plan 246 Task 1) still runs before any display read.
  - Approach:
    - Documentation Reviewed:
      - `store-sqlite/src/persistence.ts:1199-1213` (`findLatestLeafId`), `:1257-1273`, `:1380-1530`; `store-postgres/src/persistence.ts:1560-1680`; `store-sqlite/src/ddl.ts:287-296` (FTS5 table)
      - Bun `bun:sqlite` docs: `db.query()` caches prepared statements, `db.prepare()` does not
      - SQLite FTS5 docs: `UNINDEXED` columns cannot be used in a `MATCH`, and a `WHERE` on them is a full scan
    - Options Considered:
      - Store the leaf id on `prism_sessions` — rejected: a second write per append for a read-side cost; the batched read is enough.
    - Chosen Approach:
      - Batch per page; delete FTS rows by rowid; prepare once.
    - API Notes and Examples:
      ```sql
      SELECT DISTINCT ON (session_id) session_id, id FROM prism.prism_session_entries
       WHERE session_id = ANY($1) ORDER BY session_id, seq DESC;
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-sqlite/src/persistence.ts`, `packages/extensions/store-sqlite/src/ddl.ts` and `migrations.ts` (only if the FTS mapping needs a step; tentative)
      - `packages/extensions/store-postgres/src/persistence.ts`
      - `packages/extensions/store-sqlite/src/__tests__/sqlite-persistence.test.ts`, `packages/extensions/store-postgres/src/__tests__/postgres-integration.test.ts`
      - `CHANGELOG.md`
    - References:
      - stores-knowledge SK-P4 (leaf-query half; the scope half is plan 246 Task 1); area simplification item "SQLite prepares statements inside hot functions"
  - Test Cases to Write:
    - `search_page_reads_leaves_in_one_query` (statement counter on SQLite; query counter on Postgres live). Fails with the per-hit read.
    - `session_delete_removes_its_search_rows_without_a_scan` (SQLite `EXPLAIN QUERY PLAN` shows no `SCAN prism_session_search_fts`).
    - The existing search parity and conformance tests stay green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — same results, lower cost
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Performance
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 11: RAG indexing purges deleted files, skips unchanged ones, runs in parallel, and is not tied to its first caller
  - Acceptance Criteria:
    - Functional:
      - Scenario (probe `rag-probe.ts` part b): a folder with `keep.md` ("Vacation is 20 days.") and `gone.md` ("Secret salary table for vacation planning."); index; delete `gone.md`; index again; `retrieveContext("salary vacation")` → today hits still come from `gone.md`. After: only `keep.md`.
      - After a pass over every configured source completes without an abort, `indexSources` lists the scope's stored source ids through the vector store's `listByThread` (Task 1 (f)) and calls `deleteSource` for each id that no source produced in this pass (local file ids and URL ids alike). A pass that aborted or skipped a whole source (path missing, `web.fetch` absent) deletes nothing for that source's ids, so an unreadable mount does not wipe the index. A store without `listByThread` gets one `status.note("warn", "rag: store cannot list sources; deleted files stay indexed until reindex")`.
      - The package passes `contentHash` (SHA-256 of the loaded bytes) to `replaceDocument`, so an unchanged file costs one read and one hash, and no embed (`rag/src/sources.ts:70-80` skip).
      - Up to `indexConcurrency` files (new config field, default 4, 1–32) are indexed at once; result counts are unchanged.
      - `ensureIndexed` (`rag/src/index.ts:120-129`) starts the shared index without the caller's signal; each caller races its own signal against the shared promise, so one caller's abort ends only that caller's wait. A failed index is dropped as today so the next call retries.
      - `rag:reindex` sets the cached promise to the new index run (waiting for a running one first), so it never runs beside the lazy index; the comment at `:166` then states what the code does.
    - Performance: Re-indexing an unchanged 500-file corpus makes 0 embed calls (today 500 or more). One `listByThread` pass per index; four files in flight by default.
    - Code Quality: The deletion pass is one function in `index-sources.ts`; the concurrency uses a small bounded pool, not a dependency.
    - Security: Deletion only removes ids under the package's own scope; a source that cannot be read never triggers deletion of its previous files.
  - Approach:
    - Documentation Reviewed:
      - `packages/knowledge/rag/src/index-sources.ts:44-108`, `rag/src/index.ts:104-168`, `rag/src/sources.ts:33-160` (`replaceSource`, `deleteSource`), `rag/src/sync.ts:150-170` (connector deletes use `deleteSource`)
      - `packages/memory/core/src/types.ts:200-210, 310-321` (`listByThread`, `MemoryVectorListQuery`); Task 1 (f)
      - Plan 246 Task 8 (per-file skip), `plans/backlog.md:506` (lazy indexing stays; background indexing is plan 274)
      - Probe `rag-probe.ts` part b (scenario above)
    - Options Considered:
      - Advance the generation once per pass so unseen sources become invisible — rejected: the unchanged-skip leaves skipped sources at the old generation, so they would vanish too.
      - Keep a manifest of indexed ids in package state — rejected: lost on restart with a persistent store.
      - Add a source-listing method to the memory core's vector store — rejected: `listByThread` already exists; no change to `packages/memory/**`.
    - Chosen Approach:
      - Purge unseen ids after a complete pass, hash-skip unchanged files, a bounded pool, and a shared promise owned by the package.
    - API Notes and Examples:
      ```jsonc
      { "sources": [{ "path": "./docs" }], "indexConcurrency": 4 }
      ```
    - Files to Create/Edit:
      - `packages/knowledge/rag/src/index-sources.ts`, `packages/knowledge/rag/src/index.ts`, `packages/knowledge/rag/src/config.ts` (`indexConcurrency`)
      - `packages/knowledge/rag/src/__tests__/rag.test.ts`, `packages/knowledge/rag/src/__tests__/package.test.ts`
      - `scripts/compat-baseline/arnilo__prism-knowledge.txt` (additive config and result fields)
      - `scripts/limits-inventory.json`, `docs/limits.md` (regenerated)
      - `packages/knowledge/rag/README.md`, `CHANGELOG.md`
    - References:
      - stores-knowledge SK-14, stores-knowledge SK-P5; area simplification item "`rag:reindex` comment says it drops the cached promise; it does not" (`rag/src/index.ts:166-167`); probe `rag-probe.ts` part b
  - Test Cases to Write:
    - `deleted_file_is_purged_on_reindex` (the probe): fails today.
    - `unreadable_source_does_not_purge_its_files`.
    - `unchanged_files_make_no_embed_calls`: a counting embedder sees 0 calls on the second pass.
    - `files_are_indexed_concurrently_up_to_the_limit`.
    - `first_callers_abort_does_not_abort_the_shared_index`: caller A aborts; caller B's `rag_search` still answers from the same index run.
    - `reindex_replaces_the_cached_promise_and_never_overlaps`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — deleted files leave the index; a config field
    - Docs pages to create/edit:
      - `packages/knowledge/rag/README.md`: indexing behavior (purge, hash skip, concurrency, `rag:reindex`), the `indexConcurrency` cost trade-off
      - `docs/limits.md`: regenerated row
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed and Performance
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 12: The RAG chunker always advances by at least the non-overlapping part of the window
  - Acceptance Criteria:
    - Functional:
      - `chunkText` (`rag/src/chunk.ts:91-92`) advances `start` to `max(end - overlap, start + (size - overlap))`, so a window that `preferredEnd` cut at `start + size/2` (`:97-105`) still moves forward by `size - overlap`.
      - Scenario (probe `rag-probe.ts` part c): size 1000, overlap 600, forty paragraphs of 540 `x` plus `\n\n` (21.7K characters) → today `chunk count exceeds 2048` (about 50 chunks expected; the window advanced one character at a time). After: at most `ceil(21_720 / 400) + 1` chunks, every character covered, and every consecutive pair overlapping by at most `overlap`.
      - `resolveRagLimits` keeps accepting `overlap < size` (`rag/src/limits.ts:63`); no new limit.
    - Performance: Chunk count is bounded by `ceil(length / (size - overlap)) + 1`.
    - Code Quality: One-line change plus a property test.
    - Security: n/a — a degenerate config no longer turns one document into 2,048 embed calls.
  - Approach:
    - Documentation Reviewed:
      - `packages/knowledge/rag/src/chunk.ts:30-105`, `rag/src/limits.ts:55-70`; probe `rag-probe.ts` part c
    - Options Considered:
      - Require `overlap <= size / 2` — rejected: rejects configs that work for text without separators; the advance rule fixes the cause.
    - Chosen Approach:
      - Guarantee a minimum advance.
    - API Notes and Examples:
      ```ts
      start = Math.max(end - limits.chunkOverlap, start + (limits.chunkSize - limits.chunkOverlap));
      ```
    - Files to Create/Edit:
      - `packages/knowledge/rag/src/chunk.ts`, `packages/knowledge/rag/src/__tests__/chunk.test.ts` (new or the existing chunk cases in `rag.test.ts`)
      - `CHANGELOG.md`
    - References:
      - stores-knowledge SK-15; probe `rag-probe.ts` part c
  - Test Cases to Write:
    - `large_overlap_does_not_degenerate` (the probe): fails with "chunk count exceeds 2048".
    - `chunks_cover_the_text_and_overlap_at_most_overlap` (property test over random sizes, overlaps and separator layouts).
    - Existing chunk citation ids and heading metadata tests stay green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — chunk boundaries change for configs with overlap above half the window
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
      - `packages/knowledge/rag/README.md`: none — the chunk options are unchanged
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 13: Filtered retrieval over-fetches until `topK` hits survive the filter
  - Acceptance Criteria:
    - Functional:
      - When `retrieveContext` has a `filter` (`rag/src/retrieve.ts:59, 217`), each leg queries `queryCandidates × 4^k` candidates for rounds `k = 0..3` and stops at the first round where at least `topK` fused hits pass `matchesFilter`, or where every leg returned fewer candidates than it asked for (the store has no more). The candidate count never exceeds `maxFilterCandidates` (new limit, default 4,096, host-set).
      - Without a filter, retrieval is unchanged (one round).
      - Scenario (`SK-16`, read; turned into a test): a corpus of 2,000 chunks where `filter: { team: "legal" }` matches 20 (1%); today the 20 candidates per leg are chosen without the filter, so most filtered queries return nothing although matches exist. After: a query whose best matches are the 20 legal chunks returns `topK` of them.
      - The result reports `filterRounds` in its telemetry span (`rag.filter_rounds`).
    - Performance: Up to three extra store queries per filtered retrieval, each bounded by `maxFilterCandidates`; the README states the cost.
    - Code Quality: The loop wraps the existing leg calls; fusion, tombstones, access recheck and rerank are unchanged.
    - Security: The filter still runs after the store's own authorization predicate and before the access recheck, as today.
  - Approach:
    - Documentation Reviewed:
      - `packages/knowledge/rag/src/retrieve.ts:55-230`, `rag/src/util.ts:70-74` (`matchesFilter`), `rag/src/limits.ts` (`queryCandidates`)
      - `packages/memory/core/src/types.ts:176-190` (`VectorQuery` has no metadata filter)
    - Options Considered:
      - Pass the filter to the store query — rejected here: `VectorQuery` (memory core) has no metadata filter, and adding one changes `packages/memory/**` and every vector store; noted in Further Actions if the over-fetch proves too costly.
    - Chosen Approach:
      - Bounded geometric over-fetch inside the RAG package.
    - API Notes and Examples:
      ```ts
      await retrieveContext("contract renewal", { embedder, store, scope, filter: { team: "legal" }, topK: 5 });
      ```
    - Files to Create/Edit:
      - `packages/knowledge/rag/src/retrieve.ts`, `packages/knowledge/rag/src/limits.ts`
      - `packages/knowledge/rag/src/__tests__/rag.test.ts` (retrieval cases)
      - `scripts/limits-inventory.json`, `docs/limits.md` (regenerated)
      - `scripts/compat-baseline/arnilo__prism-knowledge.txt` (additive limit)
      - `packages/knowledge/rag/README.md`, `CHANGELOG.md`
    - References:
      - stores-knowledge SK-16
  - Test Cases to Write:
    - `selective_filter_still_returns_top_k` (the scenario): fails with the single round.
    - `unfiltered_retrieval_is_one_round`.
    - `over_fetch_stops_when_the_store_is_exhausted`.
    - `over_fetch_respects_max_filter_candidates`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — filtered queries return matches; a limit
    - Docs pages to create/edit:
      - `packages/knowledge/rag/README.md`: `filter` cost (extra rounds) and `maxFilterCandidates`
      - `docs/limits.md`: regenerated
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 14: RAG reads are bounded before the body is in memory, through the hardened loaders
  - Acceptance Criteria:
    - Functional:
      - `indexSources` loads local files and URLs through `createResourceDocumentLoader` and `createWebFetchDocumentLoader` (`rag/src/loaders.ts:18-66`), and its private loaders (`index-sources.ts:194-222`) are deleted.
      - The local file loader `stat`s the file first and refuses one above `maxDocumentBytes` without reading it; it then reads through a stream capped at the same limit (a file that grows between `stat` and read is still bounded).
      - Google Drive downloads (`connectors/google-drive.ts:268-277`, `boundText` `:303-307`) check `Content-Length` when present and read the body through a capped stream reader that cancels the body past `maxBytes`; `RagLimitError` names the limit, as today.
      - A refused file is a plan 246 Task 8 skip (`onSkip`), not an index failure.
    - Performance: A 2 GiB file in a source folder costs one `stat`, not a 2 GiB read.
    - Code Quality: One loader implementation per source kind; one capped-stream helper shared by the file loader and Drive.
    - Security: A size bomb is refused before allocation; the URL loader keeps the hardened path (`untrusted` assertion, the web fetch service's public-URL check).
  - Approach:
    - Documentation Reviewed:
      - `packages/knowledge/rag/src/index-sources.ts:194-240`, `rag/src/loaders.ts:1-93`, `rag/src/parsers.ts:60-70` (`boundedDocument` checks after the read), `rag/src/connectors/google-drive.ts:265-310`
    - Options Considered:
      - Keep reading whole and rely on `boundedDocument` — rejected: the cap is checked after the allocation, the finding itself.
    - Chosen Approach:
      - Check size first, read through a capped stream, and reuse the hardened loaders.
    - API Notes and Examples:
      ```ts
      const bytes = await readCapped(createReadStream(path), maxDocumentBytes); // throws RagLimitError past the cap
      ```
    - Files to Create/Edit:
      - `packages/knowledge/rag/src/index-sources.ts`, `packages/knowledge/rag/src/loaders.ts`, `packages/knowledge/rag/src/connectors/google-drive.ts`, `packages/knowledge/rag/src/util.ts` (capped reader)
      - `packages/knowledge/rag/src/__tests__/rag.test.ts`, `packages/knowledge/rag/src/__tests__/google-drive.test.ts` (tentative name: the existing Drive test file)
      - `packages/knowledge/rag/README.md`, `CHANGELOG.md`
    - References:
      - stores-knowledge SK-S4; area simplification item "RAG/index-sources.ts private loaders duplicate RAG/loaders.ts"
  - Test Cases to Write:
    - `oversized_file_is_refused_before_reading`: a sparse 2 GiB file; the read counter stays 0 and the file is skipped.
    - `drive_body_past_max_bytes_is_cancelled`: a streaming fake response with no `Content-Length`; at most `maxBytes + one chunk` is read and the body is cancelled.
    - `drive_content_length_over_limit_is_refused_without_reading`.
    - `url_sources_use_the_hardened_loader`: a web fetch service returning a non-`untrusted` document is refused.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — oversize files are refused earlier (same outcome, no allocation)
    - Docs pages to create/edit:
      - `packages/knowledge/rag/README.md`: "Cost, security, and failure behavior" (size checks before reads)
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 15: A store dialect object and shared query builders in `store-codecs`
  - Acceptance Criteria:
    - Functional:
      - `@arnilo/prism-extensions/store-codecs` exports `StoreDialect` and two instances, `sqliteDialect` and `postgresDialect`, with: `param(index)` (`?` / `$n`), `nullSafeEq(column, param)` (`IS` / `IS NOT DISTINCT FROM`), `jsonText(column, key)` (`json_extract(…, '$.key')` / `(…)::jsonb ->> 'key'`), `jsonArrayHas(column, param)`, `limitOffset`, and `now()`.
      - Shared builders return `{ sql, params }` for: the evaluation, experiment, feedback, entry, run, event, tool-call, usage and session filters; `queryTable` (keyset paging with Task 3's limit); `listSessions` and `searchSessions` filter and order clauses (the FTS/tsvector match stays per dialect). Both stores call them; their own copies are deleted.
      - Every query of both stores returns the same rows in the same order as before. The existing parity test (`store-codecs/src/__tests__/parity.test.ts`) gains a builder leg that renders each builder for both dialects and runs it against SQLite and (live) Postgres fixtures with identical expected ids.
    - Performance: No query plan changes: the rendered SQL for each query equals today's text up to whitespace for SQLite, and for Postgres up to parameter numbering; the task note lists any intended difference.
    - Code Quality: About 900 duplicated lines removed (counted in the note with `wc -l` before and after). The dialect is data plus four small functions; no ORM, no query DSL beyond the shapes both stores already write.
    - Security: Identifiers still come only from the validated table and column constants (`store-postgres/src/identifiers.ts:1-14`); values are always bound parameters; a builder test asserts no value is interpolated.
  - Approach:
    - Documentation Reviewed:
      - `store-sqlite/src/persistence.ts:900-1175, 1287-1640`; `store-postgres/src/persistence.ts:900-1200, 1380-1788`; `store-codecs/src/index.ts`, `store-codecs/src/__tests__/parity.test.ts`; Task 1 (e)
      - REPORT §6.1 "Store dialect object" row
    - Options Considered:
      - A query-builder dependency (Kysely, Drizzle) — rejected: a runtime dependency for two dialects whose SQL is already written; the dialect differences are four functions.
      - Leave the copies — rejected: every store fix so far (plans 230, 241, 246) was written twice, and SK-1 was fixed twice.
    - Chosen Approach:
      - A dialect object plus shared builders, introduced under parity tests, with rendered-SQL snapshots to prove no behavior change.
    - API Notes and Examples:
      ```ts
      const { sql, params } = runFilter(postgresDialect, query); // WHERE tenant_id IS NOT DISTINCT FROM $1 AND …
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-codecs/src/dialect.ts`: new; `packages/extensions/store-codecs/src/query-builders.ts`: new; `packages/extensions/store-codecs/src/index.ts`
      - `packages/extensions/store-sqlite/src/persistence.ts`, `packages/extensions/store-postgres/src/persistence.ts`
      - `packages/extensions/store-codecs/src/__tests__/query-builders.test.ts`: new (rendered-SQL snapshots per dialect); `packages/extensions/store-codecs/src/__tests__/parity.test.ts`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive exports): regenerate, diff in the note
      - `packages/hosts/host-builder/data/api.json` (regenerated)
      - `packages/extensions/store-codecs/README.md` (the dialect section), `CHANGELOG.md`
    - References:
      - REPORT §6.1 "Store dialect object"; area simplification item "SQ/persistence.ts and PG/persistence.ts are parallel for roughly 1,000 lines each"
  - Test Cases to Write:
    - `builders_render_the_previous_sql` (snapshot per builder and dialect): fails if a builder changes a query.
    - `builders_bind_every_value`: no literal from the query object appears in `sql`.
    - `stores_agree_through_shared_builders` (parity, SQLite and live Postgres).
    - `storeConformance` and the persistence suites of both stores stay green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — new library exports in `store-codecs` (for store authors); no store behavior change
    - Docs pages to create/edit:
      - `packages/extensions/store-codecs/README.md`: `StoreDialect` and the builders, with one example
      - `CHANGELOG.md`: `## [Unreleased]`, Changed (internal), Added (`StoreDialect`)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 16: Each SQL store is split into session, ledger, evaluation and query modules; lifecycle, leases, checkpoints and migrations share one implementation
  - Acceptance Criteria:
    - Functional:
      - `createSqlitePersistence` and `createPostgresPersistence` become compositions of four modules each — `session-store.ts` (append, list, get, branch reads, delete), `ledger.ts` (runs, tool calls, usage, events), `evaluations.ts` (evaluations, experiments, feedback), `queries.ts` (the `query*` methods) — taking a small driver (`run(sql, params)`, `all`, `get`, `transaction`) and the Task 15 dialect. `persistence.ts` in each store is under 400 lines.
      - `lifecycle.ts`, `leases.ts` and `checkpoints.ts` of the two stores are replaced by one implementation each in `store-codecs` over the same driver and dialect; the store packages keep their exported constructor names (`createSqliteLeaseStore`, `createPostgresLeaseStore`, …), which become one-line wrappers that pass the driver.
      - The migration runners dispatch through a `name → step` map (DDL string or function) instead of the `if` chains (`store-sqlite/src/migrations.ts:51-66`, `store-postgres/src/migrations.ts:45-59`); an unknown step still throws.
      - `readEntryBranch(query, scope?)` (`store-sqlite/src/persistence.ts:546`, `store-postgres/src/persistence.ts:458`) loses its unused `scope` parameter (the kernel calls `readBranchPath(query)` only, `src/contracts-core/session.ts:73`).
      - `HARD_MAX_HOLD_REASON_BYTES` (`store-codecs/src/lifecycle.ts:24-28`) loses its `@deprecated` note "nothing reads it": `assertHoldReason` reads it (`:154`).
      - No behavior change: both stores pass `storeConformance`, the lifecycle, lease and checkpoint suites, plan 254's two-principal leg, and the Postgres live suite unchanged.
    - Performance: Non-regression: the store benchmarks the repo already runs (`bun scripts/release.mjs gate` budgets) stay within budget.
    - Code Quality: No module over 500 lines; the cognitive-complexity counts of the two former giants are recorded in the note (plan 267 turns the Biome rule on).
    - Security: n/a — same statements and the same scope checks; the change is structural.
  - Approach:
    - Documentation Reviewed:
      - `store-sqlite/src/persistence.ts:150-1174`, `store-postgres/src/persistence.ts:157-1197`; both `lifecycle.ts`, `leases.ts`, `checkpoints.ts`, `migrations.ts`; Task 1 (e); REPORT §5 (`createPostgresPersistence` 1,040 lines, `createSqlitePersistence` 1,024)
      - `.claude/skills/safe-refactor` practice: tests bracket each move
    - Options Considered:
      - Split files without a shared driver — rejected: keeps two copies of each module.
      - Move lifecycle/leases/checkpoints into the kernel — rejected: they are store capabilities, not kernel contracts (references/prism.md §1).
    - Chosen Approach:
      - Module split over a driver plus the dialect; shared lifecycle, lease and checkpoint implementations in `store-codecs`.
    - API Notes and Examples:
      ```ts
      interface StoreDriver { run(sql: string, params: unknown[]): Promise<{ changes: number }>; all<T>(sql: string, params: unknown[]): Promise<T[]>; transaction<T>(fn: () => Promise<T>): Promise<T> }
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-sqlite/src/{persistence,session-store,ledger,evaluations,queries,lifecycle,leases,checkpoints,migrations}.ts` (four new, others edited)
      - `packages/extensions/store-postgres/src/{persistence,session-store,ledger,evaluations,queries,lifecycle,leases,checkpoints,migrations}.ts`
      - `packages/extensions/store-codecs/src/{driver,lifecycle-store,lease-store,checkpoint-store}.ts`: new; `packages/extensions/store-codecs/src/lifecycle.ts`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive `StoreDriver` and shared constructors; no removal expected — any removal is attributed in the note)
      - `packages/hosts/host-builder/data/api.json`
      - `packages/extensions/store-codecs/README.md`, `CHANGELOG.md`
    - References:
      - stores-knowledge SK-C1; area simplification items (lifecycle/leases/checkpoints near copies; migration if-chains; `readEntryBranch` scope; `HARD_MAX_HOLD_REASON_BYTES` comment); REPORT §5, §6.1
  - Test Cases to Write:
    - `lifecycle_suite_passes_on_both_stores_through_shared_implementation`.
    - `unknown_migration_step_still_throws`.
    - `store_modules_stay_under_500_lines` (a size check in `store-codecs/src/__tests__/structure.test.ts`, new).
    - The existing suites (`storeConformance`, lifecycle, lease, checkpoint, two-principal, `test:postgres`) green before and after each move.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no store behavior; additive library exports
    - Docs pages to create/edit:
      - `packages/extensions/store-codecs/README.md`: the driver and shared stores, for store authors
      - `CHANGELOG.md`: `## [Unreleased]`, Changed (internal)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun run --filter @arnilo/prism-extensions test`
- `bun run --filter @arnilo/prism-knowledge test`
- `bun run --filter @arnilo/prism-agent test`
- `bun test --timeout=0 src/__tests__/conformance-helpers.test.ts src/__tests__/persistence-contracts.types.test.ts src/__tests__/public-export-contract.test.ts`
- Postgres leg: `podman run -d --rm --name prism-pg -e POSTGRES_PASSWORD=prism -p 5432:5432 docker.io/library/postgres:17`, `export PRISM_TEST_POSTGRES_URL=postgres://postgres:prism@localhost:5432/postgres`, `env -u CLAUDECODE bun run test:postgres`
- `bun scripts/retired-names.mjs --generate` then `bun test scripts/retired-names.test.mjs`
- `bun scripts/limits-inventory.mjs`
- `bun scripts/host-builder-index.mjs --check`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `env -u CLAUDECODE bun run test`
- `bun scripts/release.mjs gate`

## Compromises Made

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
