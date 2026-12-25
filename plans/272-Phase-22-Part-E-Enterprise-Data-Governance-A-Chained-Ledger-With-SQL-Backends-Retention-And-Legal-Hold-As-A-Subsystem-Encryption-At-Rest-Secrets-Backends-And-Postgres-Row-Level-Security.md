# Phase 22 Part E — enterprise data governance: a chained ledger with SQL backends, retention and legal hold as a subsystem, encryption at rest, secrets backends, and Postgres row-level security

## Objectives

- **Tamper-evident ledger at append, tenant-wide export, SQLite/Postgres backends (REPORT §7.2 row; the "chain at append" part of `ext-policy G6`).** The governance ledger is chained only when exported (`packages/extensions/governance/src/policy/audit-export.ts:6-18`, `:208`); at rest the file ledger is plain JSON lines (`policy/store.ts`), so an edit before export is invisible. No adapter turns a `PolicyDecisionStore` (`policy/types.ts:81-84`) into the exporter's `AuditPageSource` (`audit-export.ts:75-77`; `git grep AuditPageSource` finds only its declaration and the exporter). The only stores are memory and a single-process file (`audit.ts`; plan 259 Task 3 keeps the file store single-process and names this plan for a multi-process ledger).
- **Legal hold and retention as a subsystem (REPORT §7.2 row).** `prism_retention_policies` has no writer (`stores-knowledge SK-18`; the table at `packages/extensions/store-codecs/src/persistence-schema.ts:448-461`, its `archive_store` column unused), `applyRetention` is called only by hosts, and holds are checked only where plans 241 Task 8 and 261 Task 6 put them. This plan stores policies, applies them in a host-called sweep that honors session `expires_at` (`persistence-schema.ts:235`), archives before delete through `archiveStore`, and checks holds in every store delete path.
- **Encryption at rest (REPORT §7.2 row).** No store encrypts content; only redaction exists. A codec seam in the shared row mappers (`createSessionRowMappers`, `store-codecs/src/index.ts:153-193`) encrypts message, event and data columns with per-tenant data keys wrapped by the host's `HostKms` (`packages/extensions/keyring/src/kms.ts:10-14`), which today nothing calls (`encryptWithHostKms`/`decryptWithHostKms` are only exported, `keyring/src/index.ts:76-77`; `ext-policy S8`: "no KMS-backed backend is wired"). The keyring's own encrypted vault gains a `HostKms` mode (the area's keyring bullet).
- **Secrets backends: Vault, AWS, GCP (REPORT §7.2 row).** The credentials slot resolves `env:` and `keyring:` refs only (`src/packages/schema.ts:63`, `SECRET_REF`). Remote secret managers are reached by mapping `keyring:` names to backend locations in the keyring package, so no new ref scheme enters the kernel.
- **Postgres row-level security option (REPORT §7.2 row, area bullet).** With owner columns written (plan 246) and ownership end to end (plan 254), a Postgres store can run every statement under a per-transaction tenant with shipped policies.
- **The remaining store bullets of `areas/stores-knowledge.md` "Feature suggestions":** operational settings in JSON config (statement and query timeouts, an `AbortSignal` on `append`, pool and query metrics, a read pool) and an event stream for analytics (an `AgentEventSource` over SQLite and an all-runs tail for change-data-capture; per-run NOTIFY payloads are plan 246 Task 4).
- **An object-store or Redis session store, owner-gated (area bullet "Missing and larger"; no §7 row).** Task 17 opens with the owner's decision, because it adds a new driver and a new package subpath; on a no it closes without code.

## Expected Outcome

- Every ledger record carries `sequence`, `previousDigest` and `digest` per tenant, written at append. `verifyPolicyLedger` detects an edited, removed, reordered or inserted record. `policyDecisionAuditSource(store)` feeds `createAuditExporter`, and a tenant-wide export drains all of a tenant's users.
- `@arnilo/prism-extensions/store-sqlite` and `store-postgres` provide a `governance.ledger` service (a chained `PolicyDecisionStore` over a new `prism_policy_decisions` table, safe across processes); governance uses it with `audit: { store: "service" }`.
- `lifecycle.putRetentionPolicy`/`deleteRetentionPolicy` write `prism_retention_policies`; `lifecycle.sweep()` applies every stored policy and every expired session, archives through a host `RetentionArchive` when the policy names one, and never deletes a held resource. Every store delete path (sessions, retention, checkpoints, event cleanup and sweep, crypto-shred) checks holds for its resource kind.
- `createSqlitePersistence({ encryption })` / `createPostgresPersistence({ encryption })` (and the package entries, through a `persistence.kms` service) store `message`, `event`, `data` and `summary` as AES-256-GCM envelopes under a per-tenant data key wrapped by `HostKms`; keys rotate; `destroyTenantKeys` crypto-shreds a tenant unless a hold exists.
- The keyring's `file` backend can wrap its vault key with `HostKms` instead of a passphrase.
- `keyring({ remote: { openai: { backend: "vault", path: "kv/data/prism/openai", field: "key" } }, backends: { vault: { address, auth } } })` makes `keyring:openai` resolve from Vault; AWS Secrets Manager and GCP Secret Manager work the same way, each SDK loaded only when configured.
- `createPostgresPersistence({ rowLevelSecurity: { tenant } })` refuses to open unless RLS is in force for its role, runs each statement with `prism.tenant_id` set for that transaction, and passes plan 254's two-principal leg with every application-level scope filter disabled in a test build.
- Store JSON config accepts `statementTimeoutMs`, `queryTimeoutMs`, `lockTimeoutMs` (Postgres), `busyTimeoutMs` (SQLite), and a `readUrl` ref; `persistence.metrics()` reports pool and query counters; `SessionAppendOptions.signal` aborts an append before it is sent.
- `createSqliteAgentEventSource` passes `agentEventSourceConformance`; both SQL stores offer `events.tail({ tenantId, after })` across runs.

This plan implements roadmap **Phase 22 Part E** (entry written by plan 268 Task 2; Phase 22 does not exist in `roadmap.md` until that task lands). **Released after 0.15.0; no version bump or publish.** It adds one optional field to a kernel contract (`SessionAppendOptions.signal`, Task 15) and depends on many in-flight store plans whose landed shapes the later tasks build on, so **Task 1 is the phase review**, with the kernel-placement proof for that field. It creates no package subpath: the ledger stores live in the store packages, the codec seam in `store-codecs`, the backends in `keyring`. It adds three optional peer dependencies to `@arnilo/prism-extensions` (`@aws-sdk/client-secrets-manager`, `google-auth-library`, and none for Vault), each imported only by its backend.

Dependencies: plan 241 Tasks 7–8 (export offset; one scoped, hold-checked delete per store); plan 246 Tasks 1–2 and 4 (owner columns and migration 014; keyed NOTIFY wakes); plan 259 Tasks 3 and 11 (file ledger torn-tail repair and per-owner index; keyring AAD envelopes v2, DEK zeroing); plan 261 Tasks 4–6, 8, 15–16 (migrations 015–016; retention discovery by last activity with fail-closed policy fields; `events.sweep()`; the `StoreDialect`, the shared driver and the shared lifecycle in `store-codecs` — this plan's SQL lands once in the shared modules, not twice); plan 254 Tasks 2, 4, 10, 12 (`SessionContext.ownership`, namespaced keyring refs, tenant ledger query, the two-principal conformance leg); plan 244 Tasks 1 and 3 (ledger record ids; keyring write lock); plan 269 (Task 2's store migration adding `trace_id` to `prism_runs`, which runs before this plan; and the session export format: Task 8's archive uses it if landed, else the store's own JSONL entry export, decided in Task 1). Migration numbers are not fixed here. This plan's three migrations take the next free numbers after plans 246 (014), 261 (015–016) and 269 Task 2, in this order: the **ledger migration** (Task 4, `prism_policy_decisions`) first, the **hold-expiry migration** (Task 6, `prism_legal_holds.expires_at`) second, and the **data-key migration** (Task 10, `prism_data_keys`) third. Each is one step with its own number, `PERSISTENCE_SCHEMA_VERSION` rises by one per step, and Task 1 records the numbers actually free. **Recorded by Task 1: 021 `policy_decisions`, 022 `legal_hold_expiry`, 023 `data_keys`, plus a fourth, 024 `event_position` (Task 16's cross-run tail).**

Not planned here, with the reason:
- Retention fields `maxEntriesPerSession`, `maxTotalBytes`, `appliedKinds` stay refused with `ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED` (plan 261 Task 6). Trimming entries inside a session breaks branch parent chains, and a byte cap needs a per-session size the stores do not keep. **Owner decision:** keep them refused, or remove them from the kernel `RetentionPolicy` (`src/contracts-core/persistence.ts:255-266`) in a later plan.
- Session export/import and a JSONL migrator: plan 269. ACL-aware `rag_search`: plan 254 Task 9. RAG background indexing and connectors: plan 274.

Cost knobs (each stated in its README): chained append adds one digest and, for SQL stores, one row lock per tenant per decision; the sweep deletes only when the host calls it; archive-before-delete adds one archive write per deleted session; encryption adds one AES-GCM operation per encrypted column per row and one KMS unwrap per tenant key per cache period (default 5 minutes), and turns full-text search over message bodies off; remote secrets add one backend request per name per cache period (default 5 minutes); RLS adds a `BEGIN`/`set_config`/`COMMIT` round trip pair per statement; the SQLite event source polls (default every 250 ms) while subscribed; metrics add counters only. Defaults leave every one off.

## Tasks

