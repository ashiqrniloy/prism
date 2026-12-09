# Migration guide

## 0.14.x → 0.15.0: hooks-json trust moves to host code

`@arnilo/prism-extensions/hooks-json` config is the hooks file and defines hooks only (plan 241 Task 5).

| 0.14.x | 0.15.0 |
| --- | --- |
| `allowCommands` in package config | `hooksJson({ allowCommands })` factory option; in config it fails with `config_unknown_key` |
| `env` in package config | `hooksJson({ env })` factory option (refs only, else `secret_literal`) |
| `hookCommandHash(handler)` hashes the argv | `hookCommandHash(handler, { cwd })` also hashes workspace scripts the argv names; 0.14.x pins fail the load: re-pin |
| Reference host passes `.prism/hooks.json` whole | Pins and refs come from the host config's `hooks` field; a workspace file with `allowCommands`/`env` stops the coding worker |

```ts
// before
hooksJson({ config: { ...file, allowCommands: { "./lint.sh": pin }, env: { T: "env:T" } } });
// after
hooksJson({ cwd, config: file, allowCommands: { "./lint.sh": hookCommandHash(handler, { cwd }) }, env: { T: "env:T" } });
```

## 0.14.x → 0.15.0: session owner columns are backfilled

Plan 246 Task 2. Applies to the SQLite and Postgres stores.

- **Migration `015_session_owner_columns`** (`PERSISTENCE_SCHEMA_VERSION` 15) runs when the store first
  opens. Like 013, it reads every `prism_session_entries` row once: it sets the `prism_sessions`
  `tenant_id`/`account_id`/`user_id` of each session that has entries to the value all its entries carry
  in `metadata` (a non-null value already on the row counts as one more), else `NULL`. Scoped
  `searchSessions`, `listSessions` and tenant retention then see sessions written before 0.15.0. A session
  whose entries are unstamped or disagree leaves every named scope for that key, including one that
  `appendSession` had owned.
- The previous values of every changed row are kept in `prism_session_owner_backup`, and a new index
  `prism_sessions_owner_updated_idx` serves scoped pages.
- **Rollback to 0.14.x:** run `ROLLBACK_015_SESSION_OWNER_COLUMNS` (SQLite) or the text of
  `buildRollback015Ddl(schema)` (Postgres) with every store closed. It restores the backed-up values, drops
  the index and the backup table, and deletes the 015 history row. Once a rollback is no longer wanted,
  `DROP TABLE prism_session_owner_backup` frees the space. See the store READMEs.

## 0.14.x → 0.15.0: session deletion respects scope and every legal hold

Plan 241 Task 8. Applies to the SQLite and Postgres stores.

- **Migration `014_legal_hold_resource_index`** adds the index `prism_legal_holds_resource_idx
  (resource_kind, resource_id)`. It rewrites no rows and runs when the store opens.
- **`deleteSession` on a held session throws.** A legal hold placed under any scope now blocks the delete:
  `PersistenceLifecycleError` with code `ERR_PRISM_SESSION_HELD`, and nothing is deleted (it used to
  delete). `agent.sessions.delete` passes the error through; an absent or out-of-scope session still rejects
  with `SessionNotFoundError`.
- **`applyRetention({ candidates })` is scoped.** A caller-named candidate is deleted only when its entries
  are inside the caller's scope, the rule `deleteSession` uses. An out-of-scope, absent or entry-less
  candidate is neither deleted nor reported. A host that named entry-less sessions should let discovery
  (`policy.maxAgeDays`, no `candidates`) expire them. A held candidate is listed in `skippedHeld` whichever
  scope placed the hold.

## 0.14.x → 0.15.0: one approval is one execution, one suspension resumes once

Plan 241 Task 9. Applies to the kernel's `session.resume`.

- **A resumed `allow_once` answers its call once.** After the approved call is dispatched, a call with the
  same tool-call id and arguments asks again (or suspends). A test provider that re-emits the first turn's
  call after a resume (a fresh mock per agent, say) now sees the run suspend again: share the provider
  across the suspending and the resuming agent, or answer with `allow_for_run`.
