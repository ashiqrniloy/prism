# Phase 21 Part I — stores and knowledge: bounded ledger pages, atomic quotas, retention that does not starve, RAG deletes and filters, and a store dialect

## Objectives

- Fix the remaining store defects of the 2026-12-05 review: the JSONL idempotency key written before the entry (`packages/extensions/store-jsonl/src/jsonl-store.ts:323-328`), lease and checkpoint table setup that caches a rejected promise (`packages/extensions/store-postgres/src/leases.ts:21-32`, `checkpoints.ts:34-47`), tenant quota updates that lose increments (`store-postgres/src/lifecycle.ts:228-252`, `store-sqlite/src/lifecycle.ts:239-265`), retention discovery that starves behind held sessions (`store-postgres/src/lifecycle.ts:256-271`), ledger pages with no validated or capped limit (`store-sqlite/src/persistence.ts:1600-1621`), Postgres event retention options that nothing enforces (`store-postgres/src/event-source.ts:682-683`), query APIs over tables nothing writes (`src/contracts-core/persistence.ts:420, 426`), NUL characters that fail a Postgres append (`packages/extensions/store-codecs/src/search.ts:11-22`), and an owned pool left open when the first migration throws (`store-postgres/src/persistence.ts:157-188`).
- Fix the remaining RAG defects: deleted files stay retrievable (`packages/knowledge/rag/src/index-sources.ts:44-108`), the chunker degenerates when overlap exceeds half the window (`rag/src/chunk.ts:92, 97-105`), the metadata filter runs after the candidate cut (`rag/src/retrieve.ts:217`), and byte caps are checked after the whole body is in memory (`rag/src/connectors/google-drive.ts:274-276, 303-306`; `rag/src/index-sources.ts:194-200`).
- Remove the measured costs: JSONL `get(id)` scans every session file (`jsonl-store.ts:385-391`), Postgres ledger writes take six or seven round trips per event (`event-source.ts:88-203`), scoped search does a leaf query per hit (`store-postgres/src/persistence.ts:1661-1664`), and RAG indexing is serial, restarts from zero and is aborted by the first caller's signal (`rag/src/index.ts:104-129`).
- Replace the two parallel 1,000-line SQL store bodies with a small dialect object and shared query builders in `@arnilo/prism-extensions/store-codecs` (REPORT §6.1 "Store dialect object"), and split each store into session, ledger, evaluation/feedback and query modules.

## Expected Outcome

- A JSONL append that fails leaves no idempotency key behind, so its retry writes the entry. `get(id)` answers from an id index for every session this store instance has read or written, and the parse cache holds a bounded number of sessions.
- Every SQL ledger query rejects a limit that is not an integer from 1 to the store's `maxPageSize` (default 500).
- `prism_leases` and `prism_checkpoints` are created by numbered migration 015 under the migration lock, and a failed standalone table setup is retried on the next call. One quota row exists per owner and resource kind, and `consumeTenantQuota` is one conditional `UPDATE`.
- `queryBranches` and `queryAgentDefinitions` leave the kernel's `ProductionPersistenceStore` and both stores; their never-written tables are dropped by migration 017 (with a rollback statement).
- Retention discovery skips held sessions in SQL, orders by last activity, pages with a keyset cursor, and refuses policy fields it does not enforce.
- `createPostgresPersistence(...).events.sweep()` enforces `maxRetentionAgeMs` and `maxRetainedEventsPerRun` for every event row, and the subscriber's 100,000-id `seen` set is gone.
- A message with a NUL character appends on Postgres; a failed first open closes the pool it created.
- Postgres writes one statement per ledger event and per run, tool-call and usage row; search hits get their leaf ids from one query per page.
- A re-index purges sources whose files are gone, skips unchanged files by content hash, indexes up to four files at once, survives the first caller's abort, and `rag:reindex` replaces the cached index promise. Chunking advances by at least `size - overlap`; filtered retrieval over-fetches until `topK` hits survive; byte caps are checked before a body is read.
- `createSqlitePersistence` and `createPostgresPersistence` are thin compositions of shared modules over a `StoreDialect`; `persistence.ts` in each store drops below 400 lines; parity tests prove both stores still answer every query identically.

This plan implements roadmap **Phase 21 Part I** (entry written by plan 253 Task 2; Phase 21 is not in `roadmap.md` until that task lands). Released after 0.15.0; no version bump or publish. It removes two members and four exported types from a kernel contract (`ProductionPersistenceStore.queryBranches`, `queryAgentDefinitions`, `BranchRecord`, `BranchQuery`, `AgentDefinitionRecord`, `AgentDefinitionQuery`) and adds a public library export to `@arnilo/prism-extensions/store-codecs`, so **Task 1 is the phase review**. It runs after plans 241 (Task 8: one scoped, hold-checked delete per store), 246 (owner columns and migration 014, keyed NOTIFY wakes, the JSONL parse cache, RAG per-file skips) and 254 (ownership end to end, the two-principal conformance leg), and keeps their tests green; it changes the same functions. Findings placed elsewhere: `stores-knowledge SK-S3` (wiki source paths) is plan 253's; `stores-knowledge SK-S5` (RAG ownership) is plan 254's; `verifyMigrationIdempotency` (area simplification item, also REPORT §6.2) is plan 267's, which names it; legal-hold and retention policy storage, archive-before-delete and RAG background indexing with connectors are plans 272 and 274. Backlog: "Append-only JSONL `appendMany` for an existing session" (`plans/backlog.md:1735`, P3) is **not planned** here: an `appendFile` of a batch can leave part of the batch on disk after a crash, and plan 246 Task 6 then repairs only the torn last line, so the earlier complete lines of a half-written batch would survive, which breaks `appendMany`'s all-or-nothing rule; the entry stays open. "RAG indexes lazily, not in the background" (`plans/backlog.md:506`) stays with plan 274. Postgres findings are read, not run, in the review (except `SK-3`); every Postgres task has a live leg on the repo's path: `podman run -d --rm --name prism-pg -e POSTGRES_PASSWORD=prism -p 5432:5432 docker.io/library/postgres:17`, `export PRISM_TEST_POSTGRES_URL=postgres://postgres:prism@localhost:5432/postgres`, `env -u CLAUDECODE bun run test:postgres`. The probes lived in a git-ignored folder (`code-reviews/2026-12-05-non-memory/probes/stores-knowledge/`), so each task restates its scenario.

Cost knobs: Task 8's `events.sweep()` deletes rows only when the host calls it (one bounded `DELETE` per batch); Task 11's indexing concurrency (`indexConcurrency`, default 4) trades embedder request rate for indexing time; Task 13's filtered over-fetch adds at most three extra store queries per filtered retrieval. Each is stated in its README.

## Tasks

- [x] Task 1: Phase review (read-only)
  - **Notes (executed 2026-12-15).** Reviewed the working tree after plans 241 Task 8, 246 Tasks 1–8 and 254 Tasks 9 and 12, the Part I roadmap entry, the stores and knowledge review, and the cited migration, test and limit docs. The findings below amend the affected task criteria. The review supports the Task 5 removal subject to its existing owner decision and the migration safeguards below.
    - **(a) Dead query members.** All six requested `graft callers --depth all` traces returned no incoming edges. An exact-name sweep across `src/`, `packages/`, `apps/`, `scripts/`, `examples/`, and the live docs found no invocation of either method. Declarations and exports are at `src/contracts-core/persistence.ts:61–71,244–253,318–323,377–383,420–426`, `src/contracts-core.ts:13` and `src/index.ts:65`. Adapter implementations and mapper consumers are at `packages/extensions/store-sqlite/src/persistence.ts:9–14,93–95,955–973,1145–1157,1584–1589` and `packages/extensions/store-postgres/src/persistence.ts:3–9,107–109,959–977,1158–1179,1823–1828`. The public `SessionRowMappers` type and its implementation use both record types at `packages/extensions/store-codecs/src/index.ts:2–4,144–145,371–397`. Fixture implementations and type assertions are at `src/__tests__/persistence-contracts.types.test.ts:3–7,43–46,70–73,153–165,330–332,345–347`. Both `examples/external-app-db-backed.ts:166,202` and `packages/hosts/host-builder/data/examples/external-app-db-backed.ts:166,202` supply empty implementations. Generated references are at `scripts/compat-baseline/arnilo__prism.txt:10–11,50–53,361`, `scripts/compat-baseline/arnilo__prism-extensions.txt:916` and `packages/hosts/host-builder/data/api.json:25–26,65–68,376,3092`. Task 5 assumed the listed contract, adapters and fixtures covered the live references. The sweep also found prose at `src/contracts-core/session.ts:624` and `docs/migration.md:644`. Task 5 removes those stale references, both mapper methods and their exported interface members, and regenerates both baselines and the host-builder index.
    - **(b) Never-written tables.** The exact table-name sweep found zero `INSERT` or `UPDATE` statements for `prism_branches`, `prism_agent_definitions`, `prism_tenants`, `prism_accounts` and `prism_users` in `src/`, `packages/`, `apps/`, `scripts/` or `examples/`. The sole FK into the set is `prism_accounts.tenant_id → prism_tenants.id`; both are unwritten. `prism_branches.session_id` points out to the written sessions table. The session and ledger branch/definition IDs are ordinary columns and remain part of their existing records and filters. See `packages/extensions/store-sqlite/src/ddl.ts:2–68`, `packages/extensions/store-postgres/src/ddl.ts:4–76` and `packages/extensions/store-codecs/src/persistence-schema.ts:180–263,301–313`. The two branch indexes and `prism_agent_definitions_name_version_idx` are in the schema model at `persistence-schema.ts:575–576,714–719` and in the adapters' `ADAPTER_INDEX_NAMES` at `store-sqlite/src/ddl.ts:486–527` and `store-postgres/src/ddl.ts:500–542` (both under `packages/extensions/`). The five tables are in the corresponding `ADAPTER_TABLE_NAMES` at lines 463–469 and 438–444. The live branch queries are in (a). The only runtime mutations are branch deletes in the shared, hold-checked helpers at `packages/extensions/store-sqlite/src/session-delete.ts:75–89` and `packages/extensions/store-postgres/src/session-delete.ts:42–69`. Both ordinary deletion and retention use those helpers. Also update the SQLite deletion assertion at `packages/extensions/store-sqlite/src/__tests__/sqlite-persistence.test.ts:1584` and retain the Postgres historical step-001 assertion at `packages/extensions/store-postgres/src/__tests__/postgres-persistence.test.ts:90`.
    - **Task 5 migration and least privilege.** Task 5 assumed a new drop step and live-model edits could leave earlier checksums unchanged. Step 001 hashes an ordered projection of the current tables and indexes, including all five tables, their FK definitions and three indexes (`packages/extensions/store-codecs/src/persistence-schema.ts:753–815,870–881`). Task 5 preserves the historical 001 projection and both adapters' historical 001 DDL, removes the entries from the live model and adapter catalogs, and pins the pre-drop checksums for steps 001–016. The existing pin at `packages/extensions/store-codecs/src/__tests__/persistence-schema.test.ts:217–239` shows the technique. Lock the five tables against concurrent writes on Postgres before checking emptiness (SQLite already holds the immediate write transaction). Check all five before the first drop, drop accounts before tenants, and avoid cascading into host-owned objects. Test fresh install, upgrade, non-empty refusal and rollback on both adapters. `packages/extensions/store-codecs/src/persistence-schema.ts:915–916` gives generic role guidance. `docs/host-security.md:189` covers the separate work/router state grants and names none of the five tables or six removed symbols. Task 5 assumed a named least-privilege list existed. The guide contains no such references, so the correction belongs in the migration guide and adapter READMEs.
    - **(c) Migration state.** Task 4 assumed schema 14 and Task 5 assumed the next steps were 015 and 016. Plan 241 owns `014_legal_hold_resource_index`, plan 246 Task 2 shipped `015_session_owner_columns`, and `PERSISTENCE_SCHEMA_VERSION` is 15 (`packages/extensions/store-codecs/src/persistence-schema.ts:11,903–913`). Task 4 becomes `016_store_services` (15 → 16, rollback to 15). Task 5 becomes `017_drop_unwritten_tables` (16 → 17, rollback to 16). Apply those numbers to the DDL/rollback exports, docs, tests and expected outcomes. Task 10 must preserve steps 001–017 and use 018 if it needs a migration. Both runners dispatch on step name, reject an unknown step and record its checksum inside the transaction. SQLite uses `.immediate()` (`packages/extensions/store-sqlite/src/migrations.ts:65–114`), while Postgres uses a schema-specific advisory transaction lock (`packages/extensions/store-postgres/src/migrations.ts:32–81`). Task 4 moves SQLite's existing in-lock auxiliary initialization into 016 and shares the table setup with standalone stores. SQLite already implements conditional column DDL in TypeScript via `PRAGMA table_info` followed by a guarded `ALTER TABLE` (`packages/extensions/store-sqlite/src/migrations.ts:126–173`, `packages/extensions/store-sqlite/src/checkpoints.ts:32–64`). Keep that guard for old checkpoint tables with an index and no `fencing_token`. Test existing service rows and the plan 246 concurrent-first-open path, and pin checksums 001–015.
    - **(d) Quota duplicates.** Both adapters' plain `UNIQUE` permits duplicate logical rows when any owner column is NULL (`packages/extensions/store-codecs/src/persistence-schema.ts:169–173,484–494`, `packages/extensions/store-sqlite/src/ddl.ts:448–460`, `packages/extensions/store-postgres/src/ddl.ts:375–390`). The read-then-insert path permits that race. Task 4 assumed null-safe equality matched the proposed index key. Both adapters already use `COALESCE(owner_id,'')` per owner component for set/get/consume, and the guard accepts an empty component alongside a populated component (`packages/extensions/store-sqlite/src/lifecycle.ts:149–228`, `packages/extensions/store-postgres/src/lifecycle.ts:164–232`, `packages/extensions/store-codecs/src/ownership.ts:20–39`). Task 4 uses the same coalesced key for deduplication, the conflict target, all quota predicates and the refusal lookup. Add a NULL/empty alias regression. The model and shape matcher represent index columns by name (`packages/extensions/store-codecs/src/persistence-schema.ts:68–76,1146–1158`), so keep the expression index adapter-local and check its definition in adapter tests. The table has `updated_at` and no creation time. Choose the survivor deterministically by earliest `updated_at` then ID, and choose the latest limit with a deterministic tie break. Task 4 assumed backing up only deleted rows would restore the original counters. The merge also changes the survivor, so back up every original row in the merged group and verify rollback restores the original rows and counters before serving quota writes on the upgraded schema.
    - **(e) Store-codecs and adapter split.** `packages/extensions/store-codecs/src/index.ts:14–154,441–460` exports timestamp normalization, the redaction/row interfaces and mapper factory, plus branch-tail, checkpoint, cursor, feedback and conformance, lease, lifecycle, ownership, schema, query semantics, run-feedback, search, utilities, evaluation and its conformance helpers. Task 15 adds `StoreDialect`, `sqliteDialect`, `postgresDialect` and the bound-SQL builders. The existing parity suite is codec-level. It checks ownership binding order, entry/run/event/tool/usage round trips including INTEGER/BOOLEAN redaction, and shared lease/checkpoint validation (`packages/extensions/store-codecs/src/__tests__/parity.test.ts:173–244`). Task 15 adds actual SQLite and live Postgres query and pagination parity over fixtures. Task 16 assumed the older factory spans and inline deletion. The current SQLite factory is `packages/extensions/store-sqlite/src/persistence.ts:152–1191` (evaluations/experiments/feedback 303–560, branch reads 562 onward, session methods 681–795 and 876–954, ledger writes 797–875, remaining queries 955–1181). The Postgres factory is `packages/extensions/store-postgres/src/persistence.ts:193–1224` (evaluations/experiments/feedback 255–503, branch reads 505 onward, session methods 584–732 and 843–958, ledger writes 734–842, remaining queries 959–1212). Task 16 moves those groups with their file-level helpers, composing the existing session-delete modules and Postgres event source. The optional branch scope parameter builds SQL ownership predicates today (`store-sqlite/src/persistence.ts:562–578`, `store-postgres/src/persistence.ts:505–525`). The only observed entry points assign the function to the one-argument `readBranchPath` contract. Preserve the scoped `queryEntries` branch path and two-principal conformance through the split.
    - **(f) RAG stores.** Both `createMemoryVectorStore` and `createPostgresVectorStore` implement optional `VectorStore.listByThread` (`packages/memory/core/src/types.ts:341`, `packages/memory/core/src/vector-memory.ts:328–347`, `packages/memory/core/src/postgres/index.ts:799–829`). Both page by cursor in the exact tenant/resource/thread; RAG uses `threadId = corpusId` and checks returned scope and source metadata (`packages/knowledge/rag/src/sources.ts:232–249`). `replaceSource` validates and normalizes the digest, reads existing rows and skips embedding and vector writes if there is at least one row and every `metadata._rag.contentHash` matches, unless `skipIfUnchanged: false`. Otherwise it can reuse same-embedder chunk embeddings and stamps the digest on indexed rows (`packages/knowledge/rag/src/sources.ts:27–95`, `packages/knowledge/rag/src/indexing.ts:104–113`). The skip can still update ingestion status. Task 11 assumed a corpus-wide unseen-ID sweep would identify the package's deleted files. `listByThread` returns all corpus records, and the file walker derives IDs relative to each root and currently reports an empty match as a skip (`packages/knowledge/rag/src/index-sources.ts:145–215`). Task 11 must prove a source belongs to the configured index before deleting it, preserve unclaimed and skipped-source records, reject or disambiguate colliding local IDs, and count a successful empty directory enumeration as authoritative so the last deleted file is purged. Keep the fallback for stores without `listByThread`. Test skipped roots/files, an emptied directory and unrelated same-corpus records. Task 11 assumed whole-document writes could run concurrently. Memory transactions copy and replace whole maps on commit (`packages/memory/core/src/vector-memory.ts:635–669`). Parallelize document work while serializing commits on the shared memory store and verify that all indexed documents survive. Compute the digest from the existing bounded load, and use the forced replacement path when rebuilding with a different embedder, since the matching-digest fast path precedes the embedder check.
    - **(g) JSONL `get`.** The sole kernel `SessionStore.get` call is expired-snapshot revalidation at `src/agent-session/session/append.ts:282–325`. A nonempty cached tip came from a store snapshot (including resumed open) or a successful append (`src/agent-session/create-agent.ts:219–227`, `src/agent-session/session.ts:347–361`, `src/agent-session/session/append.ts:170–199,299–303`). JSONL has no `readBranchPath`, so the snapshot falls back to `list` on that same store instance (`src/session-stores.ts:142–149`, `packages/extensions/store-jsonl/src/jsonl-store.ts:485–494`). The session has therefore been read or written before the kernel calls `get`, but it can have been evicted in the meantime. Task 2 assumed one-file revalidation for every cached snapshot. Task 2 limits that guarantee to a resident and valid ID-index entry and retains the full lookup for cold, evicted and stale hits. `appendMany` currently invalidates its cache after rename (`jsonl-store.ts:452–481`); refresh the cache and ID index after the successful rename, and couple ID removal to session cache invalidation. Keep the failed-write regression at `jsonl-store.ts:427–446`.
    - **Other task corrections.** Task 3 assumed its list covered all production query methods. Both adapters also have `queryAgentDefinitions` until Task 5, while the separate kernel `listSessions` entry point already uses `queryLimits` (`packages/extensions/store-sqlite/src/persistence.ts:781–782,1145–1157`, `packages/extensions/store-postgres/src/persistence.ts:919–920,1158–1179`). Task 3 includes every extant ledger `query*` method and preserves the separate session-list contract. Task 6 retains the plan 241 hold check at deletion time as well as adding the discovery anti-join (`packages/extensions/store-sqlite/src/lifecycle.ts:104–125,233–247`, `packages/extensions/store-postgres/src/lifecycle.ts:119–142,237–250`). Task 10 assumed the SQLite FTS deletion loop lived in persistence. It lives in `packages/extensions/store-sqlite/src/session-delete.ts:75–89`; include that helper in the change. Task 12 assumed clamping the next start alone preserves coverage. `preferredEnd` can end near half a window (`packages/knowledge/rag/src/chunk.ts:91–105`), so the clamp can skip content at low overlap. Task 12 also sets the minimum preferred end to cover the next start and tests a separator near the midpoint at low overlap. Task 14 assumed the hardened resource loader already supported bounded filesystem reads. It delegates IO to a host resolver and validates the returned bytes (`packages/knowledge/rag/src/loaders.ts:18–33`). Task 14 supplies the bounded file reader at that boundary and passes the effective limit to the hardened web loader even when the caller omits a limit (`loaders.ts:36–72`).
    - **Verification.** `bun run typecheck` passed. Seven focused files passed 130 tests covering the persistence contracts, migration model and checksum pins, codec parity, SQLite migration 015 and lifecycle, JSONL conformance and RAG. The live Postgres leg and migration execution against a host database remain checks for the implementation tasks.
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

