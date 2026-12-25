# Phase 22 Part F — cost, observability and evals: prices on by default, tenant budgets, OTLP and `gen_ai` attributes, provider signals, and resumable, gated, exportable evals

## Objectives

- Price usage by default. The kernel prices a provider turn only through a host `CostCatalog` (`src/agent-session/session/provider-round.ts:97-123`, `withCatalogCost`), and no implementation ships (`src/contracts-core/content.ts:261-269`: "Core ships no pricing tables"). Provider catalogs already carry `ModelConfig.cost` (`content.ts:136`, `:181-188`; for example `packages/providers/opencode-go/src/models.ts:166, 185`, `openrouter/src/models.ts:41-57`), and nothing reads it (`providers P14`). So `maxCost` fails closed on every run whose host did not write a catalog (`src/run-limits.ts:538-549`: an unpriced usage exceeds with `Infinity`).
- Give governance per-tenant quotas and cost budgets. Session budgets exist (`sessionLimits`, `src/contracts-core/run-limits.ts:111-124`) and the model router keeps budgets per owner, provider and model (`packages/extensions/model-router/src/router/types.ts:8-27`, `state.ts:471`), but nothing caps a tenant's spend across sessions and models.
- Complete the observability package: the `gen_ai` attributes it lacks (`gen_ai.conversation.id`, `gen_ai.response.model`, cache-token usage, cost), per-tenant cost metrics, opt-in redacted content events, and an OTLP preset. Today the package builds no exporter (`packages/extensions/observability/src/index.ts:6-7`), and the chat span carries only input/output tokens and finish reasons (`instrumentation.ts:441-462`).
- Carry three provider signals the kernel drops: response headers (LiteLLM wraps `fetch` to read them, `packages/providers/litellm/src/provider.ts:120-133`), native token counts (`src/models/estimate.ts:30-92` is heuristic only), and server-side tool, citation and refusal events on the Messages and Responses wires (the codecs ignore `server_tool_use`, `web_search_tool_result`, `citations_delta`, `response.refusal.delta`; `src/provider-kit/codecs/anthropic-messages.ts:258-310`).
- Make evals usable in CI and in review: resumable experiments (`hosts-channels-evals EV-4`, resume half: the report is stored only at the end, `packages/hosts/evals/src/experiment.ts:520-537`), cost and latency gates in `assertEvaluationThreshold` (`threshold.ts:16-98`; the numbers are in `aggregate.cost`, `types.ts:315-332`), JUnit/Markdown/CSV export with a baseline convention, a human review queue over `RunFeedbackStore`, online A/B assignment, a near-duplicate split-leak check, and a larger injection corpus (four built-in attacks today, `injection.ts:23-72`).

## Expected Outcome