- [x] Task 1: Phase review (read-only)
  - Acceptance Criteria:
    - Functional: The task note records, citing `file:line` from today's tree:
      - (a) **Dependency shapes.** Whether plans 241 (7–8), 244 (1, 3), 246 (1, 2, 4), 254 (2, 4, 10, 12), 259 (3, 11), 261 (4–6, 8, 15, 16) and 269 (Task 2 and the export format) landed, and the shapes used here: `PERSISTENCE_SCHEMA_VERSION` (`store-codecs/src/persistence-schema.ts:11`, 13 today) and the next three free migration numbers after plans 246, 261 and 269 Task 2, assigned in order to the ledger, hold-expiry and data-key migrations; the shared `StoreDriver`, `StoreDialect` and lifecycle module in `store-codecs`; the single hold-checked delete function; the governance record id, `enforced` field (plan 271 Task 5), tenant query flag and file-ledger index; keyring envelope v2 and the vault-store body; the session export format. A missing dependency stops the plan for a re-cut.
      - (b) **Delete paths.** Every statement that deletes stored data, by resource kind (`PersistenceResourceKind`, `store-codecs/src/lifecycle.ts:5`): session delete and retention (`store-sqlite/src/lifecycle.ts:100-159`, `persistence.ts:768-775`; Postgres twins), checkpoints (`store-sqlite/src/checkpoints.ts:56`, `store-postgres/src/checkpoints.ts:165`), event cleanup (`store-postgres/src/event-source.ts:256-287`) and plan 261's `events.sweep`, feedback and evaluation deletes if any, the kernel's fork cleanup (`src/agent-session/session.ts:1857`), and RAG source deletes (not a store resource; out of scope, recorded). For each: which hold rule applies (Task 6).
      - (c) **Encrypted columns.** Every column that can hold model, user or tool content: entries (`message`, `event`, `data`, `summary`, `label`), events (payload), tool calls (`arguments`, `result`, `progress`), feedback, evaluations, checkpoints. Which of them a query reads with a JSON operator or a search index (`entrySearchFields`, `store-codecs/src/search.ts:11-22`; `metadata::jsonb` casts), because an encrypted column cannot be queried. The list fixes Task 9's scope.
      - (d) **Postgres statement path.** Where the store sends statements (pool `query` vs checked-out client), so Task 14 can wrap each in a transaction with `set_config`; whether any path relies on autocommit across statements.
      - (e) **Credential refs.** That `SECRET_REF` (`src/packages/schema.ts:63`) and every package schema's ref pattern (for example governance `config.ts:93`) accept only `env:`/`keyring:`, confirming that remote backends must map `keyring:` names rather than add a scheme.
      - (f) **Placement proof for `SessionAppendOptions.signal`** (references/prism.md §1): the store contract is kernel (`src/contracts-core/session.ts:63-102`); `appendMany` already takes a signal (`SessionAppendManyOptions`, `:105-107`) and `append` does not (`:606-620`), so no hook or slot can pass the run's signal to a store write; every store implements `append`, so it is generic.
      - (g) **Vault auth.** The Vault HTTP API for token, AppRole (`POST /v1/auth/approle/login`) and Kubernetes (`POST /v1/auth/kubernetes/login`) login, confirmed against current Vault docs (KV v2 read is confirmed below).
      - (h) A verdict.
    - Performance: n/a — read-only.
    - Code Quality: Each correction is written as "Task N assumed X; the code does Y; Task N changes to Z".
    - Security: Records which delete paths ignore holds today (input for Task 6) and which content columns a database operator can read today (input for Task 9).
  - Approach:
    - Documentation Reviewed:
      - `code-reviews/2026-12-05-non-memory/REPORT.md` §7.2; `areas/stores-knowledge.md` ("Feature suggestions", `SK-18`); `areas/ext-policy.md` (`G6`, `S8`, keyring bullet)
      - `docs/host-security.md` (retention and holds), `docs/credentials-and-redaction.md`, `docs/limits.md`, `docs/operations.md`, `docs/disaster-recovery.md`
      - Plans 241, 244, 246, 254, 259, 261, 269
    - Options Considered:
      - Skip the review: the plan is mostly package work — rejected: it lands on the shared store modules of an unexecuted plan (261), uses four migration-bearing plans' numbering, and adds a kernel field.
    - Chosen Approach:
      - Read, record, confirm or re-cut Tasks 2–17.
    - API Notes and Examples:
      ```bash
      timeout 60 git grep -n "DELETE FROM" -- packages/extensions/store-sqlite/src packages/extensions/store-postgres/src packages/extensions/store-codecs/src
      timeout 60 graft callers createSessionRowMappers --depth all
      ```
    - Files to Create/Edit:
      - `plans/272-…md`: the task note only
    - References:
      - REPORT §7.2 (ledger, retention, encryption, secrets backends, ownership/RLS rows); stores-knowledge SK-18; ext-policy G6 (chain at append); ext-policy S8 (no KMS backend wired)
  - Test Cases to Write:
    - none — read-only
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-23): six read-only reviewers and one critic; the critic re-checked every blocking correction in code.
    - **(a) Dependencies:** all landed (checked in code). `PERSISTENCE_SCHEMA_VERSION` is 20 (`store-codecs/src/persistence-schema.ts:11`; plan 269 took 019 and 020). `StoreDriver`/`StoreDialect` (`store-codecs/src/{driver,dialect}.ts`), `createSqlLifecycleStore`/`createSqlCheckpointStore`/`createSqlLeaseStore`; one delete per store (`store-sqlite/src/session-delete.ts:24`, `store-postgres/src/session-delete.ts:22`); `PolicyDecisionRecord.enforced` and the tenant query (`governance/src/policy/types.ts:40,57`); keyring envelope v2 (`keyring/src/{envelope,kms,vault-store}.ts`); `exportSession` (`src/session-transfer.ts:57`, entries only, no byte format). The rollback drill pins 019 while 020 is newest, so it was already stale.
    - **(b) Delete paths and holds today:** session delete and retention check only `session` holds (`session-delete.ts`, `lifecycle-store.ts:299`); checkpoint delete (`checkpoint-store.ts:157-165`), event `cleanup`/`sweep` (`store-postgres/src/event-source.ts:216-273`) and feedback delete (`query-builders.ts:249-253`) check none. Holds of kind entry, run, event, tool_call, usage or feedback inside a session are ignored by its delete. No other single-row delete exists. `audit`, `work_artifact`, `connector_operation` holds have no table in these stores. JSONL and memory stores have no holds. The kernel fork cleanup is `src/agent-session/session/fork.ts:99` and is never reached on a SQL store (both have `appendMany`). RAG and memory deletes are not store resources.
    - **(c) Content columns:** entries `message`, `event`, `data`, `summary` (`label` and `metadata` are read by SQL); events `event`, `metadata`; tool calls `arguments`, `result`, `progress`, `progress_metadata`; runs `error`, `abort_reason`; evaluations `record`; feedback `comment`, `metadata`; checkpoints `value`, `metadata` (the only JSONB columns, `store-postgres/src/ddl.ts:713-717`); a second copy of label, summary and body in the search tables. A database operator can read all of it today.
    - **(d) Postgres statements:** most modules call `pool.query` directly (`session-store.ts`, `session-search.ts`, `ledger.ts`, `evaluations.ts`, `event-source.ts`); only checkpoints, leases, lifecycle and the `query*` pages use the driver. Own transactions: `session-delete.ts:30`, `migrations.ts:73`, `driver.ts:11`. No path needs autocommit across statements; several need a fresh transaction after a failure.
    - **(e) Refs:** `SECRET_REF` (`src/packages/schema.ts:73`) and every package copy accept only `env:`/`keyring:`. Confirmed: remote backends map `keyring:` names.
    - **(f) Placement proof:** holds. The kernel makes every live append through one `store.append` call (`src/agent-session/session/append.ts:175`); no hook or slot can pass a signal to it; all four stores implement `append`.
    - **(g) Vault:** `POST /v1/auth/<mount>/login` with `{ role_id, secret_id }` (AppRole) or `{ jwt, role }` (Kubernetes); both answer `auth.client_token` and `auth.lease_duration`. KV v2 read `GET /v1/<mount>/data/<path>?version=N`, values in `data.data`. HashiCorp docs through context7, read 2026-12-23.
    - **(h) Verdict:** go, with the re-cuts below. Task 14 could not work as first written (its policies would refuse the first append of every session and hide holds from the delete check). Baseline before any edit: `bun run --filter @arnilo/prism-extensions test` 1,761 pass, 99 skip, 0 fail; `bun run build:core` and the extensions typecheck were already red (23 errors, Bun type drift).
    - **Owner decisions 2026-12-23:** Task 17 declined (no non-SQL session store). Task 8's archive holds stored rows as they are, for the entries and the ledger rows.
  - Re-cuts for Tasks 2–16 (these win over the task text below where they differ):
    - All tasks:
      - ALL TASKS, migrations. The plan assumed three migrations with open numbers; the code is at schema 20 and Task 16 needs a new event key. The plan changes to four: 021_policy_decisions (Task 4), 022_legal_hold_expiry (Task 6, plus Task 7's index), 023_data_keys (Task 10), 024_event_position (Task 16). Update the Dependencies paragraph.
      - ALL MIGRATIONS (Tasks 4, 6, 10, 16) assumed that adding a table or column to the schema model is enough; the code derives step 001's checksum from the live model (persistence-schema.ts:840-908), so an unfiltered addition makes every existing database fail its checksum. Each task changes to exclude its new table, column and indexes in historical001Content: 021 prism_policy_decisions, 022 prism_legal_holds.expires_at and the new session index, 023 prism_data_keys, 024 prism_agent_events.position and its index. The pinned checksums for steps 1-17 must pass unedited; pin 018-020 first. Each step also needs: the migrationStep branch; both DDLs, step maps and ADAPTER_* name lists; exports in both index.ts files; the rewind and name-list tests; compat and host-builder data; docs/migration.md (v19 and v20 entries are missing too). On Postgres each step sends exactly one client.query (structure.test.ts asserts names.length - 2).
      - ALL TASKS, SQLite transactions. The plan assumed the shared driver's transaction is safe on SQLite; the code holds BEGIN IMMEDIATE across awaits on the connection every other module writes to, with one queue per driver instance (store-sqlite/src/driver.ts:24-38). I reproduced a lost write and a nested-BEGIN failure. Tasks 4-10 and 16 change to use one synchronous `db.transaction(() => {...}).immediate()` or a single statement on SQLite, with all async work (prepare, encode, KMS, archive) before or after it, and never driver.transaction.
      - ALL TASKS, compat gate. The plan assumed 'additive' baselines; required members added to PersistenceLifecycleStore, SqlitePersistence and PostgresPersistence, a changed ApplyRetentionInput.policy, the wider audit.store union and new keys inside KeyringConfig.file count as breaking (docs/release.md, Classification). Tasks 4, 5, 7, 10, 11, 12, 15 and 16 change to rebaseline and add a line under '0.15.x -> next release' in docs/migration.md. Prefer optional members where that is natural.
    - Task 2:
      - Task 2 assumed one file store owns a ledger file; prism-agent's enterprise profile opens three on the same path, and each loads once (policy/store.ts:81-102). Task 2 changes to share one queue, index and per-tenant tail per resolved path in the process, and to reload and re-verify before an append when the file size differs from the last known size. The README says a second process can fork the chain and points to Task 4. Test: two_file_stores_on_one_path_keep_one_chain.
      - Task 2 assumed a query result is in chain order; the code sorts by (createdAt, id) with random ids (ledger-index.ts:25-27). Task 2 changes to: keep a per-tenant append-order list in the index; add `PolicyDecisionQuery.orderBy?: "createdAt" | "append"` (default unchanged, valid with scope "tenant", cursor resolved in that order); verify the file in line order at load; and document that verifyPolicyLedger takes one tenant's complete records in append order. `from` is `{ sequence, digest }`, and the result also returns the tail `{ sequence, digest }`. Test: chain_verifies_when_createdAt_goes_backwards.
      - Task 2 assumed the legacy prefix digest is one sha256 over all prefix lines. That cannot be carried in Task 3's paged cursor. Task 2 changes to a fold over that tenant's unchained records in file order: d0 = 64 zeros, d(i) = sha256(d(i-1) + "\n" + canonicalJson(record i)). The first chained record has sequence 1 and previousDigest = the last d (zeros when there is no prefix). A tenant with only legacy records is ok with unchained: n. An unchained record after a chained one is a break, which also means an older Prism version must not append to a chained file; the README says so.
      - Task 2 assumed required chain fields on PolicyDecisionRecord; preparePolicyDecision returns that type before chaining, and legacy lines and host stores lack the fields. Task 2 changes to optional sequence, previousDigest and digest, plus an exported ChainedPolicyDecisionRecord with them required, returned by chainRecord and the built-in appends. canonicalJson throws on undefined values (canonical.ts:53-54), so absent keys must be omitted, including for the memory store's `initial` records, which go through the same loader and verifier.
      - Task 2 assumed any deleted line is detected; removing the last records, or stripping the chain fields from every line, leaves a valid file. Task 2 changes to: test deletion of a non-last line and a swap within one tenant; state in the README that truncation and full stripping need an anchor (`from`, or a stored tail); warn at load when a non-empty unchained prefix exists; document recovery from TAMPERED (keep the file, start a new path); advance the in-memory tail only after appendFile succeeds.
    - Task 3:
      - Task 3 assumed the store's page can be passed through. The exporter saves the same token with offset 0 when the last page has no nextCursor (audit-export.ts:553-557), so the final page would be exported again. It also asks for 1,000 records, while the store allows 100. Task 3 changes to: always query a fixed pageSize (default 100) with orderBy "append", ignoring the exporter's limit; return nextCursor = the last item's position on every non-empty page; return an empty page when nothing follows; treat the exporter's initial cursor "" as the start. Tests: no re-export of the last page; records appended after a drain are exported; a record with an older createdAt is exported.
      - Task 3 assumed the export starts from a verified ledger; only the file store verifies on open. Task 3 changes to: the source's opaque cursor holds { id, sequence, digest }; each page is verified from it with verifyPolicyLedger, and a break throws TAMPERED before any WORM write. Records without a sequence are accepted only before the tenant's first chained record, using Task 2's fold. A host store that never chains is therefore still exported and is reported as unchained, not refused.
      - Task 3 assumed existing paging works; config allows audit.export.pageSize 1..500 while the stores cap at 100, so 101..500 already fails in export() and recoverPendingApproval (index.ts:373,463). Task 3 changes to pass limits { maxExportPageSize: max(100, pageSize) } to the built-in stores and to clamp the value for a service store.
    - Task 4:
      - Task 4 assumed one column per field; that list omits resolvedBy and cannot always reproduce the digest. Task 4 changes to a `record` TEXT column holding the exact canonicalJson of the chained record, and returned records are built only from it. The other columns are for filtering only: id (primary key), tenant_id NOT NULL, account_id, user_id, sequence, digest, policy_id, policy_version, outcome, created_at TEXT. Keep UNIQUE (tenant_id, sequence) and the (tenant_id, created_at, id) index (COLLATE "C" on Postgres). A mismatch between a filter column and the record is a tamper error.
      - Task 4 assumed a type-only import of governance suffices; the store also needs preparePolicyDecision, chainRecord, canonicalJson, limits and PolicyError at runtime, and relative cross-subpath imports are forbidden. Task 4 changes to `import type` plus a memoised `await import("@arnilo/prism-extensions/governance")` before the first append or query, outside any transaction. Do not copy the chain code and do not add a subpath.
      - Task 4 assumed one shared append body. It changes to shared statements and row codec in store-codecs with two append wrappers. SQLite: one synchronous immediate transaction (tail read, chainRecord, insert). Postgres: driver.transaction that first runs pg_advisory_xact_lock in the two-integer form migrations.ts:77 uses, with its own namespace constant and a schema+tenant key, then reads the tail in a later statement, then inserts. Detect duplicate ids from the primary-key violation, not a prior SELECT, since RLS would hide a foreign row. Match the reference stores on ERR_PRISM_POLICY_CURSOR, ERR_PRISM_POLICY_BOUNDS and `total`. Test: a session append that overlaps a failed ledger append is kept.
      - Task 4 assumed the package entries hold a pool or database; those are private to create*Persistence. Task 4 changes to add a `policyDecisions` member to both persistence objects and provide it as governance.ledger when `ledger: true`. Governance resolves it in setup with services.require, never a lazy consume with a memory fallback, and index.ts passes the store into createAudit, which must throw for "service" without one (audit.ts:30-38 falls through to memory today). The README says the store package is listed before governance. Regenerate apps/prism-agent/prism-agent.schema.json and pass `ledger: true` from the host's sqlite package when the audit config names "service".
      - Task 4 also retargets scripts/drill-migration-rollback.mjs (it pins 019 while 020 is newest) to 021; Tasks 6, 10 and 16 move it on. docs/host-security.md has no table list, so add a short role note: the runtime role gets only INSERT and SELECT on prism_policy_decisions. The 021 rollback drops audit records, so its text tells the operator to export first.
    - Task 5:
      - Task 5 assumed expires_at is honored; discovery compares it with now - maxAgeDays and returns nothing without maxAgeDays (lifecycle-store.ts:286-298). Task 5 changes the shared eligibility to `expires_at <= now OR updated_at <= cutoff`, with the expiry part active even without maxAgeDays, for inline policies too. Record it as Changed and update both store READMEs. Pass every expiry through canonicalSessionTimestamp, in setSessionExpiry and in both appendSession methods, because the columns compare as text.
      - Task 5 left write semantics open. It changes to: assignRetentionPolicy and setSessionExpiry are one conditional UPDATE on prism_sessions with one equality per named owner key; they answer false on a miss, allow entry-less sessions, and never touch updated_at or version. Assignment also requires each non-null owner key of the policy to equal the session's. putRetentionPolicy on an existing id updates only when the owner columns are null-safe equal, else ERR_PRISM_LIFECYCLE_OWNERSHIP. maxAgeDays must be a non-negative int4 when stored. A session whose policy id no longer resolves does not fall back to the default policy; only its own expiry applies.
      - Task 5 assumed archiveStore can simply be accepted; applyRetention refuses it (lifecycle.ts:166-177). Task 5 stores it at put, but applyRetention and any sweep keep refusing a policy that names it until Task 8 archives first; Task 8 then updates the tests and docs that pin the refusal. ApplyRetentionInput takes exactly one of `policy` or `policyId`. `policyId` uses the same eligibility function as Task 7's sweep and is refused together with `candidates`. An inline `policy` keeps today's exact-owner rule.
    - Task 6:
      - Task 6 assumed the session delete is already correct; both stores check only kind 'session', so a held run, entry, event, tool call, usage or feedback row is deleted with its session. Task 6 changes to one shared predicate in a new store-codecs/src/holds.ts. For sessions: a set of held session ids, built once per statement as session holds UNION the session_id of rows joined from holds of the other kinds; both deletes and discovery (lifecycle-store.ts:299) use it. For events: held by event, run or session id. For feedback: held by feedback, run or session id. 'Not expired' lives only in this module.
      - Task 6 assumed a lookup before each delete batch; that is a race, and removing held rows afterwards ends the event sweep early (event-source.ts:269). Task 6 changes to put NOT EXISTS (held) inside the selections. In the per-run count query it applies after ranking. On Postgres replace lockSession with one schema-wide advisory lock, for all kinds and for crypto-shred: putLegalHold takes it exclusive, every delete transaction takes it shared as its first statement, and the check and delete follow as later statements. This needs no parent lookup, covers holds placed before the row exists, and works under RLS. The session delete keeps its own row lock. SQLite needs only a single statement or an immediate transaction.
      - Task 6 assumed `checkpoints.delete("cp-9")`; the API is deleteCheckpoint({ namespace, key, ...scope }) and the identity is the pair. Task 6 exports checkpointResourceId({ namespace, key }) = JSON.stringify([namespace, key]) and uses it in the hold, the predicate and the docs; Task 9 reuses it as the AAD rowId. putLegalHold refuses a checkpoint id that does not decode. SqlCheckpointStoreOptions gains an optional `holds` table, passed only by the on-migrated-db factories, since standalone checkpoint stores have no hold table.
      - Task 6 assumed one error code; deleteSession already throws the documented ERR_PRISM_SESSION_HELD (store-sqlite/src/session-store.ts:328). Keep that for sessions, and use ERR_PRISM_LIFECYCLE_HELD for checkpoints, feedback and crypto-shred, without the hold's reason. Housekeeping callers must skip an error with that code and go on: headless answers prune (answers.ts:64-69, where every later record() would otherwise fail), channels journal retention, and workflows clearCancelRequest. Document that a hold does not stop saveCheckpoint from overwriting a value.
      - Task 6 assumed it must add the (resource_kind, resource_id) index; it exists since migration 014. Migration 022 adds prism_legal_holds.expires_at (nullable) and, for Task 7, prism_sessions_retention_policy_idx (retention_policy_id, updated_at, id) WHERE retention_policy_id IS NOT NULL. LegalHoldRecord and the hold export item gain expiresAt, canonicalized.
      - Task 6: return skippedHeld only from PostgresAgentEventSource (not the kernel contract) and from the SQLite source of Task 16. Held rows are excluded in SQL, so the count is a separate query, run only when a relevant hold exists; update the exact-equality event-source tests. docs/host-security.md must limit the claim to the SQLite and Postgres stores and to the kinds they store; audit, work_artifact and connector_operation holds are recorded but enforced nowhere.
    - Task 7:
      - Task 7 assumed it can reuse exact-owner discovery; a tenant-wide default policy would then skip every session that has a user or account (lifecycle-store.ts:291-297). Task 7 changes to: a stored policy matches sessions on the owner keys it names only. Assigned sessions use their own policy; the default pass takes only sessions with retention_policy_id IS NULL. When several defaults match, the most specific owner wins, then the newest created_at, then id. The expiry pass covers all sessions, including unowned ones, and still resolves the effective policy so an archive is never skipped.
      - Task 7 assumed the existing delete re-checks eligibility; it checks only scope and hold. Task 7 changes both store delete functions to take an optional precondition (expected updated_at and entry count, checked inside the delete transaction) with a new outcome "changed" that leaves the session for the next sweep. The entry count is needed because an append with an older timestamp does not move updated_at.
      - Task 7 left limit and counts open. `limit` is the maximum number of deletes. The keyset continues past failed items and on to the next policy, with a separate bound on failures. skippedHeld comes from its own COUNT query, because discovery excludes held rows. Failures return a bounded list of session ids and error codes. Put policies and the sweep in a new retention.ts (modules are capped at 500 lines). Document a host timer with .catch; the headless scheduler can only reach the sweep through a package command the host registers.
    - Task 8:
      - Task 8 assumed plan 269's session export as the format; **Owner decision 2026-12-23:** the archive holds the stored rows as they are (ciphertext stays ciphertext) for the entries **and** every ledger row the delete removes. Task 8 changes to its own versioned JSON-lines format `prism-session-archive-v1`: a header line, then one line per stored row `{ table, row }` (session record, entries in append order, runs, events, tool calls, usage, evaluations, feedback), read by the lifecycle store's own driver, never through the content codec. `readSessionArchive(bytes, { codec? })` validates it and gives the entries back as `SessionEntry` objects for `importSession`; the ledger rows are for audit and are not importable. An entry-less session is archived with zero entries. `SqlLifecycleStoreOptions` gains `archives`; `tenantId`, `accountId`, `userId` are optional in `RetentionArchive.write`; JSON config resolves `retention.archive.<name>` lazily at put or sweep time.
      - Task 8 assumed nothing changes during the archive write. The order is: check eligibility and holds, export, write, compare sha256, then delete with Task 7's precondition and a fresh hold check. Hold no transaction or lock during the host's write. Test: append_during_archive_keeps_the_session.
      - **Owner decision 2026-12-23:** encrypted columns stay encrypted in the archive, as this plan first said. The README states that reading such an archive needs the live key table, that `destroyTenantKeys` therefore also makes archived copies unreadable, and that columns outside Task 9's list are plaintext in it.
      - Archiving after `destroyTenantKeys` works, because the archive copies stored ciphertext and never decrypts; no KEY_DESTROYED case exists in the sweep.
    - Task 9:
      - Task 9 assumed the mappers become async; they run inside synchronous SQLite transactions and a sync page callback, and are module constants. Task 9 changes to: keep createSessionRowMappers as is; add encodeRow and decodeRows in codec.ts, driven by one table-to-columns map; encode before the transaction and decode after the read. appendMany encodes the whole batch first. Put `codec?` on both store contexts and pass it to the event source, checkpoint store, evaluations and feedback. With no codec, take today's path with no added await. SQLite ledger methods return a promise only with a codec.
      - Task 9's `encryption: { codec }` and Task 10's codec built from `persistence.dataKeys` are circular. The option becomes a choice of two: `{ codec, search }` (custom codec, tests) or `{ kms, search, cacheMs }`, where the store builds the codec over its own key table after migrations and exposes `dataKeys`. The JSON entry uses the second form. close() zeroes cached keys.
      - Task 9 assumed dropping the search body is enough; label and summary are also copied into prism_session_search and prism_session_search_fts. With search "off" write no search row, and build the store without a searchSessions method (capability is derived from the method, src/session-stores.ts:470-473). With "labels" write the label only, refuse a `summary` filter with UnsupportedStoreCapabilityError, and return no summary, so no `pe1:` text reaches a caller. Run conformance for "labels" without the searchSessions capability, and test that the raw search tables hold no message or summary text.
      - Task 9's column list misses content that no SQL reads. Add prism_runs.error and abort_reason, prism_tool_calls.progress_metadata, prism_evaluations.record, prism_run_feedback.comment and metadata, prism_checkpoints.value and metadata. These stay plaintext because SQL reads them: entry label and metadata, prism_sessions.metadata (title, workspace), prism_runs.model, prism_experiment_reports.record, feedback tags and id lists. The README names them.
      - Task 9 gave no source for the AAD tenant on entries; use the row's own metadata.tenantId string, else "", because prism_sessions.tenant_id can later become NULL. Other tables use their tenant_id, else "". Encode the AAD as a JSON array. With a codec, the appendRun upsert updates only when tenant_id is null-safe equal, since it rewrites error and abort_reason but keeps the first tenant. Recognize an envelope only by its full grammar. All encrypted columns are TEXT except the JSONB checkpoint columns on Postgres, which store the envelope as a JSON string.
      - Task 9 assumed decode errors surface; mapEventRow turns any error into 'Invalid stored agent event', and subscribe retries every non-AgentEventSourceError forever (event-source.ts:290-298,645-661). Decode before mapEventRow. Let DECRYPT, ENCRYPTED and KEY_DESTROYED propagate from page, append replay, readCursor, subscribe and Task 16's tail; retry only a transient KMS error. Apply the event size limit to plaintext, not to the longer envelope.
    - Task 10:
      - Task 10 assumed key creation is safe; two writers can each create an active key. Migration 023 adds a partial unique index on COALESCE(tenant_id, '') WHERE retired_at IS NULL AND destroyed_at IS NULL. Create = wrap (outside any transaction, with a timeout), INSERT ... ON CONFLICT DO NOTHING, re-read the winner, zero the loser. Share concurrent first uses in process. Rotation retires and inserts in one transaction. Do not derive tenant destruction from a missing active key: a destroyed tenant's writes fail with KEY_DESTROYED until the host explicitly creates a new key.
      - Task 10 assumed reencrypt can select by tenant; entries have no tenant column. Select rows by envelope key id for each retired key of the tenant, across Task 9's map, keyset-paged, and update with `WHERE id = ? AND column = old ciphertext` (checkpoints also match the version). It must also encrypt plaintext rows written before encryption was enabled, selected by the entry's metadata stamp, and rewrite or delete their search rows. destroyTenantKeys refuses while such plaintext rows remain, or returns their count, so a shred is never reported as complete when it is not.
      - Task 10 assumed 'any hold under that tenant' means holds with that tenant_id; a hold may be placed under any scope. It is refused when an active hold has that tenant_id or names a resource of that tenant (use Task 6's module, including sessions with an entry stamped with the tenant). The check and the key update run in one transaction under Task 6's advisory lock. Other processes can still use a cached key for up to cacheMs: evict locally at once, return that deadline, and document it.
      - a 023 rollback that drops prism_data_keys makes all encrypted content unreadable and bypasses holds. The rollback changes to rename the table to a backup, as 015 and 016 keep backups, and re-applying 023 restores it. The README says not to drop the backup while any `pe1:` value remains.
      - Task 10 assumed `requires` can be conditional; it is static. Call prism.services.require("persistence.kms") in setup only when encryption is enabled, and document that the KMS package is listed before the store. The same holds for persistence.tenant in Task 14.
    - Task 11:
      - Task 11 assumed adding file.kms is enough; openFileBackend returns no backend without keyRef (keyring/src/index.ts:301-305). Require path plus exactly one of keyRef or kms; anything else gives the warn note. Consume keyring.kms in setup, say in the note and README that the KMS package must be listed first and must not take its credentials from this keyring, and add a factory-only `kms?: HostKms` option.
      - Task 11 assumed the vault lock fits KMS calls; a lock older than 60 s is deleted, and one write can do an unwrap and a wrap of up to 60 s each (file-io.ts:254-259, kms.ts:129-145). Pass an explicit timeout to both (default 10 s each) and refuse a value whose double reaches LOCK_STALE_MS. Also add a strict parseKmsEnvelope (exact keys, base64, size caps from the store limits), since decryptWithHostKms decodes unchecked fields outside its try, and detect the envelope kind by key (kdf or wrappedDek) with its own mode-mismatch code. Add kms.ts to the file list.
      - Task 11 assumed optional getPassphrase is additive; changing an existing member is breaking for the gate. Use separate option types with new overloads for create, open and rotate. The file.kms config key needs the rebaseline and migration line.
    - Task 12:
      - Task 12 assumed remote lookup fits the resolver; the code answers undefined without a local store and prefixes names in principal mode before any lookup. Check `remote` first in resolve, store and delete, before both, with Object.hasOwn or a Map; store and delete throw credential_ref_readonly. Login refs use a small bootstrap resolver: env: through the delegate (it resolves nothing else), keyring:<name> from the local store by raw name; a name that is itself remote is refused at setup.
      - Task 12 assumed CIDRs unlock private Vault addresses and that requests time out; pinnedFetch refuses http except on loopback with allowLoopback, has no timeout, and calls the field allowedCidrs. Name the key allowedCidrs, add allowLoopback (default false, also used by the fake server in tests), and add timeoutMs (default 10,000). Share one in-flight request per name and one login per backend on the backend's own signal, applying each caller's signal separately. The README says a private Vault needs https with a CA the runtime trusts.
      - Task 12 assumed a 403 means an expired token; Vault also answers 403 for a policy denial. Track lease_duration and log in again before a read when it has passed; re-login on 403 only when the token was not just issued; cache a failure for about 10 s per name; with static token auth only re-resolve the ref. Build notes from fixed text, backend, name and HTTP status only, since login tokens and role secrets never join the redaction set.
      - Task 12 assumed a literal token gives the usual schema error; inside oneOf the branch error is lost and becomes `shape`. Make `auth` a plain object with optional token, appRole and kubernetes, each ref marked x-prism-secret, and check exactly one in setup. `remote` and `backends` need default: {} for package conformance. Setup checks each remote name (SECRET_REF characters, not `p/`, backend configured). Add one top-level remoteCacheMs, and register the new limits in the inventory and docs/limits.md. Append ?version=, refuse `..`, `?` and `#` in path, and read KV v1 when data.metadata is absent.
      - Add `backend: "none"` to KeyringConfig: a container that uses only remote names otherwise records an 'OS keyring unavailable' warning at every start (index.ts:289-298). It is one enum value, covered by the same rebaseline; no owner decision is needed.
    - Task 13:
      - Task 13's file list misses files its peers break: scripts/live-doc-check.test.mjs:38 (PEER_NETWORK), scripts/extensions-bundle.test.mjs, the network text in docs/peer-dependencies.md and the peer list in packages/extensions/README.md. The plan's overview says three peers; it is two.
      - Task 13 assumed typed SDK imports; neither SDK is installed, so follow the observability precedent: a non-literal import specifier, small local structural types, and a factory-only loader as the test seam, with no devDependency. Pass { abortSignal } to client.send, race getAccessToken() with the same timeout, and treat a null token as a failed read. Only the GCP :access call goes through pinnedFetch, with a 128 KiB cap (confirm the 64 KiB payload limit first). The README says SDK traffic is outside the SSRF guard. Pass { region, profile } to SecretsManagerClient, document `version` as an AWS staging label, URL-encode the GCP path parts, and use the SDK error name only in notes.
    - Task 14:
      - Task 14 assumed an EXISTS policy works with today's appends; session and entry are written by one statement in one snapshot, so the first append of every session would be refused. In RLS mode append, appendMany and event appends run in one transaction that first inserts the session row with the owner columns ON CONFLICT DO NOTHING, then the unchanged statement, and rolls back when nothing was inserted.
      - Task 14 assumed ledger writes pass WITH CHECK; sessionActivityCte proposes a session row with a NULL tenant (event-source.ts:74-81), and PostgreSQL checks proposed rows even on the conflict path, so every run, event, tool-call and usage write fails. In RLS mode include the record's owner columns in the insert list, never in DO UPDATE SET. Outside RLS mode keep today's text.
      - Task 14 puts a tenant policy on prism_legal_holds, which would hide other scopes' holds and let a held session be deleted. The DDL helper also takes adminRole and creates a view prism_active_holds (resource_kind, resource_id, expires_at) owned by that BYPASSRLS role, without security_invoker, with SELECT for the app role. Task 6's predicate takes the relation name, so RLS mode reads the view and nothing else changes. Open fails if the view is missing or its owner lacks BYPASSRLS. The README says the app role can see held resource ids of other tenants, but no reasons or owners. Test: rls_hold_from_another_scope_still_blocks_delete.
      - Task 14's wrapper cannot live only in the driver; most modules call pool.query directly. Add a tenant pool facade in rls.ts and pass it in place of the pool everywhere: query = BEGIN, set_config, statement, COMMIT, rolling back and releasing before it rethrows; transaction(tenant, fn) for appends, session delete, driver.transaction, Task 4's ledger append, Task 6's locked deletes and Task 16's tail read. The LISTEN client stays on the raw pool. The cost is three extra round trips per statement; share one transaction for the follow-up reads of listSessions and searchSessions.
      - Task 14 took the tenant only from tenant(). Resolve it per call: the explicit tenant of the call (scope, record, entry stamp, audit read) when present, else tenant(); if both exist and differ, or neither exists, refuse with ERR_PRISM_PERSISTENCE_RLS_SCOPE. Check every entry's metadata.tenantId before sending, because a mismatch would set the session's tenant to NULL. Document persistence.scoped({ tenantId }) as the store for one agent, since list, get and readBranchPath carry only an id.
      - Task 14's table list is incomplete. Use the tenant policy also on prism_checkpoints and prism_leases. Use the EXISTS-on-session policy on prism_session_entries, prism_agent_event_streams, prism_session_search and prism_session_append_idempotency (its owner columns are never written). Revoke the app role on prism_session_owner_backup and prism_tenant_quota_backup; SELECT only on prism_migrations. One exported list drives the DDL and the open check. The DDL is idempotent (DROP POLICY IF EXISTS, then CREATE), and the open check names any uncovered table. The README says schedulers, channels and leases need a tenant in this mode and gives a query that counts NULL-tenant rows.
      - Task 14 did not say what open and foreign rows do. With an admin connection, migrations run on the admin pool; without it, open only asserts the schema and fails with ERR_PRISM_PERSISTENCE_RLS_ADMIN when it is behind. lifecycle.sweep (including its archive reads), events.sweep, crypto-shred, reencrypt, and a hold with no tenant or another tenant also use the admin pool. A write that meets a foreign primary key raises 42501: map it to the stale-checkpoint conflict in saveCheckpoint and to ERR_PRISM_PERSISTENCE_RLS_SCOPE elsewhere, with no row data.
      - Task 14 assumed plan 254's leg can be run alone; it is an inline adapter inside storeConformance, whose other legs append entries without a tenant. Extract that adapter in src/testing/store-conformance.ts into a function the suite and rls.integration.test.ts share, giving each principal a scoped store and reading snapshots through the admin pool. For the 'filters disabled' proof use mock.module in a separate test process, not a product option, and add an unfiltered SELECT of every table under tenant A that returns no tenant B row.
    - Task 15:
      - Task 15 assumed the run's signal goes to every append; that would drop tool results after side effects, answers to undispatched calls, suspended_run, run_checkpoint and session_limits. Make it an opt-in parameter, default none, on appendEntry, appendMessage, appendNow and appendClaim, and pass it at four sites: the model_change entry, steered input (drainSteers already stops on abort), the compaction entry, and the resume claim with runOptions.signal. Keep the run's own input unsignalled: today an aborted run still stores what the user sent. Tests: a result after an abort is stored; undispatched calls are answered; session_limits is stored; an abort before the claim leaves the suspension resumable.
      - Task 15's contract text changes to: checked before the write; once sent, the write finishes and the signal is ignored; a rejection means nothing was written. No store retries an append. JSONL checks inside its queued job and again before appendFile. Add the case to storeConformance. The files are src/agent-session/session/{append,assemble,events,compaction-runner,resume,types}.ts.
      - Task 15 assumed timeouts are plain settings. pg's query_timeout only gives up in the client, so require statementTimeoutMs to be set and lower when queryTimeoutMs is set. Set timeouts through pg-pool's awaited onConnect, composed with the host's own, only on pools the store owns (main, read, admin); refuse these keys when the host passes a pool. Migrations, events.sweep and lifecycle.sweep run SET LOCAL statement_timeout = 0 and lock_timeout = 0 first, before the advisory lock. Document that lockTimeoutMs also bounds the ledger's lock wait, so a required audit append can then deny a call. Transaction-mode poolers need role defaults.
      - Task 15 assumed all query* methods can use the replica; crash recovery reads queryRuns({ status: "running" }) and continues those sessions. The read pool serves only listSessions (not suspended: true), searchSessions, queryEvents, queryToolCalls and queryUsage. Key reads, the ledger and the tail stay on the primary. The read pool needs its own error listener, close, and Task 14's facade and open check.
      - Task 15 assumed metrics fit the driver; most statements bypass it. Wrap the methods of the composed persistence object and its sub-stores, counting by method name. Keep synchronous SQLite methods synchronous, leave absent methods absent and copy the tipCheck and listSuspended flags, because the kernel derives capabilities from them. SQLite's busyTimeoutMs key already exists: only document and test it.
    - Task 16:
      - Task 16 assumed (sequence, id) orders a tail across runs; sequence restarts per run, so later runs are skipped forever. Migration 024 adds prism_agent_events.position in both stores with a partial index (tenant_id, position) WHERE redacted, backfilled in timestamp, session, run, sequence, id order. Postgres uses an identity (pattern: migration 013). SQLite uses a persisted one-row counter bumped in the append transaction, not rowid, which is reused after a delete. The ledger append and the source append share one insert helper. The tail reads tenant_id = ? AND redacted AND position > ? ORDER BY position.
      - Task 16 assumed Postgres reads are gap-free; a lower position can commit after a higher one was read. The append takes pg_advisory_xact_lock_shared(namespace, schema+tenant key) in a MATERIALIZED CTE that the inserted row is joined to, so the lock precedes the position. The tail opens a short transaction, takes the exclusive form, then selects in a second statement. To limit writer stalls, it first checks without the lock whether any newer row exists. Use a different lock namespace from Tasks 4 and 6. It runs on the primary. Live test: a writer held open in a transaction.
      - Task 16 assumed the existing cursor fits; it is bound to one run, needs its row, and uses a per-process key by default. The tail gets its own unsigned, versioned cursor { v, kind: "tail", tenantId, position }, strictly validated, refusing another tenant, and compared by position without a row lookup. It yields AgentEventEnvelope ({ record, cursor }); fix the example to save item.cursor after the write (at-least-once). Document that events swept before they are read are lost. Declare it on a shared TenantEventTail type in store-codecs, not on the kernel's AgentEventSource.
      - Task 16 assumed wakes carry a tenant; the payload is a hash of session and run. Add a wildcard subscriber group to ListenerHub that every notification wakes, counted toward maxSubscribers, and leave the payload as is. State that other tenants' activity also triggers a tail query.
      - Task 16 assumed shared event modules exist; cursor, validation, limits and comparison are private to store-postgres/src/event-source.ts. Move them to store-codecs/src/event-source.ts without behavior change, then build the SQLite source on them. SqliteLedger.appendEvent keeps accepting unredacted, tenant-less and large events; full validation and idempotent re-append apply only to events.append, and reads return only redacted rows with a tenant. Implement sweep and cleanup on SQLite with Task 6's predicate.
      - Task 16: provide the source as persistence.events on SQLite, as Postgres does (there is no service), and end its subscribers in close(). The conformance export is assertAgentEventSourceConforms. Add tail tests: a run started after the cursor was saved; resume in a new process; resume after the cursor's row was swept; a foreign cursor refused; unredacted rows never yielded.

- [x] Task 2: The governance ledger is chained at append, per tenant, and verifiable
  - Acceptance Criteria:
    - Functional:
      - `PolicyDecisionRecord` (`policy/types.ts:22-33`) gains `sequence: number`, `previousDigest: string` and `digest: string`. `digest = sha256(canonicalJson(record without digest))` (`policy/canonical.ts:72-75`), `previousDigest` is the tenant's previous record's digest (64 zeros for the first), `sequence` starts at 1 per `tenantId`. The store assigns them; `AppendPolicyDecisionInput` cannot set them.
      - The memory and file stores (`policy/store.ts`, after plan 259 Task 3) chain on append, one tenant at a time in append order. A file ledger written before this task (records without `sequence`) is loaded as an unchained prefix: the first chained record's `previousDigest` is the digest of the canonical prefix (`sha256` over the prefix's canonical lines), so the boundary is covered; `verifyPolicyLedger` reports the prefix as `unchained: n`.
      - `verifyPolicyLedger({ records, tenantId, from? })` returns `{ ok, checked, firstBreak? }`, where a break names the sequence and the rule (`digest`, `previous`, `gap`, `order`). The file store's load runs it and, on a break, fails the load with `ERR_PRISM_POLICY_LEDGER_TAMPERED` naming the sequence (never the record body).
      - Scenario (`ext-policy G6`, read): editing the `outcome` of one line in a file ledger, deleting one line, or swapping two lines is detected at the next open; today each passes silently and the exporter chains the altered data.
    - Performance: One SHA-256 over one canonical record per append; verification is linear and runs once at file-ledger open.
    - Code Quality: One `chainRecord(previous, input)` and one verifier shared by every store, including Task 4's SQL stores.
    - Security: An edit at rest is detected by the next reader; the export chain (`audit-export.ts`) starts from a verified ledger. The chain detects tampering; it does not prevent a writer with file access from rewriting the whole chain — anchoring a tail digest in WORM is the exporter's job (README).
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/governance/src/policy/{types,store,canonical,prepare,record}.ts`, `audit-export.ts:6-18,200-230,578-690`
      - Plan 259 Task 3 (file ledger repair and index), plan 244 Task 1 (record ids)
    - Options Considered:
      - Chain only in the exporter (today) — rejected: the review's point is tampering before export.
      - One chain across tenants — rejected: a tenant export could not verify without every other tenant's records.
      - A Merkle tree — rejected: a linear chain is what the exporter already verifies and suffices for append-only order.
    - Chosen Approach:
      - Per-tenant linear chain assigned by the store at append, verified on open.
    - API Notes and Examples:
      ```ts
      const result = verifyPolicyLedger({ records, tenantId: "acme" });
      // { ok: false, checked: 41, firstBreak: { sequence: 17, rule: "digest" } }
      ```
    - Files to Create/Edit:
      - `packages/extensions/governance/src/policy/{types,store,index}.ts`; `policy/chain.ts`: new
      - `packages/extensions/governance/src/policy/__tests__/chain.test.ts`: new
      - `packages/extensions/governance/src/policy/errors.ts` (code)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive record fields and exports; `bun scripts/release.mjs gate --update-baseline`, diff in the note
      - `packages/hosts/host-builder/data/{api,errors}.json`: `bun scripts/host-builder-index.mjs`
      - `packages/extensions/governance/README.md`, `CHANGELOG.md`
    - References:
      - ext-policy G6 (chain at append); REPORT §7.2 "Tamper-evident ledger at append"; area bullet "Hash-chained ledger at append"
  - Test Cases to Write:
    - `edited_line_is_detected_at_open` (the G6 scenario): fails today (no chain).
    - `deleted_and_swapped_lines_are_detected`.
    - `chain_is_per_tenant`.
    - `legacy_unchained_prefix_is_covered_by_the_first_link`.
    - `append_input_cannot_set_chain_fields`.
    - The existing `policy.test.ts`, `audit-export.test.ts` suites pass.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — record fields, an open-time error, a verifier
    - Docs pages to create/edit:
      - `packages/extensions/governance/README.md`: "Ledger integrity"
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - Shipped in `governance/src/policy/chain.ts`: `chainRecord`, `verifyPolicyLedger`, optional `sequence`/`previousDigest`/`digest` on `PolicyDecisionRecord`, and `orderBy: "append"`. File stores on one real path in a process share one queue and chain.
    - Review fixes: a ledger file cut back or deleted while open is refused; a symlink and its file are one ledger; a line that is not a record names its line instead of a raw `TypeError`.
    - The real-path lookup is 2 synchronous fs calls per store creation. Hard links are not resolved, and a second process on one file can still fork the chain (README).
    - Tests: `policy/__tests__/chain.test.ts`, the shared `store-suite.ts`.
- [x] Task 3: The ledger is an audit page source, and a tenant exports all of its users
  - Acceptance Criteria:
    - Functional:
      - `policyDecisionAuditSource(store)` returns an `AuditPageSource` (`audit-export.ts:75-77`): `read({ tenantId, cursor, limit })` calls `store.query({ tenantId, scope: "tenant", cursor, limit, order: "asc" })` (plan 254 Task 10's tenant query) and maps each record to `{ record }`; `legalHold` is set when the host passes `isHeld(record)`.
      - Cursors are re-readable (the store's cursor is a record id), which satisfies plan 241 Task 7's restart rule.
      - The `governance.audit` service (`index.ts:230-236`) gains `exporter(options)` building `createAuditExporter` over this source with the host's signer and sinks.
      - The exporter's chain stays as it is (it chains the exported envelopes); the README says the export carries each record's ledger `digest`, so an auditor can match exported and stored chains.
    - Performance: One page query per batch; no full-ledger read.
    - Code Quality: A small adapter; no change to the exporter.
    - Security: The export is tenant-scoped by the source's `tenantId`; a source read for another tenant returns nothing.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/governance/src/policy/audit-export.ts:55-160,301-485`, `index.ts:230-236`, `policy/types.ts:71-84`; plan 241 Task 7; plan 254 Task 10
    - Options Considered:
      - Let hosts write the adapter — rejected: every host would write the same ten lines, and the tenant-query flag is easy to get wrong.
    - Chosen Approach:
      - Ship the adapter and expose it through the existing service.
    - API Notes and Examples:
      ```ts
      const exporter = createAuditExporter({ source: policyDecisionAuditSource(ledger), cursorStore, signer, wormSink });
      await exporter.exportNext({ tenantId: "acme" });
      ```
    - Files to Create/Edit:
      - `packages/extensions/governance/src/policy/ledger-source.ts`: new; `policy/index.ts`, `index.ts`
      - `packages/extensions/governance/src/policy/__tests__/ledger-source.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive; regenerate, diff in the note
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `packages/extensions/governance/README.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.2 "Tamper-evident ledger … with tenant-wide export"; area bullet "a `PolicyDecisionStore` → `AuditPageSource` adapter, tenant-wide export"
  - Test Cases to Write:
    - `ledger_source_exports_every_user_of_the_tenant`.
    - `ledger_source_never_reads_another_tenant`.
    - `ledger_source_survives_exporter_restart_mid_page` (with plan 241 Task 7's offset).
    - `exported_records_carry_ledger_digest`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new library export and service member
    - Docs pages to create/edit:
      - `packages/extensions/governance/README.md`: audit export section
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - Shipped in `governance/src/policy/ledger-source.ts`: `policyDecisionAuditSource`, and `exporter(...)` on the `governance.audit` service. Every page is verified before it is served, so a break stops before a WORM write. Page sizes 101 to 500 now work in `export()`.
    - Beyond the re-cuts: a store that returns another tenant's record is refused (`ERR_PRISM_POLICY_OWNERSHIP`).
    - Tests: `ledger-source.test.ts`, `audit-service.test.ts`.
- [x] Task 4: SQLite and Postgres ledger backends, safe across processes
  - Acceptance Criteria:
    - Functional:
      - The ledger migration `policy_decisions` (the first of this plan's three numbers, recorded by Task 1) adds `prism_policy_decisions` (`id` primary key, owner columns, `sequence`, `previous_digest`, `digest`, `policy_id`, `policy_version`, `outcome`, `enforced`, `actor` JSON, `target` JSON, `reason`, `evidence_refs` JSON, `created_at`, `expires_at`) with `UNIQUE (tenant_id, sequence)` and an index on `(tenant_id, created_at, id)`; rollback statement included.
      - `createSqlitePolicyDecisionStore(db)` and `createPostgresPolicyDecisionStore(pool)` (in the store packages, typed against governance's `PolicyDecisionStore` by a type-only import) chain with Task 2's function. Postgres takes `pg_advisory_xact_lock(hashtext('prism_policy:' || tenant))` in the append transaction and reads the tail inside it; SQLite runs an immediate transaction. Two processes appending to one tenant produce one gap-free chain.
      - The `sqliteStore`/`postgresStore` package entries provide the service `governance.ledger` when config `ledger: true`. Governance config `audit.store` gains `"service"` (with `audit.service`, default `governance.ledger`); a missing service is `missing_service` at `createAgent`.
      - Duplicate ids keep `ERR_PRISM_POLICY_DUPLICATE`; a required append failure still denies (governance's existing rule).
      - The stores pass the governance ledger conformance cases (Task 2's chain tests and the existing `policy.test.ts` cases, run against each backend through a shared suite in `policy/__tests__/store-suite.ts`).
    - Performance: One transaction per append (lock, tail read, insert); the task note records appends per second for one tenant on SQLite and live Postgres.
    - Code Quality: The SQL goes in the shared `store-codecs` modules over the dialect and driver (plan 261 Tasks 15–16), written once.
    - Security: Multi-process writers cannot fork the chain; the table holds no tool arguments (prepare path unchanged).
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/governance/src/{audit,config}.ts`, `policy/{types,store}.ts`; `store-postgres/src/index.ts:116-165` (services provided by the entry), `store-sqlite/src/index.ts`
      - Plan 261 Tasks 15–16 (dialect, driver, shared modules); PostgreSQL 17 advisory locks (`pg_advisory_xact_lock`)
    - Options Considered:
      - Governance imports the store packages — rejected: it would pull `pg` into governance's module graph; a service keeps governance driver-free.
      - Serializable isolation instead of an advisory lock — rejected: retries on every contended append; a per-tenant lock is simpler and bounded.
    - Chosen Approach:
      - Store-owned ledger stores, offered as a service, chained under a per-tenant lock.
    - API Notes and Examples:
      ```jsonc
      { "name": "@arnilo/prism-extensions/store-postgres", "config": { "url": "env:DATABASE_URL", "ledger": true } }
      { "name": "@arnilo/prism-extensions/governance", "config": { "audit": { "store": "service" } } }
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-codecs/src/{persistence-schema,policy-decisions}.ts` (`policy-decisions.ts` new)
      - `packages/extensions/store-sqlite/src/{ddl,migrations,index}.ts`, `packages/extensions/store-postgres/src/{ddl,migrations,index}.ts`
      - `packages/extensions/governance/src/{audit,config}.ts`; `policy/__tests__/store-suite.ts`: new
      - `packages/extensions/store-sqlite/src/__tests__/policy-ledger.test.ts`, `packages/extensions/store-postgres/src/__tests__/policy-ledger.integration.test.ts` (live): new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive; regenerate, diff in the note
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - Store and governance READMEs, `docs/host-security.md` (least-privilege table list gains the table), `CHANGELOG.md`
    - References:
      - REPORT §7.2 "… and a SQLite/Postgres backend. The file ledger is 0644, unchained at rest and unsafe across processes."; ext-policy G6; plan 259 Task 3 (names this plan)
  - Test Cases to Write:
    - `two_processes_append_one_gap_free_chain` (SQLite, two `bun` subprocesses × 50 appends).
    - `postgres_concurrent_appends_one_chain` (live, two pools).
    - `ledger_migration_creates_and_rolls_back` (both dialects): fails if the table, the unique key or the rollback is missing.
    - `governance_audit_service_store_uses_the_ledger_service`; `missing_ledger_service_fails_create_agent`.
    - The shared ledger suite passes on memory, file, SQLite and Postgres.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a migration, a service, config keys
    - Docs pages to create/edit:
      - `packages/extensions/store-sqlite/README.md`, `packages/extensions/store-postgres/README.md`: `ledger`, the service, the ledger migration by its number
      - `packages/extensions/governance/README.md`: `audit.store: "service"`
      - `docs/host-security.md`: table list
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - Shipped: migration `021_policy_decisions`, `createSqlPolicyDecisionStore` in store-codecs, a ledger on both SQL stores (`ledger: true` provides `governance.ledger`), `audit.store: "service"`, and the wiring in the prism-agent enterprise profile.
    - Appends are safe across processes: an immediate transaction on SQLite, an advisory lock per tenant on Postgres. Removing either makes its concurrency test fail.
    - Review fixes: several pools can create the table at once, a role with only SELECT and INSERT can open the ledger, and Postgres transactions state `READ COMMITTED`.
    - Measured once on a busy host: 3.57 ms (SQLite) and 2.07 ms (Postgres) per append.
    - Tests: `policy-ledger.test.ts` (SQLite), `policy-ledger.integration.test.ts` (live).
- [x] Task 5: Retention policies are stored, and sessions carry an expiry the sweep honors
  - Acceptance Criteria:
    - Functional:
      - `PersistenceLifecycleStore` (`store-codecs/src/lifecycle.ts:123-134`) gains `putRetentionPolicy(input)`, `deleteRetentionPolicy({ id, …scope })`, and `assignRetentionPolicy({ sessionId, policyId, …scope })`. They write `prism_retention_policies` (`persistence-schema.ts:448-461`) and `prism_sessions.retention_policy_id` (`:236`), scope-checked like holds. `queryRetentionPolicies` (kernel, `ProductionPersistenceStore`) now returns written rows.
      - A policy with a field the sweep does not enforce (`maxEntriesPerSession`, `maxTotalBytes`, `appliedKinds`) is refused at `put` with `ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED` (plan 261 Task 6's code), so no stored policy promises what is not done. `archiveStore` is accepted (Task 8).
      - `setSessionExpiry({ sessionId, expiresAt, …scope })` writes `prism_sessions.expires_at` (`:235`); `null` clears it.
      - `applyRetention({ policyId })` applies a stored policy; `applyRetention({ policy })` keeps working for hosts that pass one inline.
    - Performance: One indexed write per call.
    - Code Quality: Written once in the shared lifecycle module (plan 261 Task 16).
    - Security: Policy and expiry writes are scope-checked; a tenant cannot assign a policy to another tenant's session (the session scope check of plan 241 Task 8).
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/store-codecs/src/lifecycle.ts`, `persistence-schema.ts:225-240,448-476`; `src/contracts-core/persistence.ts:255-266`; plan 261 Tasks 5–6, 16
    - Options Considered:
      - Keep retention host-held (pass a policy each call) — rejected: the review asks for stored policies; an auditor needs to read what applies.
    - Chosen Approach:
      - Writers for the existing table and columns, refusing unenforced fields.
    - API Notes and Examples:
      ```ts
      const policy = await lifecycle.putRetentionPolicy({ tenantId: "acme", name: "90d", maxAgeDays: 90, archiveStore: "s3-archive" });
      await lifecycle.assignRetentionPolicy({ tenantId: "acme", sessionId, policyId: policy.id });
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-codecs/src/lifecycle.ts` (types and shared implementation)
      - `packages/extensions/store-sqlite/src/lifecycle.ts`, `packages/extensions/store-postgres/src/lifecycle.ts` (wrappers, if any remain after plan 261)
      - `packages/extensions/store-sqlite/src/__tests__/lifecycle.test.ts`, `store-postgres/src/__tests__/postgres-integration.test.ts`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive; regenerate, diff in the note
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - Store READMEs, `docs/host-security.md` (retention), `CHANGELOG.md`
    - References:
      - stores-knowledge SK-18 (no writer for `prism_retention_policies`); REPORT §7.2 "Legal hold and retention as a real subsystem: … policies stored in the table that exists"
  - Test Cases to Write:
    - `put_policy_is_returned_by_query_retention_policies`: fails today (always empty).
    - `unenforced_policy_field_is_refused_at_put`.
    - `assign_policy_across_tenants_is_refused`.
    - `apply_retention_by_policy_id`.
    - Postgres twins (live).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — lifecycle methods
    - Docs pages to create/edit:
      - Store READMEs: "Retention policies"
      - `docs/host-security.md`: retention paragraph
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - Shipped in `store-codecs/src/retention.ts`: `putRetentionPolicy`, `deleteRetentionPolicy`, `assignRetentionPolicy`, `setSessionExpiry`, and `applyRetention({ policyId })`. A session is due when it has expired or its policy age has passed.
    - A stored policy applies to unassigned sessions only with `metadata: { default: true }` (corrected in Task 7).
    - Review fixes: an assigned policy stays when an entry clears an owner column; times after the year 9999 are refused; migration 022 rewrites old expiries as UTC text, and the sweep reads only that form as due, so an older writer cannot end a session early.
    - Tests: `retention-hold-cases.ts`, run on both stores.
- [x] Task 6: Every store delete path checks holds for its resource kind
  - Acceptance Criteria:
    - Functional:
      - One `heldResources({ kind, ids })` query in the shared lifecycle module (by `resource_kind`, `resource_id`, any scope — plan 241 Task 8's rule) is called by every delete path Task 1 (b) lists: session delete and retention (already, via plan 241's function), checkpoint delete (`kind: "checkpoint"`), event `cleanup` and `events.sweep` (`kind: "event"`, and the session hold covers its runs' events), run/tool-call/usage deletes inside a session purge (covered by the session hold), feedback deletes (`kind: "feedback"`), and Task 10's crypto-shred (any hold under the tenant blocks it).
      - A held row is skipped by bulk paths (reported in a `skippedHeld` count) and refused with `ERR_PRISM_LIFECYCLE_HELD` by single-item paths.
      - Legal holds gain optional `expiresAt` (the hold-expiry migration, the second of this plan's three numbers, after the ledger migration: a nullable column on `prism_legal_holds`, with an index usable without the owner prefix: `(resource_kind, resource_id)`); an expired hold no longer blocks and is reported by `listLegalHolds` as expired.
      - The kernel fork cleanup (`src/agent-session/session.ts:1857`) goes through `deleteSession` and so through the hold check; it already treats a failure as "not removed".
    - Performance: One indexed lookup per delete batch.
    - Code Quality: One hold query; no path keeps its own copy.
    - Security: `docs/host-security.md:185` ("Hold always blocks delete") becomes true for every resource kind the stores delete.
  - Approach:
    - Documentation Reviewed:
      - Task 1 (b); `store-codecs/src/lifecycle.ts:5,40-70`; `store-sqlite/src/checkpoints.ts:56`; `store-postgres/src/checkpoints.ts:165`, `event-source.ts:256-287`; plan 241 Task 8; plan 261 Tasks 6, 8
    - Options Considered:
      - Holds only on sessions — rejected: a hold on an event or checkpoint resource kind exists in the API and is ignored today.
    - Chosen Approach:
      - One query, called from every delete path; hold expiry.
    - API Notes and Examples:
      ```ts
      await lifecycle.putLegalHold({ tenantId: "acme", resourceKind: "checkpoint", resourceId: "cp-9", reason: "litigation", expiresAt: "2027-06-30T00:00:00Z" });
      await checkpoints.delete("cp-9"); // throws ERR_PRISM_LIFECYCLE_HELD
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-codecs/src/{lifecycle,persistence-schema}.ts`; checkpoint and event-source modules in both stores (or their shared forms after plan 261)
      - The hold-expiry migration in both stores' migration maps; rollback statement
      - Tests: `store-sqlite/src/__tests__/holds.test.ts` (new), Postgres live twin
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: regenerate, diff in the note
      - `packages/hosts/host-builder/data/{api,errors}.json`: regenerate
      - Store READMEs, `docs/host-security.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.2 "holds checked in every delete path"; plan 241 Task 8 (stores-knowledge SK-S1, SK-S2)
  - Test Cases to Write:
    - `held_checkpoint_is_not_deleted`: fails today.
    - `event_cleanup_and_sweep_skip_held_sessions_events`.
    - `expired_hold_no_longer_blocks`.
    - `hold_lookup_uses_resource_index` (query plan check on SQLite `EXPLAIN QUERY PLAN`).
    - Postgres twins (live).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — deletes refused or skipped under holds; hold expiry
    - Docs pages to create/edit:
      - `docs/host-security.md`: holds per resource kind
      - Store READMEs
      - `CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - Shipped: one hold rule in `store-codecs/src/holds.ts` for every delete path on both stores, hold expiry (migration `022_legal_hold_expiry`), and one advisory lock on Postgres for holds against deletes.
    - Housekeeping callers (headless answers, channel journal, workflow cancel requests, and the coding process recovery list) skip a held record and go on.
    - Review fixes: a run hold is also found through entries, tool calls, usage and evaluations; a stricter default isolation level no longer lets a delete miss a hold.
    - Standalone checkpoint stores have no hold table and check nothing (README).
    - Tests: `holds.test.ts`, `holds.integration.test.ts`, `process-recovery.test.ts`.
- [x] Task 7: A host-called retention sweep
  - Acceptance Criteria:
    - Functional:
      - `lifecycle.sweep({ limit?, signal?, now? })` (store-level, across tenants, host-called like plan 261's `events.sweep`): for each stored policy, applies it to the sessions assigned to it and to sessions of its scope with no assignment when the policy is the scope's default (`metadata.default: true`); then deletes sessions whose `expires_at` is past. Each delete goes through Task 8's archive step when the policy names `archiveStore`, then through plan 241's hold-checked delete. Returns `{ deleted, archived, skippedHeld, failed }` counts and stops at `limit` (default 500) or on abort.
      - The package entries never start a timer; the README shows a host schedule and the headless scheduler option, with cost.
      - A sweep never deletes a session outside the policy's scope (the session scope check).
    - Performance: Keyset-paged discovery (plan 261 Task 6); one transaction per session.
    - Code Quality: In the shared lifecycle module; reuses discovery and the delete function.
    - Security: The sweep is host-only (no tool or remote method exposes it); held sessions are counted, never touched.
  - Approach:
    - Documentation Reviewed:
      - Plan 261 Tasks 6, 8; `store-codecs/src/lifecycle.ts:72-84`; `docs/operations.md`
    - Options Considered:
      - A timer inside the store — rejected: deletes the host did not schedule, and a store opened by a short-lived CLI would race.
    - Chosen Approach:
      - One host-called, bounded sweep.
    - API Notes and Examples:
      ```ts
      setInterval(() => void persistence.lifecycle.sweep({ limit: 500 }), 3_600_000);
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-codecs/src/lifecycle.ts`; store wrappers
      - `packages/extensions/store-sqlite/src/__tests__/sweep.test.ts`: new; Postgres live twin
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: regenerate, diff in the note
      - Store READMEs, `docs/operations.md` (scheduling), `CHANGELOG.md`
    - References:
      - REPORT §7.2 "a scheduled sweep"; area bullet "a scheduled sweep using `expires_at`"
  - Test Cases to Write:
    - `sweep_applies_stored_policies_and_expiry`.
    - `sweep_skips_held_sessions_and_counts_them`.
    - `sweep_stays_in_policy_scope`.
    - `sweep_stops_at_limit_and_on_abort`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a lifecycle method
    - Docs pages to create/edit:
      - Store READMEs: the sweep, a schedule example, its cost
      - `docs/operations.md`: retention scheduling
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - Shipped: `lifecycle.sweep({ limit, maxFailures, signal, now })` on both stores. Deletes compare the session with the state that was read (`expected`), and answer `changed` when it differs.
    - Review fixes: a broken archive stops only its own policy; feedback, evaluations and run updates that arrive during a delete are no longer lost.
    - Cost: SQLite needs 42 to 93 ms per deleted session with 40,000 stored entries, because `parent_id` has no index. That cost was there before this plan.
    - Tests: `retention-sweep-cases.ts`, run on both stores.
- [x] Task 8: Archive before delete
  - Acceptance Criteria:
    - Functional:
      - `RetentionArchive` (store-codecs type): `write({ tenantId, sessionId, policyId, format, bytes, sha256 }) → Promise<{ ref: string; sha256: string }>`. Hosts register archives by name with the store (`createSqlitePersistence({ archives: { "s3-archive": archive } })`) or, from JSON config, through services named `retention.archive.<name>`.
      - Before deleting a session whose policy names `archiveStore`, the sweep (and `applyRetention`) exports it (plan 269's session export when landed, else the store's ordered entries as JSON lines; Task 1 (a) records which), hashes it, writes it, and deletes only when the returned `sha256` matches. A failed or mismatched write leaves the session in place and counts it in `failed`.
      - An unknown `archiveStore` name fails `putRetentionPolicy` (when the archive is known at put time) and the sweep item (otherwise), never deleting.
    - Performance: One export and one archive write per deleted session (stated in the README).
    - Code Quality: The archive is a host seam; Prism ships no cloud SDK for it.
    - Security: Delete happens only after a verified archive write; the archive receives redacted stored data as is (encrypted columns stay encrypted when Task 9 is on, and the README says so).
  - Approach:
    - Documentation Reviewed:
      - `persistence-schema.ts:448-461` (`archive_store`), `store-codecs/src/lifecycle.ts`; plan 269 (export format); `docs/disaster-recovery.md`
    - Options Considered:
      - Ship an S3 archive — rejected: a cloud SDK for one sink; hosts own their archive (as `AuditWormSink` already does, `audit-export.ts:127-130`).
    - Chosen Approach:
      - A named host archive, verified before delete.
    - API Notes and Examples:
      ```ts
      createPostgresPersistence({ connectionString, archives: { "s3-archive": { write: async (item) => ({ ref: await putObject(item), sha256: item.sha256 }) } } });
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-codecs/src/{lifecycle,archive}.ts` (`archive.ts` new); store option types and package entries
      - `packages/extensions/store-sqlite/src/__tests__/archive.test.ts`: new; Postgres live twin
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: regenerate, diff in the note
      - Store READMEs, `docs/disaster-recovery.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.2 "archive before delete"; area bullet "archive-before-delete through the unused `archive_store` column"
  - Test Cases to Write:
    - `archive_write_precedes_delete`.
    - `failed_archive_keeps_the_session`; `digest_mismatch_keeps_the_session`.
    - `unknown_archive_name_never_deletes`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — store options and a seam
    - Docs pages to create/edit:
      - Store READMEs: "Archive before delete"
      - `docs/disaster-recovery.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - Shipped in `store-codecs/src/archive.ts`: `RetentionArchive`, the `prism-session-archive-v1` format and `readSessionArchive`. Order: hold check, export, write, compare sha256, delete. The `archives` option or the service `retention.archive.<name>` names the target.
    - Owner decisions (2026-12-23): the archive holds the stored ciphertext, and covers entries and ledger rows. After `destroyTenantKeys` an encrypted archive cannot be read.
    - Tests: `archive.test.ts` and the live twin, which restores the entries with `importSession`.
- [x] Task 9: A content codec seam in the shared row mappers
  - Acceptance Criteria:
    - Functional:
      - `createSessionRowMappers` (`store-codecs/src/index.ts:153-193`) takes an optional `ContentCodec`: `{ encode(value: string, aad: ContentAad): Promise<string>; decode(value: string, aad: ContentAad): Promise<string> }` with `ContentAad = { table, column, rowId, tenantId }`. The mappers become async where a codec is present; the columns from Task 1 (c) pass through it (default list: entry `message`, `event`, `data`, `summary`; event payload; tool-call `arguments`, `result`, `progress`). `metadata` stays plaintext (owner stamps and kinds are read by queries); the README says not to put content in metadata.
      - An encoded value is a self-describing string `pe1:<keyId>:<base64 iv>:<base64 tag>:<base64 ciphertext>`, stored as text (SQLite) or as a JSON string (Postgres `json`/`jsonb` columns). Reading a plaintext row with a codec present returns it unchanged (mixed stores during rollout); reading an encoded row without a codec fails with `ERR_PRISM_PERSISTENCE_ENCRYPTED`.
      - With a codec, the search body is not written (`entrySearchFields`, `search.ts:11-22`), and `searchSessions` follows `encryption.search`: `"labels"` (match labels only, stated in results metadata) or `"off"` (default; `UnsupportedStoreCapabilityError`). No silent partial search.
      - Both stores pass `storeConformance` and the parity suite with a test codec (a reversible fake), and with no codec unchanged.
    - Performance: With no codec the mappers stay synchronous-equivalent (no extra await per row; measured in the note). With a codec, one AES-GCM operation per encoded column.
    - Code Quality: One seam in the shared mappers; the stores pass it through.
    - Security: A tampered or moved ciphertext fails authentication (AAD binds table, column, row and tenant) with `ERR_PRISM_PERSISTENCE_DECRYPT`, naming the row id only.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/store-codecs/src/index.ts:100-260`, `search.ts`; Task 1 (c), (d); plan 261 Tasks 15–16
    - Options Considered:
      - Database-native encryption (pgcrypto, SQLCipher) — rejected: keys would live in the database session, and SQLite would need a different driver; envelope encryption in the codec works for both and keeps keys with the host's KMS.
      - Encrypt `metadata` too — rejected: owner stamps are queried (plan 246) and kinds are filtered.
    - Chosen Approach:
      - A codec in the mappers, AAD-bound, with explicit search behavior.
    - API Notes and Examples:
      ```ts
      createSqlitePersistence({ path, encryption: { codec, search: "labels" } });
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-codecs/src/{index,search,codec}.ts` (`codec.ts` new)
      - `packages/extensions/store-sqlite/src/persistence.ts` (and its shared modules), `packages/extensions/store-postgres/src/{persistence,event-source}.ts`
      - `packages/extensions/store-codecs/src/__tests__/codec.test.ts`: new; `parity.test.ts`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: regenerate, diff in the note
      - `packages/hosts/host-builder/data/{api,errors}.json`: regenerate
      - `packages/extensions/store-codecs/README.md`, store READMEs, `CHANGELOG.md`
    - References:
      - REPORT §7.2 "Encryption at rest: a codec seam for envelope encryption of message and event columns"; area bullet "Encryption at rest hook"
  - Test Cases to Write:
    - `codec_encodes_listed_columns_only`.
    - `moved_ciphertext_fails_aad`.
    - `plaintext_rows_read_through_a_codec`.
    - `encoded_row_without_codec_fails_closed`.
    - `search_off_with_codec_is_unsupported`; `search_labels_matches_labels_only`.
    - `storeConformance` with and without the fake codec on SQLite and Postgres (live).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — store options and codec type
    - Docs pages to create/edit:
      - `packages/extensions/store-codecs/README.md`: the seam
      - Store READMEs: encryption and search
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - Shipped in `store-codecs/src/codec.ts`: the `ContentCodec` seam, `CONTENT_COLUMNS`, `pe1` envelopes and `encryption: { codec, search? }` on both stores. Search over message text is off with encryption; `search: "labels"` keeps labels only.
    - Review fixes: damaged ciphertext is an error and never content; a store without a codec refuses an encrypted summary in search.
    - Without a codec the measured cost is within noise on SQLite. It was not measured on Postgres.
    - Tests: `codec-cases.ts`, run on both stores, including `storeConformance`.
- [x] Task 10: Per-tenant data keys wrapped by `HostKms`, rotation and crypto-shredding
  - Acceptance Criteria:
    - Functional:
      - The data-key migration (the third of this plan's three numbers, after the hold-expiry migration) adds `prism_data_keys` (`key_id` primary key, owner columns, `wrapped_dek`, `created_at`, `retired_at`, `destroyed_at`); rollback statement included.
      - `createKmsContentCodec({ kms: HostKms, keys })` (store-codecs, typed against keyring's `HostKms` with a type-only import) implements Task 9's codec: per `tenantId` (an unscoped row uses the `""` tenant key), the active key is created on first use (random 32-byte DEK, `kms.wrapKey`), cached unwrapped for `cacheMs` (default 300,000) and zeroed on eviction and on dispose.
      - `rotateTenantKey({ tenantId })` marks the active key retired and creates a new one; old rows still decrypt; `reencrypt({ tenantId, limit })` rewrites rows under the active key in batches.
      - `destroyTenantKeys({ tenantId })` deletes the tenant's wrapped DEKs (sets `destroyed_at`, clears `wrapped_dek`), unless any hold exists under that tenant (`ERR_PRISM_LIFECYCLE_HELD`); afterwards reads of that tenant's rows fail with `ERR_PRISM_PERSISTENCE_KEY_DESTROYED`.
      - JSON config: the store entries gain `encryption: { enabled: true, search?: "labels" | "off", cacheMs? }`; the `HostKms` comes from the service `persistence.kms` (a host package provides it). Enabled with no service is `missing_service` at `createAgent`.
    - Performance: One KMS unwrap per tenant per cache period; one wrap per new key.
    - Code Quality: Key management in one module beside the codec; no cloud KMS SDK (the host owns `HostKms`).
    - Security: Plaintext DEKs never touch the database or logs; a KMS failure fails the read or write (`ERR_PRISM_PERSISTENCE_KMS`), never falls back to plaintext.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/keyring/src/kms.ts:10-80` (envelope, `zero`, timeouts), plan 259 Task 11 (DEK zeroing, AAD); Task 9
    - Options Considered:
      - One key for the whole store — rejected: per-tenant keys allow crypto-shredding one tenant, which the review's "keyed per tenant" asks for.
      - Store unwrapped keys in the database — rejected: defeats envelope encryption.
    - Chosen Approach:
      - Per-tenant wrapped DEKs with a bounded cache, rotation and shredding.
    - API Notes and Examples:
      ```ts
      const codec = createKmsContentCodec({ kms: hostKms, keys: persistence.dataKeys });
      await persistence.dataKeys.destroyTenantKeys({ tenantId: "acme" });
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-codecs/src/{data-keys,persistence-schema}.ts` (`data-keys.ts` new); both stores' migrations and package entries
      - `packages/extensions/store-codecs/src/__tests__/data-keys.test.ts`: new (with `createMemoryHostKms`); Postgres live twin
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: regenerate, diff in the note
      - `packages/hosts/host-builder/data/{api,errors}.json`: regenerate
      - `examples/encrypted-store.ts`: new (SQLite, memory KMS); `examples/README.md`; `scripts/e2e-coverage.json`
      - Store READMEs, `docs/host-security.md` (encryption at rest), `CHANGELOG.md`
    - References:
      - REPORT §7.2 "keyed per tenant. Wire the unwired `HostKms`"; ext-policy S8 ("no KMS-backed backend is wired")
  - Test Cases to Write:
    - `tenant_keys_are_distinct_and_wrapped`.
    - `rotation_keeps_old_rows_readable_and_reencrypt_moves_them`.
    - `destroyed_tenant_rows_fail_with_key_destroyed`.
    - `destroy_refused_under_hold`.
    - `kms_failure_fails_closed`.
    - `unwrapped_dek_is_zeroed_on_eviction`.
    - `encryption_enabled_without_kms_service_fails_create_agent`.
    - `examples_demos_run_to_completion_and_emit_no_secret` with the new example.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — migration, config, service, library exports
    - Docs pages to create/edit:
      - Store READMEs, `docs/host-security.md`: "Encryption at rest" (keys, rotation, shredding, search, cost)
      - `examples/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - Shipped: migration `023_data_keys`, `encryption: { kms, cacheMs, kmsTimeoutMs }`, and `dataKeys` with `rotateTenantKey`, `reencrypt`, `destroyTenantKeys` and `createTenantKey`. JSON config takes the service `persistence.kms`.
    - Deviation: there is no `createKmsContentCodec` export; the codec is `persistence.dataKeys.codec`.
    - `destroyTenantKeys` is refused under a legal hold and while content remains that the tenant's keys do not protect.
    - Review fix: text that Postgres cannot decode in one row no longer blocks key work for every tenant.
    - SQLite keeps old text in free pages until optimize, VACUUM and a WAL checkpoint (README steps).
    - Tests: `data-key-cases.ts` on both stores; `examples/encrypted-store.ts`. Only fake key services were used.
- [x] Task 11: The keyring vault can be wrapped by `HostKms`
  - Acceptance Criteria:
    - Functional:
      - `openEncryptedCredentialStore` takes `kms?: HostKms` as an alternative to `getPassphrase`; exactly one is required. With `kms`, the vault is a `KmsEnvelope` (version 2 with AAD after plan 259 Task 11) written through the same lock and reload path (plan 244 Task 3).
      - Package config `file.kms: "service"` makes the keyring consume the `keyring.kms` service; absent service → `warn` status note and no backend (keyring's existing rule: `keyring:` refs answer `undefined`, `index.ts:229-254`).
      - A vault cannot be opened with the other mode; `rotateEncryptedCredentialStorePassphrase` gains a `toKms` option to migrate a passphrase vault to KMS once.
    - Performance: One KMS unwrap per open and one wrap per write.
    - Code Quality: One vault body (plan 259 Task 11); the KMS mode is a different `{ load, persist }` pair.
    - Security: No passphrase on disk or in env for KMS vaults; key material zeroed (plan 259 Task 11).
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/keyring/src/{kms,encrypted-store,index}.ts`; plans 244 Task 3, 259 Task 11
    - Options Considered:
      - A separate `kms-file` backend name — rejected: same file format family and lock; one backend with two key sources is simpler.
    - Chosen Approach:
      - A second key source for the encrypted file backend.
    - API Notes and Examples:
      ```jsonc
      { "name": "@arnilo/prism-extensions/keyring", "config": { "backend": "file", "file": { "path": "/var/lib/prism/vault.json", "kms": "service" } } }
      ```
    - Files to Create/Edit:
      - `packages/extensions/keyring/src/{encrypted-store,index,types}.ts`
      - `packages/extensions/keyring/src/__tests__/kms-vault.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: regenerate, diff in the note
      - `packages/extensions/keyring/README.md`, `CHANGELOG.md`
    - References:
      - ext-policy S8 (no KMS-backed backend); area keyring bullet "`HostKms`-backed vault backend (kms.ts is unwired)"
  - Test Cases to Write:
    - `kms_vault_round_trips_and_survives_two_handles`.
    - `passphrase_vault_refuses_kms_open`; `migrate_passphrase_vault_to_kms`.
    - `missing_kms_service_notes_and_answers_undefined`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — store option, config key
    - Docs pages to create/edit:
      - `packages/extensions/keyring/README.md`: KMS-wrapped vault
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - Shipped: a vault can be wrapped by `HostKms` instead of a passphrase (`file.kms: "service"`, service `keyring.kms`), and `rotateEncryptedCredentialStorePassphrase({ toKms })` moves a vault. There is no way back to a passphrase (README: keep a copy).
    - Review fixes: an empty wrapped key never replaces a vault; reads during a key service outage share one failed call for 10 s.
    - Tests: `kms-vault.test.ts`. No real key service was used.
- [x] Task 12: Remote secrets — the backend seam and HashiCorp Vault
  - Acceptance Criteria:
    - Functional:
      - Keyring config gains `remote: Record<name, { backend: "vault" | "aws" | "gcp"; path: string; field?: string; version?: string }>` and `backends: { vault?: …; aws?: …; gcp?: … }`, both `x-prism-authority` (plan 253 Task 9). `keyring:<name>` with `name` in `remote` resolves from that backend; `store`/`delete` on such a name throw `CredentialStoreError("credential_ref_readonly")`. Other names behave as today. In plan 254 Task 4's principal mode, remote names are host-wide (treated as `shared`).
      - A resolved value is cached per name for `cacheMs` (default 300,000, ≥ 0) and joins the agent's secret set as every resolve does. A backend error resolves `undefined` and emits one `warn` status note per name per minute naming the backend and the HTTP status, never the value or the token.
      - Vault: `backends.vault = { address, namespace?, auth: { token: "<ref>" } | { appRole: { roleId: "<ref>", secretId: "<ref>", mount? } } | { kubernetes: { role, jwtPath?, mount? } } }`. Reads `GET {address}/v1/{path}` with `X-Vault-Token` (and `X-Vault-Namespace`); for KV v2 the value is `data.data[field]` (`field` required when the secret has more than one key). Login tokens from AppRole/Kubernetes are renewed by logging in again when a read gets 403, at most once per read. Requests go through `pinnedFetch` (`@arnilo/prism/net`, `src/pinned-fetch.ts:50`) with `ssrf: { allowedHostnames: [<address host>] }`; a private Vault address needs the host to add its range in `backends.vault.allowCidrs` (passed as the policy's CIDR allow-list, `src/media-types.ts:14-30`), since `denyPrivateHosts` is on by default; redirects are refused; `maxResponseBytes` is 64 KiB.
    - Performance: One request per name per cache period; one login per token lifetime.
    - Code Quality: `backends/types.ts` defines `SecretBackend { read(location, signal): Promise<string | undefined> }`; Vault is `backends/vault.ts` with native fetch (no SDK).
    - Security: Tokens and role secrets are refs resolved through the delegate (`env:` or the local keyring), never literals; a value never appears in notes, errors or `inspect()`.
  - Approach:
    - Documentation Reviewed:
      - HashiCorp Vault docs (context7 `/websites/developer_hashicorp_vault`, read 2026-12-05): KV v2 read `GET /v1/{mount}/data/{path}` with header `X-Vault-Token`; response `data.data` (key/value pairs) and `data.metadata.version`. Auth endpoints per Task 1 (g).
      - `packages/extensions/keyring/src/index.ts:160-280`, `src/packages/schema.ts:63`, `src/contracts-core/resources.ts:43-70`; plan 254 Task 4
    - Options Considered:
      - New ref schemes (`vault:…`) — rejected: `SECRET_REF` and every package schema accept only `env:`/`keyring:` (Task 1 (e)); a scheme change touches the kernel and every schema, while a name map changes one package.
      - A separate `secrets` subpath claiming the credentials slot — rejected: one slot owner; the keyring would then be unusable beside it.
      - The `node-vault` client — rejected: three HTTP calls do not need a dependency.
    - Chosen Approach:
      - A name map in the keyring with pluggable read-only backends; Vault over fetch.
    - API Notes and Examples:
      ```jsonc
      { "remote": { "openai": { "backend": "vault", "path": "kv/data/prism/openai", "field": "key" } },
        "backends": { "vault": { "address": "https://vault.internal:8200", "auth": { "kubernetes": { "role": "prism" } } } } }
      ```
    - Files to Create/Edit:
      - `packages/extensions/keyring/src/backends/{types,vault,cache}.ts`: new; `src/{index,types}.ts` (config, resolver)
      - `packages/extensions/keyring/src/__tests__/remote-vault.test.ts`: new (a local fake Vault server)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: regenerate, diff in the note
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `packages/extensions/keyring/README.md`, `docs/credentials-and-redaction.md` (remote backends), `CHANGELOG.md`
    - References:
      - REPORT §7.2 "Secrets backends: Vault, AWS and GCP resolvers"; area keyring bullet "Vault/AWS/GCP resolvers"
  - Test Cases to Write:
    - `keyring_name_resolves_from_vault_kv2`.
    - `remote_name_is_read_only`.
    - `vault_403_relogs_once_then_fails_closed`.
    - `backend_error_notes_without_value_or_token`.
    - `remote_value_is_cached_for_cache_ms`.
    - `literal_vault_token_is_refused_by_schema`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — config keys
    - Docs pages to create/edit:
      - `packages/extensions/keyring/README.md`: "Remote secrets", Vault, cost
      - `docs/credentials-and-redaction.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - Shipped in `keyring/src/backends/`: the backend seam, the cache and HashiCorp Vault (token, AppRole, Kubernetes; KV v1 and v2). A wrong remote config gives a note, and the name answers undefined; it never falls through to a local store.
    - Tests: `remote-vault.test.ts` against a loopback fake. No real Vault was used.
- [x] Task 13: Remote secrets — AWS Secrets Manager and GCP Secret Manager
  - Acceptance Criteria:
    - Functional:
      - AWS: `backends.aws = { region, profile? }`. `backends/aws.ts` imports `@aws-sdk/client-secrets-manager` dynamically on first read and sends `GetSecretValueCommand({ SecretId: path, VersionStage: version ?? "AWSCURRENT" })`; the value is `SecretString` (or `field` of it parsed as JSON); `SecretBinary` is refused. Credentials come from the SDK's default Node provider chain (environment, SSO cache, web identity, shared files, ECS/EC2 metadata); Prism passes none.
      - GCP: `backends.gcp = { project }`. `backends/gcp.ts` gets an access token from `google-auth-library` (`GoogleAuth` with the `cloud-platform` scope, Application Default Credentials; imported dynamically) and calls `GET https://secretmanager.googleapis.com/v1/projects/{project}/secrets/{path}/versions/{version ?? "latest"}:access`; the value is base64 `payload.data`, checked against `payload.dataCrc32c` with a local CRC-32C, then `field` of it when set.
      - Both SDKs are optional peer dependencies of `@arnilo/prism-extensions`. A configured backend whose module is missing notes `warn` once and resolves `undefined` for its names (keyring's no-backend rule), and `inspect()` shows it.
    - Performance: SDK modules load only on the first read of a name on that backend.
    - Code Quality: Each backend implements Task 12's `SecretBackend`; no shared code beyond the cache.
    - Security: No cloud credential is configured in Prism; values never logged; a CRC mismatch is a failed read.
  - Approach:
    - Documentation Reviewed:
      - AWS SDK for JavaScript v3 (context7 `/aws/aws-sdk-js-v3`, read 2026-12-05): the Node clients' default credential chain `fromNodeProviderChain()` (env, SSO, web identity, ini, ECS/EC2 metadata); `@aws-sdk/client-secrets-manager` `GetSecretValueCommand` returns `SecretString`/`SecretBinary`.
      - Google Secret Manager (context7 `/websites/cloud_google_secret-manager`, read 2026-12-05): `GET /v1/projects/{PROJECT}/secrets/{SECRET}/versions/{VERSION}:access` returns `payload.data` (base64) and `payload.dataCrc32c`; `VERSION` may be `latest`.
      - `packages/extensions/package.json` (optional peers), `docs/peer-dependencies.md`
    - Options Considered:
      - Hand-written SigV4 for AWS — rejected: the credential chain (IMDS, web identity) is the hard part, and the SDK client is modular.
      - `@google-cloud/secret-manager` (gRPC) — rejected: a much heavier dependency for one REST call; `google-auth-library` gives ADC.
    - Chosen Approach:
      - The AWS client and Google auth library as optional peers, imported on demand.
    - API Notes and Examples:
      ```jsonc
      { "remote": { "db-url": { "backend": "aws", "path": "prod/prism/db", "field": "url" }, "kilo": { "backend": "gcp", "path": "kilo-key" } },
        "backends": { "aws": { "region": "eu-west-1" }, "gcp": { "project": "acme-prod" } } }
      ```
    - Files to Create/Edit:
      - `packages/extensions/keyring/src/backends/{aws,gcp,crc32c}.ts`: new
      - `packages/extensions/keyring/src/__tests__/remote-aws-gcp.test.ts`: new (module stubs and a fake HTTP endpoint)
      - `packages/extensions/package.json`, `bun.lock`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: regenerate, diff in the note
      - `packages/extensions/keyring/README.md`, `docs/peer-dependencies.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.2 "Secrets backends"
  - Test Cases to Write:
    - `aws_secret_string_and_field_resolve`; `aws_secret_binary_is_refused`.
    - `gcp_payload_decodes_and_crc_is_checked`; `gcp_crc_mismatch_fails`.
    - `missing_sdk_notes_and_resolves_undefined`.
    - `sdk_not_loaded_unless_a_backend_is_read` (loaded-module list).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — config keys, optional peers
    - Docs pages to create/edit:
      - `packages/extensions/keyring/README.md`: AWS and GCP
      - `docs/peer-dependencies.md`: two optional peers
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - Shipped: AWS Secrets Manager and Google Secret Manager backends, with two optional peers (`@aws-sdk/client-secrets-manager`, `google-auth-library`) that load only when a backend is read. The two entries in `bun.lock` were added by hand and checked with a frozen dry run.
    - The repo test `observability_no_phone_home` now exempts exactly `@aws-sdk/client-secrets-manager`.
    - Regional Google secrets are not supported (README).
    - Tests: `remote-aws-gcp.test.ts` with SDK stand-ins. Neither SDK is installed here, and no real account was used.
- [x] Task 14: Postgres row-level security as an option
  - Acceptance Criteria:
    - Functional:
      - `postgresRowLevelSecurityDdl({ schema, appRole })` returns the statements a host runs once as the schema owner: `ENABLE` and `FORCE ROW LEVEL SECURITY` on every table with owner columns (`prism_sessions`, `prism_runs`, `prism_agent_events`, `prism_tool_calls`, `prism_usage`, `prism_evaluations`, `prism_experiment_reports`, `prism_run_feedback`, `prism_legal_holds`, `prism_tenant_quotas`, `prism_retention_policies`, `prism_policy_decisions`, `prism_data_keys`, `prism_session_append_idempotency`; the list is fixed by Task 1), with `CREATE POLICY prism_tenant ON <t> USING (tenant_id = current_setting('prism.tenant_id', true)) WITH CHECK (same)`; entry, branch-path and stream tables without owner columns get a policy through `EXISTS (SELECT 1 FROM prism_sessions s WHERE s.id = session_id AND s.tenant_id = current_setting('prism.tenant_id', true))`. It is not a migration: RLS is opt-in.
      - `createPostgresPersistence({ rowLevelSecurity: { tenant: () => string | undefined } })` and `persistence.scoped({ tenantId })` (a view bound to one tenant). In RLS mode every statement runs on a checked-out client as `BEGIN; SELECT set_config('prism.tenant_id', $1, true); <statement>; COMMIT`. A call with no tenant is refused before sending (`ERR_PRISM_PERSISTENCE_RLS_SCOPE`); unscoped data is unreachable in this mode, as the README states.
      - At open, the store checks `pg_class.relrowsecurity` and `relforcerowsecurity` for those tables and that `current_user` lacks `BYPASSRLS`; otherwise it fails with `ERR_PRISM_PERSISTENCE_RLS_NOT_ENFORCED` naming the table or the role attribute.
      - Migrations, `events.sweep`, `lifecycle.sweep` and crypto-shred run on an `adminConnectionString` ref (a role with `BYPASSRLS`), required in RLS mode for those operations; without it they throw `ERR_PRISM_PERSISTENCE_RLS_ADMIN`.
      - Proof: plan 254 Task 12's two-principal leg passes on a Postgres store in RLS mode, and passes again in a test build where the store's application-level owner filters are disabled (so the database, not the SQL `WHERE`, enforces isolation).
      - JSON config: `rowLevelSecurity: { enabled: true, adminUrl: "<ref>" }`; the tenant comes from a `persistence.tenant` service (a host function, typically reading an `AsyncLocalStorage` the host sets around `session.run`).
    - Performance: Two more round trips per statement (stated in the README with a measured number from the live leg).
    - Code Quality: The transaction wrapper sits in the Postgres driver (plan 261 Task 16), so every module gets it.
    - Security: Isolation holds even if an application-level scope filter is wrong; fails closed when RLS is not in force or no tenant is known. Policies cover tenant only; account and user narrowing stays in SQL filters (stated).
  - Approach:
    - Documentation Reviewed:
      - PostgreSQL 17 docs (context7 `/websites/postgresql/17`, read 2026-12-05): §5.9 Row Security Policies (enabled tables default-deny without a policy; table owners bypass unless `FORCE ROW LEVEL SECURITY`; superusers and `BYPASSRLS` roles always bypass); `ALTER TABLE … FORCE ROW LEVEL SECURITY`; `row_security` setting; `set_config(name, value, is_local)` and `current_setting(name, missing_ok)`
      - `packages/extensions/store-postgres/src/{persistence,index,ddl}.ts`; Task 1 (d); plan 246 Task 1; plan 254 Tasks 2, 12
    - Options Considered:
      - A `set_config` CTE inside each single statement — rejected: policy evaluation order relative to the CTE is not guaranteed.
      - `SET ROLE` per tenant — rejected: a database role per tenant does not scale and needs `CREATEROLE`.
      - Ship the policies as a numbered migration — rejected: RLS changes who can read what and needs a separate application role; it must be a host's explicit step.
    - Chosen Approach:
      - Opt-in DDL, a per-transaction tenant setting, an open-time enforcement check, and an admin connection for cross-tenant work.
    - API Notes and Examples:
      ```sql
      ALTER TABLE prism.prism_sessions ENABLE ROW LEVEL SECURITY;
      ALTER TABLE prism.prism_sessions FORCE ROW LEVEL SECURITY;
      CREATE POLICY prism_tenant ON prism.prism_sessions
        USING (tenant_id = current_setting('prism.tenant_id', true))
        WITH CHECK (tenant_id = current_setting('prism.tenant_id', true));
      ```
      ```ts
      const persistence = await createPostgresPersistence({ connectionString, rowLevelSecurity: { tenant: () => tenantStorage.getStore()?.tenantId }, adminConnectionString });
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-postgres/src/{rls,persistence,index,types}.ts` (`rls.ts` new); the shared Postgres driver (plan 261 Task 16)
      - `packages/extensions/store-postgres/src/__tests__/rls.integration.test.ts`: new (live; creates an app role)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: regenerate, diff in the note
      - `packages/hosts/host-builder/data/{api,errors}.json`: regenerate
      - `packages/extensions/store-postgres/README.md`, `docs/host-security.md` (multi-tenant hosts: RLS option), `CHANGELOG.md`
    - References:
      - REPORT §7.2 "Ownership end to end … with Postgres row-level security as an option once owner columns are written"; area bullet "Postgres row-level security option"; plans 246, 254
  - Test Cases to Write:
    - `rls_two_principal_leg_passes` and `rls_two_principal_leg_passes_without_app_filters` (live).
    - `rls_open_fails_when_not_forced`; `rls_open_fails_for_bypassrls_role`.
    - `rls_call_without_tenant_is_refused_before_sending`.
    - `rls_sweep_needs_admin_connection`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — options, DDL helper, errors
    - Docs pages to create/edit:
      - `packages/extensions/store-postgres/README.md`: "Row-level security" (setup, roles, cost, limits)
      - `docs/host-security.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - Shipped: `postgresRowLevelSecurityDdl`, a check at open, `rowLevelSecurity` and `adminConnectionString` options, and `persistence.scoped({ tenantId })`. The host runs the DDL. Off by default.
    - The two-principal conformance leg passes with the owner filters switched off, in a process of its own.
    - Review fixes: the open check compares the policy and the hold view with the text the DDL writes; rights granted to PUBLIC are revoked and checked; a parent entry of another tenant is refused.
    - Cost: 3 more round trips per statement, 4 per append. Search does not use the full-text index under a policy.
    - Tests: `rls.integration.test.ts` (live, Postgres 17). A review run also passed on Postgres 18; on 14 one test failed because that version has no `security_invoker` views.
- [x] Task 15: Operational settings in JSON config, an append signal, metrics, and a read pool
  - Acceptance Criteria:
    - Functional:
      - Kernel: `SessionAppendOptions` (`src/contracts-core/session.ts:606-620`) gains `signal?: AbortSignal` (Task 1 (f) placement proof). The session passes the run's signal to `append`. Memory, JSONL, SQLite and Postgres check it before sending and between retries; an aborted append rejects with the signal's reason and writes nothing.
      - Postgres config: `statementTimeoutMs` and `lockTimeoutMs` (sent as `SET statement_timeout`/`lock_timeout` on each new pool client), `queryTimeoutMs` (pg `query_timeout`), `readUrl` (ref; a second pool used only by `listSessions`, `searchSessions` and the ledger `query*` methods; the session's own `list`/`readBranchPath` stay on the primary so the kernel reads its writes). SQLite config: `busyTimeoutMs`.
      - `persistence.metrics()` returns `{ pool?: { total, idle, waiting }, queries: Record<operation, { count, errors, totalMs, maxMs }> }` (pg `Pool` `totalCount`, `idleCount`, `waitingCount`); no timer, counters only.
      - Each new key is documented with its default (today's behavior) and the staleness of the read pool.
    - Performance: Counters only; one `SET` per new client.
    - Code Quality: Settings applied in the Postgres driver's `connect` hook; metrics in the shared driver wrapper.
    - Security: `readUrl` is a ref (`x-prism-secret`); timeouts are host-set values (plan 239 rule: the host's value is the cap).
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/store-postgres/src/index.ts:55-115`, `persistence.ts:157-190`; `packages/extensions/store-sqlite/src/index.ts`; `src/contracts-core/session.ts:63-110,606-620`; `src/agent-session/session.ts` (append call sites; Task 1 names them)
      - PostgreSQL 17: `statement_timeout`, `lock_timeout`; node-postgres pool counters and `query_timeout`
    - Options Considered:
      - Use the pool `options: "-c statement_timeout=…"` connection parameter — rejected: not supported by every pooler (PgBouncer transaction mode); a `SET` on connect is explicit.
      - Route all reads to the replica — rejected: the kernel reads its own appends immediately.
    - Chosen Approach:
      - JSON-configurable timeouts, a scoped read pool, counters, and the append signal.
    - API Notes and Examples:
      ```jsonc
      { "url": "env:DATABASE_URL", "readUrl": "env:DATABASE_READ_URL", "statementTimeoutMs": 5000, "lockTimeoutMs": 1000, "queryTimeoutMs": 10000 }
      ```
    - Files to Create/Edit:
      - `src/contracts-core/session.ts`, `src/agent-session/session.ts` (append call sites), `src/session-stores.ts` (memory store)
      - `packages/extensions/store-jsonl/src/jsonl-store.ts`, `packages/extensions/store-sqlite/src/{index,persistence}.ts`, `packages/extensions/store-postgres/src/{index,persistence,types}.ts`
      - `src/__tests__/append-signal.test.ts`: new; store tests for settings and metrics; Postgres live leg
      - `scripts/compat-baseline/arnilo__prism.txt`, `arnilo__prism-extensions.txt`: regenerate, diff in the note
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `docs/agent.md` (store contract: `append` signal), store READMEs, `docs/operations.md` (metrics), `CHANGELOG.md`
    - References:
      - Area bullet "Operational settings in JSON config (host): `statement_timeout`/`query_timeout`, an AbortSignal on `append`, pool and query metrics; a read pool for list/search"
  - Test Cases to Write:
    - `aborted_append_writes_nothing` (each store).
    - `statement_timeout_applies_to_new_clients` (live).
    - `read_pool_serves_list_and_search_only`.
    - `metrics_count_queries_and_errors`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a kernel option field, config keys, a metrics method
    - Docs pages to create/edit:
      - `docs/agent.md`: `SessionAppendOptions.signal`
      - Store READMEs: settings, read pool staleness, metrics
      - `docs/operations.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - Shipped: `SessionAppendOptions.signal` with a new `append-signal` conformance leg; Postgres statement, lock and query timeouts; a read pool (`readUrl`); `persistence.metrics()` on both stores.
    - The new leg fails a custom store that ignores the signal (`docs/migration.md`).
    - Sweeps, retention, event cleanup, migrations and tenant key work run without the timeouts.
    - Not fixed: pools are not closed on dispose, because closing breaks a session that is open across `agent.reload()`.
    - Tests: `append-signal.test.ts`, `pools.test.ts`, `timeouts.integration.test.ts`, `metrics.test.ts`. The read pool was not tested against a real replica.
- [x] Task 16: An event source over SQLite and an all-runs tail for change-data-capture
  - Acceptance Criteria:
    - Functional:
      - `createSqliteAgentEventSource(db, options)` implements `AgentEventSource` (`src/contracts-protocol.ts:823-850`) over the ledger event tables the SQLite store already has: `append`, `page`, `subscribe` (polling every `pollIntervalMs`, default 250, only while a subscriber exists), `cleanup`. It passes `agentEventSourceConformance` (`src/testing/agent-event-source-conformance.ts`). `sqliteStore` provides it as Postgres provides its source.
      - Both SQL sources gain `tail({ tenantId, after?, limit?, signal })`: an async iterator over every run's events of one tenant in `(sequence, id)` order across runs, resumable from a cursor, host-only (not on any tool or remote method). Postgres wakes it with plan 246 Task 4's notifications; SQLite polls.
      - Holds and encryption apply as for other reads (Task 9's codec decodes payloads).
    - Performance: SQLite polling cost stated (one indexed query per interval per subscriber); no polling without subscribers.
    - Code Quality: The SQLite source reuses the shared event modules (plan 261 Task 16).
    - Security: `tail` is tenant-scoped; an empty `tenantId` is refused.
  - Approach:
    - Documentation Reviewed:
      - `src/contracts-protocol.ts:810-850`, `src/testing/{agent-event-source-conformance,memory-event-source}.ts`; `store-postgres/src/event-source.ts`; plan 246 Task 4; plan 261 Tasks 8–9
    - Options Considered:
      - Logical replication for CDC — rejected: Postgres-only, needs replication privileges; a cursor tail works on both stores.
    - Chosen Approach:
      - A polling SQLite source and a tenant tail on both.
    - API Notes and Examples:
      ```ts
      for await (const event of persistence.events.tail({ tenantId: "acme", after: savedCursor })) await warehouse.write(event);
      ```
    - Files to Create/Edit:
      - `packages/extensions/store-sqlite/src/event-source.ts`: new; `store-sqlite/src/index.ts`; `store-postgres/src/event-source.ts`
      - `packages/extensions/store-sqlite/src/__tests__/event-source.test.ts`: new; Postgres live tail test
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: regenerate, diff in the note
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - Store READMEs, `CHANGELOG.md`
    - References:
      - Area bullet "Event stream for analytics: per-run NOTIFY payloads (plan 246 Task 4), an `AgentEventSource` over SQLite, and an all-runs tail for change-data-capture"
  - Test Cases to Write:
    - `sqlite_event_source_passes_conformance`.
    - `sqlite_source_does_not_poll_without_subscribers`.
    - `tail_spans_runs_in_order_and_resumes`.
    - `tail_refuses_empty_tenant`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new event source and method
    - Docs pages to create/edit:
      - Store READMEs: event source, tail, polling cost
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - Shipped: migration `024_event_position`, one event source for both SQL stores (`store-codecs/src/event-source.ts`), the new SQLite source, and `events.tail({ tenantId, after })` across runs. The SQLite source polls while someone waits.
    - Deviation: the Postgres tail takes the writer lock for one statement only and reads pages without it, so a backlog does not stop writers.
    - Positions are numbered again after a rollback and re-apply, so saved tail cursors are then invalid (README).
    - Review fixes: abort and close end a tail in the middle of a page; a long SQLite backlog leaves room for other work; an older SQLite writer still gets a position.
    - Tests: `event-source-cases.ts` on both stores, `event-tail.integration.test.ts`.
- [x] Task 17: Owner-gated — a Redis (or object-store) session store
  - Acceptance Criteria:
    - Functional:
      - **Gate (first step, before any code).** The executor asks the owner, and records the answers in the task note: (1) build a non-SQL session store at all; (2) Redis or an S3-compatible object store; (3) the driver: Bun's built-in `RedisClient` / `S3Client` (no npm package, Bun-only, which matches the supported runtime; Redis Cluster and Sentinel unsupported by Bun's client) or an npm driver as an optional peer (`ioredis`, `@aws-sdk/client-s3`). **On a no to (1), the task closes here:** the note records the decision and date, the plan's Compromises section says the area bullet was declined, and nothing else changes. On an object-store answer to (2), the executor re-cuts this task in the note before coding: an object store has no atomic append, so `append` needs conditional writes (`If-None-Match: *` per entry key, `If-Match` on the tip object), and a check of the chosen client's conditional-write support against its current docs comes first (as Task 1 (g) does for Vault); the criteria below (conformance legs, holds, codec, load cost, subpath rows) apply unchanged.
      - **On yes with Redis.** A new subpath `@arnilo/prism-extensions/store-redis` provides the `store` slot with `SessionStore` (`src/contracts-core/session.ts:64-110`): `append`, `appendMany`, `list`, `get`, `readBranchPath`, `listSessions`, `deleteSession`, `tipCheck: true`. Keys under a configurable prefix (default `prism:`): `{p}s:{sessionId}:e` (hash, entry id → encoded entry), `{p}s:{sessionId}:o` (list of entry ids in append order), `{p}s:{sessionId}:tip`, `{p}idem:{sessionId}:{key}` (with TTL), and a per-tenant sorted set `{p}t:{tenantId}:sessions` scored by update time for `listSessions`. `append`/`appendMany` run as one Lua script (`EVAL`/`EVALSHA` through the client's raw command call) that checks `expectedParentId`, `tip` and the idempotency key and writes atomically, so two processes cannot fork a linear session.
      - `searchSessions` is not offered (the store answers `agent.sessions.search` with `UnsupportedStoreCapabilityError`, declared through `storeConformance`'s `capabilities` option).
      - Ownership: entries carry the owner stamps as the other stores do (plan 246); `listSessions` and `deleteSession` filter by scope; legal holds live in `{p}holds:{kind}:{id}` and `deleteSession` checks them (Task 6's rule); Task 9's `ContentCodec` applies through the shared row mappers' entry encoding.
      - Config: `url` (`x-prism-secret` ref), `prefix`, `entryTtlSeconds?` (absent: no expiry). The driver loads only in setup; with an npm driver missing, setup notes `warn` and registers no store (the `store-postgres` rule, `store-postgres/src/index.ts:124-131`).
      - Retention sweep, ledger backend, RLS and the event source are not offered by this store; its README says so and points to the SQL stores.
    - Performance: One round trip per `append` (one script call); `list` is one `LRANGE` plus one `HMGET` page; the task note records appends per second on a local Redis.
    - Code Quality: Entry encoding reuses `store-codecs` row mappers; the Lua script is one file with its own test; no shared code with the SQL driver beyond the codecs.
    - Security: Connection string only from a ref; keys are prefixed so a shared Redis is not overwritten; `deleteSession` refuses held sessions; scope checks match the SQL stores.
  - Approach:
    - Documentation Reviewed:
      - Bun v1.4.2 Redis docs (context7 `/oven-sh/bun/bun-v1.4.2`, read 2026-12-05): `new RedisClient(url)` accepts `redis://`, `rediss://`, `redis+unix://` URLs; transactions (`MULTI`/`EXEC`) need raw commands; Redis Sentinel and Cluster are unsupported; subscribing takes over a connection (`duplicate()` for a second one). Bun S3 docs (same source): `S3Client.write(path, data, options)` with `endpoint` for S3-compatible services; conditional-write support is to be confirmed at the gate if an object store is chosen.
      - `src/contracts-core/session.ts:64-120`, `src/testing/store-conformance.ts:51-100`; `packages/extensions/store-postgres/src/index.ts:115-165` (lazy driver, slot provide); `store-codecs/src/index.ts:153-193`
      - references/prism.md §3 probe 11 (new subpath enforcement rows)
    - Options Considered:
      - Build it without asking — rejected: a new driver and subpath with no §7 row is an owner call (the area marks it "missing and larger").
      - `MULTI`/`EXEC` with `WATCH` for the append check — rejected: optimistic retries under contention; a Lua script is atomic in one call.
      - Redis as a cache in front of Postgres — rejected: a second consistency problem; the bullet asks for a store.
    - Chosen Approach:
      - Ask first; on yes, a Redis `SessionStore` with an atomic append script, driver per the owner's answer.
    - API Notes and Examples:
      ```jsonc
      { "name": "@arnilo/prism-extensions/store-redis", "config": { "url": "env:PRISM_REDIS_URL", "prefix": "prism:" } }
      ```
      ```ts
      import { RedisClient } from "bun";
      const client = new RedisClient(url);
      await client.send("EVALSHA", [appendSha, "3", entriesKey, orderKey, tipKey, entryId, parentId ?? "", encoded]);
      ```
    - Files to Create/Edit:
      - On a no: `plans/272-…md` (task note and Compromises line) only.
      - On yes: `packages/extensions/store-redis/src/{index,store,append.lua,keys}.ts` (new; `append.lua` loaded as text), `packages/extensions/store-redis/README.md` (new)
      - `packages/extensions/store-redis/src/__tests__/store.test.ts` (unit, fake client), `__tests__/redis.integration.test.ts` (live; skipped without `PRISM_TEST_REDIS_URL`, counted by the skip manifest)
      - `packages/extensions/package.json`: `exports` `./store-redis`, `files` rows, the `test` script directory list, and the optional peer if an npm driver is chosen
      - `scripts/bundles.json`: the subpath row in the extensions bundle
      - `src/__tests__/packaging.test.ts`: the subpath list
      - `docs/index.md`: the package link
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: new subpath surface; regenerate, diff in the note
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `docs/peer-dependencies.md` (only with an npm driver), `CHANGELOG.md`
    - References:
      - Area bullet "Object-store or Redis session store" (`areas/stores-knowledge.md`, "Feature suggestions", missing and larger); no REPORT §7 row
  - Test Cases to Write:
    - On a no: none.
    - `redis_store_passes_store_conformance` (live, with the `restart` leg through a second client): fails if append order, branch reads or isolation break.
    - `concurrent_appends_keep_one_linear_child` (two clients, same parent, `tip` set): fails if the script is not atomic.
    - `idempotent_append_returns_without_a_second_entry`.
    - `owner_scope_conformance_on_redis` (plan 246's leg) and `principal_isolation_conformance_on_redis` (plan 254 Task 12).
    - `held_session_is_not_deleted`.
    - `search_answers_unsupported`.
    - `driver_not_loaded_unless_the_store_is_listed` (load cost; fails if importing the subpath loads the driver).
    - `packaging_lists_store_redis` (the packaging test row).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: on a no, no; on yes, yes — a new package subpath
    - Docs pages to create/edit:
      - On yes: `packages/extensions/store-redis/README.md` (config, keys, atomic append, what it does not offer, cost), `docs/index.md` link, `docs/peer-dependencies.md` if an npm driver, `CHANGELOG.md` `## [Unreleased]`, Added
    - `docs/index.md` update: on yes, yes — the new package link
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-23): the gate question was asked before any code. **The owner declined a non-SQL session store (2026-12-23).** The task closes here: no code, no subpath, no dependency.

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun test --timeout=0 src/__tests__/append-signal.test.ts src/__tests__/public-export-contract.test.ts`
- `bun run --filter @arnilo/prism-extensions test`
- `bun run --filter @arnilo/prism-agent test`
- Postgres leg: `podman run -d --rm --name prism-pg -e POSTGRES_PASSWORD=prism -p 5432:5432 docker.io/library/postgres:17`, `export PRISM_TEST_POSTGRES_URL=postgres://postgres:prism@localhost:5432/postgres`, `env -u CLAUDECODE bun run test:postgres`
- Redis leg (only if Task 17 was approved): `podman run -d --rm --name prism-redis -p 6379:6379 docker.io/library/redis:7`, `export PRISM_TEST_REDIS_URL=redis://localhost:6379`, `bun run --filter @arnilo/prism-extensions test`
- `bun scripts/limits-inventory.mjs`
- `bun scripts/host-builder-index.mjs --check`
- `bun scripts/retired-names.mjs --generate`, then `bun test --timeout=0 scripts/retired-names.test.mjs`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `env -u CLAUDECODE bun run test`
- `bun scripts/release.mjs gate`

### Results (2026-12-24)

- Green: store-codecs, store-sqlite, governance and workflows (905 pass, 0 fail), keyring and store-jsonl, prism-agent (133 pass), live Postgres 17 for store-postgres (230 pass, 0 fail, in four parts), channels and the three Postgres process scripts (15 pass), `config-keys-read`, `host-builder-index --check`.
- Red, and red in the same way on a copy of the tree from before this plan:
  - `bun run build:core` and `bun run typecheck`: 10 type errors in five store-sqlite files, from newer Bun types. Because the build stops there, `typecheck` checks nothing after it. The extensions package alone has 23 errors, the same number as before.
  - `examples_demos_run_to_completion_and_emit_no_secret` (the same type errors), lint, and most size and count budgets.
- Red, not from this plan's code: `retired-names` (2 hits, in `channels/README.md` and `tools/work/README.md`), and `limits-inventory` (135 findings, none a constant of this plan).
- `bun run test` (whole repo, run before the last fixes) exits 1, as it does on the older copy. The failures this plan caused were fixed and their tests rerun; the whole run was not repeated.
- Timing tests failed under heavy load from other work on the machine. `run-cost-growth`, `hard-deny` and `candidate-enrichment` also fail on the older copy, so they say nothing about this plan.
- `scripts/release.mjs gate` is blocked: no live provider coverage for anthropic and bedrock, and no Postgres evidence at release time.
- Not run: the pgvector memory tests (the test image has no `vector` extension).

Compat baseline: `arnilo__prism.txt` changes `SessionAppendOptions` and `STORE_CONFORMANCE_STEPS`; `arnilo__prism-extensions.txt` gains about 220 lines and changes about 40; no export was removed. The breaking type changes are listed in `docs/migration.md` under plan 272. Retirement sweep: nothing retired; one old entry went away because `createPostgresPolicyDecisionStore` exists again.

## Compromises Made

- The area bullet "Object-store or Redis session store" was declined by the owner on 2026-12-23 (Task 17); SQLite and Postgres stay the supported durable stores.
- Budgets were not raised. This plan makes counts worse that were already over their limits: extensions exports (1882 to 2231, ceiling 1595), kernel exports (1950 to 1953, ceiling 1907), the packed size of the root and host-builder packages, and 2 synchronous fs calls in governance that have no budget row.
- Key services, Vault, AWS and Google were tested with fakes only; the read pool was not tested against a replica, and nothing was tested behind PgBouncer.
- Pools and the SQLite handle are not closed on dispose, because `agent.reload()` also disposes the old package.
- With row-level security, search reads the search rows of all tenants and filters them.
- Migrations 022 and 024 changed during the review. A development database that already has the earlier form must be rolled back or created again.

## Further Actions

- Retention fields `maxEntriesPerSession`, `maxTotalBytes`, `appliedKinds` stay refused with `ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED` (plan 261 Task 6). Trimming entries inside a session breaks branch parent chains, and a byte cap needs a per-session size the stores do not keep. **Owner decision:** keep them refused, or remove them from the kernel `RetentionPolicy` (`src/contracts-core/persistence.ts:255-266`) in a later plan.
- Session export/import and a JSONL migrator: plan 269. ACL-aware `rag_search`: plan 254 Task 9. RAG background indexing and connectors: plan 274.
- **P1** Rebaseline the budgets after plan 272. Extensions exports, kernel exports, root and host-builder packed size and governance sync calls are over their limits. The gates were red before this plan and are further over now. A release needs either a smaller export surface or dated reasons in `scripts/budgets.json`.
- **P1** Fix the Bun type errors that stop build:core. 10 errors in five store-sqlite files (`SQLQueryBindings`) stop `bun run typecheck` and the examples test at the first step. Until they are fixed, type errors in every later package go unseen.
- **P2** Index prism_session_entries.parent_id. Add the index on both stores in a new migration. Each deleted entry scans the table, so deletes and sweeps slow down as the database grows (about 44 ms per session at 40,000 entries on SQLite).
- **P2** Close store pools on the final dispose. Tell a package whether a dispose is a reload or the end, then close pools and handles at the end. A JSON-config host cannot close the store today; with `idleTimeoutMillis: 0` each disposed agent leaves connections open.
- **P2** Reach lifecycle, dataKeys and metrics from JSON config. Provide the store object as a service, or add commands for sweep, holds and key rotation. A host that loads the store from JSON must open a second store in code to run them.
- **P2** Refuse a parent entry of another session. Refuse it on append without row-level security too, and change the conformance case that allows it. Such an entry blocks the other session's delete.
- **P2** Test encryption and secrets against real services. One gated live leg each for a cloud key service, Vault, AWS and Google, plus a Postgres replica and PgBouncer. Only fakes and a single server were used.
- **P3** Encrypt standalone checkpoint stores. Give them the `encryption` option. They write plain text and check no holds, which the READMEs say.
- **P3** Retention for the policy ledger. Decide how old decisions leave the ledger without breaking its chain. The table only grows.
- **P3** Make branch_read_cost_is_linear_in_depth stable. Count statements or rows instead of time. It fails about 1 run in 6 on a loaded machine.
