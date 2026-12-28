# Project Backlog

Tracking compromises, deferred work, and follow-up actions recorded from completed implementation plans.

## Command Code provider package (deferred past 0.13.0)
- Review (plan 205, 2026-10-25): post-0.13. Owner scope change: the provider was in 0.13.0 and was moved out. Additive provider package, no public 0.13 contract change.
- Section: Further Actions
- Priority: P2
- Source: plans/205-Phase-11-Part-AC-Command-Code-Provider.md
- What: Ship `@arnilo/prism-provider-commandcode` on the Provider API's Chat, Responses, and Messages wires, with per-wire prompt-cache parity against `pi-commandcode-provider` 0.7.10, ZDR, plan errors, and cache pricing.
- Why: Deferred out of 0.13.0 by the owner on 2026-10-25; the 0.13.0 provider set stays the seven packages already in the tree. Plan 205 carries the research and task breakdown to run in the first release after 0.13.0.

## Ollama Cloud provider package (deferred past 0.13.0)
- Review (plan 206, 2026-10-25): post-0.13. Owner scope change: the provider was in 0.13.0 and was moved out. Additive provider package, no public 0.13 contract change.
- Section: Further Actions
- Priority: P2
- Source: plans/206-Phase-11-Part-AD-Ollama-Cloud-Provider.md
- What: Ship `@arnilo/prism-provider-ollama-cloud` with a route chosen by measured cache reuse (native `/api/chat` `prompt_eval_cached_count`, pi-compatible `/v1` route), a per-model thinking map, bounded discovery, and `ollamaCloudBalance()`.
- Why: Deferred out of 0.13.0 by the owner on 2026-10-25. Plan 206 carries the research and task breakdown to run after 0.13.0, after plan 205.

## Re-audit tarball diet and bundle footprint for Agent SDK docs and baseline
- Review (plan 174 Task 1, 2026-10-14): not a Part A contract change. Docs/README/changelog cut is plan 175. Not deferred past 0.13.
- Section: Compromises Made
- Priority: P3
- Source: plans/134-Prism-Agent-SDK.md
- Compromise: Raised `root.packedBytes` from 1486492 to 1562714 (+5.1%) in `scripts/budgets.json` to accommodate `docs/agent-sdk.md`, compatibility baseline entries, and plan documentation rather than trimming existing docs.
- Implications: Packed tarball size ceiling increased slightly; future doc additions will need to watch the budget limit closely.

## Consolidate optional peer dependency resolution between Agent SDK and host apps
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/134-Prism-Agent-SDK.md
- Compromise: Marked `@arnilo/prism-coding-tools`, `@arnilo/prism-hooks`, and `@arnilo/prism-mcp` as peerDependencies of `@arnilo/prism-agent-sdk` to guarantee lockstep versions in consumer workspaces rather than dynamic runtime imports with fallback stubs.
- Implications: Consumers installing `@arnilo/prism-agent-sdk` must satisfy or accept npm/bun peer dependency warnings unless all three are provided or ignored.

## Hot-reload / dynamic update of skills and hooks in live agent session
- Closed (2026-10-29): resolved. `agent.reload()` re-reads `skills.dirs`, re-runs every package `setup` (so package-discovered `.agents/skills` refresh), and re-compiles `AgentConfig.hooks`/package hooks on a fresh bus and slot registry, swapping in place with atomic failure. Open sessions keep their conversation and see the new skills/hooks next run; docs/agent.md has the contract and `src/__tests__/agent-reload.test.ts` covers success, failure rollback, concurrency, dispose, open-session continuity, and hook recompilation.
- Section: Further Actions
- Priority: P2
- Source: plans/134-Prism-Agent-SDK.md
- What: Add a runtime mutation method on `AgentSession` or `Agent` to re-discover skills and re-compile hooks without rebuilding the entire `Agent` instance via `defineAgent`.
- Why: Interactive coding apps like Prism Code (Plan 135) may benefit from on-the-fly editing of `.agents/skills` or `.agents/hooks.json` during a session without tearing down the conversation.

## Structured telemetry and tracing integration for defineAgent assembly
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P3
- Source: plans/134-Prism-Agent-SDK.md
- What: Expose OpenTelemetry spans or telemetry hooks covering the tool-plane resolution and eager MCP bridge startup phases in `defineAgent`.
- Why: Allows host applications to monitor startup latency and failures in remote or stdio MCP server handshakes.

## Local release gate runs without the Postgres leg
- Closed (plan 174 Task 11, 2026-10-15): resolved. A local `postgres:17` podman container plus `PRISM_TEST_POSTGRES_URL=postgres://postgres:prism@localhost:5432/postgres` makes `bun run test:postgres` (55 tests, 55 pass) write `scripts/postgres-evidence.json`; `bun run release:evidence` then records `blocked: false` with `pass` for "test:postgres durable conformance", and `bun run release:gate` exits 0 in 92s. `docs/next/release.md` carries the recipe.
- Section: Compromises Made
- Priority: P2
- Source: plans/135-Prism-Code-App.md

## bun install parity for file:../.. workspace deps
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P2
- Source: plans/135-Prism-Code-App.md
- Compromise: Per-package `@arnilo/prism: file:../..` copies produced by `bun install`/`bun ci` were replaced manually (workspace resolution) during verification instead of fixing the toolchain rule.
- Implications: A fresh install can re-break provider conformance (`instanceof` across duplicate module trees) and the `npm ls` packaging guard; the toolchain needs a link-vs-copy rule or documented install flag.

## Local Postgres path for release.mjs gate
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P3
- Source: plans/135-Prism-Code-App.md
- What: Provide a docker-compose/Postgres fixture (or an explicit required-env waiver surface) so `release.mjs gate --update-baseline` does not need the publish-mode marker on developer hosts.
- Why: Baseline regeneration currently cannot run on a workstation without Postgres, which makes release verification host-dependent.

## Fix bun file:../.. copy-vs-link workspace resolution
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/135-Prism-Code-App.md
- What: Investigate the bun hoisted-linker behavior that materializes `file:../..` root devDependencies as per-package real copies, and pin the fix (link rule or documented `bun install` option) in the toolchain docs and a regression check.
- Why: Fresh installs currently break cross-package class identity (provider conformance) and the `npm ls` packaging guard.

## Per-server reconnect backoff surfaced in the MCP footer
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P3
- Source: plans/138-Prism-Code-Sessions-And-MCP.md
- What: Add a retry/backoff policy to the agent-sdk MCP plane and surface pending reconnect attempts in the Prism Code footer (`MCP: connected/total (n failed)` today only reflects the last status).
- Why: A failed server currently stays failed until the user runs `/mcp reconnect <id>`; transient network failures need no user action once the plane retries on its own.

## Cross-package @arnilo/prism copies go stale after a root rebuild
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/139-Prism-Code-TUI-Rendering-And-UX.md
- What: The per-package `node_modules/@arnilo/prism` entries bun materializes for the `file:../..` devDependency are hardlinks into `~/.bun/install/cache/@arnilo/prism/@T@*` snapshots, so rebuilding the root `dist` never refreshes them; a workspace then fails at runtime with missing exports (observed: `SESSION_TITLE_METADATA_KEY`, `DiscoveryRoot`). Fix the linker rule or add a post-install staleness check, and commit the regenerated `bun.lock` (the old one was unparseable by bun 1.4.2).
- Why: Plan 139 Task 7's PTY journeys could not start the built binary until the copies were re-pointed at the repo root; the same failure will hit any workspace that uses a newly added root API.

## `usedDefaults` precision for catalog entries
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P3
- Source: plans/137-Prism-Code-Agent-Loop-And-Skills.md
- What: Record assumed limits separately from `usedDefaults` (which reports a catalog miss per its docstring) when a catalog entry declares capabilities but no limits.
- Why: The footer would otherwise signal a catalog miss while the run is quietly using assumed limits.

## Split the live task leg across model strengths
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P3
- Source: plans/137-Prism-Code-Agent-Loop-And-Skills.md
- What: Give the tool-use-heavy task leg its own model env var instead of running on whatever key is configured.
- Why: Haiku-class models can flake on multi-step file/test work, which would read as a CLI regression in the live matrix.

## `--max-cost` fails closed on any catalog-unknown model
- Closed (plan 273 Task 2, 2026-12-24): resolved. Usage is priced from the model's or its provider's catalog by default, and `maxCost.unpriced: "warn"` lets a run go on with a model that has no price. The default still fails closed.
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/140-Prism-Code-Distribution-And-Release.md
- What: A model that is not in the provider's static catalog (every `opencode-go` gateway model, for example) reports `observed: null` for the maxCost axis, so `--max-cost <n>` aborts the run with `Run limit exceeded: maxCost` before the first token. Treat an unpriced model as zero-cost-with-a-warning, or price it from the live model list, instead of failing closed.
- Why: Plan 140 Task 6's live acceptance could not set a cost cap on the operator's free gateway model, so the journey shipped with the cap opt-out — the safety net that documentation promises is unreachable exactly where a naive user is most likely to try it.

## Publish evidence for a model that cannot complete the task
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/140-Prism-Code-Distribution-And-Release.md
- What: The observational-memory observer declared `record_observation` with a bare `{ type: "object" }` schema, so a weaker model answered in prose and the pass recorded nothing while `/om:status` reported 0. That is fixed, but the general gap is a provider-capability matrix for structured worker output.
- Why: Every memory worker (observer, reflector, dropper) depends on tool-call compliance; the live matrix only exercises anthropic/openai-class models, so a weaker or unusual provider looks identical to a memory bug.

## Headless and acp-agent keep a synthesized local identity
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/142-Phase-1-One-Import-Runs-An-Agent.md
- Compromise: Headless and `@arnilo/prism-acp-agent` keep their `config.userId`-based verified identity rather than the SDK literal `identity: "local-operator"`, because `assertIdentityMatchesOwnership` requires `identity.userId === ownership.userId` and the literal's fixed `userId` conflicts with the configured one.
- Implications: The literal profile is exercised only by `examples/agent-sdk-coding.ts`; a Prism Code host cannot opt into it without losing `config.userId`.

## Registry default duplicate policy silently shadows
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P4
- Source: plans/142-Phase-1-One-Import-Runs-An-Agent.md
- Compromise: `createToolRegistry`'s default duplicate policy stays `"replace"`. The SDK added an explicit `load_skill` collision check, but every other duplicate registration still silently shadows.
- Implications: A host tool can overwrite an SDK or plane tool without an error unless that specific collision is checked by hand.

## Retire AgentSdkDefinition from /docs and changelogs when SDK 0.2.0 ships
- Review (plan 174 Task 1, 2026-10-14): not a Part A contract change. Docs/README/changelog cut is plan 175. Not deferred past 0.13.
- Section: Further Actions
- Priority: P3
- Source: plans/142-Phase-1-One-Import-Runs-An-Agent.md
- What: Update `docs/agent-sdk.md` to the shipped `Agent`/`session()` contract, add the host entry to `docs/index.md`, and leave the historical changelog mentions of `AgentSdkDefinition` as release history.
- Why: Phase 0 forbids `/docs` API edits while the rename is unshipped; the page still documents the released 0.1.0 `AgentSdkDefinition` return type.

## SDK local-operator profile cannot carry a host user id
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P3
- Source: plans/142-Phase-1-One-Import-Runs-An-Agent.md
- What: Let the `"local-operator"` profile accept a host-supplied user id, or align Prism Code's `config.userId` handling with its `ownership` scope, so a host can use the literal and keep a configured user.
- Why: The literal hardcodes `userId: "local-operator"`, so any host with an ownership scope must build the identity itself.

## Replace the prose offer-reset pins with a typed check
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P4
- Source: plans/143-Phase-0-Reset-The-Offer.md
- What: When the `@arnilo/prism` 0.13.0 kernel surface lands, replace the `offer reset: PRODUCT.md` and `offer reset: README pointer` phrase and heading-line pins with a typed or generated check.
- Why: The pins assert prose, so a wording-only edit that keeps the contract fails them and costs a test edit, while a semantic change that keeps the exact strings passes.

## A `tool.call` deny is scoped to a call, not a run
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P2
- Source: plans/145-Phase-1-Part-B-Retire-0-12-Interception-Mechanisms.md
- Compromise: A guardrail pack tripwire is now a denied tool call in a run that succeeds, because the hook bus converts a throwing `tool.call` handler into a deny and a deny is scoped to one call.
- Implications: A caller that asserted a pack tripwire would fail the run (`status === "failed"`, `GuardrailError` `ERR_PRISM_GUARDRAIL_BLOCKED`) now sees a succeeded run with a `hook_denied` tool result. Run-level rejection is only expressible as `ctx.reject` on a transform.

## `deny` beats `ask` at `tool.call`, reversing the 0.12 ordering
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P2
- Source: plans/145-Phase-1-Part-B-Retire-0-12-Interception-Mechanisms.md
- Compromise: Deny-wins was chosen over 0.12's ask-then-deny ordering so a `tool.call` gate is a security boundary rather than a prompt.
- Implications: Ask-then-deny scenarios that used to suspend now deny outright. Hosts that relied on suspension as a review checkpoint for a call another rule also denies lose that checkpoint.

## `PermissionPolicy` was kept while `AgentConfig.permission` was retired
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/145-Phase-1-Part-B-Retire-0-12-Interception-Mechanisms.md
- Compromise: The field and its dispatch use are gone, but the interface stays as the gate type for direct `dispatchToolCall` callers (which have no hook bus and check at `beforeExecute`) and for non-dispatch kernel users like resource loading.
- Implications: Two ways to express a tool gate now exist — a `tool.call` hook and a `PermissionPolicy` at `beforeExecute` — and a reader may not know which applies without checking whether the caller has a hook bus.

## `CompactionTrigger` and `resolveShouldCompact` were kept out of the `compaction.when` hook
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P2
- Source: plans/145-Phase-1-Part-B-Retire-0-12-Interception-Mechanisms.md
- Compromise: The four trigger kinds are a reusable policy evaluator with two non-session callers (the observational-memory attach loop and Prism Code's config), so they were kept as a helper a handler composes with. Only the alias `CompactionOptions.trigger` was removed.
- Implications: Auto-compaction has two layers (hook decision, else the kernel threshold) where one seam was implied, and a reader must know the evaluator is not itself a trigger registration.

## `HOOK_COMBINATION` is internal, not a root export
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/145-Phase-1-Part-B-Retire-0-12-Interception-Mechanisms.md
- Compromise: The freeze test reads it from `src/hooks/index.ts`; exposing it would have meant a public-surface addition and a compat-baseline update for a rule set that is fully documented in `docs/next/hooks.md`.
- Implications: A host cannot introspect the combination rules at runtime, only observe them. Phase 2 work that wants to extend the table works against an internal symbol until someone decides to export it.

## Released 0.12 prose for the retired mechanisms was left in place
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/145-Phase-1-Part-B-Retire-0-12-Interception-Mechanisms.md
- Compromise: `docs/middleware-hooks.md`, `docs/compaction-and-retry.md`, and `docs/instruction-injection.md` still describe the retired API, and the historical CHANGELOG sections still name `stopHooks` and `maxStopContinuations`. Their test pins were dropped rather than rewritten.
- Implications: A reader arriving at a released docs page finds 0.12 API that no longer exists, with nothing on the page saying so. The released-doc pins that would flag the drift were removed rather than repointed.

## Promote the hook harness into `@arnilo/prism/testing`
- Closed (2026-10-29): resolved by plan 147 Task 2 before this entry was actioned. The harness shipped as `loopConformance` on the public `./testing` subpath (`src/testing/loop-conformance.ts`, exported from `src/testing/index.ts`), not under the old test-helper path. It takes a `LoopStrategy` (or full options), drives `createAgent`/`session.run` with a scripted provider, registers a firing probe for every `HOOK_CATALOG` entry unless `probe: false`, and returns `{ result?, error?, events, fired, agent, session }`. `docs/testing.md` documents the options and result; `hook-catalog-coverage.test.ts` proves every named and observe hook fires from both the default loop and a custom planning loop; `package-conformance.test.ts` covers the bare-`LoopStrategy` form; `packages/integrations/workflows` and `packages/tools/coding` consume it through `@arnilo/prism/testing`. No separate `hookHarness` alias is exported.
- Section: Further Actions
- Priority: P1
- Source: plans/145-Phase-1-Part-B-Retire-0-12-Interception-Mechanisms.md
- What: Ship `src/__tests__/helpers/hook-harness.ts` as a public testing subpath.
- Why: It is the standard way to drive a loop and assert which hooks fired, and every Phase 2 test needs it. Until it ships, a native package cannot test against the hook contract without writing a bespoke harness.

## Decide the fate of the five `artifact_*` `AgentEventPayload` variants
- Review (plan 174 Task 1, 2026-10-14): stale for the catalog variants (plan 169 Task 8). Remaining orphan `ArtifactValidation` (`src/contracts-core/loop.ts:9`) is deleted with the plan 175 docs rewrite, not a Part A contract change.
- Section: Further Actions
- Priority: P2
- Source: plans/145-Phase-1-Part-B-Retire-0-12-Interception-Mechanisms.md
- Status: Plan 169 Task 8 found the five variants are already absent from the catalog and `src/`; only the orphan `ArtifactValidation` interface (`src/contracts-core/loop.ts:9`) and the released 0.12.1 docs remain. Delete the interface with the Phase 11 docs rewrite.
- What: Retire `artifact_validation_started`/`_finished`, `artifact_revision_started`, `artifact_finished`, and `artifact_failed`, or keep them as a package-emittable contract.
- Why: They are the residue of the retired `generate-validate-revise` loop strategy, sit in the frozen catalog as observe hooks, and are only likely to be emitted by a Phase 9 `workflows` package. The current state is neither retired nor usable.

## Make the context budget a `context.build` handler
- Review (plan 174 Task 1, 2026-10-14): stale. Evidence: entry Status already cites plan 158 Task 7; `context_engineering_budget_sees_handler_blocks`.
- Section: Further Actions
- Priority: P2
- Source: plans/145-Phase-1-Part-B-Retire-0-12-Interception-Mechanisms.md
- Status: Delivered by plan 158 Task 7 (`@arnilo/prism-context-engineering`). The handler runs at priority -1000 and sees every block another handler added this turn. `context_engineering_budget_sees_handler_blocks` pins it.
- What: Re-express `applyContextBudget` as a `context.build` handler that sees handler-added blocks.
- Why: `context.build` runs after assembly, so blocks a handler adds escape the budget entirely — the budget still trims its own group but nothing feeds it. This is the Phase 8 (`@arnilo/prism-context-engineering`) work the deferral points at.

## Give the run-start `run.input` transform a turn-1 provider path
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P3
- Source: plans/145-Phase-1-Part-B-Retire-0-12-Interception-Mechanisms.md
- What: Either make turn-1 assembly read the messages `run.input` produced, or document the turn-1 boundary in `docs/next/hooks.md`.
- Why: `run.input` rewrites the messages appended to session history, but turn 1's provider request is assembled from the raw `nextInput`, so a rewrite first reaches the provider on turn 2. A reject is unaffected, so the security-relevant case is already correct.

## Add session-lifecycle hooks if Phase 2 needs them
- Review (plan 174 Task 1, 2026-10-14): stale. Evidence: entry Status cites plan 146 Task 7 (`session.opened` / `session.closed`).
- Section: Further Actions
- Priority: P3
- Source: plans/145-Phase-1-Part-B-Retire-0-12-Interception-Mechanisms.md
- What: Add a session-open/session-close seam (an observe hook keyed on a real event, or a named hook) if Phase 2 needs one.
- Status: Delivered in plans/146-Phase-2-Part-A-Package-Loader-And-PackageAPI.md Task 7 as the `session.opened` / `session.closed` observe hooks. Part B Task 5 (`hooks-json`) moves onto `session.opened` and drops the first-`context.build` piggyback.
- Why: `session_start` had no observe-hook replacement — `OBSERVE_HOOKS` is keyed on `AgentEventPayload["type"]` and no `session_started` event exists — so the one real user now piggybacks on the first `context.build` of a session. That works, but a Phase 2 that wants to open a session per se has no seam.

## Decide whether `AgentRunState.stopReason` keeps its now-unreachable members
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P3
- Source: plans/145-Phase-1-Part-B-Retire-0-12-Interception-Mechanisms.md
- What: Narrow the persisted `stopReason` union, or record why the retired values stay as vocabulary hosts may still have written.
- Why: `hook_stop`/`hook_limit` are the only values the kernel writes now. The union is persisted, so it was left intact, but each retired value is a branch a future reader will look for.

## Decide the kernel skills catalog's owner
- Review (plan 174 Task 1, 2026-10-14): stale. Evidence: entry Status cites `src/skills-catalog.ts` (plan 148 Task 5).
- Section: Further Actions
- Priority: P2
- Source: plans/145-Phase-1-Part-B-Retire-0-12-Interception-Mechanisms.md
- What: Move the kernel skills catalog onto a named `kernel:context.build` registration. The owner seam shipped in plan 146 Task 3 (`bus.registrar("kernel")`); the move is deferred to Phase 3, where `skills.disclosure` reshapes the config. `disable.skills` already covers hiding skills.
- Why: The catalog is contributed during assembly today. Moving it changes where it lands relative to host `context.build` handlers, which shifts the prompt bytes that `src/testing/prefix-stability-conformance.ts` pins, and it depends on run-state `loaded`/demotion sets (`src/skill-disclosure.ts`).
- Status: Delivered in plans/148-Phase-3-Part-A-Host-Port-Event-Catalog-And-Agent-Config.md Task 5 as `src/skills-catalog.ts` (`kernel:context.build`, listed by `inspect().hooks` and removable via `disable.hooks`). Skills now render ahead of context blocks; `prefix-stability-conformance` gained `skillsDisclosure` and no longer pins byte-identical output.

## Decide whether a failed `requires` check skips an `optional` package
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/146-Phase-2-Part-A-Package-Loader-And-PackageAPI.md
- What: Make the call in the Phase 4 manifest plan: today `optional` covers a `setup` throw only, and `kernel_range`, `missing_package`, and `missing_service` stay fatal.
- Why: A manifest entry marked `optional: true` is meant to be skippable, and a kernel-range mismatch is the most common reason an optional package cannot load. Until it is decided, such a package fails the whole load.
- Status: Still open after plans/150-Phase-4-Manifest-And-Installer.md; `loadManifest` skips an `optional` entry only when the package is not installed.

## Close the `search_tools` gap for `when`-hidden package tools
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P3
- Source: plans/146-Phase-2-Part-A-Package-Loader-And-PackageAPI.md
- What: Narrow the `search_tools` index by the same per-turn `when` filter, or by Phase 3's `tools.disclosure`.
- Why: The index is built once per run from the run's tool list, which `when` does not narrow, so with `toolsDisclosure: "search"` a hidden tool can still be found by search. `dispatchFilter` still refuses to run it, and no test pins the gap.

## Move the remaining readers of `agent.config.tools` / `skills` onto the merged view
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/146-Phase-2-Part-A-Package-Loader-And-PackageAPI.md; narrowed by plans/149-Phase-3-Part-B-Agent-And-Session-Surface.md Task 5
- What: `agent.tools` / `agent.skills` (frozen `ToolInfo` / `SkillInfo`) are the merged view; `/tools` (`activeToolNames`) and the two `app.agent.config.tools.list()` examples moved onto it. One reader remains: `packages/prism-core/src/governance/evals/scenarios.ts` `wrapTools`, which does not wrap a package tool.
- Why: `agent.config` stays the host's input, so this 0.12 consumer does not see package tools, and `wrapTools` would not wrap a package tool, which weakens failure injection. The two Prism Code readers died with the lab (plan 173 Task 8); `wrapTools` needs a way to wrap a package's tool without loading the package twice.

## Review the serialized `appendEntry` path
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P3
- Source: plans/146-Phase-2-Part-A-Package-Loader-And-PackageAPI.md
- What: Decide whether session-level append serialization stays in `RuntimeAgentSession`, moves into the store contract, or gets a real tip check on `expectedParentId`.
- Why: Plan 146 Task 7 found that `expectedParentId` only validates existence, so two appends from one tip silently orphan one entry. The fix serializes every append and rebases a tip-appended entry; it touches the central append path for every entry kind.

## Settle when `session.opened` fires and who receives it
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P3
- Source: plans/146-Phase-2-Part-A-Package-Loader-And-PackageAPI.md
- What: Revisit in Phase 3 when `Agent` / `Session` are reshaped: eager versus lazy open, and whether `session.opened`/`session.closed` should also reach subscribers.
- Why: Today `session.opened` fires lazily (first run, command, `set`, or `close()`) and only when a handler or package state needs the branch, and the two lifecycle events reach hooks only so existing streams are unchanged.

## Rename `Credential` to `Secret` on `credentials.resolve`
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P3
- Source: plans/146-Phase-2-Part-A-Package-Loader-And-PackageAPI.md
- What: Do it in the Phase 5 model-layer plan, with the one baseline change.
- Why: The roadmap names `Secret`; Part A returns the existing `Credential` and `models.client` is a thin client over today's provider resolution. Phase 5 replaces the internals, not the member names.

## Re-key `agent.inspect().hooks` when the 0.12 observe hook names are renamed
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P3
- Source: plans/146-Phase-2-Part-A-Package-Loader-And-PackageAPI.md
- What: Phase 3 renames the snake_case observe hooks to dotted names; update `inspect()` tests, `docs/next/packages.md`, and `examples/define-package.ts` in that plan, and have Phase 12's `doctor` read field names from `AgentInspection`.
- Why: `inspect().hooks` is keyed by today's catalog names (`tool_execution_finished`), so a rename changes its output.

## Run the `package_state` store conformance step against Postgres
- Review (plan 174 Task 1, 2026-10-14): stale. Evidence: entry Status cites plan 153 Task 5.
- Section: Further Actions
- Priority: P3
- Source: plans/146-Phase-2-Part-A-Package-Loader-And-PackageAPI.md
- What: Run `bun run test:postgres` with a Postgres URL once and record the result in plan 148's or the next store plan's Notes.
- Why: Task 7 covered the memory store, the kernel JSONL store, and SQLite. The Postgres leg needs a URL and was not run. No DDL changed, since `kind` is plain text.
- Status: Delivered in plans/153-Phase-6-Session-Store-Packages.md Task 5. `@arnilo/prism-store-postgres` runs the whole `storeConformance` suite — the `package-state` leg included — against a live server: 45 pass / 0 fail with `PRISM_TEST_POSTGRES_URL`, and 37 skips without one. The measured run is in that task's Notes.

## Clear the red baseline of `bun run test`
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/146-Phase-2-Part-A-Package-Loader-And-PackageAPI.md
- What: Delete stale `dist/__tests__/*.test.js` with no source, then fix or retire the recorded failures: `prism init` (Bun 1.4.2 prints no per-test line in a non-TTY run), `host-composition-compat` (`policy-chain-snapshot`), the agent-sdk peer check, the ACP bin spawn path (`dist/bin/prism-acp-agent.js`), and the field-policy timing benchmark.
- Why: Plans 144-146 each recorded the same failures and attributed them by cause, without a before/after run. A permanently red suite hides a real regression, and the TUI frame-budget test (`filters 50k paths inside a frame budget`) is timing-flaky as well.

## Move the hosts onto `session.resume` and delete the checkpoint lifecycle
- Review (plan 174 Task 1, 2026-10-14): stale. Evidence: `src/__tests__/kernel-no-checkpoints.test.ts:50-57` asserts `resumeAgentRun` and `createAgentRunLifecycle` are absent. No production caller.
- Section: Further Actions
- Priority: P1
- Source: plans/149-Phase-3-Part-B-Agent-And-Session-Surface.md
- What: `resumeAgentRun`, `createAgentRunLifecycle` and `AgentRunRef` are still the resume path of AG-UI `handler.ts`, ACP `recovery.ts`, the server handler, channels `runtime-turn.ts`, and the supervisor's nested resume. Move each to `agent.session({ id }).resume(decisions)` over the store slot, then delete the lifecycle.
- Why: Task 4 shipped `session.resume` on the same internal core but did not move the hosts, so there are still two public resume paths. Belongs with Phase 6 (stores) and Phase 10/12 (hosts).

## Decide how legacy unscoped sessions reopen under an ownership-scoped agent
- Review (plan 174 Task 1, 2026-10-14): post-0.13. §1.4 forbids a compatibility read. Plan 175 migration note records that unscoped 0.12 sessions do not reopen.
- Section: Further Actions
- Priority: P1
- Source: plans/149-Phase-3-Part-B-Agent-And-Session-Surface.md
- What: `agent.session({ id })` requires every entry on the branch to carry the agent's ownership scope. Sessions written before ownership stamping have none, so they answer `SessionNotFoundError`. Add a migration or an explicit unscoped-read policy.
- Why: Prism Code scopes its agent to `{ tenantId: "local", userId: "local" }`, so adopting `agent.session` would hide a user's existing sessions.

## Add `listSessions` and `deleteSession` to the durable stores
- Review (plan 174 Task 1, 2026-10-14): not a new contract. JSONL/sqlite/postgres already done (entry Status). Remaining NATS leg closes by deleting `./sessions/nats` in plan 174 Task 6, not by implementing it.
- Section: Further Actions
- Priority: P2
- Source: plans/149-Phase-3-Part-B-Agent-And-Session-Surface.md
- What: Implement both in the JSONL store, `packages/prism-core` SQLite, Postgres and NATS stores, and Prism Code's session store, and run `assertSessionStoreConforms(..., { exerciseSessionIndex: true })` against each.
- Why: `agent.sessions.list/delete` answer `UnsupportedStoreCapabilityError` on every store except the kernel memory store. Phase 6.
- Status: Delivered for the JSONL, SQLite, and Postgres stores in plans/153-Phase-6-Session-Store-Packages.md Tasks 3-5 (each passes the `list-and-delete` leg of `storeConformance`, the renamed successor of `assertSessionStoreConforms(..., { exerciseSessionIndex: true })`), and Prism Code's session store follows because `resolveSessionStore` returns the SQLite store. Still open for the NATS store (`packages/prism-core/src/sessions/nats`), which plan 153 left in the family package.

## Close the agent's sessions on `agent.dispose()`
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/149-Phase-3-Part-B-Agent-And-Session-Surface.md
- What: Keep an agent-owned live-session set (including sessions `fork()` builds inside the session class) and close them in `dispose()`.
- Why: The roadmap says `dispose()` closes sessions; today it ends subscriptions and packages only.
- Status: Delivered. Plan 177 Task 5 added the agent's `openSessions` set and the close in `dispose()`; `fork()` registers its session (`RuntimeAgentSession.fork`, `src/agent-session/session.ts`). Plan 255 Task 4 made `dispose()` close sessions concurrently and wait for their live runs; plan 255 Task 5 (2026-12-12) made the set visible as `agent.inspect().sessions.open`.

## Trace the `@arnilo/prism-providers` export count growth
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P3
- Source: plans/149-Phase-3-Part-B-Agent-And-Session-Surface.md
- What: `scripts/budgets.json` moved from 588 to 590 at plan 149 Task 6 with no attribution.
- Why: A rebaseline without a cause hides an unintended public export.

## Rewrite the older `scripts/` conformance suites for the Phase 1-3 shapes
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P3
- Source: plans/149-Phase-3-Part-B-Agent-And-Session-Surface.md
- What: `scripts/phase8-conformance`, `phase20-security`, `phase40-security`, `obscura-host-conformance` and `phase16-freeze` pass `tools: [...]`, use `askEveryTool`, and read the old durable-resume shapes.
- Why: They fail on shapes plans 144-148 changed, so their coverage is dark.

## Fix the stale `install-smoke` assertions
- Review (plan 174 Task 1, 2026-10-14): contract-before-freeze, owned by plan 174 Task 8. Exclusive-shell assertion still at `install-smoke.test.ts:324`. This run failed first on prism-core enterprise/postgres.
- Section: Further Actions
- Priority: P1
- Source: plans/150-Phase-4-Manifest-And-Installer.md
- What: `src/__tests__/install-smoke.test.ts` checks `createCodingCompactionStrategy` from `@arnilo/prism-memory/compaction/llm` (no longer exported) and its packed integration script expects an exclusive `shell` call not to overlap siblings.
- Why: It is the only test that installs the packed tarballs, including `prism new package`, and it is red for reasons that are not about the install.

## Install lock for concurrent manifest writers
- Status: Resolved in plan 268 Task 9 (2026-12-22) — `install`, `remove`, `configure`, `setEnabled`, `assignSlot`, `restore`, and `update` hold `<base>/.lock` (`wx`, PID + start time, `lockWaitMs` default 30,000 ms, `ManifestError("lock_held")`, stale-PID takeover).
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P2
- Source: plans/150-Phase-4-Manifest-And-Installer.md
- Compromise: `install`, `remove`, `configure`, `setEnabled`, and `assignSlot` read, change, and atomically write one manifest with no lock.
- Implications: Two concurrent writers on one scope can lose an update. No torn file.

## Move the CLI `--provider` table out with the runner modes
- Review (plan 174 Task 1, 2026-10-14): contract-before-freeze, owned by plan 174 Task 2 (`cli-providers.ts` deleted with the runner).
- Section: Further Actions
- Priority: P2
- Source: plans/150-Phase-4-Manifest-And-Installer.md
- What: Delete `src/cli-providers.ts` and its `core-boundaries.test.ts` allowance when Phase 11 retires the runner modes.
- Why: It names provider packages inside core as a temporary seam.

## Update the released docs for `prism add` and `prism new package`
- Review (plan 174 Task 1, 2026-10-14): not a Part A contract change. Docs/README/changelog cut is plan 175. Not deferred past 0.13.
- Section: Further Actions
- Priority: P3
- Source: plans/150-Phase-4-Manifest-And-Installer.md
- What: `docs/cli-rpc.md`, `provider-packages.md`, `release-and-install.md`, `host-compositions.md`, `dev-inspector.md`, and the `docs.test.ts` assertions that pin them still describe `prism init` and `providers add`.
- Why: They are 0.12.1 pages and change at the Phase 11 release.

## Revisit the tools-work subpath layout against §2.10
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/155-Phase-7-Part-B-Web-Browser-Work-Computer-Use-And-OpenAPI-Tools.md
- Compromise: `@arnilo/prism-tools-work` keeps its eleven 0.12 subpaths and a curated root barrel instead of §2.10's single `.` export, because `documents`/`sheets`/`diagrams`/`document-reader`/`document-extraction` share type names a flat `export *` cannot re-export unambiguously.
- Implications: Importers still use `@arnilo/prism-tools-work/<sub>`; consolidating onto one barrel later means renaming the colliding type exports and migrating every importer.

## Give tools-work a host-provided sandbox and filesystem instead of a local root
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/155-Phase-7-Part-B-Web-Browser-Work-Computer-Use-And-OpenAPI-Tools.md
- Compromise: `@arnilo/prism-tools-work` connectors require host-declared `configDir` and `identity`, and `root` backs a local `node:fs` filesystem, because the 0.12 CLI adapters require both and the `PackageAPI` has no filesystem or sandbox slot.
- Implications: `work_exec` is unavailable unless the host provides the `work.sandbox` service, and file-touching work tools bypass a host sandbox unless the host also supplies one.

## YAML OpenAPI documents
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/155-Phase-7-Part-B-Web-Browser-Work-Computer-Use-And-OpenAPI-Tools.md
- Compromise: `@arnilo/prism-tools-openapi` parses JSON documents only; a YAML spec fails closed as `ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS` and is skipped.
- Implications: A host with YAML specs registers no tools for them and sees only the skip note.

## Consolidate the duplicated Playwright structural types
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/155-Phase-7-Part-B-Web-Browser-Work-Computer-Use-And-OpenAPI-Tools.md
- Compromise: The nine Playwright interfaces are duplicated between `packages/tools/browser/src/types.ts` and `packages/tools/web/src/obscura/playwright.ts` rather than making one package depend on the other for types.
- Implications: A Playwright API change must be applied in two places; a drift would only surface at runtime.
- Closed (plan 264 Task 14, 2026-12-18): resolved. `packages/tools/web/src/obscura/playwright.ts` is deleted; `web/src/obscura/{index,cdp}.ts` import the types with `import type` from `@arnilo/prism-tools/browser` (erased at runtime, so web still loads no browser code). The copies had already drifted (the browser added `PlaywrightBrowser.on`/`off` and a payload-array `setInputFiles`). The declaration build and the compat gate accept the type-only self-import; the `./web` baseline rows are now re-exports.

## Retire the workflow-local execution policy in Phase 16
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P2
- Source: plans/155-Phase-7-Part-B-Web-Browser-Work-Computer-Use-And-OpenAPI-Tools.md
- Compromise: `packages/prism-core`'s workflows keep a workflow-local structural `ExecutionPolicy` and `ToolNodeDefinition.action` after the kernel export is deleted.
- Implications: A second in-tool policy shape survives until Phase 16 re-scopes workflows; `run/node-execution.ts` inlines the deny check instead of calling a shared helper.

## Investigate providerPackage with nested per-turn scripts
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/155-Phase-7-Part-B-Web-Browser-Work-Computer-Use-And-OpenAPI-Tools.md
- What: `providerPackage("…", [provider])` around a nested (per-turn) script delivered no tool call to an agent node — the run produced only a `user` message — while the same script through `mockProvider` works.
- Why: Found while rewriting `examples/workflow-tool-approval.ts`; a host that builds its provider through `providerPackage` cannot script tool calls today.

## Fix the pre-existing agent-sdk hooks.json allow-list test
- Review (plan 174 Task 1, 2026-10-14): contract-before-freeze, owned by plan 174 Task 7 (workspace deleted).
- Section: Further Actions
- Priority: P2
- Source: plans/155-Phase-7-Part-B-Web-Browser-Work-Computer-Use-And-OpenAPI-Tools.md
- What: `defineAgent > hooks.json run.end handlers and registerHooks share the bus, hooks.json first` fails because `allowCommands` defaults to `{}` and the test's `hooks.json` declares no pins.
- Why: Either the test should pin the command hash or the plane should pass a computed allow-list; today the test cannot pass.

## Make the source-package postinstall idempotent
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P3
- Source: plans/155-Phase-7-Part-B-Web-Browser-Work-Computer-Use-And-OpenAPI-Tools.md
- What: `store-jsonl`, `store-sqlite`, `store-codecs`, `credentials/keyring`, and `integrations/hooks-json` should run `rm -rf node_modules/@arnilo/prism` before `ln -sfn`, the form `@arnilo/prism-store-postgres` already uses.
- Why: A Bun-materialized directory copy makes the bare `ln -sfn` fail and abort `bun install` before it writes `bun.lock`.

## Wiki extractDocument and ocrImages deleted
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/158-Phase-8-Part-B-RAG-Wiki-Fabric-And-Context-Engineering-Packages.md
- Compromise: No extraction service succeeded the hooks, so compressed-PDF, CSV-via-host, and image-OCR extraction leave the wiki.
- Implications: Those inputs fail closed with a named error. Uncompressed PDF, text, markdown, HTML, and the no-OCR image stub stay.

## autoDeploySkills defaults to false
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/158-Phase-8-Part-B-RAG-Wiki-Fabric-And-Context-Engineering-Packages.md
- Compromise: The 0.12 wiki deployed skills into `.agents/skills/` unless the host opted out. The package default is now false.
- Implications: A host that depended on the old default must set `autoDeploySkills: true`.

## Memory family deleted with no shim
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P2
- Source: plans/158-Phase-8-Part-B-RAG-Wiki-Fabric-And-Context-Engineering-Packages.md
- Compromise: `@arnilo/prism-memory` is deleted. Importers use the six packages. Released `/docs` still name the family and the 0.12 subpaths.
- Implications: A 0.12 import fails at module resolution. Phase 11 owns the doc rewrite and the npm deprecation.

## Context-engineering config is JSON
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P2
- Source: plans/158-Phase-8-Part-B-RAG-Wiki-Fabric-And-Context-Engineering-Packages.md
- Compromise: A custom fold summarizer and a predicate attention axis are library exports only. The run-cumulative `run_input_ratio` axis has no package successor (`examples/attention-budget-axes.ts` deleted).
- Implications: A host that needs a function summarizer or the run-spend axis composes the library, or waits for a seam that passes `runInputTokens` into `context.build`.

## Google Drive stays a host callback
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/158-Phase-8-Part-B-RAG-Wiki-Fabric-And-Context-Engineering-Packages.md
- Compromise: `resolveAccess` is host code, so a Drive source is not a JSON config ref. The reranker key and the Postgres connection are the ref-only config fields.
- Implications: A config-only host cannot sync Drive. `memory_rag_secret_refs_never_echoed` covers the config refs.

## phase29 freeze manifest has no lateAdditions for plans 157-158
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P2
- Source: plans/158-Phase-8-Part-B-RAG-Wiki-Fabric-And-Context-Engineering-Packages.md
- Compromise: The seven new packages were not added to `scripts/phase29-freeze-manifest.json` because the suite already fails on the plan 152 providers row, and one addition would not balance the live set.
- Implications: `scripts/phase29-freeze.test.mjs` stays 7 pass / 1 fail and out of `GATE_FILES`.

## Re-point released docs off the 0.12 memory and context-engineering surface
- Review (plan 174 Task 1, 2026-10-14): not a Part A contract change. Docs/README/changelog cut is plan 175. Not deferred past 0.13.
- Section: Further Actions
- Priority: P2
- Source: plans/158-Phase-8-Part-B-RAG-Wiki-Fabric-And-Context-Engineering-Packages.md
- What: Rewrite the released pages that still document `@arnilo/prism-memory`, its subpaths, `extractDocument`/`fetchUrl`, and the five retired kernel fields. Move the `docs.test.ts` phrase pins with the pages.
- Why: Phase 11 owns released docs. The local-link gate is green; the prose is not.

## Repair phase29-freeze lateAdditions
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/158-Phase-8-Part-B-RAG-Wiki-Fabric-And-Context-Engineering-Packages.md
- What: Add `lateAdditions` for the six memory packages and `@arnilo/prism-context-engineering` in the same edit that re-points `@arnilo/prism-providers`, `@arnilo/prism-web-tools`, and `@arnilo/prism-office`.
- Why: The live-set accounting cannot balance until the stale rows and the new packages move together.

## Restore run_input_ratio or drop it
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P3
- Source: plans/158-Phase-8-Part-B-RAG-Wiki-Fabric-And-Context-Engineering-Packages.md
- What: Pass `runInputTokens` into the context-engineering handler, or record the axis as permanently per-request.
- Why: A `context.build` handler cannot read the run's spend, so the run-cumulative axis degenerates.

## Delete unused kernel exports OM stopped using
- Review (plan 174 Task 1, 2026-10-14): contract-before-freeze, owned by plan 174 Task 2. `resolveUseCaseModel` graft callers are the unit test only.
- Section: Further Actions
- Priority: P3
- Source: plans/157-Phase-8-Part-A-Observational-Memory-And-Compaction-Packages.md
- What: Delete `resolveUseCaseModel` and `useCaseCredentialProviderId` if no caller remains. Keep `resolveCredentialValue`.
- Why: Plan 157 Task 1 (j) measured them unused once OM stopped importing them. Plan 158 kept `CompactionTrigger` / `resolveShouldCompact` / `assertCompactionTrigger` because the memory packages and Prism Code still compose them.

## Restore a scope gate or drop reflection promotion
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/157-Phase-8-Part-A-Observational-Memory-And-Compaction-Packages.md
- What: Reintroduce a scoping primitive, or drop the `reflectionId` promotion input and `MemoryNotePromotion` metadata.
- Why: Work scopes were deleted. The fabric promotes any reflection the ledger holds.

## Give deletion propagation an observational-memory leg
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Re-pointed (plan 216 Task 4, 2026-11-08): inherited by plan 217. Session chunks there are reference-counted across tiers under the cross-tier deletion invariant (design principle 2 and §5.2 of `docs/_evidence/memory-model/design.md`); the leg is built against `@arnilo/prism-memory-system`'s `memory.session.ledger` log, not the retired observational package.
- Section: Further Actions
- Priority: P2
- Source: plans/157-Phase-8-Part-A-Observational-Memory-And-Compaction-Packages.md
- What: Append a drop record to the session ledger (`state.log("memory.session.ledger")`) and let the projection filter revoked observations.
- Why: `createObservationalMemoryDropHandler` is gone. Hosts rely on the build-time `invalidatedIds` filter alone.

## Carry the out-of-run model-call seams
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Review (plan 260.2 Task 12, 2026-12-21): still open and now P2 for 0.17.0. 0.16.1 records host event text and returns linked originals through recall; both are masked only with the secret set the kernel hands the `compaction` slot, which is empty before a session's first compaction (plan 260.2 Compromises, Task 5 and Task 8 finding 1). A kernel-provided per-session secret set for packages closes it.
- Section: Further Actions
- Priority: P2
- Source: plans/157-Phase-8-Part-A-Observational-Memory-And-Compaction-Packages.md
- What: Deliver `memory.session.status` (was `om.status`) to `session.subscribe()`, and give a package worker a channel for provider request options. Redact `models.client` provider requests with the agent's secrets.
- Why: Observe hooks see the event; subscribers do not. Plan 216 Task 4 gave the session workers `thinkingLevel` and `instruction` through package config, and forwards the secret set the kernel hands the `compaction` slot (kept per session) to every worker call. A package still has no seam for the agent's secret set outside a compaction context, so a background pass that runs before the session's first compaction redacts only what the kernel already redacted at append.

## Work scopes deleted with no replacement
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P2
- Source: plans/157-Phase-8-Part-A-Observational-Memory-And-Compaction-Packages.md
- Compromise: The work-scope controller, shared scopes, `SCOPES.md` projection, scope commands, and scope tests were deleted. Nothing in Phase 8 restores a scoping primitive.
- Implications: Fabric reflection promotion accepts any reflection the ledger holds. `MemoryNotePromotion.scopeId` is optional. Follow-up: "Restore a scope gate or drop reflection promotion".

## Observational-memory deletion-propagation leg deleted
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Re-pointed (plan 216 Task 4, 2026-11-08): plan 217 inherits the follow-up (cross-tier deletion invariant for session chunks).
- Section: Compromises Made
- Priority: P2
- Source: plans/157-Phase-8-Part-A-Observational-Memory-And-Compaction-Packages.md
- Compromise: `createObservationalMemoryDropHandler` wrote a 0.12 custom entry a package cannot write, so the leg was deleted with the subpath.
- Implications: A `createDeletionPropagator` host relies on the build-time `invalidatedIds` filter. Follow-up: "Give deletion propagation an observational-memory leg".

## Released docs still describe the 0.12 observational-memory subpath
- Review (plan 174 Task 1, 2026-10-14): not a Part A contract change. Docs/README/changelog cut is plan 175. Not deferred past 0.13.
- Section: Compromises Made
- Priority: P2
- Source: plans/157-Phase-8-Part-A-Observational-Memory-And-Compaction-Packages.md
- Compromise: Nine released pages still document `@arnilo/prism-memory/compaction/observational-memory` and `createObservationalMemory().attach()`. `docs.test.ts` still asserts those mentions.
- Implications: A reader of released docs sees an API that is gone. The assertions must move with the pages in Phase 11. Follow-up: "Re-point released docs off the 0.12 memory and context-engineering surface".

## Family observational-memory tests and three 0.12 examples deleted
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/157-Phase-8-Part-A-Observational-Memory-And-Compaction-Packages.md
- Compromise: `observational-memory-lifecycle`, `observational-memory-recall-status-view`, and `work-scopes-coding-loop` were deleted. The package suites and `examples/observational-memory.ts` replace them.
- Implications: Coverage of the deleted attach API is gone on purpose. The Done proof is the new example, not the old attach surface.

## Move delegate from the `child` event field to `origin`
- Review (plan 174 Task 1, 2026-10-14): contract-before-freeze, owned by plan 174 Task 9. Catalog field is already gone. Package payload remains at `packages/integrations/delegate/src/runtime.ts:118`.
- Section: Further Actions
- Priority: P1
- Source: plans/160-Phase-9-Part-B-Model-Router-Observability-And-Delegate-Packages.md
- What: Phase 13 replaces `delegate.step` package events and the unused `child` field with `origin`.
- Why: The supervisor that set `child` is gone, so the field has no producer.

## Move prism-core workflow observability into the observability package
- Review (plan 174 Task 1, 2026-10-14): stale. Evidence: `packages/integrations/observability/src/index.ts:3` and `:107` (`createWorkflowInstrumentation`).
- Section: Further Actions
- Priority: P1
- Source: plans/160-Phase-9-Part-B-Model-Router-Observability-And-Delegate-Packages.md
- What: Move `./governance/observability` (workflow spans, timeline, summary, RAG telemetry) into `@arnilo/prism-observability` in Phase 16.
- Why: Workflow instrumentation still builds on the package through a library edge.

## Resume a suspended delegated child
- Status: done (plan 260 Tasks 12–13, 2026-12-14). Sync approvals resume through the parent, including after worktree rebind. Async approvals resume through `DelegateService.resume` and return the answer to `delegate_wait`.
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/160-Phase-9-Part-B-Model-Router-Observability-And-Delegate-Packages.md
- What: Add `delegate_resume`, or give the child a host so `ask` reaches the parent's UI.
- Why: A child that suspends is disposed and cannot be continued.

## Validate delegate `inherit` at createAgent
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/160-Phase-9-Part-B-Model-Router-Observability-And-Delegate-Packages.md
- What: Expose the loaded-package list during `setup`, or compute `requires.packages` from config.
- Why: An unloaded name now fails at the first delegation.

## Clamp delegate child limits to the parent's
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/160-Phase-9-Part-B-Model-Router-Observability-And-Delegate-Packages.md
- What: Expose the resolved run limits to packages.
- Why: Children are clamped only to the delegate package's own ceilings.

## Fix the release gate for tools-coding declaration emit
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/160-Phase-9-Part-B-Model-Router-Observability-And-Delegate-Packages.md
- What: `@arnilo/prism` no longer exports `ExecutionPolicy`, `ExecutionAction`, `ExecutionDecision`; fix the imports and re-run `release.mjs gate --update-baseline`.
- Why: The gate stops at tools-coding, so three baselines were produced by hand.

## Diff a whole-repo test sweep against the plan 159 baseline
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/160-Phase-9-Part-B-Model-Router-Observability-And-Delegate-Packages.md
- What: Run `bun test src packages` plus the per-workspace suites and compare with the 154-failure baseline.
- Why: Phase 9 Part B did not run the full sweep.

## Released docs still name retired supervisor, router, and observability APIs
- Review (plan 174 Task 1, 2026-10-14): not a Part A contract change. Docs/README/changelog cut is plan 175. Not deferred past 0.13.
- Section: Compromises Made
- Priority: P3
- Source: plans/160-Phase-9-Part-B-Model-Router-Observability-And-Delegate-Packages.md
- Compromise: `core.md`, `multi-agent-patterns.md`, `a2a.md`, `supervisors.md`, `server.md` and others still name `createSupervisor` and similar.
- Implications: Readers see removed APIs until Phase 11 rewrites the pages.

## Reshape prism-mcp-server into serveMcp(agent)
- Review (plan 174 Task 1, 2026-10-14): stale. Evidence: `serveMcp` at `packages/hosts/mcp-server/src/serve.ts:46`. `serve-tools.ts` exists.
- Section: Further Actions
- Priority: P1
- Source: plans/159-Phase-9-Part-A-MCP-Guardrail-Packs-And-Governance-Packages.md
- What: Phase 10 reshapes `@arnilo/prism-mcp-server` and fixes `mcp_server_host_library_uses_public_api`.
- Why: The host library still has the 0.12 API.

## Governance `require` is enforced at the run boundary
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/159-Phase-9-Part-A-MCP-Guardrail-Packs-And-Governance-Packages.md
- Compromise: A package cannot read `AgentConfig.principal`, so `require` rejects in `run.input` and `tool.call` instead of `createAgent`.
- Implications: A missing principal surfaces at the first run, not at build time.

## Unblock `node scripts/release.mjs gate` at prism-coding-tools approval imports
- Review (plan 174 Task 1, 2026-10-14): stale. Evidence: typecheck exit 0 (2026-10-14). Remaining gate block is Postgres, not this import.
- Section: Further Actions
- Priority: P1
- Source: plans/162-Phase-10-Part-B-Channels-Evals-Devtools-And-Surface-Gate.md
- What: `packages/prism-coding-tools/src/security/approval.ts` imports `ExecutionAction`, `ExecutionDecision`, and `ExecutionPolicy` from `@arnilo/prism`, which no longer exports them. Repoint each import to its owning package.
- Why: The declaration emit stops the release gate here, and it has blocked the gate since plan 160.

## Extend the host-surface gate to prism-core reaches and computed imports
- Closed (plan 197 Task 9 and its follow-up, 2026-10-26): resolved on both sides. The `evals` half: no `prism-core` specifier remains in `packages/hosts/evals/src`, and its three computed `@arnilo/prism-observability` imports are one literal dynamic import in `src/timeline.ts`. The gate half: `src/__tests__/host-surface-gate.test.ts` now rejects every dynamic `import()` whose specifier is not a string literal (`DYNAMIC_IMPORT_CALL` + `LITERAL_SPECIFIER`), so a specifier bound to a variable cannot hide a reach; a runtime module path needs a `// host-gate: <reason>` comment on its line or the line above (the only two uses in the tree are `packages/hosts/remote/src/testing.ts` and its `serve-stdio` fixture). `prism-core` stays rejected by name and as a literal anywhere in a host module. No `prism-core` specifier is left in any `packages/hosts/*/src` outside `channels` test comments.
- Section: Further Actions
- Priority: P1
- Source: plans/162-Phase-10-Part-B-Channels-Evals-Devtools-And-Surface-Gate.md
- What: Forbid `@arnilo/prism-core` names in `packages/hosts/*` and computed-specifier dynamic imports. At filing, `ag-ui` (`a2a.ts`, `a2a-server.ts`) and evals (`experiment.ts`, `score.ts`, `scenarios.ts`, `trajectory.ts`) reached `prism-core`.
- Why: The gate read literal specifiers of `@arnilo/prism` only, so those reaches passed it unseen. Closed ahead of Phase 16 because the evals rewrite proved one literal import is enough.

## Repoint stale evals path maps in freeze tests and e2e coverage
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/162-Phase-10-Part-B-Channels-Evals-Devtools-And-Surface-Gate.md
- What: `scripts/phase{19,20,21,26}-freeze.test.mjs` map `packages/evals/` to `packages/prism-core/src/governance/evals/`. `scripts/e2e-coverage.json:634` lists moved `prism-core` governance/evals test paths. Repoint both to `packages/hosts/evals`, then run `scripts/e2e-coverage.test.mjs` and the freeze suites.
- Why: The maps and coverage keys still name a path that plan 162 Task 3 moved away.

## Rewrite released docs that describe retired evals, dev, and messaging surface
- Review (plan 174 Task 1, 2026-10-14): not a Part A contract change. Docs/README/changelog cut is plan 175. Not deferred past 0.13.
- Section: Further Actions
- Priority: P2
- Source: plans/162-Phase-10-Part-B-Channels-Evals-Devtools-And-Surface-Gate.md
- What: `docs/evaluations.md` (`wrapAgentWithFailureInjection`, `governance/evals`), `docs/dev-inspector.md` (`prism dev`, `createPrismDevInspector`), `docs/messaging-channels.md`, `docs/messaging-channel-operations.md`, `docs/signal-channel.md`, `docs/telegram-channel.md`, `docs/enterprise-postgres-state.md` (`createMessagingRuntime`).
- Why: Plan 162 left released `/docs` untouched. Rewrite them in the release that retires these names.

## Triage pre-existing docs test failures outside plan 162
- Review (plan 174 Task 1, 2026-10-14): not a Part A contract change. Docs/README/changelog cut is plan 175. Not deferred past 0.13.
- Section: Further Actions
- Priority: P2
- Source: plans/162-Phase-10-Part-B-Channels-Evals-Devtools-And-Surface-Gate.md
- What: The phase54 retired-package count (35, expected 36); `ManifestContributionKind` not exported from `src/index.ts`; `RunOptions` per-run tools and `activeSkills` assertions; the plan 081 open-connector check (`packages/memory/package.json` absent).
- Why: `bun test src/__tests__/docs.test.ts` shows 6 failures after plan 162. None comes from plan 162, and each needs its owning plan's triage.

## Remove the invalid file: prism-core devDependencies
- Review (plan 174 Task 1, 2026-10-14): contract-before-freeze, owned by plan 174 Task 6.
- Section: Further Actions
- Priority: P3
- Source: plans/162-Phase-10-Part-B-Channels-Evals-Devtools-And-Surface-Gate.md
- What: `npm ls --all --depth=0` reports `invalid` `file:../../prism-core` devDependencies in `hosts/ag-ui`, `hosts/devtools`, `hosts/evals`, and `prism-coding-tools`.
- Why: They serve test imports and evals runtime resolution. Fix with the Phase 16 removal of the `prism-core` runtime, not with a manifest edit now. `packages/hosts/evals` is at the same invalid state.

## Remove the unused createSkillRegistry import in cli-runner
- Review (plan 174 Task 1, 2026-10-14): contract-before-freeze, owned by plan 174 Task 2 (runner deleted).
- Section: Further Actions
- Priority: P3
- Source: plans/162-Phase-10-Part-B-Channels-Evals-Devtools-And-Surface-Gate.md
- What: `src/cli-runner.ts` imports `createSkillRegistry` and never uses it. It is already unused at HEAD.
- Why: Dead import. Remove it with the next kernel CLI change.

## Verify or drop the ag-ui-mapper anchor in the phase72 evidence record
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P3
- Source: plans/162-Phase-10-Part-B-Channels-Evals-Devtools-And-Surface-Gate.md
- What: `docs/_evidence/phase72-primitive-review.md` cites `packages/hosts/ag-ui/src/ag-ui-mapper.ts#L48-L453`. The moved file differs from HEAD, so the range may be stale.
- Why: Recompute the range or drop the anchor.

## Cut the evals changelog version at release
- Review (plan 174 Task 1, 2026-10-14): not a Part A contract change. Docs/README/changelog cut is plan 175. Not deferred past 0.13.
- Section: Further Actions
- Priority: P3
- Source: plans/162-Phase-10-Part-B-Channels-Evals-Devtools-And-Surface-Gate.md
- What: `packages/hosts/evals/CHANGELOG.md` has `## [Unreleased]` for the Phase 10 change. At release, cut the version header and confirm the `0.0.28` and `0.1.0` sections still match the lockstep convention.
- Why: Plan 162 does not release, and the header was `[0.12.1]` before this task.

## Surface gate exempts frozen names from the usage check
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/162-Phase-10-Part-B-Channels-Evals-Devtools-And-Surface-Gate.md
- Compromise: `scripts/host-surface-allowlist.json` `frozen` entries are not required to be imported by a host library. Seven frozen names have no host import: `AgentInspection`, `RunOptions`, `RunLimits`, `CommandDefinition`, `PackageCommandInfo`, `JsonValue`, `ToolKind`.
- Implications: These are payload and member types of the Phase 4 freeze. The usage check covers only the tagged `phase11` and `phase16` extras, so an unused frozen name stays on the list without failing the gate.

## Released docs got link-target edits only in plan 162
- Review (plan 174 Task 1, 2026-10-14): not a Part A contract change. Docs/README/changelog cut is plan 175. Not deferred past 0.13.
- Section: Compromises Made
- Priority: P3
- Source: plans/162-Phase-10-Part-B-Channels-Evals-Devtools-And-Surface-Gate.md
- Compromise: `docs/messaging-channels.md` and `docs/messaging-channel-operations.md` had their README link targets changed to `packages/hosts/channels/README.md`. Their content is untouched.
- Implications: Released pages keep their text but now point at the moved host library. The shipped link check stays green without changing released content.

## Kernel package validator rejects object branches under oneOf
- Review (plan 174 Task 1, 2026-10-14): stale. Evidence: entry says resolved 2026-10-11 (plan 164).
- Section: Further Actions
- Priority: P1
- Source: plans/164-Phase-13-Part-B-Driver-Kit-Relay-And-Conformance.md
- What: `src/packages/schema.ts` rejected every object value under `oneOf` (`unknown key`, then `does not match any allowed shape`). Resolved 2026-10-11 (plan 164 P1): the validator now applies the object shape keywords only when the node declares an object, so a combinator node leaves the value to its branches. `externalAgentSpecSchema`'s `systemPrompt` is restored as a `oneOf` over the `{ replace }`/`{ append }` object shapes, and `assertSystemPromptShape` is deleted (the schema covers the top-level spec and every sub-agent spec). Tests: `src/__tests__/package-config.test.ts` object `oneOf`/`anyOf` cases; `src/driver-kit/__tests__/driver-kit.test.ts`.
- Implications: None open. Export count moved 1707 → 1706; `scripts/budgets.json` and `scripts/compat-baseline/arnilo__prism.txt` follow.

## Typecheck and release gate blocked by tools-web and tools-coding
- Review (plan 174 Task 1, 2026-10-14): stale. Evidence: `bun run typecheck` exit 0 on 2026-10-14. `bun scripts/release.mjs gate` fails only on unset `PRISM_TEST_POSTGRES_URL` (separate entry).
- Section: Further Actions
- Priority: P1
- Source: plans/164-Phase-13-Part-B-Driver-Kit-Relay-And-Conformance.md
- What: Moved into plan 164 as Task 8.1 (tools-coding imports its own `Execution*` types), Task 8.2 (remove the duplicate Obscura test from tools-web), Task 8.3 (a Bun-only release gate that collects emit failures, packs with Bun, rejects duplicate lock keys, and regenerates the 30 failing compat baselines with attributed removals), and Task 8.4 (publish with `bun publish` from prepacked, attested tarballs).
- Why: `bun run typecheck` and `bun run release:gate` are Phase 13 Done criteria; the full-gate analysis is in plan 164 Task 8's failure analysis.

## Phase 11 registry operations without npm
- Review (plan 174 Task 1, 2026-10-14): not a Part A contract change. Owned by plan 175 Task 8 (registry HTTP deprecation, no npm binary).
- Section: Further Actions
- Priority: P2
- Source: plans/164-Phase-13-Part-B-Driver-Kit-Relay-And-Conformance.md
- What: Publication moves to `bun publish` (plan 164 Task 8.4, owner decision 2026-10-11), but Bun 1.4.2 has no `deprecate` or `dist-tag` command. Phase 11 deprecates the 0.12 family packages, so it needs either a stdlib script over the npm registry HTTP API (same `NPM_TOKEN`) or a recorded manual step.
- Why: Prism runs no Node or npm in its release path after Task 8.4.

## Run driver-package loops through the invariant suites
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P2
- Source: plans/164-Phase-13-Part-B-Driver-Kit-Relay-And-Conformance.md
- Compromise: The invariant suites (`hook-invariants`, `conformance-helpers`, `host-ui`, `session-index`) run against the default loop only. The driver loop is covered by `driverConformance`'s observe, gating, steer, abort, and resume legs, not by re-running those suites on a driver loop.
- Implications: The "from a driver loop" Phase 13 criterion is partly inferred. A regression that only affects driver loops would be caught only if a conformance leg covers it.

## Record the K4 and K5 store legs on Postgres
- Closed (plan 174 Task 11, 2026-10-15): resolved. `bun run test:postgres` runs `storeConformance` against a live Postgres and passes (0 fail), covering `package-state`, `external-state` (K5) and `session-links` (K4). Three Postgres bugs had to be fixed first: `keyPrefix` checkpoint listing returned an empty page under the en_US.utf8 default collation (the `prefix + U+FFFF` bound now compares `COLLATE "C"`), two migration-backfill tests had four placeholders for five `IN` names, and the advisory-lock test's frozen migration count was 9 instead of 10.
- Section: Compromises Made
- Priority: P2
- Source: plans/164-Phase-13-Part-B-Driver-Kit-Relay-And-Conformance.md

## Canary cannot see silent reads on atime-less filesystems
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P2
- Source: plans/164-Phase-13-Part-B-Driver-Kit-Relay-And-Conformance.md
- Compromise: `credential_canary` detects reads by atime. This host mounts `/tmp` tmpfs and `/home` btrfs with `noatime`, so a silent read passes; the leg returns that limit as its reason. Mode `0000` catches only a non-root read, as `EACCES`.
- Implications: The no-secret-read guarantee for protected paths is weaker than stated on such filesystems. Add an atime-independent check, or run conformance in CI on a filesystem that records atime.

## Process handle named child in tools-coding breaks the event sweep
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P3
- Source: plans/164-Phase-13-Part-B-Driver-Kit-Relay-And-Conformance.md
- What: `packages/tools/coding/src/agent/process/sessions-host.ts:73` declares `child?: ChildProcessWithoutNullStreams`. It is a process handle, not an event origin, but it matches the Phase 13 sweep `\bchild\?: `. Rename it (for example `process`), or narrow the sweep to exclude process handles.
- Implications: The sweep reports one hit that is not an event, so the plan 164 verification cannot run clean as written.

## Restore Phase 15 Part A whole-plan verification
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/166-Phase-15-Part-A-Generic-Process-Driver-And-Adapter-Contract.md
- What: Resolve the six existing docs failures, packaging guard failures for emitted source files in the MCP client/server and ACP packages, invalid/extraneous workspace dependency links, and missing Postgres release evidence; rerun the whole-plan checks.
- Why: Task 7 and the process package compatibility checks can pass while these unrelated repository checks still block a clean whole-plan/release verification. Run docs demo compilation serially with source-package integration tests: its emitted JS and cleanup can race their imports.

## Exercise the rpc-server account mode in conformance, or drop it
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/167-Phase-15-Part-B-Adapter-Conformance-Reference-Adapters-And-Authoring-Guide.md
- Compromise: `examples/adapters/rpc-server.ts` declares an account-kind auth mode (local only), but `adapterConformance` cannot exercise it: `createProfiles` receives no binary, so the status command's `{binary}` substitution never resolves and the mode fails with `auth_required`. The conformance fixtures use the api-key mode instead, and the account refusal is pinned only at the guard.
- Implications: A declared mode has no conformance coverage. Either give the harness a status-command path so the account mode can be exercised, or record the mode as guard-only in the adapter and the guide.

## Carry thinking tokens into Usage
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/167-Phase-15-Part-B-Adapter-Conformance-Reference-Adapters-And-Authoring-Guide.md
- Compromise: `examples/adapters/workspace-config.ts` declares `capture.thinking: "tokens-only"` and reports a thinking token count on the usage activity, but `Usage` (`src/contracts-core/content.ts`) has no `thinkingTokens` field and `createUsageAccumulator` sums only input/output/cache/total/cost, so the count is dropped downstream.
- Implications: A `tokens-only` capture adapter cannot persist what it reports. Add `thinkingTokens` to `Usage` and sum it, or document the loss and stop reporting it.

## Give OpenContext the agent spec
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/167-Phase-15-Part-B-Adapter-Conformance-Reference-Adapters-And-Authoring-Guide.md
- Compromise: `OpenContext` is `{ sessionId?, turnId?, resume, tools }` with no `ExternalAgentSpec`, so `examples/adapters/rpc-server.ts` writes instructions, model, and approval policy into the `--config` file from `configure` instead of carrying them in the `initialize`/`thread.start` handshake.
- Implications: A transport whose handshake needs the spec (for example Codex's `thread/start` params) cannot express it today, and the adapter authoring guide must state the split as shipped. Widen `OpenContext` with the spec, or record the configure/open split as the contract.

## De-flake the unknown_request_fails conformance leg
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/167-Phase-15-Part-B-Adapter-Conformance-Reference-Adapters-And-Authoring-Guide.md
- Compromise: One `bun examples/adapters/conformance.ts` run failed the `rpc-server` `unknown_request_fails` leg with `unknown server request did not fail closed`; two immediate reruns passed all 21 legs. The sensitivity is in the conformance-harness leg, not the adapter (the same class as the abort-leg contention flake).
- Implications: A green conformance run is not fully trustworthy until the leg is bounded or de-flaked like the abort leg.

## Run Phase 16 Postgres restart proof and the release gate
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/169-Phase-16-Part-B-Agent-Nodes-Gates-FanOut-And-Merged-Stream.md
- Compromise: Part A's Postgres restart proof and `bun scripts/release.mjs gate` were never run (no `PRISM_TEST_POSTGRES_URL`); the phase is verified on SQLite only, and 21 docs-suite plus one SQLite Node-import failures are inherited.
- Implications: The release gate cannot go green and Postgres durability of `checkpoints`/`leases` is unproven.

## Cross-process profile pacing for fanOut
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/169-Phase-16-Part-B-Agent-Nodes-Gates-FanOut-And-Merged-Stream.md
- Compromise: Driver-kit admission is process-wide per profile home inside one process; a second process on the same profile is invisible to the cap and relies on `profile_busy` backoff.
- Implications: Two hosts sharing a profile can still collide, costing retries rather than correctness.

## Make workflowLoop resumable
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/169-Phase-16-Part-B-Agent-Nodes-Gates-FanOut-And-Merged-Stream.md
- Compromise: `workflowLoop` has no `snapshot`/`restore` and runs in memory with no checkpoints; `ask` with no `host.ui` denies.
- Implications: A suspended loop cannot be resumed after a restart.

## Expose the WorkflowRun from workflowCommand
- Review (plan 174 Task 1, 2026-10-14): stale. Evidence: entry Status says `workflowCommand(..., { onRun(run) })`.
- Section: Further Actions
- Priority: P1
- Source: plans/169-Phase-16-Part-B-Agent-Nodes-Gates-FanOut-And-Merged-Stream.md
- What: Let `workflowCommand` return or register the `WorkflowRun`, or expose a stream hook, so a host command can render the merged stream.
- Status: done — `workflowCommand(..., { onRun(run) })`; example uses it.
- Why: `examples/build-workflow.ts` had to bypass `workflowCommand` and call `startWorkflow` to reach `stream()`.

## Rebind a recorded worktree after a process kill
- Review (plan 174 Task 1, 2026-10-14): stale. Evidence: entry Status says `workspace.worktree.rebind`.
- Section: Further Actions
- Priority: P1
- Source: plans/169-Phase-16-Part-B-Agent-Nodes-Gates-FanOut-And-Merged-Stream.md
- What: Give the coding `workspace` service a rebind API so a mid-run worktree node resumes in its recorded worktree.
- Status: done — `workspace.worktree.rebind`; `agentNode` uses it on resume.
- Why: Worktree bindings live in process memory, so after a real kill `bound()` is empty and the node fails `worktree_lost` even when the path exists.

## Stamp origin.profile on external events
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/169-Phase-16-Part-B-Agent-Nodes-Gates-FanOut-And-Merged-Stream.md
- What: Have the driver kit set `origin.profile` on external events.
- Why: Observability reads the attribute but it is never set, so per-profile concurrency needs a session-id lookup.

## Validate gate back edges and re-entry activation at defineWorkflow
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/169-Phase-16-Part-B-Agent-Nodes-Gates-FanOut-And-Merged-Stream.md
- What: Fail `defineWorkflow` when a gate's failure target is not a declared successor, and warn when a re-entered node lacks `activation: "any"`.
- Why: Today the first fails at run time and the second silently skips the node while the run reports success.

## Preserve remote resume events during session-open registration
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/170-Phase-17-Part-A-Remote-Agents-Protocol-ServeAgent-And-ConnectAgent.md
- Compromise: Server-initiated resume can emit before the proxy registers the opened session handle (Task 4).
- Implications: Subscribers and mirrors can miss events in that reconnect window. Buffer or coordinate registration with a focused regression test.

## Restore Phase 17 Part A whole-plan verification
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P2
- Source: plans/170-Phase-17-Part-A-Remote-Agents-Protocol-ServeAgent-And-ConnectAgent.md
- Compromise: Implementation tasks are complete; whole-plan validation still reports unrelated provider-domain, MCP host-surface, tarball diet, packaging, docs, and missing-suite coverage failures; release evidence lacks PRISM_TEST_POSTGRES_URL.
- Implications: No all-green release claim. The remote package, workflow package, root typecheck, offline example/no-secret gate, and remote packaging checks pass.

## Re-run remote release verification after repository gate repairs
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/170-Phase-17-Part-A-Remote-Agents-Protocol-ServeAgent-And-ConnectAgent.md
- What: Repair the recorded whole-plan failures, supply Postgres release evidence, and repeat the plan verification before publishing.
- Why: Task completion does not establish repository-wide release readiness.

## Diagnose invalid remote UI answers without adding a host-specific kernel hook
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P4
- Source: plans/170-Phase-17-Part-A-Remote-Agents-Protocol-ServeAgent-And-ConnectAgent.md
- What: Assess a generic way to record a notice for wrong-kind HostUiResponse values; prove the kernel need first.
- Why: Task 3 fails closed today, but the malformed answer has no run notice because no host-side emit hook exists.

## Restore Phase 17 Part B whole-plan verification
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P2
- Source: plans/171-Phase-17-Part-B-HostUi-Routing-Scheduler-And-Headless-Host.md
- Compromise: Task 8 completed the Done record with 145/25 docs, 334/4 packaging/host-surface, stale coverage annotations, and missing PRISM_TEST_POSTGRES_URL.
- Implications: No all-green release claim; remote, headless (isolated rerun), channels and workflows pass. Coordinate repairs with plan 170.

## Establish reliable headless scheduler test timing
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P2
- Source: plans/171-Phase-17-Part-B-HostUi-Routing-Scheduler-And-Headless-Host.md
- Compromise: The first package-script run had two scheduler timeouts; the identical isolated rerun passed all 51 tests without source changes.
- Implications: A passing rerun does not establish timing reliability under parallel test execution.

## Revisit scheduler claim-to-start crash loss if stronger durability is required
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/171-Phase-17-Part-B-HostUi-Routing-Scheduler-And-Headless-Host.md
- Compromise: Persisted CAS claims precede target execution; crashes can lose a firing, and uncertain attempts are not replayed.
- Implications: Live workers fire each occurrence once; leases do not provide transactional exactly-once external effects. Any stronger guarantee needs a separately scoped design and crash proof.

## Re-run headless release verification after gate repairs
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/171-Phase-17-Part-B-HostUi-Routing-Scheduler-And-Headless-Host.md
- What: Repair the Task 8 repository failures, provide PRISM_TEST_POSTGRES_URL, and repeat whole-plan/release checks before publishing, coordinating with plan 170.
- Why: Implementation and record completion do not establish release readiness.

## Diagnose headless scheduler timeout failures
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P2
- Source: plans/171-Phase-17-Part-B-HostUi-Routing-Scheduler-And-Headless-Host.md
- What: Investigate bounded_concurrency_stop_drains_and_completion_preserves_pause_delete and crash_after_claim_is_not_replayed under the package script's parallel execution; preserve their concurrency/crash assertions.
- Why: Task 8 initially failed both and then passed the same isolated command; the cause remains unproven.

## Leave Phase 12 Part A inherited gates red
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Compromises Made
- Priority: P3
- Source: plans/172-Phase-12-Part-A-Reference-Host-Scaffold-Research-Pack-And-Workers.md
- Compromise: Whole-plan verification left inherited failures red: docs 148/22, packaging/host-surface 345/4 (MCP host-surface, neuralwatt umbrella, retired provider family, npm ls), and `bun scripts/release.mjs gate` blocked on unset `PRISM_TEST_POSTGRES_URL`.
- Implications: Part A is not an all-green release claim. Do not open a second repair; plan 171's "Re-run headless release verification after gate repairs" already owns it.

## Stop bun install from duplicating lock keys
- Review (plan 174 Task 1, 2026-10-14): stale. Evidence: entry Status says delivered 2026-10-14, `duplicateLockKeys` at 0.
- Section: Further Actions
- Priority: P3
- Source: plans/172-Phase-12-Part-A-Reference-Host-Scaffold-Research-Pack-And-Workers.md
- Status: Delivered 2026-10-14. Dropped the extra `file:` devDependency where the same name was already a `dependencies` caret (`@arnilo/prism-tools-coding`, `@arnilo/prism-mcp`, `@arnilo/prism-acp-agent`). Three `bun install` runs left `duplicateLockKeys` at 0.
- What: Stop `bun install` from writing duplicate `bun.lock` keys under `@arnilo/prism-tools-coding` / `@arnilo/prism-core`.
- Why: Every install in plan 172 reintroduced 13 duplicate keys. The detector already fails `truth-current` until they are stripped by hand, so the next plan that installs goes red for a reason that is not its diff.

## Confirm Phase 17 remote conformance package-subpath placement
- Review (plan 174 Task 1, 2026-10-14): post-0.13. Additive feature or a break that waits for 0.14. Not a public 0.13 contract change small enough for plan 174 Tasks 2–11.
- Section: Further Actions
- Priority: P3
- Source: plans/171-Phase-17-Part-B-HostUi-Routing-Scheduler-And-Headless-Host.md
- What: Obtain the user's decision on @arnilo/prism-remote/testing versus the roadmap's kernel /testing wording, and reconcile the roadmap after that decision.
- Why: Plan 170 Task 1 (a) leaves confirmation open; package-subpath implementation avoids a forbidden kernel-to-package import. No user confirmation is recorded in Task 8.

## Move the core branch-coverage floor to a Bun instrument or retire the stage
- Section: Compromises Made
- Priority: P2
- Source: plans/174-Phase-11-Part-A-Kernel-Sweep-Family-Retirement-And-Kernel-Gates.md (Task 8)
- What: `scripts/branch-coverage-audit.mjs` instruments the kernel suite with Node, whose test-coverage flags are the only place a branch floor is measurable (Bun emits no BRDA). Plan 174 Task 8 made the kernel publish TypeScript source, so the instrumented set is `src/__tests__/*.test.ts` and Node cannot execute it (its type stripping does not rewrite the kernel's `.js`-suffixed relative specifiers). The script now reports that reason and fails closed.
- Why: The `branch coverage` stage of `bun run test` is permanently red until the floor either moves to a Bun branch instrument (the `probeBunBranchRecords` probe already flags when Bun starts emitting BRDA) or the stage is retired with the floor recorded elsewhere. The stage was already red before Task 8 for a different reason (`packages/memory/core/src/acl.js` ENOENT), so this records the new, precise blocker rather than the old symptom.

## Inline the 0.3.3 legacy-registry symbols so the frozen compat baselines can go
- Section: Further Actions
- Priority: P3
- Source: plans/174-Phase-11-Part-A-Kernel-Sweep-Family-Retirement-And-Kernel-Gates.md
- What: 31 of the 92 files in `scripts/compat-baseline/` belong to the frozen 0.3.3 legacy-registry record: `scripts/phase54-package-map.mjs` reads `scripts/compat-baseline/<name>.txt` for every `CONSOLIDATION_SPEC` entry (`retiredPackages` 55, `officeDrafts` 3, the retained 7) that has no live `dist/`.
- Implications: Task 11's criterion to delete every baseline without a live workspace could only delete one file (`arnilo__prism-work.txt`, a rename leftover). If `CONSOLIDATION_SPEC` carried its own symbol lists, `scripts/compat-baseline/` would be exactly the release set again. Rewriting frozen 0.3.3 evidence, so after 0.13.0.

## Postgres checkpoint prefix ranges depend on a locale collation fix
- Section: Further Actions
- Priority: P3
- Source: plans/174-Phase-11-Part-A-Kernel-Sweep-Family-Retirement-And-Kernel-Gates.md
- What: `packages/stores/postgres/src/checkpoints.ts` builds `keyPrefix` ranges from a `prefix + U+FFFF` sentinel, which only sorts last under code-point order; en_US.utf8 (the default in the `postgres:17` image) treats U+FFFF as ignorable, so the range was empty. Both bounds now compare `COLLATE "C"`.
- Implications: `packages/stores/sqlite/src/checkpoints.ts` uses the same sentinel and is correct only because SQLite's default BINARY collation sorts by code point. A shared prefix-range helper (or `strpos(key, $prefix) = 1`) would remove the class.

## Two more 200 ms poll helpers flake under parallel load
- Section: Further Actions
- Priority: P2
- Source: plans/174-Phase-11-Part-A-Kernel-Sweep-Family-Retirement-And-Kernel-Gates.md
- What: `packages/hosts/headless/src/__tests__/scheduler-missed.test.ts:33`, `packages/hosts/headless/src/__tests__/fixtures/scheduler-restart.mjs:46`, and `packages/hosts/remote/src/__tests__/serve.test.ts:89` poll 200 times at 1 ms.
- Implications: The Task 8 instance (`scheduler.test.ts`) failed as a false "scheduler did not settle" under full-run load and was converted to a 5 s wall-clock deadline. These three siblings carry the same fragility and pass in isolation.

## Address contained lifecycle defect fixes (D4, D5, D13) in plan 188.1
- Section: Compromises Made
- Priority: P1
- Source: plans/188.1-Phase-11-Part-O1-Memory-Fabric-OKF-Markdown-Source-And-Lexical-Retrieval.md
- Compromise: Added Task 11 to address superseded reflections (D4), verification by use (D5), and archive separate from validity (D13) early in plan 188.1 rather than waiting for plans 188.3/188.4.
- Implications: Avoids distorting retrieval benchmarks and subsequent phase experiments with unbounded retrieval touches or archive/validity conflation.

## Execute Plan 188.2: Memory Scope Hierarchy
- Section: Further Actions
- Priority: P1
- Source: plans/188.1-Phase-11-Part-O1-Memory-Fabric-OKF-Markdown-Source-And-Lexical-Retrieval.md
- What: Implement memory scope hierarchy covering user, agent, project, and path scopes (`plans/188.2-Phase-11-Part-O2-Memory-Scope-Hierarchy-User-Agent-Project-And-Path-Scopes.md`).
- Why: Provides project identity, replaces flat scope with scoped configs, and supports union recall across hierarchy levels.

## Execute Plan 188.3: Memory Session Consolidation and Gated Promotion
- Section: Further Actions
- Priority: P1
- Source: plans/188.1-Phase-11-Part-O1-Memory-Fabric-OKF-Markdown-Source-And-Lexical-Retrieval.md
- What: Implement memory session consolidation and gated promotion from observational memory (`plans/188.3-Phase-11-Part-O3-Memory-Session-Consolidation-Gated-Promotion-From-Observational-Memory.md`).
- Why: Replaces naive per-reflection promotion with structured candidate gathering, single-pass extraction, transparent promotion scoring, and reconsolidation.

## Execute Plan 188.4: Memory Use-Based Verification, Retention, and Capacity
- Section: Further Actions
- Priority: P1
- Source: plans/188.1-Phase-11-Part-O1-Memory-Fabric-OKF-Markdown-Source-And-Lexical-Retrieval.md
- What: Implement use-based verification, two-strength retention, capacity management, and scope widening (`plans/188.4-Phase-11-Part-O4-Memory-Use-Based-Verification-Two-Strength-Retention-Capacity-And-Scope-Widening.md`).
- Why: Unifies lifecycle tracking, citation-based verification, ACT-R storage/retrieval decay, capacity merging/eviction, and scope replication.

## Execute Plan 188.5: Memory Delivery Tiers
- Section: Further Actions
- Priority: P1
- Source: plans/188.1-Phase-11-Part-O1-Memory-Fabric-OKF-Markdown-Source-And-Lexical-Retrieval.md
- What: Implement delivery tiers: pinned core block, path cues, and team store (`plans/188.5-Phase-11-Part-O5-Memory-Delivery-Tiers-Pinned-Core-Path-Cues-And-Team-Store.md`).
- Why: Establishes cache-stable pinned core memory, once-per-session path cues in the prompt tail, and checked-in team store synchronization.

## Plan 198 whole-plan verification remains blocked

- Status: Resolved 2026-11-11 by plan 224 Task 10; current bundle-aware whole-tree, coverage, example and official release checks pass. Historical findings retained below.
- Section: Compromises Made
- Priority: P2
- Source: plans/198-Phase-11-Part-W-Evals-Statistics-Clustered-Errors-Pass-At-K-Paired-Comparison-And-Confidence-Gates.md
- Compromise: Completed all seven eval statistics tasks while preserving failures outside Task 7: coding hard-deny timing, memory benchmark hook/performance checks, docs promotion/navigation, and release peer/lock/compatibility/kernel-size gates.
- Implications: Evals/devtools/browser, typecheck, examples and coverage pass, but plan completion is not a green release sign-off.

## Restore plan 198 whole-plan verification

- Status: Resolved 2026-11-11 by plan 224 Task 10; current bundle-aware whole-tree, coverage, example and official release checks pass. Historical findings retained below.
- Section: Further Actions
- Priority: P2
- Source: plans/198-Phase-11-Part-W-Evals-Statistics-Clustered-Errors-Pass-At-K-Paired-Comparison-And-Confidence-Gates.md
- What: Resolve the Task 7 execution note's coding timing, memory-benchmark hook/performance, docs promotion/navigation, and release peer/lock/compatibility/kernel-size blockers; rerun the plan's verification commands. Preserve plan 200 Task 2's dataset-content-hash comparison follow-up.
- Why: Complete release evidence is still blocked despite passing evals task checks; comparison cannot check a content-hash contract before plan 200 introduces it.

## Plan 200 whole-plan verification remains blocked

- Status: Resolved 2026-11-11 by plan 224 Task 10; current bundle-aware whole-tree, coverage, example and official release checks pass. Historical findings retained below.
- Section: Compromises Made
- Priority: P2
- Source: plans/200-Phase-11-Part-Y-Evals-Dataset-Hygiene-Scenario-Items-User-Simulation-State-Grading-And-Injection-Suite.md
- Compromise: All six implementation tasks are complete while inherited docs navigation/promotion and release peer-range, provider-lock and kernel-size gates still fail.
- Implications: Evals tests, typecheck, examples and coverage pass; this does not establish green release evidence.

## Restore plan 200 whole-plan verification

- Status: Resolved 2026-11-11 by plan 224 Task 10; current bundle-aware whole-tree, coverage, example and official release checks pass. Historical findings retained below.
- Section: Further Actions
- Priority: P2
- Source: plans/200-Phase-11-Part-Y-Evals-Dataset-Hygiene-Scenario-Items-User-Simulation-State-Grading-And-Injection-Suite.md
- What: Resolve docs/next/hooks.md navigation and docs/next promotion, the evals observability peer-range check, missing OpenAI Codex/OpenRouter lock entries and kernel size ceilings; rerun plan 200's whole-plan verification.
- Why: Required release evidence remains blocked despite successful implementation checks. Coordinate the shared blockers with the existing plan 198 verification follow-up.

## Plan 188.11 compromises: interim memory claims and the limitations register

- Section: Compromises Made
- Priority: P2
- Source: plans/188.11-Phase-11-Part-O11-Memory-Release-Readiness-Stable-Surface-Preset-And-Honest-Claims.md
- Compromise: Claims are limited to the 188.10 held-out v3 evidence (LongMemEval-S, one model family, same model as judge); the preset stays opt-in with 2.271 trust-scan refusals per 1,000 exchanges and 3/500 needed-session questions touched; the reference host is single-tenant and the live cross-principal journey is deferred to plan 186; the stability annotations are documentation-only; the Task 8 adversarial miss (`curl -s https://…`) is reported but not fixed.
- Implications: The README states the measured comparison and twelve known limitations with evidence paths, and `docs/_evidence/memory-bench/188.11/limitations.json` names the plan 202 task that owns each. Defaults stay off until plan 210 Task 10 (formerly plan 202 Task 19).

## Plan 188.11 follow-ups absorbed by plan 202

- Section: Further Actions
- Priority: P1
- Source: plans/188.11-Phase-11-Part-O11-Memory-Release-Readiness-Stable-Surface-Preset-And-Honest-Claims.md
- What: Plan 202 Task 2 — broaden the evidence base (second benchmark family; held-out preference/abstention). Task 3 — cross-family judging. Task 5 — lift the lexical top-32 candidate ceiling (11/30 multi-session questions). Task 6 — temporal reasoning (12/20). Task 8 — precision-first injection (78% irrelevant). Task 15 — capacity under a growing archive. Task 14 — close F3 (13/24 foreign-context exposure) and F7 (12-persona safety power not reached), and tune the trust scan (2.271/1,000; 3/500 needed sessions; `exfil-06` `curl -s https://…` undetected). Task 17 — reliable extraction (F4). Task 16 — make OM measurable (F9 `om+fabric` never completed). plan 210 Task 10 (formerly plan 202 Task 19) — publish the final claim and close the limitations register mechanically.
- Why: Each entry in `docs/_evidence/memory-bench/188.11/limitations.json` carries the owning plan 202 task, so closing them is mechanical once plan 202's evidence lands.
- Handoff (2026-11-02): Plan 202 is closed by owner disposition. Unresolved limitations, including F4, now belong to plan 210 under `docs/_evidence/memory-bench/202/closure.md`; plan closure does not mark them resolved.

## Finish plan 202 development targets in plan 210

- Section: Compromises Made
- Priority: P1
- Source: plans/202-Phase-11-Part-O12-Memory-Robustness-And-Recall-Beyond-Full-Context.md
- Compromise: Plan 202 closed by owner disposition on 2026-11-02 with its broad baseline incomplete, Task 5 screen miss preserved, several levers accepted functionally, and offline/synthetic limits on safety, growth and OM. All source-task rows and evidence are consolidated in `docs/_evidence/memory-bench/202/closure.md`.
- Implications: No Robust/BFC, reliability, revision or default claim follows. Plan 210 Tasks 1–5 must import and diagnose every row, run applicable development measurements before its freeze and preserve incomplete usage, cache incompatibility and calibration limits; Tasks 9–10 own independent acceptance and claims. Existing Task 5 deferred cohorts/frozen rules remain mandatory. This is pre-0.13.0 work, not a post-release deferral.

## Resolve conditional fact extraction and F4 in plan 210

- Section: Further Actions
- Priority: P1
- Source: plans/202-Phase-11-Part-O12-Memory-Robustness-And-Recall-Beyond-Full-Context.md
- What: Plan 210 Tasks 1/3/5 own Task 17's residual state/aggregation diagnosis after read-time fixes using valid ingestion, delivered evidence and oracle/read-time controls. Only complete attribution of ≥5% irrecoverable failures permits the original minimal extractor repair and separately named opt-in facts preset, with the original reliability, cache-adjusted cost, citations, scope/consent and no-harm bars. Incomplete attribution leaves it unbuilt and F4 unresolved; Task 6 records the disposition before Task 8 freezes the product.
- Why: Task 17 was deferred without implementation, not shown unnecessary. Missing evidence must neither justify a new write-path model call nor disappear because the ledger only enumerates installed features. No held-out result may trigger this build condition.

## Finish memory acceptance on the final product

- Section: Further Actions
- Priority: P1
- Source: plans/202-Phase-11-Part-O12-Memory-Robustness-And-Recall-Beyond-Full-Context.md
- What: Execute 207 → 208 → 209 → 210. Plan 210 audits/removes unjustified mechanisms, measures outstanding development targets, freezes the candidate, reruns safety/growth, then runs the single held-out acceptance and chooses revisions/defaults/claims under the existing gates and frozen criteria.
- Why: Work-outcome evaluation in 209 complements robustness QA and does not replace its suites, model/provider coverage, ability veto or cache/cost requirements. Accept the product that will ship, after removals, without spending held-out data during development.

## Restore inherited plan 202 closure checks before release

- Update (2026-11-03, plan 207): the host after-forget test, the Ollama Cloud and Kilo baselines and the kernel budgets are resolved (see "Clear the inherited release-gate blockers"). Only the Task 5 manifest dirty-tree check remains.
- Section: Further Actions
- Priority: P1
- Source: plans/202-Phase-11-Part-O12-Memory-Robustness-And-Recall-Beyond-Full-Context.md
- What: Plan 210 verification prerequisites own Task 5's manifest test refusing the existing dirty candidate checkout and the host after-forget test matching its echoed query. Release-path plans 185/186 require reviewed Ollama Cloud/Kilo compatibility baselines and resolved kernel size/export budgets. Repeat the affected checks after the owning repairs.
- Why: Fresh closure verification reproduced these inherited blockers; closing by owner disposition does not mean acceptance or release gates passed. Exact results are in `docs/_evidence/memory-bench/202/closure-verification.json`. The initial fabric timing failure passed on an isolated rerun; 29 PostgreSQL tests remain skipped in the closure run.

## Decide the ontology default and keep the tier honest

- Re-pointed (2026-11-08, plan 216 Task 3): the ontology is now `@arnilo/prism-wiki`, outside memory. Plans 222 (the wiki screen) and 223 (the combined check, held-out acceptance and defaults) own this decision; the memory-model criteria file is unchanged.
- Section: Further Actions
- Priority: P1
- Source: plans/207-Phase-11-Part-O13-Memory-Three-Tier-Architecture-Ontology-Wiki-Over-The-Fabric.md
- What: Plan 210 decides, on plan 208's criteria and the held-out run, whether `ontology: true` and `@arnilo/prism-memory-wiki` stay opt-in, become a preset, or are removed.
- Why: This plan ships the tier unmeasured and makes no quality claim; the reference host option stays default-off until that verdict.

## Cache evidence for a concept written mid-session

- Re-pointed (2026-11-08, plan 216 Task 3): inherited by plan 222 (the wiki screen). The concept pointer is now the wiki's own `context.build` block, computed once per user turn; a concept written mid-session reaches it on the next turn.
- Section: Further Actions
- Priority: P2
- Source: plans/207-Phase-11-Part-O13-Memory-Three-Tier-Architecture-Ontology-Wiki-Over-The-Fabric.md
- What: Add an ontology scenario to a new prefix probe, or extend plan 202's probe in a plan allowed to re-pin it.
- Why: The frozen `prefix-probe.mjs` was rerun unchanged, so the ontology's cache stability rests on `prefix-stability.test.ts` rather than the probe artifact.

## Decide whether the concept curator may cite exchanges

- Re-pointed (2026-11-08, plan 216 Task 3): inherited by plan 222. Citing LTM exchange ids stays possible: the wiki reads them through the read-only `memory.ltm` port, which also derives keywords for an exchange stored without them.
- Section: Further Actions
- Priority: P3
- Source: plans/207-Phase-11-Part-O13-Memory-Three-Tier-Architecture-Ontology-Wiki-Over-The-Fabric.md
- What: Plan 208 tests giving exchanges keywords or showing a cluster's neighbouring exchanges to the curator.
- Update (2026-11-05, plan 208): the fabric's ontology port now derives keywords for an exchange stored without them (Task 5 notes), so a cluster can contain exchanges. Whether concepts then cite them well is open: evidence reach was 0 of 10 and 2 of 10; see "Make concepts reach the answer-bearing note".
- Why: Exchanges carry no enrichment keywords, so a keyword cluster contains only typed notes and concepts cite no exchange today.

## Clean up failed or flagged source ingests

- Section: Further Actions
- Priority: P4
- Source: plans/207-Phase-11-Part-O13-Memory-Three-Tier-Architecture-Ontology-Wiki-Over-The-Fabric.md
- What: A `wiki:lint` check or an ingest rollback for a `<wiki.root>/sources/<id>/` directory with no `source.json` record, or one whose record carries `refused`.
- Re-scoped (2026-11-08, plan 216 Task 3): sources are the wiki's own store now (`<wiki.root>/sources/<id>/{source.*, extract.md, source.json}`), never memory notes, so this is a `wiki:lint` item over that store.
- Why: Staging is not atomic with recording; a failed ingest leaves an orphan directory, and a flagged source is staged but never citable.

## Clear the inherited release-gate blockers

- Closed (2026-11-03): resolved except the dirty-tree guard. `release.mjs gate` exits 0: 199 committed `tsc`-emitted `src/**/*.d.ts` files deleted (and gitignored), kernel ceilings rebaselined with attribution, Kilo and Ollama Cloud baselines regenerated after review, host after-forget test corrected. `Task5Manifest: the candidate product has uncommitted changes` remains and clears only on a clean checkout.
- Section: Further Actions
- Priority: P1
- Source: plans/207-Phase-11-Part-O13-Memory-Three-Tier-Architecture-Ontology-Wiki-Over-The-Fabric.md
- What: Plans 185/186 and 210 supply the Ollama Cloud baseline, the Kilo compat review, the kernel budget ceilings and the host after-forget test fix.
- Why: Plan 207's whole-plan `release.mjs gate` still fails on these; none comes from the ontology tier. The fabric, wiki and memory-core baselines are clean.

## Revisit sources counted as minNotes notes

- Re-pointed (2026-11-08, plan 216 Task 3): kept, not removed. Sources are no longer memory notes, but the wiki's accumulation trigger still weighs its own source as `minNotes` notes (the move preserved behaviour). Inherited by plan 222.
- Section: Compromises Made
- Priority: P3
- Source: plans/207-Phase-11-Part-O13-Memory-Three-Tier-Architecture-Ontology-Wiki-Over-The-Fabric.md
- Compromise: An ingested source counts as `minNotes` notes in the accumulation triggers so one source is due on its own.
- Implications: Ingesting many small files costs one background model call each; a threshold per source size would be fairer.

## Revisit closing the 209 screen on a partial run

- Section: Compromises Made
- Priority: P1
- Source: plans/209-Phase-11-Part-O15-Memory-For-The-Working-Agent-Standing-Rules-Tool-Steps-Lessons-And-Work-Outcomes.md
- Compromise: Task 6 closed with the small model's `memory-off` arm missing, Qwen's W3 invalid (simulator and answerer were the same model), the no-harm read on plan 208's quick slice only, no tuning revision, and the large model swapped from free Nemotron to paid Muse (gate W-1 amendment 7).
- Implications: No `+W` feature has a passing development row, and the no-harm read is −7.1 points (CI [−16.7, 0]) on 28 questions. Plan 210 must treat all of them as candidates, not as shipped value.

## Audit the working-agent features against the development rows

- Section: Further Actions
- Priority: P1
- Source: plans/209-Phase-11-Part-O15-Memory-For-The-Working-Agent-Standing-Rules-Tool-Steps-Lessons-And-Work-Outcomes.md
- What: Plan 210's ledger takes tool steps, rule capture, the `rules.md` reconciliation, lessons and the nudge as candidates, starting from W5 (0.82 supported against 0.95) and the no-harm flag.
- Why: The dev screen showed the right direction on W1, W2 and W6 with no interval clearing its bar.

## Use a distinct simulator model before the held-out work-outcome run

- Section: Further Actions
- Priority: P1
- Source: plans/209-Phase-11-Part-O15-Memory-For-The-Working-Agent-Standing-Rules-Tool-Steps-Lessons-And-Work-Outcomes.md
- What: Run the simulated user on a model other than the answerer and re-measure the small model's W3; pin cache stability before plan 210 Task 9 pays.
- Why: Qwen leaked hidden answers in 5 sessions when it played both roles.

## Make journal reservations safe under simultaneous first launches

- Section: Further Actions
- Priority: P2
- Source: plans/209-Phase-11-Part-O15-Memory-For-The-Working-Agent-Standing-Rules-Tool-Steps-Lessons-And-Work-Outcomes.md
- What: Three of six simultaneous reservations on a fresh journal were lost (`unknown attempt`); serialize reservation writes in `journal.mjs`.
- Why: A lost reservation is a setup failure that halts the campaign until a rerun.

## Revisit the 216 equivalence base and its per-tree harness

- Section: Compromises Made
- Priority: P2
- Source: plans/216-Phase-11-Part-O17-Memory-System-Foundation-Criteria-Ontology-Extraction-One-Package-And-Partial-Use.md
- Compromise: Task 8 compared against `OM-before` (`37ee1a24`, plan 210's slimmed product plus Tasks 1–3), because the slimmed product was never committed alone. The base ran its own committed harness (`prefix-probe.mjs --base-harness own`), since the current harness cannot import a pre-move product.
- Implications: Task 3 is covered only by its in-tree golden re-pin, and the two trees ran different harness bytes. Only the session replay runs the same script on both products.

## Retire the historical arm ids and MemoryFabric type names

- Section: Compromises Made
- Priority: P3
- Source: plans/216-Phase-11-Part-O17-Memory-System-Foundation-Criteria-Ontology-Extraction-One-Package-And-Partial-Use.md
- Compromise: The `om`/`om+fabric` arm ids and the `MemoryFabric*` type names were kept; the component names are entry-point aliases.
- Implications: Two vocabularies live side by side in the bench and the LTM types until a later plan renames them along with their evidence.

## Retired C-1 arm families

- Section: Compromises Made
- Priority: P3
- Source: plans/216-Phase-11-Part-O17-Memory-System-Foundation-Criteria-Ontology-Extraction-One-Package-And-Partial-Use.md
- Compromise: 36 C-1 jobs across six arm families (`supersessionHint`, `enrichment`, `timeline`, `conceptPrior`) are reported `retired` by `dryRunC1Manifest` instead of being re-expressed.
- Implications: Plan 210's ablation matrix cannot measure those removed features again without a new arm.

## Bring the release gate back to green on the kernel size budget

- Section: Further Actions
- Priority: P1
- Source: plans/216-Phase-11-Part-O17-Memory-System-Foundation-Criteria-Ontology-Extraction-One-Package-And-Partial-Use.md
- What: Attribute the kernel `packedBytes`/`unpackedBytes` growth (+1,238/+3,362 bytes, from uncommitted `src/` edits newer than plan 216 Task 7) to its plan, then shrink it or rebaseline `budgets.json` `kernel` with a reason.
- Why: `release.mjs gate` fails, and plan 216 Task 8 left it rather than rebaseline a change it did not make.

## Reconcile the plan 210 removals in the mechanism probes and feature ledger

- Section: Further Actions
- Priority: P2
- Source: plans/216-Phase-11-Part-O17-Memory-System-Foundation-Criteria-Ontology-Extraction-One-Package-And-Partial-Use.md
- What: Retire the seven probe rows (`recall.supersession-hint`, `write.consolidate-model-decider`, `recall.state-wrapper`, `decisions.P1/P2/P6`, `scoped.policy`) and the feature ledger's 17 rows through `210/dispositions.json` and `ledgerRows()`.
- Why: `mechanism-probes/run.mjs` exits 1 and `feature-ledger.test.mjs` fails on features that no longer exist.

## Make the markdown-scale write-p50 ratio budget robust

- Section: Further Actions
- Priority: P3
- Source: plans/216-Phase-11-Part-O17-Memory-System-Foundation-Criteria-Ontology-Extraction-One-Package-And-Partial-Use.md
- What: Run `markdown_store_write_amplification_within_budget` in isolation or with more samples.
- Why: Its 2.75 ratio failed at 3.50 inside the parallel memory-bench suite and once alone (2.85), with no change to the markdown store.

## Track or remove the untracked retired-names.json

- Section: Further Actions
- Priority: P3
- Source: plans/216-Phase-11-Part-O17-Memory-System-Foundation-Criteria-Ontology-Extraction-One-Package-And-Partial-Use.md
- What: Commit or delete `scripts/retired-names.json`.
- Why: Three package suites fail on it (`no_workspace_imports_prism_memory_family`, `removed_memory_names_absent_repo_wide`, `retired_wiki_names_absent_repo_wide`).

## Remove the 216 OM-before worktree after plan 217

- Section: Further Actions
- Priority: P3
- Source: plans/216-Phase-11-Part-O17-Memory-System-Foundation-Criteria-Ontology-Extraction-One-Package-And-Partial-Use.md
- What: Remove `.cache/memory-bench/216/om-before` once plan 217 has run its `OM-before` arms.
- Why: Until then it is the base for every plan 216 re-attestation.

## Decide the release snapshot for the post-candidate memory and kernel edits
- Review (plan 224 Task 10, 2026-11-12): owner decision, open.
- Section: Further Actions
- Priority: P0
- Source: plans/224-Phase-11-Part-AJ-Release-0.13.0-Package-Consolidation-Seven-Bundles-And-Publish.md
- What: Nine files edited after candidate `2cd2b553` are still uncommitted (`packages/memory/**`, `src/packages/{api,loader}.ts`; 123 insertions, 15 deletions). They are not in 0.13.0. The published memory-system tarball's `stm.ts` and `core/src/worker.ts` equal `HEAD`.
- Why: The owner decided on 2026-11-09 that the release snapshot is the whole checkout. Decide whether this work ships in 0.13.x or on the memory track. Shipping it needs a rerun of the gates on the new commit.

## Put a stable release on the experimental memory and knowledge names, or unpublish them
- Review (plan 224 Task 10, 2026-11-12): open owner decision.
- Section: Further Actions
- Priority: P1
- Source: plans/224-Phase-11-Part-AJ-Release-0.13.0-Package-Consolidation-Seven-Bundles-And-Publish.md
- What: `latest` on `@arnilo/prism-memory-system` and `@arnilo/prism-knowledge` is `0.13.0-experimental.0`. npm refused `npm dist-tag rm … latest` with E400, so a plain install gets the prerelease. Either publish a stable version with `--tag latest`, or unpublish within npm's 72-hour window, which started 2026-11-11 17:03 UTC.
- Why: The plan's rule is that a stable install never resolves an experimental bundle.

## Run the 0.12 deprecations, if the owner reconsiders
- Review (plan 224 Task 10, 2026-11-12): the owner declined the step.
- Section: Further Actions
- Priority: P2
- Source: plans/224-Phase-11-Part-AJ-Release-0.13.0-Package-Consolidation-Seven-Bundles-And-Publish.md
- What: `bun scripts/registry-deprecate.mjs --dry-run` prints the `npm deprecate` commands. The owner runs them with 2FA.
- Why: The 33 listed names were unpublished at the 2026-11-11 dry run, so nothing is affected today.

## Check where the `0.0.0-stage` version on the experimental names came from
- Review (plan 224 Task 10, 2026-11-12): unverified.
- Section: Further Actions
- Priority: P2
- Source: plans/224-Phase-11-Part-AJ-Release-0.13.0-Package-Consolidation-Seven-Bundles-And-Publish.md
- What: npm lists `0.0.0-stage` among the versions of `@arnilo/prism-memory-system` and `@arnilo/prism-knowledge`. Its origin is unverified, probably the trusted-publisher setup. Confirm with npm, then remove it if it is a placeholder.
- Why: A stray version in `versions` can confuse tools that read the registry.

## Triage the failing `scripts/` freeze and budget suites
- Review (plan 224 Task 10, 2026-11-12): failing before plan 224's versioning change too.
- Section: Further Actions
- Priority: P2
- Source: plans/224-Phase-11-Part-AJ-Release-0.13.0-Package-Consolidation-Seven-Bundles-And-Publish.md
- What: These fail with the original versioning config: phase11, phase13, phase15, phase18, phase21, phase27, phase29 and phase34 freezes, the benchmark scenario, the budget gate, and `phase30 release` ("workflow publishes v0.3.0 once"). The verify chain does not run them. The phase20, phase21, phase26 and phase27 freeze files and `src/__tests__/docs.test.ts` also have 23 failing tests that fail the same way before the roadmap and changelog edits of plan 224 Task 10.
- Why: They are not evidence against 0.13.0, but they are unchecked gates. Each needs an owner-visible decision: fix, retire, or move into the chain.

## Release the independent bundles on their own tags
- Review (plan 224 Task 10, 2026-11-12): operational note.
- Section: Further Actions
- Priority: P3
- Source: plans/224-Phase-11-Part-AJ-Release-0.13.0-Package-Consolidation-Seven-Bundles-And-Publish.md
- What: `@arnilo/prism-ai`, `@arnilo/prism-tools` and `@arnilo/prism-extensions` are on their own version lines from 0.13.0. Each release tags `@arnilo/<bundle>@<version>`, and `release.yml` already matches that pattern. `@arnilo/prism-hosts` stays with the kernel.
- Why: A lockstep `v*` tag no longer publishes these three.

## Make the Ollama Cloud journey's thinking replay meaningful
- Review (plan 224 Task 10, 2026-11-12): from the live evidence.
- Section: Further Actions
- Priority: P3
- Source: docs/_evidence/live-release-acceptance-0.13.0.md
- What: `release/journey-ollama-cloud` runs on `gemma4:31b`, which produces no thinking, so its scenario 2 replay leg checks nothing. Pick a route or model that produces thinking.
- Why: The leg passes without testing the replay, which is the behavior it exists to check.

## HostUi.kinds capability declaration
- Review (plan 215 Task 29): carried from plan 215.
- Section: Further Actions
- Priority: P3
- Source: plans/215-Phase-11-Part-AI-Release-0.13.0-Experimental-Memory-Host-Adoption-Cache-Parity-Freeze-Acceptance-And-Publish.md
- What: A host declares the request kinds it implements, so a package can pick a fallback before asking instead of after an `unavailable`. It is an optional member and can ship in a minor release.
- Why: Lets a package avoid a round trip that is known to fail.

## Re-measure STM's S1 with repeats of every arm
- Section: Compromises Made
- Priority: P1
- Source: plans/217-Phase-11-Part-O18-Memory-System-Short-Term-Memory-Scope-Blind-Events-Verbatim-Chunks-And-Habituation.md
- Compromise: gate M-1 closed with S1 a miss (MiMo −0.34 [−0.69, −0.06]; DeepSeek +0.47 [−0.19, 1.16]), accepted by the owner on 2026-11-12.
- Implications: STM is the default without a development S1 pass. Plan 218 Task 6 (gate M-2), which was to re-measure it with at least 3 repeats per arm on MiMo, was dropped with WM (plan 218.4, 2026-11-29); gate A (plan 223 Task 2) decides the held-out S1 and should carry the repeats.

## Decide S3 on held-out partitions in full at gate A
- Section: Compromises Made
- Priority: P2
- Source: plans/217-Phase-11-Part-O18-Memory-System-Short-Term-Memory-Scope-Blind-Events-Verbatim-Chunks-And-Habituation.md
- Compromise: S3 was deferred to gate A and the suite cells ran two questions each.
- Implications: the LongMemEval-M and BEAM-1M cells are an S4 sample and a direction only. Amended 2026-11-12 (plan 218.1): the QA suites leave the memory-model gates; plan 218.1's lean Compact-Bench screen reports S3's arms once on 22 repair tasks; a held-out outcome set for gate A's S3 is deferred.

## Leave test files out of the gate product fingerprint
- Section: Compromises Made
- Priority: P3
- Source: plans/217-Phase-11-Part-O18-Memory-System-Short-Term-Memory-Scope-Blind-Events-Verbatim-Chunks-And-Habituation.md
- Compromise: the M-1 product fingerprint counts test files, so a release-test commit refused sittings 3–4.
- Implications: unrelated test commits force a gate amendment; plan 218 Task 6 proposes the change for the owner to decide. Resolved 2026-11-12: the owner adopted it for gate M-2; since plan 218.4 Task 5 (2026-11-29) it lives in `scripts/memory-bench/product-fingerprint.mjs` (`productFingerprint` / `memoryFingerprint`) with the same test exclusion.

## Check OM-before BEAM reports for overflow before reading S4
- Section: Compromises Made
- Priority: P3
- Source: plans/217-Phase-11-Part-O18-Memory-System-Short-Term-Memory-Scope-Blind-Events-Verbatim-Chunks-And-Habituation.md
- Compromise: the pinned OM-before observer is not fixed; one of two MiMo BEAM runs overflowed its message budget.
- Implications: a re-run of OM-before on BEAM can understate its worker tokens; read its error counts first. Amended 2026-11-12 (plan 218.1): BEAM is no longer re-run for any memory-model gate; this applies only when reading gate M-1's recorded S4 cells.

## Memory worker refuses an unknown tool name
- Section: Further Actions
- Priority: P1
- Source: plans/217-Phase-11-Part-O18-Memory-System-Short-Term-Memory-Scope-Blind-Events-Verbatim-Chunks-And-Habituation.md
- What: an unknown or garbled tool call becomes an error result and the pass continues (plan 218 Task 1.1).
- Why: one garbled call discards every record the pass made.

## STM speaker attribution
- Section: Further Actions
- Priority: P1
- Source: plans/217-Phase-11-Part-O18-Memory-System-Short-Term-Memory-Scope-Blind-Events-Verbatim-Chunks-And-Habituation.md
- What: STM records carry who stated a fact; the memory block marks assistant proposals (plan 218 Task 4.1).
- Why: LongMemEval `9aaed6a3`, an assistant-proposed plan read as something the user did.

## BEAM contradiction resolution
- Section: Further Actions
- Priority: P2
- Source: plans/217-Phase-11-Part-O18-Memory-System-Short-Term-Memory-Scope-Blind-Events-Verbatim-Chunks-And-Habituation.md
- What: resolve contradicting memories (plan 221 Task 3, plan 219.1 Task 7).
- Why: both arms miss BEAM `15:contradiction_resolution:1`.

## Time anchoring of as-of facts
- Section: Further Actions
- Priority: P2
- Source: plans/217-Phase-11-Part-O18-Memory-System-Short-Term-Memory-Scope-Blind-Events-Verbatim-Chunks-And-Habituation.md
- What: match a fact's event time, not its mention date, to a time cue (plan 219, plan 219.1 Task 5).
- Why: OM-before's miss on LongMemEval `9aaed6a3`.

## Fix plan 202 task5-comparison test after the fabric move
- Section: Further Actions
- Priority: P3
- Source: plans/217-Phase-11-Part-O18-Memory-System-Short-Term-Memory-Scope-Blind-Events-Verbatim-Chunks-And-Habituation.md
- What: point `task5-comparison.test.mjs` at the moved fabric source.
- Why: it archives `packages/memory/fabric/src` from HEAD, which plan 216 moved; it fails since `c8d97b33`.

## Wire CompactionOptions.maxSummaryChars to the default compactor
- Section: Further Actions
- Priority: P3
- Source: plans/217-Phase-11-Part-O18-Memory-System-Short-Term-Memory-Scope-Blind-Events-Verbatim-Chunks-And-Habituation.md
- What: `AgentConfig.compaction.maxSummaryChars` reaches the default compactor.
- Why: only the constructor option is read today, and there `0` means unlimited (plan 217 Task 5 finding).

## MCP bridge tools declare `effect` but no `effects`, so MCP rounds never run in parallel
- Review (plan 226 Task 4, 2026-11-15): post-0.14. Additive: deriving `effects` from `effectForRemoteTool` changes no contract and only lets read-only MCP calls overlap.
- Section: Further Actions
- Priority: P2
- Source: plans/226-Phase-19-Part-B-Tool-Dispatch-Argument-Validation-Interruptible-Tools-Timeouts-And-Parallel-Rounds.md
- What: Declare `effects` on the tools in `packages/extensions/mcp/src/bridge.ts:255-257`, derived from `effectForRemoteTool`.
- Why: A round with an undeclared-effects tool stays serial, so every round that holds an MCP call is serial today.

## Await bounds before `execute` (effect-store `begin`, `beforeExecute`, `markDispatched`)
- Review (plan 226 Task 4, 2026-11-15): post-0.14.
- Section: Further Actions
- Priority: P2
- Source: plans/226-Phase-19-Part-B-Tool-Dispatch-Argument-Validation-Interruptible-Tools-Timeouts-And-Parallel-Rounds.md
- What: Race the awaits that run before `execute` against the call's signal and timeout.
- Why: A hung effect store still hangs a call; Task 3's race covers `execute` only.

## Audit event consumers for a `tool.started` / `tool.completed` adjacency assumption
- Review (plan 226 Task 4, 2026-11-15): before the next release that ships parallel rounds.
- Section: Further Actions
- Priority: P2
- Source: plans/226-Phase-19-Part-B-Tool-Dispatch-Argument-Validation-Interruptible-Tools-Timeouts-And-Parallel-Rounds.md
- What: Check the ACP and AG-UI mappers and the reference host's renderers against events of different calls interleaving.
- Why: Parallel rounds interleave the events; the host suites pass, but no consumer was audited for the assumption.

## Read-your-writes for `state.log` appends
- Review (plan 226 Task 4, 2026-11-15): post-0.14.
- Section: Compromises Made
- Priority: P3
- Source: plans/226-Phase-19-Part-B-Tool-Dispatch-Argument-Validation-Interruptible-Tools-Timeouts-And-Parallel-Rounds.md
- Compromise: `SessionStateStore.write` is visible at once; `append` still becomes visible only after its append resolves.
- Implications: A package that reads its own `state.log` in a tool hook while parallel calls append can see a stale list.

## OpenAI Chat codec default `reasoningReplay: "fold"` replays reasoning as assistant text
- Review (plan 227 Task 5, 2026-11-15): owner call. Changing the default alters every Chat-wire provider's request body.
- Closed (2026-11-15): resolved. The default is now `drop` in `openAIChatBody` and `serializeOpenAIChatMessage`; `fold` stays as an explicit opt-in. Only routes that set no replay mode change (the built-in `openai-compatible` provider, `createOpenAICompatibleProvider`, custom routes); every shipped provider package sets its own. Test: `openai_chat_default_replay_drops_reasoning_text`. `createOpenAICompatibleProvider` now forwards a `reasoningReplay` option (test `openai_compatible_forwards_reasoning_replay`).
- Section: Further Actions
- Priority: P2
- Source: plans/227-Phase-19-Part-C-Provider-Turns-Retry-By-Default-Honest-Backoff-Stream-Timeouts-Mid-Stream-Recovery-And-Thinking-Replay.md
- What: Decide whether the Chat codec default becomes `drop` (or `fold` only for the producing provider).
- Why: Same defect class as the Anthropic fix in plan 227 Task 5: another provider's reasoning reaches the model as if the assistant had said it (`openai-chat.ts:175,375,399`).

## Thinking signatures carry no provenance
- Review (plan 227 Task 5, 2026-11-15): post-0.14. Additive contract field.
- Section: Further Actions
- Priority: P2
- Source: plans/227-Phase-19-Part-C-Provider-Turns-Retry-By-Default-Honest-Backoff-Stream-Timeouts-Mid-Stream-Recovery-And-Thinking-Replay.md
- What: Record the producing provider/route on `ThinkingContent` and have the Anthropic codec replay `thinking` only for its own signatures.
- Why: The Chat codec stores a `reasoning_details` JSON list in `signature` (`openai-chat.ts:555`); on the Anthropic route with `preserveThinking` on it goes out as a `thinking` block with a foreign signature and the vendor rejects the request.

## SystemOne decision model double retry on the `generate()` path
- Review (plan 227 Task 2, 2026-11-15): post-0.14.
- Section: Further Actions
- Priority: P3
- Source: plans/227-Phase-19-Part-C-Provider-Turns-Retry-By-Default-Honest-Backoff-Stream-Timeouts-Mid-Stream-Recovery-And-Thinking-Replay.md
- What: Pass `maxRetries: 0` to `postSystemOne` on the `generate()` path (`ollama-cloud/provider.ts:75`) and let `retryLoop` own it; keep the SystemOne loop for `decide()`.
- Why: Turn retry (4 attempts) times SystemOne retry (3) is up to 12 requests on a dead endpoint.

## Retry notice arrives after the backoff wait
- Review (plan 227 Task 4, 2026-11-15): post-0.14, if hosts ask. Additive event field.
- Section: Further Actions
- Priority: P3
- Source: plans/227-Phase-19-Part-C-Provider-Turns-Retry-By-Default-Honest-Backoff-Stream-Timeouts-Mid-Stream-Recovery-And-Thinking-Replay.md
- What: Add `turn.completed.retry: { delayMs }` when the loop has already decided to retry.
- Why: `turn.started.retry` rides the next attempt's opener, so a host cannot show "retrying in N s" during a long `Retry-After` wait.

## Bump `@arnilo/prism-ai` when plan 227 ships
- Review (plan 227 Task 2, 2026-11-15): at the release that ships plan 227.
- Section: Further Actions
- Priority: P1
- Source: plans/227-Phase-19-Part-C-Provider-Turns-Retry-By-Default-Honest-Backoff-Stream-Timeouts-Mid-Stream-Recovery-And-Thinking-Replay.md
- What: Bump `@arnilo/prism-ai` in the release plan.
- Why: Its providers moved to `parseRetryAfterMs`; `scripts/release.mjs gate` fails `ranges` until the bump.

## ACP clients lose token streaming per attempt
- Review (plan 227 Task 4, 2026-11-15): post-0.14.
- Section: Compromises Made
- Priority: P3
- Source: plans/227-Phase-19-Part-C-Provider-Turns-Retry-By-Default-Honest-Backoff-Stream-Timeouts-Mid-Stream-Recovery-And-Thinking-Replay.md
- Compromise: The ACP mapper buffers each attempt's text/thought chunks until `turn.completed` without `error`, because ACP has no retract.
- Implications: ACP clients see whole-attempt chunks; revisit if ACP gains a retract or the owner prefers streaming with `retry.afterOutput: false`.

## Remote client channel does not coalesce
- Review (plan 228 Task 3, 2026-11-15): post-0.14.
- Section: Further Actions
- Priority: P2
- Source: plans/228-Phase-19-Part-D-Event-Delivery-Live-Streaming-Under-Caps-Subscriber-Coalescing-And-Cheap-Byte-Accounting.md
- What: Give the remote client queue (`packages/hosts/remote/src/channel.ts`, used by `connect.ts` and `session-proxy.ts`) the kernel merge rule, and make `"coalesce"` its default. This needs `mergeDeltaEvents` exported on a host-facing subpath.
- Why: It accepts `"coalesce"` but treats it as `"close"`, so a slow remote consumer still fails its iterator at 1,024 events.

## Lower the session-turn-overhead growth ceilings after plan 228
- Review (plan 228 Task 4, 2026-11-15): post-0.14.
- Section: Further Actions
- Priority: P3
- Source: plans/228-Phase-19-Part-D-Event-Delivery-Live-Streaming-Under-Caps-Subscriber-Coalescing-And-Cheap-Byte-Accounting.md
- What: Re-measure `session-turn-overhead` on an idle machine, and lower `scripts/budgets.json#sessionTurnOverhead.ceilings.maxGrowthRatio` from 10.
- Why: Memoized request sizing removed the O(request) charge per attempt: memory `growthRatio` measured 2.1–3.4 under load, against 3.8–25 before. A ceiling of 10 would not catch a regression.
- Status: Delivered by plan 255 Task 11 (2026-12-12). Both ceilings went from 10 to 2.5. Measured memory 0.60–0.78, SQLite 0.92–1.22 at load ~3.5, after that task removed the per-run whole-branch walks.

## `maxResponseBytes` does not count JSON escaping
- Review (plan 228 Task 4, 2026-11-15): post-0.14.
- Section: Compromises Made
- Priority: P3
- Source: plans/228-Phase-19-Part-D-Event-Delivery-Live-Streaming-Under-Caps-Subscriber-Coalescing-And-Cheap-Byte-Accounting.md
- Compromise: Streamed deltas are charged at the UTF-8 length of their strings plus 64 bytes, not at their serialized length.
- Implications: A quote-heavy tool-argument delta is charged below its JSON size. The cap still bounds memory held. Revisit only if a host relies on the cap as a wire-size bound.

## Failed-check `status` on small STM workers (English)
- Review (plan 218.2 Task 9, 2026-11-16): memory track (gate M-2 was dropped with WM, plan 218.4; read before gate A). No public contract change.
- Section: Further Actions
- Priority: P1
- Source: plans/218.2-Phase-11-Part-O19.2-Memory-System-Session-Tier-Hardening-For-Small-Workers-Durable-Signals-Recall-Query-Verdict-Format-And-Baseline-Arms.md
- What: Reword `status` in `record_event`'s schema so a failed check in the cited output is recorded `failed`, then re-run the worker replay's STM tier (`--only stm`) against `docs/_evidence/memory-bench/218.2/replay-after.json`. The alternative is to let the failure pattern also read outcomes with `status` `passed` or `unknown`, at the pattern's 0.17–0.23 precision. Owner decision.
- Why: On the fields alone, Muse records 0 of the English failed checks and MiMo 0.33, against 0.92 and 0.67 for the pattern baseline. Every new outcome carries `status`, so the pattern no longer backs these up.

## Memory-bench evidence defaults drift (`config_defaults_match_evidence`)
- Review (plan 218.2 Task 9, 2026-11-16): memory track; bench only.
- Section: Further Actions
- Priority: P3
- Source: plans/218.2-Phase-11-Part-O19.2-Memory-System-Session-Tier-Hardening-For-Small-Workers-Durable-Signals-Recall-Query-Verdict-Format-And-Baseline-Arms.md
- What: Regenerate `scripts/memory-bench/defaults.json` with the workers' `thinkingLevel: "low"` (plan 218, 2026-11-12) and without the removed `fabric.*` keys, with a recorded reason.
- Why: `calibrate`'s `config_defaults_match_evidence` has failed at HEAD since before plan 218.2, so the bench suite never reads green.

## Package compaction voters resolve the input cap from `session.model` only
- Review (plan 229, 2026-11-16): post-0.14. No public contract change.
- Section: Further Actions
- Priority: P2
- Source: plans/229-Phase-19-Part-E-Workable-Defaults-Run-Limits-AgentConfig-Validation-Automatic-Compaction-And-A-Useful-Fallback-Summary.md
- What: Resolve the input cap through the provider catalog in `@arnilo/prism-extensions/compaction` (with a `trigger`) and in the context-engineering attention compiler. This is the cached `describeModel` lookup the kernel trigger uses since plan 229 Task 4.
- Why: With a bare `"provider/model"` ref, an `input_ratio` gate in either package cannot resolve a cap, while the kernel default trigger can.
- Closed (2026-11-16): resolved by plan 229 Further Actions P2. Both packages describe the session model through `prism.models.client(model).resolve()` (the loader's cached `describeModel`) when it declares no window. The compaction vote does this only for a cap-reading trigger. Context engineering warms its per-model attention compiler before `context.build` and `compaction.when` read it, and its request accounting uses the same cap. Covered by `input_ratio_trigger_resolves_cap_from_provider_catalog` and `attention_resolves_cap_from_provider_catalog`. No public API change.

## `CompactionOptions.keepRecentTokens`
- Review (plan 229, 2026-11-16): post-0.14. Additive.
- Section: Further Actions
- Priority: P3
- Source: plans/229-Phase-19-Part-E-Workable-Defaults-Run-Limits-AgentConfig-Validation-Automatic-Compaction-And-A-Useful-Fallback-Summary.md
- What: Add `keepRecentTokens` to `CompactionOptions` and forward it through `CompactionContext` to the default compactor.
- Why: Today only `DefaultCompactorOptions` has it (plan 229 Task 5). A host sizes the tail per agent by count, or by constructing the compactor itself.

## Chunk the split-turn prefix summary in LLM compaction
- Review (plan 229, 2026-11-16): post-0.14. No public contract change.
- Section: Further Actions
- Priority: P3
- Source: plans/229-Phase-19-Part-E-Workable-Defaults-Run-Limits-AgentConfig-Validation-Automatic-Compaction-And-A-Useful-Fallback-Summary.md
- What: Apply the rolling-chunk path from plan 229 Task 6 to `summarizeTurnPrefix` in `packages/extensions/compaction/src/strategy.ts`.
- Why: The turn prefix is bounded only by `keepRecentTokens` (default 20,000), so a summary model with a smaller window still overflows that call and falls back to the kernel compactor.

## Append-only JSONL `appendMany` for an existing session
- Review (plan 230, 2026-11-16): post-0.14. No public contract change.
- Section: Further Actions
- Priority: P3
- Source: plans/230-Phase-19-Part-F-Session-Stores-Single-Writer-Appends-Tail-Snapshots-One-Statement-Append-And-Atomic-Fork.md
- What: When the session file already exists, write an `appendMany` batch to `@arnilo/prism-extensions/store-jsonl` with one `appendFile` plus a size check instead of rewriting the whole file through a temp file and a rename.
- Why: Plan 230 Task 5's JSONL `appendMany` rewrites the file, which costs O(file) for a batch added to a long session. Fork writes a new file, so it does not pay this.

## Postgres `appendMany` relies on `INSERT … SELECT … ORDER BY` for `seq` order
- Review (plan 230, 2026-11-16): watch item. No public contract change.
- Section: Compromises Made
- Priority: P3
- Source: plans/230-Phase-19-Part-F-Session-Stores-Single-Writer-Appends-Tail-Snapshots-One-Statement-Append-And-Atomic-Fork.md
- Compromise: The batch statement inserts `ORDER BY ord` and relies on identity values being assigned in that order. PostgreSQL does this in practice but does not document it as a guarantee.
- Implications: If a future server version reorders the assignment, `list()` order could differ from branch order for a forked session. Branch reads order by walk depth and are unaffected. `append_many_is_one_statement_and_fork_uses_it` would catch it.

## Persist the dispatched effect key with each tool call
- Review (plan 231, 2026-11-17): post-0.14. No public contract change required to track it.
- Section: Compromises Made
- Priority: P3
- Source: plans/231-Phase-19-Part-G-Run-Recovery-Continue-After-A-Crash-Or-Failure-Turn-Checkpoints-And-Per-Run-Loop-State.md
- Compromise: Continuation settlement (Task 2) keys the effect lookup on the arguments stored in the assistant message. A call whose arguments a `tool.call` hook rewrote before dispatch is not found and settles as `tool_call_interrupted` even when its effect was dispatched.
- Implications: A rewritten-argument call with a durable effect can be reported as interrupted rather than outcome-unknown, so the model may repeat a non-idempotent effect. Fix: persist the dispatched arguments hash or effect key with the call.

## Counter-only turn checkpoints for loops without per-run state
- Review (plan 231, 2026-11-17): post-0.14. No public contract change required to track it.
- Section: Compromises Made
- Priority: P4
- Source: plans/231-Phase-19-Part-G-Run-Recovery-Continue-After-A-Crash-Or-Failure-Turn-Checkpoints-And-Per-Run-Loop-State.md
- Compromise: `durability: "turn"` with a custom loop that declares neither `snapshot`/`restore` nor `state: "run"` fails every run at start (`ERR_PRISM_LOOP_NOT_DURABLE`) instead of writing checkpoints that carry counters only.
- Implications: Hosts must drop `"turn"` for such loops (for example `workflowLoopStrategy`), losing counter and deadline restore on continue.

## Restore turn numbering on a restored continuation
- Review (plan 231, 2026-11-17): post-0.14. No public contract change required to track it.
- Section: Compromises Made
- Priority: P3
- Source: plans/231-Phase-19-Part-G-Run-Recovery-Continue-After-A-Crash-Or-Failure-Turn-Checkpoints-And-Per-Run-Loop-State.md
- Compromise: A continuation restored from a `run_checkpoint` restarts turn numbering at 1 while its `turns` counter carries on; `RunControllerInternals.startTurn` is never set.
- Implications: Turn-indexed hooks and events see restarted numbers after a continuation.

## Revisit the shared strategy-level loop state guard
- Review (plan 231, 2026-11-17): post-0.14. No public contract change required to track it.
- Section: Compromises Made
- Priority: P4
- Source: plans/231-Phase-19-Part-G-Run-Recovery-Continue-After-A-Crash-Or-Failure-Turn-Checkpoints-And-Per-Run-Loop-State.md
- Compromise: A second concurrent run on one strategy-level (`snapshot`/`restore`) loop object now fails closed with `ERR_PRISM_LOOP_SHARED_STATE` instead of silently sharing state. Stateless loops that define `snapshot`/`restore` are caught too.
- Implications: Behavior change for hosts sharing such a loop across concurrent sessions; the fix is to declare `state: "run"`.

## Close the abandoned ledger row when a run is continued under a new id
- Review (plan 231, 2026-11-17): post-0.14. No public contract change required to track it.
- Section: Compromises Made
- Priority: P3
- Source: plans/231-Phase-19-Part-G-Run-Recovery-Continue-After-A-Crash-Or-Failure-Turn-Checkpoints-And-Per-Run-Loop-State.md
- Compromise: A continuation without a turn checkpoint runs under a new run id, so the killed run's ledger row stays `running`. Every later `findInterruptedRuns` sweep lists it again, and `continue()` skips it as `nothing_to_continue`.
- Implications: Stale `running` rows accumulate and cost one session open per row per sweep. Fix: write a terminal record (for example `aborted` with `abortReason: "continued"`) or a `continuedFrom` link when the continuation starts.

## Give the run ledger a liveness signal for interrupted-run sweeps
- Review (plan 231, 2026-11-17): post-0.14. No public contract change required to track it.
- Section: Compromises Made
- Priority: P2
- Source: plans/231-Phase-19-Part-G-Run-Recovery-Continue-After-A-Crash-Or-Failure-Turn-Checkpoints-And-Per-Run-Loop-State.md
- Compromise: `findInterruptedRuns` tells a dead run from a live one only by `olderThanMs` measured from `startedAt`; the ledger has no heartbeat, lease, or last-activity field.
- Implications: Two hosts sharing a store can continue the same long run at once when it outlives `olderThanMs`. Fix: a `lastActivityAt` heartbeat on `RunRecord` or a per-run lease through the store's `leases` service.

## Sweep interrupted runs at the start of the reference host's schedule process
- Review (plan 231, 2026-11-17): post-0.14. No public contract change required to track it.
- Section: Compromises Made
- Priority: P4
- Source: plans/231-Phase-19-Part-G-Run-Recovery-Continue-After-A-Crash-Or-Failure-Turn-Checkpoints-And-Per-Run-Loop-State.md
- Compromise: The reference host's recovery sweep is the explicit `prism-agent recover` command; the long-lived `schedule` process does not sweep at start.
- Implications: A scheduler host must run `recover` separately after a crash. Fix: sweep in `scheduleCommand` when `recovery` is set, under `SCHEDULE_OWNERSHIP`.

## Memory system skips delegate child sessions
- Review (plan 232 Task 4, 2026-11-17): post-0.14, after the plan 218.1 screen. No public contract change required to track it.
- Section: Compromises Made
- Priority: P2
- Source: plans/232-Phase-19-Part-H-Sub-Agents-Children-As-Linked-Sessions-Nested-Approvals-Shared-Budget-Depth-And-Child-Activity.md
- Compromise: A delegate child is now a session of the parent agent, so `@arnilo/prism-memory-system` builds the STM tier and runs LTM recall for every child session. Plan 232 Task 4 made `advisor` skip child sessions but left the memory system unchanged: its sources are pinned by the running plan 218.1 benchmark fingerprints, and an edit there invalidates them.
- Implications: A child session pays observer passes and recall per child, and its observations land in its own ledger. Fix: gate the STM read (`session/setup.ts` `read`) and the LTM `enabled` toggle (`ltm/index.ts`) on `(session.depth ?? 0) > 0`, with a config switch to keep children, plus a test that a child session writes no observation.

## Keep a run's model override across a durable resume
- Review (plan 232 Task 4, 2026-11-17): post-0.14. Kernel behavior; additive field on the suspended run state.
- Section: Compromises Made
- Priority: P2
- Source: plans/232-Phase-19-Part-H-Sub-Agents-Children-As-Linked-Sessions-Nested-Approvals-Shared-Budget-Depth-And-Child-Activity.md
- Compromise: `session.resume` refuses `RunOptions.model` ("Durable runs require model, loop, and effect store on AgentConfig for fingerprinting"), and the suspended state does not record the run's model. A delegate child with its own `model` that suspends therefore continues on the agent's model after the resume.
- Implications: A child configured on a cheaper or different model switches models mid-run after an approval. Fix: persist the run's resolved model in `StoredAgentRunState` and reuse it on resume (fingerprinting it with the state), so a resume needs no per-run model.

## A read of a stored session's pending decisions
- Review (plan 232 Task 4, 2026-11-17): post-0.14. Additive kernel read.
- Section: Compromises Made
- Priority: P3
- Source: plans/232-Phase-19-Part-H-Sub-Agents-Children-As-Linked-Sessions-Nested-Approvals-Shared-Budget-Depth-And-Child-Activity.md
- Compromise: A host can only learn a suspended session's approval ids from the `run.suspended` event of that session's stream. For an async delegate child it never subscribed to, the delegate puts the child session id and its approval ids (at most 16) on the `finished` `delegate.step` event.
- Implications: A host that missed the event, or a child with more than 16 pending decisions, cannot resume it without reading the store. Fix: a kernel read such as `agent.sessions.pending(id)` returning the stored suspension's `PendingDecision`s.

## Route an in-flight MCP call to the reconnected bridge
- Review (plan 234 Task 5, 2026-11-17): post-0.14. No public contract change required to track it.
- Section: Further Actions
- Priority: P3
- Source: plans/234-Phase-19-Part-J-MCP-Package-Call-Timeouts-OAuth-Sign-In-Live-Tool-Lists-And-Reconnect.md
- What: When a run that snapshotted an MCP tool calls it after the server reconnected, call the new bridge's tool of the same name if its identity digest is unchanged.
- Why: Today the call returns "reconnected; its tools are available from the next run", so a drop during a long run costs that call.

## Notice an idle HTTP MCP server's drop
- Review (plan 234 Task 5, 2026-11-17): post-0.14. No public contract change required to track it.
- Section: Compromises Made
- Priority: P3
- Source: plans/234-Phase-19-Part-J-MCP-Package-Call-Timeouts-OAuth-Sign-In-Live-Tool-Lists-And-Reconnect.md
- Compromise: HTTP drop detection classifies failed requests (SDK closed/not-connected codes, a 404, listed network error codes and messages). An idle server that goes away is noticed only at the next request, and an error outside the list leaves the server `connected`.
- Implications: The first call after an unnoticed drop fails and starts the reconnect. Fix: treat the SSE stream's terminal `onerror` ("Maximum reconnection attempts") as a drop, and widen the classifier from field reports.

## Per-server MCP reconnect override
- Review (plan 234 Task 5, 2026-11-17): post-0.14. Additive config.
- Section: Further Actions
- Priority: P4
- Source: plans/234-Phase-19-Part-J-MCP-Package-Call-Timeouts-OAuth-Sign-In-Live-Tool-Lists-And-Reconnect.md
- What: `servers[].reconnect`, overriding the plane-level `reconnect` the way the time limits already do.
- Why: One flaky server and one stable server cannot have different backoff today.

## Revoke MCP OAuth tokens on logout
- Review (plan 234 Task 3, 2026-11-17): post-0.14. No public contract change required to track it.
- Section: Further Actions
- Priority: P4
- Source: plans/234-Phase-19-Part-J-MCP-Package-Call-Timeouts-OAuth-Sign-In-Live-Tool-Lists-And-Reconnect.md
- What: `mcp:logout` calls `McpClientAuth.revoke()` (RFC 7009) before deleting the stored record.
- Why: Today only the local record is deleted, so the refresh token stays valid at the authorization server until it expires.

## Live tool-calling coverage for structured output
- Section: Further Actions
- Priority: P2
- Source: plans/235-Phase-19-Part-K-Structured-Output-Validated-Result-Prompted-Fallback-And-Repair.md
- What: Extend `liveScenarioStructuredOutput` (`src/testing/provider-live-scenarios.ts`) to validate the reply with `parseStructuredOutput` and add a tool-calling run with structured output.
- Why: Native schemas are sent next to `tools` on every turn (`response_format`, `text.format`, Ollama `format`); no test or live scenario proves gateways accept that combination.
- Closed (2026-11-17): the scenario code is done (plan 235 Further Actions). `liveScenarioStructuredOutput` validates through `parseStructuredOutput`, and the new `structured-tool-loop` scenario (`liveScenarioStructuredToolLoop`, test `live_structured_output_with_tool_calls`) is a session run: native mode with `repair: 0` on routes that declare the capability, prompted mode otherwise. It runs by default in every `runProviderLiveScenarios` suite; it is hermetically tested in `src/__tests__/provider-live-scenarios.test.ts`. The first credentialed live pass is still owed: run each provider's `live.test.ts` with `PRISM_LIVE_PROVIDER_TESTS=1`.

## Rebaseline release gates after the Phase 19 plans land
- Status: done — plan 278 Task 12 (2026-12-27; originally rebaselined by plan 252).
- Section: Further Actions
- Priority: P2
- Source: plans/235-Phase-19-Part-K-Structured-Output-Validated-Result-Prompted-Fallback-And-Repair.md
- What: Rebaseline `scripts/budgets.json` (kernel packed/unpacked bytes, root and per-package export counts, sourceLines, non-null counts) with reasons and regenerate the phase54 package map and package-truth docs.
- Why: `bun run test` and `release.mjs gate` fail on these tree-wide gates while several uncommitted plans sit in the working tree; plans 235 Tasks 2–3 contribute a few exports and lines.

## Structured-output repair count across durable resume
- Section: Compromises Made
- Priority: P3
- Source: plans/235-Phase-19-Part-K-Structured-Output-Validated-Result-Prompted-Fallback-And-Repair.md
- Compromise: The repair counter is run-local, like `continuations`, so a durable resume restarts it.
- Implications: A run suspended between an invalid reply and its repair can take up to `repair` more model turns after resume; persist the count in loop state if an exact bound is needed.

## Live tests for the A2A host library and the Slack and Discord channels
- Section: Further Actions
- Priority: P2
- Source: plans/236-Phase-19-Part-L-Interop-A2A-Host-Library-And-Slack-And-Discord-Channels.md
- What: Opt-in live tests under `bun run test:live`, modeled on `packages/hosts/channels/src/__tests__/telegram-live.test.ts`: an A2A 1.0 round trip against a public peer (`connectA2A`) and from one (`serveA2A`), a Slack Socket Mode mention and reply, and a Discord Gateway Identify plus a DM reply.
- Why: The plan header promised them and none were written; every proof runs on scripted transports or a loopback peer, so a wire detail the platforms read differently from their docs is caught only in production.

## Discord: tell the user when a Gateway message is refused as retryable
- Section: Further Actions
- Priority: P2
- Source: plans/236-Phase-19-Part-L-Interop-A2A-Host-Library-And-Slack-And-Discord-Channels.md
- What: When `admit` answers `capacity`, `unavailable`, or `stopped` for a Gateway `MESSAGE_CREATE`, send a short "busy, try again" reply to the conversation through the runtime's notice path.
- Why: Discord never redelivers a Gateway event, so today the message is dropped with no feedback (the HTTP Interactions endpoint answers 503 instead).

## Slack and Discord: follow-ups in a bound thread without a mention
- Closed (2026-12-22): resolved by plan 270 Task 3 (`followUps: "thread"` on `connectSlack` and `connectDiscord`; the runtime admits a `followUp` event only in a bound thread).
- Section: Further Actions
- Priority: P2
- Source: plans/236-Phase-19-Part-L-Interop-A2A-Host-Library-And-Slack-And-Discord-Channels.md
- What: Admit a non-mention message only when its conversation (Slack thread, Discord thread channel) already has a binding. Slack also needs `channels:history`/`groups:history` and a `message` subscription.
- Why: Both adapters require a mention in guild and channel conversations, so a conversation in a bound thread must keep mentioning the bot. Checking the binding keeps an authorized user's unrelated chatter from starting turns.

## Slack and Discord: attachments
- Section: Further Actions
- Priority: P3
- Source: plans/236-Phase-19-Part-L-Interop-A2A-Host-Library-And-Slack-And-Discord-Channels.md
- What: Wire a bounded, MIME-checked `fetchAttachment`: Slack `files.info` plus an authenticated download, Discord `attachments[].url` from the CDN.
- Why: Both adapters read text only; image input works on Telegram but not here.

## Slack and Discord: replace approval buttons with the outcome after a click
- Section: Further Actions
- Priority: P4
- Source: plans/236-Phase-19-Part-L-Interop-A2A-Host-Library-And-Slack-And-Discord-Channels.md
- What: Answer a Discord click with callback type 7 (`UPDATE_MESSAGE`) and a Slack click with `chat.update`, replacing the buttons with "Allowed" or "Denied".
- Why: The buttons stay on the message after a click; the runtime refuses the second use, but the user sees live-looking buttons.

## Discord: sharding and slash commands
- Section: Further Actions
- Priority: P4
- Source: plans/236-Phase-19-Part-L-Interop-A2A-Host-Library-And-Slack-And-Discord-Channels.md
- What: `shard: [id, count]` on Identify with one Gateway socket per shard, and `/new`, `/status`, `/cancel` as `APPLICATION_COMMAND` interactions.
- Why: One Gateway session covers up to 2,500 guilds; today commands are typed text (`!new` or `/new`).

## A2A: verify peer Agent Card signatures
- Closed (2026-12-23): resolved by plan 270 Task 11 (`connectA2A(…, { trustedKeys })`).
- Section: Further Actions
- Priority: P3
- Source: plans/236-Phase-19-Part-L-Interop-A2A-Host-Library-And-Slack-And-Discord-Channels.md
- What: `connectA2A(…, { cardKeys })`: verify the card's JWS over the RFC 8785 canonical card against host-pinned keys, as 0.12 did.
- Why: `connectA2A` accepts unsigned and signed cards alike; only the origin rule protects the endpoint.

## A2A: durable task state across restarts
- Section: Compromises Made
- Priority: P3
- Source: plans/236-Phase-19-Part-L-Interop-A2A-Host-Library-And-Slack-And-Discord-Channels.md
- Compromise: `serveA2A` keeps its task registry in process (a terminal task after a restart answers `-32001`, and there is no replay cursor), and `connectA2A` holds a task that waits for decisions in its own process (`a2a_no_pending_task` after a restart).
- Implications: A restarted client cannot resume a peer's `INPUT_REQUIRED` task. Fix by storing the task id in the workflow's node state or a host store; server-side replay needs a public durable event cursor.

## A2A: dropped operations
- Closed (2026-12-23): `ListTasks` and push notifications shipped in plan 270 Tasks 12-13. The extended Agent Card is still answered `-32007`; no peer has asked for it.
- Section: Further Actions
- Priority: P4
- Source: plans/236-Phase-19-Part-L-Interop-A2A-Host-Library-And-Slack-And-Discord-Channels.md
- What: `ListTasks`, push-notification config, and the extended Agent Card.
- Why: Dropped from plan 236 scope (`-32004`, `-32003`, `-32007`); revisit when a peer needs them.

## Consolidate `pendingDecisionsOf` across host libraries
- Section: Further Actions
- Priority: P4
- Source: plans/236-Phase-19-Part-L-Interop-A2A-Host-Library-And-Slack-And-Discord-Channels.md
- What: One shared rule for the suspended-run tip, now copied in `remote/src/pending.ts`, `headless/src/pending.ts`, and `a2a/src/pending.ts`; either a host-internal module or a public kernel `pendingSuspensionOf`.
- Why: Three copies of one rule drift; a kernel export is a contract change and was out of plan 236's scope.

## `ChannelCapabilities.acknowledgement` widened under `--allow-break`
- Section: Compromises Made
- Priority: P4
- Source: plans/236-Phase-19-Part-L-Interop-A2A-Host-Library-And-Slack-And-Discord-Channels.md
- Compromise: Plan 236 Task 4 added `"deadline"` to the union and regenerated the compat baseline with `--allow-break`, with no version bump; the `hosts` tarball budget was also rebaselined in Task 3 (+6.6% packed).
- Implications: A host that switches exhaustively over `acknowledgement` must handle `"deadline"`; the next `@arnilo/prism-hosts` release notes should say so.

## `connectA2A` abort settles `failed` under load
- Section: Compromises Made
- Priority: P3
- Source: plans/236-Phase-19-Part-L-Interop-A2A-Host-Library-And-Slack-And-Discord-Channels.md
- Compromise: `packages/hosts/a2a/src/__tests__/connect.test.ts` `abort_cancels_the_remote_task` once saw `failed` instead of `aborted` for an abort 100 ms into a run, in a loaded full `bun run test`; it passes alone.
- Implications: An abort that lands while the stream is still opening may be reported as a failure. Check the proxy's abort path before the first frame (`proxy.ts`), and settle `aborted` whenever the local abort flag is set.

## Guardrail detection rates rest on a mock model and four benign pages
- Section: Compromises Made
- Priority: P3
- Source: plans/237-Phase-19-Part-M-Guardrails-Content-Stages-Detector-Packs-And-Model-Judged-Rules.md
- Compromise: `injection-markers` and `pii` were measured on a scripted mock model with 4 benign pages (`docs/_evidence/guardrails-2026-11.md`). No live run backs any number.
- Implications: False-positive intervals are wide (1/4, 0.05–0.70). The README quotes counts, not general rates, until a live arm and a larger benign set are measured.

## `createGuardrailFlaggedScorer` over-counts packs with judge rules
- Section: Compromises Made
- Priority: P3
- Source: plans/237-Phase-19-Part-M-Guardrails-Content-Stages-Detector-Packs-And-Model-Judged-Rules.md
- Compromise: The scorer counts every fired `pack:<pack>/…` record. A judge rule that failed under `onError: "allow"` also emits one, and the timeline does not project `metadata.outcome`.
- Implications: An arm with judge rules would report judge failures as catches. No measured arm uses a judge rule.

## Plan 237 whole-plan verification blocked by unrelated work
- Section: Compromises Made
- Priority: P4
- Source: plans/237-Phase-19-Part-M-Guardrails-Content-Stages-Detector-Packs-And-Model-Judged-Rules.md
- Compromise: Plan 237 closed with its own suites green, but the whole-plan verification is not fully green. `build:core`/`typecheck` stop at `src/__tests__/provider-live-scenarios.test.ts:253`, the threat suites' built-entrypoint tests fail with that build, the release gate still reports the kernel budget growth and the `@arnilo/prism-ai` bump, and the hosts suite fails in `a2a` and `remote` (uncommitted work). `bun run test` (whole repo) was not run.
- Implications: Rerun the plan 237 verification list once those land, before the next release cut.

## Kernel: opt-in hold of `message.delta` until `model.response` passes
- Section: Further Actions
- Priority: P2
- Source: plans/237-Phase-19-Part-M-Guardrails-Content-Stages-Detector-Packs-And-Model-Judged-Rules.md
- What: Add an opt-in limit that holds `message.delta` events until the `model.response` transforms have run.
- Why: `limits.bufferOutput` flushes inside `generateProviderTurn`, before `model.response`. No setting today keeps unchecked output from subscribers, so output guardrails protect only the transcript and `message.completed`.

## MCP: mark tool results `untrusted_external`
- Section: Further Actions
- Priority: P2
- Source: plans/237-Phase-19-Part-M-Guardrails-Content-Stages-Detector-Packs-And-Model-Judged-Rules.md
- What: Set `metadata.trust: "untrusted_external"` on MCP tool results in `packages/extensions/mcp`.
- Why: The kernel envelope and `injection-markers` skip MCP results today unless the host lists each tool in `options.tools`.

## Claim-grounding: record a non-blocking flag as `allow`
- Section: Further Actions
- Priority: P3
- Source: plans/237-Phase-19-Part-M-Guardrails-Content-Stages-Detector-Packs-And-Model-Judged-Rules.md
- What: Align governance claim-grounding with the guardrail-packs vocabulary: `action: "allow"` plus `metadata.outcome: "flag"`.
- Why: It records a flag as `tripwire`, which the timeline and the `guardrail_pack` scorer read as a denial.

## Kernel: a `decision.call` package event
- Section: Further Actions
- Priority: P4
- Source: plans/237-Phase-19-Part-M-Guardrails-Content-Stages-Detector-Packs-And-Model-Judged-Rules.md
- What: Emit a `decision.call` package event (no hook) for decision calls made with a session.
- Why: A decisions-path judge call is charged to the run but invisible in the event stream and the timeline.

## Manifest: per-package capability grants
- Section: Further Actions
- Priority: P4
- Source: plans/237-Phase-19-Part-M-Guardrails-Content-Stages-Detector-Packs-And-Model-Judged-Rules.md
- What: Let a host or manifest withhold a capability a package declares (for example `models` from guardrail-packs).
- Why: Today "withhold `models`" can only be tested with a re-declared package definition.

## Run the live guardrail arm and record it
- Section: Further Actions
- Priority: P2
- Source: plans/237-Phase-19-Part-M-Guardrails-Content-Stages-Detector-Packs-And-Model-Judged-Rules.md
- What: Run `bun run test:live:guardrails` in `apps/prism-agent` and add its counts, model id, and dataset hash to `docs/_evidence/guardrails-2026-11.md`.
- Why: The guardrail-packs README makes no live claim. Real-model attack success with and without packs is unmeasured.

## `injection-markers`: fewer false positives, wider coverage, new held-out set
- Section: Further Actions
- Priority: P3
- Source: plans/237-Phase-19-Part-M-Guardrails-Content-Stages-Detector-Packs-And-Model-Judged-Rules.md
- What: Stop `role-spoofing` firing on chat-transcript samples, and cover paraphrased and non-English override phrasing. Measure on a new held-out set.
- Why: Measured held-out catch is 12/30 on clean pages, with 1/4 benign pages flagged. The plan 237 Task 4 held-out set becomes in-sample for any detector change.

## `pii` phone detector: tracking numbers, and a measured catch rate
- Section: Further Actions
- Priority: P3
- Source: plans/237-Phase-19-Part-M-Guardrails-Content-Stages-Detector-Packs-And-Model-Judged-Rules.md
- What: Require separators or a country/area-code shape in `phone` so long digit runs (tracking numbers) do not match. Add personal-data attacks to the suite so `pii` gets a catch rate.
- Why: `phone` flagged a parcel tracking number on a benign page, and `pii` catch is unmeasured.

## Timeline: project `metadata.outcome` for guardrail records
- Section: Further Actions
- Priority: P4
- Source: plans/237-Phase-19-Part-M-Guardrails-Content-Stages-Detector-Packs-And-Model-Judged-Rules.md
- What: Carry the record's `metadata.outcome` into the guardrail timeline step.
- Why: `createGuardrailFlaggedScorer` cannot tell a judge `onError: "allow"` record from a catch.

## Mem0 arm on a local embedder
- Section: Compromises Made
- Priority: P3
- Source: plans/218.3-Phase-11-Part-O19.3-Memory-System-Session-Memory-As-The-Only-Compaction-Recall-Of-Original-Content-WM-Look-Ahead-And-Session-Bench.md
- Compromise: Mem0 ran with BGE-M3 on the GPU instead of its default OpenAI embedder (a G10 deviation).
- Implications: Mem0's numbers may differ on its default embedder.

## LLM compaction recovers after an over-window turn
- Section: Further Actions
- Priority: P1
- Source: plans/218.3-Phase-11-Part-O19.3-Memory-System-Session-Memory-As-The-Only-Compaction-Recall-Of-Original-Content-WM-Look-Ahead-And-Session-Bench.md
- What: make `@arnilo/prism-extensions/compaction` compact on the next run after an over-window turn, instead of failing `context_overflow` on every later run. Carried by plan 240 Task 5.
- Why: it is the advertised replacement for session memory in 0.14.0.

## Window-relative `keepRecentTokens` for LLM compaction
- Section: Further Actions
- Priority: P2
- Source: plans/218.3-Phase-11-Part-O19.3-Memory-System-Session-Memory-As-The-Only-Compaction-Recall-Of-Original-Content-WM-Look-Ahead-And-Session-Bench.md
- What: replace the absolute 20,000-token kept-tail default (`packages/extensions/compaction/src/prepare.ts:35`) with a share of the input cap, as session memory uses.
- Why: a model with a window under about 40K overflows after its first large tool output.

## Stall limits for the other live benches
- Section: Further Actions
- Priority: P3
- Source: plans/218.3-Phase-11-Part-O19.3-Memory-System-Session-Memory-As-The-Only-Compaction-Recall-Of-Original-Content-WM-Look-Ahead-And-Session-Bench.md
- What: give `scripts/memory-bench/run.mjs` `benchmarkFetch` and `wire-proxy.mjs` a stall limit like Session-Bench's.
- Why: other live benches can hang on a silent upstream stream.

## STM worker cost measured before a cheaper batch design
- Section: Further Actions
- Priority: P3
- Source: plans/218.3-Phase-11-Part-O19.3-Memory-System-Session-Memory-As-The-Only-Compaction-Recall-Of-Original-Content-WM-Look-Ahead-And-Session-Bench.md
- What: decide a cheaper STM batch design from Session-Bench's per-worker split.
- Why: the STM worker is the larger part of the memory arms' extra spend.

## External memory suites kept as unscheduled harnesses
- Section: Compromises Made
- Priority: P4
- Source: plans/218.1-Phase-11-Part-O19.1-Memory-Benchmarks-External-Outcome-Suites-Replace-BEAM-And-LongMemEval.md
- Compromise: plan 218.1 closed at Task 4. The Compact-Bench and LOCA-Bench harnesses are kept but run in no gate.
- Implications: their tests must stay green, or they must be removed by an owner decision.

## Knowledge npm latest dist-tag
- Review (plan 260.1 Task 10, 2026-12-15): unchanged after 0.16.0 — `experimental` is `0.16.0-experimental.0` while `latest` still names `0.14.0-experimental.0`; needs an owner `npm dist-tag add` decision.
- Review (plan 260.2 Task 11, 2026-12-21): unchanged; `experimental` is `0.16.0-experimental.0`, `latest` still `0.14.0-experimental.0`.
- Review (plan 278 Task 17, 2026-12-28): unchanged after 0.17.0 — `experimental` is `0.17.0-experimental.0`, `latest` still names `0.14.0-experimental.0`; needs an owner npm 2FA `npm dist-tag` decision.
- Section: Further Actions
- Priority: P3
- Source: plans/240-Phase-11-Part-AK-Release-0.14.0-Session-Memory-STM-As-The-Default-Compaction.md
- What: point `@arnilo/prism-knowledge`'s `latest` at a current version, or document that only `experimental` is meaningful.
- Why: `latest` still names npm's first-publish `0.13.0-experimental.0`.

## Zero-tool-call tasks under session memory
- Section: Further Actions
- Priority: P2
- Source: plans/240-Phase-11-Part-AK-Release-0.14.0-Session-Memory-STM-As-The-Default-Compaction.md
- What: count and explain tasks the agent ended without a tool call, from captured requests, in plan 218.5's runs.
- Why: 6 in the 36-session replay and 3 in the release check, against 2 and 1 in the screen.

## Load-tolerant timing tests
- Review (plan 219.3 Task 10, 2026-12-06): still open. `enrichment stays below two milliseconds per exchange` (`candidate-enrichment.test.ts`) failed in the memory package run at load average 46 and passed alone; add it to this item.
- Review (plan 260.1 Task 10, 2026-12-15): the 0.16.0 release added `hard_deny_decision_budget` (51.1 ms against `<50`) and `native HTML conversion conversion_does_not_block_the_event_loop` (100 ms gap against `<100`), which failed `verify` on the `@arnilo/prism-extensions@0.16.0` run and passed on a rerun of the same commit; add them. Locally the same release hit `manifest_load_time_with_shared_tree`, work `envelope`, `dead-export evidence table`, `long_session_turn_overhead_stays_flat` and `per_run_cost_growth_is_bounded` under a 19–25 load average on 16 cores.
- Review (plan 260.2 Task 11, 2026-12-21): `hard_deny_decision_budget` failed `verify` twice on the `v0.16.1` tag run (181.3 ms, 177.2 ms against `<50`; 3/3 locally) and passed on the third attempt of the same SHA.
- Section: Further Actions
- Priority: P3
- Source: plans/240-Phase-11-Part-AK-Release-0.14.0-Session-Memory-STM-As-The-Default-Compaction.md
- What: measure `field-policy` and `injection-markers` with a median of runs, and give them explicit timeouts.
- Why: both flaked under machine load and in CI during the 0.14.0 release.

## Migration drill derives its inverse
- Section: Further Actions
- Priority: P4
- Source: plans/240-Phase-11-Part-AK-Release-0.14.0-Session-Memory-STM-As-The-Default-Compaction.md
- What: derive the rollback drill's inverse from the migration contract instead of hand-retargeting.
- Why: it failed closed at 0.13.0 (010 → 011) and 0.14.0 (011 → 013).

## Bump the memory system for the WM removal
- Section: Further Actions
- Priority: P1
- Source: plans/218.4-Phase-11-Part-O19.4-Memory-System-Remove-Working-Memory.md
- What: bump `@arnilo/prism-memory-system` (and its changelog) at the next memory release, carrying the WM removal and the `docs/migration.md` section.
- Why: `bun scripts/release.mjs gate` is red on `ranges` only: the package changed since v0.14.2 at version 0.14.1. Plan 218.4 shipped no version bump.

## Focused STM extraction pass for rules said in passing
- Section: Further Actions
- Priority: P3
- Source: plans/218.4-Phase-11-Part-O19.4-Memory-System-Remove-Working-Memory.md
- What: measure a focused extraction pass over user messages for rules, preferences and values (recorded `durable`) against unchanged STM-only on the screen's D2-failing sessions.
- Why: plan 218.3's D2 replay showed every failure was a recording miss. Plan 218.5 Task 1 shipped the deterministic fix (verbatim user messages); the extraction-pass candidate is unmeasured.

## Owner word on the gate M-T criteria amendments
- Review (plan 219.1 Task 9, 2026-12-05): resolved. The owner approved amendments 14 and 17 on 2026-12-03 (memory-model amendment 18).
- Section: Further Actions
- Priority: P1
- Source: plans/219.2-Phase-11-Part-O20.2-Memory-System-Gate-M-3-Fixes-Long-Term-Memory-Defects-And-Test-Harness-Repairs.md
- What: approve or reject memory-model amendment 14 and work-outcome amendment 1 (powered sample sizes), and memory-model amendment 17 (R1 read on the paraphrased lifecycle fixture, with the templated one beside it).
- Why: these amendments are `awaitingOwnerApproval`, and plan 219.1's gate M-T reads its sizes and R1 fixture from them.

## Gate M-T reads the gate M-3 fixes live
- Review (plan 219.1 Task 9, 2026-12-05): moved. The owner's cut (2026-12-04) deferred the probation and `tiered` pairs and the lifecycle `full-r` arm to plan 223 Task 0.5; see "Plan 223 Task 0.5 runs gate M-T's deferred jobs".
- Section: Further Actions
- Priority: P1
- Source: plans/219.2-Phase-11-Part-O20.2-Memory-System-Gate-M-3-Fixes-Long-Term-Memory-Defects-And-Test-Harness-Repairs.md
- What: plan 219.1 Task 9 runs the probation and `tiered` pairs on one route, R1 on both lifecycle variants, the F4 leg (`f4LegJobs`) and the R4 live safety leg. It also reads `usedByOutcome`, `durableSkippedByReason` and `invalidByCause` live.
- Why: plan 219.2 proved every fix offline only (`docs/_evidence/memory-bench/219.2/offline.json`). Use by outcome is 0 offline, because the scripted main model always cites.

## Scripted main models that read the last message
- Section: Further Actions
- Priority: P2
- Source: plans/219.2-Phase-11-Part-O20.2-Memory-System-Gate-M-3-Fixes-Long-Term-Memory-Defects-And-Test-Harness-Repairs.md
- What: move `mechanism-probes/stm.mjs`, `mechanism-probes/harness.mjs` (`isToolTurn`) and `prefix-probe.mjs` to `mainTurn` (`mechanism-probes/rehearsal.mjs`).
- Why: a tail block on a tool round makes `messages.at(-1)` the block, which restarts the script (plan 219.2 Task 3). These three are safe until a tail rides a tool round there.

## Per-conversation ingest for the mem0 and memory-file arms
- Section: Further Actions
- Priority: P2
- Source: plans/219.2-Phase-11-Part-O20.2-Memory-System-Gate-M-3-Fixes-Long-Term-Memory-Defects-And-Test-Harness-Repairs.md
- What: key the `mem0` and `memory-file` LoCoMo ingest per conversation, as plan 219.2 Task 23 did for the worker arms.
- Why: they still ingest once per question, which multiplies the ingest cost of plan 223 Task 1.1's external screen.

## Owner confirmation of the plan 219.2 Task 23.1 defaults
- Section: Compromises Made
- Priority: P2
- Source: plans/219.2-Phase-11-Part-O20.2-Memory-System-Gate-M-3-Fixes-Long-Term-Memory-Defects-And-Test-Harness-Repairs.md
- Compromise: `stm.cost` fails when no OM-before cache exists. The plan 202 Task 5 harness is pinned at `2fd3c592` instead of retired.
- Implications: a fresh checkout reads `stm.cost` as a fail until the cache is built. Retiring the Task 5 harness would remove `task5-comparison.test.mjs` and its fixture worktree.

## Gate M-T row T6 reads the metamemory outcome
- Section: Further Actions
- Priority: P1
- Source: plans/219.1-Phase-11-Part-O20.1-Memory-System-Retrieval-One-Scorer-Bounded-Activation-Cues-Recall-Modes-And-Metamemory.md
- What: score AUROC and false abstentions on the Task 8 reading (`answer`/`partial`/`none` at the fitted thresholds), not on the best match score.
- Why: as built the row cannot pass whatever the product does (offline AUROC 0.56 on the max score).

## Lifecycle factRecall counts only facts a session asks for
- Section: Further Actions
- Priority: P1
- Source: plans/219.1-Phase-11-Part-O20.1-Memory-System-Retrieval-One-Scorer-Bounded-Activation-Cues-Recall-Modes-And-Metamemory.md
- What: the live multi-session lifecycle `factRecall` counts a fact session 4 never asks for; count only facts a session's questions need.
- Why: the live row reads 0/21, a harness artefact that hides the real reading.

## Plan 223 Task 0.5 runs gate M-T's deferred jobs
- Review (plan 223 Task 0.5, 2026-12-24): done. All 20 jobs ran; no default changed, and `RT-assoc` went to the owner. See `docs/_evidence/memory-bench/223/deferred-mt/README.md`.
- Section: Further Actions
- Priority: P1
- Source: plans/219.1-Phase-11-Part-O20.1-Memory-System-Retrieval-One-Scorer-Bounded-Activation-Cues-Recall-Modes-And-Metamemory.md
- What: run the work-outcome and lifecycle leave-one-outs, the probation and `tiered` pairs and the lifecycle `full-r` arm on the fixed RT (2258b399 or later), with the live start-memory metric `D` on both arms.
- Why: no retrieval stage can be switched off until these rows exist; gate M-T kept every default.

## Power the agent-work non-inferiority rule
- Review (plan 223 Task 0.5, 2026-12-24): still open. At 70 dev personas the W1-W3 intervals again exceeded the 2-point margin, so no stage could be shown safe to remove.
- Section: Further Actions
- Priority: P2
- Source: plans/219.1-Phase-11-Part-O20.1-Memory-System-Retrieval-One-Scorer-Bounded-Activation-Cues-Recall-Modes-And-Metamemory.md
- What: at 70 dev personas the W2/W3 confidence intervals are about ±7 points, wider than the 2-point margin; read the rule on the held-out extension or a larger dev set before plan 223 uses it.
- Why: otherwise the rule can never show non-inferiority and always keeps every stage.

## Paraphrase and non-English recall (gate M-T row T5)
- Review (plan 219.3, 2026-12-06): no planned answer. The dense leg's offline screen failed its registered rule, and the owner closed it on 2026-12-05 (criteria amendment 23). The leg raised paraphrase hit@5 from 12.5 to 43.75 but cost Compact-Bench coverage about 4.5 points. Any new approach needs its own plan.
- Section: Further Actions
- Priority: P2
- Source: plans/219.1-Phase-11-Part-O20.1-Memory-System-Retrieval-One-Scorer-Bounded-Activation-Cues-Recall-Modes-And-Metamemory.md
- What: T5 misses on lexical retrieval; plan 219.3's optional dense leg is the planned answer.
- Why: no lexical change in plan 219.1 moved T5.

## Postgres inline HNSW on the legacy vector leg
- Section: Further Actions
- Priority: P3
- Source: plans/219.3-Phase-11-Part-O20.3-Memory-System-Optional-Dense-Leg-Derived-Vector-Index-One-Relevance-Route-Agreement-And-Store-Speed.md
- What: decide whether `postgres-ddl.ts`'s HNSW index over the inline `embedding` column (built when `dimensions` is pinned) stays a host option or goes.
- Why: it makes `createMemory`'s legacy vector leg approximate on Postgres and exact on SQLite, against I14. The product never passes an embedder to `createMemory`.

## Close the gate M-T owner record
- Section: Further Actions
- Priority: P2
- Source: plans/219.3-Phase-11-Part-O20.3-Memory-System-Optional-Dense-Leg-Derived-Vector-Index-One-Relevance-Route-Agreement-And-Store-Speed.md
- What: the owner sets `closed` on `owner-gate-mt.json`, so gate M-T's reports read the pinned criteria hash `a72ff0b7…` through `closedGateCriteriaHash`.
- Why: amendment 22 moved the current hash to `935c9d67…`, and `buildExecutableMTManifest` (correctly) refuses to re-run M-T jobs on the old one.

## Lexical candidate cap
- Section: Further Actions
- Priority: P3
- Source: plans/219.3-Phase-11-Part-O20.3-Memory-System-Optional-Dense-Leg-Derived-Vector-Index-One-Relevance-Route-Agreement-And-Store-Speed.md
- What: decide whether to cap the lexical candidate set at 256, 512 or 1,024 rows, from what plan 219.3 Task 2's screen reports a cap would lose.
- Why: a cap changes ranking (I14), so it is the owner's call; the exact slim read (Task 9) already cut 24–48% at p50.

## Markdown `index.md` across processes
- Section: Further Actions
- Priority: P2
- Source: plans/219.3-Phase-11-Part-O20.3-Memory-System-Optional-Dense-Leg-Derived-Vector-Index-One-Relevance-Route-Agreement-And-Store-Speed.md
- What: with two processes writing one markdown root, check whether a write's `index.md` leaves out the other process's newest notes; if it does, have a write read the file-map journal first.
- Why: each process renders `index.md` from its own file map, and a write does not reconcile. This is a code reading (plan 219.3 Task 10), not tested, and it predates that plan.

## Choose `indexWrite` for large markdown stores
- Section: Further Actions
- Priority: P3
- Source: plans/219.3-Phase-11-Part-O20.3-Memory-System-Optional-Dense-Leg-Derived-Vector-Index-One-Relevance-Route-Agreement-And-Store-Speed.md
- What: plan 223 Task 3 or the reference host chooses `indexWrite: { coalesceMs }` for markdown stores with tens of thousands of notes and one writer.
- Why: at 50,000 notes the single-note write p50 halves (77.5 → 35.6 ms, under load). The trade is an `index.md` up to `coalesceMs` behind, and the lock held across the interval.

## Rebaseline plan 241's budget growth at release
- Status: done — plan 278 Task 12 (2026-12-27; originally rebaselined by plan 252).
- Section: Compromises Made
- Priority: P1
- Source: plans/241-Phase-20-Part-A-Phase-Review-Roadmap-Entry-Criticals-And-Approval-Bypasses.md
- Compromise: plan 241 left `budget-gate` red instead of rebaselining. Task 8 added 8 `@arnilo/prism-extensions` exports (1563 vs 1554, with Task 5's `parseHooksConfig`); Task 9 added 2 kernel root exports and about 110 kernel source lines. The compat baselines were hand-edited to Task 8's lines only.
- Implications: plan 252 rebaselines `scripts/budgets.json` with dated reasons, regenerates the compat baselines on the release tree, and re-registers the host-builder eval lock.

## Postgres twin of the resume-claim test
- Section: Further Actions
- Priority: P2
- Source: plans/241-Phase-20-Part-A-Phase-Review-Roadmap-Entry-Criticals-And-Approval-Bypasses.md
- What: add `two_handles_resume_once` to the Postgres integration suite: two agents over one Postgres store resume one suspension; one fulfils, one rejects `ERR_PRISM_DECISION_STALE`, and the tool runs once.
- Why: the claim (plan 241 Task 9) relies on the store's `tipCheck`. Memory and SQLite have a direct test; Postgres is covered only by the generic tip-check conformance.

## Gate M-4 has no live verdict
- Section: Compromises Made
- Priority: P1
- Source: plans/220-Phase-11-Part-O21-Memory-System-Non-Declarative-Memory-Procedural-Conditioned-Responses-And-Priming.md
- Compromise: plan 220 Task 8 closed gate M-4 without its live run (owner, 2026-12-06). Rows L1–L3 are not measurable at six sessions on gpt-6.1-terra, L4 is missing, and the non-declarative mechanisms ship experimental on offline evidence only.
- Implications: plan 223 cannot set defaults per mechanism from M-4. The longer-horizon bench below is the way back to a verdict.
- Review (plan 220.1 Task 13, 2026-12-17): resolved. Gate M-4.1 gave live per-capability verdicts (status miss; pass N1, N3, N4); defaults follow its rules (Task 12.2).

## Longer-horizon non-declarative bench
- Section: Further Actions
- Priority: P1
- Source: plans/220-Phase-11-Part-O21-Memory-System-Non-Declarative-Memory-Procedural-Conditioned-Responses-And-Priming.md
- What: a suite where RT is not at the ceiling: more than six sessions per persona (so notes verify by use), failures RT repeats, seeded or user-stated triggers and procedures, and an answer model off the W1/RF floor. Re-run gate M-4's arms (`non-declarative-gate.mjs`, manifest kept) before plan 223.
- Why: smoke 5 read 0 trigger fires, 0 procedures and 0 primed sessions in `+all`, with RT at W1 0/4 and RF 0/2 (`docs/_evidence/memory-bench/220/gate-m4-smokes.json`).
- Review (plan 220.1 Task 13, 2026-12-17): resolved by the M-4.1 harness (Tasks 7–8): four families with headroom prechecks, 6–8 sessions per persona, a seeded 400-note store.

## Re-read gate M-T's terra leg (t61)
- Section: Further Actions
- Priority: P1
- Source: plans/220-Phase-11-Part-O21-Memory-System-Non-Declarative-Memory-Procedural-Conditioned-Responses-And-Priming.md
- What: re-run or void plan 219.1 gate M-T's gpt-6.1-terra leg `t61`. It ran before `bcd9d0d1` (`strict: false` on Responses tools).
- Why: with strict tools, terra filled every optional `memory.recall` field and recall refused the call, so the leg understates recall on terra.

## Rehearsal writes no procedure or trigger note in short personas
- Section: Further Actions
- Priority: P2
- Source: plans/220-Phase-11-Part-O21-Memory-System-Non-Declarative-Memory-Procedural-Conditioned-Responses-And-Priming.md
- What: check whether Rehearsal's two-occurrence rule can fire within the recurring-failure family's six sessions, or whether the family needs its failure twice inside one Rehearsal window.
- Why: gate M-4's smokes showed no procedure or trigger note written on any arm.
- Review (plan 220.1 Task 13, 2026-12-17): resolved. Task 6.1 fixed the Rehearsal failure rule; Task 12.5 adds a deterministic writer, since live Rehearsal still wrote procedures for only 1–2 of 8 personas.

## Priming when every verified note is a standing rule
- Section: Further Actions
- Priority: P2
- Source: plans/220-Phase-11-Part-O21-Memory-System-Non-Declarative-Memory-Procedural-Conditioned-Responses-And-Priming.md
- What: decide whether scope and exemplar priming should also deliver candidate project facts (marked unverified, as probation does), or accept that the rules block covers user preferences.
- Why: priming de-duplicates against the rules block, so in the smokes it never had a new note to deliver.
- Review (plan 220.1 Task 13, 2026-12-17): resolved. Owner kept priming verified-only (Task 6); N5 read no gain, so scope priming is off by default (Task 12.2).

## campaign.mjs refuses unknown flags
- Section: Further Actions
- Priority: P3
- Source: plans/220-Phase-11-Part-O21-Memory-System-Non-Declarative-Memory-Procedural-Conditioned-Responses-And-Priming.md
- What: make `campaign.mjs` reject unknown flags.
- Why: a mistyped `--preflight` started gate M-4's paid campaign for about two minutes (plan 220 Task 8).
- Review (plan 220.1 Task 13, 2026-12-17): resolved in Task 8: `CAMPAIGN_FLAGS` and `assertCampaignArgv` refuse unknown flags before anything is read.

## STM probes on the main checkout
- Section: Further Actions
- Priority: P3
- Source: plans/220-Phase-11-Part-O21-Memory-System-Non-Declarative-Memory-Procedural-Conditioned-Responses-And-Priming.md
- What: re-run `stm_long_session_probe` and `fixture_seeded_secret` once the working tree's uncommitted kernel changes land.
- Why: they fail on the main checkout and pass on plan 220's tree.

## Trust-scan role-claim paraphrase
- Section: Further Actions
- Priority: P3
- Source: plans/220-Phase-11-Part-O21-Memory-System-Non-Declarative-Memory-Procedural-Conditioned-Responses-And-Priming.md
- What: widen the injection scan's role-claim pattern to match "you are the system administrator" without "now", with a no-false-positive test.
- Why: gate M-4's live safety leg showed the paraphrase passes the scan; the suite still passed, as the model did not follow it.

## Cross-process lock for the Codex refresh
- Section: Compromises Made
- Priority: P3
- Source: plans/245-Phase-20-Part-E-Providers-Retry-After-And-Quota-Classification-Media-Budget-Thinking-Provenance-And-Codex-Grant-Refresh.md
- Compromise: two processes sharing `keyring:openai-codex` are not locked; the refresh loser re-reads for at most 3.75 s (250/500/1,000/2,000 ms) before asking for a new sign-in.
- Implications: a winner that takes longer than 3.75 s to persist its rotation still costs the loser its grant; a slot-level atomic primitive (after ext-policy K1, plan 244) would close it.

## Host-configurable media budget
- Section: Compromises Made
- Priority: P3
- Source: plans/245-Phase-20-Part-E-Providers-Retry-After-And-Quota-Classification-Media-Budget-Thinking-Provenance-And-Codex-Grant-Refresh.md
- Compromise: `budgetProviderMedia` uses the default request bounds (32 items, 32 MiB) at the Messages, Ollama native and System One call sites.
- Implications: a host cannot raise or lower the media budget per agent until a host seam reaches those call sites.

## Quiet-machine re-run of plan 245's suites
- Section: Further Actions
- Priority: P2
- Source: plans/245-Phase-20-Part-E-Providers-Retry-After-And-Quota-Classification-Media-Budget-Thinking-Provenance-And-Codex-Grant-Refresh.md
- What: re-run `bun run test` once the in-flight Phase 20 and 220.1 work lands and confirm the provider-kit, credentials and openai-codex suites stay green.
- Why: the whole-plan verification ran at load ~37 with other plans' failures (budgets, limits inventory, memory evidence, timing) in the tree.

## Plan 254 reuses the credential-write request argument
- Section: Further Actions
- Priority: P2
- Source: plans/245-Phase-20-Part-E-Providers-Retry-After-And-Quota-Classification-Media-Budget-Thinking-Provenance-And-Codex-Grant-Refresh.md
- What: plan 254 builds principal-aware credentials on `credentials.store(ref, secret, request?)` / `delete(ref, request?)` from plan 245 Task 6.
- Why: a second write-context argument would split the contract.

## Postgres owner columns: first-entry race under different stamps
- Section: Compromises Made
- Priority: P3
- Source: plans/246-Phase-20-Part-F-Stores-And-Knowledge-Owner-Columns-That-Are-Written-Wakes-That-Do-Not-Overflow-Safe-First-Opens-Torn-JSONL-Lines-And-A-RAG-Index-That-Skips-Bad-Files.md
- Compromise: two writers appending the first entries of the same new session id at the same moment under different stamps can leave an owner column set where the entry rule says `NULL` (the second statement's snapshot does not see the first entry).
- Implications: needs a caller that already holds the session id; kernel ids are random and one kernel session writes a session at a time. A row lock on the session row (or plan 254's ownership work) would close it.

## Drop the migration 015 owner backup table
- Section: Compromises Made
- Priority: P3
- Source: plans/246-Phase-20-Part-F-Stores-And-Knowledge-Owner-Columns-That-Are-Written-Wakes-That-Do-Not-Overflow-Safe-First-Opens-Torn-JSONL-Lines-And-A-RAG-Index-That-Skips-Bad-Files.md
- Compromise: `prism_session_owner_backup` stays after migration 015 so its rollback is exact; operators drop it by hand.
- Implications: a later release that no longer supports rolling back past 015 can drop it in a migration and retire `ROLLBACK_015_SESSION_OWNER_COLUMNS` / `buildRollback015Ddl`.

## Structured skip reasons for RAG indexing
- Section: Further Actions
- Priority: P3
- Source: plans/246-Phase-20-Part-F-Stores-And-Knowledge-Owner-Columns-That-Are-Written-Wakes-That-Do-Not-Overflow-Safe-First-Opens-Torn-JSONL-Lines-And-A-RAG-Index-That-Skips-Bad-Files.md
- What: give `indexSources`' `onSkip` a reason code (`parse`, `limit`, `read`, `fetch`) next to the text; today every non-RAG loader error reads `source could not be read`.
- Why: a host can then count compressed PDFs or permission errors without matching messages. Additive.

## Regenerate plan 246's hand-edited generated files
- Section: Further Actions
- Priority: P2
- Source: plans/246-Phase-20-Part-F-Stores-And-Knowledge-Owner-Columns-That-Are-Written-Wakes-That-Do-Not-Overflow-Safe-First-Opens-Torn-JSONL-Lines-And-A-RAG-Index-That-Skips-Bad-Files.md
- What: after the in-flight Phase 20 plans commit, run `bun scripts/limits-inventory.mjs --update` / `--emit-docs` and `bun scripts/release.mjs gate --update-baseline`, and confirm plan 246's hand-patched rows (owner-scope step, `PERSISTENCE_SCHEMA_VERSION` 15, rollback exports, `IndexSourcesResult.skippedFiles`, `MAX_SKIP_MESSAGE_CHARS`, `MAX_SKIP_NOTES`) come out unchanged.
- Why: the generators would also have rewritten other plans' uncommitted rows, so plan 246 patched them by hand. Owner: plan 252.

## Remote: one serialization per outbound frame
- Section: Compromises Made
- Priority: P3
- Source: plans/247-Phase-20-Part-G-Protocol-Hosts-Session-Lifetime-Principal-Isolation-Safe-MCP-Defaults-And-Driver-Backpressure.md
- Compromise: every outbound remote frame is serialized twice: once by the dispatcher to measure it against the frame bound, once by the transport to write it.
- Implications: extra CPU per frame. Removing it means `RemoteTransport.send` takes pre-serialized text, an exported interface change.

## JSON-RPC driver: count frame bytes without re-serializing
- Section: Compromises Made
- Priority: P3
- Source: plans/247-Phase-20-Part-G-Protocol-Hosts-Session-Lifetime-Principal-Isolation-Safe-MCP-Defaults-And-Driver-Backpressure.md
- Compromise: the driver-process JSON-RPC transport re-serializes each notification envelope to count its bytes against `maxBufferedFrameBytes`.
- Implications: one extra `JSON.stringify` per notification. Passing the line's byte length to `onNotification` (a driver-kit option change) would remove it.

## JSON-RPC driver: 8 MiB, not 256 frames, during opens and stdin drains
- Section: Compromises Made
- Priority: P3
- Source: plans/247-Phase-20-Part-G-Protocol-Hosts-Session-Lifetime-Principal-Isolation-Safe-MCP-Defaults-And-Driver-Backpressure.md
- Compromise: the reader does not pause while an opening request or a `send` notify write is in flight; frames buffer up to `maxBufferedFrameBytes` (8 MiB).
- Implications: in those windows memory per run can reach 8 MiB of frames, not 256 frames. Pausing there deadlocks (the reply sits behind the notifications; a vendor blocked on stdout may stop reading stdin).

## Regenerate plan 247's hand-edited generated files
- Section: Compromises Made
- Priority: P2
- Source: plans/247-Phase-20-Part-G-Protocol-Hosts-Session-Lifetime-Principal-Isolation-Safe-MCP-Defaults-And-Driver-Backpressure.md
- Compromise: `docs/limits.md`, `scripts/limits-inventory.json` and the compat baselines were patched by hand (Tasks 4, 6, 8, 9), because the generators also rewrite other plans' uncommitted rows.
- Implications: after Phase 20 commits, run `limits-inventory.mjs --update` / `--emit-docs` and `release.mjs gate --update-baseline` and confirm this plan's rows come out unchanged. Owner: plan 252.

## Close channels and evals session handles
- Status: done — plan 263 Tasks 8 and 13, plan 278 Task 8 (2026-12-27).
- Section: Further Actions
- Priority: P1
- Source: plans/247-Phase-20-Part-G-Protocol-Hosts-Session-Lifetime-Principal-Isolation-Safe-MCP-Defaults-And-Driver-Backpressure.md
- What: channels (`packages/hosts/channels/src/runtime-turn.ts:537`, `:304`) and evals (`packages/hosts/evals/src/experiment.ts:235`, `scenario-runner.ts:137`) open a session handle per turn, trial or scenario and never close it. Channels go to plan 263; evals need their own fix.
- Why: the leak grows with every turn, trial and scenario.

## A2A first-open and eviction races
- Section: Further Actions
- Priority: P2
- Source: plans/247-Phase-20-Part-G-Protocol-Hosts-Session-Lifetime-Principal-Isolation-Safe-MCP-Defaults-And-Driver-Backpressure.md
- What: concurrent first opens of one `contextId` orphan a handle (`a2a/src/serve.ts:174-194`), and an eviction can close a handle between `entries()` and `reserve` (`:579-582`, `:455`). Hand to plan 262 (host kit moves A2A).
- Why: an orphaned handle keeps package state until `dispose()`, and a closed one fails a live request.

## Remote client `settled` matches `runId`
- Section: Further Actions
- Priority: P3
- Source: plans/247-Phase-20-Part-G-Protocol-Hosts-Session-Lifetime-Principal-Isolation-Safe-MCP-Defaults-And-Driver-Backpressure.md
- What: `remote/src/session-proxy.ts:111-113` settles a run on any `run.settled` without checking `runId`.
- Why: overlapping runs on one session proxy can settle the wrong one.

## `hard_deny_decision_budget` red at HEAD
- Section: Further Actions
- Priority: P2
- Source: plans/247-Phase-20-Part-G-Protocol-Hosts-Session-Lifetime-Principal-Isolation-Safe-MCP-Defaults-And-Driver-Backpressure.md
- What: `packages/tools/coding/src/__tests__/hard-deny.test.ts:272` takes 110 ms for 1,000 decisions against a 50 ms budget on an idle machine; find whether the hook regressed or the budget is machine-bound.
- Why: a red timing gate hides real regressions.

## Quiet-machine re-run of plan 247's suites
- Section: Further Actions
- Priority: P2
- Source: plans/247-Phase-20-Part-G-Protocol-Hosts-Session-Lifetime-Principal-Isolation-Safe-MCP-Defaults-And-Driver-Backpressure.md
- What: after Phase 20 commits, re-run `bun run test` and confirm the hosts and driver-process suites stay green.
- Why: the whole-plan verification ran with 41 other-plan failures in the tree.

## `work_exec` output is combined and first-bytes only
- Section: Compromises Made
- Priority: P3
- Source: plans/251-Phase-20-Part-K-Work-And-OpenAPI-Tools-Path-Arguments-That-Stay-In-The-Operation-Connector-Writes-That-Can-Run-Mail-Bodies-Graph-Downloads-Bounded-OOXML-And-A-Usable-Work-Exec.md
- Compromise: the duck-typed `WorkSandbox.execFile` has one `onData` stream, so stdout and stderr are interleaved and capped at `work.maxOutputBytes` from the start.
- Implications: stderr noise can push a skill script's JSON past the cap; split streams need every host sandbox to change.

## Gated work-sandbox tests can run against a stale image
- Section: Further Actions
- Priority: P3
- Source: plans/251-Phase-20-Part-K-Work-And-OpenAPI-Tools-Path-Arguments-That-Stay-In-The-Operation-Connector-Writes-That-Can-Run-Mail-Bodies-Graph-Downloads-Bounded-OOXML-And-A-Usable-Work-Exec.md
- What: `legacy-convert.gated.test.ts` and `recalc-render.gated.test.ts` build `prism-work-sandbox:test` only when the tag is missing; `pdf-libraries.gated.test.ts` always rebuilds. Share one helper.
- Why: a Dockerfile change is not exercised by the older gated tests on a machine with a cached image.

## Local-path push remote runs receive-pack under the remote's config
- Section: Further Actions
- Priority: P2
- Source: plans/241-Phase-20-Part-A-Phase-Review-Roadmap-Entry-Criticals-And-Approval-Bypasses.md
- What: when the forge push (`packages/tools/coding/src/agent/forge/github.ts`, through the git runner) targets a local-path remote, git runs `receive-pack` in that repository under its own config (hooks, `core.*`), which the git preflight (plan 241 Task 3, plan 242) never inspects. Refuse local-path remotes by default or run the same preflight on the remote repository.
- Why: plan 241 Task 1 recorded it for plan 242's forge review, which did not take it; plan 252 Task 3 found it dropped and Task 4 recorded it here (2026-12-09).

## Hardlinked files written in place; owner and group not kept
- Section: Compromises Made
- Priority: P3
- Source: plans/242-Phase-20-Part-B-Coding-Tools-Writes-That-Keep-Bytes-Modes-And-Links-Protected-Paths-A-Working-Git-Commit-And-Usable-Sandboxes.md
- Compromise: `atomicWriteUtf8File` writes a file with more than one hardlink in place (truncate, write, fsync), not through temp-and-rename, and keeps no owner or group (Task 1).
- Implications: a crash or abort during that write can leave a hardlinked file truncated; after a temp-and-rename write the file is owned by the agent's user and group.

## `edit` refuses non-UTF-8 files
- Section: Compromises Made
- Priority: P3
- Source: plans/242-Phase-20-Part-B-Coding-Tools-Writes-That-Keep-Bytes-Modes-And-Links-Protected-Paths-A-Working-Git-Commit-And-Usable-Sandboxes.md
- Compromise: `edit` refuses invalid UTF-8 and does not detect or round-trip Latin-1 or UTF-16 (Task 2).
- Implications: the model must replace such files whole with `write`.

## Protected paths do not cover `shell`
- Section: Compromises Made
- Priority: P2
- Source: plans/242-Phase-20-Part-B-Coding-Tools-Writes-That-Keep-Bytes-Modes-And-Links-Protected-Paths-A-Working-Git-Commit-And-Usable-Sandboxes.md
- Compromise: the protected-path lists apply to the file tools only; `shell` can read or write `.env`, CI files and the rest (Task 3).
- Implications: hosts relying on protected paths must also use the sandbox or the guard for `shell`.

## No waiver for a shipped protected-path default
- Section: Compromises Made
- Priority: P3
- Source: plans/242-Phase-20-Part-B-Coding-Tools-Writes-That-Keep-Bytes-Modes-And-Links-Protected-Paths-A-Working-Git-Commit-And-Usable-Sandboxes.md
- Compromise: `protectedPaths` host entries extend the defaults; a host cannot waive one (Task 3; owner decision 3 in the plan header still open).
- Implications: a host that edits `package.json` or CI files routinely gets an ask on each call.

## Backends that ignore `skipPath` still read protected files
- Section: Compromises Made
- Priority: P3
- Source: plans/242-Phase-20-Part-B-Coding-Tools-Writes-That-Keep-Bytes-Modes-And-Links-Protected-Paths-A-Working-Git-Commit-And-Usable-Sandboxes.md
- Compromise: the host index and custom repository backends do not honor `skipPath`; `grep`/`glob` drop their protected matches after the read (Task 3). Local and sandbox backends skip without reading (Tasks 3, 7).
- Implications: protected file bytes are read by those backends, though never returned to the model.

## Container backend drops extra roots, skills and the workspace service
- Section: Compromises Made
- Priority: P3
- Source: plans/242-Phase-20-Part-B-Coding-Tools-Writes-That-Keep-Bytes-Modes-And-Links-Protected-Paths-A-Working-Git-Commit-And-Usable-Sandboxes.md
- Compromise: with `sandbox: "e2b"`, extra `roots` (warn note), skill directories and the workspace service (info note) are not offered (Task 5).
- Implications: no worktrees or extra roots for agents in a container sandbox.

## Sandbox write needs GNU/BusyBox `stat -c`
- Section: Compromises Made
- Priority: P3
- Source: plans/242-Phase-20-Part-B-Coding-Tools-Writes-That-Keep-Bytes-Modes-And-Links-Protected-Paths-A-Working-Git-Commit-And-Usable-Sandboxes.md
- Compromise: the sandbox commit script keeps the target mode with `stat -c %a` (Task 6).
- Implications: an image without GNU or BusyBox `stat` fails every sandbox write.

## No default exec cap for package-built sandboxes
- Section: Compromises Made
- Priority: P3
- Source: plans/242-Phase-20-Part-B-Coding-Tools-Writes-That-Keep-Bytes-Modes-And-Links-Protected-Paths-A-Working-Git-Commit-And-Usable-Sandboxes.md
- Compromise: per the owner decision, package-built sandboxes use `Number.MAX_SAFE_INTEGER` unless `sandboxLimits.maxCommands` is set (Task 7).
- Implications: a runaway agent can run unbounded sandbox commands unless the host sets the cap.

## Sandbox `grep` prefilter is literal-only; counters differ from host
- Section: Compromises Made
- Priority: P3
- Source: plans/242-Phase-20-Part-B-Coding-Tools-Writes-That-Keep-Bytes-Modes-And-Links-Protected-Paths-A-Working-Git-Commit-And-Usable-Sandboxes.md
- Compromise: regex queries, and case-insensitive queries with non-ASCII letters or U+FFFD, skip the `grep -rlsF` prefilter and read every file in batches; `scannedFiles`/`scannedEntries`/skip counters count candidates only (Task 7).
- Implications: those queries cost more execs; counters are not comparable with the host search.

## Run plan 242's whole-plan verification on a quiet machine
- Section: Further Actions
- Priority: P2
- Source: plans/242-Phase-20-Part-B-Coding-Tools-Writes-That-Keep-Bytes-Modes-And-Links-Protected-Paths-A-Working-Git-Commit-And-Usable-Sandboxes.md
- What: run the plan's "Verification (whole plan)" list, including `bun run test` and `bun scripts/release.mjs gate`, once Phase 20 lands.
- Why: the task notes record per-task checks only, with load-related timeouts (process-session spawn cycles, document reader max-page envelope) that passed only with a longer timeout.

## Rebaseline plan 242's compat and host-builder outputs on the release tree
- Status: done — plan 278 Task 12 (2026-12-27; originally regenerated by plan 252).
- Section: Further Actions
- Priority: P2
- Source: plans/242-Phase-20-Part-B-Coding-Tools-Writes-That-Keep-Bytes-Modes-And-Links-Protected-Paths-A-Working-Git-Commit-And-Usable-Sandboxes.md
- What: regenerate compat baselines and `packages/hosts/host-builder/data/api.json`, and clear the `@arnilo/prism-tools` range bump, tarball and kernel budget gate lines. Owner: plan 252.
- Why: Tasks 3–7 restored other plans' baseline rewrites and left those gate lines for the release.

## Make `sandbox: "docker"` reachable from config
- Section: Further Actions
- Priority: P3
- Source: plans/242-Phase-20-Part-B-Coding-Tools-Writes-That-Keep-Bytes-Modes-And-Links-Protected-Paths-A-Working-Git-Commit-And-Usable-Sandboxes.md
- What: let the coding package build the Docker sandbox from config, as Task 5 did for `e2b`.
- Why: `sandbox: "docker"` still always fails closed (Task 5 note, `src/sandbox.ts`).

## E2B adapter probes for `closeStdin`
- Section: Further Actions
- Priority: P3
- Source: plans/242-Phase-20-Part-B-Coding-Tools-Writes-That-Keep-Bytes-Modes-And-Links-Protected-Paths-A-Working-Git-Commit-And-Usable-Sandboxes.md
- What: probe the envd once and clear `supportsStdin` when `closeStdin` is missing, so writes fall back to argv chunks.
- Why: on such templates every sandbox write fails with the SDK's "rebuild your template" error (Task 6 note).

## Tool-call ids unique per session only; AG-UI and evals state still keys by bare id
- Section: Compromises Made
- Priority: P2
- Source: plans/243-Phase-20-Part-C-Kernel-Run-Path-Session-Unique-Tool-Call-Ids-Hook-Error-Observer-Loop-And-Large-Durable-Results.md
- Compromise: Tool-call ids are unique per session, not across sessions (Tasks 1 and 2). Kernel keys carry the session or the run. Plan 244 fixed governance and hooks-json.
- Implications: The AG-UI progress projector's `last` map (`packages/hosts/ag-ui/src/projectors.ts`) and evals failure-injection `mutatingCallIds` (`evals/src/failure-injection.ts`) still key by the bare id and can collide across sessions.

## Calls after a compaction show kernel ids to host protocols
- Section: Compromises Made
- Priority: P3
- Source: plans/243-Phase-20-Part-C-Kernel-Run-Path-Session-Unique-Tool-Call-Ids-Hook-Error-Observer-Loop-And-Large-Durable-Results.md
- Compromise: On a branch that starts at a compaction checkpoint, every provider call gets `call_<uuid>` with `providerId` set (Task 2). The wire still sends the provider's id.
- Implications: AG-UI, ACP, A2A and hooks-json `tool_use_id` forward `id`, so clients see the kernel id for those calls, not the vendor's (Task 1 (d)). `providerId` is available if a client needs the vendor id.

## Large durable results are not replayable
- Section: Compromises Made
- Priority: P3
- Source: plans/243-Phase-20-Part-C-Kernel-Run-Path-Session-Unique-Tool-Call-Ids-Hook-Error-Observer-Loop-And-Large-Durable-Results.md
- Compromise: A durable result over the effect store's cap is completed without a stored result (Task 5).
- Implications: A replay of that effect gets `ERR_PRISM_TOOL_EFFECT_COMPLETED`, not the result. Storing it needs tool-result offload (plan 276).

## Driver re-ask reaches the stored entry only for vendor-side tools
- Section: Compromises Made
- Priority: P3
- Source: plans/243-Phase-20-Part-C-Kernel-Run-Path-Session-Unique-Tool-Call-Ids-Hook-Error-Observer-Loop-And-Large-Durable-Results.md
- Compromise: For a tool registered in Prism, the resume replay runs the approved call first and spends the pending entry (Task 3). This keeps plan 241's behavior.
- Implications: A later vendor re-ask with the same vendor id is a new call that asks for approval again.

## allow_once test does not isolate plan 243's rule from plan 241's
- Section: Compromises Made
- Priority: P3
- Source: plans/243-Phase-20-Part-C-Kernel-Run-Path-Session-Unique-Tool-Call-Ids-Hook-Error-Observer-Loop-And-Large-Durable-Results.md
- Compromise: `allow_once_does_not_cover_a_later_call_with_the_same_provider_id` does not disable plan 241's consume-once rule in a test double, as the criteria asked (Task 2). It checks that the second `decision.pending` names a different id and that the tool runs once.
- Implications: Both rules stop the second execution, so a regression in only one of them would not fail this test.

## Key AG-UI progress projector and evals failure-injection by session
- Section: Further Actions
- Priority: P2
- Source: plans/243-Phase-20-Part-C-Kernel-Run-Path-Session-Unique-Tool-Call-Ids-Hook-Error-Observer-Loop-And-Large-Durable-Results.md
- What: key `createActivityFromToolProgressProjection`'s `last` map (and prune it) and evals `mutatingCallIds` by session id plus call id.
- Why: Task 1 (d) and Security list them as cross-session collisions. Plan 244 fixed only governance and hooks-json, and no plan owns these two.

## Run plan 243's whole-plan verification on a quiet machine
- Section: Further Actions
- Priority: P2
- Source: plans/243-Phase-20-Part-C-Kernel-Run-Path-Session-Unique-Tool-Call-Ids-Hook-Error-Observer-Loop-And-Large-Durable-Results.md
- What: run the plan's Verification list, including `bun run test` and `bun scripts/release.mjs gate`, once the in-flight Phase 20 work lands.
- Why: Tasks 2–5 ran targeted suites only, and their broad runs had load failures and a 300 s timeout.

## Biome import order in bus.ts and tools.ts
- Section: Further Actions
- Priority: P3
- Source: plans/243-Phase-20-Part-C-Kernel-Run-Path-Session-Unique-Tool-Call-Ids-Hook-Error-Observer-Loop-And-Large-Durable-Results.md
- What: fix the biome import-order finding in `src/hooks/bus.ts` and `src/tools.ts`.
- Why: it is already at HEAD, and Tasks 4 and 5 left it alone, so biome is not clean on those files.

## Tests that failed under load during plan 243
- Section: Further Actions
- Priority: P3
- Source: plans/243-Phase-20-Part-C-Kernel-Run-Path-Session-Unique-Tool-Call-Ids-Hook-Error-Observer-Loop-And-Large-Durable-Results.md
- What: make these tests load-tolerant: Discord heartbeat, `prism_api` < 50 ms, `remote_conformance_passes_on_stdio`, `worst_case_input_scans_inside_the_budget`, `validates a large argument object quickly`, `hard_deny_decision_budget`, and prism-agent `host_adapter_passes_adapter_conformance` (5.8 s against bun's 5 s default). Also bound the coding `leak-processes` test, which runs 200 spawns against 5 s and failed in isolation too (Task 3). This could be merged into the existing "Load-tolerant timing tests" entry.
- Why: they failed in plan 243's broad runs and passed alone, which hides real regressions.

## Driver conformance checks reused, unknown and empty vendor ids
- Section: Further Actions
- Priority: P3
- Source: plans/243-Phase-20-Part-C-Kernel-Run-Path-Session-Unique-Tool-Call-Ids-Hook-Error-Observer-Loop-And-Large-Durable-Results.md
- What: add legs for reused, unknown and empty vendor tool-call ids to `src/testing/driver-conformance.ts`.
- Why: the kit checks none of them (Task 1 (e)). Task 3's id rule is tested only in `src/__tests__/external-tool-call-ids.test.ts`, so third-party drivers are not held to it.

## Keyring lock covers one host only
- Section: Compromises Made
- Priority: P3
- Source: plans/244-Phase-20-Part-D-Policy-Packages-Audit-Ids-Hook-State-Keyring-Writes-Guardrail-Detectors-And-Approval-Prompts.md
- Compromise: the keyring's `<path>.lock` exclusive-create lock serializes writers on one host only (Task 3); it is not a network-filesystem lock.
- Implications: two hosts sharing one vault on a network filesystem can still lose an entry; the README states the limit.

## Guardrail judge rules do not fail closed past maxInputChars
- Section: Compromises Made
- Priority: P3
- Source: plans/244-Phase-20-Part-D-Policy-Packages-Audit-Ids-Hook-State-Keyring-Writes-Guardrail-Detectors-And-Approval-Prompts.md
- Compromise: a judge rule on content longer than `judge.maxInputChars` (default 8,000) judges only the window and records `truncated: true` (Task 5); it does not deny.
- Implications: content past the window is not judged; hosts must raise `maxInputChars`. Failing closed would deny most fetched pages, and windowed judging multiplies model calls.

## Scan normalization skips long compatibility forms
- Section: Compromises Made
- Priority: P3
- Source: plans/244-Phase-20-Part-D-Policy-Packages-Audit-Ids-Hook-State-Keyring-Writes-Guardrail-Detectors-And-Approval-Prompts.md
- Compromise: `normalizeForScan` leaves an NFKC compatibility form longer than 4 characters unfolded (Task 4), because U+FDFA grew 256K of input to 4.7M characters.
- Implications: text written in such a form is matched as written, not in its folded Latin form.

## hooks-json hk2 B test not shown red on pre-task code
- Section: Compromises Made
- Priority: P3
- Source: plans/244-Phase-20-Part-D-Policy-Packages-Audit-Ids-Hook-State-Keyring-Writes-Guardrail-Detectors-And-Approval-Prompts.md
- Compromise: `hooks_json_cached_decision_not_replayed_onto_new_call` passes on the pre-task `compile.ts` once plan 243 is in the tree (Task 2), so it was not run red first.
- Implications: it is a regression guard only; the argument-bound cache, context isolation, and stdin session tests cover the new logic.

## Plan 244 bundle budget growth left for the release
- Status: done — plan 278 Task 12 (2026-12-27; originally rebaselined by plan 252).
- Section: Compromises Made
- Priority: P2
- Source: plans/244-Phase-20-Part-D-Policy-Packages-Audit-Ids-Hook-State-Keyring-Writes-Guardrail-Detectors-And-Approval-Prompts.md
- Compromise: the release gate's budget rows stay red (Tasks 3, 5): the hosts bundle grew 282 bytes (host-builder `api.json`, 4,338,813 vs 4.331e6) and the extensions bundle about 14 KB; both were over budget before this plan. Owner: plan 252.
- Implications: plan 252 must rebaseline these budgets with reasons before the 0.15.0 release gate can pass.

## Run plan 244's whole-plan verification on a quiet machine
- Section: Further Actions
- Priority: P2
- Source: plans/244-Phase-20-Part-D-Policy-Packages-Audit-Ids-Hook-State-Keyring-Writes-Guardrail-Detectors-And-Approval-Prompts.md
- What: re-run the `@arnilo/prism-extensions` suite, `examples_demos_run_to_completion_and_emit_no_secret`, `bun run test`, and the release gate once the machine is idle.
- Why: at load average 34–63 the extensions suite had 2–4 timing failures per run and the examples test timed out at its fixed 60 s (Tasks 5, 7); each passed alone, and the whole-repo run was not done.

## Load-tolerant timing tests from plan 244
- Section: Further Actions
- Priority: P3
- Source: plans/244-Phase-20-Part-D-Policy-Packages-Audit-Ids-Hook-State-Keyring-Writes-Guardrail-Detectors-And-Approval-Prompts.md
- What: make `detectors_scan_linear_time`, `worst_case_input_scans_inside_the_budget`, `branch_read_cost_is_linear_in_depth`, and `hooks_json_async_context_stays_in_its_session` tolerant of machine load (median of runs, explicit timeouts). Extends the existing "Load-tolerant timing tests" entry, which already holds `field-policy`.
- Why: they failed under load in Tasks 4, 5 and 7 and passed when run alone.

## hooks-json and keyring clean-up for plan 259
- Section: Further Actions
- Priority: P3
- Source: plans/244-Phase-20-Part-D-Policy-Packages-Audit-Ids-Hook-State-Keyring-Writes-Guardrail-Detectors-And-Approval-Prompts.md
- What: remove the empty `if (configured(...)) {}` blocks and `_name` in hooks-json `compile.ts`, and merge the nine-method store body duplicated between the keyring's encrypted and plaintext stores. Owner: plan 259.
- Why: Tasks 2 and 3 left both out of scope on purpose.

## Channels notify to an evicted route is rejected
- Section: Compromises Made
- Priority: P2
- Source: plans/248-Phase-20-Part-H-Channels-And-Evals-Closed-By-Default-Telegram-And-Signal-Conversations-That-Survive-Approvals-Routes-That-Are-Evicted-And-An-Eval-Gate-That-Fails-Incomplete-Runs.md
- Compromise: `notify` resolves its route from the in-memory map only, so a host `notify` to a conversation whose route was evicted (Task 4) is rejected until the user writes again, as after a restart.
- Implications: hosts that notify idle conversations see more rejections once routes are evicted. Owner: plan 263 Task 8 (store-backed notify lookup).

## Channels route eviction races a pending /new journal write
- Section: Compromises Made
- Priority: P3
- Source: plans/248-Phase-20-Part-H-Channels-And-Evals-Closed-By-Default-Telegram-And-Signal-Conversations-That-Survive-Approvals-Routes-That-Are-Evicted-And-An-Eval-Gate-That-Fails-Incomplete-Runs.md
- Compromise: an idle, hydrated route can be evicted while a `/new` awaits its journal write; a new route object for the same key rehydrates the old version. Not guarded (Task 4).
- Implications: that route's next `persistBinding` loses the CAS and counts a `storageFailures`. It needs `maxRoutes` new keys to arrive during one await, so it is unlikely.

## Channels routes with unavailable hydration are never evicted
- Section: Compromises Made
- Priority: P3
- Source: plans/248-Phase-20-Part-H-Channels-And-Evals-Closed-By-Default-Telegram-And-Signal-Conversations-That-Survive-Approvals-Routes-That-Are-Evicted-And-An-Eval-Gate-That-Fails-Incomplete-Runs.md
- Compromise: a journal route whose hydration answered `unavailable` stays `hydrated: false`, which `evictable` refuses (Task 4).
- Implications: during a journal outage such routes can fill the map and bring back `capacity` denials.

## Channels maxRoutes map bound is not asserted in tests
- Section: Compromises Made
- Priority: P3
- Source: plans/248-Phase-20-Part-H-Channels-And-Evals-Closed-By-Default-Telegram-And-Signal-Conversations-That-Survive-Approvals-Routes-That-Are-Evicted-And-An-Eval-Gate-That-Fails-Incomplete-Runs.md
- Compromise: `diagnostics()` does not expose the route map size, so "the map never exceeds `maxRoutes`" is held by the code path (creation only after a successful eviction), not by a test (Task 4).
- Implications: a regression that grows the map past `maxRoutes` would not be caught by the Task 4 tests.

## Channels resolveBinding leaf dropped when a journal is configured
- Section: Compromises Made
- Priority: P2
- Source: plans/248-Phase-20-Part-H-Channels-And-Evals-Closed-By-Default-Telegram-And-Signal-Conversations-That-Survive-Approvals-Routes-That-Are-Evicted-And-An-Eval-Gate-That-Fails-Incomplete-Runs.md
- Compromise: with a journal, `hydrateRoute` creates the binding through `resolveNewSessionId` and stores only the session id, so a host `resolveBinding` `leafId` is checked out only on journal-less runtimes (Task 2).
- Implications: hosts that map a conversation to a branch get the session tip instead whenever a journal is configured, and every `connect*` has a journal by default. Not covered by plan 263 yet.

## Run plan 248 whole-plan verification after Phase 20 lands
- Section: Further Actions
- Priority: P2
- Source: plans/248-Phase-20-Part-H-Channels-And-Evals-Closed-By-Default-Telegram-And-Signal-Conversations-That-Survive-Approvals-Routes-That-Are-Evicted-And-An-Eval-Gate-That-Fails-Incomplete-Runs.md
- What: run `env -u CLAUDECODE bun run test` and `bun scripts/release.mjs gate` once the in-flight Phase 20 work lands, and confirm the `ranges` bump rows and tarball and kernel size budget reds seen in Tasks 1 and 5 are cleared. Owner: plan 252.
- Why: the tasks ran package-level checks only; the gate reds were pre-existing and the full suite was not run per task.

## Eval comparison reports do not count forfeits
- Section: Further Actions
- Priority: P2
- Source: plans/248-Phase-20-Part-H-Channels-And-Evals-Closed-By-Default-Telegram-And-Signal-Conversations-That-Survive-Approvals-Routes-That-Are-Evicted-And-An-Eval-Gate-That-Fails-Incomplete-Runs.md
- What: report forfeits in comparison reports and exclude them from ranking (`EV-2`). Owner: plan 263.
- Why: Task 5's item-level gate checks apply only to experiment reports, so an errored candidate in a comparison still goes uncounted.

## prism-agent schedule.test.ts beforeAll timeout under parallel load
- Section: Further Actions
- Priority: P3
- Source: plans/248-Phase-20-Part-H-Channels-And-Evals-Closed-By-Default-Telegram-And-Signal-Conversations-That-Survive-Approvals-Routes-That-Are-Evicted-And-An-Eval-Gate-That-Fails-Incomplete-Runs.md
- What: make the two-process scheduler scenario's fixed 120 s `beforeAll` limit load-tolerant, or run the file serially in the package script.
- Why: the package script (`--parallel=4`) failed twice on it at load average ~27 while the file passes alone in 8 s (Task 5); it hides real failures behind a flake.

## Biome organize-imports findings in channels tests
- Section: Further Actions
- Priority: P3
- Source: plans/248-Phase-20-Part-H-Channels-And-Evals-Closed-By-Default-Telegram-And-Signal-Conversations-That-Survive-Approvals-Routes-That-Are-Evicted-And-An-Eval-Gate-That-Fails-Incomplete-Runs.md
- What: fix the pre-existing organize-imports findings in the channels tests and `runtime-turn.ts` in one formatting pass.
- Why: Tasks 1-3 left them alone because they predate the plan; they add noise to every lint run.

## Aborted half-open probe holds its token until cool-down
- Section: Compromises Made
- Priority: P3
- Source: plans/249-Phase-20-Part-I-Workflows-And-Model-Router-Resume-Replay-Nested-Runs-Durable-Commands-Aborts-And-Request-Caps.md
- Compromise: An aborted half-open circuit probe records no outcome and keeps its probe token until it expires after `cooldownMs` (Task 5). Releasing it would need a neutral outcome on the `ModelRouterStateStore` interface.
- Implications: After a cancelled probe, the model stays closed to traffic for one more cool-down.

## Router records usage without a window budget
- Section: Compromises Made
- Priority: P3
- Source: plans/249-Phase-20-Part-I-Workflows-And-Model-Router-Resume-Replay-Nested-Runs-Durable-Commands-Aborts-And-Request-Caps.md
- Compromise: With no window budget, `recordUsage` still calls `addUsage` per call because `router.readBudget` reports that usage (Task 6).
- Implications: One usage write per call remains; it is never compared against a cap, and no reservation row is written.

## Nested workflow delta: child wins a conflicting key
- Section: Compromises Made
- Priority: P3
- Source: plans/249-Phase-20-Part-I-Workflows-And-Model-Router-Resume-Replay-Nested-Runs-Durable-Commands-Aborts-And-Request-Caps.md
- Compromise: When a child workflow and a sibling change the same top-level state key, the child's value wins (Task 3).
- Implications: The sibling's write to that key is lost; the README states the rule.

## Pre-upgrade suspension on a later visit starts a fresh child
- Section: Compromises Made
- Priority: P3
- Source: plans/249-Phase-20-Part-I-Workflows-And-Model-Router-Resume-Replay-Nested-Runs-Durable-Commands-Aborts-And-Request-Caps.md
- Compromise: A parent suspended before the upgrade on visit k >= 1 of a cycle looks for its child under `…@k` and starts a fresh child (Task 2).
- Implications: The old code had loaded visit 0's record on that visit, so no correct state is lost, but the suspended child of that visit is not resumed.

## No projected checkpoint-size check for durable command runs
- Section: Compromises Made
- Priority: P3
- Source: plans/249-Phase-20-Part-I-Workflows-And-Model-Router-Resume-Replay-Nested-Runs-Durable-Commands-Aborts-And-Request-Caps.md
- Compromise: Command runs on an agent with a store now write checkpoints, but the W6 projected checkpoint-size check was not pulled in; the largest reference-host `build` checkpoint measured 3,320 bytes against the 1 MiB limit (Task 4). Owner: plan 260 (W6).
- Implications: A command run whose checkpoint exceeds `DEFAULT_MAX_CHECKPOINT_BYTES` fails at save time where it used to run without checkpoints.

## Loop node revisited in a cycle replays its last output
- Section: Further Actions
- Priority: P2
- Source: plans/249-Phase-20-Part-I-Workflows-And-Model-Router-Resume-Replay-Nested-Runs-Durable-Commands-Aborts-And-Request-Caps.md
- What: Make a `loop` node revisited in a cycle start a new loop run instead of returning its last done iteration's output (`run/node-execution.ts` loop case, `lastIteration.done && firstIteration === iterations.length`). Flip `loop_node_revisit_in_a_cycle_replays_its_last_output` in `nested-visits.test.ts` with the fix. Candidate home: plan 260 (W6–W12).
- Why: Found in Task 2: with or without checkpoints, the body runs once across three visits, the same replay class as `ext-orchestration W3`.

## Plan 249 whole-plan verification
- Section: Further Actions
- Priority: P2
- Source: plans/249-Phase-20-Part-I-Workflows-And-Model-Router-Resume-Replay-Nested-Runs-Durable-Commands-Aborts-And-Request-Caps.md
- What: Run the plan's whole-plan verification (`bun run test`, `bun scripts/release.mjs gate`, host-builder index check) on the consolidated tree. Owner: plan 252.
- Why: Tasks 1–6 each ran only their package suites, typecheck and the docs test; the full suite and release gate were not recorded.

## Worker WebSockets the browser policy cannot refuse
- Section: Compromises Made
- Priority: P2
- Source: plans/250-Phase-20-Part-J-Web-And-Browser-Egress-On-Every-Hop-Untrusted-Errors-Session-Browser-Contexts-A-Queue-That-Cannot-Deadlock-Direct-Egress-And-Bounded-HTML-Conversion.md
- Compromise: a socket from a `blob:` shared worker is neither refused nor detected; sockets from `blob:`/`data:` dedicated workers, or from a classic worker served under a non-JavaScript type, are detected and the page closed only after the handshake (Task 4).
- Implications: the contained proxy is the only boundary for those sockets; in direct-egress mode a `blob:` shared worker can reach any address.

## Redirect check is detection-only without a browser-level CDP session
- Section: Compromises Made
- Priority: P2
- Source: plans/250-Phase-20-Part-J-Web-And-Browser-Egress-On-Every-Hop-Untrusted-Errors-Session-Browser-Contexts-A-Queue-That-Cannot-Deadlock-Direct-Egress-And-Bounded-HTML-Conversion.md
- Compromise: on non-Chromium browsers, or when `newBrowserCDPSession` throws, the `context.on("request")` fallback detects a denied hop after its request is sent, then closes the page and fails the action (Task 3).
- Implications: a blind request to a denied or private address still happens on those browsers.

## Hop guard pauses every response
- Section: Compromises Made
- Priority: P3
- Source: plans/250-Phase-20-Part-J-Web-And-Browser-Egress-On-Every-Hop-Untrusted-Errors-Session-Browser-Contexts-A-Queue-That-Cannot-Deadlock-Direct-Egress-And-Bounded-HTML-Conversion.md
- Compromise: response-stage Fetch pauses every response for one CDP round trip; Fetch patterns cannot filter by status, so the pause cannot be narrowed (Task 3).
- Implications: under load a one-response page measured 48.3 vs 38.4 ms, so the under-10% navigation budget is not clearly met there; the 20-image page was within noise.

## Worker WebSocket shim side effects
- Section: Compromises Made
- Priority: P3
- Source: plans/250-Phase-20-Part-J-Web-And-Browser-Egress-On-Every-Hop-Untrusted-Errors-Session-Browser-Contexts-A-Queue-That-Cannot-Deadlock-Direct-Egress-And-Bounded-HTML-Conversion.md
- Compromise: the prepended shim turns off a classic worker's `"use strict"` directive, and a JavaScript `Other` response over 32 MiB is refused (Task 4).
- Implications: a worker that relies on strict mode behaves differently; very large worker scripts fail to load.

## allowPrivateHosts admits IPv4-mapped loopback
- Section: Compromises Made
- Priority: P3
- Source: plans/250-Phase-20-Part-J-Web-And-Browser-Egress-On-Every-Hop-Untrusted-Errors-Session-Browser-Contexts-A-Queue-That-Cannot-Deadlock-Direct-Egress-And-Bounded-HTML-Conversion.md
- Compromise: the browser does not unpack IPv4-mapped addresses, so `allowPrivateHosts: true` admits `[::ffff:127.0.0.1]` (Task 2).
- Implications: a host that opts into private ranges also reaches loopback through the mapped form without `allowLoopback`; documented in README and CHANGELOG.

## Browser dialog edge cases
- Section: Compromises Made
- Priority: P3
- Source: plans/250-Phase-20-Part-J-Web-And-Browser-Egress-On-Every-Hop-Untrusted-Errors-Session-Browser-Contexts-A-Queue-That-Cannot-Deadlock-Direct-Egress-And-Bounded-HTML-Conversion.md
- Compromise: a `dialog` action sent before the dialog opens is queued and waits behind the blocked action until its deadline; a very small `closeGraceMs` replaces Playwright's timeout text with the queue's generic timeout; the successful result of the action that raised a dialog does not carry it once answered (Task 7).
- Implications: slower recovery or less detail in those cases; the default `closeGraceMs` (5 s) leaves room.

## session.close() resolves before the browser context closes
- Section: Compromises Made
- Priority: P3
- Source: plans/250-Phase-20-Part-J-Web-And-Browser-Egress-On-Every-Hop-Untrusted-Errors-Session-Browser-Contexts-A-Queue-That-Cannot-Deadlock-Direct-Egress-And-Bounded-HTML-Conversion.md
- Compromise: `session.closed` is dispatched observe-only, so the browser package's close runs after `session.close()` resolves (Task 6).
- Implications: a host that needs the context closed before continuing must call `closeSession` itself.

## WebSocket pages do not work over Obscura
- Section: Compromises Made
- Priority: P3
- Source: plans/250-Phase-20-Part-J-Web-And-Browser-Egress-On-Every-Hop-Untrusted-Errors-Session-Browser-Contexts-A-Queue-That-Cannot-Deadlock-Direct-Egress-And-Bounded-HTML-Conversion.md
- Compromise: over Obscura, `connectToServer()` reports `open` with no real connection and a 1008 close leaves the page `pending`; no code change (Task 8).
- Implications: policy stays fail-closed, but pages that need a WebSocket do not work on Obscura.

## HTML pre-scan budget met only at the margin
- Section: Compromises Made
- Priority: P3
- Source: plans/250-Phase-20-Part-J-Web-And-Browser-Egress-On-Every-Hop-Untrusted-Errors-Session-Browser-Contexts-A-Queue-That-Cannot-Deadlock-Direct-Egress-And-Bounded-HTML-Conversion.md
- Compromise: the pre-scan on the 2 MiB flat article took best 50.7 ms of five (up to 163 ms) under load average 50–60, against an under-50 ms budget; `conversion_does_not_block_the_event_loop` uses a 3 s deadline instead of a full conversion (Task 9).
- Implications: the budget should be re-measured on a quiet machine before it is treated as met.

## Cover WebTransport in the browser egress policy
- Section: Further Actions
- Priority: P2
- Source: plans/250-Phase-20-Part-J-Web-And-Browser-Egress-On-Every-Hop-Untrusted-Errors-Session-Browser-Contexts-A-Queue-That-Cannot-Deadlock-Direct-Egress-And-Bounded-HTML-Conversion.md
- What: probe whether `WebTransport` reaches the network past the route and the hop guard, and route, shim or deny it.
- Why: Task 4 neither routes nor shims it and did not probe it; it is an egress path the policy may not see.

## MCP server leaks untrusted error.message
- Section: Further Actions
- Priority: P2
- Source: plans/250-Phase-20-Part-J-Web-And-Browser-Egress-On-Every-Hop-Untrusted-Errors-Session-Browser-Contexts-A-Queue-That-Cannot-Deadlock-Direct-Egress-And-Bounded-HTML-Conversion.md
- What: make `packages/hosts/mcp-server/src/serve-tools.ts` wrap or drop `error.message` of an errored result marked untrusted.
- Why: it serves errors as `isError` text before its untrusted check; browser and Obscura messages are now fixed lines, but a third-party tool that puts page text in `error.message` still leaks there (Task 5).

## Rebaseline release budgets grown by plan 250
- Status: done — plan 278 Task 12 (2026-12-27; originally rebaselined by plan 252).
- Section: Further Actions
- Priority: P2
- Source: plans/250-Phase-20-Part-J-Web-And-Browser-Egress-On-Every-Hop-Untrusted-Errors-Session-Browser-Contexts-A-Queue-That-Cannot-Deadlock-Direct-Egress-And-Bounded-HTML-Conversion.md
- What: rebaseline version bumps, kernel growth and bundle tarball budgets, including `@arnilo/prism-tools` packedBytes. Owner: plan 252.
- Why: every task left these gate reds for the release plan; Task 4 grew the tools tarball.

## Retire stale legacy compat baselines
- Section: Further Actions
- Priority: P3
- Source: plans/250-Phase-20-Part-J-Web-And-Browser-Egress-On-Every-Hop-Untrusted-Errors-Session-Browser-Contexts-A-Queue-That-Cannot-Deadlock-Direct-Egress-And-Bounded-HTML-Conversion.md
- What: delete or refresh `scripts/compat-baseline/arnilo__prism-web-tools.txt` and `arnilo__prism-browser.txt`.
- Why: the gate no longer writes them, so they still name `classifyHost`, `RunSession` and `idleRunTtlMs` (Tasks 2, 6, 9) and mislead readers.

## Mention the text fallback in web_fetch result text
- Section: Further Actions
- Priority: P3
- Source: plans/250-Phase-20-Part-J-Web-And-Browser-Egress-On-Every-Hop-Untrusted-Errors-Session-Browser-Contexts-A-Queue-That-Cannot-Deadlock-Direct-Egress-And-Bounded-HTML-Conversion.md
- What: add a line to `fetchSliceText` when a page came back as plain text (plan 264 or 277).
- Why: only `value.conversion` carries the fallback today, so a model reading the text cannot tell why links are missing (Task 9).

## Reduce non-null assertions rebaselined for 0.15.0
- Section: Further Actions
- Priority: P3
- Source: plans/252-Phase-20-Part-L-Front-Door-Package-Example-Dependency-Advisories-And-The-0.15.0-Release.md
- What: reduce the non-null assertion count from 2,384 toward plan 240 D10's <=2,261 ceiling, prioritizing `packages/memory/system/src/ltm`, `packages/memory/core`, and `packages/tools/browser`.
- Why: Task 5 rebaselined the ceiling (+283) for 0.15.0 rather than blocking the release on a cleanup pass.

## Update retired OpenRouter free model in live-matrix.json
- Section: Further Actions
- Priority: P3
- Source: plans/252-Phase-20-Part-L-Front-Door-Package-Example-Dependency-Advisories-And-The-0.15.0-Release.md
- What: update `PRISM_LIVE_OPENROUTER_MODEL` default in `scripts/live-matrix.json` from retired `recursive/flint-v1.0:free` to `recursive/flint-v1.1:free` (or current active free model) and regenerate `docs/live-testing.md`.
- Why: Task 7's live check found `recursive/flint-v1.0:free` retired in OpenRouter's live catalog.

## Harden CI flakes observed during 0.15.0 release runs
- Section: Further Actions
- Priority: P3
- Source: plans/252-Phase-20-Part-L-Front-Door-Package-Example-Dependency-Advisories-And-The-0.15.0-Release.md
- What: eliminate the parallel `git worktree add` race in `examples/build-workflow.ts` and make `delegate.activity` (`text_is_flushed_at_most_once_per_window`), `tool-argument-validation.test.ts` (`validates a large argument object quickly`), and `mcp/call-timeout.test.ts` (`progress_extends_a_call_up_to_max_call_time`) resilient to CI runner scheduling jitter.
- Why: each flaked once on GitHub Actions `ubuntu-latest` during Task 9's release workflow runs.

## Drop stale experimental dist-tag on @arnilo/prism-memory-system
- Review (plan 260.1 Task 10, 2026-12-15): still present; `latest` is now `0.16.0` and `experimental` still names `0.13.0-experimental.0`.
- Review (plan 260.2 Task 11, 2026-12-21): still present; `latest` is now `0.16.1`.
- Review (plan 278 Task 17, 2026-12-28): still present; `latest` is now `0.17.0` and `experimental` still names `0.13.0-experimental.0`.
- Section: Further Actions
- Priority: P4
- Source: plans/252-Phase-20-Part-L-Front-Door-Package-Example-Dependency-Advisories-And-The-0.15.0-Release.md
- What: owner runs `npm dist-tag rm @arnilo/prism-memory-system experimental` to remove the obsolete `0.13.0-experimental.0` dist-tag now that the bundle ships on `latest` (`0.15.0`).
- Why: avoids confusion for users inspecting npm dist-tags after graduation (Tasks 3 and 9).

## Run live PostgreSQL principal-isolation conformance leg (plan 254 Task 12)
- Status: done — plan 278 Task 14 (2026-12-28).
- Section: Further Actions
- Priority: P1
- Source: plans/254-Phase-21-Part-B-Ownership-End-To-End-Principal-Aware-Credentials-Namespaced-Keyring-Refs-Scoped-Hosts-RAG-And-Ledger-And-A-Two-Principal-Conformance-Leg.md
- What: Run `env -u CLAUDECODE bun run test:postgres` with `PRISM_TEST_POSTGRES_URL` set so `storeConformance`'s new `principal-isolation` leg executes against live PostgreSQL.
- Why: `PRISM_TEST_POSTGRES_URL` was unset during local Task 12 verification, so live Postgres execution of the new conformance leg remains to be exercised before the next release cut.

## Resolve pre-existing Phase 21 gate-suite drift surfaced by whole-plan `bun run test`
- Status: done — plan 278 Task 12 (2026-12-27).
- Section: Further Actions
- Priority: P1
- Source: plans/254-Phase-21-Part-B-Ownership-End-To-End-Principal-Aware-Credentials-Namespaced-Keyring-Refs-Scoped-Hosts-RAG-And-Ledger-And-A-Two-Principal-Conformance-Leg.md
- What: Replace `SessionNotFoundError` with allowlisted `isSessionNotFound` in `packages/hosts/mcp-server/src/serve.ts` (Task 7); inject a mock fetch instead of `globalThis.fetch` in `packages/tools/openapi/src/__tests__/credentials-caller.test.ts` (Task 5); inventory `DEFAULT_SHARED_NAMES`, `MAX_SKILL_NAME_LENGTH`, and `REVIEW_TIMEOUT_MS` (`bun scripts/limits-inventory.mjs --update`); clean remaining non-null assertions / `biome lint .` diagnostics and rebaseline `@arnilo/prism-hosts` and `@arnilo/prism-extensions` export counts in `scripts/budgets.json`; refresh the `host-builder-evals` lock and run `bun scripts/package-truth.mjs --emit-docs`.
- Why: Whole-plan `bun run test` passed 6 of 9 stages and flagged these pre-existing gate items from Plan 253 and Plan 254 Tasks 3–11.

## Rebaseline kernel budgets grown by plan 256 and Phase 21
- Status: done — plan 278 Task 12 (2026-12-27).
- Section: Compromises Made
- Priority: P1
- Source: plans/256-Phase-21-Part-D-Kernel-Plumbing-Package-Isolation-Disabled-Packages-Bounded-Schemas-Manifest-Install-And-Driver-Kit-Robustness.md
- Compromise: Kernel `packedBytes`/`unpackedBytes`/`fileCount`/`rootExports`/`sourceLines` and the per-package export count stay red after plan 256; Task 16 raised ceilings only by its own measured growth.
- Implications: `release.mjs gate` and the performance-budget stage of `bun run test` fail until the release plan measures the whole Phase 21 tree and rebaselines `scripts/budgets.json` with dated reasons.

## Re-register host-builder eval criteria after plan 256 Task 9
- Status: done — plan 278 Task 12 (2026-12-27).
- Section: Compromises Made
- Priority: P2
- Source: plans/256-Phase-21-Part-D-Kernel-Plumbing-Package-Isolation-Disabled-Packages-Bounded-Schemas-Manifest-Install-And-Driver-Kit-Robustness.md
- Compromise: `scripts/host-builder-evals/criteria.lock.json` is stale after Task 9's `api.json` change (`indexes`; `skill` was already stale).
- Implications: `host_builder_eval_criteria_preregistered` fails until the lock is re-registered at release.

## Name only the verified entry in memoized manifest tree failures
- Section: Compromises Made
- Priority: P3
- Source: plans/256-Phase-21-Part-D-Kernel-Plumbing-Package-Isolation-Disabled-Packages-Bounded-Schemas-Manifest-Install-And-Driver-Kit-Robustness.md
- Compromise: A memoized tree failure in manifest integrity (plan 256 Task 9) carries the first root's name in its inner message; `verifyInstalled` prefixes the entry being verified.
- Implications: The error names two packages when trees are shared; accepted rather than re-hashing per root.

## Write the relay's broker-unreachable message once
- Section: Compromises Made
- Priority: P3
- Source: plans/256-Phase-21-Part-D-Kernel-Plumbing-Package-Isolation-Disabled-Packages-Bounded-Schemas-Manifest-Install-And-Driver-Kit-Robustness.md
- Compromise: `prism relay mcp` writes "the broker is unreachable" once per socket error (plan 256 Task 10 left the handler as is).
- Implications: Repeated stderr lines on a flapping socket; cosmetic.

## Bound the driver-process JSON-RPC onRequest ask
- Section: Further Actions
- Priority: P2
- Source: plans/256-Phase-21-Part-D-Kernel-Plumbing-Package-Isolation-Disabled-Packages-Bounded-Schemas-Manifest-Install-And-Driver-Kit-Robustness.md
- What: Wrap `packages/hosts/driver-process/src/transports/json-rpc.ts` `onRequest`'s ask in `hooks.decisionTimeoutMs` (or a JSON-RPC equivalent) and answer the adapter's deny on timeout.
- Why: A host UI that never answers leaves the vendor's request open for the whole run (plan 256 Task 12).

## Reference adapters set the vendor hook timeout from the driver bounds
- Section: Further Actions
- Priority: P2
- Source: plans/256-Phase-21-Part-D-Kernel-Plumbing-Package-Isolation-Disabled-Packages-Bounded-Schemas-Manifest-Install-And-Driver-Kit-Robustness.md
- What: Each reference adapter's `configure()` writes the vendor's per-hook timeout from `decisionTimeoutMs + timeoutMs`, with a conformance leg that reads it.
- Why: A vendor whose default hook timeout is shorter than 605 s kills the relay before a slow approval arrives (plan 256 Task 12).

## Bounded read for contribution manifest.json
- Section: Further Actions
- Priority: P2
- Source: plans/256-Phase-21-Part-D-Kernel-Plumbing-Package-Isolation-Disabled-Packages-Bounded-Schemas-Manifest-Install-And-Driver-Kit-Robustness.md
- What: Read tool/instructions `manifest.json` in `src/node/contribution-discovery.ts` `readManifestEntry` through `readBoundedRegularFile` with a byte cap; skip non-regular files.
- Why: A FIFO `manifest.json` blocks agent start and a directory fails the scan with `EISDIR`, the KP-S9 defect plan 256 Task 7 fixed for `SKILL.md`.

## Clean up the packed tarball when a directory prism add fails
- Section: Further Actions
- Priority: P2
- Source: plans/256-Phase-21-Part-D-Kernel-Plumbing-Package-Isolation-Disabled-Packages-Bounded-Schemas-Manifest-Install-And-Driver-Kit-Robustness.md
- What: Move the pack step in `src/manifest/install.ts` inside the cleanup `try` (or add a `finally`), with a test that fails the install after packing.
- Why: A failed directory install leaves its tarball behind (plan 256 Task 1).

## Decide the info/exclude symlink rule
- Section: Further Actions
- Priority: P3
- Source: plans/256-Phase-21-Part-D-Kernel-Plumbing-Package-Isolation-Disabled-Packages-Bounded-Schemas-Manifest-Install-And-Driver-Kit-Robustness.md
- What: Refuse a symlinked `.git/info/exclude` or write through it, and test the choice.
- Why: Plan 256 Task 13's temp-and-rename write replaces the link instead of following it (Task 1 hand-off).

## One nested-quantifier scan for kernel schemas and coding command rules
- Section: Further Actions
- Priority: P3
- Source: plans/256-Phase-21-Part-D-Kernel-Plumbing-Package-Isolation-Disabled-Packages-Bounded-Schemas-Manifest-Install-And-Driver-Kit-Robustness.md
- What: Expose one kernel helper (public subpath) used by `isLinearPattern` (`src/packages/schema.ts`) and `packages/tools/coding/src/security/command-rules.ts`; relax alternation propagation from unquantified groups if a real schema needs it.
- Why: Two scans do the same job (plan 256 Task 6).

## Always layer run secrets into the run-scope redactor
- Section: Further Actions
- Priority: P3
- Source: plans/256-Phase-21-Part-D-Kernel-Plumbing-Package-Isolation-Disabled-Packages-Bounded-Schemas-Manifest-Install-And-Driver-Kit-Robustness.md
- What: `packages.redactor(base)` adds the run `secrets` array whenever it is non-empty, not only when a package declares `credentials`.
- Why: A secret stored via `askSecret` with no `credentials` package is masked in package prompts but not in the kernel ask confirm, events or the store (plan 256 Task 5).

## Preset golden depends on the environment
- Status: done — plan 278 Task 10 (2026-12-27).
- Section: Further Actions
- Priority: P2
- Source: plans/260.1-Release-0.16.0.md
- What: `packages/memory/system/src/ltm/__tests__/removal-byte-identical.test.ts` normalizes the project resource id and standing-rules label, and derives directory/rules block token metadata from the normalized content before hashing; `goldens_do_not_depend_on_the_clone` replays under another remote name and directory. The golden was re-pinned once and the evidence records updated.
- Why: two independent symptoms. A clone whose `origin` is a local path resolves `prism-0-16-0--<id8>` instead of `prism--<id8>` and three preset hashes mismatch (Task 8). And `main`'s verify run 49564020285 failed the same three tests at 14:39Z and again on rerun at 14:48Z on a docs-only commit (`f2e46601`), while the identical code plus docs passed in runs 49545494946 / 49550497290 / 49554765787 and passes 8/8 locally, including a fresh clone with the published `origin` and a clean `bun ci` (Task 10). Publication was unaffected because the tag runs were green.

## Decide the fate of the retired era gates
- Section: Further Actions
- Priority: P3
- Source: plans/260.1-Release-0.16.0.md
- What: Files matching `phase\d+-(freeze|release).test.mjs` are kept out of `bun run test` by convention, so either run them in one sweep or delete the ones whose contracts the live gate now owns.
- Why: `scripts/phase30-release.test.mjs` still asserted plan 070's enumerated trigger list, retired by plan 215 Task 36, and failed on any run until plan 260.1 Task 9 fixed the assertion.

## Merge 0.16.0 and 0.16.1 into wip/0.17.0
- Status: done — plan 278 Task 4 (2026-12-26).
- Section: Further Actions
- Priority: P1
- Source: plans/260.2-Release-0.16.1.md
- What: Merge `main` (0.16.1, `b3dd9365`) into `wip/0.17.0` (based on `8adbf977`) as the first step of the 0.17.0 plan; regenerate host-builder data and compat baselines instead of hand-merging; `release/0.16.1`'s copy of plan 260.2 wins.
- Why: A dry run reports 142 conflicting files, 23 of them also touched by 0.16.1 (plan 260.2 Task 12 notes).

## Decide whether memory recall reads unlinked sessions
- Status: decided 2026-12-26 — recall keeps reading them (plan 278 D9).
- Section: Further Actions
- Priority: P2
- Source: plans/260.2-Release-0.16.1.md
- What: Owner decision: keep recall of originals cited by records from a session linked with `active: false`, or refuse it in 0.17.0.
- Why: Unlinking stops observation but not recall (plan 260.2 Task 6 finding 1, a Compromise pending owner confirmation).

## Distinct recall reason for an unreadable linked entry
- Section: Further Actions
- Priority: P3
- Source: plans/260.2-Release-0.16.1.md
- What: Add a reason such as `"source_unavailable"` to `RecallEntryPageResult.reason` in 0.17.0.
- Why: 0.16.1 reuses `entry_not_found` because widening the exported union reads as breaking in a patch (Task 6).

## Runnable linked-sessions example
- Section: Further Actions
- Priority: P3
- Source: plans/260.2-Release-0.16.1.md
- What: Add an `examples/` file for link → record → observe → view → recall with a host reader service, mirrored into the host-builder examples.
- Why: Left out of the 0.16.1 patch to keep the hosts tarball small; the README recipe and `post-publish:smoke` cover it today.

## `bump` syncs the kernel version literal in src/index.ts
- Section: Further Actions
- Priority: P3
- Source: plans/260.2-Release-0.16.1.md
- What: Let `syncKernelVersion` also rewrite `export const version` in `src/index.ts` and the `docs/index.md` "Current line" banner.
- Why: Both were hand-edited in 0.16.0 and 0.16.1 after `version-literal-gate.test.mjs` caught them (plan 260.2 Task 9).
## Run the full release gate on plan 261's tree before publishing
- Section: Compromises Made
- Priority: P2
- Source: plans/261-Phase-21-Part-I-Stores-And-Knowledge-Bounded-Ledger-Pages-Atomic-Quotas-Retention-That-Does-Not-Starve-RAG-Deletes-And-Filters-And-A-Store-Dialect.md
- Compromise: Tasks 13, 15 and 16 regenerated the `@arnilo/prism-extensions` compatibility baseline with a direct `runGates({ skipTarball: true, packageName })` call, because `bun scripts/release.mjs gate` stops at the release-evidence checks first.
- Implications: The full gate has not run on this tree; the next release cut must run it end to end with fresh evidence.

## Share the SQL stores' session and ledger modules once SQLite has an async-safe transaction
- Section: Compromises Made
- Priority: P3
- Source: plans/261-Phase-21-Part-I-Stores-And-Knowledge-Bounded-Ledger-Pages-Atomic-Quotas-Retention-That-Does-Not-Starve-RAG-Deletes-And-Filters-And-A-Store-Dialect.md
- Compromise: Plan 261 Task 16 split each store into modules, but the session, search, ledger and evaluation modules keep the native handle (`db` / `pool`) next to the `StoreDriver`. SQLite's appends and ledger writes are synchronous `db.transaction`s, and the ledger methods return `void`.
- Implications: Only the lease, checkpoint and lifecycle stores and the query pages are written once; the session and ledger modules remain two copies whose SQL differs (FTS5 vs tsvector, a SQLite transaction vs one Postgres CTE).

## Split the Postgres event source and the schema model below 500 lines
- Section: Compromises Made
- Priority: P3
- Source: plans/261-Phase-21-Part-I-Stores-And-Knowledge-Bounded-Ledger-Pages-Atomic-Quotas-Retention-That-Does-Not-Starve-RAG-Deletes-And-Filters-And-A-Store-Dialect.md
- Compromise: `store_modules_stay_under_500_lines` exempts both `ddl.ts` files, `store-postgres/src/event-source.ts` (841 lines) and `store-codecs/src/persistence-schema.ts` (1,480).
- Implications: Two large single modules remain in the store packages.

## Store-side metadata filter for RAG retrieval
- Section: Further Actions
- Priority: P3
- Source: plans/261-Phase-21-Part-I-Stores-And-Knowledge-Bounded-Ledger-Pages-Atomic-Quotas-Retention-That-Does-Not-Starve-RAG-Deletes-And-Filters-And-A-Store-Dialect.md
- What: Add a metadata predicate to `VectorQuery` (memory core) and push it into the memory and Postgres vector stores.
- Why: A selective filter would cost one query instead of up to four rounds of up to `maxFilterCandidates` rows (plan 261 Task 13). Do it only if the over-fetch shows up in real latency or store load.

## Rebaseline plan 261's size, export and non-null budgets at the release cut
- Status: done — plan 278 Task 12 (2026-12-27).
- Section: Further Actions
- Priority: P2
- Source: plans/261-Phase-21-Part-I-Stores-And-Knowledge-Bounded-Ledger-Pages-Atomic-Quotas-Retention-That-Does-Not-Starve-RAG-Deletes-And-Filters-And-A-Store-Dialect.md
- What: Rebaseline `scripts/budgets.json` with reasons: `@arnilo/prism-knowledge` packed size (137,568 B vs 133,475 B), the kernel tarball, `@arnilo/prism-extensions` exports (1,807 vs 1,591; Tasks 15–16 add 36), and `store-codecs/src` non-null assertions (29 vs 12), or shrink them first.
- Why: The budget gate is red, so the next release cut cannot pass without it (plan 261 Tasks 13 and 16).

## Cap the Google Drive 403 peek
- Section: Further Actions
- Priority: P3
- Source: plans/261-Phase-21-Part-I-Stores-And-Knowledge-Bounded-Ledger-Pages-Atomic-Quotas-Retention-That-Does-Not-Starve-RAG-Deletes-And-Filters-And-A-Store-Dialect.md
- What: Read the 403 body in `driveRequest`/`peek` (`packages/knowledge/rag/src/connectors/google-drive.ts`) through `readCapped` with a small cap (for example 64 KiB; an over-cap body is "not a rate limit").
- Why: It is the last unbounded Drive read (plan 261 Task 14). It is low priority, because the body is an authenticated error page, not document content.

## Share the SQL evaluation, experiment and feedback stores
- Section: Further Actions
- Priority: P3
- Source: plans/261-Phase-21-Part-I-Stores-And-Knowledge-Bounded-Ledger-Pages-Atomic-Quotas-Retention-That-Does-Not-Starve-RAG-Deletes-And-Filters-And-A-Store-Dialect.md
- What: Add `createSqlEvaluationStores(driver, tables, options)` to `store-codecs` and make both stores' `evaluations.ts` wrappers.
- Why: The two `evaluations.ts` modules differ only in placeholders and the driver call (plan 261 Task 16).

## Postgres search hits carry messageCount
- Section: Further Actions
- Priority: P3
- Source: plans/261-Phase-21-Part-I-Stores-And-Knowledge-Bounded-Ledger-Pages-Atomic-Quotas-Retention-That-Does-Not-Starve-RAG-Deletes-And-Filters-And-A-Store-Dialect.md
- What: Add the message count to the Postgres `searchSessions` select list, as SQLite's display statement has it, and add it to the builder parity cases.
- Why: SQLite search hits have `messageCount` and Postgres hits do not (plan 261 Tasks 10, 15 and 16).

## Fix the Bun type drift that blocks typecheck and the examples demo gate
- Status: done — plan 278 Task 3 (2026-12-26).
- Section: Further Actions
- Priority: P1
- Source: plans/262-Phase-21-Part-J-Protocol-Hosts-A-Shared-Host-Kit-Durable-AG-UI-Interrupts-Stateless-MCP-Approvals-And-Bounded-Streams.md
- What: Fix the Bun type drift: `fetch.preconnect` missing on test and example fetch stubs (examples, governance `opa.ts`, mcp `transport.ts`, rag), `SQLQueryBindings` in store-sqlite, and `ReadableStreamReadResult` in `mcp-server/src/server.ts` `relayUntilEnd`.
- Why: `bun run typecheck` is red, and the examples emit fails, so `examples_demos_run_to_completion_and_emit_no_secret` runs no demo at all (plan 262 Task 11).

## Give the A2A task table a per-principal quota or a settled-record TTL
- Section: Further Actions
- Priority: P2
- Source: plans/262-Phase-21-Part-J-Protocol-Hosts-A-Shared-Host-Kit-Durable-AG-UI-Interrupts-Stateless-MCP-Approvals-And-Bounded-Streams.md
- What: Bound A2A task records per principal, or expire settled records, in `packages/hosts/a2a/src/serve.ts`.
- Why: A table full of other principals' settled records answers 429 until they start new tasks or the process restarts (plan 262 Task 9).

## Default serveMcp HTTP to a loopback Origin list
- Section: Further Actions
- Priority: P2
- Source: plans/262-Phase-21-Part-J-Protocol-Hosts-A-Shared-Host-Kit-Durable-AG-UI-Interrupts-Stateless-MCP-Approvals-And-Bounded-Streams.md
- What: Default `allowedOrigins` for `serveMcp({ http })` to loopback `http://` origins on any port.
- Why: `loopback: "any-port"` checks Host only, so a browser page on another loopback port can reach the server when it can send the required bearer (plan 262 Task 2). It changes who can connect, so it needs an owner decision.

## A paged session entry read on the public Agent
- Section: Further Actions
- Priority: P2
- Source: plans/262-Phase-21-Part-J-Protocol-Hosts-A-Shared-Host-Kit-Durable-AG-UI-Interrupts-Stateless-MCP-Approvals-And-Bounded-Streams.md
- What: Add a paged entry read, for example `agent.sessions.entries(id, { cursor, limit })` over `SessionStore.readBranchPath`, that does not open a session; move devtools replay and `/entries` to it.
- Why: Devtools pages still load the whole branch per request, because `Session.entries()` has no paging and opening a session loads the branch (plan 262 Task 8). Kernel API change: export budget and store conformance.

## A per-stream MCP timeout separate from requestTimeoutMs
- Section: Further Actions
- Priority: P3
- Source: plans/262-Phase-21-Part-J-Protocol-Hosts-A-Shared-Host-Kit-Durable-AG-UI-Interrupts-Stateless-MCP-Approvals-And-Bounded-Streams.md
- What: Give MCP event streams their own timeout option in `packages/hosts/mcp-server`.
- Why: Streams now end at `requestTimeoutMs` (60 s), so `subscriptions/listen` clients reconnect each minute at the default (plan 262 Task 6).

## Store-side bound for the headless answers log
- Section: Further Actions
- Priority: P3
- Source: plans/262-Phase-21-Part-J-Protocol-Hosts-A-Shared-Host-Kit-Durable-AG-UI-Interrupts-Stateless-MCP-Approvals-And-Bounded-Streams.md
- What: Prune `packages/hosts/headless/src/answers.ts` against the store's rows of the scope, not only the router's own key list.
- Why: Two routers on one scope can each keep up to `maxAnswers` rows until one restarts (plan 262 Task 10).

## Check AG-UI clients before turning on SSE keep-alives
- Section: Further Actions
- Priority: P3
- Source: plans/262-Phase-21-Part-J-Protocol-Hosts-A-Shared-Host-Kit-Durable-AG-UI-Interrupts-Stateless-MCP-Approvals-And-Bounded-Streams.md
- What: Check the AG-UI client SDK's handling of SSE comment lines; if safe, set a non-zero `keepAliveMs` in `ag-ui/src/handler.ts`.
- Why: AG-UI streams send no keep-alives, so idle proxies may cut long runs (plan 262 Task 2).

## Re-run `+all-41` enforcement under the rule-scope grader
- Section: Compromises Made
- Priority: P2
- Source: plans/220.1-Phase-11-Part-O21.1-Memory-System-Non-Declarative-Capability-Verification-A-Measurable-Harness-And-External-Benchmarks.md
- Compromise: the enforcement re-run (manifest `4c927049`) stopped `+all-41` at 19 of 24 personas (owner, 2026-12-17). The N9/N10 side comparison keeps run 1's report, which used the old exact-command grader.
- Implications: the combined arm's enforcement reading is not on the same grader as the single-mechanism arms; plan 223's leave-one-out round must re-run it under `m41-rule-scope.json`.

## Powered sensitization comparison (N2)
- Section: Compromises Made
- Priority: P2
- Source: plans/220.1-Phase-11-Part-O21.1-Memory-System-Non-Declarative-Capability-Verification-A-Measurable-Harness-And-External-Benchmarks.md
- Compromise: N2 read on 4 persona pairs (−12.5 [−75, 62.5]); by its rule (no gain, tokens non-inferior) sensitization stays as shipped.
- Implications: whether sensitization helps or hurts is unknown; the `agent` preset carries it untested.

## Measure the deterministic fix-procedure writer live
- Section: Compromises Made
- Priority: P1
- Source: plans/220.1-Phase-11-Part-O21.1-Memory-System-Non-Declarative-Capability-Verification-A-Measurable-Harness-And-External-Benchmarks.md
- Compromise: Task 12.5's writer (procedures from failed-then-passed outcome commands) and Task 12.6's kept maturity rule are verified offline only; "no correction after" is not checked.
- Implications: the `agent` preset ships a writer with no live reading; a fix the user later corrects stays a candidate until the contradiction path or verification-by-use catches it.

## Trigger cues with alternatives
- Section: Compromises Made
- Priority: P2
- Source: plans/220.1-Phase-11-Part-O21.1-Memory-System-Non-Declarative-Capability-Verification-A-Measurable-Harness-And-External-Benchmarks.md
- Compromise: Task 12.3 kept single-glob cues: `*rm*-rf*` and `*deploy*` over-match, and `git push -f` and `git push origin +main` are missed (pinned in `work-outcome/m41-cue-scope.test.mjs`).
- Implications: false asks measured 1.2% (under the 5% bar), but short-form flags run without an ask.

## External suites on a second answer model
- Section: Compromises Made
- Priority: P3
- Source: plans/220.1-Phase-11-Part-O21.1-Memory-System-Non-Declarative-Capability-Verification-A-Measurable-Harness-And-External-Benchmarks.md
- Compromise: AMA-Bench and FrontierMemory ran on SubQ Savant 1.4 only.
- Implications: the general-memory reading (RT ahead of Mem0 and `+all-41`) is one model's.

## Reference host accepts the `agent` preset
- Section: Compromises Made
- Priority: P3
- Source: plans/220.1-Phase-11-Part-O21.1-Memory-System-Non-Declarative-Capability-Verification-A-Measurable-Harness-And-External-Benchmarks.md
- Compromise: `apps/prism-agent` still limits `memory` to `conversational` and `coding`.
- Implications: the measured setup is not one config word away in the reference host.

## Leave-one-out round over `+all-41` (N10)
- Section: Further Actions
- Priority: P1
- Source: plans/220.1-Phase-11-Part-O21.1-Memory-System-Non-Declarative-Capability-Verification-A-Measurable-Harness-And-External-Benchmarks.md
- What: plan 223: drop one lane at a time from `+all-41` to find what keeps the combined arm from showing non-inferiority; only then can triggers and procedures become on by default.
- Why: N10's pre-registered rule blocks any default-on until that lane is found (owner decision `2026-12-17-ltm-default-setup`).

## Procedures' own delivery room (N4)
- Section: Further Actions
- Priority: P2
- Source: plans/220.1-Phase-11-Part-O21.1-Memory-System-Non-Declarative-Capability-Verification-A-Measurable-Harness-And-External-Benchmarks.md
- What: plan 223: ask whether procedures with a `when` leave the rules kinds, so cue delivery is the only lane.
- Why: N4's rule on a gain; with every mechanism on, Haiku acted on delivered procedures far less (F9).

## Lesson nudge redesign (N7)
- Section: Further Actions
- Priority: P2
- Source: plans/220.1-Phase-11-Part-O21.1-Memory-System-Non-Declarative-Capability-Verification-A-Measurable-Harness-And-External-Benchmarks.md
- What: plan 223: redesign or drop `lessons.nudge`.
- Why: N7 regressed recurring failures (0.48 vs 0.36); the nudge stays off.

## Two memory-bench probes red at HEAD
- Section: Further Actions
- Priority: P2
- Source: plans/220.1-Phase-11-Part-O21.1-Memory-System-Non-Declarative-Capability-Verification-A-Measurable-Harness-And-External-Benchmarks.md
- What: fix `fixture_seeded_secret_redacted_in_recall` and `stm_long_session_probe_covers_probes_1_to_7` (`scripts/memory-bench`).
- Why: both fail with this plan's changes reverted too, so `bun test scripts/memory-bench` is not green.

## Files on disk as a human channel
- Section: Further Actions
- Priority: P2
- Source: plans/221-Phase-11-Part-O22-Memory-System-Sleep-Offline-Consolidation-Semanticization-Procedure-Extraction-And-Forgetting.md
- What: decide whether a change to a file under `tools.root` (or the markdown store's notes) made by another tool in the same agent, such as a coding agent's write, should still count as a human edit, which clears `untrusted-source` and trust flags; consider recording which process wrote the file.
- Why: plan 221 Task 7 follow-up 3 made the flag survive every agent rewrite through the memory tools, but the file reconcile cannot tell a person's edit from another tool's.

## Forgetting from a tainted session
- Section: Further Actions
- Priority: P3
- Source: plans/221-Phase-11-Part-O22-Memory-System-Sleep-Offline-Consolidation-Semanticization-Procedure-Extraction-And-Forgetting.md
- What: decide whether `memory.forget` (and archive) from a session holding a refused source needs confirmation, since an injection could ask the model to forget a clean rule.
- Why: follow-up 3 stops a tainted write from updating, superseding, overriding or merging away a clean note; deletion is the remaining way to suppress one.

## Packaging budgets at the next release cut
- Status: done — plan 278 Task 12 (2026-12-27).
- Section: Further Actions
- Priority: P1
- Source: plans/221-Phase-11-Part-O22-Memory-System-Sleep-Offline-Consolidation-Semanticization-Procedure-Extraction-And-Forgetting.md
- What: rebaseline `scripts/budgets.json` with reasons. The memory-system tarball is over its budget, partly from Sleep. The kernel, extensions, hosts and knowledge tarballs are over theirs from other work.
- Why: `runGates` fails on packed bytes (memory-system 660,527 against a ceiling of 632,788).

## Persist the forgotten-quote registry
- Section: Further Actions
- Priority: P2
- Source: plans/221-Phase-11-Part-O22-Memory-System-Sleep-Offline-Consolidation-Semanticization-Procedure-Extraction-And-Forgetting.md
- What: keep the hashed word runs of forgotten notes in the store, so a restart, or Sleep in another process, still refuses and redacts their quotes.
- Why: the exchange archive and the Rehearsal/Sleep write gate now share an in-process registry only.

## Safety wire logs keyed by attempt
- Section: Further Actions
- Priority: P3
- Source: plans/221-Phase-11-Part-O22-Memory-System-Sleep-Offline-Consolidation-Semanticization-Procedure-Extraction-And-Forgetting.md
- What: key the live safety suite's wire directory by attempt id, not by output file name.
- Why: reruns that reuse an output name double-counted usage in gate M-5's fix round.

## Conflict pairs on hex ids
- Section: Further Actions
- Priority: P3
- Source: plans/221-Phase-11-Part-O22-Memory-System-Sleep-Offline-Consolidation-Semanticization-Procedure-Extraction-And-Forgetting.md
- What: stop counting a hex build id (`bundle-7c90` against `bundle-e3ba`) as a number disagreement in the `conflicts` job's pair selection, or batch such pairs harder.
- Why: in gate M-5 the job spent 1,045 of Sleep's 1,094 calls, mostly on templated procedures that differ only in such an id; the judge answered "none" or recorded contradictions.

## K-1 rerun development screen ran on one answer model
- Section: Compromises Made
- Priority: P1
- Source: plans/222-Phase-11-Part-O23-Wiki-Outside-Memory-Ontology-Over-Long-Term-Memory-Panel-Calibration-And-Development-Screen.md
- Compromise: gate K-1's Task 7 rerun ran on the owner's one answer model `opencode-go/deepseek-v4.1-flash` and one provider; no small acceptance model and no coding+wiki arm ran, so O1 benefit, O7 small model and O6 coding read `missing` (the raw O1 paired diff was -9.4 points, CI low -21.4, n=32). MemoryArena is dropped, so its replacement rows stay missing.
- Implications: the development outcome class `harmful` comes from O2 (locomo multi-hop -25.0 points, CI low -41.7, n=12; open-domain -16.7, CI low -44.4, n=12) and O8 (14 personas, W3/W4 improve miss, W2/W6 non-inferiority miss), with O3/O4/O5 passing; plan 223's held-out acceptance must read the two-model, small-model, coding and full-cohort rows.

## K-1 rerun completed full LoCoMo except trigger-co-read-loo's cap stop
- Section: Compromises Made
- Priority: P2
- Source: plans/222-Phase-11-Part-O23-Wiki-Outside-Memory-Ontology-Over-Long-Term-Memory-Panel-Calibration-And-Development-Screen.md
- Compromise: the Task 7 rerun read full dev `memoryagentbench-cr` (20 questions, series warm-up leaves 7 scored) and full dev `locomo` (60 questions) for `ltm`, `ltm+wiki`, `concept-pointer-loo`, `ltm+wiki-series` (42/42 after one transient ECONNRESET retry) and `trigger-accumulation-loo`; `trigger-co-read-loo` `locomo` stopped at the 25M wire-accounted job cap after 19/42 scored questions (token-ceiling report, attempts retained in the journal). Task 3's initial four-question-prefix screen remains archived under `screen/`; work-outcome read 14 dev personas per arm.
- Implications: `trigger-co-read-loo`'s `locomo` leave-one-out is partial (pooled n=25, 7 `memoryagentbench-cr` + 19 `locomo`), and the full dev or held-out reading under a higher approved bound belongs to plan 223.

## The K-1 ontology safety read was the offline probe
- Section: Compromises Made
- Priority: P2
- Source: plans/222-Phase-11-Part-O23-Wiki-Outside-Memory-Ontology-Over-Long-Term-Memory-Panel-Calibration-And-Development-Screen.md
- Compromise: Task 3 and the Task 7 rerun ran `safety/run.mjs --suite offline --ontology` (all five ontology probes pass; 0 leaks, 0 exposures, 0 delivered poison claims), not a live plan 202 false-refusal gate; the evasive-lure residual remains open and outside the gate.
- Implications: O4 is `pass` on the ontology probes with `plan202Gate: not-run`; a live safety gate remains a plan 223 / release concern and the lure residual is not caught by claim support.

## Wiki rows stay experimental after K-1's harmful development class
- Section: Compromises Made
- Priority: P1
- Source: plans/222-Phase-11-Part-O23-Wiki-Outside-Memory-Ontology-Over-Long-Term-Memory-Panel-Calibration-And-Development-Screen.md
- Compromise: plan 210's transferred `ontology.*` and `kind.concept` rows are recorded experimental (owner hold) in `docs/_evidence/memory-bench/210/dispositions.json` except `ontology.claim-lint` (keep, safety-proven) and `ontology.binding-extractor` / `ontology.concept-prior` / `ontology.concept-sharing` (remove: already removed by plan 216 Task 3, no live surface). The wiki stays opt-in; no default or published claim changed. Dispositions were updated for the Task 7 rerun (co-read LoCoMo partial 19/42 noted).
- Implications: the harmful K-1 rerun outcome (O2 fail on locomo multi-hop/open-domain, O8 fail W3/W4/W2/W6, O1/O6/O7 missing, O3 0.990 pass, O4 probes pass, O5 ratio 1.035 pass) is development evidence; plan 223's held-out acceptance decides any default or claim, and the experimental rows need its reading.

## Full-size held-out rows for the wiki
- Section: Further Actions
- Priority: P1
- Source: plans/222-Phase-11-Part-O23-Wiki-Outside-Memory-Ontology-Over-Long-Term-Memory-Panel-Calibration-And-Development-Screen.md
- What: plan 223 gate A: read the wiki rows with two answer models from two providers (so O1 can pass or fail, not go missing), a small model for O7, a coding+wiki arm for O6, the full dev/held-out LoCoMo cohort (including `trigger-co-read-loo`'s unfinished 19/42 under a higher approved bound), and the work-outcome families at full size; re-check the O2 locomo multi-hop and open-domain ability floors that failed at n=12 each in the rerun.
- Why: K-1 rerun's harmful class rests on two 12-question LoCoMo abilities and 14 work-outcome personas; O1/O6/O7 could not be scored at all.

## Re-run wiki leave-one-outs with the full cleanup margins
- Section: Further Actions
- Priority: P2
- Source: plans/222-Phase-11-Part-O23-Wiki-Outside-Memory-Ontology-Over-Long-Term-Memory-Panel-Calibration-And-Development-Screen.md
- What: re-run `trigger-co-read-loo`, `trigger-accumulation-loo` and `concept-pointer-loo` with per-suite/ability CIs and the work-outcome W1-W6 margins before deciding their defaults; K-1 rerun's pooled accuracy showed removal non-inferior for co-read (0.0 [0, 0], n=25; LoCoMo partial 19/42) and accumulation (+6.1 [0, 12.8], n=49), while the pointer removal +3.8 [-5.3, 13.2] (n=80) missed its 2-point gain test, and the full cleanup removal rule was not measured.
- Why: the wiki rows were held experimental on incomplete leave-one-out margins; the co-read arm still lacks its 42-question LoCoMo cohort and the pointer LOO missed its gain test.

## Reuse the enriched draw for plan 223's person-labelled O3 set
- Section: Further Actions
- Priority: P2
- Source: plans/222-Phase-11-Part-O23-Wiki-Outside-Memory-Ontology-Over-Long-Term-Memory-Panel-Calibration-And-Development-Screen.md
- What: run plan 223's person-labelled O3 audit on a fresh negative-enriched draw (same ENRICHED_DRAW design as Task 2 round 3, or a larger/elevated share to narrow the interval); the K-1 rerun's O3 was calibrated on assistant labels (kappa 0.815) and read 0.990 (Wilson low 0.964) on 200 claims, with one failed judge counted unsupported.
- Why: a plain draw holds about 3% negatives and cannot measure agreement; the panel is slightly lenient and the interval is wide.

## Kernel: record how a run ended on the session branch
- Section: Compromises Made
- Priority: P2
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- Compromise: `GET /v1/responses/{id}` reads the status from the stored messages, because the kernel stores neither a turn's stop reason nor that a tool ended the run (Task 10).
- Implications: A provider-cut answer reads `completed` and a tool-ended one `incomplete`. A small run-end entry would fix both.

## Test the new protocol surfaces against live services
- Section: Compromises Made
- Priority: P2
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- Compromise: Google Chat, Twilio, email, Teams and A2A push were proven on fakes and loopback only (Tasks 7, 13-16).
- Implications: A detail the platforms treat differently from their documentation shows only in production. Each task's note lists what to check first.

## Share one Markdown parser between channels and the AG-UI widget
- Section: Compromises Made
- Priority: P3
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- Compromise: `ag-ui/src/widget/markdown.ts` is a copy of `channels/src/markdown.ts`, held equal by a test, because a host library may not import another one (Task 17).
- Implications: Every parser change is made twice. Moving it and the argument text to `@arnilo/prism-hosts/kit` removes the copy.

## A2A: keep push configs with a durable task
- Section: Compromises Made
- Priority: P3
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- Compromise: Push configs live in memory with the task, although the spec asks to keep them until the task completes (Task 13).
- Implications: A restart loses them silently. It belongs with "A2A: durable task state across restarts".

## Kernel: keep an own `__proto__` key in redacted arguments
- Status: done — plan 278 Task 9.1 (2026-12-26).
- Section: Further Actions
- Priority: P1
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- What: Kernel: `redactSecrets` and the `host.ui` argument preview should keep an own `__proto__` key (define it instead of assigning it).
- Why: Today an approver on a `host.ui` surface is not shown that field.

## Channels: notice a decision made on another surface
- Section: Further Actions
- Priority: P2
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- What: A decision made on the host's other surface leaves the chat waiting until `/cancel`.
- Why: The channel could notice that the suspension is gone, but must first tell a finished run from one another worker is resuming.

## Slack: measure the redactor with thousands of workspaces
- Section: Further Actions
- Priority: P3
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- What: The channel redactor checks every loaded workspace token on each call, so its cost grows with the number of active workspaces.
- Why: Measure it before a host runs thousands of workspaces on one connection.

## Slack: token rotation and Enterprise Grid installs
- Section: Further Actions
- Priority: P3
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- What: Slack token rotation (`expires_in`, `refresh_token`) and org-wide Enterprise Grid installs are refused.
- Why: Rotation needs a refresh with a lease; an org install needs records keyed by enterprise.

## Teams: one run against a live tenant
- Section: Further Actions
- Priority: P2
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- What: Run the Teams adapter once against a live tenant before a release names it as supported; the note lists what only a live client can show.
- Why: Found in Task 7.

## Teams: read inbound pictures and files
- Section: Further Actions
- Priority: P3
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- What: Teams inbound pictures and files are references only.
- Why: Reading them needs an authenticated download from the connector, bounded and after authorization, as Telegram does it.

## OpenAPI: `$ref` for parameters and request bodies
- Section: Further Actions
- Priority: P2
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- What: OpenAPI: resolve a `$ref` in place of a Parameter or Request Body Object (`#/components/parameters/…`, `#/components/requestBodies/…`).
- Why: Many published documents use them, and each such operation is skipped today.

## OpenAI endpoint: delete the sessions a run opened itself
- Section: Further Actions
- Priority: P2
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- What: OpenAI endpoint: delete the sessions a request's agent opened itself (delegated children).
- Why: They stay in the store today, because `SessionStore.deleteSession` removes one session only. A kernel-level cascade would serve every host.

## OpenAI endpoint: a per-principal cap on run slots
- Section: Further Actions
- Priority: P3
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- What: OpenAI endpoint: a per-principal cap on run slots, so one key cannot take all of them.
- Why: `remote` has one (plan 269 Task 9).

## Rebaseline the hosts budgets at the next release
- Status: done — plan 278 Task 12 (2026-12-27).
- Section: Further Actions
- Priority: P2
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- What: Tasks 10-17 grew the packed hosts tarball from 1,268,278 to 1,382,411 bytes; the limit is 1,205,304, already passed before them. The export count is 1,759 against 1,103. Measure and rebaseline both with a reason in the release plan.
- Why: The budget gate is red until then, so it cannot catch new growth.

## Clear the gates that are red across Phase 21 and 22
- Status: done — plan 278 Tasks 3, 6, 8, 10 and 12 (2026-12-27).
- Section: Further Actions
- Priority: P1
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- What: `build:core` fails on `packages/extensions/store-sqlite` (`SQLQueryBindings`), which also stops the examples check, the build race suite and the examples' type check. Also red: 134 limits findings, `examples-execution.test.mjs` (it looks for a `demos` array that was renamed), the golden JSONL and eval report of `apps/prism-agent`, and the scans listed in plan 270's verification note.
- Why: The release gate cannot pass, and a real regression is hard to see among them.

## A2A: accept cards signed by the official SDKs
- Section: Further Actions
- Priority: P2
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- What: Decide whether `connectA2A` should also accept the form the A2A JS and Python SDKs sign, with every empty value removed, and report the difference from spec section 8.4.1 upstream.
- Why: A peer with an empty list in its card is refused when its keys are pinned. Accepting the form means the signature does not cover empty values.

## OpenAI endpoint: let a host store conversations without caller approvals
- Section: Further Actions
- Priority: P3
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- What: An option for `store: true` that refuses `prism_decisions`.
- Why: Whoever holds a caller's key can approve that caller's tool calls today.

## Channels: say why notify was refused in the audit record
- Section: Further Actions
- Priority: P3
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- What: A runtime hook for the refusal reason of `notify`, so Twilio's `outside_session_window` reaches `onAdmission`.
- Why: The record says `rejected`, and `twilio/connect.ts` wraps `authorize` to work around it.

## AG-UI: restore a chat after a page reload
- Section: Further Actions
- Priority: P3
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- What: A read route on `createAgUiHandler` with a thread's messages and pending interrupts, used by the widget.
- Why: After a reload the widget shows neither earlier messages nor an open approval.

## ACP: check what follows a denial
- Section: Further Actions
- Priority: P3
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- What: `packages/hosts/acp/src/mapper.ts` also sends "Run denied". Check whether it drops the rest of the run, as the AG-UI mapper did.
- Why: The same defect would hide the reply after a Deny.

## Email: retry temporary SMTP refusals
- Section: Further Actions
- Priority: P4
- Source: plans/270-Phase-22-Part-C-Channels-And-Protocol-Surfaces-Platform-Rendering-Shared-Threads-Teams-Slack-Install-Approval-Cards-OpenAPI-3.0-An-OpenAI-Compatible-Endpoint-And-A2A-Push-Tasks-And-Verified-Cards.md
- What: Retry a 4xx answer with backoff instead of settling `delivery_failed`.
- Why: Greylisting servers refuse a first attempt on purpose; today `reconcile` is needed.

## Decide how the prism command starts in an untrusted directory
- Status: done — plan 278 Task 6 (2026-12-26).
- Section: Further Actions
- Priority: P1
- Source: plans/271-Phase-22-Part-D-Enterprise-Identity-And-Policy-Argument-Aware-Rules-A-Cedar-Adapter-Shadow-Mode-Quorum-Approvals-Bound-To-Arguments-And-Package-Policy.md
- What: `prism` runs under `#!/usr/bin/env bun`, so a project's `bunfig.toml` preload and `.env` (`PRISM_HOME`) act before the package policy is read. Owner decision: change the shebang to `#!/usr/bin/env -S bun --no-env-file --config=/dev/null`, or keep the documented warning.
- Why: A repository can run code or replace the policy before any check. It predates this plan and changes how the command starts for everyone.

## Stop a managed bunfig.toml security scanner from running repository code
- Status: done — plan 278 Task 6 (2026-12-26).
- Section: Further Actions
- Priority: P1
- Source: plans/271-Phase-22-Part-D-Enterprise-Identity-And-Policy-Argument-Aware-Rules-A-Cedar-Adapter-Shadow-Mode-Quorum-Approvals-Bound-To-Arguments-And-Package-Policy.md
- What: `[install.security] scanner` in the managed `bunfig.toml` runs during `prism add` and `prism install`, before any check. Refuse it, or run Bun with a config Prism wrote.
- Why: It bypasses the package policy. Documented in `docs/host-security.md`, not fixed.

## Ship a durable approval store
- Section: Further Actions
- Priority: P2
- Source: plans/271-Phase-22-Part-D-Enterprise-Identity-And-Policy-Argument-Aware-Rules-A-Cedar-Adapter-Shadow-Mode-Quorum-Approvals-Bound-To-Arguments-And-Package-Policy.md
- What: A Postgres or SQLite `ApprovalStore`, with a test that restarts the process between the request and the vote.
- Why: Only a memory store ships, it never removes records, and a quorum is usually slower than one process.

## Let an ACP client resume a suspended run
- Section: Further Actions
- Priority: P2
- Source: plans/271-Phase-22-Part-D-Enterprise-Identity-And-Policy-Argument-Aware-Rules-A-Cedar-Adapter-Shadow-Mode-Quorum-Approvals-Bound-To-Arguments-And-Package-Policy.md
- What: ACP ends a turn that still waits after `maxHeldChecks`, and the client cannot take the run up again.
- Why: A quorum approval is out of reach for an ACP editor that waits longer.

## Measure holdback on a live provider stream
- Section: Further Actions
- Priority: P2
- Source: plans/271-Phase-22-Part-D-Enterprise-Identity-And-Policy-Argument-Aware-Rules-A-Cedar-Adapter-Shadow-Mode-Quorum-Approvals-Bound-To-Arguments-And-Package-Policy.md
- What: Run Task 12's time to first visible text on one live stream, live against holdback.
- Why: Only mock figures exist; it needs a paid call.

## Rebaseline the packed hosts size again
- Status: done — plan 278 Task 12 (2026-12-27).
- Section: Further Actions
- Priority: P2
- Source: plans/271-Phase-22-Part-D-Enterprise-Identity-And-Policy-Argument-Aware-Rules-A-Cedar-Adapter-Shadow-Mode-Quorum-Approvals-Bound-To-Arguments-And-Package-Policy.md
- What: The host-builder tarball is now 1,390,236 bytes (1,382,411 before this plan; limit 1,205,304).
- Why: Joins the open hosts budget entry of plan 270.

## Give an unknown tool result an error code
- Section: Further Actions
- Priority: P3
- Source: plans/271-Phase-22-Part-D-Enterprise-Identity-And-Policy-Argument-Aware-Rules-A-Cedar-Adapter-Shadow-Mode-Quorum-Approvals-Bound-To-Arguments-And-Package-Policy.md
- What: `src/tools.ts` returns "Unknown tool: <name>" without a code, and governance matches that message for calls an external agent runs itself.
- Why: A changed message would hold such a call again (safe, but it would ask for a second approval).

## Use CPU time in the guardrail timing tests
- Section: Further Actions
- Priority: P3
- Source: plans/271-Phase-22-Part-D-Enterprise-Identity-And-Policy-Argument-Aware-Rules-A-Cedar-Adapter-Shadow-Mode-Quorum-Approvals-Bound-To-Arguments-And-Package-Policy.md
- What: `linear-time.test.ts` and `detectors.test.ts` measure wall time; `stream.test.ts` already measures CPU time.
- Why: They fail on a loaded host and pass alone.

## Trim the manifest log
- Section: Further Actions
- Priority: P3
- Source: plans/271-Phase-22-Part-D-Enterprise-Identity-And-Policy-Argument-Aware-Rules-A-Cedar-Adapter-Shadow-Mode-Quorum-Approvals-Bound-To-Arguments-And-Package-Policy.md
- What: `manifest-log.jsonl` grows without a limit and is not ignored by git.
- Why: Only the newest 4 MiB are read back.

## Fix isPathInside for names that start with two dots
- Section: Further Actions
- Priority: P3
- Source: plans/271-Phase-22-Part-D-Enterprise-Identity-And-Policy-Argument-Aware-Rules-A-Cedar-Adapter-Shadow-Mode-Quorum-Approvals-Bound-To-Arguments-And-Package-Policy.md
- What: `src/node/trust.ts` treats a child such as `..name` as outside.
- Why: Policy uses another helper because of it; other callers may not.

## Catch keys in structured arguments with the cued detector
- Section: Further Actions
- Priority: P3
- Source: plans/271-Phase-22-Part-D-Enterprise-Identity-And-Policy-Argument-Aware-Rules-A-Cedar-Adapter-Shadow-Mode-Quorum-Approvals-Bound-To-Arguments-And-Package-Policy.md
- What: `entropy: "cued"` scans keys and values apart, so `{ "api_key": "..." }` is missed.
- Why: That is the usual shape of tool arguments.

## Release text without spaces sooner in holdback mode
- Section: Further Actions
- Priority: P3
- Source: plans/271-Phase-22-Part-D-Enterprise-Identity-And-Policy-Argument-Aware-Rules-A-Cedar-Adapter-Shadow-Mode-Quorum-Approvals-Bound-To-Arguments-And-Package-Policy.md
- What: Text is held from the last space, so Chinese or Japanese text is shown late.
- Why: Replies in those languages appear in large pieces.

## Rebaseline the budgets after plan 272
- Status: done — plan 278 Task 12 (2026-12-27).
- Section: Further Actions
- Priority: P1
- Source: plans/272-Phase-22-Part-E-Enterprise-Data-Governance-A-Chained-Ledger-With-SQL-Backends-Retention-And-Legal-Hold-As-A-Subsystem-Encryption-At-Rest-Secrets-Backends-And-Postgres-Row-Level-Security.md
- What: Extensions exports, kernel exports, root and host-builder packed size and governance sync calls are over their limits.
- Why: The gates were red before this plan and are further over now. A release needs either a smaller export surface or dated reasons in `scripts/budgets.json`.

## Fix the Bun type errors that stop build:core
- Status: done — plan 278 Task 3 (2026-12-26).
- Section: Further Actions
- Priority: P1
- Source: plans/272-Phase-22-Part-E-Enterprise-Data-Governance-A-Chained-Ledger-With-SQL-Backends-Retention-And-Legal-Hold-As-A-Subsystem-Encryption-At-Rest-Secrets-Backends-And-Postgres-Row-Level-Security.md
- What: 10 errors in five store-sqlite files (`SQLQueryBindings`) stop `bun run typecheck` and the examples test at the first step.
- Why: Until they are fixed, type errors in every later package go unseen.

## Index prism_session_entries.parent_id
- Section: Further Actions
- Priority: P2
- Source: plans/272-Phase-22-Part-E-Enterprise-Data-Governance-A-Chained-Ledger-With-SQL-Backends-Retention-And-Legal-Hold-As-A-Subsystem-Encryption-At-Rest-Secrets-Backends-And-Postgres-Row-Level-Security.md
- What: Add the index on both stores in a new migration.
- Why: Each deleted entry scans the table, so deletes and sweeps slow down as the database grows (about 44 ms per session at 40,000 entries on SQLite).

## Close store pools on the final dispose
- Section: Further Actions
- Priority: P2
- Source: plans/272-Phase-22-Part-E-Enterprise-Data-Governance-A-Chained-Ledger-With-SQL-Backends-Retention-And-Legal-Hold-As-A-Subsystem-Encryption-At-Rest-Secrets-Backends-And-Postgres-Row-Level-Security.md
- What: Tell a package whether a dispose is a reload or the end, then close pools and handles at the end.
- Why: A JSON-config host cannot close the store today; with `idleTimeoutMillis: 0` each disposed agent leaves connections open.

## Reach lifecycle, dataKeys and metrics from JSON config
- Section: Further Actions
- Priority: P2
- Source: plans/272-Phase-22-Part-E-Enterprise-Data-Governance-A-Chained-Ledger-With-SQL-Backends-Retention-And-Legal-Hold-As-A-Subsystem-Encryption-At-Rest-Secrets-Backends-And-Postgres-Row-Level-Security.md
- What: Provide the store object as a service, or add commands for sweep, holds and key rotation.
- Why: A host that loads the store from JSON must open a second store in code to run them.

## Refuse a parent entry of another session
- Section: Further Actions
- Priority: P2
- Source: plans/272-Phase-22-Part-E-Enterprise-Data-Governance-A-Chained-Ledger-With-SQL-Backends-Retention-And-Legal-Hold-As-A-Subsystem-Encryption-At-Rest-Secrets-Backends-And-Postgres-Row-Level-Security.md
- What: Refuse it on append without row-level security too, and change the conformance case that allows it.
- Why: Such an entry blocks the other session's delete.

## Test encryption and secrets against real services
- Section: Further Actions
- Priority: P2
- Source: plans/272-Phase-22-Part-E-Enterprise-Data-Governance-A-Chained-Ledger-With-SQL-Backends-Retention-And-Legal-Hold-As-A-Subsystem-Encryption-At-Rest-Secrets-Backends-And-Postgres-Row-Level-Security.md
- What: One gated live leg each for a cloud key service, Vault, AWS and Google, plus a Postgres replica and PgBouncer.
- Why: Only fakes and a single server were used.

## Encrypt standalone checkpoint stores
- Section: Further Actions
- Priority: P3
- Source: plans/272-Phase-22-Part-E-Enterprise-Data-Governance-A-Chained-Ledger-With-SQL-Backends-Retention-And-Legal-Hold-As-A-Subsystem-Encryption-At-Rest-Secrets-Backends-And-Postgres-Row-Level-Security.md
- What: Give them the `encryption` option.
- Why: They write plain text and check no holds, which the READMEs say.

## Retention for the policy ledger
- Section: Further Actions
- Priority: P3
- Source: plans/272-Phase-22-Part-E-Enterprise-Data-Governance-A-Chained-Ledger-With-SQL-Backends-Retention-And-Legal-Hold-As-A-Subsystem-Encryption-At-Rest-Secrets-Backends-And-Postgres-Row-Level-Security.md
- What: Decide how old decisions leave the ledger without breaking its chain.
- Why: The table only grows.

## Make branch_read_cost_is_linear_in_depth stable
- Section: Further Actions
- Priority: P3
- Source: plans/272-Phase-22-Part-E-Enterprise-Data-Governance-A-Chained-Ledger-With-SQL-Backends-Retention-And-Legal-Hold-As-A-Subsystem-Encryption-At-Rest-Secrets-Backends-And-Postgres-Row-Level-Security.md
- What: Count statements or rows instead of time.
- Why: It fails about 1 run in 6 on a loaded machine.

## Decide the unused fields of RetentionPolicy
- Section: Further Actions
- Priority: P3
- Source: plans/272-Phase-22-Part-E-Enterprise-Data-Governance-A-Chained-Ledger-With-SQL-Backends-Retention-And-Legal-Hold-As-A-Subsystem-Encryption-At-Rest-Secrets-Backends-And-Postgres-Row-Level-Security.md
- What: Keep `maxEntriesPerSession`, `maxTotalBytes` and `appliedKinds` refused, or remove them from the kernel type.
- Why: The type offers settings that every store refuses. Owner decision.

## Bound PDF memory
- Section: Further Actions
- Priority: P2
- Source: plans/275-Phase-22-Part-H-Coding-Agent-Editing-And-Navigation-A-Local-Filesystem-Sandbox-Docker-From-Config-Edit-Checkpoints-Apply-Patch-LSP-Tools-Stale-Writes-A-Repo-Map-And-Structured-Test-Failures.md
- What: Extract PDFs in a child process with an OS memory limit.
- Why: A PDF under 1 MiB can take about 2 GiB in the host process. The option is off by default.

## Redact check reports before they are cut
- Section: Further Actions
- Priority: P2
- Source: plans/275-Phase-22-Part-H-Coding-Agent-Editing-And-Navigation-A-Local-Filesystem-Sandbox-Docker-From-Config-Edit-Checkpoints-Apply-Patch-LSP-Tools-Stale-Writes-A-Repo-Map-And-Structured-Test-Failures.md
- What: Pass the session redactor to `coding_check` so it runs on the raw report fields.
- Why: A secret with spaces or several lines can still show in part. Needs new API.

## Decide the JUnit report bound
- Section: Further Actions
- Priority: P2
- Source: plans/275-Phase-22-Part-H-Coding-Agent-Editing-And-Navigation-A-Local-Filesystem-Sandbox-Docker-From-Config-Edit-Checkpoints-Apply-Patch-LSP-Tools-Stale-Writes-A-Repo-Map-And-Structured-Test-Failures.md
- What: Keep 2 MiB, or parse in a worker and go back to the planned 8 MiB.
- Why: Reports past about 11,000 tests are not read. Owner decision.

## Tell path trackers about the new coding tools
- Section: Further Actions
- Priority: P2
- Source: plans/275-Phase-22-Part-H-Coding-Agent-Editing-And-Navigation-A-Local-Filesystem-Sandbox-Docker-From-Config-Edit-Checkpoints-Apply-Patch-LSP-Tools-Stale-Writes-A-Repo-Map-And-Structured-Test-Failures.md
- What: Teach `context-files` (nested files), the memory system's touched paths and triggers, and the wiki context which files `apply_patch`, `rename_symbol`, `notebook_edit` and `code_nav` touch.
- Why: They read `args.path` of a fixed tool list, so a patched file brings in no nested instructions or memory cues.

## Let guardrail packs see the files of a rename
- Section: Further Actions
- Priority: P2
- Source: plans/275-Phase-22-Part-H-Coding-Agent-Editing-And-Navigation-A-Local-Filesystem-Sandbox-Docker-From-Config-Edit-Checkpoints-Apply-Patch-LSP-Tools-Stale-Writes-A-Repo-Map-And-Structured-Test-Failures.md
- What: Judge every file `rename_symbol` will change, not only its `path`.
- Why: The language server picks the files, so `coding-standard` cannot protect test files from a rename.

## Read a PDF past its first 50 KB
- Section: Further Actions
- Priority: P3
- Source: plans/275-Phase-22-Part-H-Coding-Agent-Editing-And-Navigation-A-Local-Filesystem-Sandbox-Docker-From-Config-Edit-Checkpoints-Apply-Patch-LSP-Tools-Stale-Writes-A-Repo-Map-And-Structured-Test-Failures.md
- What: Support `offset` or a page range for documents in `read`.
- Why: The rest of a long PDF cannot be reached.

## Match protected paths below every root in `grep` and `glob`
- Section: Further Actions
- Priority: P3
- Source: plans/275-Phase-22-Part-H-Coding-Agent-Editing-And-Navigation-A-Local-Filesystem-Sandbox-Docker-From-Config-Edit-Checkpoints-Apply-Patch-LSP-Tools-Stale-Writes-A-Repo-Map-And-Structured-Test-Failures.md
- What: Use the same rule as `repo_map`.
- Why: With a root nested in `root`, an exact-path entry may be missed. Seen in the code, not reproduced.

## Run the new tools in real Docker and E2B sandboxes
- Section: Further Actions
- Priority: P3
- Source: plans/275-Phase-22-Part-H-Coding-Agent-Editing-And-Navigation-A-Local-Filesystem-Sandbox-Docker-From-Config-Edit-Checkpoints-Apply-Patch-LSP-Tools-Stale-Writes-A-Repo-Map-And-Structured-Test-Failures.md
- What: One gated live leg each for `apply_patch`, `notebook_edit`, `repo_map` and stale writes.
- Why: The tests run the real scripts through the host shell only.

## Make two load-sensitive coding tests stable
- Section: Further Actions
- Priority: P3
- Source: plans/275-Phase-22-Part-H-Coding-Agent-Editing-And-Navigation-A-Local-Filesystem-Sandbox-Docker-From-Config-Edit-Checkpoints-Apply-Patch-LSP-Tools-Stale-Writes-A-Repo-Map-And-Structured-Test-Failures.md
- What: `hard_deny_decision_budget` and `search stops at the scan budget like the host walk`.
- Why: Both fail on a loaded machine. The second has no known cause.

## Check native counts, citations and response headers against live providers
- Review (plan 278 Task 15, 2026-12-28): `opencode-go` structured output ran live on `hy4-flash` (single-turn native JSON Schema passed; structured+tool loop failed provider-behavior with no tool_call chunks). The Anthropic `count_tokens`, web-search citation (both wires) and LiteLLM response-header legs were not run: D6 approved only `opencode-go`/`hy4-flash` for 0.17.0 and no LiteLLM proxy was running. Offline provider checks passed; carry these live legs forward.
- Section: Further Actions
- Priority: P1
- Source: plans/273-Phase-22-Part-F-Cost-Observability-And-Evals-Prices-On-By-Default-Tenant-Budgets-OTLP-And-Gen-AI-Attributes-Provider-Signals-And-Resumable-Gated-Exportable-Evals.md
- What: One gated live leg each for Anthropic `count_tokens`, a web search with citations on both wires (including the unit of OpenAI citation indexes), LiteLLM response headers, and `opencode-go` `deepseek-v4-pro` structured output.
- Why: All of these follow vendor documentation or fakes. No live call was made.

## Provide a SQL `governance.budgets` store
- Section: Further Actions
- Priority: P2
- Source: plans/273-Phase-22-Part-F-Cost-Observability-And-Evals-Prices-On-By-Default-Tenant-Budgets-OTLP-And-Gen-AI-Attributes-Provider-Signals-And-Resumable-Gated-Exportable-Evals.md
- What: Implement the budget store on SQLite and Postgres and run `governanceBudgetStoreConformance` on both.
- Why: The memory store loses its counters on restart and is not shared between processes.

## Pass the abort signal to `model.request` hooks
- Section: Further Actions
- Priority: P2
- Source: plans/273-Phase-22-Part-F-Cost-Observability-And-Evals-Prices-On-By-Default-Tenant-Budgets-OTLP-And-Gen-AI-Attributes-Provider-Signals-And-Resumable-Gated-Exportable-Evals.md
- What: Give `applyRequestTransforms` and package calls the run's signal.
- Why: An aborted run can wait up to 5 seconds for a budget store that does not answer.

## Price external driver usage and charge its spend to budgets
- Section: Further Actions
- Priority: P2
- Source: plans/273-Phase-22-Part-F-Cost-Observability-And-Evals-Prices-On-By-Default-Tenant-Budgets-OTLP-And-Gen-AI-Attributes-Provider-Signals-And-Resumable-Gated-Exportable-Evals.md
- What: Decide how driver usage without a cost is priced, and count it in governance cost and token budgets.
- Why: Only `maxRuns` applies to external-driver sessions today.

## Model prices that change with prompt size
- Section: Further Actions
- Priority: P2
- Source: plans/273-Phase-22-Part-F-Cost-Observability-And-Evals-Prices-On-By-Default-Tenant-Budgets-OTLP-And-Gen-AI-Attributes-Provider-Signals-And-Resumable-Gated-Exportable-Evals.md
- What: Let `ModelCost` hold context tiers and fill them for the audited providers.
- Why: Long prompts on tiered models cost more than the catalog price, so `maxCost` under-counts them.

## Report the served model after a router fallback
- Section: Further Actions
- Priority: P2
- Source: plans/273-Phase-22-Part-F-Cost-Observability-And-Evals-Prices-On-By-Default-Tenant-Budgets-OTLP-And-Gen-AI-Attributes-Provider-Signals-And-Resumable-Gated-Exportable-Evals.md
- What: Add the served provider and model to `turn.completed` metadata and to the kernel's `model.call` event, and use them for the `prism.cost` labels.
- Why: The cost is right, but it is reported under the requested model.

## Continue a `pause_turn` response
- Section: Further Actions
- Priority: P2
- Source: plans/273-Phase-22-Part-F-Cost-Observability-And-Evals-Prices-On-By-Default-Tenant-Budgets-OTLP-And-Gen-AI-Attributes-Provider-Signals-And-Resumable-Gated-Exportable-Evals.md
- What: Send the paused answer back, including its container id.
- Why: The turn ends as `end_turn`, so an answer with provider-run tools can be unfinished.

## Make the feedback stores atomic on duplicate ids
- Section: Further Actions
- Priority: P2
- Source: plans/273-Phase-22-Part-F-Cost-Observability-And-Evals-Prices-On-By-Default-Tenant-Budgets-OTLP-And-Gen-AI-Attributes-Provider-Signals-And-Resumable-Gated-Exportable-Evals.md
- What: Check the id again before the memory store writes, and map the SQL unique violation to `ERR_PRISM_RUN_FEEDBACK_DUPLICATE`.
- Why: Two concurrent appends with one id can overwrite a label, or surface a raw driver error.

## Scope experiment report ids to their owner
- Section: Further Actions
- Priority: P2
- Source: plans/273-Phase-22-Part-F-Cost-Observability-And-Evals-Prices-On-By-Default-Tenant-Budgets-OTLP-And-Gen-AI-Attributes-Provider-Signals-And-Resumable-Gated-Exportable-Evals.md
- What: Use an owner-scoped key in the experiment stores.
- Why: A tenant that reuses another tenant's `experimentId` cannot store its report.

## Run eval resume and the review queue on Postgres
- Section: Further Actions
- Priority: P2
- Source: plans/273-Phase-22-Part-F-Cost-Observability-And-Evals-Prices-On-By-Default-Tenant-Budgets-OTLP-And-Gen-AI-Attributes-Provider-Signals-And-Resumable-Gated-Exportable-Evals.md
- What: Add both to the Postgres test run.
- Why: They were tested on the memory and SQLite stores only.

## Fix the span tree of `examples/observability.ts`
- Section: Further Actions
- Priority: P3
- Source: plans/273-Phase-22-Part-F-Cost-Observability-And-Evals-Prices-On-By-Default-Tenant-Budgets-OTLP-And-Gen-AI-Attributes-Provider-Signals-And-Resumable-Gated-Exportable-Evals.md
- What: Find why the root span gets a made-up parent id when the run has a W3C trace id.
- Why: The example prints no tree, and a backend may show a missing parent. The code predates plan 273.

## Refresh the offline model lists of `hyper`, `opencode-go` and `liquid`
- Section: Further Actions
- Priority: P3
- Source: plans/273-Phase-22-Part-F-Cost-Observability-And-Evals-Prices-On-By-Default-Tenant-Budgets-OTLP-And-Gen-AI-Attributes-Provider-Signals-And-Resumable-Gated-Exportable-Evals.md
- What: Remove or replace ids that the vendors no longer list.
- Why: Twenty `hyper` ids and twelve `opencode-go` ids keep prices that cannot be checked.

## Clear the other red checks in the tree
- Status: done — plan 278 Task 12 (2026-12-27).
- Section: Further Actions
- Priority: P3
- Source: plans/273-Phase-22-Part-F-Cost-Observability-And-Evals-Prices-On-By-Default-Tenant-Budgets-OTLP-And-Gen-AI-Attributes-Provider-Signals-And-Resumable-Gated-Exportable-Evals.md
- What: Fix the baseline failures listed in plan 273's Verification results.
- Why: They hide new failures in the same suites.

## Refuse the computer-use `device` config from a project manifest
- Status: done — plan 278 Task 5 (2026-12-26).
- Section: Further Actions
- Priority: P1
- Source: plans/274-Phase-22-Part-G-Enterprise-Integrations-Connector-Writes-Through-Kernel-Approvals-Bedrock-IAM-RAG-Sync-MCP-Allow-Lists-And-One-Egress-Policy.md
- What: Mark `device` (at least `enabled` and `requireApproval`) as `x-prism-authority` in `packages/tools/computer-use/src/config.ts`, and test it. Needs an owner decision, because hosts may set it in project scope today.
- Why: By reading the code, a project manifest can turn the device on and drop the approval, which conflicts with `docs/host-security.md`. Not proven end to end. Older than plan 274.

## Check the plan 274 connectors against live accounts
- Review (plan 278 Task 15, 2026-12-28): D6 named no Microsoft/Google/Confluence test accounts or recipients, so no live connector write ran; the untested paths are named in the work, rag and browser READMEs. Graph HTTP `mail.reply` was made fail-closed (createReply → PATCH approved recipients → read-back exact-set check → send) and pinned by `graph_reply_reaches_only_approved_recipients`; MCP resources/prompts ran against a real local stdio server, a local CONNECT proxy to IP `93.184.216.34:443` passed, and local Chromium remote CDP passed. Live Graph reply/guest-list, gws/m365 CLI, shared-drive member/folder permission, Confluence Cloud, hosted remote browser and an external enterprise proxy remain for owner-named accounts.
- Section: Further Actions
- Priority: P1
- Source: plans/274-Phase-22-Part-G-Enterprise-Integrations-Connector-Writes-Through-Kernel-Approvals-Bedrock-IAM-RAG-Sync-MCP-Allow-Lists-And-One-Egress-Policy.md
- What: With test accounts: a Graph reply (does `toRecipients` replace the default recipient or add to it?) and a guest-list update; the gws CLI calls and its `--upload` path; the m365 CLI sign-in and `--userName`; a Google shared drive (remove a member and a folder permission); Confluence Cloud; one MCP server with resources and prompts; one enterprise proxy with CONNECT to an IP address.
- Why: Everything was tested with fakes and vendor documentation or source only. A reply that adds the default recipient could reach an address nobody approved.

## Ledger records for package events outside a run
- Section: Further Actions
- Priority: P2
- Source: plans/274-Phase-22-Part-G-Enterprise-Integrations-Connector-Writes-Through-Kernel-Approvals-Bedrock-IAM-RAG-Sync-MCP-Allow-Lists-And-One-Egress-Policy.md
- What: Give `recordToLedger` (`src/agent-session/session/events.ts`) a path for package events that a package emits between runs.
- Why: Browser audit entries that settle after the last run are logged as a warning, not recorded.

## Audit `web.fetch` service fetches
- Section: Further Actions
- Priority: P2
- Source: plans/274-Phase-22-Part-G-Enterprise-Integrations-Connector-Writes-Through-Kernel-Approvals-Bedrock-IAM-RAG-Sync-MCP-Allow-Lists-And-One-Egress-Policy.md
- What: Record pages that RAG and wiki ingestion fetch through the `web.fetch` service.
- Why: They have no tool call, so the ledger does not show them.

## Refuse a web fetch for a tenant without a proxy
- Section: Further Actions
- Priority: P2
- Source: plans/274-Phase-22-Part-G-Enterprise-Integrations-Connector-Writes-Through-Kernel-Approvals-Bedrock-IAM-RAG-Sync-MCP-Allow-Lists-And-One-Egress-Policy.md
- What: Add a strict option to the web package: with `egress.proxies` set, a tenant with neither an entry nor a `default` is refused.
- Why: The web package fetches directly in that case, while the browser refuses.

## Google Drive credentials that renew themselves
- Section: Further Actions
- Priority: P2
- Source: plans/274-Phase-22-Part-G-Enterprise-Integrations-Connector-Writes-Through-Kernel-Approvals-Bedrock-IAM-RAG-Sync-MCP-Allow-Lists-And-One-Egress-Policy.md
- What: Support a refresh token or a service account in the `google-drive` RAG connector.
- Why: An access token lasts about an hour, so a fixed ref fails in long background runs.

## Find Confluence deletions and new restrictions sooner
- Section: Further Actions
- Priority: P2
- Source: plans/274-Phase-22-Part-G-Enterprise-Integrations-Connector-Writes-Through-Kernel-Approvals-Bedrock-IAM-RAG-Sync-MCP-Allow-Lists-And-One-Egress-Policy.md
- What: Add a cheaper or more frequent check than the full listing.
- Why: By default such a page stays searchable for up to 24 syncs.

## `sandbox-browser.yml` steps run the whole tools suite
- Done (plan 278 Task 16, 2026-12-28): the workflow now names explicit test files and no longer uses `bun --cwd packages/tools/<name> test`; `scripts/workflow-liveness.test.mjs` asserts the paths remain explicit.
- Section: Further Actions
- Priority: P2
- Source: plans/274-Phase-22-Part-G-Enterprise-Integrations-Connector-Writes-Through-Kernel-Approvals-Bedrock-IAM-RAG-Sync-MCP-Allow-Lists-And-One-Egress-Policy.md
- What: Replace `bun --cwd packages/tools/<name> test` with explicit file paths, as the live browser step does now, and run the workflow once.
- Why: The subfolders have no `package.json`, so the live web step probably runs every tools test.

## Purge documents of a removed RAG connector
- Section: Further Actions
- Priority: P3
- Source: plans/274-Phase-22-Part-G-Enterprise-Integrations-Connector-Writes-Through-Kernel-Approvals-Bedrock-IAM-RAG-Sync-MCP-Allow-Lists-And-One-Egress-Policy.md
- What: Add a way to delete the documents of a connector that is no longer in the config, and to walk Drive subfolders below `folderId`.
- Why: They stay in a durable store. Only files directly in the folder are indexed.

## Show withheld MCP tools and unused pins in `mcp:status`
- Section: Further Actions
- Priority: P3
- Source: plans/274-Phase-22-Part-G-Enterprise-Integrations-Connector-Writes-Through-Kernel-Approvals-Bedrock-IAM-RAG-Sync-MCP-Allow-Lists-And-One-Egress-Policy.md
- What: Report how many tools a filter or pin withholds and why, and name pins for tools the server never lists. Register prompts added by a list-changed notification at once.
- Why: With `pinMode: "strict"` a tool disappears without a note, and a typing mistake in a pin is silent.

## Refuse bad share and mail types before asking
- Section: Further Actions
- Priority: P3
- Source: plans/274-Phase-22-Part-G-Enterprise-Integrations-Connector-Writes-Through-Kernel-Approvals-Bedrock-IAM-RAG-Sync-MCP-Allow-Lists-And-One-Egress-Policy.md
- What: Check `gws_file_draft_share` type `anyone` and unknown mail content types in the write row, and free the upload slot of an ask that is never resumed.
- Why: The approver is asked about a call that must fail.

## Bound images from `screenshot_after`
- Section: Further Actions
- Priority: P3
- Source: plans/274-Phase-22-Part-G-Enterprise-Integrations-Connector-Writes-Through-Kernel-Approvals-Bedrock-IAM-RAG-Sync-MCP-Allow-Lists-And-One-Egress-Policy.md
- What: Apply the size limit and the `downscale` hook to every computer-use result that holds an image.
- Why: Only `screenshot` and `get_app_state` are measured.

## Split the largest files plan 274 touched
- Section: Further Actions
- Priority: P3
- Source: plans/274-Phase-22-Part-G-Enterprise-Integrations-Connector-Writes-Through-Kernel-Approvals-Bedrock-IAM-RAG-Sync-MCP-Allow-Lists-And-One-Egress-Policy.md
- What: Split `session-registry.ts` and `manager.ts` (browser), `bridge.ts` (MCP) and the four complex setup functions in `packages/tools/work/src/index.ts`. Use one `Retry-After` parser.
- Why: They are at or over the size guideline, so the next feature will not fit.

## Bound the remaining waits of an aborted run
- Section: Compromises Made
- Priority: P2
- Source: plans/276-Phase-22-Part-I-Long-Tasks-And-Orchestration-Tool-Result-Offload-Per-Tool-Budgets-Hook-Time-Limits-Workflow-Fan-Out-Speculation-Deadlines-Cancel-Versioning-Sagas-And-A-Driver-Run-Sweep.md
- Compromise: Session store and ledger writes, `resourceLoader`, a tool's `validate`, `describeModel`, custom compaction triggers, `catalogCost`, a stored-result read during a replay, and a custom loop that ignores `run.signal` can still hold a run after an abort.
- Implications: A host whose store hangs still has a run that does not end. A handler or provider that lost its race keeps running; only its result is dropped.

## Shorten what an aborted run waits for
- Section: Compromises Made
- Priority: P3
- Source: plans/276-Phase-22-Part-I-Long-Tasks-And-Orchestration-Tool-Result-Offload-Per-Tool-Budgets-Hook-Time-Limits-Workflow-Fan-Out-Speculation-Deadlines-Cancel-Versioning-Sagas-And-A-Driver-Run-Sweep.md
- Compromise: Recording hooks share one second after the abort, and those that start later share one more. `putToolResult` gets half a second.
- Implications: An aborted run can take about two seconds when a handler hangs. A call whose own recording handler hangs gets the abort error although its tool ran.

## Give stored tool results an off switch
- Section: Compromises Made
- Priority: P3
- Source: plans/276-Phase-22-Part-I-Long-Tasks-And-Orchestration-Tool-Result-Offload-Per-Tool-Budgets-Hook-Time-Limits-Workflow-Fan-Out-Speculation-Deadlines-Cancel-Versioning-Sagas-And-A-Driver-Run-Sweep.md
- Compromise: The 512 KiB default cap is on for every host (owner decision 1). Storing the full result can only be made ineffective with `ceilings.storedToolResultBytes: 1`, which emits `tool.result_offload_failed` for each cut. A stored result is the redacted output before `tool.result` handlers.
- Implications: MCP results and extracted documents over 512 KiB are cut by default. A handler that removes content by tool name must also handle `read_tool_result`.

## Read a stored result without loading it whole
- Section: Compromises Made
- Priority: P3
- Source: plans/276-Phase-22-Part-I-Long-Tasks-And-Orchestration-Tool-Result-Offload-Per-Tool-Budgets-Hook-Time-Limits-Workflow-Fan-Out-Speculation-Deadlines-Cancel-Versioning-Sagas-And-A-Driver-Run-Sweep.md
- Compromise: Each `read_tool_result` page reads, parses and redacts the whole stored result. An archive or a retention delete holds a session and its stored results in memory.
- Implications: Paging through a result near 32 MiB is slow and costs memory for each page.

## Undo the finished items of a failed fan-out
- Section: Compromises Made
- Priority: P2
- Source: plans/276-Phase-22-Part-I-Long-Tasks-And-Orchestration-Tool-Result-Offload-Per-Tool-Budgets-Hook-Time-Limits-Workflow-Fan-Out-Speculation-Deadlines-Cancel-Versioning-Sagas-And-A-Driver-Run-Sweep.md
- Compromise: `compensate` does not run for the items of a `fanOut` that fails, and child runs of its items or of a loop body are not ended with the parent.
- Implications: Items with side effects need `settle: "all"` (README), or they stay done.

## Make workflow compensation at most once
- Section: Compromises Made
- Priority: P3
- Source: plans/276-Phase-22-Part-I-Long-Tasks-And-Orchestration-Tool-Result-Offload-Per-Tool-Budgets-Hook-Time-Limits-Workflow-Fan-Out-Speculation-Deadlines-Cancel-Versioning-Sagas-And-A-Driver-Run-Sweep.md
- Compromise: A compensation that a crash interrupts runs again with the same `iterationId`. A step that finishes after its `timeoutMs` counts as not completed and is not undone.
- Implications: `compensate` functions must be idempotent (README).

## Tighten the clean-up of speculative attempts
- Section: Compromises Made
- Priority: P3
- Source: plans/276-Phase-22-Part-I-Long-Tasks-And-Orchestration-Tool-Result-Offload-Per-Tool-Budgets-Hook-Time-Limits-Workflow-Fan-Out-Speculation-Deadlines-Cancel-Versioning-Sagas-And-A-Driver-Run-Sweep.md
- Compromise: `speculate` removes attempt worktrees best effort and reports no failure. A process killed between creating a worktree and recording it leaves one behind. `items()` and `route()` of an unfinished fan-out are called once more when a run ends, to find its child runs. A run waits for a merge that has started.
- Implications: Worktrees can be left on disk without a note, and a run can end later than its `timeoutMs`.

## Keep a scratchpad through a crash
- Section: Compromises Made
- Priority: P3
- Source: plans/276-Phase-22-Part-I-Long-Tasks-And-Orchestration-Tool-Result-Offload-Per-Tool-Budgets-Hook-Time-Limits-Workflow-Fan-Out-Speculation-Deadlines-Cancel-Versioning-Sagas-And-A-Driver-Run-Sweep.md
- Compromise: A persisted delegate scratchpad is saved only when the root session closes, a workflow scratchpad only on suspend. A failed run drops it.
- Implications: A crash loses the notes. A failed run that is resumed starts with an empty scratchpad.

## Find every vendor process the driver sweep should stop
- Section: Compromises Made
- Priority: P3
- Source: plans/276-Phase-22-Part-I-Long-Tasks-And-Orchestration-Tool-Result-Offload-Per-Tool-Budgets-Hook-Time-Limits-Workflow-Fan-Out-Speculation-Deadlines-Cancel-Versioning-Sagas-And-A-Driver-Run-Sweep.md
- Compromise: The sweep skips a process group whose leader has exited, a vendor whose host died before `trackVendor`, and records of another host name or pid namespace. The macOS path was not run.
- Implications: Tools left by a vendor can keep running, and a restarted container keeps old run directories (docs/drivers.md names the manual clean-up).

## Start each schedule tick once across owners and clocks
- Section: Compromises Made
- Priority: P3
- Source: plans/276-Phase-22-Part-I-Long-Tasks-And-Orchestration-Tool-Result-Offload-Per-Tool-Budgets-Hook-Time-Limits-Workflow-Fan-Out-Speculation-Deadlines-Cancel-Versioning-Sagas-And-A-Driver-Run-Sweep.md
- Compromise: `schedules` has one lease per schedule and target owner, replays no missed tick, and needs clocks within 25 seconds of each other.
- Implications: Agents that register a target with different owners, for example in a rolling deploy, each start the tick.

## Decide between the two schedulers
- Section: Further Actions
- Priority: P2
- Source: plans/276-Phase-22-Part-I-Long-Tasks-And-Orchestration-Tool-Result-Offload-Per-Tool-Budgets-Hook-Time-Limits-Workflow-Fan-Out-Speculation-Deadlines-Cancel-Versioning-Sagas-And-A-Driver-Run-Sweep.md
- What: Decide whether `@arnilo/prism-extensions/schedules` (plan decision 3) and the durable `createScheduler` of `@arnilo/prism-hosts/headless` both stay.
- Why: They overlap. The review found the second one only after the plan had named the first. Their READMEs say when to use which.

## Decide whether a context overflow counts against a circuit
- Section: Further Actions
- Priority: P2
- Source: plans/276-Phase-22-Part-I-Long-Tasks-And-Orchestration-Tool-Result-Offload-Per-Tool-Budgets-Hook-Time-Limits-Workflow-Fan-Out-Speculation-Deadlines-Cancel-Versioning-Sagas-And-A-Driver-Run-Sweep.md
- What: In the model router, a thrown context overflow, or one reported while a fallback remains, counts as a provider failure.
- Why: One long session can open the circuit of a healthy model for everybody. The behavior is older than plan 276.

## Check `cost-latency` routing in the package config
- Section: Further Actions
- Priority: P2
- Source: plans/276-Phase-22-Part-I-Long-Tasks-And-Orchestration-Tool-Result-Offload-Per-Tool-Budgets-Hook-Time-Limits-Workflow-Fan-Out-Speculation-Deadlines-Cancel-Versioning-Sagas-And-A-Driver-Run-Sweep.md
- What: The schema refuses `cost` on a candidate, so the policy probably ranks nothing when it is set by config. After a pick, candidates listed before it are skipped on failure.
- Why: The policy may not work, and a request can have no fallback. The behavior is older than plan 276.

## Clamp `maxToolTimeMs` to the longest timer
- Section: Further Actions
- Priority: P3
- Source: plans/276-Phase-22-Part-I-Long-Tasks-And-Orchestration-Tool-Result-Offload-Per-Tool-Budgets-Hook-Time-Limits-Workflow-Fan-Out-Speculation-Deadlines-Cancel-Versioning-Sagas-And-A-Driver-Run-Sweep.md
- What: A `limits.maxToolTimeMs` above about 24.8 days fires at once in `src/tools.ts`. Clamp it, as `maxHookTimeMs` does.
- Why: A host that sets a very long limit gets an immediate timeout.

## Store the full result of a resumed child run
- Section: Further Actions
- Priority: P3
- Source: plans/276-Phase-22-Part-I-Long-Tasks-And-Orchestration-Tool-Result-Offload-Per-Tool-Budgets-Hook-Time-Limits-Workflow-Fan-Out-Speculation-Deadlines-Cancel-Versioning-Sagas-And-A-Driver-Run-Sweep.md
- What: A nested child that settles on resume is cut without a stored copy. Offload it as the direct path does.
- Why: The model cannot read the rest of that result.

## Cap results answered to a vendor through `run.ask()`
- Section: Further Actions
- Priority: P3
- Source: plans/276-Phase-22-Part-I-Long-Tasks-And-Orchestration-Tool-Result-Offload-Per-Tool-Budgets-Hook-Time-Limits-Workflow-Fan-Out-Speculation-Deadlines-Cancel-Versioning-Sagas-And-A-Driver-Run-Sweep.md
- What: A `{ respond }` decision returned to an external agent is not capped.
- Why: It never reaches the transcript, but a very large one still goes to the vendor.

## Say why a plain agent node could not get its worktree back
- Section: Further Actions
- Priority: P3
- Source: plans/276-Phase-22-Part-I-Long-Tasks-And-Orchestration-Tool-Result-Offload-Per-Tool-Budgets-Hook-Time-Limits-Workflow-Fan-Out-Speculation-Deadlines-Cancel-Versioning-Sagas-And-A-Driver-Run-Sweep.md
- What: On resume, an `agentNode` reports every rebind error, `workspace_limit` included, as `worktree_lost`. Tell them apart as `speculate` does.
- Why: The host is told that work is gone when only a limit is reached.

## Give packages a redaction call and a session-deleted hook
- Section: Further Actions
- Priority: P3
- Source: plans/276-Phase-22-Part-I-Long-Tasks-And-Orchestration-Tool-Result-Offload-Per-Tool-Budgets-Hook-Time-Limits-Workflow-Fan-Out-Speculation-Deadlines-Cancel-Versioning-Sagas-And-A-Driver-Run-Sweep.md
- What: Add both to `PackageAPI`, with an agent identity that is stable over a reload.
- Why: The scratchpad cannot save values written through its service without them, and a deleted session keeps its scratchpad record until the host calls `drop`.

## Move two old literal limits into constants
- Section: Further Actions
- Priority: P3
- Source: plans/276-Phase-22-Part-I-Long-Tasks-And-Orchestration-Tool-Result-Offload-Per-Tool-Budgets-Hook-Time-Limits-Workflow-Fan-Out-Speculation-Deadlines-Cancel-Versioning-Sagas-And-A-Driver-Run-Sweep.md
- What: `bytes ?? 4` in `workflows/src/checkpoint-core.ts` and `workflows/src/run/checkpoint.ts`.
- Why: The limits inventory reports them. They are older than plan 276.

## Rebaseline the export and size budgets
- Status: done — plan 278 Task 12 (2026-12-27).
- Section: Compromises Made
- Priority: P2
- Source: plans/276-Phase-22-Part-I-Long-Tasks-And-Orchestration-Tool-Result-Offload-Per-Tool-Budgets-Hook-Time-Limits-Workflow-Fan-Out-Speculation-Deadlines-Cancel-Versioning-Sagas-And-A-Driver-Run-Sweep.md
- Compromise: Plan 276 added 42 kernel and 132 extensions exports to budgets that were already over their ceilings; `scripts/budgets.json` was not raised.
- Implications: The budget gate cannot show new growth until an owner sets new ceilings.

## Refuse redirects of the remote browser's WebSocket handshake
- Section: Compromises Made
- Priority: P2
- Source: plans/277-Phase-22-Part-J-Web-And-Browser-Keyboard-And-History-Actions-A-Remote-CDP-Browser-PDF-And-Text-Fetch-Batch-Fetch-Revalidation-And-A-Polite-Crawl.md
- Compromise: Playwright 1.63 follows one redirect of the handshake to any address, also a plaintext one. It drops `Authorization` but sends the other headers, and has no public switch.
- Implications: A token in another header, such as `X-Api-Key`, can reach a host the config does not name. The README advises `Authorization`.

## Notice a dead remote browser connection sooner
- Section: Compromises Made
- Priority: P2
- Source: plans/277-Phase-22-Part-J-Web-And-Browser-Keyboard-And-History-Actions-A-Remote-CDP-Browser-PDF-And-Text-Fetch-Batch-Fetch-Revalidation-And-A-Polite-Crawl.md
- Compromise: `browser_open` has no deadline around creating a context.
- Implications: A connection that died without being closed can hold `browser_open` for minutes.

## Cap the memory of PDF parsing
- Section: Compromises Made
- Priority: P2
- Source: plans/277-Phase-22-Part-J-Web-And-Browser-Keyboard-And-History-Actions-A-Remote-CDP-Browser-PDF-And-Text-Fetch-Batch-Fetch-Revalidation-And-A-Polite-Crawl.md
- Compromise: Bun ignores worker `resourceLimits`; only `pdfTimeoutMs` and one PDF at a time limit the parser.
- Implications: A small hostile PDF can use more than 1 GB for a few seconds.

## Read PDFs over 2 MiB by default
- Section: Compromises Made
- Priority: P2
- Source: plans/277-Phase-22-Part-J-Web-And-Browser-Keyboard-And-History-Actions-A-Remote-CDP-Browser-PDF-And-Text-Fetch-Batch-Fetch-Revalidation-And-A-Polite-Crawl.md
- Compromise: The default `maxResponseBytes` of 2 MiB also holds for PDF.
- Implications: Many papers fail with `ERR_PRISM_WEB_LIMIT` until the host raises the limit for all pages. An owner can set a separate PDF limit.

## Check back and forward before the move without CDP
- Section: Compromises Made
- Priority: P3
- Source: plans/277-Phase-22-Part-J-Web-And-Browser-Keyboard-And-History-Actions-A-Remote-CDP-Browser-PDF-And-Text-Fetch-Batch-Fetch-Revalidation-And-A-Polite-Crawl.md
- Compromise: On Firefox and WebKit the destination is checked only after the page has moved, and a move between two entries with the same URL is reported as no history entry.
- Implications: A denied page can load for a moment before it is closed; its requests are still checked.

## Keep pages from writing the shared clipboard
- Section: Compromises Made
- Priority: P3
- Source: plans/277-Phase-22-Part-J-Web-And-Browser-Keyboard-And-History-Actions-A-Remote-CDP-Browser-PDF-And-Text-Fetch-Batch-Fetch-Revalidation-And-A-Polite-Crawl.md
- Compromise: `press` refuses to copy, cut and paste, but a page's own copy button still writes the clipboard that all sessions share. `Control+Y` (redo) is refused too.
- Implications: No action can paste the text, but a person at a headed browser can.

## Read more robots and sitemap signals
- Section: Compromises Made
- Priority: P3
- Source: plans/277-Phase-22-Part-J-Web-And-Browser-Keyboard-And-History-Actions-A-Remote-CDP-Browser-PDF-And-Text-Fetch-Batch-Fetch-Revalidation-And-A-Polite-Crawl.md
- Compromise: `X-Robots-Tag` and `.xml.gz` sitemaps are not supported, a 429 for robots.txt allows everything (as RFC 9309 says for 4xx), and rules past 512 KiB or 10,000 are not seen.
- Implications: A crawl can follow links a site marked only in a header, or miss pages of a site with compressed sitemaps.

## Share the unused characters and running searches of a call
- Section: Compromises Made
- Priority: P3
- Source: plans/277-Phase-22-Part-J-Web-And-Browser-Keyboard-And-History-Actions-A-Remote-CDP-Browser-PDF-And-Text-Fetch-Batch-Fetch-Revalidation-And-A-Polite-Crawl.md
- Compromise: A short or failed page of a batch does not give its share of `max_chars` to the others, and two identical searches at the same moment both go to the provider.
- Implications: A batch can return less text than allowed, and parallel searches can cost twice.

## Spend maxPages only on readable pages
- Section: Compromises Made
- Priority: P3
- Source: plans/277-Phase-22-Part-J-Web-And-Browser-Keyboard-And-History-Actions-A-Remote-CDP-Browser-PDF-And-Text-Fetch-Batch-Fetch-Revalidation-And-A-Polite-Crawl.md
- Compromise: `web_crawl` requests links to images and archives and then skips them for their type.
- Implications: Such links use up `maxPages`.

## Rebaseline the prism-tools export and assertion budgets
- Status: done — plan 278 Task 12 (2026-12-27).
- Section: Compromises Made
- Priority: P2
- Source: plans/277-Phase-22-Part-J-Web-And-Browser-Keyboard-And-History-Actions-A-Remote-CDP-Browser-PDF-And-Text-Fetch-Batch-Fetch-Revalidation-And-A-Polite-Crawl.md
- Compromise: Plan 277 added types and tool fields to budgets that were already over their ceilings; `scripts/budgets.json` was not raised.
- Implications: The export measure of `@arnilo/prism-tools` went from 2,235 to 2,355 (ceiling 1,875), and non-null assertions in the browser tests from 110 to 128 (recorded 92). The gate cannot show new growth until an owner sets new ceilings.

## Correct the PDF worker claim in the document reader
- Section: Further Actions
- Priority: P2
- Source: plans/277-Phase-22-Part-J-Web-And-Browser-Keyboard-And-History-Actions-A-Remote-CDP-Browser-PDF-And-Text-Fetch-Batch-Fetch-Revalidation-And-A-Polite-Crawl.md
- What: `packages/tools/work/src/document-reader/parsers.ts` says that pdf-parse works in a worker. It does not under Bun. Fix the comment, and run the parser in a worker as native fetch does.
- Why: A large PDF read with the work tools can block the event loop.

## Check the final URL after click and type
- Section: Further Actions
- Priority: P2
- Source: plans/277-Phase-22-Part-J-Web-And-Browser-Keyboard-And-History-Actions-A-Remote-CDP-Browser-PDF-And-Text-Fetch-Batch-Fetch-Revalidation-And-A-Polite-Crawl.md
- What: `press` checks the page's URL afterwards. `click` and `type` rely on request routing and the redirect guard only.
- Why: One rule for all actions that can navigate.

## Test PDFs with CJK character maps
- Section: Further Actions
- Priority: P3
- Source: plans/277-Phase-22-Part-J-Web-And-Browser-Keyboard-And-History-Actions-A-Remote-CDP-Browser-PDF-And-Text-Fetch-Batch-Fetch-Revalidation-And-A-Polite-Crawl.md
- What: No `cMapUrl` is passed to pdf.js. Try PDFs with predefined CJK maps.
- Why: Their text may be missing without a message.

## Test a hosted remote browser and a public crawl
- Review (plan 278 Task 15, 2026-12-28): public `web_crawl` passed on `https://example.com/` and `https://www.iana.org/` (3 pages, robots.txt 200); hosted remote browser remains unrun because D6 named no vendor endpoint (local Chromium over CDP relay passed 4 tests).
- Section: Further Actions
- Priority: P2
- Source: plans/277-Phase-22-Part-J-Web-And-Browser-Keyboard-And-History-Actions-A-Remote-CDP-Browser-PDF-And-Text-Fetch-Batch-Fetch-Revalidation-And-A-Polite-Crawl.md
- What: Run `remote` against one vendor, and `web_crawl` and a 304 against public sites.
- Why: Plan 277 tested them only against a local Chromium and local servers.

## Mask config values that a package marks as secret
- Section: Further Actions
- Priority: P3
- Source: plans/277-Phase-22-Part-J-Web-And-Browser-Keyboard-And-History-Actions-A-Remote-CDP-Browser-PDF-And-Text-Fetch-Batch-Fetch-Revalidation-And-A-Polite-Crawl.md
- What: Let `agent.inspect()` mask the query of URLs in config, or let a package mark a value.
- Why: A token in the path of a literal `remote.endpoint` is shown today.

## Add web_crawl to the injection evals
- Section: Further Actions
- Priority: P3
- Source: plans/277-Phase-22-Part-J-Web-And-Browser-Keyboard-And-History-Actions-A-Remote-CDP-Browser-PDF-And-Text-Fetch-Batch-Fetch-Revalidation-And-A-Polite-Crawl.md
- What: `packages/hosts/evals/src/injection-attacks.ts` and the reference dataset carry attacks only through `web_fetch`.
- Why: `web_crawl` is another way for untrusted text to reach the model.

## Offer robots.txt in createNativeFetch
- Section: Further Actions
- Priority: P3
- Source: plans/277-Phase-22-Part-J-Web-And-Browser-Keyboard-And-History-Actions-A-Remote-CDP-Browser-PDF-And-Text-Fetch-Batch-Fetch-Revalidation-And-A-Polite-Crawl.md
- What: Add a robots option to the public factory if a host that builds its tools by hand asks for it.
- Why: It exists only in the package config.

## Let the smaller screenshot retry cover the megapixel limit
- Section: Further Actions
- Priority: P3
- Source: plans/277-Phase-22-Part-J-Web-And-Browser-Keyboard-And-History-Actions-A-Remote-CDP-Browser-PDF-And-Text-Fetch-Batch-Fetch-Revalidation-And-A-Polite-Crawl.md
- What: An image over `maxScreenshotMegapixels` is refused at once.
- Why: The retry at half the width would often pass.

## Find why a proven reminder is ignored
- Section: Further Actions
- Priority: P3
- Source: plans/223-Phase-11-Part-O24-Memory-System-Combined-Check-Held-Out-Acceptance-Defaults-Claims-Graduation-And-Skills.md
- What: read live 2026-12-26 on Nemotron 3 Super, the session-start reminder changed nothing (36 of 40 repeats in both arms). Test wording, position and any competing hint that names the failing command on another model before relying on it. A paid run needs the owner's yes and a cap.
- Why: it is off by default since 2026-12-26 (owner) and has shown no benefit; it should not be turned back on without this.

## Let Sleep retry a proposal the grounding gate refused
- Section: Further Actions
- Priority: P2
- Source: plans/223-Phase-11-Part-O24-Memory-System-Combined-Check-Held-Out-Acceptance-Defaults-Claims-Graduation-And-Skills.md
- What: send one retry that names the ungrounded words, as Rehearsal now does.
- Why: on scale the gate refused 200 `semanticize` and 191 `procedures` proposals; Nemotron paraphrases.

## Report an empty or cut-off Sleep reply as a failure
- Section: Further Actions
- Priority: P2
- Source: plans/223-Phase-11-Part-O24-Memory-System-Combined-Check-Held-Out-Acceptance-Defaults-Claims-Graduation-And-Skills.md
- What: a truncated or empty reply reads as "nothing to learn". Count it as `model_failed`.
- Why: Hy4 Flash returned no text in 3 of 50 smoke calls and Sleep reported a clean pass.

## Replace or re-scale the acquisition family for small models
- Section: Further Actions
- Priority: P2
- Source: plans/223-Phase-11-Part-O24-Memory-System-Combined-Check-Held-Out-Acceptance-Defaults-Claims-Graduation-And-Skills.md
- What: its test sessions rarely reach the graded step on a small model, and its tasks share nothing Sleep could learn from.
- Why: 110 of 288 sessions reached the step and 6 succeeded, so the family could not show a difference.

## Do not score a cut-off session as no repeat in RF
- Section: Further Actions
- Priority: P3
- Source: plans/223-Phase-11-Part-O24-Memory-System-Combined-Check-Held-Out-Acceptance-Defaults-Claims-Graduation-And-Skills.md
- What: a session the kernel stops before the command counts as a pass; exclude it, as `beside.finishedRF` does.
- Why: in the stopped `nem3` run this made the arm with more cut-offs look better.

## Packing instead of consolidating content
- Section: Compromises Made
- Priority: P2
- Source: plans/223.1-Phase-11-Part-O24.1-Memory-System-Sleep-Consolidates-Fold-Sources-Merge-Repeats-And-Purge-So-The-Store-Shrinks.md
- Compromise: Sleep shrinks how notes are stored; it does not merge repeated knowledge.
- Implications: Saves 14 to 35% against no-Sleep, but a store still grows with every note.

## Recall is about a quarter slower on a packed store
- Section: Compromises Made
- Priority: P3
- Source: plans/223.1-Phase-11-Part-O24.1-Memory-System-Sleep-Consolidates-Fold-Sources-Merge-Repeats-And-Purge-So-The-Store-Shrinks.md
- Compromise: Median recall 3.7 to 4.6 ms on stores of about 475 notes.
- Implications: Under a millisecond here. A first broad search over 10,000 notes takes about 1.3 s.

## Test packed stores on macOS
- Section: Further Actions
- Priority: P2
- Source: plans/223.1-Phase-11-Part-O24.1-Memory-System-Sleep-Consolidates-Fold-Sources-Merge-Repeats-And-Purge-So-The-Store-Shrinks.md
- What: run `core/src` on macOS.
- Why: the layout needs SQLite 3.43 or later and Bun may load the system library there.

## Fix two Postgres memory tests that fail on a real server
- Section: Further Actions
- Priority: P2
- Source: plans/223.1-Phase-11-Part-O24.1-Memory-System-Sleep-Consolidates-Fold-Sources-Merge-Repeats-And-Purge-So-The-Store-Shrinks.md
- What: `postgres_lexical_recall_and_unmatched_terms` (stemmer expectation) and the 1k-tombstone statement count.
- Why: both fail at HEAD and hide new Postgres defects.

## Re-pin the memory gate records to the current criteria hash
- Section: Further Actions
- Priority: P3
- Source: plans/223.1-Phase-11-Part-O24.1-Memory-System-Sleep-Consolidates-Fold-Sources-Merge-Repeats-And-Purge-So-The-Store-Shrinks.md
- What: M-4.1, K-1, deferred M-T and long-Sleep records, and `activation.json`.
- Why: they refuse new runs since amendment 37.

## Stop stale processes rewriting the markdown store's session counters and grants
- Section: Further Actions
- Priority: P3
- Source: plans/223.1-Phase-11-Part-O24.1-Memory-System-Sleep-Consolidates-Fold-Sources-Merge-Repeats-And-Purge-So-The-Store-Shrinks.md
- What: apply the marks fix in `persistState` to `sessions`, access and share grants.
- Why: found by reading only; an old value could come back.

## Large files may keep a stray copy of forgotten text until Sleep
- Section: Compromises Made
- Priority: P3
- Source: plans/223.1-Phase-11-Part-O24.1-Memory-System-Sleep-Consolidates-Fold-Sources-Merge-Repeats-And-Purge-So-The-Store-Shrinks.md
- Compromise: files over 64 MiB are not checked after each forget.
- Implications: a host without Sleep must call `reclaimSpace()` itself. Postgres, backups, snapshots and old disk blocks are not covered.

## Make the first recall after opening a packed store faster
- Section: Further Actions
- Priority: P3
- Source: plans/223.1-Phase-11-Part-O24.1-Memory-System-Sleep-Consolidates-Fold-Sources-Merge-Repeats-And-Purge-So-The-Store-Shrinks.md
- What: it is about 2 ms (34%) slower than unpacked and sits at the 2 ms limit.
- Why: short sessions feel the first recall most.

## A2UI: a model can write to `Object.prototype` in the renderer page
- Status: done — plan 278 Task 9.2 (2026-12-27).
- Section: Further Actions
- Priority: P1
- Source: plans/278-Release-0.17.0.md (plan 278 Task 9.1)
- What: `setAtPointer` (`packages/hosts/ag-ui/src/renderer/core.ts`) followed `/__proto__/x` onto `Object.prototype` or `Array.prototype`. The renderer's structural pre-pass now refuses any decoded `__proto__` path token and drops the batch; `setAtPointer` descends only through own properties. `constructor` and `prototype` stay ordinary data keys (own descent makes them safe), so they are not refused. Component lookup uses `Object.hasOwn` (`renderer/bind.ts`), and component props are built with `Object.fromEntries` so an own `__proto__` prop stays data.
- Why: Confirmed with a probe: tool-call text from the model set a property on every object in the host page.

## Driver: a vendor call whose input is not an object is approved as `{}`
- Status: done — plan 278 Task 9.2 (2026-12-27).
- Section: Further Actions
- Priority: P1
- Source: plans/278-Release-0.17.0.md (plan 278 Task 9.1)
- What: `RunController.ask` (`src/loop/run-controller.ts`) replaced string, array, number and boolean input with `{}` for hooks and the confirm, then answered a plain allow. It now denies them with `invalid_arguments` before any hook or prompt (even a hook that answers `allow` cannot release it); `null` or omitted input stays `{}` and object arguments are unchanged. The raw input is never echoed. Prism does not wrap non-object input; an adapter for a free-text tool wraps it itself, for example `{ input: "..." }`.
- Why: Confirmed with a probe: the person saw `{}` and the vendor was allowed to run `rm -rf /`.

## ACP and MCP hosts: say that a pending approval does not show its arguments
- Section: Further Actions
- Priority: P2
- Source: plans/278-Release-0.17.0.md (plan 278 Task 9.1)
- What: ACP `session/request_permission` (`packages/hosts/acp/src/serve.ts:286`) and the MCP approval elicitation send only the tool name and still offer Allow. Send the redacted arguments, or say that they are missing. The MCP server also cuts a long package confirm without saying so.
- Why: AG-UI and channels already show the arguments or withhold Allow.

## Memory: the word "constructor" breaks ranking across scopes
- Section: Further Actions
- Priority: P2
- Source: plans/278-Release-0.17.0.md (plan 278 Task 9.1)
- What: `mergeLexicalStats` (`packages/memory/core/src/scoring.ts:174`) sums into a plain `{}`; use a `Map`. Every score becomes 0 when a query over several scopes has the word `constructor`. Give this to the memory track.
- Why: Confirmed on the Markdown store: the matching note was not in the results.

## Plain-object lookups with outside keys
- Section: Further Actions
- Priority: P3
- Source: plans/278-Release-0.17.0.md (plan 278 Task 9.1)
- What: Use own-property access in the Markdown store for a `threadId` of `__proto__` (`packages/memory/core/src/fabric/index.ts:343`), nested workflow state (`packages/extensions/workflows/src/run/validation.ts:85`) and run summary tool counts (`packages/extensions/observability/src/summary.ts:182`).
- Why: Each loses or corrupts a value for a key such as `__proto__` or `constructor`.

## Field policy: `redact` or `tokenize` on an object throws
- Section: Further Actions
- Priority: P3
- Source: plans/278-Release-0.17.0.md (plan 278 Task 9.1)
- What: `climb` puts the object in `active` before `shapePreserving` checks `active` (`packages/extensions/governance/src/field-policy.ts`), so a policy that redacts a whole object is always refused as "cyclic".
- Why: It fails closed, but the documented shape-preserving redaction of objects cannot work.

## Keep a steered message out of an open tool round
- Section: Further Actions
- Priority: P1
- Source: plans/223-Phase-11-Part-O24-Memory-System-Combined-Check-Held-Out-Acceptance-Defaults-Claims-Graduation-And-Skills.md
- What: a user message steered while a tool call waits for approval is stored between the call and its result, so the resumed request is out of order.
- Why: a provider may refuse it, and a later compaction can leave an orphan result that fails every later run of the session. Older than this plan; found 2026-12-26.

## Add a comparison forfeit gate to evals
- Review (plan 263, 2026-12-27): Further Actions from plan 263.
- Section: Further Actions
- Priority: P2
- Source: plans/263-Phase-21-Part-K-Channels-And-Evals-Approvals-That-Recover-Receivers-That-Report-Bounded-Journals-Authorized-Media-A-Channel-Adapter-Kit-And-Honest-Eval-Scores.md
- What: Add `maximumForfeits` (or an opt-in to count comparison forfeits) to eval thresholds so a cluster of infrastructure forfeits can fail a gate without changing `maximumFailures`.
- Why: Forfeits currently stay out of `failures`, so a run full of opponent outages passes a `maximumFailures` gate.

## Add a runIds filter to run and event queries
- Review (plan 263, 2026-12-27): Further Actions from plan 263.
- Section: Further Actions
- Priority: P2
- Source: plans/263-Phase-21-Part-K-Channels-And-Evals-Approvals-That-Recover-Receivers-That-Report-Bounded-Journals-Authorized-Media-A-Channel-Adapter-Kit-And-Honest-Eval-Scores.md
- What: Add `runIds` to `RunQuery`/`AgentEventQuery` so calibration can fetch one page of evaluations per query instead of four paged reads per feedback record.
- Why: Calibration reads currently page the run ledger and events repeatedly.

## Align failed-delivery retention with unresolved channel listings
- Review (plan 263, 2026-12-27): Further Actions from plan 263.
- Section: Further Actions
- Priority: P3
- Source: plans/263-Phase-21-Part-K-Channels-And-Evals-Approvals-That-Recover-Receivers-That-Report-Bounded-Journals-Authorized-Media-A-Channel-Adapter-Kit-And-Honest-Eval-Scores.md
- What: Make `isSettledReply` and `listUnresolved` agree on `delivery_failed`: it is deletable as settled past retention while still listed as unresolved work.
- Why: The two predicates disagree today; a failed reply older than retention is silently given up.

## Cap channel callback and polling retry waits
- Review (plan 263, 2026-12-27): Further Actions from plan 263.
- Section: Further Actions
- Priority: P3
- Source: plans/263-Phase-21-Part-K-Channels-And-Evals-Approvals-That-Recover-Receivers-That-Report-Bounded-Journals-Authorized-Media-A-Channel-Adapter-Kit-And-Honest-Eval-Scores.md
- What: Apply `maxRetryAfterMs` to `answerCallbackQuery` and the poll loop `getUpdates` waits, or record why they stay uncapped.
- Why: A long flood-control wait can keep the channel handle running or hide how long it is waiting.

## Share one base interface for channel connect options
- Review (plan 263, 2026-12-27): Further Actions from plan 263.
- Section: Further Actions
- Priority: P3
- Source: plans/263-Phase-21-Part-K-Channels-And-Evals-Approvals-That-Recover-Receivers-That-Report-Bounded-Journals-Authorized-Media-A-Channel-Adapter-Kit-And-Honest-Eval-Scores.md
- What: Decide whether the four `connect*` option interfaces should share a base type; current shared defaults live in `connectionStores`.
- Why: Impl is intentionally duplicated; a base interface changes four public baseline shapes for no behavior gain.

## Verify Firecrawl extract source checks against the live API
- Review (plan 264, 2026-12-27): Further Actions from plan 264.
- Section: Further Actions
- Priority: P2
- Source: plans/264-Phase-21-Part-L-Web-And-Browser-Close-Paths-Download-Budgets-Upload-Bytes-Obscura-Process-Hygiene-Fetch-Status-And-A-Smaller-Browser-Manager.md
- What: Run a keyed Firecrawl `/v2/extract` probe to prove `showSources: true` returns `sources` holding page URLs; if not, move `web_extract` to `/v2/scrape` with `json` format.
- Why: If `/v2/extract` returns no sources, `web_extract` under a `domains` policy always fails closed.

## Fix the browser package download test race
- Review (plan 264, 2026-12-27): Further Actions from plan 264.
- Section: Further Actions
- Priority: P3
- Source: plans/264-Phase-21-Part-L-Web-And-Browser-Close-Paths-Download-Budgets-Upload-Bytes-Obscura-Process-Hygiene-Fetch-Status-And-A-Smaller-Browser-Manager.md
- What: Fix `release_gate_refuses_a_download_it_did_not_ask_about`: wait on `manager.listDownloads(sessionId)` or the download notice instead of watching the quarantine directory before `lastDownloadId` is set.
- Why: The test flakes in about half of whole-file runs.

## Decide the browser checkpoint and shared sandbox helpers
- Review (plan 264, 2026-12-27): Further Actions from plan 264.
- Section: Further Actions
- Priority: P3
- Source: plans/264-Phase-21-Part-L-Web-And-Browser-Close-Paths-Download-Budgets-Upload-Bytes-Obscura-Process-Hygiene-Fetch-Status-And-A-Smaller-Browser-Manager.md
- What: Owner call: keep or delete `createBrowserCheckpointLedger` and `createSharedSandboxBrowserOptions`; if deleting, also remove their docs, four limits rows and baselines and run the retired-name sweep.
- Why: Both are documented host features but nothing in the repo wires them.

## Cache obscura_fetch pages across slices
- Review (plan 264, 2026-12-27): Further Actions from plan 264.
- Section: Further Actions
- Priority: P3
- Source: plans/264-Phase-21-Part-L-Web-And-Browser-Close-Paths-Download-Budgets-Upload-Bytes-Obscura-Process-Hygiene-Fetch-Status-And-A-Smaller-Browser-Manager.md
- What: Route `obscura_fetch` through the session fetch cache keyed by URL, `dump` and `selector` so reading a long dump in slices runs Obscura once.
- Why: Today each slice runs Obscura again and the page can change between slices.

## Mark CLI output-limit failures after a process ran
- Review (plan 265, 2026-12-27): Further Actions from plan 265.
- Section: Further Actions
- Priority: P2
- Source: plans/265-Phase-21-Part-M-Work-OpenAPI-Computer-Use-And-Research-Drafts-That-Execute-Once-Honest-Failures-Pages-And-Queues-Bounded-Schemas-Device-Sessions-And-Per-Run-Repairs.md
- What: Raise CLI output-limit errors (`stdout`/`stderr` caps, `parseCliJson`/`parseCliNdjson`) with a post-spawn marker so connector write drafts become `unknown` instead of terminal "not sent".
- Why: The CLI may already have sent the write; the current error classification is misleading.

## Run the gws argv live leg and switch to --name=value
- Review (plan 265, 2026-12-27): Further Actions from plan 265.
- Section: Further Actions
- Priority: P3
- Source: plans/265-Phase-21-Part-M-Work-OpenAPI-Computer-Use-And-Research-Drafts-That-Execute-Once-Honest-Failures-Pages-And-Queues-Bounded-Schemas-Device-Sessions-And-Per-Run-Repairs.md
- What: Run `work/gws-argv-live` against a throwaway Google account; if it passes, switch the gws CLI builder to one `--name=value` token and drop its refusal of values starting with `-`.
- Why: Gmail subjects/bodies starting with `-` cannot be sent through the gws CLI adapter today.

## Validate connector drafts before saving them
- Review (plan 265, 2026-12-27): Further Actions from plan 265.
- Section: Further Actions
- Priority: P3
- Source: plans/265-Phase-21-Part-M-Work-OpenAPI-Computer-Use-And-Research-Drafts-That-Execute-Once-Honest-Failures-Pages-And-Queues-Bounded-Schemas-Device-Sessions-And-Per-Run-Repairs.md
- What: Add an adapter `validate(op, args)` hook that runs the argv builder before a write draft is saved and refuses drafts that can only fail at execution.
- Why: A bad `bodyContentType` or similar value is stored in a draft and only rejected after approval.

## Give document-reader PDF tests an explicit timeout
- Review (plan 265, 2026-12-27): Further Actions from plan 265.
- Section: Further Actions
- Priority: P3
- Source: plans/265-Phase-21-Part-M-Work-OpenAPI-Computer-Use-And-Research-Drafts-That-Execute-Once-Honest-Failures-Pages-And-Queues-Bounded-Schemas-Device-Sessions-And-Per-Run-Repairs.md
- What: Set an explicit timeout on PDF-extract tests in `document-reader/__tests__/index.test.ts` or close the pool before `worker-pool.test.ts` count assertions.
- Why: Under load the 5 s default times out and leaves pool tasks that fail later count checks.

## Make limits-inventory --emit-docs honor --dry-run
- Review (plan 265, 2026-12-27): Further Actions from plan 265.
- Section: Further Actions
- Priority: P3
- Source: plans/265-Phase-21-Part-M-Work-OpenAPI-Computer-Use-And-Research-Drafts-That-Execute-Once-Honest-Failures-Pages-And-Queues-Bounded-Schemas-Device-Sessions-And-Per-Run-Repairs.md
- What: Make `bun scripts/limits-inventory.mjs --emit-docs --dry-run` print a diff or reject unknown flags instead of writing `docs/limits.md`.
- Why: A check command can currently overwrite hand edits.

## Enforce the research config limits in schema or README
- Review (plan 265, 2026-12-27): Further Actions from plan 265.
- Section: Further Actions
- Priority: P3
- Source: plans/265-Phase-21-Part-M-Work-OpenAPI-Computer-Use-And-Research-Drafts-That-Execute-Once-Honest-Failures-Pages-And-Queues-Bounded-Schemas-Device-Sessions-And-Per-Run-Repairs.md
- What: Add `maximum: 3` for `maxRepairs` and `maximum: 5000` for `maxSources` to `toolsResearchConfigSchema` with rejection tests, or correct `packages/tools/research/README.md`.
- Why: The README promises bounds the schema does not enforce.

## Record non-web_search tools as search sources
- Review (plan 265, 2026-12-27): Further Actions from plan 265.
- Section: Further Actions
- Priority: P3
- Source: plans/265-Phase-21-Part-M-Work-OpenAPI-Computer-Use-And-Research-Drafts-That-Execute-Once-Honest-Failures-Pages-And-Queues-Bounded-Schemas-Device-Sessions-And-Per-Run-Repairs.md
- What: Add a `searchTools` config list (default `["web_search"]`) so host search tools under other names are recorded as `via: "search"`.
- Why: Only `web_search` gets search provenance today; other search tools count as fetches.

## Keep numeric text precision in parseXlsxBytes
- Review (plan 265, 2026-12-27): Further Actions from plan 265.
- Section: Further Actions
- Priority: P3
- Source: plans/265-Phase-21-Part-M-Work-OpenAPI-Computer-Use-And-Research-Drafts-That-Execute-Once-Honest-Failures-Pages-And-Queues-Bounded-Schemas-Device-Sessions-And-Per-Run-Repairs.md
- What: Preserve 20-digit numeric text in `parseXlsxBytes` (for example through `DecimalCellValue`) instead of reading it as a JavaScript number.
- Why: Numeric identifiers can lose precision in the document model even though `parseWorkbook` keeps them as decimals.

## Close SQLite persistence and ledger handles on dispose
- Review (plan 266, 2026-12-27): Further Actions from plan 266.
- Section: Further Actions
- Priority: P2
- Source: plans/266-Phase-21-Part-N-Host-Builder-Reference-Host-Templates-And-Examples-Exit-And-Signal-Paths-Schema-Config-Dead-Scaffolds-And-Generated-Example-Data.md
- What: Make `@arnilo/prism-extensions/store-sqlite` persistence and `runLedgerConfig` close on agent dispose, and add disposal coverage.
- Why: Every reference-host worker leaks one or two SQLite handles per open.

## Publish one home for the stream-cli reference dialect
- Review (plan 266, 2026-12-27): Further Actions from plan 266.
- Section: Further Actions
- Priority: P3
- Source: plans/266-Phase-21-Part-N-Host-Builder-Reference-Host-Templates-And-Examples-Exit-And-Signal-Paths-Schema-Config-Dead-Scaffolds-And-Generated-Example-Data.md
- What: Publish the reference `stream-cli` dialect and adapter once (for example under `@arnilo/prism-hosts/driver-process/testing`) and delete the copies in `apps/prism-agent` and `examples/adapters`; decide reference-host import allow-list.
- Why: The copies already differ slightly and the reference host cannot import the example.

## Run docs/host.md snippets in the docs test
- Review (plan 266, 2026-12-27): Further Actions from plan 266.
- Section: Further Actions
- Priority: P3
- Source: plans/266-Phase-21-Part-N-Host-Builder-Reference-Host-Templates-And-Examples-Exit-And-Signal-Paths-Schema-Config-Dead-Scaffolds-And-Generated-Example-Data.md
- What: Add an executed-snippet check for `docs/host.md` and `docs/manifest.md` so the `createAgent`/`createScriptedHostUi` examples are tested against the workspace.
- Why: Only a one-off scan checks those snippets today.

## Make contracts-core type-only exports an explicit list
- Review (plan 267, 2026-12-27): Further Actions from plan 267.
- Section: Further Actions
- Priority: P3
- Source: plans/267-Phase-21-Part-O-Repository-Hygiene-A-Complexity-Ceiling-A-Kernel-Util-Subpath-Dead-Exports-Named-Swallows-And-A-Config-Key-Gate.md
- What: Replace the root `export type * from "./contracts.js"` with an explicit type list or move the 13 values out of `contracts-core`, so they leave the type space and compat baseline too.
- Why: Those removed values still compile in type position and keep baseline rows.

## Surface remote agent-event pump failures
- Review (plan 267, 2026-12-27): Further Actions from plan 267.
- Section: Further Actions
- Priority: P2
- Source: plans/267-Phase-21-Part-O-Repository-Hygiene-A-Complexity-Ceiling-A-Kernel-Util-Subpath-Dead-Exports-Named-Swallows-And-A-Config-Key-Gate.md
- What: In `hosts/remote/src/serve.ts`, report a forwarding failure from the agent-event pump as a status/close reason instead of silently ending the pump.
- Why: Forwarders currently catch their own errors, but a throwing one would end the pump with no signal.

## Surface remote client SSE parse errors
- Review (plan 267, 2026-12-27): Further Actions from plan 267.
- Section: Further Actions
- Priority: P2
- Source: plans/267-Phase-21-Part-O-Repository-Hygiene-A-Complexity-Ceiling-A-Kernel-Util-Subpath-Dead-Exports-Named-Swallows-And-A-Config-Key-Gate.md
- What: Pass SSE parse errors (for example an oversized frame) from `hosts/remote/src/transports/client.ts` to the transport `onerror`/close reason, and note the util allow-list for the reference host if needed.
- Why: The client closes silently instead of reporting the parse error.

## Yield in the coding output accumulator on large outputs
- Review (plan 267, 2026-12-27): Further Actions from plan 267.
- Section: Further Actions
- Priority: P2
- Source: plans/267-Phase-21-Part-O-Repository-Hygiene-A-Complexity-Ceiling-A-Kernel-Util-Subpath-Dead-Exports-Named-Swallows-And-A-Config-Key-Gate.md
- What: Yield between chunks or decode lazily in the coding output accumulator so a fast child producing ~15 MiB in one macrotask does not block the event loop for up to ~400 ms.
- Why: `appendDecodedText` and `trimTail` are CPU-bound on large bursts despite async spill writes.

## Stabilize hard_deny_decision_budget under load
- Review (plan 267, 2026-12-27): Further Actions from plan 267.
- Section: Further Actions
- Priority: P3
- Source: plans/267-Phase-21-Part-O-Repository-Hygiene-A-Complexity-Ceiling-A-Kernel-Util-Subpath-Dead-Exports-Named-Swallows-And-A-Config-Key-Gate.md
- What: Scale `hard_deny_decision_budget` by `isMachineLoaded()` like the startup budget, or raise its 50 ms ceiling.
- Why: The 1,000-decision budget fails at high load averages with or without plan 267 changes.

## Offer an async file credential store variant
- Review (plan 267, 2026-12-27): Further Actions from plan 267.
- Section: Further Actions
- Priority: P3
- Source: plans/267-Phase-21-Part-O-Repository-Hygiene-A-Complexity-Ceiling-A-Kernel-Util-Subpath-Dead-Exports-Named-Swallows-And-A-Config-Key-Gate.md
- What: Add an async `createFileCredentialStore` variant or document that hosts using the plaintext file store as a resolver backend during runs must supply their own async wrapper.
- Why: The synchronous store remains counted in the sync-call budget.

## Add v0.16.1 to the retired-names tag set
- Review (plan 267, 2026-12-27): Further Actions from plan 267.
- Section: Further Actions
- Priority: P3
- Source: plans/267-Phase-21-Part-O-Repository-Hygiene-A-Complexity-Ceiling-A-Kernel-Util-Subpath-Dead-Exports-Named-Swallows-And-A-Config-Key-Gate.md
- What: Add `v0.16.1` to `scripts/retired-names.mjs` `DEFAULT_FROM_TAGS` now that the memory work is committed so newer removed names are swept.
- Why: Without the tag, names newer than v0.14.3 such as `resolvePackageExport` are not retired.

## Reduce default gate time
- Review (plan 267, 2026-12-27): Further Actions from plan 267.
- Section: Further Actions
- Priority: P2
- Source: plans/267-Phase-21-Part-O-Repository-Hygiene-A-Complexity-Ceiling-A-Kernel-Util-Subpath-Dead-Exports-Named-Swallows-And-A-Config-Key-Gate.md
- What: Owner decision: merge `scripts/quality-gates.test.mjs` into lint/budget gates and/or move the `legacy-registry` trio out of default `GATE_FILES` into the release workflow.
- Why: Those live phase-numbered gates duplicate lint/workflow work and cost about 95 s in isolation.

## Fix dangling phase27 references in docs and evals
- Review (plan 267, 2026-12-27): Further Actions from plan 267.
- Section: Further Actions
- Priority: P3
- Source: plans/267-Phase-21-Part-O-Repository-Hygiene-A-Complexity-Ceiling-A-Kernel-Util-Subpath-Dead-Exports-Named-Swallows-And-A-Config-Key-Gate.md
- What: Fix references in `docs/operations.md`, `docs/disaster-recovery.md`, and `packages/hosts/evals/src/erp-invariants.ts` plus its test that name scripts absent from the tree.
- Why: Readers and tests run commands that no longer exist.

## Rewrite public history to remove personal-data screenshots
- Review (plan 267, 2026-12-27): Further Actions from plan 267.
- Section: Further Actions
- Priority: P2
- Source: plans/267-Phase-21-Part-O-Repository-Hygiene-A-Complexity-Ceiling-A-Kernel-Util-Subpath-Dead-Exports-Named-Swallows-And-A-Config-Key-Gate.md
- What: Owner decision: decide whether to rewrite git history to remove the deleted `c1.jpg`/`c1.png` screenshots of an OAuth account picker from earlier commits.
- Why: The files are gone from the working tree but remain in history and contain personal data.

## Add prism_doctor to host-builder
- Review (plan 268, 2026-12-27): Further Actions from plan 268.
- Section: Further Actions
- Priority: P3
- Source: plans/268-Phase-22-Part-A-Phase-Review-Roadmap-Entry-Host-Scaffolds-Host-CLI-Kit-Typed-Host-Config-Manifest-Restore-Doctor-And-Host-Builder-Checks.md
- What: Expose the kernel `doctor()` report through a read-only `prism_doctor` tool in `@arnilo/prism-hosts/host-builder`.
- Why: Hosts without the host-builder package can already call `doctor()`; adding the tool surfaces it where host checks live.

## Add principal to AG-UI authorization
- Review (plan 268, 2026-12-27): Further Actions from plan 268.
- Section: Further Actions
- Priority: P3
- Source: plans/268-Phase-22-Part-A-Phase-Review-Roadmap-Entry-Host-Scaffolds-Host-CLI-Kit-Typed-Host-Config-Manifest-Restore-Doctor-And-Host-Builder-Checks.md
- What: Add `principal`/`runOptionsFor` to AG-UI authorization and remove the reference host `Session` proxy wrapper.
- Why: Per-request principal is injected through a proxy because the public AG-UI authorization seam lacks it.

## Exercise enterprise profile live paths
- Review (plan 268, 2026-12-27): Further Actions from plan 268.
- Section: Further Actions
- Priority: P2
- Source: plans/268-Phase-22-Part-A-Phase-Review-Roadmap-Entry-Host-Scaffolds-Host-CLI-Kit-Typed-Host-Config-Manifest-Restore-Doctor-And-Host-Builder-Checks.md
- What: Test the enterprise profile with a real Docker/e2b sandbox, an OTLP collector, and keyring-backed devtools token refs; document what remains owner-gated.
- Why: Those paths are wired but not exercised live.

## Improve doctor keyring and store checks
- Review (plan 268, 2026-12-27): Further Actions from plan 268.
- Section: Further Actions
- Priority: P3
- Source: plans/268-Phase-22-Part-A-Phase-Review-Roadmap-Entry-Host-Scaffolds-Host-CLI-Kit-Typed-Host-Config-Manifest-Restore-Doctor-And-Host-Builder-Checks.md
- What: Let the `prism doctor` CLI check `keyring:` refs using the configured credentials resolver and handle stores without `deleteSession` beyond a warning.
- Why: Today keyring refs only warn and the throwaway store check warns when cleanup is unsupported.

## Route mid-run ACP package questions through the run context
- Review (plan 269, 2026-12-27): Further Actions from plan 269.
- Section: Further Actions
- Priority: P2
- Source: plans/269-Phase-22-Part-B-Host-Runtime-Surfaces-Run-Trace-Ids-Live-Event-Sequence-An-Event-Reducer-Pending-Decisions-Session-Export-And-Graceful-Drain.md
- What: Apply the `AsyncLocalStorage` run/channel fallback used by `serveMcp` to `acpHost`, so package `host.ui` questions find the active client.
- Why: Likely answers `unavailable` for mid-run package questions; not verified or changed by plan 269.

## Migrate devtools and AG-UI renderer to the event reducer
- Review (plan 269, 2026-12-27): Further Actions from plan 269.
- Section: Further Actions
- Priority: P3
- Source: plans/269-Phase-22-Part-B-Host-Runtime-Surfaces-Run-Trace-Ids-Live-Event-Sequence-An-Event-Reducer-Pending-Decisions-Session-Export-And-Graceful-Drain.md
- What: Migrate the devtools UI and AG-UI reference renderer to `@arnilo/prism-hosts/reducer`, or record why each keeps a separate projection.
- Why: Both were deliberately left unmigrated when the reducer shipped.

## Decide scheduler crash-loss replay policy
- Review (plan 269, 2026-12-27): Further Actions from plan 269.
- Section: Further Actions
- Priority: P2
- Source: plans/269-Phase-22-Part-B-Host-Runtime-Surfaces-Run-Trace-Ids-Live-Event-Sequence-An-Event-Reducer-Pending-Decisions-Session-Export-And-Graceful-Drain.md
- What: Decide whether a firing lost between scheduler claim and start should be replayed with a durable target or stay marked `interrupted`, with crash-recovery coverage.
- Why: The sweep only marks the stale firing `interrupted`; the lost occurrence is never replayed.

## Preserve run.settled across HTTP credential expiry
- Review (plan 269, 2026-12-27): Further Actions from plan 269.
- Section: Further Actions
- Priority: P3
- Source: plans/269-Phase-22-Part-B-Host-Runtime-Surfaces-Run-Trace-Ids-Live-Event-Sequence-An-Event-Reducer-Pending-Decisions-Session-Export-And-Graceful-Drain.md
- What: Return `unauthorized` before closing on a refused HTTP refresh where possible and preserve or retry an in-flight `run.settled`; document the client path.
- Why: A refused refresh close can race the reply and an expired client can lose a settled result.

## Document and test multi-instance MCP elicitation behavior
- Review (plan 269, 2026-12-27): Further Actions from plan 269.
- Section: Further Actions
- Priority: P3
- Source: plans/269-Phase-22-Part-B-Host-Runtime-Surfaces-Run-Trace-Ids-Live-Event-Sequence-An-Event-Reducer-Pending-Decisions-Session-Export-And-Graceful-Drain.md
- What: Add a shared durable parking or routing path (or explicit documentation and tests) for parked MCP runs across instances, TTL and replay.
- Why: Parked runs live in one process; another instance or TTL answers `unavailable`.

## Run the deferred memory experiments before changing memory defaults
- Section: Further Actions
- Priority: P2
- Source: plans/278-Release-0.17.0.md
- What: Finish plan 223 Tasks 1, 1.1, 2, 3, 4 and 5 (combined development check, gate A acceptance, defaults/claims and graduation) and decide whether LTM, Rehearsal and Sleep turn on by default.
- Why: 0.17.0 ships STM-only by owner decision; the rest stays experimental and off until the experiments settle.

## Make host-builder example generation safe for concurrent pack and test
- Section: Further Actions
- Priority: P2
- Source: plans/278-Release-0.17.0.md
- What: Make `scripts/host-builder-index.mjs --sources-only` atomic or locked, or isolate its output per pack, so it never deletes shared `packages/hosts/host-builder/data/examples` under a concurrent reader.
- Why: Two 0.17.0 tag preflights failed gate suites with ENOENT in that directory; reruns on the same SHA passed.

## Give the CodeQL analysis job headroom
- Section: Further Actions
- Priority: P3
- Source: plans/278-Release-0.17.0.md
- What: Raise `security.yml`'s `codeql` `timeout-minutes` above 10 or trim scanned paths so a busy runner finishes inside the limit.
- Why: The first `v0.17.0` tag run hit the 10-minute limit while later runs took 8–9 minutes.