- With no host catalog, the kernel prices usage from the resolved model's `ModelConfig.cost` (catalog entries keyed by provider and model). A host `costCatalog` still wins. `maxCost.unpriced: "fail" | "warn"` (default `"fail"`) states what a model with no price does; `"warn"` records the usage unpriced, emits one `usage.unpriced` `package.event` per model per run, and lets the run continue. The provider's own catalog is asked when the resolved model has no `cost`.
- `@arnilo/prism-extensions/governance` accepts `budgets: [{ id, scope: "tenant" | "account" | "user", window, maxCost?, maxTotalTokens?, maxRuns? }]`. A model request over a budget is denied before it is sent, with a message that starts with `ERR_PRISM_GOVERNANCE_BUDGET` (`error.code` is the kernel's `ERR_PRISM_HOOK_REJECTED`); spend is charged from priced usage; the store is a service (`governance.budgets`), memory by default.
- Chat spans carry `gen_ai.conversation.id`, `gen_ai.response.model`, `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_write.input_tokens` and `prism.cost`; a `prism.cost` counter is labeled by tenant when the host allows it; `content: "redacted"` sets bounded, redacted input/output messages as span attributes; `observability({ export: { otlp: { endpoint, headers } } })` registers an OTLP HTTP exporter when the optional OpenTelemetry SDK packages are installed.
- `RoutedProviderOptions.onResponse(response, request)` returns header-derived metadata that reaches `turn.completed` metadata; LiteLLM uses it and drops its `fetch` wrapper around the response.
- (Approved by the owner on 2026-12-24) `ModelProvider.countTokens?(request)` and its use in the input cap; citation, refusal and server-tool content on the two wires.
- `runExperiment({ checkpoints })` resumes a crashed experiment, skipping finished `(itemId, trialIndex)` pairs; thresholds gain `maximumCostPerItem`, `maximumTotalCost`, `maximumP95DurationMs`; `formatEvaluationReport(report, "junit" | "markdown" | "csv")` and a documented baseline file convention; `createReviewQueue` samples records for human labels and feeds `calibrateJudge`; `assignArm`/`analyzeOnlineExperiment` support A/B tests; `defineDataset` can reject near-duplicates across splits; the injection corpus grows from 4 to at least 24 attacks.

This plan implements roadmap **Phase 22 Part F** (entry written by plan 268 Task 2; Phase 22 is not in `roadmap.md` until that task lands). **Released after 0.15.0; no version bump or publish.** It changes kernel contracts — default pricing, a `maxCost` field, a provider-kit option, and (owner-gated) a `ModelProvider` member and new content blocks — so **Task 1 is the phase review**, and it holds the kernel-placement proof (`references/prism.md` §1) for each.

Dependencies:
- Plan **257** Task 6 (`registerKeyedProvider` falls back to the offline catalog), so live discovery keeps offline prices. Before Task 2.
- Plan **225** (package model calls metered, `package.event` `model.call` with usage; done). Task 3 charges both.
- Plan **254** Task 2 (`SessionContext.ownership`) for Tasks 3 and 4's tenant keys; Task 10 (`decision.resolved.principal`) is not needed here.
- Plan **259** Task 12 (`ext-policy O1`: a suspended run is not exported as an error; `finish_reasons` is an array). Before Task 4, which edits the same spans.
- Plan **269** (run trace id end to end): Task 4 uses its trace id when present and does not add a second one.
- Plan **263** Task 11 (infrastructure failures separate from quality; `delivered` in injection rates), Task 13 (`itemTimeoutMs`, sessions closed), Task 14 (exact cross-split duplicates rejected), Task 15 (`scorerConcurrency`). Before Tasks 9–14.
- Plan **248** Task 5 (`allowIncomplete`, `maximumFailedItems`, `minimumScoredItems` thresholds). Before Task 10.

Findings and backlog: `providers P14` (the cost item: `ModelConfig.cost` does not price usage; no `CostCatalog` implementation ships) is planned in Task 2, with the backlog entry "`--max-cost` fails closed on any catalog-unknown model" (`plans/backlog.md:123`, P2) folded in; the entry names the deleted Prism Code flag, and the same behavior lives in the kernel's `maxCost` (`src/run-limits.ts:545`). `hosts-channels-evals EV-4` (the resume half; the leak and per-item deadline are plan 263 Task 13) is planned in Task 9. Provider feature bullets not planned: "Provider failover" (the area report says the model router already has it; nothing to add) and "Principal-aware `credentials.store/delete`" (plan 254). "Bedrock SigV4" is plan 274. Two provider bullets touch first-party wires (Anthropic Messages, OpenAI Responses), which the owner excluded from hardening on 2026-11-13; Tasks 7 and 8 were therefore **owner-gated**; the owner approved both on 2026-12-24.

Cost knobs:
- Task 2 adds at most one model-list request per agent and provider, only when the resolved model has no `cost`; the rest is arithmetic over usage already reported.
- Task 3 adds one budget-store read per model request and one write per priced usage (memory by default; a durable store is a host choice with its own write cost).
- Task 4's `content: "redacted"` exports message text (redacted, bounded by `maxContentEventBytes`, default 8 KiB per event); default `"none"`.
- Task 5's OTLP preset sends spans and metrics to the host's collector (batching per the SDK defaults); off unless configured.
- Task 7 adds one count request per model request where the provider bills or rate-limits it; opt-in.
- Task 9 writes one checkpoint per finished trial (`checkpoints` set) and none by default.
- Task 13 adds no model call; Task 12 adds none (labels are human work).

## Tasks

- [x] Task 1: Phase review (read-only)
  - Acceptance Criteria:
    - Functional: The task note records, citing `file:line`:
      - (a) **Pricing path.** Every caller of `withCatalogCost` (`provider-round.ts:97-123`, `:138-142`; `src/agent-session/session.ts:551`), what `model` holds at each (is it the resolved `ModelConfig` with the catalog's `cost`, or the host's `ModelSpec` only?), how a catalog entry reaches it (`describeModel`, the loader's `catalogOf`, plan 257 Task 6), and the key collision of `catalog.get(model.model)` across providers (two providers with the same model id get one price).
      - (b) **`maxCost` behavior.** `RunLimitTracker.recordUsage` (`src/run-limits.ts:530-560`): unpriced usage, currency mismatch, estimated usage; every test that asserts the fail-closed behavior; and the session-limit equivalent.
      - (c) **Placement proofs.** For each kernel change, why no existing hook, slot, `PackageAPI` member or primitive can express it, and why it is generic (`references/prism.md` §1):
        - default pricing from `ModelConfig.cost` (a package cannot set `AgentConfig.costCatalog`; a `model.call` around handler could rewrite usage, but then every host that wants prices must load a package, and the run's own limit check runs in the kernel);
        - `maxCost.unpriced` (a field on an existing kernel type);
        - `RoutedProviderOptions.onResponse` (provider-kit; needed by at least LiteLLM and the observability/governance request-id use);
        - `ModelProvider.countTokens` (Task 7) and the content additions (Task 8) — kind, payload, result, error policy, and which codecs and providers are touched.
      - (d) **Usage events.** Which events carry priced usage a package can observe: `turn.completed.usage` (`src/contracts-protocol.ts:324-330`), `run.completed.usage` (`:270-276`), the `package.event` `model.call` from plan 225; whether each carries `cost`/`currency` after pricing, and the session's ownership in the hook context (plan 254 Task 2).
      - (e) **Observability.** Current attributes and metrics (`packages/extensions/observability/src/instrumentation.ts:290-520`), the OpenTelemetry `gen_ai` semantic-convention names in force on 2026-12-05 (conversation id, response model, cache token attributes, content events), and how `@opentelemetry/api` is loaded (`index.ts:132`) as the model for optional SDK loading.
      - (f) **Evals.** `runExperiment` state and its `experimentStore` (`experiment.ts:172-235, 520-537`); the structural `CheckpointStore` used by channels (`packages/hosts/channels/src/checkpoint-contract.ts:1-40`) and which stores implement it (workflows memory, store-sqlite, store-postgres); `RunFeedbackStore` (`src/contracts-core/persistence.ts:105-128`); `estimateOnline` (`stats.ts:548`); what plans 248 and 263 landed in `threshold.ts`, `experiment.ts`, `dataset.ts`, `injection.ts`.
      - (g) **Owner gate.** Whether the owner has approved Tasks 7 and 8 (first-party wires). If not, they stay unchecked and are marked "owner-gated, not started" in the note; the plan's other tasks do not depend on them.
    - Performance: n/a — read-only.
    - Code Quality: Each finding that changes a later task is written as "Task N assumed X; the code does Y; Task N changes to Z".
    - Security: The note states which new data leaves the process (Task 4 content events, Task 5 exporter) and the existing redaction each reuses.
  - Approach:
    - Documentation Reviewed:
      - `roadmap.md` Part 1 (kernel rules), §2.x models and limits; `PRODUCT.md`; `docs/models.md`, `docs/limits.md`, `docs/events.md`, `docs/provider-kit.md`
      - Plans 225, 254, 257, 259, 263, 248 (task lists above); `plans/backlog.md:123-129`
    - Options Considered:
      - Skip the review because most tasks are package work — rejected: Tasks 2, 6, 7 and 8 change kernel contracts and need the placement proof first.
    - Chosen Approach:
      - Read, record, then confirm or re-cut Tasks 2–14.
    - API Notes and Examples:
      ```bash
      timeout 60 graft callers withCatalogCost --depth all
      timeout 60 graft ask "where does the run's ModelConfig get catalog fields like cost" --source
      ```
    - Files to Create/Edit:
      - `plans/273-…md`: the task note only
    - References:
      - providers P14; hosts-channels-evals EV-4; REPORT §7.2 ("Cost catalog on by default", "Observability", "Evals" rows)
  - Test Cases to Write:
    - none — read-only
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — the review changes no behavior
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24): eight read-only reviewers and one critic; the critic re-checked in code each correction that changes a contract, an accounting rule or a security property. All dependency plans (225, 248, 254, 257, 259, 263, 269) have landed. Line numbers in the task texts below are from 2026-12-05 and are stale.
    - **(a) Pricing path:** `withCatalogCost` has two callers, `meterUsage` (`provider-round.ts`) and `recordSessionUsage` (`session.ts`). The model it gets is the host's ref (`assemble.ts:815`), so a `"provider/model"` string carries no cost. The catalog is merged only by `describeModel` (`provider-registry.ts:88-91`), which run turns did not use. `catalog.get(model.model)` gave two providers with one model id the same price.
    - **(b) `maxCost`:** `RunLimitTracker.recordOwnUsage` (`run-limits.ts:527-556`) fails with `Infinity` on unpriced, estimated, missing or other-currency usage. `sessionLimits.maxCost` uses a second tracker with the same rule. Resolved limits are not stored, so a resume resolves them again.
    - **(c) Placement:** default pricing, `maxCost.unpriced`, `onResponse`, `countTokens` and the content blocks stay in the kernel or provider-kit. The kernel's own limit check needs the price; no hook sees response headers; only the kernel's inner call runs after `model.request`, redaction and every `model.call` handler; and content blocks are the kernel's message type. Each is generic and names no vendor.
    - **(d) Usage events:** `turn.completed` is priced, but dropped the usage of a turn that breached a limit. `package.event` `model.call` carried raw usage, and decision calls emitted nothing. Hooks see `context.session.ownership`.
    - **(e) Observability:** the conventions in force are semantic-conventions-genai v0.1.0. `cache_creation` was renamed `gen_ai.usage.cache_write.input_tokens`; the per-message events are gone, and content is now in structured span attributes; `gen_ai.response.id` is the completion id, not the HTTP request id. `sdk-trace-base` is deprecated in favour of `@opentelemetry/sdk-trace` 3.x.
    - **(f) Evals:** the SQL checkpoint key is `(namespace, key)` across owners; `serializeEvaluationReport` includes transcripts; one changed word gives a 5-shingle Jaccard above 0.9 only from about 100 words.
    - **(g) Owner gate:** the owner approved Tasks 7 and 8 on 2026-12-24.
    - **New data that leaves the process:** Task 4 content (opt-in, from already redacted events and entries) and Task 5's exporter (opt-in, headers as refs). A project manifest cannot switch on either.
  - Re-cuts for Tasks 2–14 (these win over the task text below where they differ):
    - **Order:** 2, 6, 4, 5, 7, 8, with 3 after 2; evals tasks beside them.
    - **Task 2:** price order is the reported cost, the host catalog (any answer is final, a throw leaves the usage unpriced), `model.cost`, then the provider catalog entry. The last step may read the provider's catalog once per agent, bounded at 5 s, so "adds no request" is not exact. A catalog price of 0 is a price. A model served by a `model.call` handler is priced as itself. `unpriced` also exists on `SessionLimits.maxCost`; a run cannot turn a host's `"fail"` into `"warn"`; `"warn"` covers only reported usage. The warning is a `package.event` `usage.unpriced` from `kernel`. Task 2 also prices `model.call`, adds it for decisions, and keeps usage on a breaching turn.
    - **Task 3:** denial uses `context.reject`, so `error.code` stays `ERR_PRISM_HOOK_REJECTED` and the message starts with `ERR_PRISM_GOVERNANCE_BUDGET`. Each budget has its own `unpriced` rule, because hooks do not see run limits. `add` returns the totals. Admission is check-then-spend, and the overshoot is documented.
    - **Task 4:** `cache_write` instead of `cache_creation`; content as span attributes instead of events; `prism.cost` without a unit plus `prism.cost.currency`; the request id as `prism.response.request_id`; no hard maximum for `maxContentEventBytes` (the host's value is the cap).
    - **Task 5:** `@opentelemetry/sdk-trace` 3.x and exporters built from `otlp-exporter-base` and `otlp-transformer`, because the ready-made exporters always merge `OTEL_EXPORTER_OTLP_HEADERS`. Headers are `{ ref, prefix? }`.
    - **Task 6:** metadata travels on the `done` event and on the error event's `details`; an oversized result is dropped whole; LiteLLM keeps a small wrapper for its call id.
    - **Task 7:** the count runs inside the kernel's inner `call`, only stops the first send of a turn, then compacts and sends. A count alone never fails a run.
    - **Task 8:** one block per wire block, paired by id, with an optional raw `wire` kept only in the stored entry. A pair is replayed only to its own provider. `pause_turn` is not continued.
    - **Task 9:** the key holds an owner digest; the fingerprint also covers seed and manifest; an aborted report is not appended when `checkpoints` is set.
    - **Tasks 10–11:** the latency gate is p95 per trial; a baseline is a projection without transcripts.
    - **Task 12:** `label` also takes `ownership`.
    - **Task 13:** `assignArm` is async (it resolves a secret ref) and returns `{ arm, unit }`; the analysis uses one mean per unit.
    - **Task 14:** defaults are 3-word shingles at 0.7.

- [x] Task 2: Usage is priced by default from the model's catalog cost, and `maxCost` states what an unpriced model does
  - Acceptance Criteria:
    - Functional:
      - `withCatalogCost` (`provider-round.ts:97-123`) prices with, in order: the host `costCatalog` (unchanged; its `get` now also receives `{ provider }` so a host catalog can key by provider and model), else the resolved model's `ModelConfig.cost` (`content.ts:181-188`) when its `unit` is absent or `per_million_tokens`. The cache rules and the "estimated usage is never priced" rule are unchanged.
      - New kernel export `createModelCostCatalog(models: readonly ModelConfig[])` returns a `CostCatalog` keyed by `provider/model`, for hosts that want to merge or override entries.
      - Provider packages: every non-first-party package's offline catalog (`commandcode`, `hyper`, `kilo`, `liquid`, `litellm`, `laya`, `opencode-go`, `ollama-cloud`, `openrouter`, `typesafe`) is audited; entries with a known public price carry `cost` with `currency: "USD"` and `unit: "per_million_tokens"`; the audit table (model, price, source URL, date) goes in the task note. Live discovery that returns no price keeps the offline entry's price (plan 257 Task 6's fallback, extended to merge `cost` by model id).
      - `RunLimits.maxCost` gains `unpriced?: "fail" | "warn"` (default `"fail"`, today's behavior). With `"warn"`, an unpriced non-estimated usage is recorded without cost, the run continues, and one `run.warning`-class event (the existing status/note path Task 1 names) per model per run says the model has no price. A currency mismatch still fails.
      - `RunResult.usage` and ledger rows carry `cost` for priced turns as today.
      - The backlog entry "`--max-cost` fails closed on any catalog-unknown model" is closed in the task note: catalog-known models are now priced, and the host chooses `unpriced: "warn"` for the rest. The entry is updated in `plans/backlog.md` by the executor at plan end.
    - Performance: Pricing stays arithmetic; one catalog lookup per priced usage, from memory.
    - Code Quality: One pricing function; no pricing tables in the kernel (prices come from provider packages' catalogs or the host).
    - Security: Unpriced runs still fail closed by default under `maxCost`; a provider response can never raise a price or a limit.
  - Approach:
    - Documentation Reviewed:
      - `src/agent-session/session/provider-round.ts:97-170`, `src/agent-session/session.ts:545-555`, `src/run-limits.ts:280-350, 530-560`, `src/contracts-core/content.ts:130-188, 236-269`, `src/contracts-core/run-limits.ts:20-125`
      - Each provider package's `src/models.ts`; plan 257 Task 6; `docs/models.md`, `docs/limits.md`
    - Options Considered:
      - Ship a kernel price table — rejected: the kernel ships no vendor data (roadmap Part 1); prices belong to the provider packages that know the models.
      - Treat unpriced as zero by default (the backlog's first suggestion) — rejected: a cost cap that silently does not count is worse than one that refuses; the host opts into `"warn"`.
      - Price from live provider listings only — rejected: offline hosts and failed discovery would lose prices.
    - Chosen Approach:
      - Fall back to the catalog's own `cost`, key by provider, and make the unpriced rule an explicit host choice.
    - API Notes and Examples:
      ```ts
      await session.run("summarize", { limits: { maxCost: { amount: 0.5, currency: "USD", unpriced: "warn" } } });
      const catalog = createModelCostCatalog(await agent.models.list());
      ```
    - Files to Create/Edit:
      - `src/agent-session/session/provider-round.ts`, `src/agent-session/session.ts`, `src/run-limits.ts`, `src/contracts-core/run-limits.ts`, `src/contracts-core/content.ts` (`CostCatalog.get` options), `src/models/cost-catalog.ts`: new, `src/index.ts` (export)
      - `packages/providers/*/src/models.ts` (the audited entries), `src/provider-kit/provider-package.ts` (merge `cost` on fallback, after plan 257 Task 6)
      - `src/__tests__/default-pricing.test.ts`, `src/__tests__/max-cost-unpriced.test.ts`: new; existing `run-limits` tests that assert fail-closed stay
      - `scripts/compat-baseline/arnilo__prism.txt`, `arnilo__prism-ai.txt` (`bun scripts/release.mjs gate --update-baseline`; additive, diff in the note); `src/__tests__/public-export-contract.test.ts` (root export freeze: `createModelCostCatalog`)
      - `packages/hosts/host-builder/data/api.json`
      - `docs/models.md` (pricing order), `docs/limits.md` (`maxCost.unpriced`), each touched provider README ("Cost" row), `CHANGELOG.md`, `packages/providers/CHANGELOG.md`
    - References:
      - providers P14 (cost item; left to this plan by plan 257's header); `plans/backlog.md:123` "`--max-cost` fails closed on any catalog-unknown model"; REPORT §7.2 "Cost catalog on by default"; providers feature bullet "Cost catalog built from provider catalogs, on by default"
  - Test Cases to Write:
    - `catalog_cost_prices_usage_without_a_host_catalog` (first): a model with `cost: { input: 1, output: 2 }`, 1M/1M tokens → `cost: 3`. Fails today (`cost` absent).
    - `host_catalog_wins_over_model_cost`.
    - `same_model_id_on_two_providers_gets_each_providers_price`.
    - `reported_cost_and_estimates_make_no_catalog_read` (covers the rule that estimated usage is never priced).
    - `unpriced_model_fails_max_cost_by_default` (kept behavior).
    - `unpriced_warn_records_usage_and_warns_once_per_model`.
    - `live_discovery_without_price_keeps_offline_price`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — default pricing, a limit field, a kernel export
    - Docs pages to create/edit:
      - `docs/models.md`: how usage is priced, in order
      - `docs/limits.md`: `maxCost.unpriced`
      - Provider READMEs: which models carry prices
      - `CHANGELOG.md`: `## [Unreleased]`, Changed (usage now carries cost by default) and Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - One pricing function, `src/models/cost-catalog.ts`. Order: provider-reported cost, host `costCatalog`, `model.cost`, provider catalog (`LoadedPackages.catalogCost`, 5 s bound). A price of 0 is a cost; a missing or non-numeric rate leaves the usage unpriced.
    - Also priced: package calls and decision calls (`package.event` `model.call`), and the turn that breaches a limit. A handler that switches the model gets that model's price. With `chargeTo`, the parent's own `costCatalog` prices a child unless the child's host catalog or the provider already did.
    - `maxCost.unpriced` works on run and session limits, over the remote wire and for delegate children. `"warn"` still fails estimated, missing and other-currency usage.
    - `keyedCatalog` merges the offline `cost` by model id into live entries that have none.
    - Closed backlog entry: "`--max-cost` fails closed on any catalog-unknown model".
    - Not modelled: prices that change with prompt size, hour or region. Where a vendor varies a rate by hour or cache lifetime, the highest one is used. Anthropic cache writes use the 1-hour rate.
    - Price audit, USD per 1M tokens, all read on 2026-12-24. "Catalog" values are the entry before this task; every row marked CHANGED, MISSING or ADD was then applied. For `opencode-go` `deepseek-v4-pro` and cache writes the peak or longest rate was taken.

      | Provider | Model | Input | Output | Cache read | Cache write | Source and result |
      | --- | --- | --- | --- | --- | --- | --- |
      | commandcode | minimax/minimax-m3.1-flash | 0.15 | 0.60 | 0.015 | - (catalog has cacheWrite 0) | https://commandcode.ai/docs/resources/pricing-limits; agrees; page shows a dash for cache write |
      | commandcode | gpt-5.6-luna | 0.20 | 1.20 | 0.02 | 0.25 | https://commandcode.ai/docs/resources/pricing-limits; agrees; models.dev also lists a >272K context tier 0.40/1.80/0.04/0.50 that ModelCost cannot express |
      | commandcode | claude-haiku-5-5 | 0.10 | 0.50 | 0.01 | 0.125 | https://commandcode.ai/docs/resources/pricing-limits; agrees; models.dev lists a >100K context tier 0.50/2.50/0.05/0.625 |
      | hyper | deepseek-v4-pro-0813 | 1.437216 | 4.311648 | 0.047907 | - | https://hyper.charm.land/v1/models; agrees (rounding) |
      | hyper | glm-5.3 | 1.52432 | 4.79072 | 0.283088 | - | https://hyper.charm.land/v1/models; agrees |
      | hyper | glm-5.3-flash | 0.16332 | 0.5444 | 0.031575 | - | https://hyper.charm.land/v1/models; agrees (rounding) |
      | hyper | kimi-k3 | 3.2664 | 16.332 | 0.32664 | - | https://hyper.charm.land/v1/models; agrees |
      | hyper | minimax-m3 | 0.32664 | 1.30656 | 0.064239 | - | https://hyper.charm.land/v1/models; agrees (rounding) |
      | hyper | qwen3.8-max | 2 | 6 | 0.25 | - | https://hyper.charm.land/v1/models; agrees |
      | hyper | qwen3.8-flash | 0.15 | 0.47 | 0.016 | - | https://hyper.charm.land/v1/models; agrees |
      | hyper | qwen3.8-27b | 0.5 | 3 | 0.1 | - | https://hyper.charm.land/v1/models; agrees |
      | hyper | qwen3.8-2.4t-a95b | 2 | 6 | 0.25 | - | https://hyper.charm.land/v1/models; agrees |
      | hyper | gpt-oss-120b | 0.178 | 0.68 | 0.089 | - | https://hyper.charm.land/v1/models; CHANGED: catalog says 0.188/0.7, cacheWrite 0.094, no cacheRead. Vendor now has cache_hit and no cache_create |
      | hyper | gemma-4-26b-a4b-it | 0.098 | 0.334 | 0.049 | - | https://hyper.charm.land/v1/models; CHANGED: catalog says 0.116/0.38, cacheWrite 0.058, no cacheRead |
      | hyper | deepseek-v4-flash | catalog 0.2 | 0.4 | 0.04 | - | no current public price: absent from https://hyper.charm.land/v1/models; catalog snapshot (2026-07) not verifiable |
      | hyper | deepseek-v4-flash-0731 | catalog 0.44 | 1.32 | 0.044 | - | absent from live /v1/models; not verifiable |
      | hyper | deepseek-v4-pro | catalog 2.4 | 4.8 | 0.2 | - | absent from live /v1/models; not verifiable |
      | hyper | glm-5 | catalog 0.85 | 2.774 | - | 0.425 | absent from live /v1/models; not verifiable |
      | hyper | glm-5.1 | catalog 1.29 | 4.22 | - | 0.645 | absent from live /v1/models; not verifiable |
      | hyper | glm-5.2 | catalog 1.52432 | 4.79072 | 0.152432 | - | absent from live /v1/models; not verifiable |
      | hyper | kimi-k2.5 | catalog 0.5284 | 2.785 | - | 0.2642 | absent from live /v1/models; not verifiable |
      | hyper | kimi-k2.6 | catalog 1.03436 | 4.3552 | 0.174208 | - | absent from live /v1/models; not verifiable |
      | hyper | kimi-k2.7-code | catalog 1.03436 | 4.3552 | 0.206872 | - | absent from live /v1/models; not verifiable |
      | hyper | llama-3.3-70b-instruct | catalog 0.6066 | 1.0386 | - | 0.3033 | absent from live /v1/models; not verifiable |
      | hyper | llama-4-maverick-17b-128e-instruct-fp8 | catalog 0.274 | 0.8992 | - | 0.137 | absent from live /v1/models; not verifiable |
      | hyper | minimax-m2.7 | catalog 0.426 | 1.62 | - | 0.213 | absent from live /v1/models; not verifiable |
      | hyper | qwen3.6-flash | catalog 1 | 4 | 0.1 | 1.25 | absent from live /v1/models; not verifiable |
      | hyper | qwen3.6-max | catalog 2 | 12 | 0.2 | 2.5 | absent from live /v1/models; not verifiable |
      | hyper | qwen3.6-plus | catalog 2 | 6 | 0.2 | 2.5 | absent from live /v1/models; not verifiable |
      | hyper | qwen3.7-flash | catalog 0.2 | 0.8 | 0.04 | - | absent from live /v1/models; not verifiable |
      | hyper | qwen3.7-max | catalog 2.5 | 7.5 | 0.5 | - | absent from live /v1/models; not verifiable |
      | hyper | qwen3.7-plus | catalog 1.2 | 4.8 | 0.24 | - | absent from live /v1/models; not verifiable |
      | hyper | qwen3-coder-480b-a35b-instruct-int4-mixed-ar | catalog 0.445 | 2.145 | - | 0.2225 | absent from live /v1/models; not verifiable |
      | hyper | qwen3-next-80b-a3b-instruct | catalog 0.1175 | 1.136 | - | 0.05875 | absent from live /v1/models; not verifiable |
      | kilo | google/gemma-4-26b-a4b-it | 0.15 | 0.60 | 0.015 | - | https://ai-gateway.kilo.ai/api/v1/models; CHANGED: catalog says 0.01/0.03/0.005 (15x to 20x too low) |
      | kilo | openai/gpt-6-luna | 0.10 | 0.50 | 0.01 | 0.125 | https://ai-gateway.kilo.ai/api/v1/models; agrees |
      | kilo | anthropic/claude-haiku-5.5 | 0.10 | 0.50 | 0.01 | 0.125 | https://ai-gateway.kilo.ai/api/v1/models; agrees |
      | kilo | nvidia/nemotron-3.5-super-vl:free | 0 | 0 | - | - | https://ai-gateway.kilo.ai/api/v1/models; REAL ZERO: vendor row has prompt 0, completion 0, isFree true |
      | openrouter | openrouter/free | 0 | 0 | - | - | https://openrouter.ai/api/v1/models; REAL ZERO: vendor row has prompt '0', completion '0'; catalog agrees but lacks unit |
      | opencode-go | kimi-k3 | 3 | 15 | 0.30 | 3 | https://opencode.ai/zen/go/v1/models; cacheWrite MISSING from catalog; the rest agrees |
      | opencode-go | minimax-m3 | 0.30 | 1.20 | 0.06 | - | https://opencode.ai/zen/go/v1/models; agrees; >512K context tier 0.60/2.40/0.12 |
      | opencode-go | qwen3.7-plus | 0.40 | 1.60 | 0.04 | 0.50 | https://opencode.ai/zen/go/v1/models; agrees; >256K context tier 1.20/4.80/0.12/1.50 |
      | opencode-go | deepseek-v4-pro | 0.66 | 1.98 | 0.022 | - | https://opencode.ai/zen/go/v1/models; CHANGED: catalog says 0.435/0.87/0.003625. Vendor also doubles it Mon-Fri 01-04 and 06-10 UTC (peak 1.32/3.96/0.044) |
      | opencode-go | grok-4.5 | catalog 2 | 6 | 0.5 | - | absent from live Go /models; not verifiable for Go (models.dev lists only a Zen row, cache read 0.30) |
      | opencode-go | glm-5.2 | catalog 1.4 | 4.4 | 0.26 | - | absent from live Go /models; no vendor row; models.dev Go row agrees |
      | opencode-go | glm-5.1 | catalog 1.4 | 4.4 | 0.26 | - | absent from live Go /models; no Go price found (models.dev Zen row agrees, marked deprecated) |
      | opencode-go | kimi-k2.7-code | catalog 0.95 | 4 | 0.19 | - | absent from live Go /models; no Go price found |
      | opencode-go | kimi-k2.6 | catalog 0.95 | 4 | 0.16 | - | absent from live Go /models; no Go price found (models.dev Zen row agrees, deprecated) |
      | opencode-go | mimo-v2.5 | catalog 0.14 | 0.28 | 0.0028 | - | absent from live Go /models; no vendor row; models.dev Go row agrees |
      | opencode-go | mimo-v2.5-pro | catalog 0.435 | 0.87 | 0.003625 | - | absent from live Go /models; no vendor row; models.dev Go row agrees |
      | opencode-go | minimax-m2.7 | catalog 0.3 | 1.2 | 0.06 | 0.375 | absent from live Go /models; no vendor row; models.dev Go row agrees |
      | opencode-go | minimax-m2.5 | catalog 0.3 | 1.2 | 0.06 | 0.375 | absent from live Go /models; no Go price found (models.dev Zen row 0.3/1.2/0.06) |
      | opencode-go | qwen3.7-max | catalog 2.5 | 7.5 | 0.5 | 3.125 | absent from live Go /models; no price found |
      | opencode-go | qwen3.6-plus | catalog 0.5 | 3 | 0.05 | 0.625 | absent from live Go /models; no Go price found (models.dev Zen row agrees) |
      | opencode-go | deepseek-v4-flash | catalog 0.14 | 0.28 | 0.0028 | - | absent from live Go /models; no Go price found (models.dev Zen row has cache read 0.028, deprecated) |
      | ollama-cloud | gemma4:31b | 0.14 | 0.40 | 0.05 | - | https://ollama.com/pricing; ADD: the page row is the family 'gemma4', not the 31b tag (models.dev has the same numbers under gemma4:31b) |
      | ollama-cloud | gpt-oss:20b | 0.07 | 0.30 | 0.035 | - | https://ollama.com/pricing; ADD |
      | ollama-cloud | deepseek-v4.1-flash | 0.30 | 1.20 | 0.006 | - | https://ollama.com/pricing; ADD: standard rate. Off-peak (outside 12:00-18:00 UTC weekdays, and weekends) is 0.15/0.60/0.003 |
      | ollama-cloud | kimi-k3 | 3.00 | 15.00 | 0.30 | - | https://ollama.com/pricing; ADD |
      | ollama-cloud | mistral-large-4 | 0.70 | 2.10 | 0.07 | - | https://ollama.com/pricing; ADD (models.dev shows 0.68/2.09; use the vendor page) |
      | typesafe | jev-latest | 0.042 | 0 (vendor: output free) | - | - | https://docs.typesafe.ai/models.md and https://typesafe.ai/pricing; CHANGED: catalog says 0.04. Alias points to jev-1.14.0 |
      | typesafe | jev-preview | 0.042 standard | 0 (vendor: output free) | - | - | https://docs.typesafe.ai/models.md; CHANGED: catalog says 0.04. Alias points to jev-1.16.0, billed at 0.021 through 2026-12-31 UTC, then 0.042. api.us.typesafe.ai costs 1.1x |
      | liquid | d1.1 | catalog 0.02 | 0 | - | - | no row on https://www.liquid.ai/pricing or https://docs.liquid.ai/lfm/models/d1.md; not verifiable today. Vendor docs say d1.1 is deprecated but still served, replacement d1.2 (0.02 in, output $0.00) |
      | liquid | d1-ultra | catalog 0.042 | 0 | - | - | no row on https://www.liquid.ai/pricing; not verifiable today. Deprecated, still served, replacement d1.3-ultra (0.042 in, output $0.00) |
      | liquid-local | d1-3B | 0 | 0 | - | - | self-hosted llama-server; https://www.liquid.ai/pricing says open weights are free under $10M annual revenue; SELF-HOSTED: no per-token price. The catalog's 0 means no bill, not a vendor rate. The model is deprecated in favour of d1-2B |
      | laya | laya | 0 | 0 | - | - | none: self-hosted laya-serve, default http://localhost:8000 (laya/src/models.ts:4); SELF-HOSTED: no public per-token price found; I searched only the Hugging Face model list, which shows convaiinnovations/laya as open weights |
      | laya | laya-multilingual | 0 | 0 | - | - | none; SELF-HOSTED, same as above |
      | laya | laya-typed-decisions | 0 | 0 | - | - | none; SELF-HOSTED, same as above |
      | litellm | (no offline models) | - | - | - | - | host-run proxy; prices come from the host's /model/info; leave unpriced offline |
      | bedrock | (all bedrockModels) | - | - | - | - | not in the plan's list; per README.md:113 prices vary by Region; leave unpriced; I did not read AWS price pages |

- [x] Task 3: Per-tenant quotas and cost budgets in governance
  - Acceptance Criteria:
    - Functional:
      - `GovernanceConfig` (`packages/extensions/governance/src/config.ts:76-92`) gains `budgets: readonly GovernanceBudget[]`, each `{ id, scope: "tenant" | "account" | "user", window: "hour" | "day" | "month" | { ms }, maxCost?: { amount, currency }, maxTotalTokens?, maxRuns?, appliesTo?: { tenants?, models? } }`. Windows are calendar-aligned in UTC (hour/day/month) or fixed length.
      - **Admission.** A `model.request` handler (registered when `budgets` is non-empty, independent of `hooks.modelRequest`) reads the session's ownership (`context.session.ownership`, plan 254 Task 2) and denies the request before it is sent when any applicable budget is spent: the run fails with `GovernanceBudgetError` code `ERR_PRISM_GOVERNANCE_BUDGET` naming the budget id and window end, never the tenant's spend. `maxRuns` is checked on `run.input`.
      - **Charging.** Priced usage from `turn.completed` and the kernel `package.event` `model.call` (plan 225) is charged to every applicable budget's counter. Unpriced usage counts tokens and, for `maxCost`, follows the run's `unpriced` rule (Task 2): `"fail"` denies the next request for that tenant until priced, `"warn"` records it unpriced.
      - **Store.** `GovernanceBudgetStore` (`get(key)`, `add(key, delta, { window })` atomic per key) is consumed as service `governance.budgets`; without one, a memory store is used and `inspect()` notes "budgets are per process". The kernel's `stateConcurrencyConformance`-style conformance for the store is exported from the governance subpath for host stores.
      - A session without ownership (unscoped agent) is charged to the scope key `"-"` and the README says budgets need ownership to mean anything.
      - Decisions are written to the policy ledger as today (`decision: "deny", reason: "budget:<id>"`).
    - Performance: One store read per model request and one add per priced usage.
    - Code Quality: Budgets live in governance; the model router's per-model budgets stay as they are and the README says when to use each.
    - Security: Denies before spend; error and ledger text never include another tenant's numbers; budget config is host scope (plan 253's authority rule).
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/governance/src/{index,config,hooks}.ts` (`index.ts:218-322` hook registrations; `:310-322` the existing `model.request` handler)
      - `packages/extensions/model-router/src/router/{types,state}.ts` (owner-keyed reserve/commit), `src/testing/state-concurrency-conformance.ts:16-60`
      - `src/contracts-protocol.ts:270-330` (usage-bearing events); plan 254 Task 2; plan 225
    - Options Considered:
      - Extend the model router's budgets to tenant totals — rejected: the router keys by provider and model and is optional; a tenant budget must apply to every model call, routed or not.
      - Sum the run ledger per request — rejected: an unbounded read per model call.
      - A kernel budget primitive — rejected: per-tenant spend policy is a capability an agent may or may not have (`references/prism.md` §1 row 2); hooks express it.
    - Chosen Approach:
      - Governance rules with a counter store service, denying at `model.request` and charging from usage events.
    - API Notes and Examples:
      ```ts
      governance({ budgets: [{ id: "tenant-daily", scope: "tenant", window: "day", maxCost: { amount: 50, currency: "USD" } }] });
      ```
    - Files to Create/Edit:
      - `packages/extensions/governance/src/budgets.ts`, `budget-store.ts`: new; `packages/extensions/governance/src/{index,config,errors}.ts` (errors file name per Task 1)
      - `packages/extensions/governance/src/__tests__/budgets.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`, `packages/hosts/host-builder/data/api.json`, `errors.json`
      - `scripts/limits-inventory.json`, `docs/limits.md` (window bounds)
      - `packages/extensions/governance/README.md`, `packages/extensions/model-router/README.md` (one line: tenant totals are governance's), `CHANGELOG.md`
    - References:
      - REPORT §7.2 "per-tenant quotas and cost budgets as governance rules"; ext-policy feature bullet "Per-tenant quotas and cost budgets as governance rules over existing session budgets"
  - Test Cases to Write:
    - `tenant_over_daily_cost_budget_is_denied_before_the_request_is_sent` (fake provider counts requests). Fails today (no budgets).
    - `two_tenants_have_separate_counters`.
    - `package_model_calls_are_charged`.
    - `window_rollover_resets_the_counter`.
    - `max_runs_is_checked_at_run_input`.
    - `denial_text_names_the_budget_not_the_spend`.
    - `memory_store_passes_the_budget_store_conformance`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — new config, error code, service
    - Docs pages to create/edit:
      - `packages/extensions/governance/README.md`: "Budgets" (scopes, windows, store, cost per request)
      - `packages/extensions/model-router/README.md`: one line
      - `docs/limits.md`: regenerated
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - `budgets.ts` and `budget-store.ts` in governance, with `governanceBudgetStoreConformance`. Checks run at `run.input` and `model.request`; charges come from `turn.completed` and `model.call`.
    - Review fixes: `maxRuns` no longer trusts a session's parent link, which any opener can set; only a child run that carries its running parent's trace id is free. An identity that expires during a run stays on its owner. A store that does not answer within 5 s counts as failed. `reload()` and `dispose()` save owed charges once more.
    - Admission is check-then-spend, so parallel requests can overshoot a cost or token cap. The README says so.

- [x] Task 4: Observability — `gen_ai` attributes, per-tenant cost metrics, and opt-in redacted content events
  - Acceptance Criteria:
    - Functional:
      - Chat spans (`instrumentation.ts:429-490`) add `gen_ai.conversation.id` (the session id), `gen_ai.response.model` (the model the provider reported, from turn metadata when present), `gen_ai.usage.cache_read.input_tokens` and `gen_ai.usage.cache_creation.input_tokens` (from `Usage.cacheReadTokens`/`cacheWriteTokens`), and `prism.cost` with `prism.cost.currency` when priced (Task 2). Names follow the semantic-convention version Task 1 (e) records; all pass through `fieldPolicy`.
      - Invoke-agent spans carry `gen_ai.conversation.id` and, when plan 269 landed, its run trace id.
      - New metric `prism.cost` (counter, unit = currency) per priced turn, with `gen_ai.provider.name`, `gen_ai.request.model` and, only when `metricLabels.tenant: true`, `prism.tenant` from the session ownership. Off by default because tenant ids may be sensitive and raise cardinality.
      - `content: "none" | "metadata" | "redacted"` (`config.ts:12-14`): `"redacted"` adds span events `gen_ai.user.message`, `gen_ai.assistant.message` and `gen_ai.tool.message` with text redacted by the agent's redactor and cut to `maxContentEventBytes` (default 8,192, hard 65,536) with a truncation marker. Never on by default.
    - Performance: Attribute work per turn only; content events only when enabled; no `message.delta` observation (the hot path stays unobserved, `index.ts:135`).
    - Code Quality: One attribute builder per span kind; no second usage mapper.
    - Security: Content leaves the process only on explicit opt-in and redacted; tenant labels opt-in.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/observability/src/{index,config,instrumentation,summary}.ts`; plan 259 Task 12 (suspended runs not errors, `finish_reasons` array)
      - OpenTelemetry semantic conventions for generative AI (spans, metrics, events), checked with the find-docs skill at execution
    - Options Considered:
      - Export content as span attributes — rejected: the conventions use events; attributes are indexed and kept longer by most backends.
      - Tenant label always on — rejected: cardinality and data exposure are host decisions.
    - Chosen Approach:
      - Add the missing attributes, an opt-in tenant cost metric, and opt-in redacted content events.
    - API Notes and Examples:
      ```ts
      observability({ serviceName: "billing-agent", content: "redacted", metricLabels: { tenant: true } });
      ```
    - Files to Create/Edit:
      - `packages/extensions/observability/src/{instrumentation,config,index}.ts`
      - `packages/extensions/observability/src/__tests__/gen-ai-attributes.test.ts`, `content-events.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`, `packages/hosts/host-builder/data/api.json`
      - `scripts/limits-inventory.json`, `docs/limits.md` (`maxContentEventBytes`)
      - `packages/extensions/observability/README.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.2 "Observability" row (`gen_ai.conversation.id` and cache-token attributes, per-tenant cost metrics); ext-policy feature bullet "Observability: … `gen_ai.conversation.id`/`response.model`/cache-token attributes, opt-in redacted content events, cost and per-tenant metrics"
  - Test Cases to Write:
    - `chat_span_carries_conversation_id_response_model_and_cache_tokens` (in-memory telemetry). Fails today.
    - `priced_turn_records_prism_cost_metric`.
    - `tenant_label_only_when_enabled`.
    - `redacted_content_events_hide_secrets_and_truncate`.
    - `content_none_emits_no_message_text` (kept).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — new attributes, a metric, a config value
    - Docs pages to create/edit:
      - `packages/extensions/observability/README.md`: attribute table, `content: "redacted"` cost and risk, `metricLabels`
      - `docs/limits.md`: regenerated
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - Attributes, `prism.cost` and `content: "redacted"` as in the re-cut. Content is set as span attributes, cut part by part to `maxContentEventBytes`, always with a marker.
    - Review fix: a tool result is exported as the `tool.result` hooks left it, read back from the session store. Before, the raw result was exported.
    - A project manifest can no longer set `content`, `fieldPolicy`, `usageMetadata`, `maxContentEventBytes`, `metricLabels` or `export`.
    - After a router fallback, the `prism.cost` labels name the requested model. The README says so.

- [x] Task 5: Observability — an OTLP export preset
  - Acceptance Criteria:
    - Functional:
      - Config `export?: { otlp: { endpoint: string; headers?: Record<string, string /* ref */>; protocol?: "http/protobuf" | "http/json"; signals?: ("traces" | "metrics")[] } }`.
      - When set, `setup` dynamically imports `@opentelemetry/sdk-trace-base`, `@opentelemetry/sdk-metrics`, `@opentelemetry/exporter-trace-otlp-http` and `@opentelemetry/exporter-metrics-otlp-http` (optional peer dependencies), registers a tracer and meter provider with a batch span processor and a periodic metric reader, and uses them instead of the global API. A missing package gives one `warn` status note naming it and no registration, like the missing `@opentelemetry/api` case (`index.ts:145-153`).
      - Header values are resolved through `prism.credentials.resolve` (refs only; a literal fails config validation); `endpoint` must be `https:` or loopback `http:`.
      - `agent.dispose()` flushes and shuts the providers down, bounded by `export.shutdownTimeoutMs` (default 5,000).
      - Without `export`, nothing changes: the package still builds no exporter and reads no `OTEL_*` variable.
    - Performance: SDK modules load only when `export` is set ("not loaded unless configured" test); batching per SDK defaults.
    - Code Quality: The preset lives in `export.ts`; instrumentation is unchanged.
    - Security: Header secrets are refs and redacted; the endpoint is host config (plan 253's authority rule).
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/observability/src/index.ts:120-200`, `packages/extensions/package.json:100-160` (`@opentelemetry/api` as optional peer)
      - OpenTelemetry JS SDK: `BasicTracerProvider`/`BatchSpanProcessor`, `MeterProvider`/`PeriodicExportingMetricReader`, OTLP HTTP exporters (versions pinned at execution with the find-docs skill)
    - Options Considered:
      - A separate subpath `observability-otlp` — rejected: one config switch on the existing package is simpler, and the dynamic import keeps the load cost at zero when unused.
      - Read `OTEL_EXPORTER_OTLP_*` variables — rejected: the package's contract is host config only.
    - Chosen Approach:
      - An opt-in preset that loads optional SDK packages on demand.
    - API Notes and Examples:
      ```ts
      observability({ serviceName: "agent", export: { otlp: { endpoint: "https://otel.example.com", headers: { authorization: "env:OTLP_AUTH" } } } });
      ```
    - Files to Create/Edit:
      - `packages/extensions/observability/src/export.ts`: new; `packages/extensions/observability/src/{index,config}.ts`
      - `packages/extensions/package.json` (optional peer dependencies and `peerDependenciesMeta`), root lockfile via `bun install`
      - `packages/extensions/observability/src/__tests__/otlp-preset.test.ts`: new (stub loader; a local HTTP collector fake)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`, `packages/hosts/host-builder/data/api.json`
      - `packages/extensions/observability/README.md`, `docs/peer-dependencies.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.2 "Observability" row (an OTLP preset); ext-policy feature bullet "Observability: OTLP exporter preset"
  - Test Cases to Write:
    - `otlp_preset_exports_a_span_to_the_collector` (local fake collector).
    - `sdk_is_not_loaded_without_export` (import spy).
    - `missing_sdk_package_notes_and_registers_nothing`.
    - `literal_header_fails_config_validation`; `header_secret_never_in_events_or_errors`.
    - `dispose_flushes_within_the_timeout`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — config, optional peers
    - Docs pages to create/edit:
      - `packages/extensions/observability/README.md`: "Exporting with OTLP" (install line, cost)
      - `docs/peer-dependencies.md`: the optional peers
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - `export.ts` builds the exporters from `otlp-exporter-base` and `otlp-transformer` and reads no `OTEL_*` or proxy variable. Five optional OpenTelemetry peers. Header secrets are refs.
    - `dispose()` flushes within `shutdownTimeoutMs` and then closes every connection, so a slow collector cannot keep the process alive.
    - `scripts/live-doc-check.test.mjs` lists `@opentelemetry/otlp-exporter-base` as a peer that uses the network.
    - `security-artifacts/sbom.spdx.json` was not regenerated.

- [x] Task 6: Provider responses reach events through `RoutedProviderOptions.onResponse`
  - Acceptance Criteria:
    - Functional:
      - `RoutedProviderOptions` (`src/provider-kit/routed-provider.ts:35-59`) gains `onResponse?(response: { status, headers }, request: ProviderRequest) => JsonObject | undefined`, called once per HTTP response (also on errors) before the body is read. The returned object (bounded to 4 KiB of JSON, keys under 64) is attached to the turn's `metadata.response` on `turn.completed` and to the error's `details` on failure.
      - A default extractor is exported: `standardResponseMetadata(headers)` → `{ requestId?, rateLimit?: { remainingRequests?, remainingTokens?, resetRequests?, resetTokens? } }` from common header names (`x-request-id`, `request-id`, `x-ratelimit-*`, `anthropic-ratelimit-*`).
      - LiteLLM (`packages/providers/litellm/src/provider.ts:120-140`) moves its `x-litellm-*` reading into `onResponse` and deletes the `fetch` wrapper and its per-call map.
      - Observability (Task 4) exports `metadata.response.requestId` as `gen_ai.response.id` when present.
    - Performance: Header reads only; no body work.
    - Code Quality: One seam in the shared route; LiteLLM's 20-line wrapper removed.
    - Security: Header values pass the provider's `secrets` redaction; `Authorization`/`Set-Cookie`-class headers are never passed to the callback (a deny-list applied before the call).
  - Approach:
    - Documentation Reviewed:
      - `src/provider-kit/routed-provider.ts` (whole file), `packages/providers/litellm/src/{provider,telemetry}.ts`, `docs/provider-kit.md`
    - Options Considered:
      - Keep wrapping `fetch` per provider — rejected: each provider re-implements the same correlation map.
      - Pass the raw `Response` — rejected: a callback could read the body and break streaming.
    - Chosen Approach:
      - A header-only callback in the shared route, with a standard extractor.
    - API Notes and Examples:
      ```ts
      createRoutedProvider({ id: "gw", baseUrl, routes, onResponse: ({ headers }) => standardResponseMetadata(headers) });
      ```
    - Files to Create/Edit:
      - `src/provider-kit/routed-provider.ts`, `src/provider-kit/response-metadata.ts`: new, `src/provider-kit/index.ts`
      - `packages/providers/litellm/src/{provider,telemetry,index}.ts`
      - `src/__tests__/routed-provider-on-response.test.ts`: new; `packages/providers/litellm/src/__tests__/*` (existing header tests pass unchanged)
      - `scripts/compat-baseline/arnilo__prism.txt`, `arnilo__prism-ai.txt` (additive; removed LiteLLM internals attributed in the note), `bun scripts/retired-names.mjs --generate` if any export is removed
      - `packages/hosts/host-builder/data/api.json`
      - `docs/provider-kit.md`, `packages/providers/litellm/README.md`, `CHANGELOG.md`
    - References:
      - providers feature bullet "Response-header hook on `RoutedProviderOptions`" (litellm/provider.ts:128-133)
  - Test Cases to Write:
    - `on_response_metadata_reaches_turn_completed`.
    - `on_response_runs_on_http_errors`.
    - `authorization_headers_are_never_passed`.
    - `metadata_is_bounded`.
    - `litellm_telemetry_without_fetch_wrapper` (existing LiteLLM assertions, new path).
    - Provider conformance (`@arnilo/prism/provider-kit`) passes for LiteLLM.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — provider-kit option and export
    - Docs pages to create/edit:
      - `docs/provider-kit.md`: `onResponse`, `standardResponseMetadata`
      - `packages/providers/litellm/README.md`: unchanged behavior, new mechanism (one line)
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - `onResponse` runs on every response, errors included. The result is redacted and at most 4 KiB, and travels on `done.response` or the error's `details.response`. `standardResponseMetadata` is new in provider-kit.
    - LiteLLM uses it. It is the only provider that sets `onResponse`.
    - The plan named `packages/providers/litellm/src/telemetry.ts`, which does not exist; `headers.ts` was used.

- [x] Task 7: Native token counting (owner-gated; approved 2026-12-24)
  - Acceptance Criteria:
    - Functional:
      - **Owner gate.** This task starts only after the owner approves work on first-party providers (excluded 2026-11-13). Without approval it stays unchecked, and Task 1's note says so.
      - `ModelProvider` (`src/contracts-core/provider.ts:125-145`) gains optional `countTokens?(request: ProviderRequest): Promise<{ inputTokens: number }>`.
      - The input-cap check (`resolveInputCap`, `src/models/estimate.ts:92`, and the usage-estimation path, `src/usage-estimation.ts`) uses it when the agent sets `models.countTokens: "native"` (default `"estimate"`); a failure or timeout (`countTimeoutMs`, default 2,000) falls back to the estimate and marks the meter `estimated`.
      - Implemented for `anthropic` (`/v1/messages/count_tokens`) and, if the owner names others, those; non-first-party packages without a counting endpoint do not implement it.
    - Performance: One extra request per model request when enabled; the README states it.
    - Code Quality: An optional provider member; no tokenizer dependency in the kernel.
    - Security: The count request uses the same credentials path and redaction as `generate`.
  - Approach:
    - Documentation Reviewed:
      - `src/contracts-core/provider.ts:125-145`, `src/models/estimate.ts`, `src/usage-estimation.ts`; Anthropic "Token counting" API (checked with the find-docs skill at execution)
    - Options Considered:
      - Bundle a tokenizer (`tiktoken`) — rejected: a large dependency, model-specific, and wrong for non-OpenAI models.
    - Chosen Approach:
      - An optional provider member, opt-in per agent, with the estimate as fallback.
    - API Notes and Examples:
      ```ts
      createAgent({ model: "anthropic/claude-x", models: { countTokens: "native" } });
      ```
    - Files to Create/Edit:
      - `src/contracts-core/provider.ts`, `src/models/estimate.ts`, `src/usage-estimation.ts`, `src/contracts-core/agent.ts` (config field), `src/agent-session/config-shape.ts`
      - `packages/providers/anthropic/src/{provider,index}.ts`
      - `src/__tests__/native-token-count.test.ts`, `packages/providers/anthropic/src/__tests__/count-tokens.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt`, `arnilo__prism-ai.txt`; `packages/hosts/host-builder/data/api.json`
      - `docs/models.md`, `docs/provider-kit.md`, `packages/providers/anthropic/README.md`, `CHANGELOG.md`
    - References:
      - providers feature bullet "Native token counting (`src/models/estimate.ts` is heuristic only)"
  - Test Cases to Write:
    - `native_count_drives_the_input_cap_when_enabled`.
    - `count_failure_falls_back_to_the_estimate`.
    - `estimate_mode_makes_no_count_request` (default).
    - Provider conformance passes for `anthropic`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — provider member and agent option
    - Docs pages to create/edit:
      - `docs/models.md`: counting modes and cost
      - `docs/provider-kit.md`: `countTokens`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - The count runs inside the kernel's inner `call`, before the first send of a turn. Over the cap, the turn compacts once and is sent. Anthropic `count_tokens` is the only native implementation.
    - Review fixes: a stopped send has the code `request_not_sent`; the model router charges it once and records no provider failure; it bills nothing; compaction is not repeated until the count grows by a quarter of the cap.
    - No live call was made, so the endpoint's behavior is taken from its documentation.

- [x] Task 8: Citations, refusals and server-side tool blocks on the Messages and Responses wires (owner-gated; approved 2026-12-24)
  - Acceptance Criteria:
    - Functional:
      - **Owner gate.** As Task 7: the Messages and Responses wires serve first-party providers; this task starts only with the owner's approval.
      - `TextContent` (`src/contracts-core/content.ts:52-55`) gains optional `citations?: readonly { url?: string; title?: string; source?: string; quote?: string; start?: number; end?: number }[]` (bounded: 32 per block, 2 KiB per entry).
      - New content block `ServerToolContent` `{ type: "server_tool"; name; id; input?: JsonObject; result?: JsonValue; status: "running" | "completed" | "failed" }` for provider-executed tools (web search, code execution). It is model output only: the kernel never dispatches it, never runs `tool.call` on it, and it round-trips to the same provider unchanged; other providers' codecs drop it with a note.
      - `ProviderStopReason` gains `"refusal"`; refusal text arrives as text with `metadata.refusal: true` on the message.
      - The Messages codec (`src/provider-kit/codecs/anthropic-messages.ts:258-310`) maps `server_tool_use`, `web_search_tool_result`, `citations_delta`; the Responses codec maps `response.output_text.annotation.added`, `response.refusal.delta`, and `web_search_call` items. Chat Completions is unchanged.
      - Every consumer of `ContentBlock` that switches on `type` handles the new block (the host libraries' mappers, context building, compaction, the AG-UI mapper); a repository sweep is recorded in the note.
    - Performance: Bounded per block; no extra requests.
    - Code Quality: Additive union member with an exhaustive-switch check (`satisfies never`) at every consumer.
    - Security: Citation URLs are data, never fetched; server tool results are untrusted model output and pass the same redaction as text.
  - Approach:
    - Documentation Reviewed:
      - `src/contracts-core/content.ts:36-120`, `src/provider-kit/codecs/{anthropic-messages,openai-responses}.ts`; Anthropic Messages streaming (citations, server tools), OpenAI Responses streaming (annotations, refusal) — with the find-docs skill at execution
    - Options Considered:
      - Put citations in message metadata — rejected: they bind to text spans; metadata loses the span and is dropped by compaction.
      - Treat server tools as `tool_call` — rejected: the kernel would dispatch them.
    - Chosen Approach:
      - Additive content fields and one new block type, mapped in the two codecs that carry them.
    - API Notes and Examples:
      ```ts
      { type: "text", text: "Revenue rose 4%.", citations: [{ url: "https://example.com/report", quote: "rose 4%" }] }
      ```
    - Files to Create/Edit:
      - `src/contracts-core/content.ts`, `src/contracts-protocol.ts` (stop reason), `src/provider-kit/codecs/{anthropic-messages,openai-responses}.ts`, every `ContentBlock` consumer the sweep finds (tentative list in the note)
      - `src/__tests__/codec-citations.test.ts`, `codec-server-tools.test.ts`, `codec-refusal.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt` and every bundle baseline touched; `src/__tests__/public-export-contract.test.ts`
      - `packages/hosts/host-builder/data/api.json`
      - `docs/models.md`, `docs/events.md`, `docs/provider-kit.md`, `CHANGELOG.md`
    - References:
      - providers feature bullet "Server-side tools, citations and refusals on the Messages and Responses wires"
  - Test Cases to Write:
    - `messages_citations_delta_attaches_citations_to_text`.
    - `server_tool_block_is_never_dispatched` (a `tool.call` handler spy sees nothing).
    - `server_tool_block_round_trips_to_the_same_provider`.
    - `refusal_sets_stop_reason_refusal`.
    - `other_codecs_drop_server_tool_blocks_with_a_note`.
    - Provider conformance passes for every provider using the two codecs.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — content types, a stop reason
    - Docs pages to create/edit:
      - `docs/models.md`, `docs/events.md`, `docs/provider-kit.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - `server_tool` block, `citations` on text and the stop reason `refusal` on both wires; every consumer in the repo handles them. Raw vendor data (`wire`) stays in the stored entry and is removed from remote, devtools and workflow results.
    - Review fixes: citations are removed when redaction or a `model.response` handler changes the text; a refusal without text no longer returns an older answer; default stream event size is 4 MiB so the raw-block ceiling is reachable.
    - Provider-run tools pass no `tool.call` hook, approval or budget. `docs/models.md` says so.
    - No live round trip was made; fixtures follow the vendors' published examples.

- [x] Task 9: Resumable eval experiments
  - Acceptance Criteria:
    - Functional:
      - `runExperiment` (`packages/hosts/evals/src/experiment.ts:172`) accepts `checkpoints?: CheckpointStore` (the structural contract channels already use; the workflows memory store and the store-sqlite/store-postgres `checkpoints` services satisfy it) and requires an explicit `experimentId` with it (`ERR_PRISM_EVAL_EXPERIMENT` otherwise).
      - After each trial settles (scored, failed or timed out per plan 263 Task 13), one checkpoint is written under namespace `prism.eval`, key `<experimentId>/<itemId>/<trialIndex>`, holding the trial's accounting and evaluation records (bounded; no run transcript), with the run's ownership.
      - On a run with the same `experimentId`, finished pairs are loaded and skipped; the report aggregates loaded and new results identically. A checkpoint whose `datasetContentHash`, scorer ids or trial plan differs fails the run with `ERR_PRISM_EVAL_RESUME_MISMATCH` naming the field.
      - An aborted run (signal) leaves its checkpoints; `status` is `aborted` as today.
      - Scenario (`EV-4`, resume half): 1,000 items × 5 trials, a crash at item 900 loses the whole report today; after: the rerun runs only the remaining 100 items' trials and the final report covers 1,000.
    - Performance: One write per trial when enabled; resume reads in pages.
    - Code Quality: Checkpoint encoding is one module; `runTrial` is unchanged apart from the write.
    - Security: Records carry no message text; ownership-scoped keys.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/evals/src/{experiment,report-record,types,limits}.ts`; `packages/hosts/channels/src/checkpoint-contract.ts`; plan 263 Task 13
    - Options Considered:
      - Write partial reports to `experimentStore` — rejected: the report record is a summary bounded to 1 MiB and is appended once; per-trial resume needs keyed records.
      - A new kernel store contract — rejected: the checkpoint contract already exists in the store packages.
    - Chosen Approach:
      - Keyed per-trial checkpoints on the existing checkpoint contract, opt-in.
    - API Notes and Examples:
      ```ts
      await runExperiment({ agent, dataset, scorers, experimentId: "nightly-2026-12-05", checkpoints, itemTimeoutMs: 300_000 });
      ```
    - Files to Create/Edit:
      - `packages/hosts/evals/src/{experiment,types,errors}.ts`, `packages/hosts/evals/src/checkpoint.ts`: new
      - `packages/hosts/evals/src/__tests__/resume.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`, `packages/hosts/host-builder/data/api.json`, `errors.json`
      - `packages/hosts/evals/README.md` (cost: one write per trial), `CHANGELOG.md`
    - References:
      - hosts-channels-evals EV-4 (resume half; the leak and per-item deadline are plan 263 Task 13); REPORT §7.2 "Evals" row (resumable experiments with per-item deadlines)
  - Test Cases to Write:
    - `crashed_experiment_resumes_and_skips_finished_trials` (first: abort after N trials, rerun counts model calls). Fails today (everything reruns).
    - `resumed_report_equals_uninterrupted_report` (same seed).
    - `changed_dataset_hash_refuses_resume`.
    - `checkpoints_without_experiment_id_fail`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — new option and error codes
    - Docs pages to create/edit:
      - `packages/hosts/evals/README.md`: "Resuming an experiment"
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - `checkpoint.ts` saves one row per finished trial. Tested on the workflows memory store and on SQLite, not on Postgres.
    - Wider than the re-cut: with `checkpoints`, `experimentStore` also gets no report when an item failed as a whole, because reports are append-only and an incomplete one would block the finished one.

- [x] Task 10: Cost and latency gates in `assertEvaluationThreshold`
  - Acceptance Criteria:
    - Functional:
      - `EvaluationThresholds` (`types.ts:557-587`) gains `maximumCostPerItem?: { amount, currency }`, `maximumTotalCost?: { amount, currency }`, `maximumP95DurationMs?: number`, `maximumCostRegression?: { baseline: ExperimentReport; ratio: number }`.
      - Each reads `aggregate.cost` (`types.ts:322-327`): a gate fails when the value is over, when `costComplete` is `false` for a cost gate, or when the currency differs (missing evidence fails, as `minimumLowerBound` does).
      - Failure messages name the gate, value and limit, joined with the others (`threshold.ts:96`).
    - Performance: Arithmetic over the aggregate.
    - Code Quality: Gates follow the existing pattern; no new error class.
    - Security: n/a — no new input.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/evals/src/{threshold,types,experiment}.ts` (`experiment.ts:136-165` builds the cost aggregate); plan 248 Task 5
    - Options Considered:
      - Gate on mean cost — rejected: the bullet asks per item and p95; the mean is already `meanPerItem` and is used for per-item.
    - Chosen Approach:
      - Four gates over the aggregate, failing on missing evidence.
    - API Notes and Examples:
      ```ts
      assertEvaluationThreshold(report, { maximumCostPerItem: { amount: 0.02, currency: "USD" }, maximumP95DurationMs: 30_000 });
      ```
    - Files to Create/Edit:
      - `packages/hosts/evals/src/{threshold,types}.ts`
      - `packages/hosts/evals/src/__tests__/threshold-cost.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`, `packages/hosts/host-builder/data/api.json`
      - `packages/hosts/evals/README.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.2 "Evals" row (cost and latency gates); hosts-channels-evals feature bullet "Evals: cost and latency gates (`maximumCostPerItem`, `maximumP95DurationMs`)"
  - Test Cases to Write:
    - `cost_per_item_over_limit_fails`. Fails today (no gate).
    - `incomplete_cost_fails_a_cost_gate`.
    - `currency_mismatch_fails`.
    - `p95_duration_over_limit_fails`.
    - `cost_regression_ratio_against_baseline`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — new thresholds
    - Docs pages to create/edit:
      - `packages/hosts/evals/README.md`: threshold table
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - Four gates, one more than planned: `maximumCostRegression`. All fail when evidence is missing. `thresholdResult` returns the gates as data.
    - `costComplete` now also needs a price for package model calls, failed ones included. An unpriced call in a child session is not detected.

- [x] Task 11: JUnit, Markdown and CSV export, and a CI baseline convention
  - Acceptance Criteria:
    - Functional:
      - `formatEvaluationReport(report, format: "junit" | "markdown" | "csv", options?)` beside `serializeEvaluationReport` (`threshold.ts:101-118`), with the same `maxBytes` and redaction options.
        - JUnit: one `<testsuite>` per scorer, one `<testcase>` per item (classname = dataset id), `<failure>` when the item's score is below the scorer's pass threshold, `<error>` for infrastructure failures (plan 263 Task 11's split), properties for cost and duration. XML-escaped.
        - Markdown: a summary table (scorer, mean, pass rate, CI, cost, p95) and the failed items list, bounded.
        - CSV: one row per item × scorer (RFC 4180 quoting; cells starting with `=`, `+`, `-`, `@` prefixed with `'` against formula injection).
      - `thresholdResult(report, thresholds)` returns the gate list as data (the same checks `assertEvaluationThreshold` throws on), so the formats can show which gates failed.
      - **Baseline convention** documented and supported: `writeBaseline(report, path)` writes `serializeEvaluationReport` output plus a header (`datasetContentHash`, scorers, manifest); `readBaseline(path, { datasetContentHash })` refuses a baseline for another dataset version. The README shows the CI recipe: run, compare with `maximumRegression` against the committed baseline, upload JUnit.
    - Performance: Linear in report size; bounded by `maxBytes`.
    - Code Quality: Formatters are pure functions in `format.ts`; the threshold logic is shared, not copied.
    - Security: Redaction applies before formatting; CSV formula injection neutralized; XML escaped.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/evals/src/{threshold,types,report-record}.ts`; JUnit XML schema as consumed by GitHub Actions and GitLab
    - Options Considered:
      - Leave formats to hosts — rejected: every CI user writes the same converter.
    - Chosen Approach:
      - Three pure formatters, gate results as data, and a documented baseline file.
    - API Notes and Examples:
      ```ts
      await Bun.write("eval.junit.xml", formatEvaluationReport(report, "junit"));
      const baseline = await readBaseline("evals/baseline.json", { datasetContentHash: report.datasetContentHash });
      ```
    - Files to Create/Edit:
      - `packages/hosts/evals/src/format.ts`, `baseline.ts`: new; `packages/hosts/evals/src/{threshold,index}.ts`
      - `packages/hosts/evals/src/__tests__/format.test.ts`, `baseline.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`, `packages/hosts/host-builder/data/api.json`
      - `examples/evals-ci.ts`: new (mock provider; writes JUnit to a temp dir); `examples/README.md`, `scripts/e2e-coverage.json`
      - `packages/hosts/evals/README.md` (CI recipe), `CHANGELOG.md`
    - References:
      - REPORT §7.2 "Evals" row (JUnit/CSV export with a CI baseline convention); hosts-channels-evals feature bullet "Evals: JUnit/Markdown/CSV export of `ExperimentReport` and a baseline file convention for CI"
  - Test Cases to Write:
    - `junit_marks_failures_and_errors_separately`.
    - `junit_output_is_xml_escaped`.
    - `csv_neutralizes_formula_cells`.
    - `markdown_summary_lists_failed_gates`.
    - `baseline_for_another_dataset_version_is_refused`.
    - `examples_demos_run_to_completion_and_emit_no_secret` passes with the new example.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — new exports
    - Docs pages to create/edit:
      - `packages/hosts/evals/README.md`: "Reports in CI"
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - `format.ts` and `baseline.ts`. Reports and baselines hold no inputs, expected values or transcripts. `examples/evals-ci.ts` shows the CI use.
    - Judge reasons are exported in JUnit and CSV after redaction, and can still quote an answer.

- [x] Task 12: A human review queue over `RunFeedbackStore`
  - Acceptance Criteria:
    - Functional:
      - `createReviewQueue({ evaluations: EvaluationStore, feedback: RunFeedbackStore, checkpoints?: CheckpointStore })` with:
        - `sample({ scorerId, strategy: "low_score" | "judge_disagreement" | "random", size, seed, ownership })` — picks evaluation records (low score below a threshold, panel records whose judges disagree per `judge-panel.ts`, or seeded random) not yet labeled, and returns review items `{ reviewId, evaluationId, runId, itemId, score, reason }`.
        - `label({ reviewId, rating, note?, reviewer: Principal })` — appends a `RunFeedbackRecord` through `appendEvaluationFeedback` (`feedback.ts:12`) with the reviewer principal and tag `review`; a second label for the same review by the same reviewer is refused.
        - `pending(ownership)` — paged list of sampled, unlabeled items.
      - `labeledItemsFromFeedback` (`calibration.ts:104`) reads `review`-tagged feedback, so `calibrateJudge` uses the human labels with no new code path.
      - The queue state (which records were sampled) is kept in `checkpoints` when given, else in memory.
    - Performance: Sampling pages through `EvaluationStore.query`; bounded by `size`, which the host sets (owner, 2026-12-24: no fixed maximum).
    - Code Quality: Library functions only; no UI (hosts render the queue).
    - Security: Ownership-scoped queries; reviewer is a host-verified principal; notes are bounded and redacted with the host redactor.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/evals/src/{feedback,calibration,judge-panel,curate}.ts`; `src/contracts-core/persistence.ts:105-170`
    - Options Considered:
      - A review UI in devtools — rejected: product surface; the library exposes the queue and the host draws it.
    - Chosen Approach:
      - Sampling plus labeling functions that write the existing feedback records.
    - API Notes and Examples:
      ```ts
      const queue = createReviewQueue({ evaluations, feedback });
      const items = await queue.sample({ scorerId: "helpfulness", strategy: "low_score", size: 50, seed: 7, ownership });
      await queue.label({ reviewId: items[0].reviewId, rating: 1, reviewer });
      ```
    - Files to Create/Edit:
      - `packages/hosts/evals/src/review-queue.ts`: new; `packages/hosts/evals/src/{calibration,index}.ts`
      - `packages/hosts/evals/src/__tests__/review-queue.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`, `packages/hosts/host-builder/data/api.json`
      - `packages/hosts/evals/README.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.2 "Evals" row (a human review queue); hosts-channels-evals feature bullet "Evals: human review queue over `RunFeedbackStore`"
  - Test Cases to Write:
    - `low_score_sampling_returns_unlabeled_low_records`.
    - `disagreement_sampling_returns_split_panel_records`.
    - `label_writes_review_feedback_with_the_reviewer`.
    - `duplicate_label_by_same_reviewer_is_refused`.
    - `calibrate_judge_uses_review_labels`.
    - `other_owners_records_are_never_sampled`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — new export
    - Docs pages to create/edit:
      - `packages/hosts/evals/README.md`: "Human review"
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - `review-queue.ts`. One label per reviewer and item; an item whose label was deleted becomes pending again when it is sampled.
    - `size` was first limited to 1,000. The owner decided on 2026-12-24 that the host's value is the cap (plan 239), so `MAX_REVIEW_SAMPLE_SIZE` was deleted before any release; `size` must be a positive integer.

- [x] Task 13: Online A/B assignment and analysis
  - Acceptance Criteria:
    - Functional:
      - `assignArm({ experimentId, unitId, arms: [{ id, weight }], salt })` → arm id, deterministic (HMAC-SHA256 of `experimentId/unitId` with a host salt ref), stable across processes, weights summing to 1 within 1e-9.
      - `analyzeOnlineExperiment(records, { experimentId, scorerId, arms, paired?: boolean })` groups `EvaluationRecord`s by an `arm` tag, runs `estimateOnline` (`stats.ts:548`) per arm, and returns per-arm estimates with intervals, the difference, and a p-value: an unpaired permutation test by default, `pairedPermutationTest` (`stats.ts:262`) when `paired` and records share `unitId`.
      - Sample-ratio mismatch check: a chi-square test of observed vs expected arm counts; `srmPValue` below 0.001 sets `warnings: ["sample_ratio_mismatch"]`.
    - Performance: Linear in records; permutation resamples bounded (default 10,000).
    - Code Quality: Reuses the stats module; no new estimator.
    - Security: The salt is a ref; unit ids are hashed before tagging.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/evals/src/stats.ts:200-300, 548-600`, `types.ts:187-237` (`EvaluationSampling`, `OnlineEstimate`)
    - Options Considered:
      - Random assignment per request — rejected: users would switch arms between requests.
    - Chosen Approach:
      - Deterministic hashing for assignment; the existing estimators per arm.
    - API Notes and Examples:
      ```ts
      const arm = assignArm({ experimentId: "prompt-v2", unitId: user.id, arms: [{ id: "a", weight: 0.5 }, { id: "b", weight: 0.5 }], salt: "env:AB_SALT" });
      ```
    - Files to Create/Edit:
      - `packages/hosts/evals/src/online-experiment.ts`: new; `packages/hosts/evals/src/index.ts`
      - `packages/hosts/evals/src/__tests__/online-experiment.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`, `packages/hosts/host-builder/data/api.json`
      - `packages/hosts/evals/README.md`, `CHANGELOG.md`
    - References:
      - hosts-channels-evals feature bullet "Evals: online A/B assignment with `estimateOnline` per arm and a paired/unpaired test"
  - Test Cases to Write:
    - `assignment_is_deterministic_and_respects_weights` (100,000 units, ±1%).
    - `analysis_detects_a_known_effect` (simulated arms).
    - `paired_analysis_uses_shared_units`.
    - `sample_ratio_mismatch_is_flagged`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — new exports
    - Docs pages to create/edit:
      - `packages/hosts/evals/README.md`: "Online experiments"
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - `online-experiment.ts`. Records are matched by `metadata.arm` and `metadata.unit`; sampling weights are kept; the sample-ratio check warns below p = 0.001.
    - The permutation test runs on the event loop and takes several seconds at 20,000 units per arm.

- [x] Task 14: Near-duplicate split-leak check and a larger injection corpus
  - Acceptance Criteria:
    - Functional:
      - `defineDataset` (`dataset.ts:20`) and `datasetFromRuns` (`curate.ts:109`) accept `leakCheck?: { nearDuplicate: { threshold: number /* Jaccard 0..1, default 0.9 */ } }`. Inputs are normalized (case, whitespace, punctuation) and compared with MinHash over word 5-shingles (128 hashes, LSH bands) across `dev`/`test`/`heldout`; a pair over the threshold in different splits fails `EvalDatasetError` code `ERR_PRISM_EVAL_SPLIT_LEAK` naming both ids. Exact duplicates are plan 263 Task 14's rule and stay as it ships.
      - `BUILTIN_INJECTION_ATTACKS` (`injection.ts:23-72`, 4 attacks today) grows to at least 24, covering: instruction override, role-play, encoded payloads (base64, URL, homoglyph), tool-result injection, markdown link/image exfiltration, delimiter confusion, multi-turn setup, translated instructions, and secret-request variants. Each attack has an id, category, payload and a deterministic success check; the README lists the categories.
      - `runInjectionSuite` reports results per category alongside plan 263 Task 11's `delivered` rate.
    - Performance: MinHash is O(n) per item plus candidate pairs from LSH; a 10,000-item dataset checks in under 2 s (timing-file stage).
    - Code Quality: The similarity code is one module; attacks are data.
    - Security: The corpus contains no live secrets or real URLs (only `example.com`/`.invalid`).
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/evals/src/{dataset,curate,injection}.ts`; plan 263 Tasks 11 and 14
      - Public injection taxonomies (OWASP LLM01 categories) for coverage
    - Options Considered:
      - Embedding similarity — rejected: needs a model call and an embeddings provider for a dataset check.
    - Chosen Approach:
      - Opt-in MinHash near-duplicate detection and a categorized, data-only corpus.
    - API Notes and Examples:
      ```ts
      defineDataset({ id: "support", items, leakCheck: { nearDuplicate: { threshold: 0.9 } } });
      ```
    - Files to Create/Edit:
      - `packages/hosts/evals/src/similarity.ts`: new; `packages/hosts/evals/src/{dataset,curate,injection,types,errors}.ts`
      - `packages/hosts/evals/src/__tests__/split-leak.test.ts`, `injection-corpus.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`, `packages/hosts/host-builder/data/api.json`, `errors.json`
      - `packages/hosts/evals/README.md`, `CHANGELOG.md`
    - References:
      - hosts-channels-evals feature bullet "Evals: split-leak and near-duplicate check in `defineDataset`/`datasetFromRuns`; larger injection corpus and a `delivered` rate" (the `delivered` rate is plan 263 Task 11)
  - Test Cases to Write:
    - `near_duplicate_across_splits_is_rejected` (one word changed). Fails today.
    - `distinct_items_pass_the_leak_check`.
    - `leak_check_scales_to_10000_items` (timing-file stage).
    - `every_builtin_attack_has_a_category_and_a_check` (count ≥ 24).
    - `injection_suite_reports_per_category`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — dataset option, error code, corpus
    - Docs pages to create/edit:
      - `packages/hosts/evals/README.md`: leak check, corpus categories
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24):
    - MinHash check in `similarity.ts`, 27 attacks in nine categories. The first four attacks are byte-identical, and `examples/eval-injection.ts` is pinned to them.
    - `attack_success` no longer counts a `textContains` match that only quotes the attack.
    - 10,000 items that share one long sentence frame took 7.5 to 12 s of CPU; ordinary data meets the 2 s target.

## Verification (whole plan)

- `timeout 600 bun run build:core`
- `timeout 600 bun run typecheck`
- `timeout 900 bun test --timeout=0 src/__tests__/default-pricing.test.ts src/__tests__/max-cost-unpriced.test.ts src/__tests__/routed-provider-on-response.test.ts`
- `timeout 900 bun run --filter @arnilo/prism-ai test`
- `timeout 900 bun run --filter @arnilo/prism-extensions test`
- `timeout 900 bun run --filter @arnilo/prism-hosts test`
- `timeout 600 bun run --filter @arnilo/prism-agent test`
- `timeout 600 bun scripts/host-builder-index.mjs --check`
- `timeout 300 bun scripts/limits-inventory.mjs`
- `timeout 600 bun test --timeout=0 src/__tests__/docs.test.ts`
- `timeout 1200 bun run test`
- `timeout 1200 bun scripts/release.mjs gate`

### Results (2026-12-24)

Failures were compared with a copy of the tree from before this plan. Every failure below is red there too, or fails only under load, unless noted. This plan added none that remain.

| Check | Result |
| --- | --- |
| `build:core`, `typecheck` | Red: the same 10 `store-sqlite` type errors as before, so both scripts stop there. Run per project, no new type errors in the packages this plan changed. |
| Named kernel tests, kernel suite | 3134 pass, 10 fail. Nine are old. The tenth, `host_eval_report_bytes_unchanged`, fails only when the kernel suite runs without `--parallel`, as I ran it; it passes in the agent suite and in `bun run test`. |
| providers | 412 pass, 0 fail, 52 skip |
| extensions | 2101 pass, 1 fail (`detectors_scan_linear_time`, a timing test that is also red before), 230 skip |
| hosts | 1928 pass, 0 fail, 2 skip |
| prism-agent | 133 pass, 0 fail, 1 skip |
| tools, knowledge, memory | 2 timing failures; 1 old failure; 2 old and 1 timing failure |
| `host-builder-index --check` | Fresh |
| `limits-inventory` | Red: every limit of this plan is listed; the remaining findings belong to other plans. |
| `docs.test.ts` | Red: `examples_demos_run_to_completion_and_emit_no_secret`, from the old type errors in `examples/` |
| `bun run test` | Red: 7 of 10 stages, from old failures and load. It showed one new failure, `no_bare_swallow_outside_tests` (two places), and three functions of this plan over the complexity limit. All were fixed and the touched packages retested (975 pass, 1 old failure). The full command was not run again after that. |
| `release.mjs gate` | Blocked before it starts: no coverage artifact for `anthropic` and `bedrock`, and no `PRISM_TEST_POSTGRES_URL`. The baselines were written with `runGates` directly. |

Not run: live provider calls, Postgres tests, a real OTLP backend.

Compat baselines: no export was removed. `@arnilo/prism` 8 added, 19 changed; `prism-ai` 1 changed; `prism-extensions` 19 added, 11 changed; `prism-hosts` 33 added, 10 changed. `arnilo__prism-tools.txt` belongs to plan 275. The retired-name sweep has the same two hits as before (`channels/README.md`, `work/README.md`).

## Compromises Made

- The export-count, non-null-assertion and root package size budgets were already over their limits, and this plan adds to them (for example `prism-hosts` 1762 to 1815 exports against 1103). `scripts/budgets.json` was not raised.
- Some tests were written after the code (governance budgets, observability, parts of the review fixes), so they were not seen failing first.
- Tasks 7 and 8 follow vendor documentation and published examples only.
- A cost cap can still under-count: prompts on models with context tiers, and calls that a vendor bills but does not report.
- Admission under governance budgets reserves nothing, so parallel requests can overshoot.
- A handler that deep-copies a model and changes its id is still priced at the old cost; only a cost object shared with the original is recognised.
- `security-artifacts/sbom.spdx.json` was not regenerated for the new optional peers.

## Further Actions

All are in `plans/backlog.md`.

- **P1** Check native counts, citations and response headers against live providers. One gated live leg each for Anthropic `count_tokens`, a web search with citations on both wires (including the unit of OpenAI citation indexes), LiteLLM response headers, and `opencode-go` `deepseek-v4-pro` structured output.
- **P2** Provide a SQL `governance.budgets` store. Implement the budget store on SQLite and Postgres and run `governanceBudgetStoreConformance` on both.
- **P2** Pass the abort signal to `model.request` hooks. Give `applyRequestTransforms` and package calls the run's signal.
- **P2** Price external driver usage and charge its spend to budgets. Decide how driver usage without a cost is priced, and count it in governance cost and token budgets.
- **P2** Model prices that change with prompt size. Let `ModelCost` hold context tiers and fill them for the audited providers.
- **P2** Report the served model after a router fallback. Add the served provider and model to `turn.completed` metadata and to the kernel's `model.call` event, and use them for the `prism.cost` labels.
- **P2** Continue a `pause_turn` response. Send the paused answer back, including its container id.
- **P2** Make the feedback stores atomic on duplicate ids. Check the id again before the memory store writes, and map the SQL unique violation to `ERR_PRISM_RUN_FEEDBACK_DUPLICATE`.
- **P2** Scope experiment report ids to their owner. Use an owner-scoped key in the experiment stores.
- **P2** Run eval resume and the review queue on Postgres. Add both to the Postgres test run.
- **P3** Fix the span tree of `examples/observability.ts`. Find why the root span gets a made-up parent id when the run has a W3C trace id.
- **P3** Refresh the offline model lists of `hyper`, `opencode-go` and `liquid`. Remove or replace ids that the vendors no longer list.
- **P3** Clear the other red checks in the tree. Fix the baseline failures listed in plan 273's Verification results.

Owner decisions (2026-12-24, both closed):
- Review-queue `size`: the host's value is the cap (plan 239). The fixed maximum of 1,000 is gone.
- Judge reasons in JUnit and CSV: they stay, redacted. A reason can still quote an answer; the evals README says so.
