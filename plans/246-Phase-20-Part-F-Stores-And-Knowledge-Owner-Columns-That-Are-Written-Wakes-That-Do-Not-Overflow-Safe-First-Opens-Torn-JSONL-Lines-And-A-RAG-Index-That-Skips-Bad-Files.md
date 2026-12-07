# Phase 20 Part F — stores and knowledge: owner columns that are written, wakes that do not overflow, safe first opens, torn JSONL lines, and a RAG index that skips bad files

## Objectives

- Make scoped session search and tenant retention see the sessions the kernel writes. `searchSessions` filters on `prism_sessions.tenant_id/account_id/user_id` (`packages/extensions/store-sqlite/src/persistence.ts:1390-1401`, `packages/extensions/store-postgres/src/persistence.ts:1565-1567`), and retention discovery matches the same columns (`store-sqlite/src/lifecycle.ts:269-286`, `store-postgres/src/lifecycle.ts:256-271`). Nothing writes them on the kernel path: the kernel stamps ownership into entry `metadata` (`src/agent-session/session.ts:1604-1611`), `append` inserts the session row with id and times only (`store-sqlite/src/persistence.ts:162-167, 677`; `store-postgres/src/persistence.ts:1248-1256`), and only `appendSession` writes the columns, which nothing in `src/` calls. `listSessions` uses the entry-metadata rule (`store-sqlite/src/persistence.ts:1223-1238`), so list and search disagree.
- Stop Postgres event subscribers failing with `ERR_PRISM_AGENT_EVENT_SOURCE_OVERFLOW` because other runs are busy (`store-postgres/src/event-source.ts:137, 195, 491-493, 562-565`).
- Stop concurrent first opens of a new SQLite file failing with "database is locked" (`store-sqlite/src/migrations.ts:42-84`).
- Stop a torn last JSONL line from making a session unwritable, unlistable and undeletable (`store-jsonl/src/jsonl-store.ts:292-294, 355-357, 203-220, 432-436`), and stop every JSONL append from re-reading the whole file (`jsonl-store.ts:292, 351, 355`).
- Stop one unparseable file from failing the whole RAG index on every call (`packages/knowledge/rag/src/index-sources.ts:84-101`).
- Stop an idle Postgres client error from crashing the process (`store-postgres/src/persistence.ts:160-166`, no `error` listener).

## Expected Outcome

- The SQLite and Postgres stores keep `prism_sessions.tenant_id/account_id/user_id` as an index of the entry stamps: a column holds the value every entry of the session carries for that key, or `NULL` when the entries disagree or carry none. That is the kernel's `entriesInScope` rule (`src/session-stores.ts:814-817`), so list, search, `deleteSession` and retention discovery all read the indexed columns and give the same answer as the kernel memory store.
- Migration `014_session_owner_columns` fills the columns for rows written before it, keeps the previous values in a backup table, and has a tested rollback statement that restores the 013 state exactly.
- `storeConformance` gains an `owner-scope` leg (search, list, delete and, when the store has `lifecycle`, retention, all for kernel-stamped sessions). The leg fails on a store whose owner index is never written.
- A Postgres subscriber is woken only by its own run's notifications, and its wake is a flag, so no number of notifications overflows it.
- Four processes opening one new SQLite file all succeed.
- A JSONL file whose last line is torn is repaired on the next append (the fragment is kept in a sidecar file), and list, `listSessions` and `deleteSession` read the last complete line. An append reuses the cached parse when the file's size and mtime match the cache.
- A RAG source folder with a compressed PDF, an oversized file or a non-UTF-8 text file indexes every other file, reports each skipped file, and `rag_search` works.
- An owned Postgres pool has an `error` listener; a terminated idle connection is logged and replaced, and the process keeps running.

This plan implements roadmap **Phase 20 Part F** (entry written by plan 241 Task 2). Ships in 0.15.0. It changes store, JSONL and RAG package internals, one migration, and two test kits in `@arnilo/prism/testing` (a new `storeConformance` leg and a fixture fix in `assertPersistenceSearchQueryParity`). It adds no hook, slot, primitive, `PackageAPI` member, host API or manifest field, and creates or moves no package, so **there is no phase review task**. Dependency: it runs after plan 241's task for `stores-knowledge SK-S1` and `SK-S2` (`applyRetention({ candidates })` ownership and holds; `deleteSession` and legal holds). Tasks 1–2 here change the same functions (`applyRetention`, `deleteSession`, the scope checks they call) and must keep plan 241's tests green. No review finding here was run against a real Postgres (SK-3 ran on a fake pool); every Postgres task therefore has a live leg on the repo's existing path: `podman run -d --rm --name prism-pg -e POSTGRES_PASSWORD=prism -p 5432:5432 docker.io/library/postgres:17`, `export PRISM_TEST_POSTGRES_URL=postgres://postgres:prism@localhost:5432/postgres`, then `env -u CLAUDECODE bun run test:postgres` (`docs/release.md:154-161`; `env -u CLAUDECODE` so Bun prints pass lines). No version bump or publish; plan 252 holds the 0.15.0 release. Cost knobs: none added. The probes named below lived in a git-ignored folder, so each task restates its scenario.

## Tasks