- [x] Task 2: JSONL: the idempotency key is recorded after the write, and `get(id)` does not scan the directory for a resident ID
  - **Notes (executed 2026-12-15).** Single appends record the key after the append and size check. The shared least-recently-used parse cache indexes entry IDs from full reads and successful writes, including batch renames. Deletion, eviction, and stale reads invalidate the corresponding index entries. Cold, evicted, and stale lookups retain directory discovery. Cached writes use parsed JSON so reads agree with a reopen. The package and factory accept a positive safe integer for `maxCachedSessions`, default 64. The README documents the key-file crash window and directory-wide unique IDs for `get(id)`.
  - **Verification.** `bun run typecheck` and 132 tests across the JSONL, kernel session-store, session-limits and conformance-helper suites passed. Tests exercised `EACCES` and retry, durable deduplication, indexed single and batch lookup, stale lookup recovery, 64-of-70 eviction, deletion, and host config conformance. The JSONL inventory check passed and the generated limits page matches the inventory. The repository-wide inventory still reports 52 unrelated findings.
  - **Compatibility baseline.** Both `./store-jsonl JsonlSessionStoreOptions` and `./store-jsonl JsonlStoreConfig` gained `readonly maxCachedSessions?: number`. The release gate stopped at its evidence check because Anthropic and Bedrock coverage artifacts and `PRISM_TEST_POSTGRES_URL` were missing. The same declaration emitter and compatibility classifier verified both changes as additive and regenerated those two baseline rows.
  - Acceptance Criteria:
    - Functional:
      - Scenario (probe `jsonl-probe.ts` part 2): append `b1`, make `s1.jsonl` read-only (`chmod 0444`), append `b2` with `{ expectedParentId: "b1", tip: true, idempotencyKey: "run-1" }` → `EACCES`; restore the mode and retry the same call → today `SessionAppendConflictError` with `idempotencyDuplicate: true`, and `b2` is never written. After: the retry writes `b2`.
      - `append` adds the key to `idempotencySeen` and persists the key file only after `appendFile` returned and the size check passed (`jsonl-store.ts:323-336`). A crash between the entry write and the key write leaves the entry without a durable key; a retry then fails the duplicate-id check (`:320-322`) or the tip check, as an exact retry already does in the same process, and the README says so.
      - `get(id)` first looks in an in-memory `id → sessionId` index filled from every parse (`readEntries`, `readParsed`) and every successful `append`/`appendMany` of this instance; on a hit it reads that one session through the cache. On a miss it scans as today and fills the index as it reads. Scenario (probe `jsonl-probe.ts` part 4): one `get("g299")` in a 300-session directory read 300 files (116 ms), and each later call still stat'ed 300 files; after, a `get` of an id this instance appended reads at most one file.
      - The parse cache (`jsonl-store.ts:133`) holds at most `maxCachedSessions` sessions (new option, default 64), least recently used first out; the id index drops a session's ids when its cache entry is evicted or the session is deleted. `deleteSession` clears both.
    - Performance: A kernel snapshot revalidation (`src/agent-session/session/append.ts:316`) checks at most one session file when its ID has a valid resident index entry. Memory is bounded by `maxCachedSessions` parsed sessions plus their id index.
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