- **`resume` appends a claim.** The branch gains one `run_checkpoint` entry (status `running`, the
  suspended run's id) between the `suspended_run` entry and the resumed run's messages. Code that reads
  the entry after the suspension, or counts entries, sees it. It never reaches `messages()` or provider
  input.
- **A second resumer fails stale.** Two resumes of one suspension, on any handle or process over a store
  with `tipCheck`, admit one; the other rejects with `ERR_PRISM_DECISION_STALE` before any event (it used
  to run the approved tool, then fail with `session_conflict`). A host that retries approval webhooks can
  treat that error as "already handled".

## 0.14.x → next memory release: working memory removed

`@arnilo/prism-memory-system` no longer has working memory (WM). Session memory is STM → Rehearsal → LTM, and no
alias is kept. WM was experimental and off by default since 0.14.0, so a host that never set `wm` changes nothing.
- **Config.** A `wm` key (or `components.wm`) fails closed: the package schema refuses it as an unknown key, and
  `resolveMemorySystemConfig` throws `"wm" was retired (plan 218.4); session memory is STM-only`. Delete `wm` and
  every `wm.*` setting. The retired `reflector` key now names `stm` as its successor.
- **Rehearsal (plan 219 Task 2).** An omitted `rehearsal` is on when `stm` and `ltm` are both on. It no longer trims
  the pool to a token target: it runs at `memory:episode:end` / `memory.system.endEpisode(session)`, on
  `memory:rehearse` / `rehearse(session)`, once on dispose, and mid-episode only when the active STM surface reaches
  `rehearsal.triggerTokens` (80,000). It writes LTM candidates (`generated.by: "rehearsal"`) and releases what it judged
  done toward `rehearsal.targetRatio` (0.2). `rehearsal.targetTokens` fails naming `rehearsal.triggerTokens` and
  `rehearsal.targetRatio`; `memory:session:status`'s `thresholds.targetTokens` is now `rehearsalTriggerTokens` and
  `rehearsalTargetRatio`. Set `rehearsal: false` to keep STM + LTM with no Rehearsal call.
- **Commands and status.** `memory:session:model` takes `{ stm? }`; `memory:session:status` and `memory:session:view`
  drop every `wm*` field; `memory:scope` takes `{ text }`, `{ path }` or `{ clear: true }` (no `finished`).
  `memory.system.rehearse` and `endEpisode` take the session and answer Rehearsal's report (plan 219 Task 2).
- **Long-term memory.** `remember({ reflectionId })` fails with `MemoryValidationError`.
- **Session consolidation retired (plan 219 Task 3).** `ltm.promote` (any value) fails with `promote_retired`;
  `memory:consolidate` and `fabric.consolidate` are gone, and so are the `turn.completed` / `session.opened`
  consolidation triggers and `memory:status`'s `refused` / `last` fields. Rehearsal writes from sessions instead:
  end episodes with `memory:episode:end` or `memory.system.endEpisode(session)`. The rows are in
  [migrate-to-0.13.md](migrate-to-0.13.md#long-term-memory-session-consolidation-retired-plan-219-task-3).
- **Session `recall` tool retired (plan 219 Task 4).** `memory.recall` is the one recall surface: `{ ids }` replaces
  `recall { id }`, and `query`, `cursor` and `entry` carry over (`tier: "session"` for the session tier alone). A config
  that sets `recall` fails with `option_retired`. The rows are in
  [migrate-to-0.13.md](migrate-to-0.13.md#session-recall-tool-retired-one-recall-surface-plan-219-task-4).
- **Removed exports.** `WM_RECORDED`, `OBSERVATIONS_TOMBSTONED`, `SCOPE_STEP`, `activeWmItems`, `MemoryWmItem` and
  the other WM, tombstone and scope-step types; the full list is in the package changelog.
- **Old sessions.** A ledger's WM, tombstone and scope-step records are ignored, so a record WM had tombstoned is
  back on the STM surface.

## 0.13.x → 0.14.0: a breaking release

0.14.0 is a breaking release. Before 1.0.0, Prism follows semver for 0.x: a `0.Y.0` release may break, and a
`0.Y.Z` patch only adds ([compatibility.md](compatibility.md)).

**Versions, peers and the API level.**
- Every package is at 0.14.0, except `@arnilo/prism-knowledge` at `0.14.0-experimental.0`.
- Every first-party package peers `@arnilo/prism` at `^0.14.0` (it was `>=0.13.0 <1.0.0`).
- The kernel's API level is now 2. A package declaring `requires: { api: 1 }` fails to load with `kernel_api`, so
  set `requires: { api: 2 }` in your own packages after checking the removals below.

**Session memory is the compaction system.** `@arnilo/prism-memory-system` left the
experimental line: install it from `latest` (`bun add @arnilo/prism-memory-system`).
- **It still installs off.** Set `enabled: true` to make STM the agent's compaction, or let a session run
  `memory:session`.
- **WM is off unless configured.** An omitted `wm` component is now off (it followed `stm`). WM was later removed
  (see the section above).
- **Experimental config.** `rehearsal.*`, `scope.*`, `ltm.*` and `sleep.*` are marked experimental in the
  package's config stability table.
- **Verbatim user messages.** STM keeps each user message of up to `stm.verbatimUserChars` characters (2,000)
  word for word, as one `request` record marked `verbatim`. Set `stm.verbatimUserChars: 0` for the old behaviour.
- **Removed: the chunk store.** `ChunkStore`, `SqliteChunkStore`, `createSqliteChunkStore`,
  `MEMORY_CHUNK_STORE_SERVICE`, `MemoryChunkRef` and their types are gone. `recall` reads the original entries
  from the session store.

**LLM compaction is the alternative to session memory.** `@arnilo/prism-extensions/compaction` and session memory are
each a compaction system, and an agent runs one: listing both fails `createAgent`. Set the memory system's
`context.compaction: false` to keep LLM compaction beside long-term memory.
- `keepRecentTokens` now defaults to 20% of the model's input cap (at most 20,000); it was always 20,000.
- The new `maxKeptShare` (default 0.4) keeps the kept tail inside the window, so a session recovers after a turn
  with one very large tool output. Set `keepRecentTokens` and `maxKeptShare: 1` for the old cut.

**Removed exports.** Compared with 0.13.1:
- **Limit constants.** About 350 `HARD_*` and `DEFAULT_*` exports are gone: in the kernel (for example
  `HARD_MAX_SESSION_SEARCH_*`, `HARD_MAX_PENDING_STEERS`, `DEFAULT_MAX_PENDING_DECISIONS`), `@arnilo/prism-tools`
  (mostly `./browser`), `@arnilo/prism-extensions`, `@arnilo/prism-hosts`, `@arnilo/prism-knowledge`,
  `@arnilo/prism-memory-system` and `@arnilo/prism-ai/litellm`. Every limit is now host configuration: [limits.md](limits.md) lists each one with
  its config path and default. Set the value in config instead of reading the constant.
- **Provider kit.** `readRetryAfterMs` is replaced by `parseRetryAfterMs`. `withoutStructuredOutput` and
  `artifactStructuredOutputRequest` are removed; structured output is validated on `RunResult.output`
  ([models.md](models.md)).
- **Governance.** `AUDIT_EXPORT_HARD_LIMITS` is removed.

**The reference host and the kit.** `apps/prism-agent`'s coding and research agents default to session memory;
`compaction: "llm"` opts into LLM compaction. The host-builder kit recommends session memory.

The Phase 19 behaviour changes follow. The [CHANGELOG](../CHANGELOG.md) `[0.14.0]` section lists every change.

## 0.13.x → 0.14.0: default run limits

`DEFAULT_RUN_LIMITS` is sized for agent work (plan 229 Task 2). An axis no layer sets now resolves to:

| Axis | Was | Now |
| --- | --- | --- |
| `maxTurns` | 16 | 50 |
| `maxProviderAttempts` | 24 | 75 (still never below `maxTurns`) |
| `maxToolRounds` | 8 | 49 |
| `maxToolCalls` | 32 | 200 |
| `maxWallTimeMs` | 120,000 | 900,000 (15 min) |
| `maxInputTokens` / `maxOutputTokens` / `maxTotalTokens` | 40,000 / 10,000 / 50,000 | none (`null`) |

What a host must check:

- **Spend.** A host that set no `maxCost` and no token axis had the old token defaults as an implicit spend guard. It now has none: set `limits.maxTotalTokens` or `limits.maxCost` on the agent.
- **Side effects.** `maxToolCalls` bounded side-effecting calls (shell, writes) at 32 per run; it is now 200. Set it lower if a run must stay small.
- **Time.** A run may now take 15 minutes instead of 2. Set `maxWallTimeMs` if a request path needs the old bound.
- The reference host (`apps/prism-agent`) sets none of these axes, so its coding and research agents get the new defaults. Delegate children keep their own defaults (50 turns, 200 calls, 500,000 total tokens, 15 minutes); they no longer also inherit the kernel's 8 tool rounds and 40,000 input tokens.
- **Stall axis (plan 239 Task 9).** A new axis, `maxRepeatedToolRounds`, defaults to 5: a run whose tool rounds repeat a recent round (same calls, same results) five times in a row now fails with `limit: "maxRepeatedToolRounds"`. Set it to `null` to keep the old behaviour.
- Narrowing, `null`, validation and the byte caps are unchanged. `DEFAULT_RUN_LIMITS`'s declared type now allows `null` on the token axes.

## 0.13.x → 0.14.0: one writer per session

A session's appends at its own tip are tip-checked (plan 230 Task 2). Where a second writer used to fork the
branch silently, the run now fails with `error.code: "session_conflict"` and writes nothing from that append
on; the session then moves to the store's current leaf, so the next `run()` continues after the other
writer. What a host must check:

- **Re-opening at a saved leaf.** `agent.session({ id, leafId })` is a tip-checked writer at that leaf. If the
  saved leaf is no longer the tip (another process or session appended after it), the first run conflicts.
  To branch from that entry on purpose, call `await session.checkout(leafId)` before the run. The first
  append after `checkout(leafId)` is a branch; `fork()` copies are never tip-checked.
- **Two session objects on one id**, in one process or in two, no longer both append: the second one's run
  fails with `session_conflict`. Retry it; it reads the real tip.
- **Custom stores.** `SessionAppendOptions.tip` is new. A store opts in by setting `tipCheck: true` and
  rejecting a `tip: true` append whose `expectedParentId` already has a tip-checked child (see
  [slots.md](slots.md)). A store without it behaves as before.
- **SQL stores.** Migration `012_session_entry_linear` adds `prism_session_entries.linear` (`INTEGER NOT NULL
  DEFAULT 0`) and the partial unique index `prism_session_entries_linear_parent_unique` on `(session_id,
  parent_id) WHERE linear = 1`. Existing rows are not rewritten and stay `0`, so existing sibling branches
  are valid. It runs automatically when the store opens.
- **PostgreSQL: migration `013_session_entry_seq`** (plan 230 Task 4) adds `prism_session_entries.seq`, a
  `BIGINT` identity that orders entries instead of `timestamp, ctid`, and the `(session_id, seq)` index.
  Unlike 012 it **updates every existing entry row once** to number it in the old order, inside the
  migration's transaction and lock, so on a large table schedule the first open of the new version. On SQLite
  it is a no-op (`rowid` already orders entries). Nothing else changes for a host: each Postgres append is now
  one statement, with the same errors.

## 0.13.0 → 0.13.1 (package model calls run on the hook plane)

**Nothing to change in a host.** 0.13.1 is a patch of the kernel and its bundles; no export moved and every addition is optional.

What changes at runtime:

- **A package's model call now fires `model.request` and `model.call`** (never `context.build`). A hook that gates, redacts or traces model calls sees these calls too, and tells them apart by `request.origin`, which the kernel stamps as `{ kind: "package", package }`. A `model.call` handler now has `context.sessionId` and `context.runId` set, and `context.call(request)` for an unhooked onward call to any model. `model-router` uses it, so it does not re-enter itself.
- **Limits apply when the package passes the session.** `models.client(ref).generate(request, { session })` charges the call to the active run (`maxTotalTokens`, cost limits, `RunResult.usage`, a `package_call` ledger row) and reports a `model.call` `package.event` on that session. Without `session` the call runs the hooks and reports to `agent.subscribe()`, but nothing is charged. A host tool added through `AgentConfig.tools` gets no `context.session`; only package tools can pass one today.
- **Hook events reach only their own session** (a security fix), and **every tool call of an assistant message has a tool result** when a round stops early.

For a package author: pass `{ session }` from a tool's `context.session` or a hook's `hook.session` to `generate` whenever the call serves a run. `ModelCallOptions` is the type. `embeddings` and `decisions` are unchanged.

## 0.10.0 → 0.11.0 (behavior persona and graft subpath removals)

**Prism 0.11.0 removes three public subpaths** that shipped through 0.10.0. Both capabilities stay supported on public seams — only the vendored convenience subpaths are gone. Compat baselines are regenerated for this line: 106 names removed (58 in `@arnilo/prism-memory`, 48 in `@arnilo/prism-coding-tools`) with no consumer-visible signature break; the only non-barrel signature changes are the widened `runCheckpointRestoreHooks` parameter and `describeBudgetExhaustion` return, plus two internal modules that no `exports` entry reaches. The 0.11.0 cut's own declaration change is `version` `"0.10.0"` → `"0.11.0"`. Plan 120 added no public name.

What a 0.10.0 host must check before upgrading:

- **`@arnilo/prism-coding-tools/caveman` and `/ponytail` are gone**, with their vendored upstream fixtures and the `@dietrichgebert/ponytail` optional peer. Load the upstream skill tree with the new `loadSkillDirectory(directory, { maxSkillBytes? })` on `@arnilo/prism/node/contribution-discovery`, then register the skills, a `/caveman`-style command, an every-turn injector, and session-entry mode persistence from a host extension — [examples/caveman-ponytail.ts](../examples/caveman-ponytail.ts) is the ported reference. `@arnilo/prism-coding-tools/impeccable` is unchanged.
- **`@arnilo/prism-memory/graft` is gone**, with its `@nanonets/graft` optional peer, the `prism-graft` fixture CLI, and the `/graft-init` / `/graft-build` / `/graft-build-deep` commands; `@arnilo/prism-memory` now declares only its required `@arnilo/prism` peer. Integrate graft as a host-exposed graft **MCP server**, or author the tools and commands against `registerTool` / `registerCommand` — the deleted extension was a subprocess CLI plus a retrieval-pack context provider plus blast-radius middleware, all host-composable. `/rag`, `/compaction/*`, `/fabric`, `/wiki`, and `/scoped` are unchanged.
- **Additive in the same line:** `CheckpointRestoreHandler` / `CheckpointRestoreCompensation` (a restore hook may now compensate) and the `BudgetExhaustionAttribution` on `describeBudgetExhaustion`'s return, `SubagentFailure` / `SubagentRecovery` / `SubagentRecoveryOutcome` lifecycle events, and `scorePrefixStability`. A host passing a plain restore hook to `runCheckpointRestoreHooks` needs no change — the new parameter type is that hook, widened.
- **Idempotency window and lease fence.** Memory and JSONL stores remember the latest 4,096 dedup keys; replaying an older key appends a new entry. The in-memory lease store deletes expired rows once the map reaches 1,024, and a swept key's next acquire starts at fencing 1. Durable SQLite and Postgres adapters still keep the counter. Full steps: [migrate-to-0.11.md](migrate-to-0.11.md).

## 0.9.0 → 0.10.0 (hook lifecycle completion, scoped agent memory)

**Prism 0.10.0 is a lockstep minor for all twelve publishable packages** — `@arnilo/prism-hooks` is new. Node `>=22` stays the floor. Nothing was removed in 0.10.0 itself: no import path moved and no export was dropped (compat baseline: +47 names, zero removals, zero renames); the persona and graft subpath removals recorded for this line land in **0.11.0** — see the section above. Scoped memory is a new opt-in subpath that stays inert until a host constructs a policy.

What a 0.9.0 host must check before upgrading:

- **One type-level addition: `AgentSession.close(): Promise<void>`.** Hosts that implement or proxy the interface (not only consume it) must add a `close()`; `async close() {}` satisfies the type, and a proxy should forward to the wrapped session so `session_shutdown` fires once. The in-repo precedent is the observational-memory proxy in `@arnilo/prism-memory`, which forwards it.
- **`session_start` and `session_shutdown` are now emitted.** Both names were declared in 0.9.0 but had no call site, so extension handlers registered against them never ran. `session_start` fires once per session at the first turn of the first run (durable resumes included); `session_shutdown` fires from `session.close()` and is idempotent — a host that never calls `close()` never sees it.
- **`hook_limit` is a new `AgentFinishReason`** (and a `StoredAgentRunState.stopReason`). Exhaustive switches over finish reasons must handle it; a `hook_limit` stop stays resumable only under `checkpointPolicy: "every-turn"`.
- **Stop hooks are bounded by default.** `RunLimits.maxStopContinuations` defaults to 3 (`0` disables continuation, `null` uncaps), and only a run that registers stop hooks can reach the limit.
- **`compaction_request` runs before the compaction strategy** when a handler is registered (entries and budget are rewritable); with no handler the compaction path is unchanged.
- **Additive, inert by default:** `AgentConfig.stopHooks` / `RunOptions.stopHooks` and `ExtensionAPI.registerStopHook()`, `forwardAgentEvents()`, the `@arnilo/prism-hooks` adapter, and the whole `@arnilo/prism-memory/scoped` surface (reviewer, promotion ladder, GC proposals, bounded facts block, approval gate, audit mirror, eval harness).

## 0.8.0 → 0.9.0 (attention budget axes, turn traces, tool narrowing, guardrail packs, background agents, session search, deterministic turns, shared scopes)

**Prism 0.9.0 is a lockstep minor for all eleven publishable packages.** Node `>=22` stays the floor. Nothing was removed: no import path moved, no export was dropped, and every new surface defaults to 0.8 behavior. The full guide — the four deltas inside existing surfaces, every new option with its sizing line, upgrade steps, and rollback — is [migrate-to-0.9.md](migrate-to-0.9.md).

What a 0.8.0 host must check before upgrading:

- **A limit death no longer ends a stream early.** `run_limit_exceeded` and `budget_exhausted` are not terminal; keep reading until `error` (or `isTerminalAgentEventType(type)` is true) to see the breach, its attribution, and the run's outcome in order.
- **`provider_turn_finished` metadata grew** (`stopReason`, `budgets`, `tools`, `cache`), and `agent_finished` now carries `finishReason` / `stopDetail`; consumers that deep-equal `metadata` must allow the new fields.
- **`AgentConfig.usageEstimation` defaults to `"fallback"`**: a provider that reports no usage is charged one labeled estimate (`estimated: true` + `confidence`) instead of zero. Set `"off"` for the old behavior; billing code must read the label.
- **Progressive disclosure is cache-stable**: skill bodies and deferred schemas append at the tail instead of rewriting the prefix. Defaults keep 0.8 bytes for hosts that never load late context.
- **One type-level change**: the `recordUsage` callback of `generateProviderTurn` / `generateWithRetry` returns `Promise<Usage | undefined>` instead of `Promise<void>`.
- **Additive, inert by default**: attention `trigger` axes and `durable` folding, per-turn `toolNarrowing`, `guardrailPacks`, session-lifetime child agents with child-event passthrough, `checkpointMetadata` / `restoreHooks`, `searchSessions`, `beforeProviderTurn` deterministic turns, observability shared work scopes, deletion propagation, and the local reranker. One additive migration (004) adds the session-search index; no existing table or column changes.

## 0.7.0 → 0.8.0 (messaging channels, connected apps, work family, durable runs)

**Prism 0.8.0 is a lockstep minor for all eleven publishable packages.** Node `>=22` stays the floor. The only import-map break is `@arnilo/prism-office` → `@arnilo/prism-work` (plus the work/document-reader subpath moves). A host that never imported those paths upgrades by moving every `@arnilo/*` dependency and peer to `^0.8.0`. The full guide — per-item actions, opt-in activation, and rollback — is [migrate-to-0.8.md](migrate-to-0.8.md).

What a 0.7.0 host must check before upgrading:

- **One import-map break.** Replace `@arnilo/prism-office/*`, `@arnilo/prism-core/integrations/work*`, and `@arnilo/prism-coding-tools/document-reader` with `@arnilo/prism-work` subpaths. Catch work-idempotency by `error.code`, not class. No pre-1.0 shim.
- **Eleventh package.** `@arnilo/prism-hosts/channels` is new and optional; omit it if the host has no messaging ingress.
- **Additive, inert by default:** connected-app MCP sessions, work HTTP adapters, turn-boundary checkpoints / `decision: "continue"`, turn-stop policy, run-bundle snapshots, claim-grounding guardrail, work sandbox/skills.
- **Behavioral pins inside existing surfaces:** observational-memory workers stay tool-only (text-only turns are successful no-ops); channel lease release clears in-memory state only after the store acknowledges; AG-UI `inputPolicy.clientState: "ignore"` is opt-in (default honor matches 0.7.0); a foreign checkpoint/run-status load is a miss, not an existence leak.

## 0.12.1 → 0.13.0 (kernel freeze, package split, and docs promotion)

**Prism 0.13.0 is the kernel freeze.** `@arnilo/prism` is a small SDK kernel on Bun — an agent/session runtime, one hook bus, four slots, the package system, and the safety floor — and every capability is a package built on the same API a third party uses. The cut is a **documented break against 0.12.1** with no compatibility aliases: every 0.12 mechanism is re-expressed as a hook or a slot, and the old field, package, or export is deleted in the same release. The full guide — the `createAgent` and `defineAgent` maps, the family-package map, the removed root exports, and the upgrade steps — is [migrate-to-0.13.md](migrate-to-0.13.md).

What a 0.12.1 host must check before upgrading:

- **`createAgent` is async and takes `packages`.** `await createAgent({ model, packages: [...] })`; a package changes behavior by being listed, and nothing is copied in through `activateKernel()`.
- **`defineAgent` and `@arnilo/prism-agent-sdk` are retired.** Their planes map onto `createAgent` and the native packages.
- **The 0.12 family packages are replaced by native packages.** Move every `@arnilo/*` dependency and peer to the native name (or to the kernel window `>=0.13.0 <1.0.0` for the `@arnilo/prism` peer of a reused name).
- **The eight 0.12 interception mechanisms become hooks.** `middleware`, `guardrails`, `stopHooks`, `turnPolicy`, `providerRequestPolicies`, `instructionInjectors`, `context`, `toolNarrowing`, `inputBuilder`, `promptBuilder`, `permission`, and the `loop` options are removed, not aliased.
- **The removed root exports moved or were deleted.** Import the wire helpers from `@arnilo/prism/provider-kit`, and the moved modules from their owning package.
- **`prism -p` is gone.** The `prism` bin is the manifest CLI plus `prism relay`; run an agent through the reference host or your own host.
- **`@arnilo/prism-code` is gone from the repository.** The reference host is the private `apps/prism-agent`.
- **Secrets are refs.** Config and the manifest carry `env:` / `keyring:` refs; a literal secret fails closed.

### Kernel checkpoint, lease, and workflow-engine moves

This is a break for hosts that used the kernel's checkpoint/lease contracts, the `@arnilo/prism-core/runtime/workflows` engine, or the `@arnilo/prism-core/governance/observability` subpath. No compatibility aliases ship.

- **The kernel checkpoint, lease, and checkpoint-backed run-state surface is gone** (plan 168 Task 5). `@arnilo/prism-core`/`@arnilo/prism` no longer export `CheckpointStore`, `LeaseStore`, their record/key/query types, `createMemoryCheckpointStore`, `createMemoryLeaseStore`, `CheckpointConflictError`, `LeaseConflictError`, `AgentConfig.runState`, `RunOptions.runState`, `AgentRunStateOptions`, `createAgentRunLifecycle`, `resumeAgentRun`, or `resumeAgentRunStream`. The contracts and the memory/durable implementations live in `@arnilo/prism-extensions/workflows` (types plus `checkpoints`/`leases` services, with `@arnilo/prism-extensions/store-sqlite` and `@arnilo/prism-extensions/store-postgres` providing them); durable runs anchor on the store slot's `suspended_run` entry and resume through `session.resume(decisions)`, which requires a decision for every pending request. `runCheckpointRestoreHooks` stays in the kernel.
- **`@arnilo/prism-core/runtime/workflows` is deleted** (plan 168 Task 7). Install `@arnilo/prism-extensions/workflows` and import the same names from its root: `defineWorkflow`, `buildGraph`, `functionNode`, `agentNode`, `fanOutNode`, `joinNode`, `loopNode`, `conditionalNode`, `routeNode`, `workflowNode`, `runWorkflow`, `resumeWorkflow`, `suspend`, `replayWorkflow`, `createWorkflowCheckpoints`, `createMemoryWorkflowCheckpoints`, `serializeWorkflowGraph`, `workflowGraphToMermaid`, `projectWorkflowGraphRun`, `createWorkflowEventBus`, the `Workflow*` types, and the limit constants. `toolNode` is retired — a `kind: "tool"` definition fails `defineWorkflow`, and a function node that dispatches the `ToolDefinition` is the replacement. The coordinator, schedules, sagas, swarm, commands, active-run status, and the 0.12 workflow event facade have no 0.13 replacement yet (Phase 16 Part B); `@arnilo/prism-core/runtime/server` drops the workflow, schedule, and operator endpoints with them and keeps its agent run/stream/status/resume/events routes, artifacts, conversations, health, drain, rate limit, replay, deployment lease, and agent-event webhooks. `@arnilo/prism-core/governance/evals` (the 0.12 workflow experiment) is deleted too, and `@arnilo/prism-core` no longer depends on `@arnilo/prism-extensions/workflows`.
- **`@arnilo/prism-core/governance/observability` is deleted** (plan 168 Task 6). The workflow spans (`createWorkflowInstrumentation`), the execution timeline (`createTimelineFolder`, `createWorkflowTimelineFolder`, `projectAgentTimeline`, `projectTraceTimeline`, `projectWorkflowTimeline`, `TimelineError`), the summaries (`summarizeTimeline`, `summarizeSession`, `addUsage`, `capToolCounts`), and the RAG telemetry seam (`createRagTelemetry`) move to `@arnilo/prism-extensions/observability`. Retarget imports and add that package; its workflow types are a type-only reference to `@arnilo/prism-extensions/workflows`.

## Work family package move (0.8.0 detail)

`@arnilo/prism-office` and the work/document-reader subpaths are removed with no pre-1.0 compatibility shim. Install `@arnilo/prism-work` with `@arnilo/prism` and update imports:

| Old import | Replacement |
| --- | --- |
| `@arnilo/prism-office/documents` | `@arnilo/prism-work/documents` |
| `@arnilo/prism-office/sheets` | `@arnilo/prism-work/sheets` |
| `@arnilo/prism-office/diagrams` | `@arnilo/prism-work/diagrams` |
| `@arnilo/prism-core/integrations/work` | `@arnilo/prism-work/connectors` |
| `@arnilo/prism-core/integrations/work/microsoft365` | `@arnilo/prism-work/connectors/microsoft365` |
| `@arnilo/prism-core/integrations/work/google-workspace` | `@arnilo/prism-work/connectors/google-workspace` |
| `@arnilo/prism-core/integrations/work/drafts` | `@arnilo/prism-work/connectors/drafts` |
| `@arnilo/prism-coding-tools/document-reader` | `@arnilo/prism-work/document-reader` |

The coding `createReadTool({ documentReader })` injection seam is unchanged; pass the reader created by the new subpath. Core keeps its durable adapter behind `createPostgresEnterpriseState({ pool }).workIdempotency` at `@arnilo/prism-core/enterprise/postgres` with type-only structural coupling.

**Match work-idempotency conflicts by `code`, not by error class.** The portable codes are unchanged across the move — `ERR_PRISM_WORK_IDEMPOTENCY` for a rejected claim/transition and `ERR_PRISM_WORK_IDEMPOTENCY_CONFLICT` for a lost race or stale claim token — and a host that catches them by `error.code` (the pattern `docs/work-tools.md` documents) needs no change. The *class* is adapter-specific: `createMemoryIdempotencyStore()` throws `WorkToolError` (an upstream `Error` subclass) while the PostgreSQL adapter throws `EnterprisePostgresError`, since `@arnilo/prism-core` cannot depend on `@arnilo/prism-work` at runtime. A pre-existing adapter that caught the old import path's error by `instanceof` must switch to `code` matching; `packages/prism-core/src/enterprise/postgres/__tests__/work-idempotency.integration.test.ts` runs both adapters through the same conflict scenarios and asserts the two agree.

## 0.6.0 → 0.7.0 (host completeness, evidence, and capability boundaries)

**Prism 0.7.0 is a lockstep minor for all ten publishable packages.** Node `>=22` stays the floor; no import path was removed and no store schema changed, so a host that does not touch the ACP agent or the model-router facade upgrades by moving every `@arnilo/*` dependency and peer to `^0.7.0`. The full guide — per-item migration actions, opt-in activation, and rollback — is [migrate-to-0.7.md](migrate-to-0.7.md).

What a 0.6.0 host must check before upgrading:

- **Two hard refusals inside existing surfaces (the only host-breaking changes).** `@arnilo/prism-acp-agent` now matches `mcp.allow` destinations by WHATWG origin plus path-segment subtree (prefix lookalikes such as `https://mcp.example.com.attacker.invalid` no longer match, and allow entries with userinfo/query/fragment/ambiguous encodings fail `ConfigError` at parse time); `router.providerSource(model)` throws `ERR_PRISM_MODEL_ROUTER_ASYNC_REQUIRED` / `ERR_PRISM_MODEL_ROUTER_ASYNC_STATE` instead of silently bypassing budgets, rate limits, circuits, fallbacks, selection policies, or durable state — move those call sites to `await router.resolve(...)`. An ACP deployment without an explicit provider no longer silently runs `createMockProvider()`; mock mode is explicit.
- **Behavioral tightenings inside existing surfaces** (agent tool narrowing is monotonic per run, RAG queries are authorized in both legs, memory corrections/revocations propagate, import-fidelity reports replace silent drops, model-router/worker accounting is aggregated): these need a host read-through, not a code change.
- **Additive declarations only.** No export was removed in 0.7.0; the compat baselines were regenerated because existing declaration groups gained members (new fields on options/results and new subpath exports for the attention compiler, memory fabric, work scopes, and supervisor spawn tools).
- **Opt-in additions are inert by default**: attention compiler (`AgentConfig`/`RunOptions`), `@arnilo/prism-memory/fabric`, the observational-memory work-scope index, and the supervisor `spawn_agent`/`wait_agent`/`cancel_agent` tools. Omitted, request bytes, stores, and tool lists are unchanged.
- **Channel adapters (Telegram/Signal) are not in 0.7.0.**

## 0.5.6 → 0.6.0 (Node 22 floor; folds the never-published 0.5.7)

**Prism 0.6.0 requires Node `>=22`.** Every publishable package declares `"engines": { "node": ">=22" }`; a Node 20 host gets an `EBADENGINE` warning from npm (a hard failure under `engine-strict`) and an unsupported runtime. Node 20 reached upstream end-of-life on 2026-04-30, so the 0.6.0 line moves to Node 22 (maintenance LTS to 2027-04-30) while Node 24 stays the CI default (active LTS to 2028-04-30). The full 0.5.6 → 0.6.0 guide — third-party floors, the removed office peer, the additive host knobs, and upgrade/rollback steps — lives in [migrate-to-0.6.md](migrate-to-0.6.md).

What a 0.5.x host must check before upgrading:

- **Runtime.** Move the host process and any container image to Node 22.6+ (the docs/test harness strips TypeScript natively from 22.6; Node 22 LTS or later is the supported answer). `engines.node` is now `>=22`, so `npm install` fails closed on older runtimes with `engine-strict` enabled. (The Node floor retired in 0.12.0 — the manifests declare `engines.bun >=1.4.2`; see [history/retire-node-runtime.md](history/retire-node-runtime.md).)
- **CI legs.** The release workflow's compatibility leg is renamed `node20-compat` → `node22-compat` and runs on `node-version: "22"`; branch-protection required-check lists that name the old job id must be updated.
- **Development types.** `@types/node` (dev) moves `^20.19.0` → `^22.20.0` in the root and `@arnilo/prism-coding-tools`, tracking the declared floor. Hosts building Prism from source should not pin their own `@types/node` below 22 while the floor is `>=22`.
- **No migration step for Prism itself.** No import path, store schema, event shape, or public signature changed for the floor; it is one of the two host-visible deltas in this cut (`scripts/phase12-freeze-manifest.json` deviation `dev-006`), the other being the third-party peer floors and the removed `@arnilo/prism-office` `playwright-core` peer listed in [migrate-to-0.6.md](migrate-to-0.6.md#3-arniloprim-office-is-peer-free).

### Folded 0.5.7 content (no import, store, or event-shape break)

The 0.5.7 cut was never published, so its content ships in 0.6.0. Third-party ranges moved; hosts that pin these themselves must move with them:

- `pg` **`^8.22.0` → `^8.23.0`** — driver dependency of `@arnilo/prism-core/sessions/postgres` and `@arnilo/prism-memory`, and its optional peer in core. Hosts on 8.22 see a peer warning until they upgrade.
- `playwright-core` optional exact peer **`1.61.0` → `1.63.0`** in `@arnilo/prism-web-tools` (the exact pin is deliberate — browser control is version-sensitive, and the host still owns the browser binary/image). `@arnilo/prism-office` **drops** its optional `playwright-core` peer: no office subpath ever imported it at runtime (the diagrams embed takes a host-supplied iframe), so it becomes a devDependency behind the gated live draw.io test. Hosts that installed it for office can remove it.
- `@ai-sdk/provider` exact peer **`4.0.10` → `4.0.13`** in the historical AI SDK provider adapter. The supported-version matrix gained a `4.0.13` row; `4.0.3`, `4.0.4`, and `4.0.10` stay listed. Unlisted versions fail closed.
- `@nanonets/graft` optional peer **`^0.16.0` → `^0.16.0 || ^0.18.0`** in `@arnilo/prism-memory/graft` (upstream published no 0.17; both listed floors pass the offline peer-contract smoke).
- `@agentclientprotocol/sdk` exact pin **`1.3.0` → `1.4.0`** in `@arnilo/prism-hosts/ag-ui/acp` and `@arnilo/prism-acp-agent`. Wire protocol stays v1 (`PROTOCOL_VERSION === 1`); 1.4.0 stabilizes elicitation (the SDK's `unstable_createElicitation`/`unstable_completeElicitation` helpers become `createElicitation`/`completeElicitation`, wire method names unchanged — Prism never called the unstable helpers) and adds `compaction` session-update kinds, which Prism does not advertise or map.
- `@office-open/*` **`0.13.1` → `0.14.5`** in `@arnilo/prism-office`. Upstream made `parseDocument`/`parsePresentation`/`parseWorkbook` async; Prism's synchronous document adapters now call the new `parse*Sync` variants, so no Prism signature changed — but the office package requires the 0.14.5 line.
- `zod` **`^4.4.3` → `^4.6.2`** in `@arnilo/prism-extensions/mcp` (AG-UI's `^3.25.0 || ^4.0.0` peer range is unchanged and still admits it).
- `@biomejs/biome` dev **`2.5.11` → `2.5.13`** (lint/format only; 0 findings on the repo).

Dev-tooling and release-gate changes in the same cut (no host action required):

- **`@types/node` dev `^26.1.1` → `^20.19.0` at the 0.5.7 cut, then `^22.20.0` here.** Development types track the declared runtime floor, so a Node-22+-only API fails the build instead of compiling clean against a newer type surface. `docs/release-and-install.md` records the policy: the types package tracks the floor, and raising the floor is a support-matrix change (freeze manifest + CI legs), not a dependency bump. The `^20.19.0` pin immediately caught four runnable examples using `import.meta.main` (Node ≥22.18/≥24.2) on a Node-20 floor — they now use the house `import.meta.url === \`file://${process.argv[1]}\`` guard, so they no longer silently no-op below Node 22.18.
- **Node 20 floor removed in 0.6.0.** The never-published 0.5.7 deliberately kept `engines.node >=20` (both Node floors retired in 0.12.0) because dropping a supported line is a host-breaking support-matrix change that does not belong in a patch release; the 0.6.0 minor is the right vehicle (Node 22 is maintenance LTS to 2027-04-30, Node 24 active LTS to 2028-04-30).
- **Internal first-party ranges are gated at the cut version exactly.** `release.mjs validateRelease` (lockstep mode, which `release.mjs gate --lockstep --version` and the publish path both use) requires every `@arnilo/*` range to be the cut version (exact `0.6.0` or caret `^0.6.0`). A range that merely *satisfies* it — `^0.5.5` alongside `^0.5.6`, which is what the pre-cut tree carried — now fails the gate closed, because it lets two installs of the same release line resolve different first-party minors.

## 0.5.3 → 0.5.4 (export-shape break in `@arnilo/prism`)


Run-limit process ceilings split from host policy (plan 067). `HARD_RUN_LIMITS` shrinks to the two process-safety axes (`maxRequestBytes`/`maxResponseBytes`, 64 MiB) and `HARD_MAX_RUN_COST` is removed — delete imports; no replacement exists because product axes have no hard cap. `RunLimits` policy axes (turns, attempts, tool rounds/calls, wall time, tokens) now accept `number | null`, where `null` explicitly disables the axis and omitted keys keep the `DEFAULT_RUN_LIMITS` fence; byte axes reject `null`. Resolution stays narrowing-only (`null` acts as +Infinity), an omitted `maxProviderAttempts` lifts to at least a raised/disabled `maxTurns`, and the former `$10k` `maxCost` ceiling is gone (any finite non-negative amount is valid). `resolveRunLimits` returns the new `ResolvedRunLimits` type (policy axes `number | null`). Durable run state without a wall limit omits `deadlineAt`; older checkpoints carrying one still resume with it. `DEFAULT_RUN_LIMITS` values and all breach semantics are unchanged.

## 0.5.2 → 0.5.3 (additive)


Content-only tool results fold onto `tool_result.result` at construction. Serializers join sibling `type:text` blocks when `result` is missing, so coding tools that return `content` (not `value`) no longer reach the model as JSON `"null"`. No import, store, or peer-range break; bump `@arnilo/prism*` to `^0.5.3`.

## 0.5.1 → 0.5.2 (additive)


Stream tokens coalesce on persist (adjacent `text`/`thinking` deltas merge). Replay serializers join those parts with an empty string instead of a newline. No import, store, or peer-range break; bump `@arnilo/prism*` to `^0.5.2`.

## 0.5.0 → 0.5.1 (additive)


Kernel constructs valid provider requests: session correlation, default cache breakpoints, and `thinkingLevel` on `AgentConfig` / `RunOptions`. Hosts may drop a host-side `createSessionCachePolicy` overlay. OpenCode Go raw `generate` without `sessionId` throws `ProviderRequirementError` (`ERR_PRISM_PROVIDER_REQUIREMENT`) before fetch instead of an upstream 400. Observational memory uses derived `om:{session.id}`; LLM compaction uses the agent session id. See [migrate-to-0.5.md](migrate-to-0.5.md#8-provider-request-construction--additive-plan-066--051).

## What it does


Prism 0.0.6 preserves documented 0.0.3 agent construction except for two intentional Phase 3 public-API cleanups:

1. **`session.run()` / `session.prompt()` return `AgentRunResult`** and `session.stream()` starts one owned run after subscribing. Callers that ignored the previous `Promise<void>` keep working; failed/aborted runs reject with `AgentRunError` (`.result` attached).
2. **`AgentConfig.extensions` / `settings` / `credentials` are removed.** Wire extensions through `createExtensionKernel()`, read settings in the host, and pass credential resolvers to the provider edge.

## When to use it


Read this page when:

- you are taking an app from the `createMemorySessionStore()` / `createJsonlSessionStore()` path to a multi-process, multi-tenant, or durable database backend;
- you are hardening an agent that previously relied on "every scoped tool/skill is active" and need to name capabilities explicitly;
- you are adopting 0.0.6 persistence, checkpoints/leases, workflows, structured output, multimodality, or explicit tool safety for the first time.

If you are new to Prism, start at [Session stores](../packages/extensions/store-jsonl/README.md) and [Agent/session runtime](agent.md) instead.

## Inputs / request


There is no runtime import for this page. The migrations below use these surfaces:

| Surface | Where | Migration role |
| --- | --- | --- |
| `SessionStore` | `@arnilo/prism` | Runtime seam swapped from memory/JSONL to DB. |
| `createSqlitePersistence` | `@arnilo/prism-session-store-sqlite` | Local durable session, ledger, query, checkpoint, and lease adapter. |
| `createPostgresPersistence` | `@arnilo/prism-session-store-postgres` | Multi-process pooled persistence with advisory-lock migrations. |
| `ProductionPersistenceStore` | `@arnilo/prism` | Adapter-facing contract for paginated, multi-tenant reads (`query*`, optional `readBranchPath`). |
| `RunLedger` / `RunLedgerRecord` | `@arnilo/prism` | Durable run/event/tool-call/usage ledger attached via `AgentConfig.runLedger` / `RunOptions.runLedger`. |
| `SessionAppendOptions` / `SessionAppendConflictError` / `SessionBranchHandle` | `@arnilo/prism` | Atomic append, retry dedup, durable branch handles. |
| `AgentDefinition.tools` / `skills` | `@arnilo/prism` | Named, fail-closed capability activation (Phase 38). |
| `activateAllCapabilities` | — | Removed in 0.13.0 (plan 215 Task 27). List `tools` / `skills` by name. |

## Outputs / response / events


These migrations are configuration swaps: they do not add `AgentEvent` variants or change runtime event order. The observable differences are:

- reads come from a database instead of an in-memory map / JSONL file;
- branches are addressable by a storable `(sessionId, leafId)` handle;
- a run leaves durable `RunRecord` / `AgentEventRecord` / `ToolCallRecord` / `UsageRecord` rows;
- an agent with omitted `tools`/`skills` activates **no** capabilities instead of every in-scope one.

## Request/response example


Persistence migration (before/after):

```json
// Before — development SessionStore, single process, no ledger.
{
  "store": "createMemorySessionStore() | createJsonlSessionStore(path)",
  "runLedger": null,
  "ownership": null
}
```

```json
// After — host-implemented database-backed adapter + durable ledger.
{
  "store": "createDbSessionStore({ pool })",
  "runLedger": "createDbRunLedger({ pool })",
  "ownership": { "tenantId": "t1", "accountId": "a1", "userId": "u1" }
}
```

Capability migration (before/after):

```json
// Before (pre-Phase 38) — omitted tools/skills could receive every scoped capability.
{ "name": "doc", "model": "openai/gpt-4o" }

// After — explicit names; omitted means none.
{ "name": "doc", "model": "openai/gpt-4o", "tools": ["read"], "skills": ["brief"] }
```

## Implementation example


### Migration 1 — in-memory / JSONL → database-backed persistence

Runnable references: [`examples/workflow-sqlite-resume.ts`](../examples/workflow-sqlite-resume.ts), credential-gated [`examples/workflow-postgres-resume.ts`](../examples/workflow-postgres-resume.ts), and the network-free custom-adapter example [`examples/external-app-db-backed.ts`](../examples/external-app-db-backed.ts).

Step 1: replace the development store with a first-party adapter. Use PostgreSQL instead when multiple processes or sustained concurrent writers matter.

```ts
// Before: development store, single process.
import { createJsonlSessionStore } from "@arnilo/prism/node/session-store-jsonl";
const oldStore = createJsonlSessionStore("./sessions.jsonl");

// After: local durable adapter. The same object implements SessionStore,
// RunLedger, ProductionPersistenceStore, checkpoints, and leases.
import { createSqlitePersistence } from "@arnilo/prism-session-store-sqlite";
const store = createSqlitePersistence({ filename: "./prism.db" });
```

Custom adapters remain supported through `SessionStore` / `ProductionPersistenceStore`; implement indexed `readBranchPath()` rather than full-session scans.

Step 2: optionally attach a durable run/event/tool/usage ledger and ownership scope so a process exit leaves enough to resume and bill:

```ts
import { createAgent, type RunLedger } from "@arnilo/prism";

const runLedger: RunLedger = {
  // appendRun / appendEvent / appendToolCall / appendUsage — redact before storage, preserve per-run order
  async appendRun(record) { /* insert prism_runs */ },
  async appendEvent(record) { /* insert prism_agent_events with monotonic sequence per run_id */ },
  async appendToolCall(record) { /* insert prism_tool_calls */ },
  async appendUsage(record) { /* insert prism_usage */ },
};

const agent = createAgent({
  model,
  provider,
  store,
  runLedger,
  ownership: { tenantId: "t1", accountId: "a1", userId: "u1" },
});
```

Step 3: store branch handles `(sessionId, leafId)` in your app state and use checkout to move an existing session to a previous or sibling leaf. The runtime's branch helpers (`getSessionBranchEntries`, `rebuildSessionContext`) consume `readBranchPath` so large sessions never require a full `list(sessionId)` load.

What you leave behind and why:

- `createMemorySessionStore()` — process-local maps; lost on restart, no cross-process locking. Keep for tests.
- `createJsonlSessionStore()` — single-process file adapter; reads are linear in file size, no cross-process lock, no durable idempotency table, two writers to the same file can race. Keep for local/dev only.

Prism 0.0.5 persistence adapters automatically apply additive schema step `002_usage_scope`, then `003_run_feedback`. Migration 003 creates immutable owned run/trace feedback with a run FK, cascade deletion, JSON tag/scorer/evaluation ID lists, and owner/run/trace cursor indexes. Existing rows are unchanged. Custom adapters may omit optional `ProductionPersistenceStore.feedback`; adopters implement `RunFeedbackStore` append/query/delete semantics and must verify exact linked-run ownership before insert.

Plan 201 adds optional `ProductionPersistenceStore.evaluations?: EvaluationStore` and
`experiments?: ExperimentReportStore`. The evaluation contracts and experiment summary contracts
are kernel types from `@arnilo/prism`; import memory implementations from
`@arnilo/prism-extensions/store-codecs`. This replaces evals' former type and memory-store exports without
aliases. Queries match all ownership fields exactly; unscoped queries see only unowned records.
Experiment summaries are capped at 1 MiB and retain numeric aggregate statistics and item scorer
means, without item input/output, reasons, or record metadata. `experiments.latest` finds the newest
matching dataset/owner and optional manifest fields. SQL adapters may omit these capabilities until
they implement the tables; existing adapters remain structurally valid.


See [Database persistence](../packages/extensions/store-sqlite/README.md) for the full reference schema, indexes, conditional-append transaction pattern, retention, and NoSQL mapping; [Session stores](../packages/extensions/store-jsonl/README.md) for the `SessionStore` contract and branch helpers; [Session stores and branching](agent.md) for branch semantics; [Runs and usage ledger](events.md) for the `RunLedger` record shapes and ordering rules.

### Migration 2 — permissive capability defaults → explicit capability activation

Pre-Phase 38 behavior could treat an omitted `tools` list as "every scoped tool"; some hosts also expected all scoped skills to be available. Phase 38 changes the safe default: omitted `tools` and omitted `skills` mean no active capabilities.

```ts
import { resolveAgentDefinition } from "@arnilo/prism";

// Before: omitted tools could receive every scoped tool.
resolveAgentDefinition({ name: "doc", model: "openai/gpt-4o" }, context);

// After: list the capabilities this agent may use.
resolveAgentDefinition(
  { name: "doc", model: "openai/gpt-4o", tools: ["read"], skills: ["brief"] },
  context,
);
```

List capability names explicitly (the 0.12 `activateAllCapabilities` opt-in is removed in 0.13.0) and use strict contribution registries so a third-party package cannot silently shadow a capability name:

```ts
import { createContributionRegistries } from "@arnilo/prism";

const registries = createContributionRegistries({ duplicate: "error" });
```

Runtime skill activation remains explicit: `RunOptions.activeSkills` narrows per run after an agent has a skill registry configured, and `Skill.toolNames` is enforced fail-closed before the first provider turn. See [Agent definitions](agent.md), [Context and skills](../packages/extensions/context-files/README.md), and [Contribution registries](packages.md) for the full capability semantics.

## Extension and configuration notes


- **Persistence remains host-configured.** Optional SQLite/PostgreSQL packages ship adapters and versioned setup, but hosts choose connection paths/pools, TLS, credentials, retention, tenant policy, and lifecycle. Core only consumes `SessionStore`, `RunLedger`, feedback, checkpoint, and lease contracts.
- **`RunLedger` is not a `SessionStore` replacement.** Messages, branches, and session entries still flow through `SessionStore.append()`; the ledger records run/event/tool/usage facts. See [Runs and usage ledger](events.md).
- **Capability activation is config over code.** Every seam lives on `AgentDefinition` / `AgentDefinitionResolutionContext` / `RunOptions`; no auto-activation, no privilege grant. A declaration cannot grant permissions or bypass `toolNames`.
- **Migration order is decoupled.** You can adopt database persistence without changing capability activation, and vice versa. Both migrations are independent config swaps.
- **Strict duplicate mode for new registries.** `createContributionRegistries({ duplicate: "error" })` makes a third-party package fail loud instead of silently shadowing a capability name during migration.

## Security and performance notes


- **Never store provider credentials or secrets in the persistence contract.** `ProductionPersistenceStore`, `RunLedger`, `AgentEventRecord`, `ToolCallRecord`, `UsageRecord`, and `AgentDefinitionRecord` never require API keys, resolvers, or provider instances. Redact `SessionEntry` / event / tool-call / usage payloads before storage; the runtime redacts `AgentEvent`s via `redactAgentEvent` and ledger records via `redactRunLedgerRecord` before calling the adapter.
- **JSONL is a development-only adapter.** No cross-process lock, no durable idempotency table, no tenant isolation, no retention enforcement, no migrations. Do not use it as a production multi-writer store.
- **Avoid full-session scans in production.** Implement `readBranchPath(query)` with a recursive CTE / ancestor query and cursor-paginate `query*` from indexed columns. `list(sessionId)` + in-memory parent walk is the development fallback only.
- **`toolNames` enforcement is fail-closed.** A skill demanding an inactive tool throws at activation, before any provider turn — for both the old and new migration paths.

## Related APIs


- [Evaluations](../packages/hosts/evals/README.md): optional `@arnilo/prism-hosts/evals` scorers/datasets/experiments over `AgentRunResult`.
- [Provider kit](provider-kit.md): shared foundation for building model provider packages on `@arnilo/prism/provider-kit`.
- [Working and semantic memory](../packages/memory/system/README.md): optional `@arnilo/prism-memory` working/semantic recall primitives.
- [Retrieval-augmented generation](../packages/knowledge/rag/README.md): optional text/Markdown chunk, index, retrieval, and citation helpers.
- [Web-standard server handler](host.md): optional authorized agent/workflow HTTP routes.
- [Supervisor delegation](../packages/extensions/delegate/README.md) and [A2A interoperability](../packages/hosts/ag-ui/README.md): optional install only; core agent/workflow behavior is unchanged. Child factories now receive package-derived memory IDs and narrowing permission, while remote endpoints require exact HTTPS origin allow-lists.
- [MCP client/server exposure](../packages/extensions/mcp/README.md): selected MCP tools/commands and bounded Web transport.
- [Database persistence](../packages/extensions/store-sqlite/README.md): production contracts, reference schema, indexes, conditional append, retention, migrations, and custom adapters.
- [SQLite persistence](../packages/extensions/store-sqlite/README.md): local durable first-party adapter and writer ceiling.
- [PostgreSQL persistence](../packages/extensions/store-postgres/README.md): pooled multi-process adapter, TLS/pool ownership, and live gate.
- [Session stores](../packages/extensions/store-jsonl/README.md): `SessionStore` contract, `SessionAppendOptions`, `SessionAppendConflictError`, branch handles, `readBranchPath`.
- [Session stores and branching](agent.md): detailed branch semantics and helper reference.
- [Runs and usage ledger](events.md): `RunLedger` record shapes, redaction, and event/usage ordering.
- [Node JSONL session store](../packages/extensions/store-jsonl/README.md): development-only JSONL adapter and its limits.
- [Agent definitions](agent.md): declarative `AgentDefinition`, `resolveAgentDefinition`, and the explicit-capability-activation migration.
- [Context and skills](../packages/extensions/context-files/README.md): `RunOptions.activeSkills`, `Skill.context`, `toolNames` enforcement.
- [Contribution registries](packages.md): strict `duplicate: "error"` mode for capability shadowing prevention.
- [Release and install](release.md): packaged surfaces and the offline test budget that gate these migrations.

Historical release migrations live in [history/](history/README.md).
