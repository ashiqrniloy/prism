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

Dependencies: plan 241 Tasks 7–8 (export offset; one scoped, hold-checked delete per store); plan 246 Tasks 1–2 and 4 (owner columns and migration 014; keyed NOTIFY wakes); plan 259 Tasks 3 and 11 (file ledger torn-tail repair and per-owner index; keyring AAD envelopes v2, DEK zeroing); plan 261 Tasks 4–6, 8, 15–16 (migrations 015–016; retention discovery by last activity with fail-closed policy fields; `events.sweep()`; the `StoreDialect`, the shared driver and the shared lifecycle in `store-codecs` — this plan's SQL lands once in the shared modules, not twice); plan 254 Tasks 2, 4, 10, 12 (`SessionContext.ownership`, namespaced keyring refs, tenant ledger query, the two-principal conformance leg); plan 244 Tasks 1 and 3 (ledger record ids; keyring write lock); plan 269 (Task 2's store migration adding `trace_id` to `prism_runs`, which runs before this plan; and the session export format: Task 8's archive uses it if landed, else the store's own JSONL entry export, decided in Task 1). Migration numbers are not fixed here. This plan's three migrations take the next free numbers after plans 246 (014), 261 (015–016) and 269 Task 2, in this order: the **ledger migration** (Task 4, `prism_policy_decisions`) first, the **hold-expiry migration** (Task 6, `prism_legal_holds.expires_at`) second, and the **data-key migration** (Task 10, `prism_data_keys`) third. Each is one step with its own number, `PERSISTENCE_SCHEMA_VERSION` rises by one per step, and Task 1 records the numbers actually free.

Not planned here, with the reason:
- Retention fields `maxEntriesPerSession`, `maxTotalBytes`, `appliedKinds` stay refused with `ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED` (plan 261 Task 6). Trimming entries inside a session breaks branch parent chains, and a byte cap needs a per-session size the stores do not keep. **Owner decision:** keep them refused, or remove them from the kernel `RetentionPolicy` (`src/contracts-core/persistence.ts:255-266`) in a later plan.
- Session export/import and a JSONL migrator: plan 269. ACL-aware `rag_search`: plan 254 Task 9. RAG background indexing and connectors: plan 274.

Cost knobs (each stated in its README): chained append adds one digest and, for SQL stores, one row lock per tenant per decision; the sweep deletes only when the host calls it; archive-before-delete adds one archive write per deleted session; encryption adds one AES-GCM operation per encrypted column per row and one KMS unwrap per tenant key per cache period (default 5 minutes), and turns full-text search over message bodies off; remote secrets add one backend request per name per cache period (default 5 minutes); RLS adds a `BEGIN`/`set_config`/`COMMIT` round trip pair per statement; the SQLite event source polls (default every 250 ms) while subscribed; metrics add counters only. Defaults leave every one off.

## Tasks

- [ ] Task 1: Phase review (read-only)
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

- [ ] Task 2: The governance ledger is chained at append, per tenant, and verifiable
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

- [ ] Task 3: The ledger is an audit page source, and a tenant exports all of its users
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

- [ ] Task 4: SQLite and Postgres ledger backends, safe across processes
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

- [ ] Task 5: Retention policies are stored, and sessions carry an expiry the sweep honors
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

- [ ] Task 6: Every store delete path checks holds for its resource kind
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

- [ ] Task 7: A host-called retention sweep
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

- [ ] Task 8: Archive before delete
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

- [ ] Task 9: A content codec seam in the shared row mappers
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

- [ ] Task 10: Per-tenant data keys wrapped by `HostKms`, rotation and crypto-shredding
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

- [ ] Task 11: The keyring vault can be wrapped by `HostKms`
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

- [ ] Task 12: Remote secrets — the backend seam and HashiCorp Vault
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

- [ ] Task 13: Remote secrets — AWS Secrets Manager and GCP Secret Manager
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

- [ ] Task 14: Postgres row-level security as an option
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

- [ ] Task 15: Operational settings in JSON config, an append signal, metrics, and a read pool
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

- [ ] Task 16: An event source over SQLite and an all-runs tail for change-data-capture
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

- [ ] Task 17: Owner-gated — a Redis (or object-store) session store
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

## Compromises Made

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