- [x] Task 1: Owner columns are written at append and read by search, list, delete and retention (SQLite and Postgres)
  - **Notes (executed 2026-12-07).**
    - What changed:
      - SQLite (`store-sqlite/src/persistence.ts`): one prepared `updateSessionOwner` runs in `writeEntryRows` *before* the entry insert, so its `NOT EXISTS` sees only earlier entries. `appendMany` goes through `writeEntryRows` per entry inside its one transaction, which applies the rule entry by entry. That gives the same result as a batch-common value, so SQLite needs no `commonOwner`. A missing or non-string stamp counts as `NULL`; a non-string never matches a string scope, so this matches `entriesInScope`.
      - Postgres (`store-postgres/src/persistence.ts`): `ownerColumnUpdates` builds the per-column `initial`/`next` CASE for both statements. The single append takes `$32-$34` (stamps). `appendMany` takes `$29-$31` (the common stamp) and `$32-$34` (an "agree" boolean per key; `false` forces `NULL`). Both `DO UPDATE … WHERE` clauses gain `OR (next) IS DISTINCT FROM s.<column>`. `commonOwner` lives in `store-postgres/src/persistence.ts`, not in `store-codecs`: only Postgres needs it, so no export and no `prism-extensions` baseline change.
      - Scope filters: `entryScopeFilters` (SQLite) and `pushEntryScopeFilters` (Postgres) are replaced by `ownerScopeFilters` / `pushOwnerScopeFilters` in each `session-delete.ts`, which test only the columns. `sqliteSessionInScope` / `postgresSessionInScope` stay as names (still the fail-closed delete check, still requiring at least one entry) but now read the columns. `listSessions`, `searchSessions`, the delete check and plan 241's candidate check all use the one filter. Retention discovery uses `IS ?` (SQLite) and `IS NOT DISTINCT FROM $n::text` (Postgres).
      - Kernel (not in the original file list, required by the leg): `searchLinearSessions` (`src/session-stores.ts`) applied the *last* stamp it saw, so the memory store, and JSONL's `searchSessions` built on it, found a mixed session under its last tenant. It now calls `entriesInScope(entries, q)`.
      - Testing kits: `storeConformance` has the `owner-scope` leg after `list-and-delete`, using fresh tenants and a mixed session. Retention runs when the store exposes `lifecycle.applyRetention`, and the `restart` leg repeats the scoped search. `assertPersistenceSearchQueryParity` stamps its entries.
      - Fixtures in existing tests that owned sessions through `appendSession` and then appended unstamped entries now stamp those entries (the accepted narrowing): `branch_read_results_unchanged` and `scopes ordinary and leaf entry queries to the owning session` (SQLite), and the latter on Postgres.
      - Tests: the owner-rule table is `store-codecs/src/__tests__/owner-columns-cases.ts` (16 cases: every case listed in this task plus batch cases), run by both dialects. The SQLite tests are in a new file `store-sqlite/src/__tests__/owner-columns.test.ts` rather than `sqlite-persistence.test.ts`. The Postgres live tests are a new `owner columns` describe in `postgres-integration.test.ts`. A mutation check, removing the `DO UPDATE … WHERE` owner clause, makes `older_timestamp_append_still_updates_owner` fail.
    - Results: memory, JSONL, SQLite and Postgres (live, `postgres:17` on host networking) all pass `storeConformance` with the new leg. Store suites: SQLite + JSONL + codecs 134/0, Postgres live 69/0, `conformance-helpers` + `session-stores` + `session-index` 61/0; `bun run typecheck` and `docs.test.ts` are green. The `src/__tests__/` sweep also matches package tests: 5703 pass and 3 fail, the 3 being tools browser and coding-timing tests that pass when run alone (load flakes, not this task). `release.mjs gate` shows only the known version-bump and budget reds held for plan 252; the compat baseline is clean.
    - Baseline diff: `scripts/compat-baseline/arnilo__prism.txt`, `./testing STORE_CONFORMANCE_STEPS` gains `"owner-scope"` between `"list-and-delete"` and `"session-links"`. No removals. `arnilo__prism-extensions.txt` is unchanged. `api.json` was regenerated (it also picks up other uncommitted work in the tree).
    - Findings for later tasks:
      - Task 2's backfill must reproduce this rule exactly, including "a non-null pre-existing column counts as one more stamp" and "an unstamped entry → `NULL`", and the shared case table can serve as its oracle.
      - Testing trap: rootless podman's default `pasta` networking made the first Postgres appends take about 5 s each, so a 300-append test timed out. Run the container with `--network host -e PGPORT=5432` and connect to `127.0.0.1` (not `localhost`, which resolves to `::1`).
      - Biome reports import-order notes on imports this task did not touch; they were left alone.
  - Acceptance Criteria:
    - Functional:
      - On every `append` and `appendMany`, SQLite and Postgres maintain the three owner columns of the session row in the same transaction (SQLite) or the same statement (Postgres) as the entry insert. For each key (`tenantId`, `accountId`, `userId`), with `stamp` = the entry's `metadata[key]` (or `NULL`):
        - the session has no entries yet and the column is `NULL` (a row made by `ensureSession`, a ledger write, or `appendSession` without that owner field): column := `stamp`;
        - otherwise: column := column when `column IS NOT DISTINCT FROM stamp`, else `NULL`. `NULL` is absorbing: once entries disagree, the session is in no named scope for that key.
        - For `appendMany`, the batch's per-key common value is computed in TypeScript (`commonOwner(batch)`: the shared value, or a marker for "disagree") and applied with the same rule.
      - This reproduces `entriesInScope` exactly for every session written through `append`/`appendMany`: a named scope key matches only when every entry carries it with that value. A non-null owner from `appendSession` on an entry-less row counts as one more stamp, so a later entry with a different stamp or no stamp clears it (narrower than today, never wider).
      - `searchSessions`, `listSessions`, `deleteSession`'s scope check and retention discovery read the columns. The `NOT EXISTS … json_extract/->>` entry-scan filters (`entryScopeFilters`, `pushEntryScopeFilters`, `sqliteSessionInScope`, `postgresSessionInScope`) are deleted and their callers use one column filter per dialect. Plan 241's candidate ownership check uses the same filter.
      - Retention discovery keeps the exact-owner rule the lifecycle API already uses for holds and quotas (`docs/host-security.md:34, 174`), written as `tenant_id IS ?` (SQLite) and `IS NOT DISTINCT FROM $n` (Postgres) instead of `IFNULL`/`COALESCE`, so the existing `prism_sessions_tenant_created_idx` (`tenant_id, account_id, user_id, created_at`) serves it.
      - `storeConformance` gains the `owner-scope` leg (after `list-and-delete`), run only for the capabilities a store claims: kernel-stamped sessions for `tenantA`, `tenantB`, and one session whose second entry carries a different tenant. `searchSessions({ tenantId, query })` and `listSessions({ tenantId })` return exactly the scope's sessions and never the mixed one; `deleteSession(foreign, scope)` is refused; when the store has `lifecycle.applyRetention`, `applyRetention({ tenantId: <own leg tenant>, policy: { maxAgeDays: 0 } })` deletes the leg's own tenant session and no other. The `restart` leg repeats the scoped search through the reopened store.
      - `assertPersistenceSearchQueryParity` (`src/testing/query-conformance.ts:5-70`) stamps its entries with the session's owner, as the kernel does, instead of relying on `appendSession` to own an unstamped session.
      - Postgres: the append statement's `ON CONFLICT … DO UPDATE … WHERE` (`persistence.ts:1251-1254`, `:1340-1343`) also fires when an owner column changes, so an older-timestamp append still updates ownership.
    - Performance: No added round trip on either append path (SQLite: one prepared `UPDATE` inside the existing transaction, plus one indexed `EXISTS` on `prism_session_entries(session_id, …)`; Postgres: three more parameters in the existing single statement). Scoped list and search drop the per-entry subquery and JSON extraction (the `stores-knowledge SK-P4` scope half; its leaf-query half stays with plan 261).
    - Code Quality: One owner rule, written once per dialect next to the link-column code it mirrors ("the entry is the source of truth; the row's columns only index it", `store-sqlite/src/persistence.ts:659-661`). No compatibility path for the entry-scan filters. JSONL is unchanged: it has no owner columns and already applies the entry rule to its sampled lines.
    - Security: The column rule can only be narrower than the entry rule, never wider (a disagreement clears the owner). One race is accepted and documented in the Postgres README: two writers appending the *first* entries of the same new session id at the same moment under different stamps, where the second statement's snapshot does not see the first entry; kernel session ids are random and one session is written by one kernel session at a time (plan 230 tip check), so the race needs a caller that already holds the session id. Fail-closed cases keep their existing outcomes: a foreign or absent session in `deleteSession` answers `false`; retention never deletes a session whose key is `NULL` under a named scope.
  - Approach:
    - Documentation Reviewed:
      - `src/agent-session/session.ts:1604-1611` (stamp: `activeOwnership ?? scope`, only missing keys), `:833, 879, 917` (resume and run scope checks), `src/session-stores.ts:807-817` (`OWNERSHIP_SCOPE_KEYS`, `entriesInScope`), `:886-900` (memory `listSessions`)
      - `store-sqlite/src/persistence.ts:162-187` (`ensureSession`, `upsertSessionRecord` with its `tenant_id IS ?` CAS guard), `:640-662` (`writeEntryRows`, link columns), `:674-753` (`append`, `appendMany`), `:768-775` (`deleteSession`), `:1215-1250` (`entryScopeFilters`, `sqliteSessionInScope`), `:1287-1300` (`listSqliteSessions`), `:1380-1430` (`searchSqliteSessions`)
      - `store-postgres/src/persistence.ts:197-206` (`ensureSession`), `:806-830` (`appendSession`), `:872-904` (`deleteSession`), `:1233-1281` (`buildAppendStatement`), `:1319-1360` (`buildAppendManyStatement`), `:1396-1420` (`pushEntryScopeFilters`, `postgresSessionInScope`), `:1550-1575` (search filters)
      - `store-sqlite/src/lifecycle.ts:100-159, 269-286`; `store-postgres/src/lifecycle.ts:256-271`
      - `src/testing/store-conformance.ts:28-47` (`STORE_CONFORMANCE_STEPS`), `:646-750` (`search`, `list-and-delete`), `src/testing/query-conformance.ts:5-70`
      - `packages/extensions/store-codecs/src/persistence-schema.ts:556-560` (`prism_sessions_tenant_created_idx`)
      - `examples/session-search.ts:80-95` (appendSession without owner, unstamped entries: unaffected), `examples/external-app-db-backed.ts` (custom store under `storeConformance`, claims none of the session-index capabilities: the leg is skipped)
      - Probe `sqlite-probe.ts` (review of 2026-12-05): an agent-scoped `createSessionIndex(store, { ownership: { tenantId: "tenantA" } })` over entries stamped `{ tenantId }` — memory store `search({ query: "budget" })` → `["sess-A"]`, SQLite → `[]`; `list()` → `["sess-A"]` on both; `applyRetention({ tenantId: "tenantA", policy: { maxAgeDays: 0 } })` → `deleted: []` with a tenantA session present.
      - `plans/backlog.md` "Decide how legacy unscoped sessions reopen under an ownership-scoped agent" (P1): unstamped sessions stay out of every named scope here too; not folded in.
    - Options Considered:
      - Set the columns from the first stamped entry only (the review's sketch) — rejected: a later entry with another owner would leave the session listed for the first owner, while the kernel refuses to open it there (`entriesInScope`), so list and open would disagree again.
      - A separate "mixed" bitmask column — rejected: `NULL` already gives the right filter result for a named key, so no new column is needed; the only case to tell apart ("unset" on an entry-less row) is decided by the entries-exist check.
      - Ignore unstamped entries when computing the owner — rejected: diverges from the kernel rule (an unstamped entry is outside every named scope) and would widen what a scoped list returns.
      - Keep the entry-scan filters for list and delete and add columns only for search and retention — rejected: two ownership models in one store is the defect.
    - Chosen Approach:
      - The owner columns become an index of the entry stamps, maintained on the write path and read everywhere a scope is applied; the conformance leg pins the agreement with the memory store.
    - API Notes and Examples:
      ```ts
      // Postgres append: three more parameters ($32-$34) for the entry's stamp; in session_row:
      // tenant_id = CASE
      //   WHEN s.tenant_id IS NULL AND NOT EXISTS (SELECT 1 FROM entries WHERE session_id = $2) THEN $32::text
      //   WHEN s.tenant_id IS NOT DISTINCT FROM $32::text THEN s.tenant_id
      //   ELSE NULL END
      const scoped = createSessionIndex(store, { ownership: { tenantId: "tenantA" } });
      await scoped.search({ query: "budget" }); // ["sess-A"] on memory, JSONL, SQLite and Postgres
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-sqlite/src/persistence.ts`: owner update in `writeEntryRows`/`append`/`appendMany`; one column scope filter for list, search, delete; entry-scan helpers deleted
      - `packages/extensions/store-postgres/src/persistence.ts`: owner CASE in both append statements and their `WHERE`; one column scope filter; entry-scan helpers deleted
      - `packages/extensions/store-sqlite/src/lifecycle.ts`, `packages/extensions/store-postgres/src/lifecycle.ts`: discovery on columns with null-safe equality
      - ~~`packages/extensions/store-codecs/src/ownership.ts`: `commonOwner(entries)`~~ — executed: `commonOwner` is internal to `store-postgres/src/persistence.ts` (SQLite applies the rule per entry inside the batch transaction)
      - `src/session-stores.ts`: `searchLinearSessions` applies `entriesInScope` (memory and JSONL search)
      - `packages/extensions/store-codecs/src/__tests__/owner-columns-cases.ts` (new, shared rule table), `packages/extensions/store-sqlite/src/__tests__/owner-columns.test.ts` (new)
      - `src/testing/store-conformance.ts`: `owner-scope` leg, `STORE_CONFORMANCE_STEPS` entry, restart re-check
      - `src/testing/query-conformance.ts`: stamped fixture entries
      - `src/__tests__/conformance-helpers.test.ts`: the leg on the memory store and the negative case below
      - `packages/extensions/store-sqlite/src/__tests__/sqlite-persistence.test.ts`, `packages/extensions/store-sqlite/src/__tests__/lifecycle.test.ts`, `packages/extensions/store-postgres/src/__tests__/postgres-integration.test.ts`, `packages/extensions/store-jsonl/src/__tests__/jsonl-store.test.ts` (leg runs; no code change expected)
      - `scripts/compat-baseline/arnilo__prism.txt` (`STORE_CONFORMANCE_STEPS` literal gains `"owner-scope"`), `scripts/compat-baseline/arnilo__prism-extensions.txt` (only if `commonOwner` is exported from `./store-codecs`; tentative: it may stay internal to the package)
      - `packages/hosts/host-builder/data/api.json` (regenerated by `bun scripts/host-builder-index.mjs`)
      - `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`, `docs/testing.md`, `CHANGELOG.md`
    - References:
      - `stores-knowledge SK-1`, `stores-knowledge SK-2`; REPORT §3.3 "Ownership is half-wired"; `stores-knowledge SK-P4` (scope half only); probe `sqlite-probe.ts`
      - Plan 241 (`stores-knowledge SK-S1`, `SK-S2`), plan 230 Tasks 2, 4–5 (tip check, one-statement append), plan 254 (ownership end to end, two-principal leg)
  - Test Cases to Write:
    - `scoped_search_finds_kernel_written_session` (SQLite; the probe): memory and SQLite give `["sess-A"]` for search and list. Fails if `append` does not write the owner columns.
    - `tenant_retention_finds_kernel_written_session` (SQLite; the probe): `deleted: ["sess-A"]`. Fails if discovery still reads unwritten columns.
    - `owner_columns_follow_every_entry`: table-driven — first stamp, same stamp, different stamp (→ `NULL`), unstamped later entry (→ `NULL`), unstamped first then stamped (→ `NULL`), `appendRun` before the first entry (→ first stamp), `appendSession` owner then the same stamp (kept), then a different stamp (→ `NULL`). Fails on any rule other than the one above.
    - `append_many_projects_the_batch_owner`: a batch with one owner, a batch that disagrees.
    - `list_search_delete_retention_agree_with_memory_store`: the same 12 sessions written to the memory store and to SQLite; for three scopes the id sets are equal.
    - `older_timestamp_append_still_updates_owner` (Postgres live): fails if the `DO UPDATE … WHERE` is not extended.
    - `postgres_scoped_search_finds_kernel_written_session`, `postgres_tenant_retention_finds_kernel_written_session` (live, `test:postgres`).
    - `owner_scope_leg_fails_when_owner_columns_are_unwritten` (`src/__tests__/conformance-helpers.test.ts`): a wrapper over the memory store whose `searchSessions` filters on a separate owner map that `append` never fills (the old SQLite behavior) makes `storeConformance` throw `[owner-scope]`.
    - `storeConformance` passes on memory, JSONL, SQLite (both existing call sites) and Postgres (live); plan 241's retention and delete tests stay green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — scoped search and retention now return kernel-written sessions; a session whose entries disagree on an owner key is in no scope for that key; a new conformance leg
    - Docs pages to create/edit:
      - `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`: "Ownership" paragraph (the columns index the entry stamps; the rule; the accepted Postgres race)
      - `docs/testing.md:24`: the leg list gains `owner-scope`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed (SK-1, SK-2) and Changed (`appendSession` owner on an entry-less row counts as a stamp)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 2: Migration `014_session_owner_columns` fills the owner columns of existing rows, with a backup and a tested rollback (SQLite and Postgres)
  - **Notes (executed 2026-12-07).** Shipped as **`015_session_owner_columns`**, schema 15 (see the renumbering note below).
    - What changed:
      - `store-codecs/src/persistence-schema.ts`: `PERSISTENCE_SCHEMA_VERSION` 15; new exported `SESSIONS_OWNER_UPDATED_INDEX` (`prism_sessions_owner_updated_idx`, `tenant_id, account_id, user_id, updated_at, id`) in the model, excluded from step 001's content filter; step 015's checksum content names the table, the three columns, a `backfill` label and the index. Checksums of steps 1–14 are unchanged and now pinned (`migration_history_checksums_1_to_14_unchanged`).
      - SQLite (`store-sqlite/src/ddl.ts`): `MIGRATION_015_SESSION_OWNER_COLUMNS` creates `prism_session_owner_backup`, copies the old owner values of every row the backfill changes (`INSERT OR IGNORE`, so a re-run keeps the first backup), runs one `UPDATE … FROM (grouped stamps)`, and creates the index. A key's grouped value is the stamp when `count(stamp) = count(*) AND min = max`, else `NULL`; the new column is that value when the old column is `NULL` or equal, else `NULL`. A stamp counts only when `json_type(…) = 'text'` (a non-string is missing, as in `ownerStamps`). `ROLLBACK_015_SESSION_OWNER_COLUMNS` (`BEGIN IMMEDIATE … COMMIT`) restores the backed-up values, drops the index and the backup table, deletes the 015 history row. The runner gains one `else if`.
      - Postgres (`store-postgres/src/ddl.ts`): `buildMigration015Ddl(schema)` is the same SQL (`jsonb_typeof(…) = 'string'`, `ON CONFLICT DO NOTHING`, `IS DISTINCT FROM`), run under the existing advisory lock; `buildRollback015Ddl(schema)` is the reverse as one `BEGIN … COMMIT` text. `ADAPTER_INDEX_NAMES` gains the index in both dialects.
      - Exports: only the two rollbacks are exported (`ROLLBACK_015_SESSION_OWNER_COLUMNS` from `./store-sqlite`, `buildRollback015Ddl` from `./store-postgres`). The forward DDL stays internal, like 012–014.
      - A 0.14.x store cannot be run in-process, so the rollback test asserts what its history check reads: the `prism_migrations` rows equal exactly steps 1–14 with their shipped checksums. The planned call `assertAppliedPersistenceMigrations({ …contract, steps: slice(0, 14), targetSchemaVersion: 14 })` cannot work, because `assertPersistenceMigrationContract` requires the target to equal the current `PERSISTENCE_SCHEMA_VERSION`. The test also checks that this release sees 015 as pending, not as drift.
      - `scripts/drill-migration-rollback.mjs` retargets to 015 and downgrades through the two published rollbacks; it passes live and with `--self-test`.
      - Tests that rewind to an older schema now also undo 015: SQLite `sqlite-persistence.test.ts` and `evaluations.test.ts` run the published rollback, and the Postgres `postgres-integration.test.ts` and `event-source.integration.test.ts` delete the 015 history row (its re-run is idempotent). The migration-name lists and `postgres-persistence.test.ts`'s DDL test now include 015.
    - Tests: `store-sqlite/src/__tests__/migration-015.test.ts` (new): `migration_015_backfills_owner_columns` (sessions A, M, U, R1, R2, R3: A → tenantA, M/U/R2 → `NULL`, R1/R3 kept, backup = {A, R2}, entries byte-identical, only owner columns moved, scoped search equals the memory store, retention deletes A/R1/R3), `migration_015_rollback_restores_the_014_state`, `backfill_reproduces_the_append_rule` (Task 1's 16-case table as the oracle), and `a non-string stamp counts as missing`. Postgres (live, `owner columns` describe): `migration_015_backfills_owner_columns_postgres`, `migration_015_rollback_restores_the_014_state_postgres`, `backfill_reproduces_the_append_rule_postgres`, `concurrent_open_applies_015_once`. Mutation check: dropping `count(col) = count(*)` from the SQLite backfill fails the oracle and the non-string test.
    - Timing (10,000 entries in 500 sessions, 400 rows changed, not asserted): SQLite 54–65 ms, Postgres 17 (host network) 300–390 ms for the step's SQL.
    - Results: SQLite 66/0, codecs 29/0, JSONL 45/0, `--filter @arnilo/prism-extensions test` 1323/0, `test:postgres` live 73/0 + hosts 2/0 + phase conformance 5/0, `docs.test.ts` 69/0, `bun run typecheck` green, `host-builder-index --check` fresh. `release.mjs gate` shows only the known version-bump and budget reds held for plan 252.
    - Baseline diff (`arnilo__prism-extensions.txt`, rows from this task): `PERSISTENCE_SCHEMA_VERSION` 13 → 15 (the baseline had not recorded plan 241 Task 8's 14), `+ SESSIONS_OWNER_UPDATED_INDEX`, `+ LEGAL_HOLDS_RESOURCE_INDEX` (plan 241 Task 8's row, not recorded before), both `ADAPTER_INDEX_NAMES` gain `prism_sessions_owner_updated_idx`, `+ ./store-sqlite ROLLBACK_015_SESSION_OWNER_COLUMNS`, `+ ./store-postgres buildRollback015Ddl`. No removals from this task. `--update-baseline` also picked up rows from other uncommitted work in the tree (bedrock, openai-codex, approval, governance, guardrail-packs, hooks-json, keyring, and the ai/tools/memory-system/kernel files).
    - Docs: both store READMEs (migration 015, cost, backup, rollback, when to drop the backup), `docs/migration.md` (new `## 0.14.x → 0.15.0: session owner columns are backfilled`), `CHANGELOG.md` (Changed).
    - Findings for later tasks: Task 3 changes `lockGuidance`, which is not part of any checksum, so it is safe. Any later migration must add its name to the rewind tests listed above and retarget the drill script.
  - **Renumbered by plan 241 Task 8 (2026-12-06).** Plan 241 Task 8 shipped `014_legal_hold_resource_index` (an index on `prism_legal_holds (resource_kind, resource_id)`; `PERSISTENCE_SCHEMA_VERSION` is now 14), so this step is **`015_session_owner_columns`**. Read every number below one higher: schema 14 → 15, "the 013 state" / "schema-13 database" / "steps 1–13" mean the 014 state, schema 14, steps 1–14; the rollback exports are `ROLLBACK_015_SESSION_OWNER_COLUMNS` / `buildRollback015Ddl`; the tests are `migration_015_*` and `concurrent_open_applies_015_once`; `scripts/drill-migration-rollback.mjs` retargets from 014 to 015. Migration 001's content filter already excludes `prism_legal_holds_resource_idx`; exclude the new index the same way. Retention now deletes through `deleteSqliteSession` / `deletePostgresSession` (`store-*/src/session-delete.ts`), which already check every hold; the SK-2 discovery change needs no hold check of its own.
  - Acceptance Criteria:
    - Functional:
      - New step `014_session_owner_columns` in `createPersistenceMigrationContract` (`store-codecs/src/persistence-schema.ts:845-880`); `PERSISTENCE_SCHEMA_VERSION` 13 → 14.
      - The step, in the existing migration transaction (SQLite) and under the existing advisory lock (Postgres, `store-postgres/src/migrations.ts:33-37`):
        1. creates `prism_session_owner_backup (session_id TEXT PRIMARY KEY, tenant_id, account_id, user_id, migrated_at)` and copies the current owner columns of every session row the backfill will change;
        2. in one `UPDATE`, sets each owner column of every session that has entries by Task 1's rule applied to all its entries at once (the shared value when all entries carry the same value, a non-null pre-existing column counting as one more stamp; otherwise `NULL`); entry-less rows are untouched;
        3. creates `prism_sessions_owner_updated_idx` on `(tenant_id, account_id, user_id, updated_at, id)` for scoped list and search pages.
      - The new index is added to the canonical schema model and to `ADAPTER_INDEX_NAMES` in both `ddl.ts` files, and is excluded from migration 001's content filter (`persistence-schema.ts:771-784`), so the checksums of steps 1–13 do not change. The backup table is adapter-local and not part of the schema model.
      - Rollback: `ROLLBACK_014_SESSION_OWNER_COLUMNS` (SQLite `ddl.ts`) and `buildRollback014Ddl(schema)` (Postgres `ddl.ts`) restore the backed-up owner values, drop the index and the backup table, and delete the `014_session_owner_columns` row from `prism_migrations`. After it, a 0.14.x store opens the database (its history check `assertAppliedPersistenceMigrations` sees exactly steps 1–13) and every `prism_sessions` row is byte-identical to before the migration. Re-opening with 0.15.0 applies 014 again with the same result.
      - The backup table is kept after a successful migration; the README says when it can be dropped (once a rollback to 0.14.x is no longer wanted) and gives the statement.
    - Performance: One pass over `prism_session_entries` (one grouped read inside one `UPDATE`); no per-row round trips. The time for a 10,000-entry / 500-session fixture is measured on SQLite and Postgres and recorded in the task note (not asserted). `docs/migration.md` says the migration reads every entry once on first open, like 013.
    - Code Quality: The DDL and rollback live beside the other migration constants (`MIGRATION_012_SESSION_ENTRY_LINEAR` style in SQLite, `buildMigration0NNDdl(schema)` style in Postgres); the migration runners gain one `else if` each. No down-migration framework.
    - Security: The backfill can only narrow (Task 1's rule). The backup table holds owner ids only, no message content, and lives in the same schema and under the same grants as `prism_sessions` (`leastPrivilegeGuidance` unchanged).
  - Approach:
    - Documentation Reviewed:
      - `store-codecs/src/persistence-schema.ts:11` (`PERSISTENCE_SCHEMA_VERSION = 13`), `:735-841` (`migrationStep` content and checksums; 001 excludes later indexes by name), `:845-880` (the contract), `:1126-1147` (`assertAppliedPersistenceMigrations`: "Migration history has unknown rows" when a newer row exists, which is why a 0.14.x store cannot open a 014 database without the rollback)
      - `store-sqlite/src/migrations.ts:42-84` (runner), `store-sqlite/src/ddl.ts:355-358, 416-460` (012 DDL, `ADAPTER_INDEX_NAMES`)
      - `store-postgres/src/migrations.ts:33-80`, `store-postgres/src/ddl.ts:403` (008 builder style)
      - Existing pre-migration tests to copy: `store-sqlite/src/__tests__/sqlite-persistence.test.ts:378, 423` (schema-9 and schema-11 databases upgrade), `store-postgres/src/__tests__/postgres-integration.test.ts:431-470` (`migration_backfills_seq_in_existing_order`: build at current, drop the column and the history row, insert legacy rows, reopen)
      - `docs/migration.md:121-130` (012/013 notes), `docs/disaster-recovery.md:9, 52` (rollback decision tree: roll-forward preferred; this step also offers an exact reverse)
    - Options Considered:
      - Backfill without a backup — rejected: the step overwrites `appendSession`-written owner values on sessions whose entries are unstamped, so a rollback could not restore them; the backup makes the reverse exact.
      - Leave existing rows alone and only fix new writes — rejected: every session written before 0.15.0 would stay invisible to scoped search and tenant retention.
      - Backfill lazily on first read of a session — rejected: retention discovery and search never read individual sessions first.
    - Chosen Approach:
      - One forward step with a backup, a published reverse statement, and tests on a pre-migration database in both dialects.
    - API Notes and Examples:
      ```ts
      import { ROLLBACK_014_SESSION_OWNER_COLUMNS } from "@arnilo/prism-extensions/store-sqlite";
      db.exec(ROLLBACK_014_SESSION_OWNER_COLUMNS); // then a 0.14.x store opens the file
      ```
      ```sql
      -- Postgres: SELECT buildRollback014Ddl('prism') output, run as one transaction by the operator
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-codecs/src/persistence-schema.ts`: version 14, step 14 content, model index, 001 exclusion
      - `packages/extensions/store-sqlite/src/ddl.ts`, `packages/extensions/store-sqlite/src/migrations.ts`, `packages/extensions/store-sqlite/src/index.ts` (exports)
      - `packages/extensions/store-postgres/src/ddl.ts`, `packages/extensions/store-postgres/src/migrations.ts`, `packages/extensions/store-postgres/src/index.ts` (exports)
      - `packages/extensions/store-sqlite/src/__tests__/sqlite-persistence.test.ts`, `packages/extensions/store-postgres/src/__tests__/postgres-integration.test.ts`, `packages/extensions/store-codecs/src/__tests__/persistence-schema.test.ts` (checksum pin)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: `PERSISTENCE_SCHEMA_VERSION = 14`, `ADAPTER_INDEX_NAMES` (both dialects), the new migration and rollback exports — regenerate with `bun scripts/release.mjs gate --update-baseline`, diff in the task note
      - `packages/hosts/host-builder/data/api.json` (regenerated)
      - `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`, `docs/migration.md`, `CHANGELOG.md`
    - References:
      - `stores-knowledge SK-1`, `stores-knowledge SK-2` (existing rows); plan 230 Task 4 (migration 013 pattern)
  - Test Cases to Write:
    - `migration_014_backfills_owner_columns` (SQLite): a schema-13 database (built at current, then owner columns set to their pre-014 values, the 014 row deleted, the index and backup table dropped) holding: kernel-stamped session A, mixed session M, unstamped session U, `appendSession`-owned R1 with matching stamps, `appendSession`-owned R2 with unstamped entries, entry-less `appendSession` row R3. After reopen: A → tenantA, M and U → `NULL`, R1 kept, R2 → `NULL` with a backup row, R3 untouched; scoped search, list and retention equal the memory store's answer; every `prism_session_entries` row is unchanged.
    - `migration_014_rollback_restores_the_013_state` (SQLite): after the rollback statement, `prism_sessions` rows equal the pre-migration snapshot, the index and backup table are gone, `assertAppliedPersistenceMigrations({ ...contract, steps: contract.steps.slice(0, 13), targetSchemaVersion: 13 }, applied)` passes, and reopening re-applies 014 to the same values. Fails if the rollback misses a column, the history row, or the backup restore.
    - `migration_history_checksums_1_to_13_unchanged`: pins the 13 checksums from before this task. Fails if the new index leaks into step 001's content.
    - `migration_014_backfills_owner_columns_postgres`, `migration_014_rollback_restores_the_013_state_postgres` (live, `test:postgres`), same fixtures.
    - `concurrent_open_applies_014_once` (Postgres live): two `createPostgresPersistence` on a schema-13 database; one history row, same values.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a schema version, a migration that rewrites owner columns once, two rollback exports
    - Docs pages to create/edit:
      - `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`: migration 014, its one-pass cost, the backup table, the rollback statement and when the backup can be dropped
      - `docs/migration.md`: a 014 bullet under the next-release section (create `## 0.14.x → 0.15.0` if absent; plan 252 owns that section's final wording)
      - `CHANGELOG.md`: `## [Unreleased]`, Changed (migration)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 3: SQLite: concurrent first opens of a new file succeed
  - **Notes (executed 2026-12-07).**
    - What changed: `applySqliteMigrations` (`store-sqlite/src/migrations.ts`) runs its transaction with `.immediate()`; `lockGuidance` in `store-codecs/src/persistence-schema.ts` says "SQLite immediate transaction". New `store-sqlite/src/__tests__/concurrent-open.test.ts` with child `__tests__/fixtures/open-child.ts` (`node:child_process` `execFile`, no `Bun.spawn`, so the extensions typecheck stays green). README "Concurrent first opens wait" bullet; CHANGELOG Fixed entry.
    - Measurement: before the fix, one run of `concurrent_first_open_does_not_lock` had 19 of 32 opens fail with "database is locked" (the failure was at the first `db.exec` of step 001, not at the pragma), and `second_opener_waits_for_the_migrating_one` failed with `SQLITE_BUSY`. After it: 0 failures in three consecutive runs. **No WAL pragma retry was added**: no failure came from `PRAGMA journal_mode = WAL`.
    - Test detail: the holder in `second_opener_waits_for_the_migrating_one` writes `PRAGMA user_version = 1` under `BEGIN IMMEDIATE` on a WAL file, so a deferred opener's read snapshot goes stale (immediate `SQLITE_BUSY`). It uses no table, so the schema-shape check still passes.
    - Checks: `bun test packages/extensions/store-sqlite packages/extensions/store-codecs` 97/97; `bun run typecheck` green; biome clean. No exports moved, so no baseline change (the `lockGuidance` text is in neither `api.json` nor the compat baseline). No retired names.
    - Findings for later tasks: none.
    - **Amended 2026-12-08 (whole-plan verification).** `concurrent_first_open_does_not_lock` failed in `bun run test` (10 of 32 opens locked) and then alone 3 of 3 times (Bun 1.4.5, load ~26–39). A stack from a failing child put every failure at `PRAGMA journal_mode = WAL` (`configureSqliteDatabase`), the case this task's acceptance names for the retry. Added `setWalJournalMode` in `store-sqlite/src/migrations.ts`: on `code === "SQLITE_BUSY"` it retries up to three times after 25/50/100 ms (`WAL_PRAGMA_RETRY_DELAYS_MS`); any other error, or a fourth busy, is thrown. The sleep is `Atomics.wait` on a scratch `SharedArrayBuffer`, not `Bun.sleepSync`, so the package needs no Bun global type. After: a 6-round × 4-process probe 24/24 `ok`; the test 3 of 3 runs green; `bun test packages/extensions/store-sqlite packages/extensions/store-codecs` 97/0; typecheck green; biome clean. Inventory row `WAL_PRAGMA_RETRY_DELAYS_MS` (`format`) added by hand to `scripts/limits-inventory.json` and `docs/limits.md`; README bullet and CHANGELOG entry extended.
  - Acceptance Criteria:
    - Functional:
      - `applySqliteMigrations` runs its transaction with `.immediate()` (`BEGIN IMMEDIATE`), so the write lock is taken at `BEGIN`, where `busy_timeout` applies. Today the deferred `BEGIN` reads `prism_migrations` first and upgrades to a writer later; when another process committed in between, SQLite returns `SQLITE_BUSY` at once without calling the busy handler.
      - Scenario (probe `mig-probe.ts`): four processes, released at the same instant, each call `createSqlitePersistence({ filename })` on the same new file; eight rounds. Before: 17 of 32 opens failed with "database is locked". After: 0.
      - `configureSqliteDatabase`'s `PRAGMA journal_mode = WAL` gets a bounded retry on `SQLITE_BUSY` (3 attempts, 25/50/100 ms, `Bun.sleepSync`) **only if** the probe-turned-test still fails after `.immediate()` and the failing statement is the pragma; otherwise no retry is added and the task note says so.
      - The `lockGuidance` text in the contract ("SQLite exclusive transaction", `persistence-schema.ts:875-876`) is corrected to "immediate transaction".
    - Performance: No change for a single process; a concurrent opener waits up to `busyTimeoutMs` (default unchanged) instead of failing.
    - Code Quality: One call-site change plus the optional retry helper; no new option.
    - Security: n/a — no trust boundary changes; the file mode handling (`maybeRestrictFileMode`) is unchanged.
  - Approach:
    - Documentation Reviewed:
      - `store-sqlite/src/migrations.ts:34-40` (`configureSqliteDatabase`: busy timeout first, then foreign keys, then WAL), `:42-84` (deferred transaction), `store-sqlite/src/persistence.ts:150-159, 672` (`multiProcess: true`)
      - Bun `bun:sqlite` docs (Context7 `/oven-sh/bun`, `docs/runtime/sqlite.mdx`, fetched 2026-12-05): a `db.transaction(fn)` function has `.deferred()`, `.immediate()`, `.exclusive()` variants that use `BEGIN DEFERRED/IMMEDIATE/EXCLUSIVE`.
      - Probe `mig-probe.ts` / `mig-child.ts`: each child busy-waits to a shared start time, opens, closes, prints `ok` or the error.
    - Options Considered:
      - `.exclusive()` — rejected: in WAL mode it also blocks readers for the migration's duration; `IMMEDIATE` is enough to serialize writers.
      - A file lock around the first open — rejected: SQLite's own lock does this once the transaction mode is right.
    - Chosen Approach:
      - `BEGIN IMMEDIATE` for migrations; the pragma retry only if the measurement shows it is needed.
    - API Notes and Examples:
      ```ts
      return db.transaction(() => { /* … */ }).immediate();
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-sqlite/src/migrations.ts`
      - `packages/extensions/store-codecs/src/persistence-schema.ts` (`lockGuidance` text)
      - `packages/extensions/store-sqlite/src/__tests__/concurrent-open.test.ts`: new, with a child script `packages/extensions/store-sqlite/src/__tests__/fixtures/open-child.ts`: new
      - `packages/extensions/store-sqlite/README.md`, `CHANGELOG.md`
    - References:
      - `stores-knowledge SK-4`; probe `mig-probe.ts`, `mig-child.ts`
  - Test Cases to Write:
    - `concurrent_first_open_does_not_lock` (the probe): 4 processes × 8 rounds on new files under a temp dir; every child prints `ok`. Fails with the deferred transaction.
    - `second_opener_waits_for_the_migrating_one`: a child holds `BEGIN IMMEDIATE` for 300 ms on a new file; a second opener succeeds after waiting. Fails if the busy handler is bypassed.
    - Existing `applies migrations once and matches shared schema on reopen` stays green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — concurrent first opens now wait instead of failing
    - Docs pages to create/edit:
      - `packages/extensions/store-sqlite/README.md`: the multi-process note (first open of a new file is serialized)
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 4: Postgres event subscribers: a wake is a flag, and only the subscriber's own run wakes it
  - **Notes (executed 2026-12-07).**
    - What changed (`store-postgres/src/event-source.ts`): `WakeSubscription` holds one `pending` boolean (no `maxQueuedEvents` argument, no overflow on `notify`). `append` and `appendLedger` send `pg_notify(CHANNEL, wakeKey(sessionId, runId))` (`appendLedger` uses `runId ?? ""`, the same run id its stream row uses). `wakeKey` is a module export used by the tests; it is **not** re-exported from the package `index.ts`, so no public API change. `ListenerHub` keeps `Map<wakeKey, Set<WakeSubscription>>` plus a `size` counter (`maxSubscribers` checks `size`). `onNotification` wakes the payload's group when the payload matches `/^[0-9a-f]{64}$/`, else every subscriber; connect and reconnect still call `wakeAll`. `Limits` is `Required<Omit<AgentEventSourceOptions, "maxQueuedEvents">>`, and `resolveLimits` no longer reads the option (a host value passed there is ignored, not rejected). `DEFAULT_MAX_QUEUED_EVENTS` is deleted.
    - Deviation, full page: `subscribe` keys off `replay.nextCursor !== undefined` (the page read fetches `limit + 1` rows, so `nextCursor` means a stored row is already waiting) instead of `items.length === limit`. That saves one empty read when the last page is exactly full.
    - Deviation, live test: `postgres_subscriber_survives_200_busy_runs` first passed on the **old** code too. Serial appends spread 600 NOTIFYs over about 6 s, so the old counting queue drained between page reads. The test now also commits one transaction that NOTIFYs the 200 busy runs' keys (`unnest($2::text[])`), which is how 200 runs committing together arrive. With that burst, the old code fails (the quiet subscriber's `next()` settles) and the new code passes. The test calls `subscriber.close()` rather than `quiet.return()`, because `return()` on a parked async generator queues behind the pending `next()`.
    - Measurement: the offline tests on HEAD's `event-source.ts` (with a test-only `wakeKey` shim) fail 4 of 6 (`idle_subscriber…`, `own_run…`, `full_page…`, `notify_payload…`). The other two (`legacy_wake_payload…`, `max_subscribers_still_bounds_subscriptions`) are regression guards that pass on both.
    - Limits: `bun scripts/limits-inventory.mjs --update`/`--emit-docs` also swept in other in-flight plans' rows and dropped hand-written hints (`DEFAULT_MAX_COMMANDS`, `DEFAULT_MAX_MEDIA_ITEMS_PER_REQUEST`). Both files were restored, and only the `store-postgres DEFAULT_MAX_QUEUED_EVENTS` row was removed by hand (plus the extensions count 154→153 and the header totals 1244/646 → 1243/645). The inventory check reports no store-postgres finding. Its 48 findings and the 5 red `scripts/limits-inventory.test.mjs` tests come from other uncommitted work and were red before this task.
    - Checks: `bun test` in `store-postgres` offline 18 pass / 67 skip; live (`PRISM_TEST_POSTGRES_URL`, podman `prism-pg`, `env -u CLAUDECODE`) 80/80, including the new live leg. `bun run typecheck` green; biome clean on the touched files. `bun scripts/release.mjs gate` is red only on the version-bump `ranges` and the size budgets, both owned by plan 252; nothing names store-postgres. No exports moved, so no baseline change. No retired names.
    - Findings for later tasks: none. Task 5 changes `persistence.ts` (the owned pool), not the listener client, which already has `error`/`end` listeners.
  - Acceptance Criteria:
    - Functional:
      - `WakeSubscription.notify` sets a pending flag instead of counting (`event-source.ts:551-566`); no number of notifications fails a subscription. A wake carries no data: the subscriber re-reads from its cursor, so collapsing wakes loses nothing.
      - `append` and `appendLedger` send `pg_notify(channel, key)` where `key` is the hex SHA-256 of `sessionId + "\0" + runId` (`:137, :195`). The hub keeps subscribers in a map by that key and wakes only the matching ones. A payload that is not a 64-character hex key (the literal `"wake"` from a 0.14.x process during a rolling upgrade) wakes every subscriber, as today. A listener reconnect still wakes everyone (`:478, :504`).
      - After a page that is full (the page has a `nextCursor`: the read fetched `limit + 1` rows), the subscriber reads the next page at once instead of waiting for another wake or the poll interval (`:318-320`).
      - The Postgres source no longer reads `maxQueuedEvents`; the option stays on the shared `AgentEventSourceOptions` type (`src/contracts-protocol.ts:823-827`), which the memory source uses, and the Postgres README says it does not apply. The `store-postgres DEFAULT_MAX_QUEUED_EVENTS` row leaves `docs/limits.md` through `bun scripts/limits-inventory.mjs --update` then `--emit-docs`.
      - `maxSubscribers` still bounds subscribers with the same `ERR_PRISM_AGENT_EVENT_SOURCE_OVERFLOW` (`:427`).
    - Performance: A notification wakes at most the subscribers of its run (one map lookup), not every subscriber in the process; one SHA-256 per appended event.
    - Code Quality: The wake queue becomes a boolean; no new option.
    - Security: The NOTIFY payload carries a hash, not session or run ids, so another database session listening on the channel learns nothing it could use; the subscriber's page read still rechecks ownership (`docs/host-security.md:258`).
  - Approach:
    - Documentation Reviewed:
      - `store-postgres/src/event-source.ts:18` (`CHANNEL`), `:22` (`DEFAULT_MAX_QUEUED_EVENTS = 128`), `:137, :195` (`pg_notify($1, $2)` with `"wake"`), `:296-325` (`subscribe`: page from cursor, `seen` set, `waitForWake`), `:424-432` (`hub.open`), `:470-530` (listener, `onNotification`, `wakeAll`), `:541-600` (`WakeSubscription`), `:672-686` (limits)
      - `src/contracts-protocol.ts:807-830` (`AgentEventSourceRead` has required `sessionId` and `runId`)
      - PostgreSQL `NOTIFY`: payloads up to 8000 bytes; identical payloads within one transaction are folded.
      - Probe `wake-probe.ts`: a fake pool whose LISTEN client is an `EventEmitter`; a subscriber of a quiet run waits; 200 `notification` events with payload `"wake"` → the subscriber's `next()` rejects with `ERR_PRISM_AGENT_EVENT_SOURCE_OVERFLOW`. No test pinned the overflow as intended.
    - Options Considered:
      - Raise `maxQueuedEvents` — rejected: any finite count overflows under enough unrelated traffic.
      - One channel per run (`LISTEN prism_agent_events_<hash>`) — rejected: one `LISTEN`/`UNLISTEN` round trip per subscription and many channels on one listener connection; a payload key on one channel is enough.
      - Run id in clear in the payload — rejected: leaks ids to any database session that can `LISTEN`.
    - Chosen Approach:
      - Saturating wake plus per-run routing on the existing channel, with a fallback for old payloads.
    - API Notes and Examples:
      ```ts
      await client.query("SELECT pg_notify($1, $2)", [CHANNEL, wakeKey(record.sessionId, record.runId)]);
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-postgres/src/event-source.ts`
      - `packages/extensions/store-postgres/src/__tests__/event-source.test.ts`: new, offline fake-pool tests (the probe's `EventEmitter` LISTEN client; no package test file has a fake pool today)
      - `packages/extensions/store-postgres/src/__tests__/event-source.integration.test.ts`: live leg
      - `scripts/limits-inventory.json`, `docs/limits.md` (row removed by hand: `--update` sweeps other in-flight plans' rows)
      - `packages/extensions/store-postgres/README.md`, `CHANGELOG.md`
    - References:
      - `stores-knowledge SK-3`; probe `wake-probe.ts`
  - Test Cases to Write:
    - `idle_subscriber_survives_a_burst_of_foreign_wakes` (the probe, with keyed payloads of other runs): still waiting after 1.5 s, and no page query was issued. Fails with the counting queue or with wake-all routing.
    - `own_run_wake_burst_does_not_overflow`: 200 own-run notifications while the consumer is slow; every stored event is delivered once, in order.
    - `legacy_wake_payload_wakes_every_subscriber`: payload `"wake"` wakes two subscribers of different runs.
    - `full_page_reads_again_without_waiting`: 3 pages of events after one wake are delivered without a second wake.
    - `notify_payload_carries_no_ids`: the payload is 64 hex characters and contains neither id.
    - `postgres_subscriber_survives_200_busy_runs` (live, `test:postgres`): 200 runs append while a quiet run's subscriber waits, then one transaction NOTIFYs the 200 runs' keys (a simultaneous commit burst; spread-out appends alone do not overflow the old queue); no overflow; a busy run's subscriber receives all its events in order.
    - `max_subscribers_still_bounds_subscriptions`: `maxSubscribers: 1`, a second subscription fails with `ERR_PRISM_AGENT_EVENT_SOURCE_OVERFLOW`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — subscriptions no longer overflow on wakes; `maxQueuedEvents` does not apply to the Postgres source
    - Docs pages to create/edit:
      - `packages/extensions/store-postgres/README.md`: event source section
      - `docs/limits.md`: regenerated (row removed)
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 5: Postgres: an owned pool has an `error` listener
  - **Notes (executed 2026-12-07).**
    - What changed: `store-postgres/src/persistence.ts` exports `poolErrorLogger(options)` (module export, **not** re-exported from the package `index.ts`): a named `onPostgresPoolError` that logs one `warn` (`"store-postgres: an idle pool connection failed; pg replaces it"`, data `{ code, message }`) and does nothing else. The message has the connection string, its URL password (raw and decoded) and `poolConfig.password` replaced by `[redacted]`, longest first. The store had no connection-string redaction to reuse, so this is that redaction. `createPostgresPersistence` attaches it right after the pool is built (before migrations) when `ownsPool`, and `close()` removes it before `pool.end()`. A caller pool with `listenerCount("error") === 0` gets one `warn` at open and no listener. `types.ts` adds `logger?: Pick<Logger, "warn">`; the package entry passes `logger: prism.log` (`PostgresStoreOptions` did not gain `logger`: the package always routes through `prism.log`).
    - Bun check (the review's open assumption): a bare `EventEmitter` in Bun throws on an unhandled `error` (offline test pins it), and the live test without the listener ends in an unhandled `DatabaseError: terminating connection due to administrator command`. So the crash is real on Bun.
    - Offline test seam: `pg.Pool` on the CJS module is a writable property and `getPgPoolConstructor` calls `require("pg")` per open, so the test swaps in an `EventEmitter` fake and restores it in `finally`. No `mock.module`, so no leak into the live suites in the same process.
    - Deviation, docs: the README gets a paragraph under the Configuration table rather than a table row, because `logger` is a code option, not a package config field.
    - Measurement: with `pool.on("error", …)` removed, `owned_pool_error_does_not_throw` fails and the live `terminated_idle_connection_does_not_crash` raises the unhandled error; with it, both pass.
    - Checks: `postgres-persistence.test.ts` 9/9 offline; store-postgres live (podman `prism-pg`, `env -u CLAUDECODE`) 84/84 (one run had a 5 s timeout under load; the re-run was clean); `bun run typecheck` green; biome clean on the touched test files (`persistence.ts` organize-imports is red at HEAD too); `docs.test.ts` 69/69. `release.mjs gate`: only the version-bump `ranges` and size budgets held for plan 252. `scripts/host-builder-index.mjs` regenerated `api.json`; `host-builder-index.test.mjs` passes with `--timeout` except the hosts tarball budget (pre-existing, plan 252). No retired names.
    - Baseline diff (`arnilo__prism-extensions.txt`, row from this task): `./store-postgres PostgresPersistenceOptions` gains `readonly logger?: Pick<Logger, "warn">`. Additive, no removals. `--update-baseline` again picked up rows from other uncommitted work in the tree (approval, governance, guardrail-packs, hooks-json, keyring, and the ai/tools/memory-system/kernel files).
    - Findings for later tasks: Task 6 can reuse the same `logger` pattern (JSONL already has `options.logger`). SK-19 (owned pool not closed when migrations throw) stays with plan 261; the listener is attached before migrations, so a pool leaked that way is at least guarded.
  - Acceptance Criteria:
    - Functional:
      - When the store creates its own pool (`ownsPool`, `persistence.ts:159-166`), it attaches `pool.on("error", …)` before first use. The listener logs one line through a new optional `logger` option (`warn`, with the error's `code` and a redacted message) and otherwise does nothing; `pg` removes the dead client itself.
      - With a caller-owned pool and no `error` listener on it (`pool.listenerCount("error") === 0`), `createPostgresPersistence` logs one `warn` naming the risk; it does not attach a listener to a pool it does not own.
      - `PostgresPersistenceOptions.logger?: Pick<Logger, "warn">` (the kernel `Logger` type, as `store-jsonl` declares it at `jsonl-store.ts:57`); the `postgresStore` package entry passes `prism.log`, as `store-jsonl/src/index.ts:83` does.
    - Performance: n/a — one listener per pool.
    - Code Quality: The listener is a named function removed in `close()` for an owned pool.
    - Security: The log line never includes the connection string or password; it carries `error.code` and the message passed through the store's redaction of the connection string.
  - Approach:
    - Documentation Reviewed:
      - `store-postgres/src/persistence.ts:87-98` (`getPgPoolConstructor`), `:157-169`, `:1188-1193` (`close`), `store-postgres/src/types.ts` (options), `store-postgres/src/event-source.ts:470-471` (the LISTEN client already has its own `error` listener)
      - node-postgres pool docs (Context7 `/brianc/node-postgres`, `docs/pages/apis/pool.mdx` and `packages/pg-pool/README.md`, fetched 2026-12-05): an idle client that loses its backend emits `error` through the pool; "if a pool emits an `error` event and no listeners are added node will emit an uncaught error and potentially crash your node process"; the client is removed from the pool automatically.
      - The review left one assumption unverified: that Bun's `EventEmitter` throws on an unhandled `error` as Node's does. The offline test below checks it.
    - Options Considered:
      - Attach a listener to caller-owned pools too — rejected: it would hide the caller's own handling decision; a warning is enough.
      - `console.warn` without a logger option — rejected: a library writing to the console cannot be silenced or routed.
    - Chosen Approach:
      - Listener on owned pools, warning for unprotected caller-owned pools, routed through an optional logger.
    - API Notes and Examples:
      ```ts
      const store = await createPostgresPersistence({ connectionString: "env-resolved-by-host", logger });
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-postgres/src/persistence.ts`, `packages/extensions/store-postgres/src/types.ts`, `packages/extensions/store-postgres/src/index.ts` (package entry passes `prism.log`)
      - `packages/extensions/store-postgres/src/__tests__/postgres-persistence.test.ts` (offline, `mock.module("pg", …)` with an `EventEmitter`-based fake `Pool`), `packages/extensions/store-postgres/src/__tests__/postgres-integration.test.ts` (live)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive `logger?`)
      - `packages/extensions/store-postgres/README.md`, `CHANGELOG.md`
    - References:
      - `stores-knowledge SK-7`. `stores-knowledge SK-19` (owned pool not closed when migration throws, same lines) stays with plan 261.
  - Test Cases to Write:
    - `owned_pool_error_does_not_throw` (offline): the fake pool emits `error`; no throw, one `warn` with the code. Fails without the listener (and shows whether Bun's emitter throws).
    - `caller_pool_without_listener_is_warned` (offline).
    - `terminated_idle_connection_does_not_crash` (live): `poolConfig.application_name` set to a unique value; after one query, `pg_terminate_backend` on that backend from a second connection; 200 ms later the process is alive, at least one `warn` with code `57P01` was logged (the pool may hold more than one idle client after migrations), it does not contain the URL, and the next query succeeds.
    - Also: a bare `EventEmitter` throws on an unhandled `error` (pins the Bun assumption), and a caller pool that already has a listener gets no warning.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new `logger` option and an owned-pool error policy
    - Docs pages to create/edit:
      - `packages/extensions/store-postgres/README.md`: a `logger` paragraph under Configuration (code option, not a config row); "Cost, security, failure behavior" (owned vs caller pool `error` handling)
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 6: JSONL: a torn last line is repaired, and reads use the last complete line
  - **Notes (executed 2026-12-07).**
    - What changed: `store-jsonl/src/jsonl-store.ts` adds the module helper `tornTail(text)` → `{ fragment, keepBytes } | undefined`: the last line is torn when the text does not end in `\n` **and** `JSON.parse` fails on it. Shape-invalid but valid JSON is not torn: a crashed write cannot produce valid JSON, and the existing shape-invalid test stays a hard error. A new store-private `readForWrite(path, sessionId)` replaces `stat` + `readParsed` in `append`, and `readFile` + `readParsed` in `appendMany`. It reads the file once and, on a torn tail, appends the fragment plus `\n` to `<sessionId>.jsonl.torn` (mode = session file mode `& 0o777`). The sidecar is written **before** `truncate(path, keepBytes)`, so a crash between the two repeats the copy and never loses bytes. It then drops the cache entry, logs `warn("session store repaired a torn last line; …", { sessionId, bytes })` and parses the remaining text. Any parse error left throws `JsonlSessionStoreError("corrupt_session_file", "Invalid JSONL at line N: …")`. `readJsonlSessionEntries` now delegates to a new `parseJsonlSessionText(text)`, and the future-schema warning moved into `warnFutureSchema(entries)`, shared by both read paths. `readEdge` returns `{ text, offset }` (untrimmed text plus the line's byte offset) instead of a trimmed string. `readEdges` runs `tornTail` on the raw last line and, when it is torn, reads the last line of the first `offset + keepBytes` bytes (one more chunk). A file holding only a torn line is not a session. `deleteSession` also unlinks the sidecar (ENOENT ignored). `JsonlSessionStoreError.code` is widened to `"invalid_session_id" | "corrupt_session_file"`.
    - Deviation, small extra fix: `append` now writes a `\n` before its line when the file's complete last line has no newline (a hand-written file), as `appendMany` already did. Before, the two lines were joined into one unparseable line, and the append cache hid it until another instance read the file. Test: `a complete last line without its newline is kept and separated`.
    - Existing test changed: `blocks append when the file contains invalid json lines` wrote `e1\n{` with no trailing newline. Under this task's rule that is a torn tail, so the fixture now ends in `\n` (still line 2, still refused). The `corrupt.jsonl` fixture is newline-terminated and unchanged.
    - Measurement: against the HEAD `jsonl-store.ts`, 6 of the new tests fail (`torn_last_line_is_repaired_on_append`, `torn_last_line_session_is_listed_and_deletable`, `a lone torn line is not a session`, `mid_file_corruption_still_fails_closed`, `append_many_repairs_a_torn_tail`, and the separator test). With the change all 51 store-jsonl tests pass, including `jsonl_store_passes_store_conformance_with_reopen`.
    - Checks: `bun test packages/extensions/store-jsonl` 51/51; `bun run typecheck` green. Biome: format clean on the touched files. The organize-imports errors in `jsonl-store.ts`, `jsonl-store.test.ts` and `fixtures.test.ts` were already there at HEAD (only `truncate` was added, in sorted position). `src/__tests__/docs.test.ts` 69/69 (one earlier run had 1 failure that did not repeat). `release.mjs gate`: only the version-bump `ranges` and size budgets, held for plan 252. `scripts/host-builder-index.mjs` regenerated `api.json`; `host-builder-index.test.mjs` 6/7, and the 1 failure is the hosts tarball budget (already failing, plan 252). Retired names: 0 hits.
    - Baseline diff (`arnilo__prism-extensions.txt`, patched by hand rather than `--update-baseline`, so other uncommitted work's rows were not swept in): `./store-jsonl JsonlSessionStoreError` has `code: "invalid_session_id"` → `"invalid_session_id" | "corrupt_session_file"`, in the constructor parameter and the field. Additive, no removals.
    - Findings for Task 7: `appendMany` already reads the file once (`readForWrite`), so that criterion is met; Task 7 keeps it. `readForWrite` is the one write-path read. To move `append` onto the `(size, mtimeMs)` cache, the cache must remember whether the text had a torn tail or parse errors (today it stores only `entries`), and a cache hit with a torn tail must still run the repair, which needs the fragment, so either cache it or re-read on that rare path. `JSONL_FILE_READS` no longer counts a missing file on the append path (`readParsed` used to count it).
  - Acceptance Criteria:
    - Functional:
      - Scenario (probe `jsonl-probe.ts` part 1): two entries appended, then a crash mid-write leaves `{"id":"a3","sessionId":"s1","parentId":"a2","timest` with no newline at the end of `s1.jsonl`. Today: `list` → 2 entries; `append` → "Invalid JSONL at line 3"; `listSessions` → `[]`; `deleteSession` → `false`.
      - A torn tail is a final line that does not parse **and** is not newline-terminated. On `append` and `appendMany`, the store copies that fragment to `<sessionId>.jsonl.torn` (appended, newline-terminated), truncates the session file to the end of its last complete line, logs one `warn` through `options.logger` with the session id and byte count (never the fragment), and continues. After the fix the probe's append succeeds and `list` returns 3 entries.
      - An unparseable line that is newline-terminated, or not the last line, is still a hard error, now thrown as the package's existing `JsonlSessionStoreError` (`jsonl-store.ts:40-47`) with a new code `"corrupt_session_file"` (message unchanged); the store does not guess at mid-file corruption.
      - `readEdges` (`jsonl-store.ts:203-220`) skips a torn last line and uses the last complete line; `listSessions` lists the session and `deleteSession` deletes it (and its `.torn` sidecar).
      - The sidecar name does not end in `.jsonl`, so `sessionIds()` (`:178-191`) never lists it.
    - Performance: The repair costs one extra write only when a torn tail exists; `readEdges` reads at most one more chunk.
    - Code Quality: One `tornTail(text)` helper shared by the append path and `readEdges`.
    - Security: The fragment is kept on disk with the same file mode as the session file and never reaches events, errors or logs.
  - Approach:
    - Documentation Reviewed:
      - `store-jsonl/src/jsonl-store.ts:110-124` (single-process contract), `:155-175` (`readEntries` cache), `:203-220` (`readEdges`), `:279-339` (`append`), `:340-380` (`appendMany`, write-temp-and-rename), `:432-440` (`deleteSession`), `:462-495` (`readEdge`), `:514-535` (`readJsonlSessionEntries`: drops bad lines into `errors`)
      - Probe `jsonl-probe.ts` part 1 (scenario above).
    - Options Considered:
      - Drop the fragment without a copy — rejected: it may hold the only record of the crashed write.
      - `fsync` after every append — rejected: it costs a disk flush per append and does not prevent a torn tail on power loss; repair is still needed.
      - Repair on open — rejected: a read-only consumer (`list`) must not write.
    - Chosen Approach:
      - Repair on the next write, tolerate on read, keep the bytes. "Does not parse" for a torn tail means `JSON.parse` fails (a crashed write cannot leave valid JSON); a shape-invalid JSON last line stays corruption. The write path reads once through `readForWrite`; `readEdge` returns the raw line and its offset so `readEdges` can run `tornTail` on it.
    - API Notes and Examples:
      ```ts
      // before: append → Error("Invalid JSONL at line 3: …"); after: append succeeds, s1.jsonl.torn holds the fragment
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-jsonl/src/jsonl-store.ts`
      - `packages/extensions/store-jsonl/src/__tests__/jsonl-store.test.ts`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (`JsonlSessionStoreError.code` union widened; additive)
      - `packages/extensions/store-jsonl/README.md`, `CHANGELOG.md`
    - References:
      - `stores-knowledge SK-5`; probe `jsonl-probe.ts` part 1
  - Test Cases to Write:
    - `torn_last_line_is_repaired_on_append` (the probe): append succeeds, `list` has 3 entries, the sidecar holds the fragment, one `warn` without the fragment text.
    - `torn_last_line_session_is_listed_and_deletable`: `listSessions` shows it with the last complete line's leaf; `deleteSession` → `true` and the sidecar is gone.
    - `mid_file_corruption_still_fails_closed`: a bad line followed by good lines → `JsonlSessionStoreError` code `corrupt_session_file`, file unchanged.
    - `append_many_repairs_a_torn_tail`.
    - `storeConformance` on JSONL stays green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — crash recovery behavior, a sidecar file, a new error code
    - Docs pages to create/edit:
      - `packages/extensions/store-jsonl/README.md`: "Cost, security, and failure behavior" (torn tail repair, sidecar, `corrupt_session_file`)
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 7: JSONL: an append reuses the cached parse
  - **Notes (executed 2026-12-07).**
    - What changed: `store-jsonl/src/jsonl-store.ts`. The cache value is now a `SessionFileState` (`size`, `mtimeMs`, `entries`, `errors`, `endsWithNewline`). A new `readSession(sessionId)` is the one cached read: a `stat`, then on a miss one `readFile` plus `parseJsonlSessionText`, counted in `JSONL_FILE_READS`/`JSONL_BYTES_READ`. It caches only when the text's byte length equals the stat size, so a file that changes between the stat and the read is not cached under a stale key. `readEntries` is now `readSession(...)?.entries ?? []`. A new `readForAppend(path, sessionId)` serves `append`: a missing file gives `{ size: 0, endsWithNewline: true, entries: [] }`; a clean cached state is used as is; any parse error falls through to Task 6's `readForWrite`, which repairs a torn tail or throws `corrupt_session_file` (this rare path reads the file again). `append` takes `beforeSize` and the separator from the state instead of the text, and its post-write cache update stores `errors: []` and `endsWithNewline: true`. `appendMany` is unchanged: `readForWrite` stays its one read. `readParsed` remains only for `readAllEntries` (`searchSessions`).
    - Deviation from the text: no separate torn-tail flag is cached. A torn last line does not parse, so it is always in `errors`. A non-empty `errors` sends the append to `readForWrite`, which tells torn from corrupt, so the flag would be redundant. The sketch's `readEntriesWithStatus` is named `readSession`.
    - Test helpers moved: `FRAGMENT` and `tornSession` were hoisted from the Task 6 `describe` to the outer `describe` so the Task 7 block can use them.
    - Measurement (probe part 3 shape: 1,000 appends of about 2 KB, idempotency key and `expectedParentId` on each): 720 ms, `JSONL_BYTES_READ` 0, `JSONL_FILE_READS` 0 for a 2,168,762-byte file. Before: 25.2 s, 1,093 MB. With the cache bypassed (`readForAppend` forced onto `readForWrite`), `append_reuses_the_cached_parse` fails: it hits the 5 s test timeout before it reaches the byte assertion.
    - Checks: `bun test packages/extensions/store-jsonl` 56/56 (5 new); `bun run typecheck` green; biome format clean on the touched files. `src/__tests__/docs.test.ts`: 68/69 on the first run. The failure was `examples_demos_run_to_completion_and_emit_no_secret`, a 60 s whole-suite timeout under load average 71 from other processes; `examples/instruction-injection.ts` alone runs in 0.5 s and does not use JSONL. The test passed on re-run. `scripts/host-builder-index.mjs` regenerated `api.json`; retired names: 0 hits. No export changed, so there is no baseline diff and the release gate was not needed.
    - Findings for later tasks: none for Task 8. `searchSessions` still parses the whole directory without the cache (`readParsed`). That is the documented no-index ponytail, left as is.
  - Acceptance Criteria:
    - Functional:
      - `append` reads the session through the `(size, mtimeMs)` cache (`readEntries`, `jsonl-store.ts:155-175`) instead of `readParsed` (`:292`). The cache keeps the parse errors and Task 6's torn-tail flag with the entries, so the checks at `:293-294` still see them.
      - `appendMany` reads the file once, parses that text, and keeps its write-temp-and-rename. (Already true after Task 6: `readForWrite` is its one read; keep it.)
      - The cache carries the parse errors (a torn tail is one of them), so a cache hit still repairs a torn tail and still refuses `corrupt_session_file`: any error sends `append` to `readForWrite`. `append` reads through `readForAppend` → `readSession`, not `readParsed`.
      - The keyed append still rewrites the idempotency key file (`:323-326`); the order fix for that file is `stores-knowledge SK-8` in plan 261.
      - Scenario (probe `jsonl-probe.ts` part 3): 1,000 appends of about 2 KB to one session with an idempotency key took 25.2 s and read 1,093 MB for a 2.2 MB file. After: bytes read by the store for those appends are at most the file size plus one stat per append (`JSONL_BYTES_READ` stays under 3 MB).
    - Performance: Append cost no longer grows with file length in a single-process writer; a file changed by another process (size or mtime differs) is re-read as today.
    - Code Quality: One read path (`readEntries`) for both reads and appends.
    - Security: n/a — no trust boundary changes.
  - Approach:
    - Documentation Reviewed:
      - `store-jsonl/src/jsonl-store.ts:131-135` (cache key note), `:143-153` (`readParsed` counters), `:279-339`, `:340-380`
      - Probe `jsonl-probe.ts` part 3 (scenario above), which reads `JSONL_FILE_READS` and `JSONL_BYTES_READ`.
      - `plans/backlog.md` "Append-only JSONL `appendMany` for an existing session" (P3, plan 230): an `appendFile` batch instead of the rewrite. Not folded in: a torn batch would leave part of a batch on disk, which breaks `appendMany`'s all-or-nothing rule.
    - Options Considered:
      - Hash the file to validate the cache — rejected: hashing reads the whole file, the cost being removed.
      - Keep only the last entry in memory — rejected: the parent, linear-child and duplicate-id checks need every entry.
    - Chosen Approach:
      - The existing `(size, mtimeMs)` cache, extended to carry the parse status.
    - API Notes and Examples:
      ```ts
      const { size, endsWithNewline, entries } = await readForAppend(path, entry.sessionId); // clean cache hit, else readForWrite
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-jsonl/src/jsonl-store.ts`
      - `packages/extensions/store-jsonl/src/__tests__/jsonl-store.test.ts`
      - `packages/extensions/store-jsonl/README.md` (cost note), `CHANGELOG.md`
    - References:
      - `stores-knowledge SK-P1`; probe `jsonl-probe.ts` part 3
  - Test Cases to Write:
    - `append_reuses_the_cached_parse` (the probe, at 1,000 appends): `JSONL_BYTES_READ` under 3 MB. Fails when `append` calls `readParsed` directly.
    - `append_many_reads_the_file_once`: `JSONL_FILE_READS` grows by 1 per call.
    - `cached_torn_tail_is_still_repaired` (added): `list` caches a torn file, the next append still repairs it.
    - `external_write_invalidates_the_cache`: another store instance appends; the first instance's next append sees the new parent.
    - `cached_parse_keeps_the_corruption_error`: a cached file with a mid-file bad line still fails the append.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — same results, lower cost
    - Docs pages to create/edit:
      - `packages/extensions/store-jsonl/README.md`: the cost sentence for appends
      - `CHANGELOG.md`: `## [Unreleased]`, Performance
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 8: RAG: one bad file is skipped, not fatal
  - **Notes (executed 2026-12-07).**
    - What changed: `packages/knowledge/rag/src/index-sources.ts`. Each document runs through a local `indexDocument` that catches only a private `DocumentSkipError`, counts the document in the new `IndexSourcesResult.skippedFiles`, and calls `onSkip(source, "<sourceId>: <reason>")`. The error is raised by wrappers around the three document stages only: `skippableLoader`, `skippableParser` and `skippableChunker` (it wraps `chunkText`, the default chunker `replaceDocument` used before). `isSkippableDocumentError(error, signal, stage)` is the one classification: an aborted signal or an `AbortError` never skips; `RagValidationError`/`RagLimitError` skip with their own message cut to 200 characters (`MAX_SKIP_MESSAGE_CHARS`); any other `Error` from the load stage (an `fs` error, a `web.fetch` failure) skips as `source could not be read`. File and URL sources use the same path. `packages/knowledge/rag/src/index.ts`: `runIndex` counts `onSkip` calls per pass, writes the first 16 (`MAX_SKIP_NOTES`) as `warn` notes and, in a `finally`, one `rag: N more files skipped` note. `isSkippableDocumentError` is module-internal (not exported).
    - Deviation from the text: errors are not caught around the whole `replaceDocument` call. `replaceSource`/`indexChunks` also throw `RagValidationError` (embedder "returned invalid vector", "unexpected vector count", store-shape checks), so a catch of `RagValidationError` there would turn an embedder fault into a skipped file. Classifying only inside the load/parse/chunk wrappers keeps embedder and store errors propagating whatever their class. The file loader was not changed to wrap `fs` errors as `RagValidationError`; the load-stage wrapper gives them the fixed reason `source could not be read` (no absolute path in the reason). An abort surfaces as the memory core's `MemoryAbortError` (`Memory operation aborted`), so the abort test matches `/aborted/i`, not the `AbortError` name.
    - Tests: `rag.test.ts` "indexSources skips a bad document (plan 246 Task 8)": `compressed_pdf_is_skipped_and_the_rest_indexed`, `oversized_file_is_skipped`, `non_utf8_text_is_skipped` (table-driven; 5 indexed, `skippedFiles: 1`, reason `^<file>: <message>$`), `unreadable_file_is_skipped` (added; mode 000, skipped under root), `embedder_failure_still_fails_the_index` (a `RagValidationError` from the embedder on the second call rejects, no skip), `abort_still_stops_the_index`. `package.test.ts`: `rag_search_works_with_one_bad_file` (good file retrieved, one skip note naming `scan.pdf`), `skip_notes_are_capped` (40 non-UTF-8 files → 16 notes + `rag: 24 more files skipped`). With the per-file catch removed (`indexDocument` rethrowing everything) the four skip tests fail.
    - Checks: `bun test packages/knowledge/rag` 108 pass / 4 skip (live) / 0 fail; `bun run --filter @arnilo/prism-knowledge test` exit 0; `bun run typecheck` green; biome check clean on the touched files except `package.test.ts`'s import order, which is pre-existing and untouched; `bun test --timeout=0 src/__tests__/docs.test.ts` 69/69; `bun test --timeout=0 packages/hosts/host-builder` 78/78 after `scripts/host-builder-index.mjs` regenerated `api.json`; retired names 0 hits.
    - Baseline diff (hand-edited; `--update-baseline` would also sweep other tasks' uncommitted rows): `scripts/compat-baseline/arnilo__prism-knowledge.txt` and `arnilo__prism-rag.txt`, `IndexSourcesResult` gains `readonly skippedFiles: number;` (additive, no removals). `bun scripts/release.mjs gate`: no compat finding; red only on the pre-existing `ranges` version bumps and tarball/kernel budgets, which belong to plan 252.
    - Limits inventory: two `format` rows added by hand to `scripts/limits-inventory.json` (`MAX_SKIP_MESSAGE_CHARS` 200, `MAX_SKIP_NOTES` 16) and patched into `docs/limits.md` (counts 1245/510, knowledge fixed 37). `--update`/`--emit-docs` were not run: they also rewrite other tasks' pending rows and hand edits. The 48 remaining inventory findings are not from this plan's Task 8.
    - Findings for later tasks: none.
  - Acceptance Criteria:
    - Functional:
      - `indexSources` (`packages/knowledge/rag/src/index-sources.ts:84-101`) catches per file: `RagValidationError`, `RagLimitError`, and loader read errors (the file loader wraps an `fs` error as `RagValidationError("source file could not be read")`) count the file as skipped, call `onSkip(source, reason)` with a reason that names the file's `sourceId`, and the loop continues. A URL source's fetch or parse failure is handled the same way.
      - Abort errors, embedder errors and store errors still propagate: a failing embedder must not turn into an empty index that looks healthy.
      - `IndexSourcesResult` gains `skippedFiles`. The package's `onSkip` status notes are capped at 16 per index pass, then one summary note (`rag: N more files skipped`).
      - Scenario (probe `rag-probe.ts` part a): a folder of five Markdown files plus one of — a PDF with `/Filter /FlateDecode` (almost every real PDF) → "compressed PDFs require a host parser"; a 1.2 MiB Markdown file → "document exceeds 1048576 bytes"; a Latin-1 `.txt` → "document is not valid UTF-8 text". Each made `indexSources` throw, so `rag_search` and the `context: true` hook failed on every turn (the failed promise is dropped, `index.ts:120-129`, and the next call redoes the walk). After: five files indexed, one skipped, `rag_search` answers.
    - Performance: No change for good files; a bad file costs its read and parse as today.
    - Code Quality: The classification is one function (`isSkippableDocumentError`); the default glob (`config.ts:104`, which includes `pdf`) is unchanged.
    - Security: Skip reasons carry the error's own bounded message and the relative `sourceId`, never file content.
  - Approach:
    - Documentation Reviewed:
      - `packages/knowledge/rag/src/index-sources.ts:27-43` (`onSkip` contract: "once per skipped source"), `:44-108`, `:194-202` (file loader), `:204-222` (web loader)
      - `packages/knowledge/rag/src/parsers.ts:20-27, 34-40, 63-71`; `packages/knowledge/rag/src/errors.ts:1-46`; `packages/knowledge/rag/src/config.ts:104`; `packages/knowledge/rag/src/index.ts:105-167`
      - Probe `rag-probe.ts` part a (scenario above).
      - `plans/backlog.md` "RAG indexes lazily, not in the background" (P3): unchanged; `stores-knowledge SK-P5` (serial indexing, dropped promise) stays with plan 261, background indexing with plan 274.
    - Options Considered:
      - Catch every error per file — rejected: an embedder outage would skip every file and leave an empty index.
      - Drop `pdf` from the default glob — rejected: uncompressed PDFs work, and a host parser can be registered; skipping is the general fix (a `.txt` in Latin-1 has the same problem).
    - Chosen Approach:
      - Per-file catch of document-level errors only, with a bounded report.
    - API Notes and Examples:
      ```ts
      const result = await indexSources({ sources, embedder, store, scope, onSkip });
      // { indexed: 5, skipped: 0, skippedFiles: 1, files: 5 }
      ```
    - Files to Create/Edit:
      - `packages/knowledge/rag/src/index-sources.ts`, `packages/knowledge/rag/src/index.ts`
      - `packages/knowledge/rag/src/__tests__/rag.test.ts` (indexing cases), `packages/knowledge/rag/src/__tests__/package.test.ts` (`rag_search` and status-note cases)
      - `scripts/compat-baseline/arnilo__prism-knowledge.txt` (additive `skippedFiles`)
      - `packages/knowledge/rag/README.md`, `CHANGELOG.md`
    - References:
      - `stores-knowledge SK-6`; probe `rag-probe.ts` part a
  - Test Cases to Write:
    - `compressed_pdf_is_skipped_and_the_rest_indexed`, `oversized_file_is_skipped`, `non_utf8_text_is_skipped` (the probe, table-driven): 5 indexed, `skippedFiles: 1`, `onSkip` reason names the file. Fails while the loop has no per-file catch.
    - `embedder_failure_still_fails_the_index`: an embedder that throws on the second file makes `indexSources` reject.
    - `abort_still_stops_the_index`.
    - `rag_search_works_with_one_bad_file` (package level, mock provider): the tool answers; status notes show one skip.
    - `skip_notes_are_capped`: 40 bad files → 16 notes plus one summary.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — indexing no longer fails on one bad document; a result field
    - Docs pages to create/edit:
      - `packages/knowledge/rag/README.md`: "Cost, security, and failure behavior" (which errors skip a file, which fail the index, the note cap)
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun run --filter @arnilo/prism-extensions test`
- `bun run --filter @arnilo/prism-knowledge test`
- `bun run --filter @arnilo/prism-agent test`
- `bun test --timeout=0 src/__tests__/conformance-helpers.test.ts`
- Postgres leg: `podman run -d --rm --name prism-pg -e POSTGRES_PASSWORD=prism -p 5432:5432 docker.io/library/postgres:17`, `export PRISM_TEST_POSTGRES_URL=postgres://postgres:prism@localhost:5432/postgres`, `env -u CLAUDECODE bun run test:postgres`
- `bun scripts/limits-inventory.mjs`
- `bun scripts/host-builder-index.mjs --check`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `env -u CLAUDECODE bun run test`
- `bun scripts/release.mjs gate`

**Results (run 2026-12-07/08, after Task 8, tree holds other plans' uncommitted work).** `build:core`, `typecheck`, `--filter @arnilo/prism-knowledge test`, `conformance-helpers.test.ts` 26/26, `host-builder-index --check` fresh, `docs.test.ts` 69/69: green. Postgres leg (podman `prism-pg`, host network, `env -u CLAUDECODE`): extensions 84/0, hosts 2/0, phase 7/22 conformance 5/0. `env -u CLAUDECODE bun run test`: 4 of 9 stages red — performance budget (root tarball, export counts, non-null budgets in `memory/system`, `memory/core`, `tools/coding`, `providers`, `src`), timing benchmarks, gate suites (limits inventory 48 findings and stale `limits.md` from other work, `live-testing.md` matrix, `biome lint .` on `guardrail-packs/src/detectors/secrets.ts`, host-builder tarball budget, dead-export table, package-truth evidence, `host_builder_eval_criteria_preregistered` with `skill` and `indexes` hashes moved by other work), workspace suites. Two reds were this plan's: (1) Task 8's tests added two non-null assertions (`rag/src` 53 vs 51); replaced with `?? ""`, and `rag/src` is back under its count. (2) The workspace stage's only failure was Task 3's `concurrent_first_open_does_not_lock` (10 of 32 opens locked at the WAL pragma); fixed with the retry Task 3's acceptance allowed (see Task 3's amendment), 3 of 3 runs green after. No other failure names a file this plan changed. `release.mjs gate`: no compat finding; red only on `ranges` and budgets (plan 252). `bun run --filter @arnilo/prism-extensions test` and `--filter @arnilo/prism-agent test` ran inside `bun run test`'s workspace stage: every workspace was green except the Task 3 test above.

## Compromises Made

- **Postgres first-entry race (Task 1).** Two writers appending the first entries of the same new session id at the same moment under different stamps can leave an owner column set where the entry rule says `NULL`, because the second statement's snapshot does not see the first entry. Accepted and documented in the Postgres README: kernel session ids are random and one kernel session writes a session at a time, so the race needs a caller that already holds the id.
- **Owner backup table stays (Task 2).** Migration 015 keeps `prism_session_owner_backup` so the published rollback is exact. Operators drop it by hand once they will not roll back (both store READMEs say when); no later migration drops it.
- **JSONL `searchSessions` still parses the directory (Task 7).** Only `append` and the reads go through the `(size, mtimeMs)` cache; `searchSessions` uses `readParsed` on every file, the documented no-index behavior.
- **RAG load errors are generic (Task 8).** Any non-RAG error from a loader (an `fs` code, a `web.fetch` failure) is reported as `source could not be read`, with no error code, so a host cannot tell a permission error from a missing file from the note alone. The note never carries the absolute path.
- **Hand-edited generated files (Tasks 1–8).** The compat baselines, `scripts/limits-inventory.json` and `docs/limits.md` were patched by hand for this plan's rows, because `--update-baseline`, `limits-inventory --update` and `--emit-docs` would also rewrite other plans' uncommitted rows. The inventory still reports 48 findings from other work in the tree.

## Further Actions

- **Regenerate the limits inventory and baselines once the tree settles** (P2): run `bun scripts/limits-inventory.mjs --update` / `--emit-docs` and `bun scripts/release.mjs gate --update-baseline` after the in-flight Phase 20 plans commit, and check that the hand-edited rows survive unchanged. Owner: plan 252 (release).
- **SK-19, owned Postgres pool not closed when migrations throw** (P2): stays with plan 261, as recorded in Task 5. The `error` listener is attached before migrations, so a pool leaked that way no longer crashes the process.
- **SK-8, JSONL idempotency key-file write order** (P2): stays with plan 261, as recorded in Task 7.
- **SK-P5, serial RAG indexing and the dropped indexing promise** (P3): stays with plan 261; background indexing with plan 274. Task 8 does not change when indexing runs.
- **Skip reason codes for RAG** (P3): give `onSkip` a structured reason (`code`: `parse`, `limit`, `read`, `fetch`) next to the text, so a host can count compressed PDFs or permission errors without matching messages. Not needed for the fix; additive.