- [x] Task 3: SQL ledger query pages validate and cap their limit
  - **Notes (executed 2026-12-15).** Added `storePageLimit(limit?, maxPageSize = DEFAULT_MAX_STORE_PAGE_SIZE)` in `packages/extensions/store-codecs/src/lifecycle.ts` (re-exported from `store-codecs/src/index.ts`): `undefined` resolves to `Math.min(100, maxPageSize)`, any invalid `maxPageSize` (`< 1`, non-safe-integer, or `>= Number.MAX_SAFE_INTEGER`) throws `RangeError("maxPageSize must be a positive safe integer")`, and any `limit` outside `1..maxPageSize` throws `RangeError("limit must be an integer from 1 to <maxPageSize>")`. Wired `storePageLimit` into `queryTable` and `queryEntries` in both `store-sqlite` and `store-postgres`, validated `options.maxPageSize` at persistence creation, and routed every extant ledger `query*` method (`queryRuns`, `queryEvents`, `queryToolCalls`, `queryUsage`, `queryEntries`, `querySessions`, `queryBranches`, `queryAgentDefinitions`, `queryRetentionPolicies`, `queryMigrations`) through the host `maxPageSize` while preserving `listSessions`/`searchSessions` (`queryLimits`), `feedback.query` (`runFeedbackPageLimit`), and `evaluations.query`/`experiments.query` (`EvaluationStoreError`, `1..1000`). Updated `assertPersistenceBranchQueryConforms` in `packages/extensions/store-codecs/src/persistence-schema.ts` from the old `/positive safe integer/` regex to match `RangeError: limit must be an integer from 1 to <maxPageSize>`, and updated `types.ts` JSDoc, both adapter READMEs, and `CHANGELOG.md`.
  - **Findings for later tasks.** Task 15/16's shared query builder should keep `storePageLimit(query.limit, maxPageSize)` in the shared `queryTable` path and keep the `1000` ceiling parameter for evaluation/experiment queries (which validate with `EvaluationStoreError` before delegating to `queryTable`).
  - **Compatibility baseline.** Added one additive row to `scripts/compat-baseline/arnilo__prism-extensions.txt` verified via `runGates` (`compat (additive): @arnilo/prism-extensions added: ./store-codecs#storePageLimit`; `release.mjs gate` still stops at evidence checks for Anthropic/Bedrock coverage artifacts):
    ```diff
    +./store-codecs storePageLimit	function storePageLimit(limit?: number, maxPageSize?: number): number
    ```
  - **Verification.** `bun run typecheck` passed across all workspaces and `examples`. Unit suites (`store-codecs`, `store-sqlite`, `store-postgres`) passed 128 tests (0 fail), including `paging.test.ts` and the four SQLite ledger-limit tests. Live Postgres (`PRISM_TEST_POSTGRES_URL=postgres://postgres:prism@localhost:5432/postgres env -u CLAUDECODE bun run test:postgres`) passed 88 `@arnilo/prism-extensions` tests (including the four Postgres ledger-limit twins), 2 `@arnilo/prism-hosts` tests, and 5 phase 7/22 conformance tests. `bun test scripts/release-gate.test.mjs` passed 38 tests.
  - Acceptance Criteria:
    - Functional:
      - `queryRuns`, `queryEvents`, `queryToolCalls`, `queryUsage`, `queryEntries`, `querySessions`, `queryBranches`, `queryAgentDefinitions`, `queryRetentionPolicies` and `queryMigrations` on SQLite and Postgres resolve `limit` through one helper `storePageLimit(limit, maxPageSize)` in `store-codecs`: `undefined` → 100 (today's `DEFAULT_QUERY_LIMIT`, capped at `maxPageSize`); a value that is not a safe integer from 1 to `maxPageSize` throws `RangeError("limit must be an integer from 1 to <maxPageSize>")`, the error `queryEntries` already throws for non-positive values (`store-sqlite/src/persistence.ts:959-961`).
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
      - `packages/extensions/store-codecs/src/lifecycle.ts` (re-exported by `store-codecs/src/index.ts`), `packages/extensions/store-codecs/src/persistence-schema.ts`
      - `packages/extensions/store-sqlite/src/persistence.ts`, `packages/extensions/store-sqlite/src/types.ts`, `packages/extensions/store-postgres/src/persistence.ts`, `packages/extensions/store-postgres/src/types.ts`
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

- [x] Task 4: Migration 016: lease and checkpoint tables under the migration lock, and one quota row per owner with an atomic consume
  - **Notes (executed 2026-12-15).** Applied Task 1 (c) and (d) amendments (`016_store_services`, `PERSISTENCE_SCHEMA_VERSION` 15 → 16, coalesced-owner key everywhere, adapter-local expression index, full-group quota backup).
    - **Schema model & migration 016.** Bumped `PERSISTENCE_SCHEMA_VERSION` to `16` in `packages/extensions/store-codecs/src/persistence-schema.ts`, added `prism_leases` and `prism_checkpoints` (plus `prism_leases_expiry_idx` and `prism_checkpoints_list_idx`) to `PersistenceTableName` and `createPersistenceSchemaModel()`, excluded them from step `001_init`'s content filter so shipped checksums 1–15 stay bit-identical (pinned in `persistence-schema.test.ts`), extended Postgres `compatibleColumnType` to accept `JSONB` for `"json"` and `TIMESTAMP WITH TIME ZONE` for `"timestamp"` so existing service table shapes pass `assertPersistenceSchemaShape` without altering column types, and added step `016_store_services`.
    - **Shared service DDL & retryable setup.** Moved SQLite's `prism_leases`/`prism_checkpoints` DDL into `store-sqlite/src/ddl.ts` (keeping the `PRAGMA table_info` + guarded `ALTER TABLE prism_checkpoints ADD COLUMN fencing_token INTEGER` for legacy checkpoint tables) and Postgres's into `buildPostgresLeasesDdl` / `buildPostgresCheckpointsDdl` in `store-postgres/src/ddl.ts`. Removed SQLite's post-loop `ensureAuxiliaryTables` in favor of step `016_store_services` under `BEGIN IMMEDIATE`; Postgres applies `buildMigration016Ddl(schema)` under its schema advisory lock. Persistence-owned stores (`createSqlitePersistence` / `createPostgresPersistence`) now construct `create*LeaseStoreOnMigratedDb` and `create*CheckpointStoreOnMigratedDb`, skipping DDL setup. Standalone `createPostgresLeaseStore` and `createPostgresCheckpointStore` clear their cached `ready` promise on rejection (guarded by `ready === pending`) so the next call retries.
    - **Quota deduplication, rollback, and atomic consume/set.** Step `016_store_services` reads `prism_tenant_quotas` once per dialect (single scan in TypeScript inside SQLite's `BEGIN IMMEDIATE`; single writable CTE with deterministic `COLLATE "C"` ordering in Postgres), backs up every original row of every duplicate `(COALESCE(tenant_id,''), COALESCE(account_id,''), COALESCE(user_id,''), resource_kind)` group into `prism_tenant_quota_backup`, merges each group into its oldest row (`updated_at ASC, id ASC`) with `MAX(used_count)` and latest (`updated_at DESC, id DESC`) `limit_count` and `updated_at`, deletes non-survivors, and creates the adapter-local unique index `prism_tenant_quotas_owner_kind_uidx`. Exported `ROLLBACK_016_STORE_SERVICES` (SQLite) and `buildRollback016Ddl(schema)` (Postgres) and retargeted `scripts/drill-migration-rollback.mjs` to `016_store_services`. Rewrote `consumeTenantQuota` on both dialects to one conditional `UPDATE … RETURNING` (one round trip on success; one `SELECT` on 0 rows to distinguish `ERR_PRISM_LIFECYCLE_QUOTA` vs `ERR_PRISM_LIFECYCLE_QUOTA_EXHAUSTED`, using `bigint` arithmetic on Postgres and `limit_count - delta` on SQLite to avoid overflow) and `setTenantQuota` to one `INSERT … ON CONFLICT` upsert on the coalesced index (0 rows → `"quota already exceeded"`).
    - **Findings for later tasks.** Task 5 (`017_drop_unwritten_tables`, schema 16 → 17) must preserve steps 1–16 checksums (step 16 checksum `466ed59ca44d551b2660829dd98d7c71d4dafc92802d8242a06bd8047ce7bfd8`) and retarget `scripts/drill-migration-rollback.mjs` to `017_drop_unwritten_tables`.
    - **Compatibility baseline & host-builder index.** Regenerated `packages/hosts/host-builder/data/api.json` (`bun scripts/host-builder-index.mjs`) and `scripts/compat-baseline/arnilo__prism-extensions.txt` via `runGates` (`release.mjs gate` still stops at evidence checks for missing Anthropic/Bedrock coverage artifacts):
      ```diff
      +./store-postgres buildRollback016Ddl	function buildRollback016Ddl(schema: string): string
      +./store-sqlite ROLLBACK_016_STORE_SERVICES	const ROLLBACK_016_STORE_SERVICES = ...
      ~./store-codecs PERSISTENCE_SCHEMA_VERSION	15 -> 16
      ~./store-codecs PersistenceTableName	+ "prism_leases" | "prism_checkpoints"
      ~./store-postgres ADAPTER_TABLE_NAMES	+ "prism_leases", "prism_checkpoints"
      ~./store-postgres ADAPTER_INDEX_NAMES	+ "prism_leases_expiry_idx", "prism_checkpoints_list_idx"
      ~./store-sqlite ADAPTER_TABLE_NAMES	+ "prism_leases", "prism_checkpoints"
      ~./store-sqlite ADAPTER_INDEX_NAMES	+ "prism_leases_expiry_idx", "prism_checkpoints_list_idx"
      ```
    - **Verification.** `bun run typecheck` passed across all workspaces and `examples`. Unit suites (`store-codecs`, `store-sqlite`, `store-postgres` offline including `leases.test.ts` and `migration-016.test.ts`, and `scripts/release-gate.test.mjs`) passed 164 tests (0 fail). Live Postgres (`PRISM_TEST_POSTGRES_URL=postgres://postgres:prism@localhost:5432/postgres env -u CLAUDECODE bun run test:postgres`) passed 95 `@arnilo/prism-extensions` tests (including all 4 new live migration-016/atomic-quota tests), 2 `@arnilo/prism-hosts` tests, and 5 phase 7/22 conformance tests. `bun scripts/drill-migration-rollback.mjs --self-test` and `--url postgres://postgres:prism@localhost:5432/postgres` both passed (`ok: true` for Postgres and SQLite).
  - Acceptance Criteria:
    - Functional:
      - New step `016_store_services` in `createPersistenceMigrationContract`; `PERSISTENCE_SCHEMA_VERSION` 15 → 16 (amended from 015 by Task 1 (c)). It creates `prism_leases` and `prism_checkpoints` exactly as `createSqliteLeaseStore`/`createPostgresLeaseStore` and the checkpoint stores create them today (columns, `fencing_token`, `prism_leases_expiry_idx`, `prism_checkpoints_list_idx`), idempotently, so a database where the stores already created them migrates without change. Both tables join the schema model and the shape check.
      - When `createSqlitePersistence`/`createPostgresPersistence` build the lease and checkpoint stores (`store-sqlite/src/persistence.ts:694-695`, `store-postgres/src/persistence.ts:597-599`), the stores skip their own setup. The standalone exports (`createPostgresLeaseStore(pool)`, `createPostgresCheckpointStore(pool)`, and the SQLite pair) keep their setup for a database the persistence never migrated, and the Postgres pair clears its cached `ready` promise when it rejects, so the next call retries.
      - Scenario (`SK-9`, read): the first `ensureReady()` fails (a transient error, or two processes racing `CREATE TABLE IF NOT EXISTS`, which can fail with a unique violation on `pg_type`); today every later lease and checkpoint call rejects with that error until restart. After: the next call retries; through the persistence, setup is a migration under the advisory lock (`store-postgres/src/migrations.ts:35-88`).
      - Step 016 also merges duplicate quota rows (same owner keys compared with coalesced equality `(COALESCE(tenant_id,''), COALESCE(account_id,''), COALESCE(user_id,''), resource_kind)` per Task 1 (d)) into the oldest row (`updated_at ASC, id ASC`) with `used_count` = the largest of them and `limit_count` / `updated_at` from the most recently updated one (`updated_at DESC, id DESC`), copies every original row of each merged group into `prism_tenant_quota_backup`, and creates the adapter-local unique index `prism_tenant_quotas_owner_kind_uidx` on `(COALESCE(tenant_id,''), COALESCE(account_id,''), COALESCE(user_id,''), resource_kind)`.
      - `consumeTenantQuota` is one statement: `UPDATE … SET used_count = used_count + $d, updated_at = $t WHERE <owner coalesced> AND resource_kind = $k AND used_count + $d <= limit_count RETURNING limit_count, used_count`. Zero rows → one `SELECT` decides `ERR_PRISM_LIFECYCLE_QUOTA` (not configured) or `ERR_PRISM_LIFECYCLE_QUOTA_EXHAUSTED`. `setTenantQuota` is one `INSERT … ON CONFLICT` on the new index that updates `limit_count` only where `used_count <= excluded.limit_count`, else throws "quota already exceeded" as today.
      - Scenario (`SK-10`, read): two concurrent `consumeTenantQuota` calls read `used = 5` and both write 6; across processes on SQLite the same. After: 50 concurrent consumes of 1 against limit 40 leave `used = 40` and exactly 10 `ERR_PRISM_LIFECYCLE_QUOTA_EXHAUSTED`.
      - Rollback: `ROLLBACK_016_STORE_SERVICES` (SQLite) and `buildRollback016Ddl(schema)` (Postgres) drop the unique index, restore every backed-up quota row (survivor counters and merged-away duplicates), drop the backup table, and delete the 016 history row; the lease and checkpoint tables are left in place (0.15.x stores create them on demand). A 0.15.x store then opens the database.
    - Performance: Quota consume is one round trip on the success path (two on refusal). Migration 016 reads `prism_tenant_quotas` once.
    - Code Quality: The DDL lives beside the other migration constants; lease and checkpoint DDL is defined once and used by both the migration and the standalone setup.
    - Security: A quota can no longer be exceeded by concurrent consumers. The backup table holds owner ids and counters only.
  - Approach:
    - Documentation Reviewed:
      - `store-postgres/src/leases.ts:20-40`, `store-postgres/src/checkpoints.ts:33-50`, `store-sqlite/src/leases.ts:19-32`, `store-sqlite/src/checkpoints.ts:32-56`
      - `store-postgres/src/lifecycle.ts:164-233`, `store-sqlite/src/lifecycle.ts:149-229`; `store-codecs/src/persistence-schema.ts:484-495, 738-742` (quota table, `uniqueKeys`, owner index)
      - Plan 246 Task 2 (migration 015 pattern: backup table, rollback export, checksums of earlier steps pinned); Task 1 (c), (d)
      - PostgreSQL `CREATE UNIQUE INDEX` on expressions and `INSERT … ON CONFLICT` with an expression index inference (`ON CONFLICT ((COALESCE(tenant_id,'')), …)`), PostgreSQL 17 docs; SQLite expression indexes and `ON CONFLICT` upsert (SQLite ≥ 3.24, bundled with Bun)
    - Options Considered:
      - `SELECT … FOR UPDATE` before the update — rejected: two round trips and a transaction for what one conditional `UPDATE` does; SQLite has no row lock.
      - Replace `NULL` owner keys with `''` in the column itself — rejected: changes a stored value every reader compares with `IS NULL`.
      - Keep the lease and checkpoint tables outside migrations and only clear `ready` — rejected: they stay outside the shape check and the advisory lock, the other half of the finding.
    - Chosen Approach:
      - One migration step (`016_store_services`) for both, a conditional update for consume, an upsert for set, and a retryable standalone setup.
    - API Notes and Examples:
      ```sql
      UPDATE prism.prism_tenant_quotas
         SET used_count = (used_count + $5::bigint)::integer, updated_at = $6
       WHERE COALESCE(tenant_id, '') = COALESCE($1, '')
         AND COALESCE(account_id, '') = COALESCE($2, '')
         AND COALESCE(user_id, '') = COALESCE($3, '')
         AND resource_kind = $4
         AND used_count::bigint + $5::bigint <= limit_count::bigint
      RETURNING limit_count, used_count;
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-codecs/src/persistence-schema.ts` (version 16, step 016, model tables and indexes, Postgres `JSONB`/`TIMESTAMPTZ` compatibility)
      - `packages/extensions/store-sqlite/src/{ddl,migrations,leases,checkpoints,lifecycle,persistence,index}.ts`
      - `packages/extensions/store-postgres/src/{ddl,migrations,leases,checkpoints,lifecycle,persistence,index}.ts`
      - `scripts/drill-migration-rollback.mjs` (retargeted to `016_store_services`)
      - Tests: `store-sqlite/src/__tests__/migration-016.test.ts` (new), `store-sqlite/src/__tests__/{sqlite-persistence,lifecycle,evaluations,migration-015}.test.ts`, `store-postgres/src/__tests__/{postgres-persistence,postgres-integration,event-source.integration}.test.ts`, `store-postgres/src/__tests__/leases.test.ts` (new, offline fake pool), `store-codecs/src/__tests__/persistence-schema.test.ts` (checksum pin 1–15)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (`PERSISTENCE_SCHEMA_VERSION = 16`, rollback exports, `ADAPTER_TABLE_NAMES`/`ADAPTER_INDEX_NAMES`): regenerated, diff in the task note
      - `packages/hosts/host-builder/data/api.json` (regenerated by `bun scripts/host-builder-index.mjs`)
      - `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`, `docs/migration.md`, `CHANGELOG.md`
    - References:
      - stores-knowledge SK-9, stores-knowledge SK-10; plan 246 Task 2
  - Test Cases to Write:
    - `failed_lease_setup_is_retried` & `failed_checkpoint_setup_is_retried` (offline fake pool: the first `CREATE TABLE` rejects, the second call succeeds). Fails while `ready` caches the rejection.
    - `persistence_lease_store_skips_table_setup`: no `CREATE TABLE` issued by the lease or checkpoint store when built by the persistence.
    - `concurrent_quota_consumes_do_not_lose_updates` (SQLite, two worker processes; Postgres live, 50 concurrent): `used = 40`, 10 refusals. Fails with read-then-write.
    - `quota_rows_with_null_owner_keys_are_unique`: a second `setTenantQuota` for the same `NULL`-account owner (and `""` alias) updates, never inserts.
    - `migration_016_merges_duplicate_quota_rows` and `migration_016_rollback_restores_the_015_state` (both dialects; Postgres live).
    - `migration_016_keeps_existing_lease_and_checkpoint_rows`: tables created by the 0.15.0 stores (including pre-fencing checkpoint tables), rows present → unchanged after the step.
    - `migration_history_checksums_1_to_15_unchanged`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a schema version, a migration, rollback exports, quota semantics under concurrency
    - Docs pages to create/edit:
      - `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`: migration 016, its rollback, quota concurrency
      - `docs/migration.md`: a 016 bullet in the post-0.15.0 section
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed and Changed (migration)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 5: Query APIs over never-written tables are removed, and migration 017 drops the tables
  - **Notes (executed 2026-12-16).** Applied Task 1 (a), (b), and (c) amendments (`017_drop_unwritten_tables`, `PERSISTENCE_SCHEMA_VERSION` 16 → 17, preserving step 001's canonical checksum and historical 001 DDL, checking all five tables under lock before dropping without `CASCADE`, and removing stale prose/mappers).
    - **Owner decision.** Kept the default: removed the dead query APIs and dropped all five never-written tables (`prism_branches`, `prism_agent_definitions`, `prism_accounts`, `prism_users`, `prism_tenants`); `queryRetentionPolicies` and `prism_retention_policies` stay for plan 272.
    - **Dead contract & mapper removal.** Removed `ProductionPersistenceStore.queryBranches`, `ProductionPersistenceStore.queryAgentDefinitions`, `BranchRecord`, `BranchQuery`, `AgentDefinitionRecord`, and `AgentDefinitionQuery` from `src/contracts-core/persistence.ts` (and removed the unused `AgentDefinition` import), removed the stale `BranchRecord.leafEntryId` prose in `src/contracts-core/session.ts` and `AgentDefinitionRecord` in `docs/migration.md`, removed `rowToBranchRecord` and `rowToAgentDefinitionRecord` from `SessionRowMappers` and `createSessionRowMappers` in `packages/extensions/store-codecs/src/index.ts`, deleted both adapter implementations and row-mapper aliases from `store-sqlite/src/persistence.ts` and `store-postgres/src/persistence.ts`, removed `DELETE FROM prism_branches` from `store-sqlite/src/session-delete.ts` and `store-postgres/src/session-delete.ts`, and updated `src/__tests__/persistence-contracts.types.test.ts`, `examples/external-app-db-backed.ts`, and `packages/hosts/host-builder/data/examples/external-app-db-backed.ts`.
    - **Schema model, migration 017, and rollback.** Added `PersistenceMigrationError` (`code = "ERR_PRISM_PERSISTENCE_MIGRATION"`) and bumped `PERSISTENCE_SCHEMA_VERSION` from `16` to `17` in `packages/extensions/store-codecs/src/persistence-schema.ts`. Removed the five tables from `PersistenceTableName`, `createPersistenceSchemaModel()`, and both adapters' `ADAPTER_TABLE_NAMES`, and removed `prism_branches_session_name_idx`, `prism_branches_leaf_idx`, and `prism_agent_definitions_name_version_idx` from the live model and `ADAPTER_INDEX_NAMES`. Preserved step `001_init`'s exact historical table/index projection and both adapters' historical `001` DDL so shipped checksums 1–16 stay bit-identical (pinned in `persistence-schema.test.ts`). Implemented step `017_drop_unwritten_tables` in SQLite (inside `BEGIN IMMEDIATE`, verifying all five tables are empty before dropping any of them in FK-safe order) and Postgres (inside the advisory-locked transaction, locking all existing target tables in `ACCESS EXCLUSIVE MODE`, verifying all are empty before any drop, and dropping in FK-safe order without `CASCADE` so host-owned dependent views/tables are never dropped silently). Exported `ROLLBACK_017_DROP_UNWRITTEN_TABLES` (SQLite) and `buildRollback017Ddl(schema)` (Postgres), and retargeted `scripts/drill-migration-rollback.mjs` to `017_drop_unwritten_tables`.
    - **Docs.** Updated `docs/migration.md`, `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md` (including export-and-empty commands and rollback instructions), and `CHANGELOG.md`. Confirmed `docs/host-security.md` contains no references to the five tables or six removed symbols.
    - **Findings for later tasks.** Task 10 must preserve steps 001–017 and use 018 if it needs a migration. Any future migration test that rewinds past 017 must apply `ROLLBACK_017_DROP_UNWRITTEN_TABLES` / `buildRollback017Ddl(schema)` before rolling back 016. Task 15/16's dialect/query split no longer needs `queryBranches`, `queryAgentDefinitions`, or their row mappers.
    - **Compatibility baseline & host-builder index.** Regenerated `packages/hosts/host-builder/data/{api,errors,examples}.json` and `data/examples/external-app-db-backed.ts` (`bun scripts/host-builder-index.mjs`) and updated `scripts/compat-baseline/arnilo__prism.txt` and `scripts/compat-baseline/arnilo__prism-extensions.txt` via `runGates` (`release.mjs gate` still stops at evidence checks for missing Anthropic/Bedrock coverage artifacts). Task 5 removals (all attributed to plan 261 Task 5, Phase 21 Part I) and additions:
      ```diff
      # scripts/compat-baseline/arnilo__prism.txt
      -. AgentDefinitionQuery
      -. AgentDefinitionRecord
      -. BranchQuery
      -. BranchRecord
      ~. ProductionPersistenceStore (-queryBranches, -queryAgentDefinitions)

      # scripts/compat-baseline/arnilo__prism-extensions.txt
      ~./store-codecs PERSISTENCE_SCHEMA_VERSION	16 -> 17
      +./store-codecs PersistenceMigrationError	class PersistenceMigrationError extends Error { constructor(message: string, code?: string); readonly code: string; }
      ~./store-codecs PersistenceTableName	- "prism_tenants" | "prism_accounts" | "prism_users" | "prism_agent_definitions" | "prism_branches"
      ~./store-codecs SessionRowMappers	-rowToBranchRecord, -rowToAgentDefinitionRecord
      ~./store-postgres ADAPTER_TABLE_NAMES	- "prism_tenants", "prism_accounts", "prism_users", "prism_agent_definitions", "prism_branches"
      ~./store-postgres ADAPTER_INDEX_NAMES	- "prism_branches_session_name_idx", "prism_branches_leaf_idx", "prism_agent_definitions_name_version_idx"
      +./store-postgres buildRollback017Ddl	function buildRollback017Ddl(schema: string): string
      ~./store-sqlite ADAPTER_TABLE_NAMES	- "prism_tenants", "prism_accounts", "prism_users", "prism_agent_definitions", "prism_branches"
      ~./store-sqlite ADAPTER_INDEX_NAMES	- "prism_branches_session_name_idx", "prism_branches_leaf_idx", "prism_agent_definitions_name_version_idx"
      +./store-sqlite ROLLBACK_017_DROP_UNWRITTEN_TABLES	const ROLLBACK_017_DROP_UNWRITTEN_TABLES = ...
      ```
    - **Retired-name sweep.** Ran `bun scripts/retired-names.mjs --generate` (added `AgentDefinitionQuery`, `AgentDefinitionRecord`, `BranchQuery`, `BranchRecord` to `scripts/retired-names.json`), `bun scripts/retired-names.mjs` (`0 retired-name hit(s) in 2313 files`), and `bun test scripts/retired-names.test.mjs` (7 pass, 0 fail).
    - **Verification.** `bun run typecheck` passed across all workspaces and `examples`. Unit suites (`persistence-contracts.types.test.ts`, `public-export-contract.test.ts`, `store-codecs`, `store-sqlite` including new `migration-017.test.ts`, `store-postgres` offline) passed 181 tests (0 fail). Live Postgres (`PRISM_TEST_POSTGRES_URL=postgres://postgres:prism@localhost:5432/postgres env -u CLAUDECODE bun run test:postgres`) passed 99 `@arnilo/prism-extensions` tests (including all 4 new live migration-017 tests), 2 `@arnilo/prism-hosts` tests, and 5 phase 7/22 conformance tests. `bun scripts/drill-migration-rollback.mjs --self-test` and `--url postgres://postgres:prism@localhost:5432/postgres` both passed (`ok: true` for Postgres and SQLite). `bun scripts/host-builder-index.mjs --check`, `scripts/release-gate.test.mjs`, and `examples_demos_run_to_completion_and_emit_no_secret` passed.
  - Acceptance Criteria:
    - Functional:
      - `ProductionPersistenceStore` (`src/contracts-core/persistence.ts:411-437`) loses `queryBranches` and `queryAgentDefinitions`; `BranchRecord`, `BranchQuery`, `AgentDefinitionRecord`, `AgentDefinitionQuery` leave the kernel exports. Both stores delete their implementations and row mappers (`rowToBranchRecord`, `rowToAgentDefinitionRecord` in `store-codecs`). Every caller from Task 1 (a) is updated in this task (the types test, `examples/external-app-db-backed.ts`, the host-builder example copy).
      - New step `017_drop_unwritten_tables`; `PERSISTENCE_SCHEMA_VERSION` 16 → 17 (amended from 016 / 15 → 16 by Task 1 (c)). It drops `prism_branches` and `prism_agent_definitions`, and `prism_tenants`, `prism_accounts`, `prism_users` (Task 1 (b) confirmed zero writers and no FK from any written table). The delete paths stop naming `prism_branches` (`store-sqlite/src/session-delete.ts`, `store-postgres/src/session-delete.ts`). The schema model and `ADAPTER_INDEX_NAMES` lose the tables and their indexes, with steps 1–16 checksums unchanged.
      - Before dropping, step 017 locks target tables against concurrent writes (Postgres `LOCK TABLE … IN ACCESS EXCLUSIVE MODE`; SQLite `BEGIN IMMEDIATE`) and checks all five tables are empty before dropping any of them, dropping in FK-safe order (`prism_accounts` before `prism_tenants`) without `CASCADE`; a non-empty table (a host wrote to it outside Prism) fails the migration with `ERR_PRISM_PERSISTENCE_MIGRATION` naming the table, so no data is dropped silently. The README gives the statement to export and empty it.
      - Rollback: `ROLLBACK_017_DROP_UNWRITTEN_TABLES` / `buildRollback017Ddl(schema)` recreate the tables and indexes empty and delete the 017 history row.
      - `queryRetentionPolicies` and `prism_retention_policies` stay: plan 272 adds their writer (retention as a subsystem). Task 6 handles the policy fields `applyRetention` does not read.
      - Owner decision recorded in this task's note before code: the drop is the default; if the owner prefers to keep the tables, step 017 is skipped and the README marks them reserved.
    - Performance: n/a — removes code and empty tables.
    - Code Quality: No alias for the removed members (roadmap rule). The retired names enter the standing sweep.
    - Security: Task 1 confirmed `docs/host-security.md` names none of the five tables or six removed symbols; migration and rollback guidance live in `docs/migration.md` and the adapter READMEs.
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
      - `src/contracts-core/{persistence,session}.ts`, `src/__tests__/persistence-contracts.types.test.ts`
      - `packages/extensions/store-codecs/src/{index,persistence-schema}.ts`
      - `packages/extensions/store-sqlite/src/{ddl,migrations,persistence,session-delete,index}.ts`, `packages/extensions/store-postgres/src/{ddl,migrations,persistence,session-delete,index}.ts`
      - `scripts/drill-migration-rollback.mjs` (retargeted to `017_drop_unwritten_tables`)
      - `examples/external-app-db-backed.ts`; `packages/hosts/host-builder/data/examples/` and `data/{api,errors,examples}.json` (regenerated by `bun scripts/host-builder-index.mjs`)
      - Tests: `store-sqlite/src/__tests__/migration-017.test.ts` (new), `store-sqlite/src/__tests__/{sqlite-persistence,evaluations,migration-015,migration-016}.test.ts`, `store-postgres/src/__tests__/{postgres-integration,event-source.integration}.test.ts`, `store-codecs/src/__tests__/persistence-schema.test.ts`
      - `scripts/compat-baseline/arnilo__prism.txt`, `scripts/compat-baseline/arnilo__prism-extensions.txt`: regenerated via `runGates`; `bun scripts/retired-names.mjs --generate` (`scripts/retired-names.json`); `scripts/retired-names.test.mjs` green; removals attributed to this plan in the task note
      - `docs/migration.md`, `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`, `CHANGELOG.md`
    - References:
      - stores-knowledge SK-18; REPORT §3.9
  - Test Cases to Write:
    - `migration_017_drops_empty_unwritten_tables` (both dialects; Postgres live).
    - `migration_017_refuses_a_non_empty_table` (and Postgres host-owned dependent view non-cascade): a row in `prism_agent_definitions` → `ERR_PRISM_PERSISTENCE_MIGRATION` naming it; nothing dropped.
    - `migration_017_rollback_recreates_the_tables`.
    - `delete_session_no_longer_touches_prism_branches`: `deleteSession` and retention succeed on a schema-17 database.
    - `no_retired_name_in_live_tree` (`scripts/retired-names.test.mjs`) green; `examples_demos_run_to_completion_and_emit_no_secret` green with the updated example.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — kernel contract members and types removed; tables dropped
    - Docs pages to create/edit:
      - `docs/migration.md`: removed members and migration 017
      - `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`: migration 017, emptiness check, export/empty commands, and rollback
      - `CHANGELOG.md`: `## [Unreleased]`, Removed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 6: Retention discovery skips held sessions in SQL, uses last activity, pages by keyset, and refuses policy fields it does not enforce
  - **Notes (executed 2026-12-16).** Implemented SQL-side hold exclusion, last-activity age, keyset cursor pagination, and fail-closed policy field validation across `store-codecs`, `store-sqlite`, and `store-postgres`.
    - **Shared policy validation and keyset cursor codec (`store-codecs`).** Added `assertSupportedRetentionPolicy(policy)`, `RetentionCursor`, `encodeRetentionCursor(updatedAt, id)`, and `decodeRetentionCursor(cursor)` in `packages/extensions/store-codecs/src/lifecycle.ts` (re-exported from `store-codecs/src/index.ts`). `assertSupportedRetentionPolicy` fails closed before any database read with `PersistenceLifecycleError` (`ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED`, naming the offending field) whenever `maxEntriesPerSession`, `maxTotalBytes`, `archiveStore`, or `appliedKinds` is set (`!== undefined`), and rejects non-finite or negative `maxAgeDays` with `ERR_PRISM_LIFECYCLE_LIMITS`. `encodeRetentionCursor` / `decodeRetentionCursor` encode `{ updatedAt, id }` as bounded base64url JSON and reject malformed tokens with `PersistenceLifecycleError`.
    - **SQLite and Postgres discovery (`store-sqlite`, `store-postgres`).** Rewrote `discoverSessions` in `packages/extensions/store-sqlite/src/lifecycle.ts` and `packages/extensions/store-postgres/src/lifecycle.ts` to:
      1. match exact owner columns with explicit `= ?`/`= $n` or `IS NULL` predicates (replacing Postgres `IS NOT DISTINCT FROM` so PostgreSQL uses `prism_sessions_owner_updated_idx` directly — verified with `EXPLAIN` on Postgres 17 and `EXPLAIN QUERY PLAN` on SQLite);
      2. measure age from last activity `((s.expires_at IS NOT NULL AND s.expires_at <= cutoff) OR s.updated_at <= cutoff)` ordered by `s.updated_at ASC, s.id ASC`;
      3. exclude every session with a `resource_kind = 'session'` legal hold under any scope in SQL via `NOT EXISTS (SELECT 1 FROM prism_legal_holds h WHERE h.resource_kind = 'session' AND h.resource_id = s.id)` (covering / index-only scan on `prism_legal_holds_resource_idx`);
      4. seek strictly past decoded keyset cursors using row-value comparison `(s.updated_at, s.id) > (?, ?)` / `($k, $k+1)` and fetch `limit + 1` rows (removing the `limit * 2` over-read and in-memory `indexOf` slicing).
      Retained the plan 241 deletion-time hold check inside `deleteSqliteSession` / `deletePostgresSession` (for caller-named `candidates` and concurrent holds placed between discovery and delete). Updated `scripts/phase22-security.test.mjs` (removed an unused `appliedKinds: ["message"]` field on its CAS candidate retention fixture) and updated both adapters' foreign-hold discovery tests to assert that SQL-excluded held sessions are absent from both `deleted` and `skippedHeld` while remaining in `prism_sessions`.
    - **Findings for later tasks.** Task 15/16's shared dialect/query split should keep explicit `= param` / `IS NULL` owner predicates and `(s.updated_at, s.id) > (p1, p2)` row-value predicates so both SQLite and Postgres continue using `prism_sessions_owner_updated_idx` and `prism_legal_holds_resource_idx` for retention discovery.
    - **Docs, compatibility baseline & host-builder index.** Updated `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`, `docs/host-security.md`, and `CHANGELOG.md` (`### Changed` and `### Fixed`). Regenerated `packages/hosts/host-builder/data/{api,errors}.json` (`bun scripts/host-builder-index.mjs`, registering `ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED`) and `scripts/compat-baseline/arnilo__prism-extensions.txt` via `runGates` (`release.mjs gate` still stops at evidence checks for missing Anthropic/Bedrock coverage artifacts):
      ```diff
      +./store-codecs RetentionCursor	interface RetentionCursor { readonly id: string; readonly updatedAt: string; }
      +./store-codecs assertSupportedRetentionPolicy	function assertSupportedRetentionPolicy(policy: RetentionPolicy): void
      +./store-codecs decodeRetentionCursor	function decodeRetentionCursor(cursor: string): RetentionCursor
      +./store-codecs encodeRetentionCursor	function encodeRetentionCursor(updatedAt: string, id: string): string
      ```
    - **Verification.** `bun run typecheck` passed across all workspaces and `examples`. Unit suites (`store-codecs` including new codec tests in `paging.test.ts`, `store-sqlite` including all 4 new retention tests in `lifecycle.test.ts`, `store-postgres` offline, and `scripts/phase22-security.test.mjs`) passed 141 tests (0 fail). Live Postgres (`PRISM_TEST_POSTGRES_URL=postgres://postgres:prism@localhost:5432/postgres env -u CLAUDECODE bun run test:postgres`) passed 103 `@arnilo/prism-extensions` tests (including all 4 new live retention twins), 2 `@arnilo/prism-hosts` tests, and 5 phase 7/22 conformance tests. `bun scripts/host-builder-index.mjs --check` (`fresh`) and `scripts/release-gate.test.mjs` (38 pass) passed.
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

- [x] Task 7: Postgres: NUL characters do not fail an append, and a failed first open closes the pool it created
  - **Notes (executed 2026-12-16).** Both SQL adapters remove NUL from search fields and replace it with U+FFFD in entry labels and summaries. Entry JSON round-trips unchanged. PostgreSQL 17 reproduced the append failure before the fix and now finds `a\u0000b` with `ab`. The store validates connection settings before constructing a pool and closes only its own pool on failed initialization.
    - **Cast review.** Runtime session queries cast `prism_sessions.metadata` to `jsonb` for key checks, workspace filters and merges. They do not cast entry JSON. A live test reproduced the merge failure. Postgres now strips NUL from session metadata string values on `appendSession` and `mergeSessionMetadata`, preserves literal backslash escapes and rejects NUL in keys to avoid collisions. Existing rows are unchanged. Historical migration 015 reads entry metadata only during owner backfill. Evaluation and run casts read separate records.
    - **Verification.** Workspace typecheck passed. The codec, SQLite and offline pool suites passed 138 tests. The PostgreSQL 17 run passed 108 extension, 2 host and 5 conformance tests. Both adapter READMEs and the unreleased changelog were updated. No export or schema changes.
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

- [x] Task 8: Postgres event retention is enforced by a host-called sweep, and the subscriber keeps no id set
  - **Notes (executed 2026-12-16).** Host code can call `persistence.events.sweep()` to enforce both policies across all tenants and ledger rows. Each pass stops at a short batch. Aborting between batches returns the completed deletion count. The subscriber now advances by cursor alone. Owner-scoped cleanup and the package entry are unchanged. Task 9 must retain the sequence ordering and wake behavior.
    - **API and docs.** The persistence interface lives in `persistence.ts`. The factory retains its closable return type and ledger methods. Updated the host schedule and scan costs, changelog, generated limits (including the batch default), host-builder index and extension baseline. No exports removed.
      ```diff
      + PostgresAgentEventSource extends AgentEventSource { sweep(input?: { limit?: number; signal?: AbortSignal }): Promise<{ deleted: number }> }
      - ClosablePostgresAgentEventSource extends AgentEventSource
      + ClosablePostgresAgentEventSource extends PostgresAgentEventSource
      - PostgresPersistence.events: AgentEventSource
      + PostgresPersistence.events: PostgresAgentEventSource
      ```
    - **Verification.** Workspace typecheck passed. PostgreSQL 18 passed 112 extension, 2 host and 5 conformance tests, including all four new cases. All 38 release-gate tests passed on the host. The host-builder index is fresh. All 11 event-source limit rows match source and the generated document matches the inventory.
    - **Existing checks.** The repository limits suite has four failures from 53 unrelated inventory findings, including the missing ask-preview row. The release command still stops at missing Anthropic, Bedrock and Postgres evidence. Used the extension package's `runGates` directly to refresh and recheck compatibility. Biome flags two existing query calls in `persistence.ts` for formatting.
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
      setInterval(() => void persistence.events.sweep({ limit: 1_000 }).catch(console.error), 3_600_000);
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-postgres/src/event-source.ts`, `packages/extensions/store-postgres/src/persistence.ts`, `packages/extensions/store-postgres/src/index.ts`
      - `packages/extensions/store-postgres/src/__tests__/event-source.test.ts` (offline; created by plan 246 Task 4), `packages/extensions/store-postgres/src/__tests__/event-source.integration.test.ts` (live)
      - `scripts/limits-inventory.json`, `scripts/limits-inventory.mjs`, `docs/limits.md` (regenerated)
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

- [x] Task 9: Postgres ledger writes are one statement each
  - **Notes (executed 2026-12-16).** Each store builds its ledger statements once. The shared session activity CTE compares canonical timestamps and leaves ledger timestamps unchanged. Event inserts allocate the sequence and send the keyed notification in the same statement. A sequence mismatch aborts the write, including the counter and activity updates. Duplicate durable IDs use a follow-up read to verify the record and return its original sequence, including when the caller supplied a sequence.
    - **Live measurements.** On PostgreSQL 18.7, the pool's physical client query counter measured 700 → 100 round trips for 100 redacted events and 600 → 100 for 100 unredacted events, excluding setup. The old durable path also checked for duplicates before inserting. One run, tool call and usage row together took 6 → 3 round trips.
    - **Verification.** Captured the pre-change run, tool call, usage, event and stream rows and verified the same values after the change. Added replay, conflict and sequence rollback checks, updated the offline notification fake, and reused the cross-pool LISTEN test. All 115 extension, 2 host and 5 conformance tests passed with `bun run test:postgres:run`. Workspace typecheck and Biome checks on all five touched TypeScript files passed. Updated the README and changelog. No public API, baseline or migration changes.
  - Acceptance Criteria:
    - Functional:
      - `append` and `appendLedger` (`event-source.ts:88-203`) become one autocommit statement each: a CTE that upserts the session activity, allocates the stream sequence, inserts the event, and calls `pg_notify` with plan 246 Task 4's keyed payload. The idempotent replay on a duplicate id (`:140-147`, `23505`) keeps its result.
      - `appendRun`, `appendToolCall` and `appendUsage` (`store-postgres/src/persistence.ts:683-790`) fold `ensureSession` (`:197-206`) into their insert statement as a CTE, as `append` already does for entries (`buildAppendStatement`).
      - Every row written is byte-identical to today's (sequence, timestamps, `updated_at` monotonic rule `WHERE EXCLUDED.updated_at::timestamptz > …`).
    - Performance: Seven statements per new durable event and six per new unredacted event become one; two per run, tool-call and usage row become one. The task note records round trips for a 100-event run before and after (`pg` query counter on the pool), measured on the live leg.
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
    - `event_append_is_one_statement` (live, query counter): covers both durable and unredacted events.
    - `run_tool_call_and_usage_rows_are_one_statement_each`.
    - `duplicate_event_id_replay_returns_the_stored_record`.
    - `ledger_rows_match_the_previous_shape`: a fixture run's rows equal a stored snapshot from before the change.
    - Existing live test `delivers a committed cross-pool append through one LISTEN wake before polling`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — same rows, fewer round trips
    - Docs pages to create/edit:
      - `packages/extensions/store-postgres/README.md`: ledger write cost sentence
      - `CHANGELOG.md`: `## [Unreleased]`, Performance
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 10: Search hits get their leaf and display data per page, and SQLite statements are prepared once
  - **Notes (executed 2026-12-16).**
    - **FTS delete: rowid map, migration 018.** Chose the `prism_session_search_rowid (session_id, fts_rowid) WITHOUT ROWID` map over a contentless-delete FTS5 table (indexing `session_id` would make session ids matchable search tokens) and over aligning FTS rowids with entry rowids (`VACUUM` may renumber `prism_session_entries` rowids, which has no `INTEGER PRIMARY KEY`; FTS5 keeps its own rowids in its content table). New step `018_session_search_rowid` (`PERSISTENCE_SCHEMA_VERSION` 17 → 18): SQLite creates the map and backfills it from `prism_session_search_fts` (`MIGRATION_018_SESSION_SEARCH_ROWID`, `store-sqlite/src/ddl.ts`); Postgres records the step and changes nothing (`store-postgres/src/migrations.ts`). `append` writes the map row from the FTS insert's `lastInsertRowid`; `deleteSqliteSessionRows` deletes `WHERE rowid IN (SELECT fts_rowid FROM prism_session_search_rowid WHERE session_id = ?)` then the map rows. Checksums of steps 1–17 unchanged (step 17 `64c38d49…` now pinned in `migration_history_checksums_1_to_17_unchanged`). Rollbacks: `ROLLBACK_018_SESSION_SEARCH_ROWID` (SQLite: drop the map, delete the 018 row) and `buildRollback018Ddl(schema)` (Postgres: delete the 018 row); every rewind test that rolled back 017 now runs 018's rollback first. `scripts/drill-migration-rollback.mjs` retargeted to 018 (the SQLite leg now also deletes the session after re-apply and checks no FTS or map row is left).
    - **EXPLAIN detail (test text amended).** FTS5 reports every access as `SCAN <vtab> VIRTUAL TABLE INDEX 0:<idxStr>`, so "no `SCAN prism_session_search_fts`" cannot hold. The test checks the idxStr instead: the old delete plans `INDEX 0:` (full scan), the new one `INDEX 0:=` (rowid lookup) driven by `SEARCH prism_session_search_rowid USING PRIMARY KEY (session_id=?)`.
    - **Batched search reads.** SQLite: `findLatestLeafIds(db, ids)` (one statement, ids as one `json_each` parameter so the SQL text is fixed) serves both `listSessions` and `searchSessions`; `readSqliteSearchDisplay` reads label, summary, message count and the matched entry's turn for the whole page in one statement (turn folded into the display statement, so a page is 3 statements: page, display+turn, leaves). Postgres: `findLatestLeafIds(pool, table, ids)` with `DISTINCT ON (session_id) … ORDER BY session_id, seq DESC`, used by listing and search (display and turn were already in the page query). `findLatestLeafId` stays for single-session reads.
    - **Prepared once.** `findLatestLeafId`, the branch walks and `byIds` in `readEntryBranch`, feedback get/insert-resolve/delete, evaluation and experiment inserts, `queryTable`, the listing count, and every statement in `session-delete.ts` now use `db.query` (Bun's per-connection statement cache). Left on `db.prepare` (one prepare per page, not per row, and caller-sized SQL text that would grow the cache): `mergeSessionMetadata` (keys in the text), `queryEntries`, and the listing/search page queries (`kind IN (?, …)` sized by the caller).
    - **Measured** (2,000 sessions × 5 entries, `:memory:`, median of 20, scratch script): FTS search page (`query: "budget"`, 20 hits) 14.12 → 13.54 ms (dominated by the FTS candidate query); filter-only page 0.94 → 0.18 ms; 200 session deletes 607 → 347 ms. Statement counts for a 20-hit page: SQLite 61 → 3, Postgres 21 → 2 queries (pinned by the tests below).
    - **Tests.** `search_page_reads_leaves_in_one_query` (SQLite statement counter, branched sessions so the newest leaf must win, turn and display fields checked; Postgres live query counter), `session_delete_removes_its_search_rows_without_a_scan`, `migration_018_backfills_the_map_from_existing_search_rows` (rows written at schema 17 are mapped and deleted), `migration_018_rollback_returns_to_schema_17_and_reapplies`, `session_search_rowid_is_migration_018` (store-codecs). Two branch-read tests hooked `db.prepare`; they now hook `db.query` (wrapping each cached statement once).
    - **Baseline diff** (`runGates({ updateBaseline: true })`; `release.mjs gate` still stops at the Anthropic/Bedrock coverage evidence), all attributed to plan 261 Task 10, no removals:
      ```diff
      ~./store-codecs PERSISTENCE_SCHEMA_VERSION	17 -> 18
      +./store-postgres buildRollback018Ddl	function buildRollback018Ddl(schema: string): string
      +./store-sqlite ROLLBACK_018_SESSION_SEARCH_ROWID	const ROLLBACK_018_SESSION_SEARCH_ROWID = ...
      ```
      Host-builder index regenerated (`bun scripts/host-builder-index.mjs`; `--check` fresh).
    - **Verification.** `bun run typecheck` green. `store-codecs` + `store-sqlite` + `store-postgres` with live Postgres: 247 pass, 0 fail. `PRISM_TEST_POSTGRES_URL=… env -u CLAUDECODE bun run test:postgres:run`: extensions and hosts exit 0, phase 7/22 conformance 5 pass. Drill `--self-test` and `--url postgres://…@localhost` `ok: true` for both stores. `scripts/retired-names.test.mjs` 7 pass. Whole `packages/extensions` suite: 1598 pass, 1 fail — `governance/src/__tests__/field-policy.test.ts` microbenchmark hits its 5 s timeout under host load (load average ~7; its ratios pass at 84–90%); the file is in other uncommitted work, not this task. Owner-column parity (`list_search_delete_retention_agree_with_memory_store`) green.
    - **Findings for later tasks.** Any migration after 018 must keep checksums 1–18, and rewind tests must apply `ROLLBACK_018_SESSION_SEARCH_ROWID` / `buildRollback018Ddl(schema)` before 017's. Task 15's dialect object should carry the batched leaf helper (`findLatestLeafIds`) per dialect; Task 16's shared session-delete should keep SQLite's rowid-map delete. The Postgres search hit still has no `messageCount` (SQLite's has one); out of scope here, noted for Task 15/16 parity.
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
      - `packages/extensions/store-sqlite/src/{persistence,session-delete,ddl,migrations,index}.ts` (migration `018_session_search_rowid` and `ROLLBACK_018_SESSION_SEARCH_ROWID`)
      - `packages/extensions/store-codecs/src/persistence-schema.ts` (step 018, `PERSISTENCE_SCHEMA_VERSION` 18); `packages/extensions/store-postgres/src/{migrations,ddl,index}.ts` (no-op step, `buildRollback018Ddl`)
      - `scripts/drill-migration-rollback.mjs` (retargeted to 018); `scripts/compat-baseline/arnilo__prism-extensions.txt`; `packages/hosts/host-builder/data/*` (regenerated)
      - `docs/migration.md`, `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`
      - Tests: `store-sqlite/src/__tests__/migration-018.test.ts` (new), `{sqlite-persistence,evaluations,migration-015,migration-016,migration-017}.test.ts`; `store-postgres/src/__tests__/{postgres-integration,event-source.integration}.test.ts`; `store-codecs/src/__tests__/persistence-schema.test.ts`
      - `packages/extensions/store-postgres/src/persistence.ts`
      - `packages/extensions/store-sqlite/src/__tests__/sqlite-persistence.test.ts`, `packages/extensions/store-postgres/src/__tests__/postgres-integration.test.ts`
      - `CHANGELOG.md`
    - References:
      - stores-knowledge SK-P4 (leaf-query half; the scope half is plan 246 Task 1); area simplification item "SQLite prepares statements inside hot functions"
  - Test Cases to Write:
    - `search_page_reads_leaves_in_one_query` (statement counter on SQLite; query counter on Postgres live). Fails with the per-hit read.
    - `session_delete_removes_its_search_rows_without_a_scan` (SQLite `EXPLAIN QUERY PLAN` reads the FTS table by rowid, idxStr `0:=`, not a full scan `0:`, driven by a primary-key search of `prism_session_search_rowid`; amended at execution, see the note).
    - The existing search parity and conformance tests stay green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: same results, lower cost; schema 18 and two rollback exports (`ROLLBACK_018_SESSION_SEARCH_ROWID`, `buildRollback018Ddl`)
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Performance
      - `docs/migration.md`, `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`: migration 018 and its rollback
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 11: RAG indexing purges deleted files, skips unchanged ones, runs in parallel, and is not tied to its first caller
  - **Notes (executed 2026-12-16).**
    - **Pass shape** (`rag/src/index-sources.ts`). `indexSources` now runs in three steps. (1) *Plan:* it enumerates every source in config order. A source counts as complete when its walk succeeds, even if nothing matched (the "no files matched" note and `skipped` count stay), so an emptied directory purges its last file (Task 1 (f)). A URL source counts as complete when `web.fetch` exists. Every enumerated id is *claimed*. A later document whose source id is already claimed is skipped with `"<id>: another source already indexes this source id"` (`skippedFiles`), so colliding local ids are rejected, not overwritten. (2) *Index:* `runBounded` indexes the documents with `concurrency` in flight. The first failure stops new starts, waits for in-flight work and is rethrown. `serializeCommits` wraps the store in a `Proxy` whose `transaction` is chained: load, parse, chunk and embed run in parallel, commits one at a time (the memory store copies and replaces whole maps on commit). (3) *Purge* (`purgeUnclaimed`): after a pass with no abort and no failure, it pages `listByThread` (256 per page) once, checks each record's scope (`RagScopeError` otherwise), and calls `deleteSource` for each `_rag.sourceId` whose `metadata.ragIndexSource` names a complete source and which was not claimed in this pass.
    - **Ownership marker** (Task 1 (f): "prove a source belongs to the configured index"). Chunks carry `metadata.ragIndexSource` (`RAG_INDEX_SOURCE_KEY`, exported), set to the first 32 hex characters of SHA-256 over `path:<resolved root>` or `url:<url>`. Using a digest keeps local paths out of hit metadata. Records without a complete source's marker are kept: another writer's records (`syncKnowledge`, `replaceSource`), a skipped or unreadable source, a source removed from config, and rows indexed before this change. Rows from earlier releases carry no digest either, so the first pass after upgrading re-indexes every file, reusing same-embedder embeddings, and stamps the marker. Purging works from then on.
    - **Digest.** The file is loaded once through the skippable loader. `replaceDocument` receives a preloaded loader and `contentHash = SHA-256(marker, NUL, loaded bytes or text)`. The marker is part of the digest, so a file that moves to another source is re-stamped (the task text said "SHA-256 of the loaded bytes"; amended). **Prerequisite fix in `rag/src/sources.ts`:** the hash fast path of `replaceSource` also requires `record.embedderId === options.embedder.id`. Task 1 (f) found the digest check runs before the embedder check, so a new embedder would have kept the old vectors. A changed embedder now takes the normal replace path, which reuses no embeddings from another embedder.
    - **Package** (`rag/src/index.ts`). `runIndex()` no longer takes a signal. `cacheIndex` stores the run and drops it on failure, but only if it is still the cached promise. `ensureIndexed(signal)` returns `raceSignal(cached ?? cacheIndex(runIndex()), signal)`. `rag:reindex` caches `running.then(runIndex, runIndex)` (or a new run), so lazy callers that arrive during a reindex wait for it. Its output gains `deleted`. A store without `listByThread` gets one `warn` per agent (`"rag: store cannot list sources; deleted files stay indexed until reindex"`). Config `indexConcurrency` (schema integer 1–32, default `DEFAULT_RAG_INDEX_CONCURRENCY` = 4) is passed as `IndexSourcesOptions.concurrency`; `indexSources` also validates the range and throws `RagValidationError` outside it. `IndexSourcesResult` gains `deleted` (the number of sources purged).
    - **Tests** (all fail on the old code by construction). `rag.test.ts` "indexSources purge, hash skip and concurrency (plan 261 Task 11)": `deleted_file_is_purged_on_reindex` (the probe), `emptied_directory_purges_its_last_file`, `unreadable_source_does_not_purge_its_files`, `skipped_file_and_unrelated_records_are_kept`, `colliding_local_ids_are_rejected_not_overwritten`, `unchanged_files_make_no_embed_calls` (20 files, 0 embeds on the second pass, 1 after one edit), `a_different_embedder_rebuilds_an_unchanged_file`, `files_are_indexed_concurrently_up_to_the_limit` (peak in flight 1/3/4, identical counts, all 12 documents survive the serialized commits, 33 rejected). `package.test.ts`: `first_callers_abort_does_not_abort_the_shared_index` (A aborts while the index is gated; B answers from the same run, 2 embed calls in total) and `reindex_replaces_the_cached_promise_and_never_overlaps` (two concurrent `rag:reindex` plus a lazy search: peak 1 embed in flight, the second reindex hash-skips, and the search sees the newly added file).
    - **Baseline diff** (`runGates({ updateBaseline: true, packageName: "@arnilo/prism-knowledge" })`, all additive and attributed to plan 261 Task 11, no removals):
      ```diff
      +./rag DEFAULT_RAG_INDEX_CONCURRENCY	const DEFAULT_RAG_INDEX_CONCURRENCY = 4
      +./rag RAG_INDEX_SOURCE_KEY	const RAG_INDEX_SOURCE_KEY = "ragIndexSource"
      ~./rag IndexSourcesOptions	+ readonly concurrency?: number
      ~./rag IndexSourcesResult	+ readonly deleted: number
      ~./rag RagConfig	+ readonly indexConcurrency?: number
      ~./rag ResolvedRagConfig	+ readonly indexConcurrency: number
      ```
      Host-builder index regenerated (`bun scripts/host-builder-index.mjs`; `--check` fresh). Limits: two hand-added rows in `scripts/limits-inventory.json`: `DEFAULT_RAG_INDEX_CONCURRENCY` (policy, `packageConfig["@arnilo/prism-knowledge/rag"].indexConcurrency`) and `MAX_RAG_INDEX_CONCURRENCY` (format, config schema range). `--update` would also have rewritten rows from other uncommitted work. `docs/limits.md` was regenerated with `--emit-docs`; its diff is exactly those two rows plus the counts.
    - **Verification.** `bun run typecheck` green. `packages/knowledge` suite: 225 pass, 4 skip, 0 fail. Biome is clean on the six changed files. `bun scripts/limits-inventory.mjs` reports no `rag` finding. The script still fails, and `scripts/limits-inventory.test.mjs` has 4 failing tests, on findings from other uncommitted work (`DEFAULT_ASK_PREVIEW_CHARS`, removed MCP/loader/approval constants, the workflow `bytes ?? 4` fallbacks), none in this task's files. No retired name, so no sweep.
    - **For later tasks.** Task 14 replaces `createFileLoader`/`createWebFetchLoader`. `indexSources` now calls the loader once per document (through `skippableLoader`, before `replaceDocument`), so the bounded reader belongs at that call. `replaceDocument` only sees a `preloaded` loader.
  - Acceptance Criteria:
    - Functional:
      - Scenario (probe `rag-probe.ts` part b): a folder with `keep.md` ("Vacation is 20 days.") and `gone.md` ("Secret salary table for vacation planning."); index; delete `gone.md`; index again; `retrieveContext("salary vacation")` → today hits still come from `gone.md`. After: only `keep.md`.
      - After a pass over every configured source completes without an abort, `indexSources` lists the scope's stored source ids through the vector store's `listByThread` (Task 1 (f)) and calls `deleteSource` for each id that no source produced in this pass (local file ids and URL ids alike). A pass that aborted or skipped a whole source (path missing, `web.fetch` absent) deletes nothing for that source's ids, so an unreadable mount does not wipe the index. A store without `listByThread` gets one `status.note("warn", "rag: store cannot list sources; deleted files stay indexed until reindex")`.
      - The package passes `contentHash` (SHA-256 of the source marker and the loaded bytes, so a file that moves to another source is re-stamped) to `replaceDocument`, so an unchanged file costs one read and one hash, and no embed (`rag/src/sources.ts:70-80` skip). The skip also requires the stored rows' `embedderId` to match, so a new embedder rebuilds (Task 1 (f)).
      - Ownership: chunks carry `metadata.ragIndexSource` (a digest of the source's path or URL); the purge deletes only records whose marker names a source enumerated in this pass. An empty but readable directory counts as enumerated. A source id that two sources produce is indexed from the first and skipped from the later one.
      - Up to `indexConcurrency` files (new config field, default 4, 1–32; `IndexSourcesOptions.concurrency`) are indexed at once, with store commits serialized; result counts are unchanged, and `IndexSourcesResult` gains `deleted`.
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
      - `packages/knowledge/rag/src/index-sources.ts`, `packages/knowledge/rag/src/index.ts`, `packages/knowledge/rag/src/config.ts` (`indexConcurrency`), `packages/knowledge/rag/src/sources.ts` (embedder check in the hash skip)
      - `packages/knowledge/rag/src/__tests__/rag.test.ts`, `packages/knowledge/rag/src/__tests__/package.test.ts`
      - `packages/hosts/host-builder/data/*` (regenerated), `packages/knowledge/CHANGELOG.md`
      - `scripts/compat-baseline/arnilo__prism-knowledge.txt` (additive config and result fields)
      - `scripts/limits-inventory.json`, `docs/limits.md` (regenerated)
      - `packages/knowledge/rag/README.md`, `CHANGELOG.md`
    - References:
      - stores-knowledge SK-14, stores-knowledge SK-P5; area simplification item "`rag:reindex` comment says it drops the cached promise; it does not" (`rag/src/index.ts:166-167`); probe `rag-probe.ts` part b
  - Test Cases to Write:
    - `deleted_file_is_purged_on_reindex` (the probe): fails today.
    - `unreadable_source_does_not_purge_its_files`.
    - `emptied_directory_purges_its_last_file`, `skipped_file_and_unrelated_records_are_kept`, `colliding_local_ids_are_rejected_not_overwritten`, `a_different_embedder_rebuilds_an_unchanged_file` (added from Task 1 (f)).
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

- [x] Task 12: The RAG chunker always advances by at least the non-overlapping part of the window
  - **Notes (executed 2026-12-16).** `chunkDocument` (`packages/knowledge/rag/src/chunk.ts:91–96`) now sets the next start to `max(start + minAdvance, end - overlap)` with `minAdvance = max(1, min(size - overlap, floor(size / 2)))`. `preferredEnd` is unchanged.
    - **Deviation from the Task 1 correction.** Task 1 proposed raising `preferredEnd`'s floor to `start + size - overlap` so the next start never passes `end`. At `overlap: 0` that floor is the window ceiling, so separator preference would disappear. Plain cuts would fall mid-word, and the Markdown section and heading tests (`rag.test.ts`, sizes 28/40 with overlap 0) would fail. Capping the minimum advance at `floor(size / 2)` keeps coverage, because `preferredEnd` never ends before `start + floor(size / 2)`. The next start therefore stays at or before `end`. The advance still equals `size - overlap` whenever `overlap >= size / 2`, which is the degenerate case the probe hits. The same cap also fixes a second slow case: overlap just under half the window with a separator at the midpoint used to advance about one character per chunk. Boundaries change only where the old rule advanced by less than `minAdvance`.
    - **Bound.** At most `ceil(length / minAdvance) + 1` chunks, which is `ceil(length / (size - overlap)) + 1` when `overlap >= size / 2`. The performance criterion below now states this.
    - **Tests.** In `packages/knowledge/rag/src/__tests__/rag.test.ts`, the helper `assertCoversAndBoundsOverlap` checks four things: every non-whitespace character is covered, each chunk's text equals `text.slice(start, end)`, starts strictly increase, and consecutive chunks overlap by at most `overlap`. `large_overlap_does_not_degenerate` is the probe. It produces 53 chunks over 21,678 characters, under the bound of 56. `chunks_cover_the_text_and_overlap_at_most_overlap` is a seeded property test over 300 random size, overlap and separator layouts (space, `\n`, `\n\n`, `\n# `), run through both `chunkText` and `chunkMarkdown`. A new midpoint-separator case at low overlap guards coverage. With `HEAD`'s `chunk.ts` restored temporarily, the probe and property tests failed (2 fail / 52 pass), and the midpoint case passed. That is expected, because the old rule already covered the text there.
    - **Verification.** RAG suite: 130 pass, 4 skip, 0 fail (15 files). `bun run typecheck` passed, and `biome check` reported no findings. No exports moved, so no baseline change is needed. No retired names, so no sweep. No limit was added; `resolveRagLimits` still accepts any `overlap < size`.
    - **Docs.** `CHANGELOG.md` `## [Unreleased]` Fixed gained a behavior-changing entry. The RAG README needs no change because the chunk options are unchanged.
  - Acceptance Criteria:
    - Functional:
      - `chunkText` (`rag/src/chunk.ts:91-92`) advances `start` to `max(end - overlap, start + min(size - overlap, floor(size / 2)))`. A window that `preferredEnd` cut at `start + size/2` (`:97-105`) therefore still moves forward by `size - overlap` when `overlap >= size / 2`, and by at least half a window otherwise. The next start never passes the previous `end`, so no content is skipped (amended at execution: see Notes).
      - Scenario (probe `rag-probe.ts` part c): size 1000, overlap 600, forty paragraphs of 540 `x` plus `\n\n` (21.7K characters) → today `chunk count exceeds 2048` (about 50 chunks expected; the window advanced one character at a time). After: at most `ceil(21_720 / 400) + 1` chunks, every character covered, and every consecutive pair overlapping by at most `overlap`.
      - `resolveRagLimits` keeps accepting `overlap < size` (`rag/src/limits.ts:63`); no new limit.
    - Performance: Chunk count is bounded by `ceil(length / min(size - overlap, floor(size / 2))) + 1`. That equals `ceil(length / (size - overlap)) + 1` when `overlap >= size / 2`.
    - Code Quality: One-line change plus a property test.
    - Security: n/a — a degenerate config no longer turns one document into 2,048 embed calls.
  - Approach:
    - Documentation Reviewed:
      - `packages/knowledge/rag/src/chunk.ts:30-105`, `rag/src/limits.ts:55-70`; probe `rag-probe.ts` part c
    - Options Considered:
      - Require `overlap <= size / 2` — rejected: rejects configs that work for text without separators; the advance rule fixes the cause.
    - Chosen Approach:
      - Guarantee a minimum advance, capped at half a window so it never passes the previous `end`. `preferredEnd`'s floor stays at the midpoint; raising it would remove separator preference at low overlap.
    - API Notes and Examples:
      ```ts
      const minAdvance = Math.max(1, Math.min(limits.chunkSize - limits.chunkOverlap, Math.floor(limits.chunkSize / 2)));
      start = Math.max(start + minAdvance, end - limits.chunkOverlap);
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

- [x] Task 13: Filtered retrieval over-fetches until `topK` hits survive the filter
  - **Notes (executed 2026-12-16).** `retrieveContext` (`packages/knowledge/rag/src/retrieve.ts`) wraps both legs in a `queryLegs(candidates)` closure and runs it in a round loop. A round queries the legs, reads tombstones, then fuses. It stops when there is no `filter`, after `MAX_FILTER_ROUNDS` (4), once the per-leg count reaches `maxFilterCandidates`, when every leg list is shorter than requested, or when `countFilterMatches` (tombstone guard plus `matchesFilter`, stopping at `topK`) reaches `topK`. Otherwise the count grows ×4, capped at `maxFilterCandidates`. Assembly runs once, on the final round's fused list. Embedder checks, access recheck, rerank and rendering are unchanged. The user-metadata split moved into `userMetadataOf`, so the round check and `parseHit` use the same predicate. `rag.filter_rounds` is set on the `rag_request` span whenever `filter` is set.
    - **Deviation: tombstones are read every round, after the legs.** My first version read tombstones once, before the loop. The existing `access-recheck.test.ts` case "keeps multi-scope denial order and drops revoked or tombstoned stale hits" then failed, because it tombstones a record *during* the leg query. The guard must follow the legs. Each round re-reads tombstones, which adds one indexed read per scope per extra round on stores with lineage. The README states that cost.
    - **Deviation: limit resolution.** `resolveRagLimits` gains `maxFilterCandidates`. It defaults to `max(4_096, queryCandidates)`, following how `queryCandidates` defaults relative to `topK`, so a host that sets `queryCandidates` above 4,096 is not broken. An explicit value below `queryCandidates` throws `RagLimitError`. `RetrieveContextOptions.maxFilterCandidates` passes the value through. The package config has no `filter`, because `rag_search` and `context.build` never pass one, so no config key was added.
    - **Limits inventory.** I hand-added the `DEFAULT_MAX_FILTER_CANDIDATES` row (`ceiling`, `retrieveContext(query, { maxFilterCandidates })`). The scanner also flags `MAX_FILTER_ROUNDS`, so it got a `format` row explaining that it is the fixed schedule, not a limit. `--emit-docs` regenerated `docs/limits.md`, and the only changes were those two rows and the three counts (1311 constants: 656 policy / 93 ceiling / 562 format; knowledge 39/39). The 53 findings that remain are on other packages and were already there. The same applies to the 5 `limits-inventory.test.mjs` failures.
    - **Tests** (`rag.test.ts`, describe "filtered retrieval over-fetch (plan 261 Task 13)"). They use a ranked vector-only stub that records each requested `topK`:
      - `selective_filter_still_returns_top_k`: 2,000 chunks, legal at ranks 50, 150, …. It asks for `[20, 80, 320, 1280]` and returns the 5 best legal chunks in rank order.
      - `unfiltered_retrieval_is_one_round`: `[20]`.
      - "stops as soon as topK hits pass the filter": `[20]`.
      - `over_fetch_stops_when_the_store_is_exhausted`: a 30-row store asks `[20, 80]` and reports `rag.filter_rounds: 2`.
      - `over_fetch_respects_max_filter_candidates`: `[20, 80, 100]` with `maxFilterCandidates: 100`.
      - A `resolveRagLimits` validation case.
      - With `MAX_FILTER_ROUNDS` temporarily set to 1 (the old single round), the scenario, exhaustion and cap tests failed (3 fail / 3 pass).
    - **Verification.** `packages/knowledge`: 234 pass, 4 skip, 0 fail. `packages/hosts/host-builder`: 82 pass. `bun run typecheck` exited 0. `biome check` on the touched files reports only the existing import-order note in `retrieve.ts`; the imports were not touched.
    - **Baseline diff.** `release.mjs gate` still stops at the Anthropic/Bedrock coverage and `PRISM_TEST_POSTGRES_URL` evidence, so I called `runGates({ updateBaseline: true, packageName: "@arnilo/prism-knowledge" })` directly. Both changes are additive, are attributed to plan 261 Task 13, and remove nothing. `scripts/compat-baseline/arnilo__prism-knowledge.txt`:
      ```diff
      ~./rag RagLimits                 + readonly maxFilterCandidates: number
      ~./rag RetrieveContextOptions    + readonly maxFilterCandidates?: number
      ```
      I regenerated `packages/hosts/host-builder/data/api.json` (`bun scripts/host-builder-index.mjs`): the same two members, plus a new content hash.
    - **Already over budget, not caused by this task.** The same `runGates` call fails its tarball and kernel budgets. `@arnilo/prism-knowledge` packs to 137,568 B against a ceiling of 133,475 B (baseline 127,119 B + 5%). With `HEAD`'s `retrieve.ts` and `limits.ts` swapped back in it was already 136,741 B, so Tasks 11–12 caused the overrun and this task adds 827 B. `@arnilo/prism-extensions` and the kernel budgets are also red. I did not rebaseline. That belongs with the release cut (see Further Actions).
    - **Docs.** The RAG README "Cost, security, and failure behavior" section has a new "Filtered retrieval" bullet covering rounds, stop rules, cost, `maxFilterCandidates` and `rag.filter_rounds`. `CHANGELOG.md` `## [Unreleased]` Fixed has a behavior-changing entry. No retired names, so no sweep.
  - Acceptance Criteria:
    - Functional:
      - When `retrieveContext` has a `filter` (`rag/src/retrieve.ts:59, 217`), each leg queries `queryCandidates × 4^k` candidates for rounds `k = 0..3` and stops at the first round where at least `topK` fused hits pass `matchesFilter`, or where every leg returned fewer candidates than it asked for (the store has no more). The candidate count never exceeds `maxFilterCandidates` (new limit, default 4,096, host-set).
      - The tombstone guard is read after each round's legs, not once before the loop: a source tombstoned while a leg query runs is still dropped (amended at execution: see Notes).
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
      - Bounded geometric over-fetch inside the RAG package. `maxFilterCandidates` defaults to `max(4_096, queryCandidates)` and rejects explicit values below `queryCandidates`. The fixed round count `MAX_FILTER_ROUNDS` is a `format` row in the limits inventory (amended at execution).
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

- [x] Task 14: RAG reads are bounded before the body is in memory, through the hardened loaders
  - **Notes (executed 2026-12-16).**
    - **Shared capped reader.** `readCapped(source, maxBytes, label = "document")` lives in `packages/knowledge/rag/src/util.ts`. It takes a web `ReadableStream` or any `AsyncIterable<Uint8Array>` (a Node read stream). It stops at the first chunk past the cap. A web stream is cancelled through its reader. A Node stream is destroyed because leaving the `for await` loop calls `return()`. It then throws `RagLimitError("<label> exceeds N bytes")`. At most `maxBytes` plus one chunk is held, and the chunks are joined once.
    - **File loader.** `createFileResourceLoader({ maxBytes })` in `rag/src/loaders.ts` is a kernel `ResourceLoader` over local paths. It `stat`s the file, refuses a non-regular file (`RagValidationError`), and refuses one over the limit (`RagLimitError("document exceeds N bytes")`, the same message as before) without opening it. It then reads `createReadStream` through `readCapped`, passing the run's signal. `mediaTypeFor` moved here from `index-sources.ts`. The loader is a module export only. It is not re-exported from `rag/src/exports.ts`, because `indexSources` is its only caller and a public file loader was not in scope. So the public surface does not change.
    - **`indexSources`.** It builds one `createResourceDocumentLoader({ loader: createFileResourceLoader() })` and one `createWebFetchDocumentLoader({ fetcher })` per pass, which gives one loader per source kind. Its private `createFileLoader`, `createWebFetchLoader` and `mediaTypeFor` are deleted, along with the `readFile` import. The limit is `DEFAULT_MAX_DOCUMENT_BYTES` (1 MiB). That is the value the old path enforced through the parsers' `boundedDocument`, and the package config has no `maxDocumentBytes` key, so no option was added. A refused file is still a plan 246 Task 8 skip: `RagLimitError` is already skippable at the load stage.
    - **Behavior change for URL sources.** The hardened loader applies `publicWebUrl`. A configured source URL with an IP literal, a `localhost`/`.local` host or credentials, and a `web.fetch` result that is not `untrusted` or has empty Markdown, are now skipped files (`RagValidationError`) where before they were indexed. The CHANGELOG entry and the README say so. The existing `memory_rag_url_source_uses_web_fetch` package test still passes.
    - **Drive.** `readBody(response, maxBytes, label)` in `connectors/google-drive.ts` refuses a `Content-Length` over the cap: it cancels the body and throws before reading. Otherwise it reads `response.body` through `readCapped`. `driveBytes` uses it with "Drive file", and `boundText` uses it with "Drive response" and then decodes with `TextDecoder`, which replaces invalid bytes as `Response.text()` did. The messages are unchanged.
    - **Deviation: proving "no read" in `oversized_file_is_refused_before_reading`.** Bun's `spyOn(fs, "createReadStream")` does not intercept a named `node:fs` import (checked in a scratch test), so the test has no read counter. Instead the sparse 2 GiB file is set to mode 000. `stat` still works, but any read fails with EACCES and would be reported as "source could not be read". The asserted reason, `huge.md: document exceeds 1048576 bytes`, therefore proves the file was never opened. At `HEAD` this test fails with the EACCES reason. A second test, `file_that_grows_after_stat_is_still_bounded`, drives `readCapped` with an unbounded generator. It reads exactly 128 bytes against a 100-byte cap and checks the loader's happy path.
    - **Tests.** `rag.test.ts` has a new describe, "RAG reads are bounded before the body is in memory (plan 261 Task 14)", with `oversized_file_is_refused_before_reading`, `file_that_grows_after_stat_is_still_bounded` and `url_sources_use_the_hardened_loader` (a fetcher that returns `untrusted: false` gives one skip: "web fetcher returned an invalid untrusted document"). `google-drive.test.ts` has a new describe with `drive_body_past_max_bytes_is_cancelled` and `drive_content_length_over_limit_is_refused_without_reading`. The first uses an endless pull stream with no `Content-Length`: the body is cancelled and at most the cap plus two chunks are pulled, the extra one being the stream's high-water read-ahead. At `HEAD`, `arrayBuffer()` would never return on that stream.
    - **Verification.** `packages/knowledge/rag` passed 141 with 4 skipped and 0 failed. `packages/knowledge` passed 239 with 0 failed. The first run had 1 failure that did not repeat in two reruns (load). `packages/hosts/host-builder` passed 82. `bun run typecheck` exited 0. `biome check` is clean on the six touched files (`--write` fixed the import order and format of the two test files). For the surface gate, `bun scripts/release.mjs gate` still stops at the Anthropic/Bedrock coverage and `PRISM_TEST_POSTGRES_URL` evidence (see Task 13). So I ran `runGates({ version: "0.15.0", skipTarball: true, packageName: "@arnilo/prism-knowledge" })` directly. It passed with no baseline diff and no regeneration of `api.json`. No retired names, so no sweep. No new limit constants, so the limits inventory is unchanged.
    - **Docs.** The RAG README section "Cost, security, and failure behavior" has a new "Size checks before reads" bullet. `CHANGELOG.md` `## [Unreleased]` Security has a behavior-changing entry.
    - **Finding (not fixed, pre-existing).** `driveRequest`'s `peek` (`connectors/google-drive.ts`) still reads a whole 403 response body through `response.clone().text()` to look for `rateLimitExceeded`. That body is an error page, but it is not capped. See Further Actions.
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
      - `packages/knowledge/rag/src/index-sources.ts`, `packages/knowledge/rag/src/loaders.ts`, `packages/knowledge/rag/src/connectors/google-drive.ts`, `packages/knowledge/rag/src/util.ts` (capped reader; the file `ResourceLoader` is `createFileResourceLoader` in `loaders.ts`, a module export only)
      - `packages/knowledge/rag/src/__tests__/rag.test.ts`, `packages/knowledge/rag/src/__tests__/google-drive.test.ts` (tentative name: the existing Drive test file)
      - `packages/knowledge/rag/README.md`, `CHANGELOG.md`
    - References:
      - stores-knowledge SK-S4; area simplification item "RAG/index-sources.ts private loaders duplicate RAG/loaders.ts"
  - Test Cases to Write:
    - `oversized_file_is_refused_before_reading`: a sparse 2 GiB file at mode 000. The skip reason is the size refusal, not the EACCES a read would raise, so the file was never opened. (Amended at execution: Bun cannot spy on a named `node:fs` import, so the planned read counter was not possible; see Notes.)
    - `file_that_grows_after_stat_is_still_bounded` (added at execution): `readCapped` stops one chunk past the cap on an unbounded stream.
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

- [x] Task 15: A store dialect object and shared query builders in `store-codecs`
  - **Notes (executed 2026-12-16).**
    - **Dialect.** `store-codecs/src/dialect.ts` exports `StoreDialect`, `sqliteDialect`, `postgresDialect` and `sqlParams(dialect, initial?)`. `SqlParams.bind(value)` appends a value and returns its placeholder; `initial` lets a store continue numbering after parameters it already wrote. The dialect has `param`, `nullSafeEq`, `jsonText`, `jsonArrayHas`, `jsonHasKey`, `jsonMemberEquals`, `contains`, `limitOffset` and `ancestorsCte`. That is more than the four functions planned, because the two stores differ in more places than the plan listed: a JSON array containing a value (`json_each` vs `@>`, which binds a JSON array), a key present (`json_extract(…, ?)` vs `?`), a manifest member, substring match (`instr` vs `position`), and the branch walk CTE (SQLite's primary-key walk with `+parent.session_id`, Postgres's join on the current row). The value-taking functions bind through `SqlParams`, so no value is ever placed in the text. `jsonText` and `jsonMemberEquals` accept only identifier-shaped constant keys and throw otherwise.
    - **Deviation: no `now()`.** No store query reads a SQL clock: every timestamp is bound from JS. A `now()` member would have been dead code, so it was left out.
    - **Builders.** `store-codecs/src/query-builders.ts` exports `storeTables(qualify?)` (the table names by role: identity for SQLite, `qualifyTable(schema, …)` for Postgres), `tablePageQuery` (filters + owner columns + keyset cursor + `ORDER BY` + `LIMIT limit+1`, with the limit from `storePageLimit` unless the caller resolved one), and `toKeysetPage(page, rows, mapRow)`. Builders returning `PageSql` (`{ sql, params, limit, sortKey, idKey }`): `evaluationQuery`, `experimentReportQuery` (both keep the 1–1000 `EvaluationStoreError` check), `runFeedbackQuery` (`runFeedbackPageLimit`), `sessionRecordQuery`, `runQuery`, `agentEventQuery`, `toolCallQuery`, `usageQuery`, `retentionPolicyQuery`, `migrationQuery`, `sessionEntryQuery` (including the branch path) and `sessionListQuery`. `sessionSearchTail(params, tables, q)` returns everything after the search's `FROM … JOIN`. The FTS5/tsvector match CTE and the select list stay in each store, and their parameters are bound first so the numbering follows the text. `runFeedbackRunSql` and `runFeedbackDeleteSql` are the fixed-parameter feedback lookup and delete (they use `nullSafeEq`). Both stores' `readEntryBranch` uses `dialect.limitOffset`. The entry-cursor codec moved to an internal `entry-cursor.ts`, which the row mappers and the builders share.
    - **Stores.** Each store now runs a builder's SQL through a five-line `readPageOn` (SQLite: `db.query`, or `db.prepare` for entry pages as before; Postgres: `pool.query`). Deleted from both: `queryTable`, every `query*` filter body, the evaluation/experiment/feedback filter bodies, the list filter/cursor code and the search filter/cursor code. Also deleted: `DEFAULT_QUERY_LIMIT` (both), `mapSessionRow`/`mapRetentionRow`/`mapMigrationRow` (both), and the Postgres unused `events` table constant. `ownerScopeFilters` and `pushOwnerScopeFilters` stay in `session-delete.ts`, which still uses them. `buildOwnershipFilters`/`ownershipParams` stay in the stores only for `readEntryBranch`'s scope parameter, which Task 16 removes.
    - **Line count.** `store-sqlite/src/persistence.ts` went from 1,606 to 1,176 lines and `store-postgres/src/persistence.ts` from 1,827 to 1,359: 898 lines removed (`wc -l`). Added in `store-codecs`: `dialect.ts` 104, `query-builders.ts` 439, `entry-cursor.ts` 14, and `index.ts` shrank by 38 lines.
    - **Same SQL, checked against the stores themselves.** Before editing, a scratch script captured every statement both stores ran for 26 query shapes (evaluation, experiment, feedback, session records, entries plain/kind/empty/branch with and without scope, runs, events, tool calls, usage, retention, migrations, list, search with text, search with kind, empty search). It wrapped SQLite's `prepare`/`query` and gave Postgres a recording fake pool. After the change it reran the same capture and diffed the whitespace-normalized SQL and the bound parameters. All 52 statements match except these intended differences:
      - SQLite evaluation/experiment owner filter: `tenant_id IS ?` (bound `NULL` or the value) becomes `tenant_id IS NULL` / `tenant_id = ?`, as Postgres already wrote it. It matches the same rows, SQLite uses the column index for both forms, and the `NULL` parameters are no longer sent.
      - Postgres `searchSessions` kind filter with no text query: `k.kind = ANY($n::text[])` becomes `k.kind IN ($n, …)`, as SQLite and every other list filter write it. Postgres rewrites an `IN` list to `= ANY(ARRAY[…])`, so the plan does not change.
      - Two edge cases now agree: a SQLite search with an empty text `query` plus `kind` now applies the kind filter (Postgres already did, through `!q.query`), and an empty `status`/`type` list on `queryRuns`/`queryEvents` renders `1 = 0` (SQLite returned nothing from `IN ()`; Postgres raised a syntax error).
    - **Tests.** `store-codecs/src/__tests__/query-builders.test.ts` (new) has `builders_render_the_previous_sql`: 19 cases × 2 dialects against `__tests__/fixtures/query-builder-sql.json`, the captured SQL with the intended differences above. It also has `builders_bind_every_value` (no `v-…` value or cursor timestamp appears in the text, and the placeholder count equals the parameter count), a constant-key test, `limitOffset` numbering, and malformed-cursor rejection. The cases are in `__tests__/query-builder-cases.ts`. `__tests__/builder-parity-cases.ts` (new, the `owner-columns-cases.ts` pattern) seeds one fixture (3 sessions, 5 entries, 3 runs, events, tool calls, usage, evaluations, experiment reports, feedback) and runs 25 queries. Each query must return identical expected ids, both whole and paged one row per page. `stores_agree_through_shared_builders` runs it on SQLite in `parity.test.ts` and on live Postgres in `store-postgres/src/__tests__/postgres-integration.test.ts`, because `test:postgres` runs only `store-postgres/src`.
    - **Verification.** `bun run typecheck` exited 0 on all workspaces. `@arnilo/prism-extensions` `test` passed 1,605 with 97 skipped and 0 failed. Live Postgres (`podman` postgres:17, `PRISM_TEST_POSTGRES_URL=postgres://postgres:prism@localhost:5432/postgres env -u CLAUDECODE bun run test:postgres:run`) passed: extensions 117 including the new parity leg, hosts, and 5 phase 7/22 conformance tests. `@arnilo/prism-agent` passed 84 with 0 failed. `src/__tests__/docs.test.ts` passed 71. `bun scripts/retired-names.mjs` found 0 hits (no retired names, so no sweep). `bun scripts/host-builder-index.mjs --check` is fresh after regeneration. `biome check` is clean on the touched files.
    - **Compatibility baseline.** `bun scripts/release.mjs gate` still stops at the Anthropic/Bedrock coverage and `PRISM_TEST_POSTGRES_URL` evidence checks (see Task 13), so `runGates({ version: "0.15.0", skipTarball: true, packageName: "@arnilo/prism-extensions", updateBaseline })` was run directly. The diff is additive only, with 27 rows and 0 removed or changed, all under `./store-codecs`: `BoundSql`, `KeysetQuery` (exported so `tablePageQuery`'s signature names no hidden type), `PageSql`, `SqlParams`, `StoreDialect`, `StoreTables`, `agentEventQuery`, `evaluationQuery`, `experimentReportQuery`, `migrationQuery`, `postgresDialect`, `retentionPolicyQuery`, `runFeedbackDeleteSql`, `runFeedbackQuery`, `runFeedbackRunSql`, `runQuery`, `sessionEntryQuery`, `sessionListQuery`, `sessionRecordQuery`, `sessionSearchTail`, `sqlParams`, `sqliteDialect`, `storeTables`, `tablePageQuery`, `toKeysetPage`, `toolCallQuery`, `usageQuery`.
    - **Limits inventory.** These rows were edited by hand, because `--update` would also rewrite rows from other uncommitted work. Removed: the two `persistence.ts#DEFAULT_QUERY_LIMIT` rows (store-sqlite, store-postgres). Added: `query-builders.ts#DEFAULT_EVALUATION_PAGE_SIZE` (policy, 100, `EvaluationStore.query({ limit })`) and `#MAX_EVALUATION_PAGE_SIZE` (format, 1000, the `EvaluationQuery` contract's 1–1000 page). `docs/limits.md` was regenerated with `--emit-docs`, and its diff is exactly those rows and the counts. The inventory went from 57 to 53 findings. The remaining 53 belong to other work: advisor, coding, driver-kit, keyring, `MAX_RETENTION_CURSOR_BYTES` from Task 6, and more. They keep 4 `scripts/limits-inventory.test.mjs` tests red, as before this task.
    - **Docs.** `packages/extensions/store-codecs/README.md` has a new "Store dialect and query builders" section with one example and a "Query builders" row in the export table. `CHANGELOG.md` `## [Unreleased]` has an Added entry (the exports) and a Changed entry (shared store queries and the differences above).
    - **Tooling note.** `biome check --write packages/extensions/store-codecs/src/` reformatted files beyond this task (import order and formatting only). Pass `biome` file paths, not directories (see the memory note on the `biome --write` dirs trap).
    - **Findings for Task 16.** The `queries.ts` module of each store is now almost empty: every `query*` method is one line over `readPageOn`. Task 16's `StoreDriver` should take a `PageSql`/`BoundSql` directly, for example `all(sql, params)`. When Task 16 removes `readEntryBranch`'s `scope` parameter, delete each store's `buildOwnershipFilters`/`ownershipParams` with it: they have no other caller. The Postgres search hit still has no `messageCount` (see Task 10). The builders make adding it a store-local select change.
  - Acceptance Criteria:
    - Functional:
      - `@arnilo/prism-extensions/store-codecs` exports `StoreDialect` and two instances, `sqliteDialect` and `postgresDialect`, with: `param(index)` (`?` / `$n`), `nullSafeEq(column, param)` (`IS` / `IS NOT DISTINCT FROM`), `jsonText(column, key)` (`json_extract(…, '$.key')` / `… ::jsonb ->> 'key'`), `jsonArrayHas`, `jsonHasKey`, `jsonMemberEquals`, `contains`, `limitOffset` and `ancestorsCte`. (Amended at execution: no `now()`, because no query reads a SQL clock; the extra members are the other places the two stores' text differs. See Notes.)
      - Shared builders return `{ sql, params }` for: the evaluation, experiment, feedback, entry, run, event, tool-call, usage and session filters; `queryTable` (keyset paging with Task 3's limit); `listSessions` and `searchSessions` filter and order clauses (the FTS/tsvector match stays per dialect). Both stores call them; their own copies are deleted.
      - Every query of both stores returns the same rows in the same order as before. The existing parity test (`store-codecs/src/__tests__/parity.test.ts`) gains a builder leg that renders each builder for both dialects and runs it against SQLite and (live) Postgres fixtures with identical expected ids.
    - Performance: No query plan changes: the rendered SQL for each query equals today's text up to whitespace for SQLite, and for Postgres up to parameter numbering; the task note lists any intended difference.
    - Code Quality: About 900 duplicated lines removed (counted in the note with `wc -l` before and after). The dialect is data plus small functions, one per place the two dialects spell a query differently; no ORM, no query DSL beyond the shapes both stores already write.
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

- [x] Task 16: Each SQL store is split into session, ledger, evaluation and query modules; lifecycle, leases, checkpoints and migrations share one implementation
  - **Notes (executed 2026-12-16).**
    - **Driver.** `store-codecs/src/driver.ts` exports `StoreDriver`: `dialect`, `run(sql, params)` (answers `{ changes }`), `all`, `get` and `transaction(fn)`. `store-sqlite/src/driver.ts` (`createSqliteDriver(db)`, statements through the cached `db.query`; `transaction` holds `BEGIN IMMEDIATE` and queues the next `transaction` on the same driver) and `store-postgres/src/driver.ts` (`createPostgresDriver(pool)`; `transaction` checks out one client, and a nested call joins it; `retryingSetup` is the standalone stores' table setup that is not cached after a failure, moved from the two `ensureReady` copies) implement it.
    - **Shared stores.** `store-codecs/src/lease-store.ts` (`createSqlLeaseStore`), `checkpoint-store.ts` (`createSqlCheckpointStore`) and `lifecycle-store.ts` (`createSqlLifecycleStore`) are the one implementation. The store wrappers keep their names and signatures and are 13–31 lines each: `leases.ts`, `checkpoints.ts` and `lifecycle.ts` in both stores went from 141/192/315 (SQLite) and 152/209/316 (Postgres) lines to 25/31/13 and 21/27/19. The SQLite schema helpers (`ensureSqliteLeasesSchema`, `ensureSqliteCheckpointsSchema`) stay, since migration 016 uses them. The lease statements keep each dialect's own clock arithmetic (`julianday`/`strftime` vs `CURRENT_TIMESTAMP + interval`). Both statement sets use numbered parameters (`?n` / `$n`) bound in one order. The lifecycle store takes the store's session delete (`deleteSession`). It also takes an optional `lockSession(tx, id)`: Postgres runs it inside `driver.transaction` before a session hold insert (`lockPostgresSessionRow` now takes a `StoreDriver`); SQLite passes none and inserts in autocommit, as before. Postgres-only spellings stay explicit: the parenthesized conflict target, the `bigint` quota arithmetic, `::text` on `IS NULL` parameters, `::jsonb`/`::timestamptz` checkpoint casts and `COLLATE "C"` on the key-prefix range. Internal `timestamps.ts` decodes Postgres `Date`s and keeps SQLite's stored text.
    - **Intended differences (all row-identical).** The SQLite checkpoint upsert reads the row back with `RETURNING *` instead of a second `SELECT`. The Postgres checkpoint category filter is `IN (…)` (was `= ANY($n::text[])`). The legal-hold listing uses `COALESCE` on SQLite too (was `IFNULL`; same function). Postgres binds the retention cutoff twice instead of reusing one `$n`.
    - **Migrations.** `SQLITE_MIGRATION_STEPS` and `POSTGRES_MIGRATION_STEPS` map each step name to DDL text or a function. `runSqliteMigrationStep` / `runPostgresMigrationStep` look a name up with `Object.hasOwn` (so `toString` or `constructor` is unknown too) and throw `Unknown migration step: <name>`. The two `if` chains are gone.
    - **Module split.** `persistence.ts` is now a composition over a context (`store-context.ts`: connection, driver, tables, limits, options, row mappers): SQLite 1,176 → 121 lines, Postgres 1,359 → 201. New modules per store: `session-store.ts` (412 / 389: append, appendMany, list, get, branch reads, delete, session records, metadata merge), `session-search.ts` (297 / 258: list and search pages, latest-leaf lookups), `ledger.ts` (162 / 126), `evaluations.ts` (157 / 168), `queries.ts` (110 / 108), and Postgres `append-statements.ts` (227: the one-statement append/appendMany builders and owner-column updates). The plan named four modules. `session-search.ts`, `append-statements.ts` and `store-context.ts` were added because the session module would otherwise pass 500 lines.
    - **Deviation: what the per-store modules take.** `queries.ts` and `evaluations.ts` page through the driver (`readPageOn(driver, page, mapRow)` passes a builder's `PageSql` to `driver.all` as is). The session and ledger modules keep the native handle. SQLite's appends and ledger writes are synchronous `db.transaction`s (and `appendRun`/`appendEvent`/… return `void`, which callers rely on), and an async driver transaction over one `bun:sqlite` connection could interleave another caller's statements. Postgres appends are single CTE statements and need no transaction. SQLite entry pages keep `db.prepare` (uncached, as before), because their text varies with the filter.
    - **`readEntryBranch`.** Takes the query only. The seed-row owner clause, the extra parameters, and each store's `buildOwnershipFilters`/`ownershipParams` are deleted. `sqlite-persistence.test.ts` `branch_read_results_unchanged` used to call the second argument through a cast. It now asserts `readBranchPath.length === 1` and checks the same three scope cases through `queryEntries({ sessionId, leafId, …scope })`, the scoped branch path Task 1 (e) said to keep.
    - **`HARD_MAX_HOLD_REASON_BYTES`.** The `@deprecated` note is replaced by a description: the largest legal-hold `reason` in UTF-8 bytes, which `assertHoldReason` enforces.
    - **Tests.** `store-codecs/src/__tests__/shared-store-cases.ts` (new) is `assertSharedStoresConform`: leases (acquire, same-scope miss, foreign-scope `ERR_PRISM_LEASE_CONFLICT`, renew, wrong token, release, fencing token 2 after release), checkpoints (save shape, a JSON string value, stale version/fence/expected version, foreign scope as CAS miss and as load/delete miss, `createdAt` kept on update, key-prefix paging, category filter, delete), and lifecycle (hold put/list/filter/export, foreign release refused, discovery paging that skips the held session, named candidates, release then delete, quota set/consume/exhaust/lower-below-used/get). `lifecycle_suite_passes_on_both_stores_through_shared_implementation` runs it on SQLite in `parity.test.ts` and on live Postgres in `postgres-integration.test.ts`. `store-codecs/src/__tests__/structure.test.ts` (new) has `store_modules_stay_under_500_lines` (every `.ts` in `store-sqlite/src`, `store-postgres/src` and `store-codecs/src`, except `ddl.ts` ×2, `event-source.ts` 841 and `persistence-schema.ts` 1,480, which are DDL text, the schema model and the Task 8–9 event source), `persistence.ts` under 400 lines, the wrappers hold no statement of their own, `unknown_migration_step_still_throws` (both runners, including inherited names), and every contract step has a runner (all SQLite steps applied in order to an empty database; every Postgres step but 017 sends its DDL, and 018 is a no-op). `store-sqlite/src/__tests__/driver.test.ts` (new) covers run/all/get and transaction commit, rollback and queueing.
    - **Bracketing.** Before any edit: `store-codecs store-sqlite workflows` 403 pass. Live Postgres was 117 pass after Task 15. After the shared stores, after the SQLite split and after the Postgres split, the same suites stayed at 403 and 117 with 0 fail. The only failure along the way was the scope-argument test above.
    - **Verification.** `bun run typecheck` exited 0. `@arnilo/prism-extensions` `test`: 1,613 pass, 98 skip, 0 fail. Live Postgres (`podman` postgres:17 on 127.0.0.1:55516, `env -u CLAUDECODE bun run test:postgres:run`): extensions 118 pass (adds the shared-store leg), hosts 2, phase 7/22 conformance 5, 0 fail. `@arnilo/prism-agent`: 84 pass. Conformance, persistence-contract and public-export tests: 76 pass. `src/__tests__/docs.test.ts`: 71 pass. `bun scripts/retired-names.mjs` found 0 hits (no name retired, so no sweep). `bun scripts/host-builder-index.mjs --check` is fresh after regeneration (the rewrite also carries other uncommitted work's changes in `data/`).
    - **Cognitive complexity** (Biome `noExcessiveCognitiveComplexity`, threshold 1, scratch config; Biome scores each nested function on its own). Before: SQLite `persistence.ts` had 30 functions scoring above 1, total 236, worst 30 (`readEntryBranch`); Postgres had 29, total 242, worst 27 (`append`). After: SQLite `persistence.ts` has 2 (total 5) and Postgres has 6 (total 26, `poolErrorLogger` and pool setup). The moved functions keep their scores: `session-store.ts` totals 131 / 117 (worst 27), `session-search.ts` 40 / 35, `evaluations.ts` 43 / 43, `ledger.ts` 2 / 0, `append-statements.ts` 10. The shared `lifecycle-store.ts` totals 105, `checkpoint-store.ts` 84 (worst 27, `saveCheckpoint`) and `lease-store.ts` 26.
    - **Performance.** No statement changes beyond the differences listed. `scripts/budget-gate.test.mjs` passes its timing gates. Its tarball/kernel, export-count and non-null budgets are red from earlier work: kernel +76,912 B and `@arnilo/prism-extensions` exports +216, of which this task adds 9; `store-codecs` non-null 29 vs 12, of which this task adds 0. These are the rebaseline items in Further Actions (Task 13).
    - **Compatibility baseline.** `bun scripts/release.mjs gate` still stops at the evidence checks (see Task 13), so `runGates({ version: "0.15.0", skipTarball: true, packageName: "@arnilo/prism-extensions", updateBaseline })` was run directly. The diff is additive only: 9 rows, 0 removed or changed, all under `./store-codecs`: `SqlCheckpointStoreOptions`, `SqlLeaseStoreOptions`, `SqlLifecycleStoreOptions`, `SqlSessionDeleteOutcome`, `StoreDriver`, `createSqlCheckpointStore`, `createSqlLeaseStore`, `createSqlLifecycleStore`. The `create{Sqlite,Postgres}{LeaseStore,CheckpointStore,PersistenceLifecycle}` rows are unchanged.
    - **Limits inventory.** Hand-removed the four `checkpoints.ts#DEFAULT_QUERY_LIMIT` / `#MAX_QUERY_LIMIT` rows (store-sqlite, store-postgres). The shared checkpoint store uses `DEFAULT_LIFECYCLE_PAGE_SIZE` (100) and `DEFAULT_MAX_STORE_PAGE_SIZE` (500), which are already listed. `docs/limits.md` was regenerated with `--emit-docs`, and its diff is exactly those four rows and the counts. The inventory is back to 53 findings, all from other work.
    - **Whole-plan verification (2026-12-16).** `bun run build:core` passed, as did `bun run typecheck`, extensions (1,613 pass), knowledge (239), prism-agent (84), the three conformance/contract files (76), the live Postgres leg (118 + 2 + 5), `retired-names.mjs --generate` with `retired-names.test.mjs` (7; the regeneration adds the names Task 5 retired), `host-builder-index.mjs --check` (fresh) and `docs.test.ts` (71). Still red:
      - `bun scripts/release.mjs gate` stops at the evidence checks (Compromises Made).
      - `limits-inventory.mjs` reports 52 findings, none from this plan's files. Task 6's unlisted `MAX_RETENTION_CURSOR_BYTES` got its row (format, 4096) by hand at plan end, with `docs/limits.md` regenerated.
      - `env -u CLAUDECODE bun run test` exits 1 (5 of 9 stages). Reviewed, its 26 failing tests are outside this task: budgets (Further Actions); the limits inventory; `per_run_cost_growth_is_bounded`; the host-surface allowlist; the network-free guard; `dead-export-verify` (`isNodeTimeoutError`); e2e coverage (a coding `approval.test.ts` that no longer exists); `biome lint .` (store-jsonl, governance, mcp-server, a pre-existing non-null pair in `store-sqlite/src/migrations.ts`); the phase-54/package-truth evidence file (already modified by other work); `host_builder_eval_criteria_preregistered` (the `api.json` regeneration moves the lock, which is re-registered at release); and the memory/RAG Postgres suites, which need `pgvector`, absent from the plain `postgres:17` container that run used.
    - **Docs.** `packages/extensions/store-codecs/README.md` has a new "Store driver and shared stores" section with one example and a "Shared stores" export row. `CHANGELOG.md` `## [Unreleased]` has an Added entry (the exports) and a Changed entry ("Store modules", internal; the `readBranchPath` second argument and the checkpoint `RETURNING` read).
  - Acceptance Criteria:
    - Functional:
      - `createSqlitePersistence` and `createPostgresPersistence` become compositions of four modules each — `session-store.ts` (append, list, get, branch reads, delete), `ledger.ts` (runs, tool calls, usage, events), `evaluations.ts` (evaluations, experiments, feedback), `queries.ts` (the `query*` methods) — taking a small driver (`run(sql, params)`, `all`, `get`, `transaction`) and the Task 15 dialect. `persistence.ts` in each store is under 400 lines. (Amended at execution: `session-search.ts`, `store-context.ts` and Postgres `append-statements.ts` were added to keep each module under 500 lines. The modules take a context holding both the driver and the native handle. Queries and evaluations page through the driver, while SQLite's synchronous session and ledger transactions stay on `db`. See Notes.)
      - `lifecycle.ts`, `leases.ts` and `checkpoints.ts` of the two stores are replaced by one implementation each in `store-codecs` over the same driver and dialect; the store packages keep their exported constructor names (`createSqliteLeaseStore`, `createPostgresLeaseStore`, …), which become one-line wrappers that pass the driver.
      - The migration runners dispatch through a `name → step` map (DDL string or function) instead of the `if` chains (`store-sqlite/src/migrations.ts:51-66`, `store-postgres/src/migrations.ts:45-59`); an unknown step still throws.
      - `readEntryBranch(query, scope?)` (`store-sqlite/src/persistence.ts:546`, `store-postgres/src/persistence.ts:458`) loses its unused `scope` parameter (the kernel calls `readBranchPath(query)` only, `src/contracts-core/session.ts:73`). Each store's `buildOwnershipFilters`/`ownershipParams`, which only that parameter uses after Task 15, are deleted with it. The `query*` methods are already one line each over the Task 15 builders (`readPageOn`), so the driver's `all(sql, params)` takes a builder's `BoundSql` as is.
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
      - `packages/extensions/store-codecs/src/{driver,lifecycle-store,lease-store,checkpoint-store}.ts`: new; `packages/extensions/store-codecs/src/lifecycle.ts`; internal `timestamps.ts` (amended at execution)
      - `packages/extensions/store-{sqlite,postgres}/src/{driver,store-context,session-search}.ts`: new; `store-postgres/src/append-statements.ts`: new; `store-postgres/src/session-delete.ts` (`lockPostgresSessionRow` takes a `StoreDriver`) (amended at execution)
      - `scripts/limits-inventory.json`, `docs/limits.md` (four `checkpoints.ts` rows removed) (amended at execution)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive `StoreDriver` and shared constructors; no removal expected — any removal is attributed in the note)
      - `packages/hosts/host-builder/data/api.json`
      - `packages/extensions/store-codecs/README.md`, `CHANGELOG.md`
    - References:
      - stores-knowledge SK-C1; area simplification items (lifecycle/leases/checkpoints near copies; migration if-chains; `readEntryBranch` scope; `HARD_MAX_HOLD_REASON_BYTES` comment); REPORT §5, §6.1
  - Test Cases to Write:
    - `lifecycle_suite_passes_on_both_stores_through_shared_implementation`.
    - `unknown_migration_step_still_throws`.
    - `store_modules_stay_under_500_lines` (a size check in `store-codecs/src/__tests__/structure.test.ts`, new). (Amended at execution: `ddl.ts`, `store-postgres/src/event-source.ts` and `store-codecs/src/persistence-schema.ts` are exempt, as DDL text, the Task 8–9 event source and the schema model.)
    - `store-sqlite/src/__tests__/driver.test.ts` (new): the SQLite driver's run/all/get and transaction commit, rollback and queueing (added at execution).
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

- (Tasks 13, 15, 16; P2) The compatibility baseline was regenerated with a direct `runGates({ version: "0.15.0", skipTarball: true, packageName: "@arnilo/prism-extensions", updateBaseline })` call, because `bun scripts/release.mjs gate` stops at the release-evidence checks (Anthropic/Bedrock coverage and recorded `PRISM_TEST_POSTGRES_URL` evidence) before it reaches the baseline. Implications: the full gate has not run on this plan's tree. The next release cut must run it end to end, with fresh evidence, before publishing.
- (Task 16, P3) The per-store session and ledger modules keep the native handle (`db` / `pool`) next to the driver. SQLite appends and ledger writes are synchronous `db.transaction`s, and the ledger methods return `void`. An async driver transaction over one `bun:sqlite` connection could let another caller's statements join it. Implications: only the lease, checkpoint and lifecycle stores and the query pages are written once; `session-store.ts`, `session-search.ts`, `ledger.ts` and `evaluations.ts` remain two copies whose SQL differs (FTS5 vs tsvector, a SQLite transaction vs one Postgres CTE statement).
- (Task 16, P3) `store_modules_stay_under_500_lines` exempts `store-sqlite/src/ddl.ts` (743), `store-postgres/src/ddl.ts` (857), `store-postgres/src/event-source.ts` (841) and `store-codecs/src/persistence-schema.ts` (1,480). Implications: the event source and the schema model are still large single modules.

Recorded in plans/backlog.md.

## Further Actions

- (Task 13, low; P3) Store-side metadata filter for RAG retrieval: add a metadata predicate to `VectorQuery` (memory core) and push it into the memory and Postgres vector stores, so a selective filter costs one query instead of up to four rounds of up to `maxFilterCandidates` rows. Do it only if the over-fetch shows up in real latency or store load; it changes `packages/memory/**` and every vector store.
- (Task 13, release cut; P2) Bundle and kernel size budgets in `scripts/budgets.json` are red: `@arnilo/prism-knowledge` is at 137,568 B packed against a 133,475 B ceiling, mostly from Tasks 11–12, and `@arnilo/prism-extensions` and the kernel are over too. Rebaseline them with reasons at the next release cut, as plan 252 did for 0.15.0.
- (Task 14, low; P3) Cap the Drive 403 `peek` (`packages/knowledge/rag/src/connectors/google-drive.ts`, `driveRequest`/`peek`): it reads the whole cloned error body to look for `rateLimitExceeded`. Reading it through `readCapped` with a small cap (for example 64 KiB, treating an over-cap body as "not a rate limit") would bound the last unbounded Drive read. Low priority, because the body is an authenticated Drive error page and not document content.
- (Task 16, release cut; P2) The same rebaseline covers the export-count and non-null budgets. `@arnilo/prism-extensions` exports are at 1,807 against 1,591; this plan's Tasks 15–16 add 36 of them (27 + 9 `./store-codecs` rows). `store-codecs/src` non-null assertions are at 29 against 12. Rebaseline with reasons at the release cut, or remove the assertions first.
- (Task 16, low; P3) Share the evaluation, experiment and feedback stores. `store-sqlite/src/evaluations.ts` and `store-postgres/src/evaluations.ts` differ only in placeholders and the driver call. A `createSqlEvaluationStores(driver, tables, options)` in `store-codecs` would remove the last near-identical copy; the SQLite `resolveRun` lookup would become async, which `prepareRunFeedback` already accepts.
- (Task 16, low; P3) Split `store-postgres/src/event-source.ts` (841 lines) into subscription, ledger-append and sweep modules, and drop its exemption from `store_modules_stay_under_500_lines`.
- (Tasks 10, 15, 16; P3) Postgres `searchSessions` hits still carry no `messageCount` (SQLite's do). Add it to the Postgres search select list (one `COUNT(*)` per page row, as SQLite's display statement does) and to the builder parity cases.

Recorded in plans/backlog.md.
