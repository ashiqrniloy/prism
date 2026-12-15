# Phase 21 Part E — providers: stream cancellation, retry classes, catalog fallback, a media cache, and a keyed provider kit

## Objectives

- Cancel the HTTP body when a stream reader exits early (providers P6). `readSseEvents` and `readBoundedResponseText` release the reader lock and then call `reader.cancel()` (`src/provider-kit/transport.ts:505-516`, `:569-580`); a released reader's `cancel()` rejects and is swallowed, so the body stays open, `fetchWithStreamTimeouts`'s wrapper `cancel()` (`:343-348`) never runs, its run-signal listener stays attached, and its 300 s idle timer (`:308`) keeps the process alive.
- Retry 408 and 425, let a host's `transientCodes` reach a 4xx, and stop System One from retrying inside the kernel's retry (providers P7, the System One item of providers P14).
- Keep a stalled credential resolution inside the request's abort envelope (providers P8).
- Stop Kilo's `dataCollection` from replacing the host's `extra.provider` object (providers P10).
- Stop one failed or oversize `/models` call from emptying a provider's catalog for the agent's life, and wire `transport.maxCatalogBytes` in every package that discovers a catalog (providers P11), through one `registerKeyedProvider` kit (REPORT §6.1).
- Stop two Chat tool calls without `index` from merging into one invalid call, and give Ollama native calls ids that do not repeat within a response (providers P12, P13).
- Close the smaller codec gaps: tool-result images dropped with no note on the Responses wire, and `reasoning_tokens` dropped by `mapOpenAIChatUsage` (providers P14).
- Close three kernel security gaps: `createStaticPermissionPolicy({ allow: [] })` allows everything (providers S1); `redactSecrets` leaks a secret's tail when another secret is its prefix (providers S2); the SSRF guard does not decode NAT64 and 6to4 addresses (providers S4).
- Stop re-resolving every media block of the whole history on every request (providers C1), keep the Ollama structured-output byte count running (providers C2), send parallel tool results to the Messages wire in one user message and pin the cache lookback with a test (providers C4), and split the codec functions the review flagged (providers C3), plus the area's simplification and dead-code items.
- Plan the remaining first-party provider items (`openai-codex`, `anthropic`, `bedrock`) as owner-gated tasks.

## Expected Outcome

- An early exit from any provider-kit stream reader cancels the body first and then releases the lock; the wrapper's listener is removed and its idle timer is cleared, and the idle timer never keeps the process alive on its own.
- 408 and 425 classify `transient`; an explicit `transientCodes` entry makes a `permanent` 4xx retryable (never `auth`, `quota` or `context_overflow`). A System One model turn makes at most `maxAttempts` requests (the kernel's), not `maxAttempts × (maxRetries + 1)`.
- Credential resolution in `createRoutedProvider`, the System One provider and the Ollama native provider rejects with the abort reason as soon as `request.signal` aborts.
- Kilo's `data_collection` is merged into `extra.provider` in `transformBody`, so `encode()` shows it and host pins survive.
- `catalogOf` in the loader does not cache a rejected `models()`; `registerKeyedProvider` (provider-kit) resolves the ref, emits the warn note, builds the provider, registers it, and answers `models()` with the configured list, else live discovery bounded by `maxCatalogBytes`, else the package's offline catalog. Every non-first-party package with a keyed catalog uses it.
- A Chat delta with a new non-empty `id` at an index already holding a different id starts a new call; Ollama native calls without an id are `call_<n>` with `n` counted per response.
- The Responses wire sends tool-result images as `input_image` items in an array `output` when the model takes images, and a text note otherwise; Chat usage carries `metadata.reasoningTokens`.
- A provided `allow` list is a closed list; `redactSecrets` redacts longest needles first and matches needles under 8 characters only at token boundaries; `isBlockedIp` checks the IPv4 address embedded in `64:ff9b::/96`, `64:ff9b:1::/48` and `2002::/16`.
- Media blocks are resolved once per block per session (data blocks by identity, URL blocks by session and URL), URL fetches run with bounded parallelism, and a remote image that changes after its first fetch does not change the request prefix.
- The Messages codec merges consecutive tool-result messages into one user message, and a test pins that a 12-call round adds fewer than 20 lookback positions.

This plan implements roadmap **Phase 21 Part E** (entry written by plan 253 Task 2; Phase 21 is not in `roadmap.md` until that task lands). It changes kernel contracts — the failure classification rule for 408/425 and `transientCodes`, `createStaticPermissionPolicy`'s meaning for an empty `allow`, the loader's catalog memo, a new provider-kit export (`registerKeyedProvider`), and the Messages body shape for tool results — so **Task 1 is the phase review**. Released after 0.15.0; no version bump or publish. It runs after plan 245 (providers P1–P5): Task 3 builds on 245 Task 3's 429 rule, Task 10 on 245 Task 4's `budgetProviderMedia`, and Task 16 on 245 Task 2's `providerHttpError` property. It runs after plan 243: 243 Task 2 makes call ids unique per session at kernel ingestion, so providers P13 no longer collides any kernel key; Task 8 here only stops the Ollama package from emitting repeated ids, and providers P12 (two calls merged into one before ingestion) is not fixed by 243 and is fixed here. **providers P9** (Kilo and the System One packages do not pass the request to the credentials slot) is allocated to plan 254 (ownership end to end); Task 6's kit passes the request on every resolve so 254's change lands on it, and 254 must not add a second path. **providers P14's cost item** (`ModelConfig.cost` does not price usage; no `CostCatalog` implementation ships) is planned by plan 273 (cost catalog on by default) and the backlog entry "`--max-cost` fails closed on any catalog-unknown model"; it is not planned here. Owner note: on 2026-11-13 the owner excluded first-party provider packages (Anthropic, OpenAI, Gemini, Bedrock, Vertex, Azure) from Phase 19 hardening. Tasks 2–17 change only the kernel provider-kit and non-first-party packages; their kernel codec changes reach `anthropic` and `bedrock` without editing them. **Tasks 18 and 19 edit `openai-codex`, `anthropic` and `bedrock` and are owner-gated** for that reason. The probe scripts are in `code-reviews/2026-12-05-non-memory/probes/providers/` (git-ignored); each task restates its scenario and turns the probe into a named test first.

Cost knobs: none added. Task 3 can turn a failed 408/425 into up to `maxAttempts` (default 4) requests; Task 3 also removes up to `maxRetries` (default 2) extra System One requests per attempt. Both are stated in `docs/models.md`.

## Tasks

- [x] Task 1: Phase review (read-only)
  - Acceptance Criteria:
    - Functional: The task note records, citing `file:line`:
      - (a) **Classification and retry.** `classifyProviderFailure` (`src/provider-kit/transport.ts:64-87`) as plan 245 Task 3 left it; `TRANSIENT_CODES`, `NEVER_RETRIED` and `isTransientErrorInfo` (`src/models/retry.ts:46-100`); every test that asserts 408/425 as `permanent` or a 4xx `transientCodes` entry as not retried; every System One request path and its `maxRetries` default (`src/provider-kit/systemone.ts:177`, `:255-290`; `src/provider-kit/systemone-provider.ts:80-95` model turn, `:120-135` decisions; `packages/providers/liquid/src/index.ts:98`, `:113`; laya and typesafe `provider.ts:29`), and which of them run inside the kernel's retry loop.
      - (b) **Reader exits.** Every `getReader()` in `src/provider-kit/` and `packages/providers/*/src/`, its release/cancel order, and its timers (`transport.ts:288-348`, `:444-517`, `:528-581`; `packages/providers/ollama-cloud/src/native.ts:305-337`, which has the right order).
      - (c) **Credential resolution.** Each await of a key or grant on a request path: `resolveProviderApiKey` (`src/provider-kit/routed-provider.ts:77-92`, call at `:172`), `systemone-provider.ts:75`, the Ollama native provider, `openai-codex/src/index.ts:127` and `oauth.ts:248-258` (`postForm` with no timeout).
      - (d) **Catalogs.** `catalogOf` (`src/packages/loader.ts:876-890`) and its callers; each provider package's `models()` (`anthropic/src/index.ts:94-99`, `commandcode/src/index.ts:102-104`, `hyper/src/index.ts:93-95`, `opencode-go/src/index.ts:92-94`, `ollama-cloud/src/index.ts:101-103`, `litellm/src/index.ts:70-73`, `openrouter/src/index.ts:83-86`, `kilo/src/index.ts:134-136`, `liquid/src/index.ts:101`, `:116`, `bedrock/src/index.ts:113`), its offline catalog export, and whether it reads `transport.maxCatalogBytes`; the ollama-cloud `/api/show` fan-out (`ollama-cloud/src/models.ts:242-282`).
      - (e) **Media.** Whether a session hands the codec the same `MediaContentBlock` objects on every turn (the in-memory branch, a store-loaded branch, after compaction), which decides whether an identity cache hits; every caller of `resolveProviderMediaMessages` (`anthropic-messages.ts:136`, `ollama-cloud/src/native.ts:54`, `systemone-provider.ts:78`) and of `createBoundedUploadCache`/`providerUploadCacheKey` (`src/provider-kit/media.ts:44-70`: none outside the file and `packages/hosts/host-builder/data/api.json`); how plan 245 Task 4's `budgetProviderMedia` sits in front of resolution.
      - (f) **Messages tool results.** That `toMessage` emits one `user` message per tool result (`anthropic-messages.ts:345-376`) and nothing merges adjacent user messages; which routes use the Messages codec (anthropic, bedrock, kilo, opencode-go, hyper, commandcode); the request-byte golden tests that pin today's shape.
      - (g) **Security helpers.** Every caller of `createStaticPermissionPolicy` (`src/index.ts:377`; `docs/host-security.md:92`, `docs/settings-auth-trust-security.md:26`) and of `redactSecrets`/`createSecretRedactor`, and where their needles come from; every caller of `isBlockedIp` (kernel `pinned-fetch`, `media-types`, and whether plan 250 moved the browser onto it).
      - (h) **Owner gating.** The owner's answer, with date and words, for Tasks 18 and 19 (first-party packages), or "not confirmed", in which case those tasks are marked `Dropped (owner): first-party exclusion` and their items go to `## Further Actions` at plan end.
      - (i) **Uncommitted Bedrock work.** Whether the Bedrock changes in the working tree on 2026-12-05 (`packages/providers/bedrock/src/*`, `src/provider-kit/codecs/openai-chat.ts`, `openai-responses.ts`, `routed-provider.ts`) have landed, so Tasks 7, 9, 16 and 19 rebase on them.
    - Performance: n/a — read-only.
    - Code Quality: Each finding that changes Tasks 2–19 is written as "Task N assumed X; the code does Y; Task N changes to Z".
    - Security: Records that no classifier change makes 401/403 retryable and that no redaction change shortens what is redacted for needles of 8 characters or more.
  - Approach:
    - Documentation Reviewed:
      - `code-reviews/2026-12-05-non-memory/areas/providers.md` (P6–P14, S1–S4, C1–C4, simplification); REPORT §4, §6.1
      - `docs/models.md` (retry), `docs/provider-kit.md`, `docs/credentials-and-redaction.md`, `docs/host-security.md`, `docs/limits.md`
      - plans 243, 245 (their Task 1 notes, if executed)
    - Options Considered:
      - No review, because each fix is local — rejected: Tasks 3, 6, 12 and 13 change documented kernel behavior, and (e) decides Task 10's cache key.
    - Chosen Approach:
      - Read, record, confirm or re-cut Tasks 2–19.
    - API Notes and Examples:
      ```bash
      timeout 60 graft callers classifyProviderFailure --depth all
      timeout 60 graft callers resolveProviderMediaMessages --depth all
      timeout 60 graft callers createStaticPermissionPolicy --depth all
      timeout 60 graft grep "getReader()"
      ```
    - Files to Create/Edit:
      - `plans/257-…md`: the task note only
    - References:
      - providers P6, P7, P8, P10, P11, P12, P13, P14, S1, S2, S3, S4, C1, C2, C3, C4; REPORT §6.1 `registerKeyedProvider`; plans 243, 245, 254, 273
  - Test Cases to Write:
    - none — read-only
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — the review changes no behavior
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-13):
    - **Tree read.** The working tree on 2026-12-13: `main` at `8adbf977` (0.15.0 published) plus the uncommitted work of plans 253–256 (all tasks checked). Plan 256 Task 16 moved the provider registry out of `loader.ts` into `src/packages/provider-registry.ts` (untracked). Plan 254 Task 6 changed `routed-provider.ts`, `systemone-provider.ts`, `kilo/src/{index,provider}.ts`. Every `file:line` below is against that tree, and the amendments under Tasks 2–19 replace this plan's earlier line numbers. Commit 253–256 before Task 2 starts, so this plan's diffs stay its own.
    - **(a) Classification and retry.**
      - `classifyProviderFailure` (`src/provider-kit/transport.ts:89-112`): 401/403 → `auth` (`:91`); 429 → quota code, then `Retry-After`, then phrases (`:92-97`, plan 245 Task 3); 400/413/422 with an overflow body → `context_overflow` (`:100-102`); then `status >= 500 ? transient : status >= 400 ? permanent` (`:103`). So 408/425 are `permanent` today.
      - `src/models/retry.ts`: `TRANSIENT_CODES` (`:46-60`) holds 408/425. `NEVER_RETRIED` (`:63`) holds `quota`, `auth`, `permanent` and `context_overflow`, and `isTransientErrorInfo` (`:94-101`) checks it **before** the code set, so a `permanent` 408 is never retried. `createDefaultRetryPolicy` merges the host's `transientCodes` into the defaults (`:72`), so the policy cannot tell an explicit host code from a default one. Task 3 must keep the host set separate. `providerHttpError` sets `code` to the numeric status (`retry-http.ts:55`).
      - **No test anywhere asserts 408/425 or `transientCodes`.** `grep` finds `408`, `425` and `transientCodes` in no `*.test.ts` under `src/` or `packages/`. So Task 3 changes no existing assertion, and every Task 3 case is new.
      - System One request paths. `postSystemOne` (`src/provider-kit/systemone.ts:250-292`) retries 429/5xx up to `maxRetries` (`DEFAULT_SYSTEMONE_MAX_RETRIES = 2`, `:177`) through `systemOneRetryDecision` (`:295-324`).
        - The **model turn**: `createSystemOneDecisionProvider.generate` (`systemone-provider.ts:71-107`) passes `options.maxRetries` (`:94`). It runs inside the kernel's `retryLoop`, both for a session turn (`src/agent-session/session/provider-round.ts:330`) and for a package `prism.model.call` (`src/packages/package-call.ts:116`). That gives the multiplication.
        - The **decisions path**: `decide` (`:110-140`) passes the same `options.maxRetries` (`:134`) to `askSystemOneDecisions`. It runs outside any kernel retry: `prism.models.decisions` (`src/packages/package-api.ts:182-196`) calls `adapter.decide` once.
        - Packages: `liquid/src/index.ts:98`, `:113` and `liquid/src/provider.ts:29`, `:44`; laya and typesafe `provider.ts:29`, which build through `systemOneProviderPackage` (`systemone-provider.ts:283`, `:292`). All forward `prism.config.maxRetries`, which is `undefined` unless the host sets it.
        - One `maxRetries` option feeds both paths, so Task 3 defaults it per path inside `createSystemOneDecisionProvider` and needs no package edit.
    - **(b) Reader exits.** `getReader()` in `src/provider-kit/` and `packages/providers/*/src/`:
      - `transport.ts:336` (`idleTimedBody`): its `cancel()` (`:392-397`) runs `finish()`, then `reader.cancel`, then `releaseLock`. That order is right.
      - `transport.ts:495` (`readSseEvents`): the `finally` (`:554-565`) releases first, then cancels. **Wrong.**
      - `transport.ts:597` (`readBoundedResponseText`): the `finally` (`:618-629`) releases first, then cancels. **Wrong.**
      - `ollama-cloud/src/native.ts:308` (`readNdjsonLines`): the `finally` (`:330-338`) cancels, then releases. Right.
      - Outside the task's scope but on the media path, `src/content.ts:516` (`readFetchResponse`, `:528-534`) and `src/pinned-fetch.ts:243` (`boundResponse`) are both right.
      - Timers. The connect timer is cleared in a `finally` (`:309-310`). The idle timer (`:357`) is a plain `setTimeout`, not `unref()`ed, and `finish()` (`:340-343`) is its only clear. The run-signal listener is added at `:287` and removed only by `release()` (`:288`), which `finish()` calls.
      - Two wrong readers, fewer than three, so Task 2 adds no `closeReader` helper.
    - **(c) Credential resolution.** Each await of a key or grant on a request path:
      - `resolveProviderApiKey` (`routed-provider.ts:79-93`) is called from `createRoutedProvider.generate` (`:175`), `systemone-provider.ts:76` (model turn, with the request since plan 254) and `:120` (decisions, **without** the request or signal), and `ollama-cloud/src/native.ts:151`.
      - **New since this plan was written:** plan 254 Task 6 added `RoutedProviderOptions.resolveExtraHeaders` (`routed-provider.ts:50-51`), awaited at `:212-214` after the key. Kilo uses it to read its organization per request (`kilo/src/provider.ts:225-231`). It is a second credential-store await on the request path.
      - `postSystemOne` awaits `options.apiKey?.()` (`systemone.ts:256`). The provider passes `resolvedSecret(apiKey)` there, so it never stalls.
      - `openai-codex/src/index.ts:129` calls `apiKey(undefined, request)` with no signal. `postForm` (`oauth.ts:251-261`) passes `config.signal` only, with no timeout.
      - The kernel has abort helpers (`assertNotAborted` at `routed-provider.ts:74`, `bridgeAbort` at `src/agent-session/helpers.ts:144`) but no race helper.
    - **(d) Catalogs.**
      - `catalogOf` is now `src/packages/provider-registry.ts:54-69` (plan 256 Task 16 moved it out of `loader.ts`). It memoizes `models().catch(() => [])` per provider for the agent's life. Its only caller is `describeModel` (`:77-80`), which `package-api.ts:148`, `compaction-runner.ts:150` and the loader's `describeModel` (`loader.ts:447`) use.
      - `ModelProvider.models()` takes no arguments (`src/contracts-core/provider.ts:134`), so catalog discovery can never pass a request: the kit resolves the discovery key without one.
      - Each package's `models()`, offline export and `maxCatalogBytes`:
        - anthropic: `index.ts:94-99`; offline `anthropicModels` (`models.ts:168`) is used when no key resolves. `maxCatalogBytes` not read.
        - commandcode: `index.ts:102-104`; `commandCodeModels` (`models.ts:334`). Not read.
        - hyper: `index.ts:93-95`; `hyperModels` (`:430`). Not read.
        - opencode-go: `index.ts:91-93`; `openCodeGoModels` (`:373`). Not read.
        - ollama-cloud: `index.ts:101-103`; `ollamaCloudModels` (`:156`). Not read.
        - litellm: `index.ts:70-73`; **no offline catalog**. Read.
        - openrouter: `index.ts:83-86`; `openRouterModels` (`:64`). Read.
        - kilo: `index.ts:148-160`; `kiloModels` (`:207`). Read.
        - openai-codex: `index.ts:136-139`; `openAICodexModels`. Read.
        - liquid (`index.ts:101`, `:116`), laya and typesafe: static lists only.
        - bedrock: `index.ts:112`, offline only.
      - The four packages that do not read `maxCatalogBytes` still read through `readBoundedResponseJson` with the default response bound. They are bounded, but not by the host's value.
      - Kilo's setup after plan 254 has two refs (key and login), a per-request organization and a device-login `auth` entry (`kilo/src/index.ts:100-146`). **The kit does not fit Kilo.**
      - The ollama-cloud fan-out (`ollama-cloud/src/models.ts:242-282`) runs 4 workers. One failing `/api/show` (`:268-275`) rejects the whole list.
    - **(e) Media.**
      - **Identity holds within a run and across runs while the snapshot cache holds.** Within a run, the loop's history keeps the message objects it appended. At a run start, `rebuildHistory` (`src/agent-session/session/append.ts:203-237`) fills history from `snapshot().messages`.
      - Each append extends the snapshot cache with a `structuredClone` of the entry (`append.ts:193`), not the object the run used. So every media block is seen as one new object once more, at the first run after the run that appended it, and then stays stable while the cache stays valid. Revalidation keeps the same value (`:289-293`).
      - A store re-read (`:301`) creates new objects: after the TTL with a changed store, a checkout, a compaction rebuild, or a new process.
      - Neither `toWireToolCallIds` (`src/provider-kit/tool-call-ids.ts:11-39`, it replaces only `tool_call`/`tool_result` blocks) nor `budgetProviderMedia` (`media.ts:131-163`, it keeps every block it does not omit) replaces a media block object.
      - The kernel already relies on message identity across turns: `estimateMessagesMemoized` uses a `WeakMap<Message>` (`provider-round.ts:238-257`).
      - **Decision: identity caching, no hash.** Steady state is at most two resolutions per block per process.
      - Callers of `resolveProviderMediaMessages`: `anthropic-messages.ts:142` (after `budgetProviderMedia` at `:129`), `systemone-provider.ts:79` (after `:78`), `ollama-cloud/src/native.ts:56` (after `:55`).
      - `createBoundedUploadCache` (`media.ts:48-69`) and `providerUploadCacheKey` (`:71-74`) have no caller outside `media.ts` and the host-builder index.
      - **The Chat and Responses codecs never resolve media.** Images go out as `part.url ?? data:` URLs (`openai-chat.ts:348`, `:421`; `openai-responses.ts:326`) and run no `budgetProviderMedia`. Task 10 does not touch them.
    - **(f) Messages tool results.**
      - `toMessage` (`anthropic-messages.ts:345-386`) emits one `user` message per `tool` message. The only post-pass is `omitEmptyAssistantMessages` (`:461`), and nothing merges adjacent user messages.
      - Messages routes: anthropic, bedrock, commandcode, hyper, kilo and opencode-go (`provider.ts` of each).
      - **No golden fixture has parallel results.** `anthropic`, `bedrock/messages`, `hyper/anthropic` and `opencode-go/anthropic` `wire/tool-loop.json` hold one `tool_use` and one `tool_result` each. `commandcode/.../pi-request-messages.json` holds two sequential rounds. The 33-screenshot case (`src/__tests__/anthropic-messages.test.ts:722-743`) is sequential. Task 12 changes no existing fixture.
    - **(g) Security helpers.**
      - `createStaticPermissionPolicy` (`src/security.ts:82-98`; `allow.size === 0 ||` at `:93`). It is exported at `src/index.ts:400`. Its callers are tests only (`src/__tests__/settings-security.test.ts:41`, `:60`) and the docs examples (`docs/host-security.md:92`, a non-empty list). No package or app calls it.
      - `redactSecrets` (`src/redaction.ts:57-75`): the sequential `reduce` at `:69` uses input order. `singlePassMatcher` (`:130-141`) already refuses overlapping needles, and a prefix pair overlaps, so only the sequential path leaks. `createSecretRedactor` (`:24-26`) wraps it. 61 non-test files call one of the two.
      - Needles come from the agent's `secrets`, resolved credential values, provider API keys (`[apiKey]` arrays in each provider) and driver env.
      - **The same input-order split exists in four more places:** `packages/tools/coding/src/security/docker-cli.ts:71`, `packages/extensions/store-postgres/src/persistence.ts:184`, `src/testing/record-fixtures.ts:86` and `src/testing/provider-live-scenarios.ts:268`.
      - `isBlockedIp` (`src/media-types.ts:115-121`, `isBlockedIpv6` at `:175-185`) is called from `assertSsrfAllowedUrl` (`:103`) and from the DNS-address check (`src/content.ts:479`).
      - `assertSsrfAllowedUrl` serves `pinned-fetch.ts:24`, `src/net/index.ts` and 15 packages, including `browser/src/network.ts:5`: plan 250 moved the browser onto the kernel classifier. One change reaches all of them.
    - **(h) Owner gating.** The owner answered on 2026-12-13, choosing "Both run (Recommended)" for Tasks 18 and 19, which confirms that these items are fixed in `@arnilo/prism-ai/openai-codex`, `/anthropic` and `/bedrock` despite the 2026-11-13 first-party exclusion. Tasks 18 and 19 run.
    - **(i) Uncommitted Bedrock work.** It has landed. `git status` shows no change under `packages/providers/bedrock/` or `src/provider-kit/codecs/`. Bedrock is on `main` through `7614818c` and `dd770ce8` (merge `bb96adc2`, "Anthropic and Bedrock providers"). Tasks 7, 9, 16 and 19 rebase on `main`.
    - **Security record.**
      - No classifier change makes 401/403 retryable. They stay `auth` in `NEVER_RETRIED`, and Task 3 lets an explicit `transientCodes` entry override `permanent` only.
      - No redaction change shortens what is redacted for needles of 8 characters or more. Task 14 changes order (longest first, which redacts more) and adds token boundaries only below 8 characters.
    - **Re-cuts** (each is also written into its task as "Task 1 amendment"):
      - Task 2: the plan assumed `:505-516`/`:569-580`; the readers are at `:554-565`/`:618-629`, the wrapper at `:392-397` and the idle timer at `:357`. Only these two readers are wrong, so no helper.
      - Task 3:
        - It assumed tests pin 408/425 as `permanent`; none do.
        - It assumed the host set is separate; `retry.ts:72` merges it, so the policy keeps `explicitCodes` apart.
        - It assumed the liquid package may need an edit; one option feeds both paths, so `generate` passes `options.maxRetries ?? 0` and `decide` passes `options.maxRetries` (default 2), with no package edit.
        - The package `model.call` path (`package-call.ts:116`) gets the same fix.
      - Task 4:
        - It assumed three call sites and a new exported helper. The code has `resolveProviderApiKey` at three sites plus plan 254's `resolveExtraHeaders` await and the decisions-path key read.
        - Task 4 now races inside `resolveProviderApiKey` whenever a request carries a signal, wraps `resolveExtraHeaders` at `routed-provider.ts:212-214`, and passes `request.signal` on the decisions path (`systemone-provider.ts:120`).
        - The helper is an internal `raceAbort` (executed: in `src/provider-kit/abort-race.ts`, not re-exported, because `routed-provider.ts` is `export *`-ed and the decisions path needs it too; see Task 4 Notes). There is no new export, compat baseline or `api.json` change, and custom providers that call `resolveProviderApiKey` get the fix.
      - Task 5:
        - It assumed every route has `transformBody`; the Messages codec has none (`AnthropicMessagesRouteHooks`, `anthropic-messages.ts:60-80`).
        - Task 5 adds an optional `transformBody` hook to the Messages codec. That is additive, so it needs a compat baseline and an `api.json` regen.
        - It composes with Kilo's existing Responses `kiloResponsesBody` (`kilo/src/provider.ts:200`). The wrapper is now at `:236-244`.
        - Chat and Responses spread `extra` before `transformBody` (`openai-chat.ts:285`/`:292`, `openai-responses.ts:149`/`:177`), so the merge sees the host's `extra.provider`.
      - Task 6:
        - `catalogOf` is in `src/packages/provider-registry.ts:54-69`, so its test moves with it.
        - `models()` has no request, so discovery resolves without one, and only `generate` resolves with the request.
        - Kilo keeps its own setup (two refs and a per-request organization). Its `models()` gains the same offline fallback (`kiloModels`) through an exported kit helper `keyedCatalog`, so there is one fallback rule.
        - litellm has no `offline`.
      - Task 7:
        - It assumed the mappers may be removed. Five are public `@arnilo/prism-ai` exports (`scripts/compat-baseline/arnilo__prism-ai.txt:58`, `:125`, `:191`, `:226`, `:320`), so each keeps its name as a `const` built by `providerHttpErrorMapper`. There is no removal and no sweep.
        - hyper's (`hyper/src/provider.ts:85`) is internal.
      - Task 9:
        - It assumed Responses resolves user images through `resolveProviderMediaMessages` and that the note constant needs exporting. Responses sends `part.url ?? data:` URLs (`openai-responses.ts:320-330`), and `OMITTED_TOOL_RESULT_IMAGE_NOTE` is already exported (`openai-primitives.ts:50`).
        - Task 9 mirrors Chat's `toolResultImages` (`openai-chat.ts:342-350`) and note rule (`:367-371`) in `toInputItems` (`openai-responses.ts:262-291`), with no media resolution and no new export.
        - `budgetProviderMedia` does not cover the Chat/Responses wires. That gap goes to Further Actions.
      - Task 10:
        - Identity keying is confirmed; see (e).
        - The Messages codec is a free function used by both `generate` and `encode()` (`routed-provider.ts:132`), so the cache is owned by the `createRoutedProvider` instance and handed to `anthropicMessagesBody` through a hook field.
      - Task 12: no golden fixture changes. The tentative package wire fixtures are dropped.
      - Task 14: the four other input-order splits get the same fix. The two production ones (`docker-cli.ts:71`, `store-postgres/src/persistence.ts:184`) call `redactSecrets` and keep their placeholder only if a test pins it. The two testing helpers get longest-first order.
      - Task 16:
        - The header block is now `routed-provider.ts:186-250` and the strip is at `:224-235`.
        - With `x-api-key` auth the provider block sets `anthropic-version` last (`:244-246`), so the route-owns-header test uses a `bearer` route.
        - `resolveExtraHeaders` joins the precedence chain (caller < extra < resolved extra < route < affinity < provider auth).
      - Task 17: the lines are now `openai-chat.ts:773`, `openai-responses.ts:607`, `anthropic-messages.ts:546`, `ollama-cloud/src/native.ts:348`, the legacy branch `openai-chat.ts:307-325` and the overload `anthropic-messages.ts:181-190`.
      - Tasks 18 and 19: the owner confirmed both.
        - Task 18 lines: `openai-codex/src/index.ts:129`, `oauth.ts:251-261` (`postForm`), `:441-457` (any bad callback rejects the login at `:452`), `:145` (`text`), `provider.ts:75`.
        - Task 19:
          - The guardrail+mantle failure is thrown per request inside the guardrail header function (`bedrock/src/provider.ts:150-157`).
          - `REGION` is at `bedrock/src/models.ts:13`, and `bedrockRuntimeBaseUrl` is at `:20-23`.
          - The China partition also needs the `REGION` pattern to accept `cn-north-1`. It already does, since `cn` is two letters.
    - Checks: read-only. No code changed, so no test run is needed.

- [x] Task 2: Stream readers cancel the body before releasing it
  - Task 1 amendment (2026-12-13): Readers at `transport.ts:554-565` (`readSseEvents`) and `:618-629` (`readBoundedResponseText`); wrapper `cancel()` `:392-397`; idle timer `:357`, listener `:287-288`. Only these two readers have the wrong order (ollama native `:330-338`, `content.ts:528-534`, `pinned-fetch.ts` are right), so no helper.
  - Acceptance Criteria:
    - Functional:
      - `readSseEvents` and `readBoundedResponseText` (`transport.ts:505-516`, `:569-580`) call `await reader.cancel()` first and `reader.releaseLock()` second, each in its own `try`, as `readNdjsonLines` does (`ollama-cloud/src/native.ts:330-337`).
      - When the body came from `fetchWithStreamTimeouts`, an early exit now reaches the wrapper's `cancel()` (`transport.ts:343-348`): `finish()` clears the idle timer and removes the run-signal listener, and the source body is cancelled.
      - The idle timer is `unref()`ed where the runtime supports it, so a stream nobody reads cannot keep the process alive.
      - Every other reader the review lists in (b) gets the same order.
      - Scenario (probe `providers/sse-cancel.ts`): a consumer breaks out of `readSseEvents` after the first event. Today the source reports `cancelled: false`; through `fetchWithStreamTimeouts` the upstream reports `cancelled: false`, one abort listener stays on the run signal, and the process is still alive after 3 s. The same leak follows a 200 with an error frame, a malformed frame, `sse_event_overflow`, an oversize error body, and each failed mid-stream-recovery attempt.
    - Performance: Frees the socket on early exit; no added work on the normal path.
    - Code Quality: One order in every reader; no new helper unless the review finds more than three readers (then one `closeReader(reader)` in `transport.ts`).
    - Security: n/a — resource release only; no new input is read.
  - Approach:
    - Documentation Reviewed:
      - `src/provider-kit/transport.ts:216-348`, `:444-517`, `:528-581`; `packages/providers/ollama-cloud/src/native.ts:305-337`
      - WHATWG Streams: `ReadableStreamDefaultReader.cancel()` on a released reader rejects with a `TypeError`
    - Options Considered:
      - Leave the order and call `body.cancel()` on the stream in the caller — rejected: the stream is locked by the reader until release, and every caller would need it.
    - Chosen Approach:
      - Cancel, then release, in the readers themselves.
    - API Notes and Examples:
      ```ts
      } finally {
        try { await reader.cancel(); } catch { /* already closed */ }
        try { reader.releaseLock(); } catch { /* already released */ }
      }
      ```
    - Files to Create/Edit:
      - `src/provider-kit/transport.ts`
      - `src/__tests__/provider-transport.test.ts`: new cases
      - `CHANGELOG.md`
    - References:
      - providers P6; probe `providers/sse-cancel.ts`
  - Test Cases to Write:
    - `early_break_cancels_the_source_body` (probe first): fails while the lock is released first.
    - `wrapped_body_cancel_removes_the_abort_listener_and_timer`: the run signal has no listener left and no timer is pending.
    - `event_overflow_cancels_the_body`.
    - `oversize_error_body_cancels_the_body`.
    - `idle_timer_does_not_hold_the_process`: a child process that opens a wrapped stream and drops it exits within 1 s.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — resource handling only
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-13):
    - What changed: `readSseEvents` and `readBoundedResponseText` (`src/provider-kit/transport.ts` `finally` blocks) now `await reader.cancel()` before `reader.releaseLock()`, each in its own `try`. `idleTimedBody`'s `arm()` calls `unref?.()` on the idle timer when it creates it. The `refresh()` path keeps the same unref'd timer. No helper, because only two readers were wrong (Task 1). No exports moved, so there is no baseline diff and no sweep.
    - Tests: 5 new cases in `src/__tests__/provider-transport.test.ts` under `stream readers cancel the body before releasing it (plan 257 Task 2)`. All 5 failed before the fix. `idle_timer_does_not_hold_the_process` was re-checked with only the `unref` line removed and fails then.
    - Test changes from the plan: the abort listener is counted by wrapping the run signal's `addEventListener`/`removeEventListener`. The idle timer is proven by `finish()`, which clears the timer and removes the listener together, plus the child-process case. The child is spawned with `node:child_process` and the module path comes from `fileURLToPath(new URL(…, import.meta.url))`, because the kernel `typecheck` has no Bun types (`Bun.spawn`, `import.meta.dir` fail there).
    - Checks: `provider-transport` + `stream-timeouts` + `provider-kit` 88/88 pass; `packages/providers` 369 pass / 52 skip / 0 fail; `bun run typecheck` green; biome clean on both files.
    - Precondition not met: the Task 1 note says to commit plans 253–256 before Task 2. They were still uncommitted when this task ran (HEAD `8adbf977`), so this task's diff (`transport.ts`, the test file, `CHANGELOG.md`, this plan) sits on top of that work.
    - Later tasks: nothing invalidated.

- [x] Task 3: 408 and 425 are transient, `transientCodes` reaches a 4xx, and System One does not retry inside the kernel's retry
  - Task 1 amendment (2026-12-13): No existing test asserts 408/425 or `transientCodes`; every case is new. `createDefaultRetryPolicy` merges the host set into the defaults (`retry.ts:72`): keep the host's explicit codes in their own set and pass it to `isTransientErrorInfo` so only they can override `permanent`. One `maxRetries` option feeds both System One paths: `generate` (`systemone-provider.ts:94`) passes `options.maxRetries ?? 0`, `decide` (`:134`) keeps `options.maxRetries` (default 2); no liquid/laya/typesafe edit. The package `prism.model.call` path (`package-call.ts:116`) runs inside the kernel retry too and gets the same fix; a test covers it.
  - Acceptance Criteria:
    - Functional:
      - `classifyProviderFailure` returns `transient` for status 408 and 425 (before the `>= 400 → permanent` rule at `transport.ts:73`).
      - `isTransientErrorInfo` (`src/models/retry.ts:94-100`) returns true when `error.code` is in a `transientCodes` set that the caller supplied explicitly and `failureClass` is `permanent` or absent. `auth`, `quota` and `context_overflow` stay never retried whatever the set holds. The default set alone does not override `permanent`.
      - The System One model-turn path (`systemone-provider.ts:80-95`, and the liquid/laya/typesafe packages that build on it) passes `maxRetries: 0` to `postSystemOne` unless the package config sets `maxRetries` explicitly, so the kernel's retry policy owns retries; the decisions path (`askSystemOneDecisions`, `:120-135`), which runs outside the kernel loop, keeps its default of 2.
      - Scenario (probe `providers/classify.ts`): 408 and 425 classify `permanent, retry: false` today, and a 409 with `transientCodes: [409]` is `retry: false`. OpenRouter answers 408 for an upstream timeout. After the fix 408/425 retry with backoff and 409 retries when the host lists it.
      - Scenario (System One, read): a throttled System One endpoint answers 429; today each of the kernel's 4 attempts makes 3 requests, 12 in all. After the fix a model turn makes at most 4.
    - Performance: Up to `maxAttempts` requests for a 408/425 instead of one; up to `2 × maxAttempts` fewer System One requests per failed turn.
    - Code Quality: The 408/425 entries in `TRANSIENT_CODES` stay (custom providers that set `code` without `failureClass` still rely on them); a comment says so.
    - Security: 401/403 stay `auth` and are never retried; a test pins it with `transientCodes: [401]`.
  - Approach:
    - Documentation Reviewed:
      - `src/provider-kit/transport.ts:64-87`; `src/models/retry.ts:46-100`
      - `src/provider-kit/systemone.ts:255-344`; `src/provider-kit/systemone-provider.ts:70-135`, `:240-295`
      - `plans/backlog.md` "SystemOne decision model double retry on the `generate()` path" (plan 227, P3)
    - Options Considered:
      - Let every `transientCodes` hit win, including `auth` — rejected: a misconfigured host would retry a revoked key four times per turn.
      - Mark `SystemOneRetryExhaustedError` as never retried by the kernel instead — rejected: the turn would then make 3 requests and stop, ignoring the host's retry policy and `Retry-After` bound.
    - Chosen Approach:
      - Classify 408/425 at the source, let an explicit host set override `permanent` only, and give the kernel loop sole ownership of model-turn retries.
    - API Notes and Examples:
      ```ts
      createDefaultRetryPolicy({ transientCodes: [409] }); // 409 → retried; 401 → still auth, not retried
      ```
    - Files to Create/Edit:
      - `src/provider-kit/transport.ts`, `src/models/retry.ts`
      - `src/provider-kit/systemone-provider.ts`; `packages/providers/liquid/src/index.ts` (tentative: only if it passes `maxRetries` on the model path itself)
      - `src/__tests__/provider-transport.test.ts`, `src/__tests__/retry.test.ts`, `src/__tests__/retry-defaults.test.ts`, `src/__tests__/systemone.test.ts`: new and updated cases (each changed 408/425 assertion is listed in the task note with its reason)
      - `docs/models.md` (retry section), `docs/provider-kit.md` (System One `maxRetries`), `CHANGELOG.md`, `packages/providers/CHANGELOG.md`
    - References:
      - providers P7; providers P14 (System One double retry); probe `providers/classify.ts`; backlog "SystemOne decision model double retry on the `generate()` path" (folded in; the executor marks it done at plan end)
  - Test Cases to Write:
    - `status_408_and_425_are_transient` (probe first): fails with the `>= 400` rule.
    - `explicit_transient_code_retries_a_permanent_4xx`: 409 with `transientCodes: [409]`.
    - `explicit_transient_code_never_retries_auth`: 401 with `transientCodes: [401]` is not retried.
    - `default_set_does_not_override_permanent`: 400 without a host set is not retried.
    - `systemone_model_turn_makes_one_request_per_kernel_attempt`: a 429 stub counts 4 requests, not 12.
    - `systemone_decisions_keep_their_own_retries`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — which statuses retry; System One retry ownership
    - Docs pages to create/edit:
      - `docs/models.md`: 408/425; what an explicit `transientCodes` can and cannot override; the request cost
      - `docs/provider-kit.md`: System One `maxRetries` on the model path
      - `CHANGELOG.md`, `packages/providers/CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-13):
    - What changed: `classifyProviderFailure` returns `transient` for 408/425 before the `>= 400` rule (`src/provider-kit/transport.ts`). `createDefaultRetryPolicy` no longer merges the host's `transientCodes` into the defaults. It keeps them as `hostCodes` and passes them as a new optional third argument, `isTransientErrorInfo(error, transientCodes?, hostCodes?)`. `NEVER_RETRIED` drops `permanent`: a host code wins over `permanent` only, the default table never does, and `auth`/`quota`/`context_overflow` stay final whatever the set holds. The 408/425 entries in `TRANSIENT_CODES` stay, with the comment the plan asks for. `createSystemOneDecisionProvider().generate` passes `maxRetries: options.maxRetries ?? 0`. `decide` still passes `options.maxRetries`, so the client default of 2 applies there. The package-config `maxRetries` description and the `SystemOneDecisionProviderOptions.maxRetries` doc now say "decisions default 2; model turns default 0".
    - Beyond the file list (wording only, no behavior): the `maxRetries` doc comments in `packages/providers/{liquid,laya,typesafe}/src/provider.ts` and `liquid/src/index.ts` (and its schema description), and the `maxRetries` rows in the three READMEs. They said "default 2", which is now wrong for model turns. Liquid passes `maxRetries` only through `createSystemOneDecisionProvider`, so it needed no code change.
    - Finding: the System One client's own backoff (`systemOneRetryDecision`, `systemone.ts:300-320`) passes `transientCodes: [status]` to stretch the policy over every 5xx (529 etc.). Those now land in `hostCodes`. That works because the error it builds carries no `failureClass`. Removing the host-code check makes `systemone_retries_529_twice_then_succeeds` and `systemone_exhausted_retries_…` fail, so those two existing tests pin it.
    - Tests (all new; no existing 408/425 assertion changed): `status_408_and_425_are_transient` (`provider-transport.test.ts`), `explicit_transient_code_retries_a_permanent_4xx`, `explicit_transient_code_never_retries_auth` (401, quota 429 and overflow 400 with all three codes listed), `default_set_does_not_override_permanent` (`retry.test.ts`), `systemone_model_turn_makes_one_request_per_kernel_attempt` (4 requests, not 12), `systemone_package_model_call_makes_one_request_per_kernel_attempt` (the `models.client` path, 4), `systemone_model_turn_honors_an_explicit_max_retries` (`maxRetries: 1` → 8), `systemone_decisions_keep_their_own_retries` (3) (`systemone.test.ts`). With the three fixes reverted, 6 of them fail (the decisions and explicit-`maxRetries` cases pass both ways by design).
    - Checks: retry/retry-defaults/provider-transport/systemone/package-model-calls/provider-kit/decisions 149/149 pass; `packages/providers` laya/typesafe/liquid/openrouter 71/71; `bun run typecheck` green; host-builder + `host-builder-index` tests 89/89; biome clean on changed files (`retry.test.ts` and `systemone-provider.ts` import-order notes predate this task).
    - Baseline diff (`scripts/compat-baseline/arnilo__prism.txt`, one row; compat flagged only this): `- function isTransientErrorInfo(error: ErrorInfo, transientCodes?: ReadonlySet<string | number>): boolean` → `+ function isTransientErrorInfo(error: ErrorInfo, transientCodes?: ReadonlySet<string | number>, hostCodes?: ReadonlySet<string | number>): boolean`. Additive optional parameter. `packages/hosts/host-builder/data/api.json` regenerated: the same signature, plus `createDefaultRetryPolicy` now links `docs/models.md` and `docs/provider-kit.md`. No retired names, so no sweep.
    - Pre-existing reds, not from this task: `release.mjs gate` kernel budgets (packedBytes/unpackedBytes/fileCount/rootExports/sourceLines over the ceiling, from the uncommitted 253–256 work, to rebaseline in this phase's release task); `host_builder_eval_criteria_preregistered` (fails with the pre-change `api.json` too); the non-null budget gate (governance and mcp-server tests). Full `bun test src/` (which also matches package tests): 8367 pass / 5 fail, all outside this diff: three `@arnilo/prism-tools/browser` package tests, the host-surface gate (`packages/hosts/mcp-server/src/serve.ts` imports `SessionNotFoundError`), and the network-free guard (`packages/tools/openapi/src/__tests__/credentials-caller.test.ts` references `globalThis.fetch`).
    - Left as is: `provider-round.ts:320` `isFinal` calls `isTransientErrorInfo(info)` without host codes. So a host-listed 409 that fails *after output began* is final, while one before output is retried. The policy is opaque at that point (a custom `RetryPolicy` has no code list), so no fix is attempted here; recorded in Further Actions.
    - Docs: `docs/models.md` (retry classes: the host-listed code rule, 408/425, an example, the cost line), `docs/provider-kit.md` (failure-class table rows for 408/425 and the 4xx host override; a System One `maxRetries` bullet with the 12 → 4 request cost), `CHANGELOG.md` and `packages/providers/CHANGELOG.md` (Unreleased, Changed, behavior-changing).
    - Backlog: "SystemOne decision model double retry on the `generate()` path" is fixed here; mark it done at plan end, as the References line says.
    - Later tasks: nothing invalidated. Task 7 (one HTTP error mapper) must keep the 408/425 rule ahead of the generic `>= 400` rule.

- [x] Task 4: Credential resolution runs inside the request's abort envelope
  - Task 1 amendment (2026-12-13): Race inside `resolveProviderApiKey` (`routed-provider.ts:79-93`) whenever the request carries a signal, so all three sites (`routed-provider.ts:175`, `systemone-provider.ts:76`, `ollama-cloud/src/native.ts:151`) and custom providers get it; also race plan 254's `resolveExtraHeaders` await (`routed-provider.ts:212-214`) and pass `request.signal` to the decisions-path key read (`systemone-provider.ts:120`). `raceAbort` is an internal helper beside `assertNotAborted` (`:74`): no new export, no compat-baseline or `api.json` change, no `src/provider-kit/abort.ts`; the `docs/provider-kit.md` note says `resolveProviderApiKey` honors the request signal. Add `resolve_extra_headers_is_aborted` and `systemone_decisions_stalled_key_is_aborted` tests.
  - Acceptance Criteria:
    - Functional:
      - A provider-kit helper `raceAbort(promise, signal)` rejects with `signal.reason` (or an `AbortError`) as soon as the signal aborts, and detaches its listener when the promise settles.
      - `resolveProviderApiKey` races its await whenever a request carries a signal, so `createRoutedProvider.generate`, the System One model turn and the Ollama native provider (all through it) are covered. `resolveExtraHeaders` (`routed-provider.ts:218`) and the System One `decisions()` key read (`systemone-provider.ts:121`, no `ProviderRequest`) race explicitly.
      - The underlying resolution is not cancelled (the slot API has no signal); a shared refresh promise other turns wait on keeps running, so only the aborted turn leaves.
      - Scenario (read): a host's vault slot (or a token endpoint behind a package's `resolveApiKey`) never answers. Today the turn hangs, `agent.abort()` does not interrupt it, and every turn on that credential waits on the same promise. After the fix `abort()` ends the turn at once with the abort reason.
    - Performance: One listener per request.
    - Code Quality: One helper, used inside `resolveProviderApiKey` plus two explicit sites; no per-package timeout.
    - Security: An abort surfaces as an abort (`AbortError` class), never as a credential error, so it is not retried and does not prompt a sign-in.
  - Approach:
    - Documentation Reviewed:
      - `src/provider-kit/routed-provider.ts:77-92`, `:150-175`; `src/provider-kit/systemone-provider.ts:70-80`; `packages/providers/ollama-cloud/src/native.ts` (provider entry)
      - `packages/providers/openai-codex/src/index.ts:127`, `oauth.ts:248-258` (Task 18)
    - Options Considered:
      - Add a timeout to every credential read — rejected: the kernel cannot pick a timeout for a host's vault; the request's own signal and timeouts already express the host's bound.
      - Pass the signal into `prism.credentials.resolve` — rejected: a `PackageAPI` change for a case the race covers; recorded in Further Actions if the review finds a slot that could use it.
    - Chosen Approach:
      - Race the await with the request signal.
    - API Notes and Examples:
      ```ts
      // inside resolveProviderApiKey
      return raceAbort(forRequest ? forRequest(request) : source?.(), request?.signal);
      // decisions path (no ProviderRequest)
      apiKey = await raceAbort(resolveProviderApiKey(options.apiKey), request.signal);
      ```
    - Files to Create/Edit:
      - `src/provider-kit/abort-race.ts` (new, internal: not re-exported by `src/provider-kit/index.ts`)
      - `src/provider-kit/routed-provider.ts`, `src/provider-kit/systemone-provider.ts` (no edit to `packages/providers/ollama-cloud/src/native.ts`: it goes through `resolveProviderApiKey`)
      - `src/__tests__/routed-provider.test.ts`, `src/__tests__/systemone-decide.test.ts`, `packages/providers/ollama-cloud/src/__tests__/ollama-cloud.test.ts`: new cases
      - `docs/provider-kit.md`, `CHANGELOG.md`
      - No compat-baseline or `api.json` change (no new export)
    - References:
      - providers P8 (kernel part; the `openai-codex` part is Task 18)
  - Test Cases to Write:
    - `stalled_key_resolution_is_aborted_by_the_run_signal`: a never-settling `resolveApiKey`; `abort()` ends `generate` with the abort reason within 50 ms. Fails while the await is bare.
    - `stalled_secret_source_is_aborted_by_the_run_signal` (the `apiKey` `SecretSource` path).
    - `systemone_stalled_key_is_aborted`, `ollama_native_stalled_key_is_aborted`.
    - `systemone_decisions_stalled_key_is_aborted`, `resolve_extra_headers_is_aborted`.
    - `shared_resolution_keeps_running_for_other_turns`.
    - `abort_is_not_classified_as_credential_error`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: behavior only. Abort now interrupts key and header resolution; there is no new export
    - Docs pages to create/edit:
      - `docs/provider-kit.md`: abort ends a stalled key or `resolveExtraHeaders` read; `resolveProviderApiKey` honors `request.signal`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-13):
    - What changed: new internal `raceAbort(promise, signal)` in `src/provider-kit/abort-race.ts`. It settles with the promise, or rejects with `signal.reason` (a `DOMException` `AbortError` when the reason is unset) once the signal aborts. One listener, removed when the promise settles. An already aborted signal rejects at once and swallows the late result. `resolveProviderApiKey` (`routed-provider.ts:79-98`) races both branches (the custom resolver and the `SecretSource`, including `SECRET_SOURCE_FOR_REQUEST`) whenever `request?.signal` is set. `createRoutedProvider` races `resolveExtraHeaders`. The System One `decisions()` path races its key read against `DecisionRequest.signal`; its `catch` already rethrows unchanged when the signal is aborted, so no `DecisionsError` wrapping.
    - Deviation from the Task 1 amendment: the helper is not a private function beside `assertNotAborted`. `src/provider-kit/index.ts` does `export * from "./routed-provider.js"`, so any export there would be public. `systemone-provider.ts` also needs the helper (the decisions path has no `ProviderRequest` to hand to `resolveProviderApiKey`). So it lives in its own module that the index does not re-export. There is still no new public export: the release gate's compat step printed no diff, so there is no baseline or `api.json` change. This adds one kernel source file (fileCount 403, against the pre-existing red ceiling of 400; rebaseline in this phase's release task).
    - `packages/providers/ollama-cloud/src/native.ts` needed no edit: it calls `resolveProviderApiKey(options.apiKey, undefined, request)`. The same goes for any custom provider that passes the request.
    - Abort classification: the error event carries `name: "AbortError"`. `classifyProviderFailure` gives it `unknown`, never `auth`, so no sign-in prompt; the retry policy stops on the aborted signal, as it does for fetch aborts.
    - Tests: 8 new (5 in `routed-provider.test.ts`, 2 in `systemone-decide.test.ts`, 1 in `ollama-cloud.test.ts`). With `raceAbort` turned into a pass-through, all 8 fail on a 500 ms timeout. With the fix they pass.
    - Checks: `routed-provider`, `systemone*`, `provider-kit*` 79/79 pass; `packages/providers` 422 tests, 0 fail (52 skip); `public-export-contract` and `provider-transport` 102/102 pass; `host-builder-index` and the host-builder `indexes` test 10/10 pass; `bun run typecheck` clean; biome format and lint clean on the touched files. `release.mjs gate`: compat has no diff. The only reds are the pre-existing kernel budgets (packedBytes, unpackedBytes, fileCount, rootExports, sourceLines), already recorded in Task 3.
    - Docs: `docs/provider-kit.md` (the `resolveExtraHeaders` bullet and the routed-provider credentials bullet), `CHANGELOG.md` (Unreleased, Fixed). No providers CHANGELOG entry: no package code changed.
    - Later tasks: Task 18 (`openai-codex`) is still needed. `openai-codex/src/index.ts:129` calls its own `apiKey(undefined, request)` resolver, which does not go through `resolveProviderApiKey`, and `postForm` has no timeout. Task 18 can import nothing from `abort-race.ts` (it is not exported), so it should race through `resolveProviderApiKey` or pass `config.signal` plus a timeout, as its text already says.

- [x] Task 5: Kilo merges `data_collection` into the host's provider object
  - Task 1 amendment (2026-12-13): The Messages codec has no `transformBody` (`AnthropicMessagesRouteHooks`, `anthropic-messages.ts:60-80`): add an optional `transformBody(body, request)` hook applied last (additive: `scripts/compat-baseline/arnilo__prism.txt`, `api.json` regen, `docs/provider-kit.md`). Kilo's Responses route already has `transformBody: kiloResponsesBody` (`kilo/src/provider.ts:200`): compose, do not replace. The wrapper to delete is at `:236-244`. Chat/Responses spread `extra` before `transformBody` (`openai-chat.ts:285`/`:292`, `openai-responses.ts:149`/`:177`), so the merge sees host `extra.provider`.
  - Acceptance Criteria:
    - Functional:
      - `createKiloProvider` no longer wraps `generate` (`packages/providers/kilo/src/provider.ts:225-233`). The Chat, Responses and Messages routes' `transformBody` sets `provider.data_collection` on the body, merged into any `provider` object already there (host `extra.provider`), as OpenRouter's `transformBody` does (`openrouter/src/provider.ts:97-100`).
      - A host `extra.provider.data_collection` is overwritten by the configured `dataCollection` (the package config is the host's explicit choice); the other keys (`only`, `order`, `ignore`, …) survive.
      - `encode()` shows the field, because it goes through `transformBody`.
      - Scenario (read): a host pins upstreams with `extra: { provider: { only: ["anthropic"] } }` and sets `dataCollection: "deny"`. Today the body's `provider` is `{ data_collection: "deny" }` and the pin is gone. After the fix it is `{ only: ["anthropic"], data_collection: "deny" }`.
    - Performance: n/a.
    - Code Quality: No wrapper around `generate`; body shaping lives in the codec options.
    - Security: The host's routing pin (which can exclude upstreams that log prompts) is no longer dropped.
  - Approach:
    - Documentation Reviewed:
      - `packages/providers/kilo/src/provider.ts:180-235`; `packages/providers/openrouter/src/provider.ts:85-105`
    - Options Considered:
      - Merge inside the existing `generate` wrapper — rejected: `encode()` would still not show it, and the prompt-cache audit reads `encode()`.
    - Chosen Approach:
      - Move it to `transformBody` and merge.
    - API Notes and Examples:
      ```ts
      transformBody: (body) => ({ ...body, provider: { ...(body.provider as JsonObject | undefined), data_collection: dataCollection } })
      ```
    - Files to Create/Edit:
      - `packages/providers/kilo/src/provider.ts`
      - `packages/providers/kilo/src/__tests__/kilo.test.ts`: new cases
      - `packages/providers/kilo/README.md` (the `dataCollection` row), `packages/providers/CHANGELOG.md`
    - References:
      - providers P10
  - Test Cases to Write:
    - `data_collection_keeps_host_provider_pins`: fails with the wrapper.
    - `encode_shows_data_collection`.
    - `no_data_collection_leaves_body_unchanged`: request bytes equal today's golden.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — the Kilo request body
    - Docs pages to create/edit:
      - `packages/providers/kilo/README.md`: `dataCollection` merges into `extra.provider`
      - `packages/providers/CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-13):
    - What changed: `AnthropicMessagesRouteHooks` gains an optional `transformBody(body, request)`, applied last in `anthropicMessagesBody` (after `extra` and the resolved `thinking` / `output_config`), as in the Chat and Responses codecs. `createRoutedProvider` already spreads `route.codec` into the hooks for both `generate` and `encode`, so routed-provider needed no edit. In Kilo, the `generate` wrapper is gone. When `dataCollection` is set, `createKiloProvider` builds route copies (`kiloRoutesWithDataCollection`). Each copy's `transformBody` runs the route's own transform first (Responses keeps `kiloResponsesBody`, which drops `prompt_cache_key`), then `kiloDataCollectionBody`. That helper merges `data_collection` into an existing plain-object `body.provider`. When `dataCollection` is unset, the exported `KILO_*_ROUTE` constants are passed unchanged, so request bytes match today's goldens.
    - Deviation from the API example: a fixed `transformBody` on the exported route constants cannot read per-provider config. So the routes are copied per provider, and only when `dataCollection` is set. `kiloDataCollectionBody` and `kiloRoutesWithDataCollection` are module-private (no new `./kilo` export). The exported `KILO_CHAT_ROUTE` / `KILO_RESPONSES_ROUTE` / `KILO_MESSAGES_ROUTE` keep their shape.
    - Tests: `kilo.test.ts` gains `data_collection_keeps_host_provider_pins` (all three routes; a host `data_collection: "allow"` is overwritten by the configured `"deny"`, `only` survives), `encode_shows_data_collection` (all three routes, plus the Responses transform still drops `prompt_cache_key`) and `no_data_collection_leaves_body_unchanged` (unset adds nothing; set changes only `provider`). `anthropic-messages.test.ts` gains `transform_body_runs_last_and_sees_extra`. With the old wrapper restored, the first two Kilo tests fail. The third is a regression guard and passes either way, since the wrapper never touched the unset path.
    - Checks: `packages/providers` + `anthropic-messages` + `routed-provider` + `public-export-contract` + `provider-transport` + `scripts/host-builder-index.test.mjs`: 526 pass, 0 fail. `bun run typecheck` clean. biome clean on the four touched source/test files. `host-builder-index.mjs --check`: fresh after regen.
    - Baseline diff (`scripts/compat-baseline/arnilo__prism.txt`, one row from this task): `./provider-kit AnthropicMessagesRouteHooks` adds `readonly transformBody?: (body: JsonObject, request: ProviderRequest) => JsonObject;`. Additive. `--update-baseline` rewrote the file from the whole working tree, which also carries the uncommitted 253–256 rows. Task 4's gate on this tree minus this change reported no compat diff, so this is the only new row. `packages/hosts/host-builder/data/api.json` regenerated. No retired names, so no sweep. Pre-existing kernel budget reds unchanged (see Task 3).
    - Docs: `docs/provider-kit.md` (Messages codec `transformBody` bullet), `CHANGELOG.md` (Unreleased, Added: the Messages hook), `packages/providers/CHANGELOG.md` (Unreleased, Fixed: Kilo merge), `packages/providers/kilo/README.md` (the `dataCollection` row and the free-models paragraph).
    - Later tasks: nothing invalidated. Task 12 (parallel tool results in one user message) and Task 16 (codec complexity) edit `anthropicMessagesBody`. They must keep `transformBody` as the last step, so `encode()` still shows Kilo's `provider` merge.

- [x] Task 6: A failed catalog is not cached, and `registerKeyedProvider` falls back to the offline catalog
  - Task 1 amendment (2026-12-13): `catalogOf` is now `src/packages/provider-registry.ts:54-69` (plan 256 Task 16); edit and test it there. `ModelProvider.models()` takes no request (`contracts-core/provider.ts:134`): discovery resolves the ref without one; `generate` resolves with the request. Kilo keeps its own setup (two refs, per-request organization, device login, `kilo/src/index.ts:100-146`) but its `models()` uses the kit's exported catalog rule `keyedCatalog({ id, configured, list, offline })` with `offline: kiloModels`, so the fallback has one implementation (`keyedCatalog` joins the additive baseline). litellm has no offline catalog (`offline` omitted). `/api/show` failure is at `ollama-cloud/src/models.ts:268-275`.
  - Acceptance Criteria:
    - Functional:
      - `catalogOf` (`src/packages/loader.ts:876-890`) caches a fulfilled `models()` only. A rejection answers `[]` for that call and is not stored, so the next `describeModel` asks again; at most one retry per provider per 60 s (a stored `retryAfter` time), so a dead endpoint is not called on every turn.
      - New provider-kit export `registerKeyedProvider(prism, spec)` in `src/provider-kit/provider-package.ts`. `spec`: `id`, `ref` (default ref), `label` (for the warn note), `create({ apiKey, baseUrl, transport })` → `ModelProvider`, optional `list({ apiKey, baseUrl, maxBodyBytes, fetch })`, optional `offline` (readonly `ModelConfig[]`), optional `auth`. It resolves the ref with the request on every model call (`refSource`/`optionalRefSource` with `(target, request) => prism.credentials.resolve(target, request)`), notes `warn` when the ref does not resolve, builds and registers the provider, and answers `models()` with: the configured `models`; else `list(...)` bounded by `transport.maxCatalogBytes`, falling back to `offline` (re-stamped with `id`) when `list` throws or no key resolves; else `offline`.
      - Migrated to it: `commandcode`, `hyper`, `opencode-go`, `ollama-cloud`, `liquid`, `openrouter`, `litellm`. Each keeps its package name, config schema and exports; `maxCatalogBytes` now bounds discovery in commandcode, hyper, opencode-go and ollama-cloud (their `list*Models` gain a `maxBodyBytes` option, as kilo, litellm and openrouter already have). `kilo` (key plus device login) and `openai-codex` (OAuth) keep their own setup; the review records whether `kilo` can use the kit with an `apiKey` override and does so if yes.
      - `listOllamaCloudModels` (`ollama-cloud/src/models.ts:258-279`): a failing `/api/show` for one model keeps that model with the fields `/api/tags` gave and no limits, instead of rejecting the whole list.
      - Scenario (read): one failed or oversize `/models` call at the first `describeModel`. Today `describeModel` returns the bare ref for the agent's life: no `cache.kind` (no breakpoints, no prompt caching), no `limits` (the Messages body falls back to `max_tokens: 4096`, `anthropic-messages.ts:49`, `:156`), no thinking family, and nothing says so until restart. After the fix the offline entry fills those fields, and discovery is tried again after 60 s.
    - Performance: About 40 lines removed from each of seven `index.ts` files; one extra `models()` call per minute while discovery fails.
    - Code Quality: One registration path; no package keeps its own copy. No compatibility alias: each package's default export and factory keep their names.
    - Security: The kit never reads a literal secret: `ref` is a ref, resolved through the credentials slot with the request, so per-principal slots (plan 254) see the caller on every read.
  - Approach:
    - Documentation Reviewed:
      - `src/packages/loader.ts:860-900`; `src/provider-kit/provider-package.ts:68-180`
      - `packages/providers/opencode-go/src/index.ts:68-99` (the repeated shape), `anthropic/src/index.ts:73-104`, `commandcode/src/index.ts`, `hyper/src/index.ts`, `ollama-cloud/src/index.ts`, `liquid/src/index.ts:90-120`, `openrouter/src/index.ts:70-95`, `litellm/src/index.ts:60-80`
      - each package's `models.ts` offline export (`commandCodeModels`, `hyperModels`, `openCodeGoModels`, `ollamaCloudModels`, `liquidModels`, `openRouterModels`)
    - Options Considered:
      - Fix the memo and leave the packages — rejected: the empty-catalog case would still have no offline fallback, and `maxCatalogBytes` would stay unwired in four packages.
      - Put the fallback in the loader (kernel knows nothing about offline catalogs) — rejected: the offline catalog is package data; the kernel only stops caching the rejection.
    - Chosen Approach:
      - Kernel: no cached rejection. Provider-kit: one registration helper with an offline fallback, adopted by every non-first-party keyed package.
    - API Notes and Examples:
      ```ts
      setup: (prism) => registerKeyedProvider(prism, {
        id: options.id ?? "opencode-go", ref: OPENCODE_GO_DEFAULT_API_KEY_REF, label: "opencode-go",
        create: ({ apiKey, baseUrl, transport }) => createOpenCodeGoProvider({ id, apiKey, baseUrl, transport, fetch: options.fetch }),
        list: (o) => listOpenCodeGoModels(o), offline: openCodeGoModels,
      }),
      ```
    - Files to Create/Edit:
      - `src/packages/provider-registry.ts` (was `loader.ts`, see the amendment); `src/provider-kit/provider-package.ts` (already re-exported by `src/provider-kit/index.ts`)
      - `packages/providers/{commandcode,hyper,opencode-go,ollama-cloud,liquid,openrouter,litellm}/src/index.ts`; `packages/providers/{commandcode,hyper,opencode-go,ollama-cloud}/src/models.ts` (`maxBodyBytes`); `packages/providers/ollama-cloud/src/models.ts` (per-model `/api/show` failure)
      - `packages/providers/kilo/src/index.ts` (tentative: only if the review finds the kit fits)
      - `src/__tests__/package-loader.test.ts`, `src/__tests__/provider-package.test.ts`: new cases; each migrated package's `package.test.ts`: the offline-fallback and `maxCatalogBytes` cases
      - `scripts/compat-baseline/arnilo__prism.txt` (additive `registerKeyedProvider`, `RegisterKeyedProviderSpec`), `scripts/compat-baseline/arnilo__prism-ai.txt` (additive `maxBodyBytes` options)
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `docs/provider-kit.md` (a `registerKeyedProvider` section), `docs/packages.md` (catalog failure behavior), each migrated package's `README.md` ("Cost, security, and failure behavior": offline fallback), `CHANGELOG.md`, `packages/providers/CHANGELOG.md`
    - References:
      - providers P11; REPORT §6.1 `registerKeyedProvider`; providers P9 (planned in plan 254; the kit passes the request on every resolve so 254 adds no second path)
  - Test Cases to Write:
    - `rejected_catalog_is_not_cached` (first): a `models()` that throws once then answers; the second `describeModel` after the retry window gets the entry. Fails with the `.catch(() => [])` memo.
    - `rejected_catalog_is_not_retried_within_the_window`.
    - `keyed_provider_falls_back_to_offline_catalog_on_discovery_failure`.
    - `keyed_provider_uses_offline_catalog_without_a_key`.
    - `keyed_provider_resolves_the_ref_with_the_request`: a slot records `request.principal`.
    - `max_catalog_bytes_bounds_discovery` for commandcode, hyper, opencode-go, ollama-cloud: an oversize `/models` fails discovery and the offline list answers.
    - `one_failing_api_show_keeps_the_other_models`.
    - Package conformance and provider conformance pass for every migrated package.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a provider-kit export; catalog failure behavior; `maxCatalogBytes` now honored
    - Docs pages to create/edit:
      - `docs/provider-kit.md`: `registerKeyedProvider`
      - `docs/packages.md`: a failed `models()` is retried after 60 s
      - migrated package READMEs: the offline fallback and `transport.maxCatalogBytes`
      - `CHANGELOG.md`, `packages/providers/CHANGELOG.md`: `## [Unreleased]`, Fixed and Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-13):
    - What changed (kernel): `catalogOf` (`src/packages/provider-registry.ts`) caches a fulfilled `models()` only. A rejection answers `[]` for that call, deletes its memo entry and stores `retryAfter = now + CATALOG_RETRY_MS` (60 s, exported from the module, not from the package surface). A provider without `models()` is answered `[]` without a memo. `createProviderRegistry` gains a third `now` argument (default `Date.now`) as the test clock. The loader call is unchanged.
    - What changed (provider-kit, `src/provider-kit/provider-package.ts`): `keyedCatalog(spec)` is the one fallback rule. It answers `configured`, else `list()`, else `offline` re-stamped with `id`; without `offline` a failed `list` rethrows, so the kernel memo retries. `registerKeyedProvider(prism, spec)` reads `prism.config.apiKey ?? spec.ref`, builds a `refSource` with `(target, request) => prism.credentials.resolve(target, request)`, records the missing-key note, calls `create({ apiKey, baseUrl, transport })`, and registers `{ ...provider, auth?, models: () => keyedCatalog(...) }`, with `list` receiving `{ provider, apiKey, baseUrl, maxBodyBytes: transport.maxCatalogBytes, fetch }`. Discovery calls the source without a request (`models()` has none). A missing key makes `apiKey()` throw `CredentialUnavailableError` inside `list`, so "no key" and "list throws" are one fallback path, and no request is sent without a key.
    - Spec deviations, all additive: `missingKeyNote?: (ref) => { level, message }` (litellm notes `info`: a proxy without a master key is anonymous); `auth?: (ref) => AuthMethod[]` (the configured ref is only known in setup); `fetch?` is passed through to `list`. Config is typed by `KeyedProviderConfig` (`apiKey`, `baseUrl`, `transport`, `models`). litellm's `create`/`list` close over its own defaulted, asserted `baseUrl` (no kit knob). liquid's hosted provider uses the kit with `offline: liquidModels` and no `list`; `liquid-local` keeps its optional-ref registration.
    - Packages: `commandcode`, `hyper`, `opencode-go`, `ollama-cloud`, `liquid`, `openrouter`, `litellm` migrated; each keeps its name, schema and exports. `kilo` keeps its setup; its `models()` is `keyedCatalog({ id, configured, offline: kiloModels, list })`. `list{CommandCode,Hyper,OpenCodeGo,OllamaCloud}Models` gain `maxBodyBytes`. **Default deviation:** those four read through the transport's 64 KiB default today, so `maxBodyBytes` unset keeps 64 KiB (no 4 MiB constant like kilo/litellm/openrouter): adding one would widen a bound without a host asking. ollama-cloud's bound applies to `/api/tags`; `/api/show` bodies keep the default. A failing `/api/show` (not an abort) keeps the model mapped from the tags entry.
    - Tests: `src/__tests__/provider-registry-catalog.test.ts` (new file, since the memo is the internal registry): `rejected_catalog_is_not_cached` and `rejected_catalog_is_not_retried_within_the_window` both fail with the old `.catch(() => [])` memo (checked by reverting the delete). `provider-package.test.ts`: `keyed_provider_falls_back_to_offline_catalog_on_discovery_failure` (also pins `maxBodyBytes` and re-stamping), `keyed_provider_uses_offline_catalog_without_a_key` (warn note), `keyed_provider_resolves_the_ref_with_the_request` (slot sees the request object; `auth(ref)` gets the configured ref), `keyed_catalog_prefers_configured_then_live_and_rethrows_without_offline`. `max_catalog_bytes_bounds_discovery` in commandcode/hyper/ollama-cloud `package.test.ts` and `opencode-go.test.ts` (opencode-go has no `package.test.ts`): a 4 KiB body with `maxCatalogBytes: 64` answers the offline list; before, it parsed under 64 KiB and answered `[]`. `one_failing_api_show_keeps_the_other_models` in `ollama-cloud.test.ts`. The export inventories in `provider-kit.test.ts` and `public-export-contract.test.ts` gain `keyedCatalog` and `registerKeyedProvider`.
    - Checks: `packages/providers` + `provider-package` + `provider-registry-catalog` + `provider-kit` + `public-export-contract`: 445 pass, 0 fail (package and provider conformance included). `docs.test.ts` 71 pass. `scripts/host-builder-index.test.mjs` 7 pass, index fresh after regen (regenerate after the docs edits: they change `api.json`). `bun run typecheck` clean; biome clean on the 21 touched files. `bun test src` (which also matches `packages/`): 8390 pass, 5 fail. None are from this task: `host_libraries_import_only_allowlisted_kernel_names` (`mcp-server/src/serve.ts` imports `SessionNotFoundError`) and the network-free guard (`tools/openapi/.../credentials-caller.test.ts`) come from other plans' uncommitted work; the three browser-package failures pass when run alone (load).
    - Baseline diff, additive only: `arnilo__prism.txt` adds `./provider-kit` `KeyedCatalogSpec`, `KeyedProviderConfig`, `KeyedProviderListOptions`, `RegisterKeyedProviderSpec`, `keyedCatalog`, `registerKeyedProvider`. `arnilo__prism-ai.txt` adds `readonly maxBodyBytes?: number` to `ListCommandCodeModelsOptions`, `ListOllamaCloudModelsOptions`, `ListOpenCodeGoModelsOptions` (hyper's options type is not exported). No removals, no retired names, no sweep. The kernel budget reds are the pre-existing ones (Task 3); this task adds about 130 source lines to them.
    - Docs: `docs/provider-kit.md` (section "4. Catalog" rewritten around `registerKeyedProvider`/`keyedCatalog`; the complete package example uses the kit; inventory row), `docs/packages.md` (a rejected `models()` is retried after 60 s), READMEs of commandcode/hyper/opencode-go/kilo (`models` row, `maxCatalogBytes` in the `transport` row), ollama-cloud (Discovery), openrouter ("Cost, security, and failure behavior"), litellm (no offline catalog), `CHANGELOG.md` (Added + Behavior-changing), `packages/providers/CHANGELOG.md` (Fixed + Changed).
    - Later tasks: Task 19 can adopt `registerKeyedProvider` for anthropic as written. Its "no key → offline" now comes from the throwing source, so no pre-check is needed. Task 7: the ollama-cloud catalog error mapper moved a few lines (`requestJson` in `models.ts`, now about `:390`). Plan 254 (P9): the kit already passes the request on every `generate` resolve.
- [x] Task 7: One HTTP error mapper with a hints table
  - Task 1 amendment (2026-12-13): Five mappers are public `@arnilo/prism-ai` exports (`arnilo__prism-ai.txt:58` commandCodeHttpError, `:125` kiloHttpError, `:191` litellmHttpError, `:226` ollamaCloudHttpError, `:320` mapOpenRouterHttpError): each keeps its exported name as a `const` built by `providerHttpErrorMapper` — no removal, no retired-name sweep. hyper's (`hyper/src/provider.ts:85`) is internal. Current lines: openrouter `:61`, commandcode `:94`, litellm `:64`, ollama native `:284`, kilo `:126`.
  - Acceptance Criteria:
    - Functional:
      - `retry-http.ts` gains `providerHttpErrorMapper({ name, hints })`, returning a `mapHttpError(response, bodyText, secrets)` that prepends the hint for the status (a string, or a function of the body for the body-dependent cases), passes `parseRetryAfterMs(response.headers)`, and calls `providerHttpError`.
      - The packages whose mapper only adds hints use it: openrouter (`openrouter/src/provider.ts:60-74`), commandcode (`:104`), hyper (`:98`), litellm (`:82`), and ollama-cloud native and catalog errors (`native.ts:286`, `models.ts:389`), as the review confirms in (a). Kilo uses it too: the 402 link redaction is the factory's `body` rewrite and the 413 override its `decide` (amended at execution: no second mapper). hyper's `errorCode` and its retried-status-only `Retry-After` are `decide` too.
      - Error messages are byte-identical to today's for every status each package's tests cover.
    - Performance: n/a.
    - Code Quality: Six near-identical functions become one table each.
    - Security: Every body still passes `redactSecrets` in `providerHttpError`, the one place.
  - Approach:
    - Documentation Reviewed:
      - `src/provider-kit/retry-http.ts:1-60`; the six mappers above
    - Options Considered:
      - A `hints` field on `RoutedProviderOptions` — rejected: ollama-cloud's native wire and catalog do not go through `createRoutedProvider`.
    - Chosen Approach:
      - A mapper factory in `retry-http.ts`.
    - API Notes and Examples:
      ```ts
      mapHttpError: providerHttpErrorMapper({ name: "OpenRouter", hints: { 401: "Check the OPENROUTER_API_KEY ref and API key permissions. ", 429: (body) => (/daily|per.day/i.test(body) ? "Daily quota exhausted. " : "") } })
      ```
    - Files to Create/Edit:
      - `src/provider-kit/retry-http.ts`, `src/provider-kit/index.ts`
      - the six package `provider.ts`/`native.ts`/`models.ts` files above; `packages/providers/kilo/src/provider.ts`
      - `src/__tests__/retry-http.test.ts`: new cases; existing package error tests stay green unchanged
      - `packages/providers/{commandcode,hyper,kilo,litellm,ollama-cloud,openrouter}/src/__tests__/http-errors.test.ts`: the `package_error_messages_unchanged` golden tables
      - `scripts/compat-baseline/arnilo__prism.txt` (additive); `scripts/compat-baseline/arnilo__prism-ai.txt` (a removed exported mapper such as `mapOpenRouterHttpError`, if any, is a removal attributed to this task, with `bun scripts/retired-names.mjs --generate`)
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `docs/provider-kit.md`, `CHANGELOG.md`
    - References:
      - providers area "Simplification" (six `mapHttpError`); REPORT §6.1 `registerKeyedProvider` row ("six near-identical `mapHttpError`")
  - Test Cases to Write:
    - `mapper_prepends_status_hint_and_retry_after`.
    - `mapper_body_dependent_hint`.
    - `package_error_messages_unchanged`: one table-driven case per package and status, compared with the strings today's tests pin.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a provider-kit export; possibly removed package exports
    - Docs pages to create/edit:
      - `docs/provider-kit.md`: `providerHttpErrorMapper`
      - `CHANGELOG.md`: `## [Unreleased]`, Changed (and Removed, if a package export goes)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-13):
    - What changed (provider-kit, `src/provider-kit/retry-http.ts`): `providerHttpErrorMapper({ name, hints?, body?, decide? })` returns a `ProviderHttpErrorMapping` (`(response, bodyText, secrets) => Error`). `hints` maps a status to a string or a function of the raw body; `default` answers statuses without an entry. The hint is chosen from the raw body, then `body(bodyText, status)` rewrites the body, then `providerHttpError` gets `{ status, code: status, retryAfterMs: parseRetryAfterMs(headers), ...decide(response, bodyText) }` and `hint + body`. Spec deviations, additive: `default` (OpenRouter's data-policy hint applies to any status, typically a 404), `body` (litellm fingerprint masking + overflow phrase, kilo billing link) and `decide` (kilo 413 `permanent`, hyper `errorCode` and no `Retry-After` on a non-retried status). With them kilo uses the factory too, so there is no second mapper.
    - Packages: openrouter, commandcode, litellm, ollama-cloud native, kilo, hyper (internal), and the ollama-cloud catalog (`requestJson` in `models.ts`, which dropped its redundant pre-`redactSecrets`; `providerHttpError` redacts with the same secrets). **Deviation from the Task 1 amendment:** the five public mappers stay `export function` declarations that call a module-level table (`OPENROUTER_HTTP_ERROR`, …). As `const`s, the compat gate reported a shape change (`function …` → `const …: ProviderHttpErrorMapping`) needing `--allow-break`; as functions the `@arnilo/prism-ai` baseline is unchanged.
    - Byte-identity proof: before the edit a scratch script captured message, `code`, `failureClass`, `retryAfterMs` for 18 status/body/Retry-After cases × 7 mappers (hyper through `generate`, the catalog through `listOllamaCloudModels`); the same capture after the edit was identical (`cmp`). Those 126 rows are the `package_error_messages_unchanged` tables (one `http-errors.test.ts` per package; ollama-cloud has native and catalog cases).
    - Tests: `retry-http.test.ts` gains `mapper_prepends_status_hint_and_retry_after` (status hint, `default`, Retry-After, redaction, bare mapper) and `mapper_body_dependent_hint` (body hint, `body` rewrite after the hint reads the raw body, `decide` errorCode/failureClass and dropping the header's retry-after). Export inventories in `provider-kit.test.ts` and `public-export-contract.test.ts` gain `providerHttpErrorMapper`.
    - Checks: `packages/providers` + `retry-http` + `provider-kit` + `public-export-contract` + `docs.test.ts` + `scripts/host-builder-index.test.mjs`: 532 pass, 0 fail (52 live tests skipped). `bun run typecheck` clean; biome clean on touched files. `host-builder-index --check` fresh after regen. `scripts/host-builder-evals/run.test.mjs` `host_builder_eval_criteria_preregistered` is red because `api.json` moved the lock's index hashes: expected, the lock is re-registered at release (as in earlier tasks).
    - Baseline diff, additive only: `arnilo__prism.txt` adds `./provider-kit` `ProviderHttpErrorMapperSpec`, `ProviderHttpErrorMapping`, `ProviderHttpHint`, `ProviderHttpHints`, `providerHttpErrorMapper`. `arnilo__prism-ai.txt` unchanged. No removals, no retired names, no sweep. Kernel budget reds are the pre-existing ones (Task 3); this task adds about 45 kernel source lines.
    - Docs: `docs/provider-kit.md` (a `providerHttpErrorMapper` paragraph and example after the retry-after paragraph; inventory Retry row), `CHANGELOG.md` (Added + Changed), `packages/providers/CHANGELOG.md` (Changed). `packages/hosts/host-builder/data/` regenerated.
    - Later tasks: no later task in this plan touches the mappers. Task 19 (anthropic/bedrock, owner-gated) and openai-codex's `openAICodexHttpError` were not touched (first-party exclusion) and can adopt the factory there.

- [x] Task 8: Chat calls without `index` stay separate; Ollama native ids do not repeat within a response
  - Task 1 amendment (2026-12-13): The Chat accumulator is at `openai-chat.ts:530-545` (tool-call delta handling) and `:583` (completion).
  - Acceptance Criteria:
    - Functional:
      - In `openAIChatEvents` (`src/provider-kit/codecs/openai-chat.ts:523-536`), a delta that brings a non-empty `id` different from the `id` already held for its index closes that call and starts a new accumulator. The new accumulator takes the next free index (one past the highest index seen), and the `tool_call_delta` event carries that index, so plan 243's per-index id assignment sees two calls.
      - A delta with no `id` keeps appending to the current accumulator of its index, as today.
      - Ollama native (`packages/providers/ollama-cloud/src/native.ts:195-196`, `:256`): a call without `id` gets `call_<n>`, where `n` counts every call in the response, not the position within one frame.
      - After plan 243 Task 2 the kernel assigns a session-unique id anyway; this task removes the repeated ids at their source so the kernel keeps the package's id and sets no `providerId` for them.
      - Scenario (probe `providers/codecs.ts`): a Chat stream sends two whole calls, `call_a` and `call_b`, each with arguments and no `index`. Today they merge into one call `call_b` whose arguments are the two JSON objects concatenated, reported with `argumentsError`. After the fix there are two calls with their own arguments.
      - Scenario (Ollama, read): today, when the wire sends no `id`, each call arriving in its own frame is `call_0_1` (the fallback was `call_<position in frame>_1`). After the fix they are `call_0`, `call_1`, ….
    - Performance: n/a.
    - Code Quality: The fix sits in the accumulator; Task 16 may move it into the shared accumulator and must keep these tests.
    - Security: n/a beyond plan 243 — distinct calls are no longer fused into one call with combined arguments.
  - Approach:
    - Documentation Reviewed:
      - `src/provider-kit/codecs/openai-chat.ts:449-577`; `packages/providers/ollama-cloud/src/native.ts:180-262`
      - plan 243 Task 2 (assigner keyed by delta index; Ollama wire sends no id)
    - Options Considered:
      - Leave both to plan 243 — rejected for P12: the merge happens before ingestion, so the kernel sees one call; for P13 it works but every Ollama call would carry a kernel-minted id and a `providerId` the wire never uses.
    - Chosen Approach:
      - Split on a new id at the codec; count per response in the Ollama package.
    - API Notes and Examples:
      ```ts
      // deltas: {id:"call_a", function:{arguments:"{\"x\":1}"}}, {id:"call_b", function:{arguments:"{\"y\":2}"}}  (no index)
      // → tool_call call_a {x:1}, tool_call call_b {y:2}
      ```
    - Files to Create/Edit:
      - `src/provider-kit/codecs/openai-chat.ts`
      - `packages/providers/ollama-cloud/src/native.ts`
      - `src/__tests__/openai-chat-codec.test.ts`, `packages/providers/ollama-cloud/src/__tests__/ollama-cloud.test.ts`: new cases
      - `CHANGELOG.md`, `packages/providers/CHANGELOG.md`
    - References:
      - providers P12; providers P13 (collision of kernel keys fixed by plan 243 Task 2; this removes the repeat at the source); probe `providers/codecs.ts`
  - Test Cases to Write:
    - `chat_calls_without_index_are_not_merged` (probe first): fails with today's accumulator.
    - `chat_id_less_continuation_appends_to_its_call`.
    - `chat_split_call_gets_a_new_delta_index`.
    - `ollama_calls_without_id_are_numbered_per_response`: two frames with one call each give `call_0` and `call_1`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — tool-call parsing
    - Docs pages to create/edit:
      - `CHANGELOG.md`, `packages/providers/CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-13):
    - What changed (Chat, `src/provider-kit/codecs/openai-chat.ts`, `openAIChatEvents`): a `wireToIndex` map (wire index → accumulator index) and a `nextIndex` (one past the highest accumulator index used). A delta whose non-empty `id` differs from the id its index holds moves to `nextIndex`, and its wire index then points there, so the id-less continuations that follow append to the new call. The `tool_call_delta` event carries the accumulator index. An unseen wire index whose number a split call already took also goes to `nextIndex` (so `index: 1` arriving after a split at 0 does not join the split call). Deviation: `current.id = tool.id || current.id` (was `??`), so an empty `id` no longer blanks a held id. A delta that repeats the held id is a continuation.
    - Ollama (`packages/providers/ollama-cloud/src/native.ts`): `callCount` counts every call in the response; the fallback id is `call_<n>` (was `call_<position in frame>_1`, which was `call_0_1` for every one-call frame). `call.id || …` treats an empty wire id as missing.
    - Tests (probe first): the three Chat cases fail on the HEAD codec (checked by swapping the HEAD file in, then restoring it) and pass after the change. `chat_calls_without_index_are_not_merged`, `chat_id_less_continuation_appends_to_its_call` (with a repeated held id), `chat_split_call_gets_a_new_delta_index` (delta indexes `0, 1, 1, 2` with a later wire `index: 1`) in `src/__tests__/openai-chat-codec.test.ts`; `ollama_calls_without_id_are_numbered_per_response` in `ollama-cloud.test.ts`. `src/__tests__/tool-call-ids.test.ts` keeps its scripted `call_0_1` pair: it tests the kernel's minting of repeated ids, not this package.
    - Checks: `packages/providers` + `src/__tests__/provider*` + `openai*` + `routed-provider` + `tool-call-ids`: 670 pass, 0 fail (52 live skipped). `bun run typecheck` clean. biome clean on the four touched files (after `--write` formatting the tests). `docs.test.ts` passes. `host-builder-index --check` is fresh. `host_builder_index_is_fresh` hit the 5 s test timeout when run alongside `docs.test.ts`: load only, since the same check passes on its own.
    - No export, baseline or `api.json` change; no retired names. Docs: `CHANGELOG.md` and `packages/providers/CHANGELOG.md` Fixed. No docs page describes the accumulator or the Ollama fallback id.
    - Later tasks: Task 16 moves the split rule into the shared accumulator (its text already says so): carry `wireToIndex`/`nextIndex` and keep the three Chat tests unchanged.

- [x] Task 9: Responses tool results keep their images; Chat usage keeps reasoning tokens
  - Task 1 amendment (2026-12-13): Responses never resolves media: user images go out as `part.url ?? data:` URLs (`openai-responses.ts:320-330`), and `OMITTED_TOOL_RESULT_IMAGE_NOTE` is already exported (`openai-primitives.ts:50`). Mirror Chat's `toolResultImages` (`openai-chat.ts:342-350`) and note rule (`:367-371`) in `toInputItems` (`openai-responses.ts:262-291`) with `input_image` items; no `resolveProviderMediaMessages`, no new export, no baseline change. The Security line is corrected: `budgetProviderMedia` does not run on the Chat/Responses wires today (gap → Further Actions). `mapOpenAIChatUsage` is at `openai-primitives.ts:76-92`.
  - Acceptance Criteria:
    - Functional:
      - `toInputItems` (`src/provider-kit/codecs/openai-responses.ts:262-285`): a tool message with images sends `function_call_output.output` as an array: one `input_text` with today's text, then one `input_image` per image (`part.url`, else a `data:` URL built from `part.data`, as for user images), when the model takes image input under the codec's `imageInput` rule; otherwise it appends the same omitted-image note the Messages codec uses (`OMITTED_TOOL_RESULT_IMAGE_NOTE`). A tool message without images serializes exactly as today (string `output`).
      - No media resolution on the Responses wire (Task 1 amendment): tool-result images go out exactly as user images do.
      - `mapOpenAIChatUsage` (`src/provider-kit/openai-primitives.ts:76-92`) reads `completion_tokens_details.reasoning_tokens` and sets `metadata.reasoningTokens` when it is a positive number, as the Responses usage mapper does (`openai-responses.ts:577-587`).
      - Scenario (probe `providers/codecs.ts` case E): a `browser_screenshot` result with one image replayed on a Responses route. Today the model receives only the text, with no note that an image existed. After the fix it receives the image, or the note on a text-only model.
    - Performance: n/a — no media resolution; URLs and data pass through as for user images.
    - Code Quality: The omitted-image note is the one exported constant `OMITTED_TOOL_RESULT_IMAGE_NOTE` (`openai-primitives.ts:50`), shared by the Chat, Responses and Messages codecs.
    - Security: Same exposure as user images on this wire: no item/byte budget runs on Chat/Responses today (Task 1 amendment; gap in Further Actions).
  - Approach:
    - Documentation Reviewed:
      - `src/provider-kit/codecs/openai-responses.ts:262-310`, `:570-590`; `src/provider-kit/codecs/anthropic-messages.ts:345-376`; `src/provider-kit/openai-primitives.ts:70-100`
      - OpenAI API reference (Context7 `/websites/developers_openai_api_reference`, fetched 2026-12-05): `FunctionCallOutput.output` is "string or array of ResponseInputText or ResponseInputImage or ResponseInputFile"
    - Options Considered:
      - Always send a note and never the image — rejected: the API accepts images in function outputs, and screenshot tools are the common case.
      - A codec option to opt in — rejected: the capability rule the codec already applies to user images decides it; the review checks each Responses route (openai-codex, kilo, opencode-go, bedrock) and records any that rejects the array form, which then gets `toolResultImages: "note"` in its route options.
    - Chosen Approach:
      - Array output when the model takes images, a note otherwise.
    - API Notes and Examples:
      ```json
      { "type": "function_call_output", "call_id": "call_1", "output": [ { "type": "input_text", "text": "saved" }, { "type": "input_image", "image_url": "data:image/png;base64,…" } ] }
      ```
    - Files to Create/Edit:
      - `src/provider-kit/codecs/openai-responses.ts`, `src/provider-kit/openai-primitives.ts` (the note constant was already exported there; `anthropic-messages.ts` untouched)
      - `src/__tests__/openai-responses-codec.test.ts`, `src/__tests__/openai-chat-codec.test.ts`: new cases (these files carry uncommitted Bedrock work today; rebase on what has landed)
      - no compat baseline change (no new export)
      - `docs/provider-kit.md` (Responses tool results; usage metadata), `CHANGELOG.md`
    - References:
      - providers P14 (Responses tool-result images; `reasoning_tokens`); probe `providers/codecs.ts` case E
  - Test Cases to Write:
    - `responses_tool_result_image_is_sent_as_input_image` (probe first): fails while images are dropped.
    - `responses_tool_result_image_on_text_model_gets_a_note`.
    - `responses_tool_result_without_image_is_unchanged`: golden bytes.
    - `chat_usage_carries_reasoning_tokens`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — Responses request body; usage metadata
    - Docs pages to create/edit:
      - `docs/provider-kit.md`: tool-result images on the Responses wire; `metadata.reasoningTokens` on Chat
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-13):
    - What changed: `toInputItems` (`src/provider-kit/codecs/openai-responses.ts`, tool branch) keeps today's string `output` when the tool message has no image. With images and image input (the codec's `imageInput` rule: `"always"` or the model declares `input: ["image"]`) it sends `output` as `[{ type: "input_text", text }, { type: "input_image", image_url }…]`, with `image_url` = `part.url ?? data:` URL, as user images. On a text-only model it appends `OMITTED_TOOL_RESULT_IMAGE_NOTE` to the text (the note alone when the text is empty), matching Chat's rule. `mapOpenAIChatUsage` (`openai-primitives.ts`) reads `completion_tokens_details.reasoning_tokens` and sets `metadata.reasoningTokens` when positive; `OpenAIWireUsage` gains the field.
    - Tests (probe first): `responses_tool_result_image_is_sent_as_input_image`, `responses_tool_result_image_on_text_model_gets_a_note` (`src/__tests__/openai-responses-codec.test.ts`) and `chat_usage_carries_reasoning_tokens` (`openai-chat-codec.test.ts`) failed before the change and pass after; `responses_tool_result_without_image_is_unchanged` pins the string bytes and passed both ways. Probe case E (run alone in the scratchpad, because the probe script's case C now throws on a later Messages change) prints the `input_image` list, and on a text-only model the note.
    - Route review: no Responses route (`openai-codex`, `kilo`, `opencode-go`, `bedrock`, `commandcode`) rewrites `function_call_output`; bedrock only prepends items to `input`. Package suites: bedrock 27, commandcode 31, kilo 54, openai-codex 50, opencode-go 29 pass, 0 fail. Live acceptance of the list form per vendor is not verified (no live run); no route was given a note-only option. `providerConformance`'s recorded-request decoder (`conformance.ts:325`) passes a list `output` through as the result value; no recording carries tool-result images.
    - Checks: the two codec files 42 pass. `src/__tests__` 6,285 pass / 7 fail on the first run and 6 fail on the re-run. None of the failures are in provider code. `host_libraries_import_only_allowlisted_kernel_names` (mcp-server `SessionNotFoundError`) and `network-free guard` (openapi `credentials-caller.test.ts`) come from other uncommitted work. 3 browser-package tests fail, and the field-policy microbenchmark fails under load. `bun run typecheck` clean, biome clean on the four touched files, `docs.test.ts` 71 pass, `host-builder-index --check` fresh.
    - No export, baseline or `api.json` change; no retired names. Docs: `docs/provider-kit.md` (Responses tool-result images beside Chat's; `mapOpenAIChatUsage` reasoning tokens in the Usage row) and `CHANGELOG.md` Fixed.
    - Later tasks: none changed. The Chat/Responses media-budget gap stays in Further Actions (recorded by Task 1).

- [x] Task 10: Media blocks are resolved once per session
  - Task 1 amendment (2026-12-13): Identity keying confirmed (Task 1 (e)): within a run and across runs while the snapshot cache holds; a store re-read makes new objects; no hash fallback. `anthropicMessagesBody` is a free function shared by `generate` and `encode()` (`routed-provider.ts:132`): the cache is owned by the `createRoutedProvider` instance (and by the System One and Ollama native provider instances) and reaches the codec through a hook field. Chat/Responses forward URLs and are not touched.
  - Acceptance Criteria:
    - Functional:
      - A per-provider-instance media cache in `src/provider-kit/media.ts` built on `createBoundedUploadCache` (its first caller): `resolveProviderMediaMessages` gains an optional `cache` option; with it, a data block's resolution is kept in a `WeakMap` keyed by the block object (hit only when the session hands the same object, Task 1 (e)), and a URL block's resolution is kept under `providerUploadCacheKey({ sessionId }, "url:" + url)` with the default 32-entry bound.
      - A URL block is fetched once per session: later requests reuse the first fetch's bytes, so a remote image that changes or disappears no longer changes the cached prefix or fails the session.
      - URL fetches that miss the cache run with a parallelism of 4; data blocks are decoded inline. The aggregate byte and item bounds are checked over the whole set as today, and plan 245 Task 4's `budgetProviderMedia` runs first.
      - The Messages codec (`anthropic-messages.ts:136`), the Ollama native body (`native.ts:54`) and the System One provider (`systemone-provider.ts:78`) pass a cache owned by their provider instance and the request's `sessionId`. Without `sessionId`, URL entries are not cached (one request's scope).
      - If the review finds the session never hands the same block object twice, the data-block cache keys by a SHA-256 of the base64 text computed once per object in a `WeakMap`, and the note says which.
      - Scenario (read): a 40-turn session with 20 screenshots in its history. Today every request decodes and re-encodes all 20 base64 blocks serially, and every URL image is fetched again on each turn and each retry. After the fix each block is resolved once.
    - Performance: Per-request media work drops from O(media in history) to O(new media). The cache is bounded at 32 URL entries per provider instance; data entries live only as long as their block objects.
    - Code Quality: No new cache type: the existing bounded cache gets its first caller. If the review finds `createBoundedUploadCache` still has no use after this task, it is deleted instead, with its baseline entry and a sweep.
    - Security: URL entries are scoped by session id, so one session never reads another's fetched bytes. The SSRF guard runs on the first fetch exactly as today.
  - Approach:
    - Documentation Reviewed:
      - `src/content.ts:228-260`; `src/provider-kit/media.ts:1-115`; `anthropic-messages.ts:130-140`; `ollama-cloud/src/native.ts:50-60`; `systemone-provider.ts:70-80`
      - plan 245 Task 4 (`budgetProviderMedia`)
    - Options Considered:
      - Cache by content hash for every block — rejected as the default: hashing a large base64 block costs nearly what decoding does; identity first, hash only if identity never hits.
      - Cache in the kernel session — rejected: media resolution belongs to the provider-kit codecs; the kernel would need to know each wire's resolution.
    - Chosen Approach:
      - Identity cache for data, session-scoped bounded cache for URLs, bounded parallel fetch.
    - API Notes and Examples:
      ```ts
      const media = await resolveProviderMediaMessages(messages, request.model, { signal: request.signal, cache: this.mediaCache, scope: { sessionId: request.options?.sessionId } });
      ```
    - Files to Create/Edit:
      - `src/provider-kit/media.ts`, `src/content.ts` (parallel URL fetch inside `resolveMediaContentBlocks`, so every caller gets it)
      - `src/provider-kit/codecs/anthropic-messages.ts`, `src/provider-kit/routed-provider.ts`, `src/provider-kit/systemone-provider.ts`, `packages/providers/ollama-cloud/src/native.ts`, `packages/providers/ollama-cloud/src/provider.ts`
      - `scripts/limits-inventory.json` (the cache bound's config text)
      - `src/__tests__/provider-media.test.ts`: new cases
      - `scripts/compat-baseline/arnilo__prism.txt`: additive option fields
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `docs/provider-kit.md`, `docs/limits.md` (the media cache bound), `docs/performance.md`, `CHANGELOG.md`
    - References:
      - providers C1
  - Test Cases to Write:
    - `data_block_is_decoded_once_across_requests`: a counting decoder sees one decode for two requests. Fails without the cache.
    - `url_block_is_fetched_once_per_session`: a counting fetch.
    - `changed_remote_image_keeps_the_first_bytes`: the second fetch would return other bytes; the body is unchanged.
    - `url_cache_is_scoped_by_session`.
    - `url_fetches_run_with_parallelism_4`.
    - `aggregate_bounds_still_apply`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — new option fields; URL images are pinned per session
    - Docs pages to create/edit:
      - `docs/provider-kit.md`: the media cache and the URL pinning rule
      - `docs/limits.md`: the 32-entry bound
      - `docs/performance.md`: per-request media cost
      - `CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-13):
    - What changed (kernel): `src/provider-kit/media.ts` adds `ProviderMediaCache` (`{ data: WeakMap<MediaContentBlock, ResolvedMediaContent>; urls: BoundedUploadCache<ResolvedMediaContent> }`), `createProviderMediaCache(maxUrlEntries = 32)` (the first caller of `createBoundedUploadCache`, so it stays) and `ResolveProviderMediaOptions` (`ResolveMediaContentOptions` + `cache?` + `scope?`). With a cache, `resolveProviderMediaMessages` looks up each distinct block. A data-only block is looked up by identity. A URL-only block is looked up under `providerUploadCacheKey({ tenantId, sessionId }, "url:" + url)`, and only when `scope.sessionId` is set. Resource blocks and blocks with more than one source are never cached. It resolves only the misses through `resolveMediaContentBlocks` and stores them. It then checks the request-wide bounds over the whole set: `assertMediaBlocksWithinBounds` (count, inline bytes) before, the resolved-bytes total after, and `maxItemBytes` again on each hit. Identity keying, no hash fallback (Task 1 (e)).
    - Parallelism lives in `resolveMediaContentBlocks` (`src/content.ts`), so every caller gets it. Data and resource blocks resolve inline, in order. URL-only blocks are then fetched by 4 workers (`MEDIA_URL_FETCH_CONCURRENCY`, module-private) on an `AbortSignal.any([caller, internal])` signal. The running byte check runs as each item lands, and the first failure aborts the rest.
    - Wiring: `AnthropicMessagesRouteHooks.mediaCache`. `createRoutedProvider` creates one cache per instance and passes it to `anthropicMessagesBody` from both `generate` and `encode()`. `createSystemOneDecisionProvider` owns one. `ollamaCloudNativeBody(request, { mediaCache })` and `ollamaCloudNativeEvents(…, { mediaCache })` take one, and `createOllamaCloudProvider` creates it for the native route (its compat and decision providers own theirs). Each passes `scope: { sessionId: request.options?.sessionId }`. Chat/Responses untouched.
    - Finding: `applyCacheControl` copies the one block that carries a `cache_control` marker, so a media block at a breakpoint is a new object and resolves again. That is at most `maxBreakpoints` blocks per request, and only while the marker sits on a media block. Documented in `docs/provider-kit.md`; not worth a second key.
    - Tests (`src/__tests__/provider-media.test.ts`, 8 new): `data_block_is_decoded_once_across_requests` (the same `bytes` object comes back; without a cache it is a new one), `url_block_is_fetched_once_per_session` (new block objects, same URL → one fetch), `changed_remote_image_keeps_the_first_bytes`, `url_cache_is_scoped_by_session` (s1/s2 fetch separately; no session → every request fetches), `url_fetches_run_with_parallelism_4` (7 URLs + 1 data block: peak 4 in flight, results stay attached to their blocks), `a failed URL fetch aborts the fetches still in flight`, `aggregate_bounds_still_apply` (all-hit set still fails `request_too_large`/`too_many_items`; a cached URL item fails a lower `maxItemBytes`), and `the Messages codec resolves through the route's media cache`. 12 pass. The parallelism test fails on the serial loop (peak 1), and the data/URL tests fail without the cache.
    - Checks: plan suite list + `content.test.ts` 336 pass / 0 fail. `packages/providers` 386 pass / 0 fail (52 live skips). `host-builder` 82 pass. `bun run typecheck` clean, biome clean on the 8 touched files, `docs.test.ts` + `limits-inventory.test.mjs` + `retired-names.test.mjs` pass, `host-builder-index --check` fresh.
    - Release gate: compat rows pass. The kernel `budgets.json` rows (packedBytes, unpackedBytes, fileCount, rootExports, sourceLines) are red, as they already were before this task. The gap comes from earlier uncommitted work: rootExports is +97, and this task adds no root export. No plan 257 task has rebaselined them yet. Left for the whole-plan verification.
    - Baseline diff (`arnilo__prism.txt`, this task's rows; `--update-baseline` also swept rows from other uncommitted plans): `+ ./provider-kit ProviderMediaCache`, `+ ./provider-kit ResolveProviderMediaOptions`, `+ ./provider-kit createProviderMediaCache`, `~ ./provider-kit AnthropicMessagesRouteHooks` (+ `mediaCache?`), `~ ./provider-kit resolveProviderMediaMessages` (options type `ResolveProviderMediaOptions`). `arnilo__prism-ai.txt`: `~ ./ollama-cloud ollamaCloudNativeBody` (+ `bodyOptions?`), `~ ./ollama-cloud ollamaCloudNativeEvents` (+ `mediaCache?`). All additive; no removals. `api.json` regenerated.
    - Prerequisite (noted): `scripts/limits-inventory.test.mjs` was red on `CATALOG_RETRY_MS` (Task 6 added the constant but no inventory row). I added it as `format` ("not a limit: the wait before a failed models() catalog is asked again"). `docs/limits.md` re-emitted. The `DEFAULT_PROVIDER_UPLOAD_CACHE_ENTRIES` row's config now names `createProviderMediaCache(maxUrlEntries)`.
    - No retired names. Docs: `docs/provider-kit.md` (Media cache paragraph after Media budget; export table), `docs/limits.md` (generated row), `docs/performance.md` (new section), `CHANGELOG.md` `### Performance` (behavior-changing: URL images are pinned per session). Changelog section: Performance, not Changed, because the entry is mainly a cost fix.
    - Later tasks: none changed.

- [x] Task 11: Ollama structured output and line bounds keep a running byte count
  - Acceptance Criteria:
    - Functional:
      - `native.ts:188-192` adds each delta's byte length to a running total instead of encoding the whole accumulated `structuredText` per delta; the overflow check and error are unchanged.
      - `readNdjsonLines` tracks the buffer's byte length as it appends and slices, and `assertLineBound` (`native.ts:339-343`) is called with a byte count, not re-encoding the buffer per chunk.
    - Performance: Per-delta cost goes from O(accumulated text) to O(delta).
    - Code Quality: No behavior change; errors keep their text.
    - Security: The bounds (`DEFAULT_MAX_BUFFER_BYTES`, `OLLAMA_CLOUD_MAX_LINE_BYTES`) fire at the same byte counts; a test pins the boundary with multibyte text.
  - Approach:
    - Documentation Reviewed:
      - `packages/providers/ollama-cloud/src/native.ts:180-200`, `:300-343`
    - Options Considered:
      - Leave it — rejected: a long structured answer is quadratic in its length.
    - Chosen Approach:
      - Running counts.
    - API Notes and Examples:
      ```ts
      structuredBytes += encoder.encode(message.content).byteLength;
      ```
    - Files to Create/Edit:
      - `packages/providers/ollama-cloud/src/native.ts`
      - `packages/providers/ollama-cloud/src/__tests__/ollama-cloud.test.ts`: new cases
      - `packages/providers/CHANGELOG.md`
    - References:
      - providers C2
  - Test Cases to Write:
    - `structured_output_overflow_fires_at_the_same_byte_count`: multibyte deltas.
    - `ndjson_line_bound_fires_at_the_same_byte_count`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - `packages/providers/CHANGELOG.md`: `## [Unreleased]`, Changed (performance)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-13):
    - What changed (`packages/providers/ollama-cloud/src/native.ts`): one module-level `TextEncoder` (`utf8`). The structured-output path adds `utf8.encode(message.content).byteLength` to `structuredBytes` per delta and checks that against `DEFAULT_MAX_BUFFER_BYTES`. `readNdjsonLines` keeps `bufferBytes`: it adds each decoded chunk's byte length, and when it cuts a line it encodes only that line once and subtracts it plus the newline. `assertLineBound(lineBytes, maxLineBytes)` now takes a count. The `/\r$/` strip became `endsWith("\r")`, and the stripped `\r` is taken off the line's count. Error texts are unchanged.
    - Finding (kept as is, no behavior change): the bound check that runs after each chunk counts a pending `\r`. So a line exactly `maxLineBytes` long that ends in CRLF fails if its `\r` and `\n` arrive in different chunks, even though the line itself fits. The old code did the same thing. It is one byte at the bound and fails closed, so it is not worth a change of its own. The test pins the LF and EOF cases only.
    - Tests (`ollama-cloud.test.ts`, new describe "native byte bounds (plan 257 Task 11)"): `structured_output_overflow_fires_at_the_same_byte_count` sends 4 deltas of 65,536 × "é", which is exactly 524,288 bytes but only half that many UTF-16 units. That run completes. One more "x" byte fails with the exact message. `ndjson_line_bound_fires_at_the_same_byte_count` sets `transport.maxEventBytes: 160` and streams one byte per chunk, so every two-byte character is split across reads. A 160-byte line passes with LF and at EOF. A 161-byte line fails with LF, at EOF and with CRLF. Both tests passed on the old code before the change, which is how they show the boundary did not move. They still pass after it.
    - Checks: `bun test ollama-cloud` 40 pass / 3 skip / 0 fail. `bun run typecheck` clean. Biome clean on both files. No exports changed, so no baseline diff and no release gate run. No retired names. Docs: `packages/providers/CHANGELOG.md` `### Changed`.
    - Later tasks: none changed.

- [x] Task 12: Parallel tool results go to the Messages wire in one user message; the cache lookback is pinned by a test
  - Task 1 amendment (2026-12-13): No golden fixture holds parallel results (each `wire/tool-loop.json` on the Messages routes has one result; commandcode's fixture is sequential): no fixture changes; drop the tentative package wire fixtures from Files.
  - Acceptance Criteria:
    - Functional:
      - The Messages body builder (`anthropic-messages.ts:141-145`) merges each run of consecutive `role: "tool"` messages into one `user` message whose `content` lists their `tool_result` blocks in order. A cache marker on any merged result stays on that block.
      - Bodies with one tool result per assistant turn are byte-identical to today.
      - A test counts lookback positions in the encoded body by Anthropic's documented rule (consecutive `tool_use` blocks count as one position, consecutive `tool_result` blocks count as one) and asserts that a round of 12 parallel calls adds fewer than 20 positions between the previous request's `last_message` breakpoint and the new one. With that, the default breakpoints (`system_prompt`, `last_message`, `src/provider-kit/provider-request-policy.ts:26-29`) need no third breakpoint; if the test fails for any route the review lists in (f), the task adds a breakpoint on the previous round's last message instead and records why.
      - Scenario (read, SPECULATIVE in the review): a round of about ten parallel tool calls adds more blocks than the 20-block lookback, so the prior cache entry would be missed. The Claude docs (Context7 `/llmstxt/platform_claude_llms_txt`, fetched 2026-12-05) say runs of `tool_use` and of `tool_result` blocks each count as one position, and that tool results for parallel calls belong in a single user message ("separate user messages reduce parallel tool use"). Today the codec sends one user message per tool result.
    - Performance: Request bytes change once for sessions that had parallel tool rounds (the merged shape); the prefix is stable afterwards. Fewer wire messages per round.
    - Code Quality: The merge lives in the Messages codec only; the kernel's message list is unchanged.
    - Security: n/a — wire shape only.
  - Approach:
    - Documentation Reviewed:
      - `src/provider-kit/codecs/anthropic-messages.ts:100-170`, `:340-376`; `src/provider-kit/cache-helpers.ts:235-252` (`resolveBreakpoint`); `src/provider-kit/provider-request-policy.ts:26-42`
      - Claude docs (Context7): prompt caching "How automatic prefix checking works" (20-position lookback, tool runs count as one); parallel tool use "Correct and incorrect tool result formatting"
    - Options Considered:
      - Add a third default breakpoint now — rejected: the documented counting makes the 10-call round fit; a breakpoint costs a cache write per request.
      - Leave one message per result — rejected: the vendor documents it as the wrong shape for parallel calls.
    - Chosen Approach:
      - Merge consecutive results; pin the position count with a test.
    - API Notes and Examples:
      ```json
      [ { "role": "assistant", "content": [ {"type":"tool_use","id":"a"}, {"type":"tool_use","id":"b"} ] },
        { "role": "user", "content": [ {"type":"tool_result","tool_use_id":"a"}, {"type":"tool_result","tool_use_id":"b"} ] } ]
      ```
    - Files to Create/Edit:
      - `src/provider-kit/codecs/anthropic-messages.ts`
      - `src/__tests__/anthropic-messages.test.ts`: new cases (no golden body held parallel results)
      - `src/__tests__/provider-kit.test.ts`, `src/__tests__/public-export-contract.test.ts`: inventory row for Task 10's `createProviderMediaCache` (prerequisite)
      - `docs/provider-kit.md` (Messages tool results; cache lookback), `CHANGELOG.md`, `packages/providers/CHANGELOG.md`
    - References:
      - providers C4
  - Test Cases to Write:
    - `parallel_tool_results_share_one_user_message`: fails with one message per result.
    - `single_tool_result_body_is_unchanged`: golden bytes.
    - `twelve_call_round_adds_fewer_than_twenty_lookback_positions`.
    - `cache_marker_survives_the_merge`.
    - Prefix-stability conformance passes over a session with parallel rounds.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — the Messages request body
    - Docs pages to create/edit:
      - `docs/provider-kit.md`: tool results merged per round; why two default breakpoints suffice
      - `CHANGELOG.md`, `packages/providers/CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-13):
    - What changed (`src/provider-kit/codecs/anthropic-messages.ts`): the body builder now encodes the non-system messages first and then runs `mergeToolResultRuns(conversation, wire)`, before `omitEmptyAssistantMessages`. When a `role: "tool"` source message follows another one, its `tool_result` block is appended to the previous `user` message. Nothing else is merged, so a tool result followed by the user's text stays two messages, as before. `toMessage` is unchanged, so each block keeps its own `cache_control`. `transformBody` is still the last step (Task 5 constraint).
    - Lookback: under the default breakpoints, one round adds 25 blocks (text, 12 `tool_use`, 12 `tool_result`) between the previous `last_message` marker and the new one. By the documented rule that is 3 positions. So no third breakpoint was added. Kilo's own hook marks the last two messages, which is at least as close. The test runs the shared codec with `DEFAULT_CACHE_BREAKPOINTS`, and every route listed in (f) encodes through it.
    - Tests (`anthropic-messages.test.ts`, describe "Anthropic Messages parallel tool results (plan 257 Task 12)"):
      - `parallel_tool_results_share_one_user_message`: 3 calls give roles user/assistant/user and the results in order. The old code gave one user message per result.
      - `single_tool_result_body_is_unchanged`: exact JSON for two single-call rounds plus a user turn.
      - `cache_marker_survives_the_merge`: `last_message` puts the marker on the last result. `last_stable_message` puts it on the middle one, inside the merged message.
      - `twelve_call_round_adds_fewer_than_twenty_lookback_positions`: rounds 1→2, 2→3 and 3→4, each with a prefix-stability assert.
      - `prefix_stability_holds_over_a_session_with_parallel_rounds`: an append-only history of 5 rounds with 1 to 5 calls, plus a user turn after each round, with `assertWireSegmentsStable` on every consecutive pair.
    - Prerequisite (noted): `provider_kit_exports_match_inventory` (`provider-kit.test.ts`) and `provider_kit_surface_is_frozen` (`public-export-contract.test.ts`) were red because Task 10 added the `createProviderMediaCache` export without an inventory row. I added the row to both.
    - `bun test ./src`: 2,711 pass / 3 fail before the second inventory row, and that row fixed one of the 3. The other two are not from this plan. `network-free-guard` flags `packages/tools/openapi/src/__tests__/credentials-caller.test.ts`, and `host-surface-gate` flags `packages/hosts/mcp-server/src/serve.ts:2` importing `SessionNotFoundError`. Both files are in other uncommitted work.
    - Checks: the codec file has 36 pass. The `anthropic`, `bedrock`, `commandcode`, `hyper`, `kilo`, `opencode-go` and `systemone` provider suites, plus the provider-kit and prefix-stability tests, give 258 pass / 37 skip / 0 fail. `bun run typecheck` is clean and Biome is clean. No exports changed, so there is no baseline diff. No retired names.
    - Docs: `docs/provider-kit.md` gains a parallel-calls paragraph under "Tool results on the wire" and the two-breakpoint reason under "Prompt cache planning". `CHANGELOG.md` and `packages/providers/CHANGELOG.md` have entries under Changed, marked behavior-changing.
    - Later tasks: Task 16 (codec complexity) must keep `mergeToolResultRuns` between encoding and `omitEmptyAssistantMessages`.

- [x] Task 13: A provided `allow` list is closed
  - Task 1 amendment (2026-12-13): Only callers: `src/__tests__/settings-security.test.ts:41`, `:60` and the docs examples (`docs/host-security.md:92`, non-empty list); the `allow.size === 0 ||` is at `src/security.ts:93`.
  - Acceptance Criteria:
    - Functional:
      - `createStaticPermissionPolicy({ allow })` (`src/security.ts:82-98`): when `allow` is present (an array, even empty), only listed keys are allowed; `deny` still wins. When `allow` is absent, everything not denied is allowed, as today.
      - The denial reason for an empty list says `Permission not allowed: <key>`.
      - Scenario (read): a host builds the allow list from a tenant record; the record comes back empty and the policy allows every request.
    - Performance: n/a.
    - Code Quality: The option's doc comment states the rule.
    - Security: An empty allow list fails closed.
  - Approach:
    - Documentation Reviewed:
      - `src/security.ts:70-98`; `docs/host-security.md:78-100`; `docs/settings-auth-trust-security.md:20-30`
      - `plans/backlog.md` "`PermissionPolicy` was kept while `AgentConfig.permission` was retired" (context: the policy gates direct `dispatchToolCall` callers and resource loading)
    - Options Considered:
      - Reject an empty `allow` at construction — rejected: an empty list is a valid "allow nothing" policy.
    - Chosen Approach:
      - Presence, not size, decides.
    - API Notes and Examples:
      ```ts
      createStaticPermissionPolicy({ allow: [] }).check(req); // { allowed: false, reason: "Permission not allowed: tool:echo:execute" }
      ```
    - Files to Create/Edit:
      - `src/security.ts`
      - `src/__tests__/settings-security.test.ts` (or the file the review finds holding this policy's tests): new cases
      - `docs/host-security.md`, `docs/settings-auth-trust-security.md`, `CHANGELOG.md`
    - References:
      - providers S1
  - Test Cases to Write:
    - `empty_allow_list_denies_everything`: fails with `allow.size === 0 ||`.
    - `absent_allow_list_allows_what_is_not_denied`.
    - `deny_wins_over_allow`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a kernel API's default for an empty list
    - Docs pages to create/edit:
      - `docs/host-security.md`, `docs/settings-auth-trust-security.md`: the closed-list rule
      - `CHANGELOG.md`: `## [Unreleased]`, Security (behavior-changing)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-13):
    - What changed (`src/security.ts`, `createStaticPermissionPolicy`): `allow` is now `undefined` when the option is absent and a `Set` when it is present. Presence decides, not size. `deny` is checked first. A present list that lacks the key returns `{ allowed: false, reason: "Permission not allowed: <key>" }`, and an allowed decision is now `{ allowed: true }` with no `reason: undefined` key. The new doc comment states the rule. The boolean form is unchanged.
    - Tests (`settings-security.test.ts`, describe "createStaticPermissionPolicy closed allow list (plan 257 Task 13)"): `empty_allow_list_denies_everything` (exact decision, plus `assertPermission` rejects), `absent_allow_list_allows_what_is_not_denied` (`{}`, an unrelated deny, a matching deny), and `deny_wins_over_allow` (a key both listed and denied; a listed key gives exactly `{ allowed: true }`). Before the fix, the first failed on `allow.size === 0 ||` and the third failed on the `reason: undefined` key. The two existing callers (`:41`, `:60`) pass unchanged.
    - Docs: `docs/host-security.md` (inputs table row) and `docs/settings-auth-trust-security.md` (Related APIs entry) state the closed-list rule. `CHANGELOG.md` has an entry under `## [Unreleased]` › Security, marked behavior-changing. The doc-comment change made `packages/hosts/host-builder/data/api.json` stale, so I regenerated it. The regen also picked up rows from other uncommitted work that were already stale.
    - Checks: `settings-security` 12 pass. `docs.test.ts` + `public-export-contract` pass. `host-builder-index.test.mjs` 7 pass, but only with `--timeout=60000`, because the freshness test takes about 6 s. `bun run typecheck` is clean. Biome is clean on `src/security.ts`. `settings-security.test.ts` has one import-order note in an import block that another plan's uncommitted edit changed (`resolveContainedPath`), not this task. No exports changed, so there is no baseline diff and no retired names. `release.mjs gate` is red only on the kernel size budgets (`unpackedBytes`/`fileCount`/`rootExports`/`sourceLines`, which come from other uncommitted work). This task adds no export and no file.

- [x] Task 14: `redactSecrets` redacts the longest secret first and short secrets only as whole tokens
  - Task 1 amendment (2026-12-13): Also fix the four other input-order splits: `packages/tools/coding/src/security/docker-cli.ts:71` and `packages/extensions/store-postgres/src/persistence.ts:184` call `redactSecrets` (keep their placeholder text only where a test pins it); `src/testing/record-fixtures.ts:86` and `src/testing/provider-live-scenarios.ts:268` sort needles longest first. Add each file to Files and `packages/extensions/CHANGELOG.md`/`packages/tools/CHANGELOG.md` entries.
  - Acceptance Criteria:
    - Functional:
      - `redactSecrets` (`src/redaction.ts:57-75`) sorts needles by length, longest first, and removes duplicates before the sequential pass, so a secret that is a prefix of another no longer leaves the longer one's tail visible.
      - A needle shorter than 8 characters is matched only where both neighbors are not `[A-Za-z0-9]` (or the string edge); a needle of 8 or more characters is matched anywhere, as today.
      - `singlePassMatcher` (`:130-141`) builds its alternation in the same order and refuses (returns `null`) when any needle is under 8 characters, so the sequential path handles those.
      - Scenario (read): secrets `abcd1234` and `abcd1234wxyz`; today `"token abcd1234wxyz"` becomes `"token [REDACTED]wxyz"` when the shorter one comes first. A 1-character secret `"a"` redacts every `a` in every event.
    - Performance: One sort per call over the needle list (a handful of entries).
    - Code Quality: One constant `MIN_SUBSTRING_NEEDLE_CHARS = 8` with a comment.
    - Security: No needle of 8 or more characters is redacted less than today; a short needle is still redacted as a token.
  - Approach:
    - Documentation Reviewed:
      - `src/redaction.ts:1-160`; `docs/credentials-and-redaction.md` (redaction section)
    - Options Considered:
      - Skip short needles entirely — rejected: a short real secret would then never be redacted.
    - Chosen Approach:
      - Longest first; token boundaries for short needles.
    - API Notes and Examples:
      ```ts
      redactSecrets("x abcd1234wxyz", ["abcd1234", "abcd1234wxyz"]); // "x [REDACTED]"
      redactSecrets("banana a", ["a"]); // "banana [REDACTED]"
      ```
    - Files to Create/Edit:
      - `src/redaction.ts`
      - `packages/tools/coding/src/security/docker-cli.ts`, `packages/extensions/store-postgres/src/persistence.ts`, `src/testing/provider-live-scenarios.ts` (`src/testing/record-fixtures.ts` already sorted)
      - `src/__tests__/credentials-redaction.test.ts`: new cases, and the fast-path tests re-pinned to the new contract
      - `docs/credentials-and-redaction.md`, `CHANGELOG.md`, `packages/tools/CHANGELOG.md`, `packages/extensions/CHANGELOG.md`
    - References:
      - providers S2
  - Test Cases to Write:
    - `prefix_secret_does_not_leave_the_longer_tail`: fails with input order.
    - `short_secret_is_redacted_only_as_a_token`.
    - `single_pass_and_sequential_agree` over a fixture with prefix and short needles.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — redaction output
    - Docs pages to create/edit:
      - `docs/credentials-and-redaction.md`: ordering and the short-needle rule
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-13):
    - What changed (`src/redaction.ts`): `redactSecrets` deduplicates the needles and sorts them longest first, then builds one pass per needle. A needle of `MIN_SUBSTRING_NEEDLE_CHARS` (8) or more characters is a `split`/`join`, as before. A shorter needle is a global regex with `(?<![A-Za-z0-9])` / `(?![A-Za-z0-9])` lookarounds around the escaped literal. `singlePassMatcher` gets the sorted list, so its alternation is longest first, and it returns `null` when any needle is under 8 characters. `createSecretRedactor` wraps `redactSecrets`, so it gets the rule with no change.
    - The four other splits:
      - `packages/tools/coding/src/security/docker-cli.ts` `createSecretRedactor` now calls `redactSecrets`. The placeholder was already `[REDACTED]`. The Docker test `secret redactor replaces canaries` (`"abc"`, `"xyz"`, both short, both whole tokens) passes unchanged.
      - `packages/extensions/store-postgres/src/persistence.ts` `poolErrorLogger` now calls `redactSecrets`. It already sorted longest first (plan 246 Task 5). No test pins `[redacted]`: the tests check only that the secret and host are absent. So the placeholder becomes `[REDACTED]`, which the extensions CHANGELOG records. Biome's import sort also reordered that file's existing import block (the disorder was already there).
      - `src/testing/record-fixtures.ts:86` already sorted longest first, so no change there.
      - `src/testing/provider-live-scenarios.ts` `terminalErrorSuffix` now iterates over a longest-first copy and keeps `[redacted]`.
    - Existing tests re-pinned (`credentials-redaction.test.ts`, "redaction single-pass fast path"): three tests pinned the old input-order contract. `abc`/[`bc`,`ab`], `xab`/[`ab`,`xab`] and the `RED`-inside-placeholder case now use 8+ character needles for order, and the placeholder stays intact because `RED` is no longer a whole token there. The whitespace-needle case moved to `"- -"`. The `orderedLoop` oracle now implements the new contract (deduplicate, longest first, token rule), and the adversarial short-needle rounds compare against it.
    - New tests (describe "redactSecrets ordering and short needles (plan 257 Task 14)"): `prefix_secret_does_not_leave_the_longer_tail` (both input orders plus a duplicate), `short_secret_is_redacted_only_as_a_token` (`"a"`, digits inside words, object values; an 8-character needle still matches inside a word), and `single_pass_and_sequential_agree` (4 fixtures mixing prefix and short needles, each compared below and above 16 KB). Against the HEAD `redaction.ts`, `"token abcd1234wxyz"` gave `"token [REDACTED]wxyz"` and `"banana a"` gave `"b[REDACTED]n[REDACTED]n[REDACTED] [REDACTED]"`. `runtime-redaction.test.ts` needed no new case: its existing cases pass, and the ordering and token rules are covered once in the credentials file.
    - Checks: the three redaction test files give 33 pass. `bun test ./src` gives 2,718 pass / 2 fail, and both failures are the ones Task 12 recorded (`host-surface-gate` `mcp-server/serve.ts`, and `network-free-guard` `openapi/credentials-caller.test.ts`, both from other uncommitted work). `packages/extensions`, `packages/tools/coding`, `packages/providers` and `packages/hosts` give 3,670 pass / 0 fail. `docs.test.ts` plus the host-builder suites give 153 pass. `bun run typecheck` is clean. Biome is clean on the changed source. The only remaining Biome note is the pre-existing import order on lines 1–2 of `credentials-redaction.test.ts`. No exports changed, so there is no baseline diff, no `api.json` change and no retired names.
    - Docs: `docs/credentials-and-redaction.md` (Outputs: the order and short-needle rules). `CHANGELOG.md` has an entry under Security, marked behavior-changing. `packages/tools/CHANGELOG.md` covers `./coding`, and `packages/extensions/CHANGELOG.md` covers `./store-postgres` and its placeholder change.

- [x] Task 15: The SSRF guard decodes NAT64 and 6to4 addresses
  - Task 1 amendment (2026-12-13): `isBlockedIpv6` is at `src/media-types.ts:175-185`; callers are `assertSsrfAllowedUrl` (`:103`, serving `pinned-fetch.ts`, `src/net/index.ts` and 15 packages including the browser since plan 250) and the DNS check `content.ts:479`: one change reaches all.
  - Acceptance Criteria:
    - Functional:
      - `isBlockedIpv6` (`src/media-types.ts:175-185`) extracts the embedded IPv4 address and applies `isBlockedIpv4` for `64:ff9b::/96` (last 32 bits), `64:ff9b:1::/48` (last 32 bits, RFC 8215) and `2002::/16` (bits 16–47, 6to4).
      - Every caller (`pinned-fetch`, media URL resolution, and any web/browser classifier the review finds on `isBlockedIp`) gets the rule without change.
      - Scenario (read, SPECULATIVE): on a NAT64 network, `http://[64:ff9b::a9fe:a9fe]/` reaches `169.254.169.254` through the translator; `http://[2002:7f00:1::]/` maps to `127.0.0.1` on a 6to4 relay. Today both pass the guard.
    - Performance: n/a — two prefix checks.
    - Code Quality: One embedded-IPv4 helper next to the mapped-address check.
    - Security: Fails closed for the embedded private ranges; a public embedded address stays allowed.
  - Approach:
    - Documentation Reviewed:
      - `src/media-types.ts:105-196`; `src/pinned-fetch.ts`
      - RFC 6052 (`64:ff9b::/96`), RFC 8215 (`64:ff9b:1::/48`), RFC 3056 (6to4)
    - Options Considered:
      - Block both prefixes outright — rejected: NAT64 is how IPv6-only hosts reach public IPv4 services.
      - Teredo (`2001::/32`) — not added: its embedded client address is obfuscated and it is not routed to private ranges by a relay; recorded in the docs as not decoded.
    - Chosen Approach:
      - Decode and check the embedded address.
    - API Notes and Examples:
      ```ts
      isBlockedIp("64:ff9b::a9fe:a9fe"); // true (169.254.169.254)
      isBlockedIp("64:ff9b::808:808");   // false (8.8.8.8)
      ```
    - Files to Create/Edit:
      - `src/media-types.ts`
      - `src/__tests__/pinned-fetch.test.ts`: new cases
      - `docs/host-security.md` (the SSRF list), `CHANGELOG.md`
    - References:
      - providers S4 (note: NAT64, 6to4)
  - Test Cases to Write:
    - `nat64_embedded_private_address_is_blocked`: fails today.
    - `nat64_local_use_prefix_is_decoded`.
    - `sixtofour_embedded_loopback_is_blocked`.
    - `nat64_public_address_is_allowed`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — what the SSRF guard blocks
    - Docs pages to create/edit:
      - `docs/host-security.md`: NAT64 and 6to4 decoded; Teredo not
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-13):
    - What changed (`src/media-types.ts`): one helper, `embeddedIpv4(words)`, now sits beside the mapped-address check. It returns the dotted IPv4 address for mapped/compatible `::ffff:0:0/96` and `::/96`, NAT64 `64:ff9b::/96` (last 32 bits, words 2–5 zero) and `64:ff9b:1::/48` (last 32 bits), and 6to4 `2002::/16` (words 1–2). `isBlockedIpv6` applies `isBlockedIpv4` to that address. Teredo is left alone. All callers (`assertSsrfAllowedUrl` and the DNS-answer check in `content.ts:510`) get the rule with no change of their own.
    - Small prerequisite (found during the work): `parseIpv6Words` read a dotted IPv4 tail as hex (`Number.parseInt("93.184.216.34", 16)` → `0x93`), and it accepted any `parseInt` prefix. So `::ffff:93.184.216.34`, a public IPv4-mapped DNS answer, decoded to `255.255.0.147` and was **blocked**, and NAT64 dotted forms decoded to garbage. A dotted tail is now checked with `isIP(...) === 4` and rewritten as two hex words. Each word must match `^[0-9a-f]{1,4}$`, otherwise the address fails to parse and is blocked, as before. The CHANGELOG records the public mapped-address fix.
    - Tests (`src/__tests__/pinned-fetch.test.ts`, describe "SSRF guard: IPv6 addresses that embed IPv4 (plan 257 Task 15)"): `nat64_embedded_private_address_is_blocked` (hex and dotted, a URL precheck through `pinnedFetch`, and a resolver answer `64:ff9b::c0a8:101`), `nat64_local_use_prefix_is_decoded`, `sixtofour_embedded_loopback_is_blocked` (it also checks that `2002:808:808::1` is allowed), and `nat64_public_address_is_allowed` (it also checks public/private `::ffff:` dotted addresses and an unblocked Teredo address). Against the HEAD `media-types.ts` all four fail. `nat64_public_address_is_allowed` fails because of the dotted-tail false positive. Biome's safe fix also sorted that file's existing import block (the disorder was already there).
    - Checks: `pinned-fetch.test.ts` gives 14 pass. The content/media suites give 63 pass. Web, browser, wiki ingest and M365 HTTP give 376 pass and 1 fail. The fail is `native-convert` `conversion_does_not_block_the_event_loop`, a load timing test that passes alone (13 pass). `bun test ./src` gives 2,721 pass / 3 fail: the two Task 12 failures (`host-surface-gate`, `network-free-guard`, from other uncommitted work) and `per_run_cost_growth_is_bounded`, which passes alone (load timing). `bun run typecheck` and Biome on the changed files are clean, and `docs.test.ts` gives 71 pass. No exports changed (`isBlockedIp` is internal), so there is no baseline diff and no retired names (0 hits).
    - Docs: `docs/host-security.md` (Outbound network: the IPv6 block list, decoded NAT64/6to4, Teredo not decoded). `CHANGELOG.md` has an entry under Security, marked behavior-changing.

- [x] Task 16: Codec complexity — one tool-call accumulator, header assembly as a pure function
  - Task 1 amendment (2026-12-13): Header block `routed-provider.ts:186-250`, strip at `:224-235`. With `x-api-key` auth the provider block sets `anthropic-version` last (`:244-246`), so `route_header_can_own_anthropic_version` uses a `bearer` route. Plan 254's `resolveExtraHeaders` (`:212-214`) joins the chain: caller < extra < resolved extra < route < affinity < provider auth.
  - Acceptance Criteria:
    - Functional:
      - `createRoutedProvider.generate` (`routed-provider.ts:150-314`): header assembly (`:184-246`) moves into a pure function `assembleProviderHeaders(request, route, options, apiKey, resolvedExtraHeaders?)` in `src/provider-kit/provider-headers.ts` (internal: not in the provider-kit barrel, tests import it from the module; the async `resolveExtraHeaders` result is passed in). It strips caller headers named `content-type`, `authorization`, `x-api-key`, `api-key`, `anthropic-version` **before** `extraHeaders`, route and affinity headers are applied, so a route can own them (today the strip runs after, `:219-231`); the provider's auth headers still win last.
      - The three codecs share one tool-call accumulator (`src/provider-kit/codecs/tool-accumulator.ts`, new) for per-index assembly, Task 8's split rule, and the incomplete-call check; each codec keeps its own wire parsing. Completion-evidence and error-frame mapping stay per codec unless the review finds them identical.
      - `openAIChatBody` (`openai-chat.ts:179-295`) and `openAIChatEvents` (`:449-577`) are split into named steps so neither exceeds a cognitive complexity of 40 (Biome `noExcessiveCognitiveComplexity`, run locally on the file).
      - Every codec golden test and the provider conformance suites stay green with no fixture change.
    - Performance: Non-regression: the provider-kit benchmarks, if any, and request bytes are unchanged.
    - Code Quality: No behavior change other than the header strip order, which is tested.
    - Security: A caller header can still never shadow the provider's own auth header.
  - Approach:
    - Documentation Reviewed:
      - `src/provider-kit/routed-provider.ts:144-314`; `openai-chat.ts:179-295`, `:449-577`; `anthropic-messages.ts:170-335`; `openai-responses.ts:400-460`
      - REPORT §5 (complexity)
    - Options Considered:
      - One generic codec engine — rejected: the three wires differ in framing; only the accumulator is shared.
    - Chosen Approach:
      - Extract the pure parts and the shared accumulator.
    - API Notes and Examples:
      ```ts
      const headers = assembleProviderHeaders(request, route, options, apiKey);
      ```
    - Files to Create/Edit:
      - `src/provider-kit/routed-provider.ts`, `src/provider-kit/provider-headers.ts` (new), `src/provider-kit/codecs/{openai-chat,anthropic-messages,openai-responses}.ts`, `src/provider-kit/codecs/tool-accumulator.ts` (new)
      - `src/__tests__/routed-provider.test.ts`: the header-order cases
      - `CHANGELOG.md`
    - References:
      - providers C3; providers area "Simplification" (header strip order)
  - Test Cases to Write:
    - `route_header_can_own_anthropic_version`: fails with the strip after route headers.
    - `caller_header_cannot_shadow_auth`.
    - The Task 8 tests and every existing codec golden stay green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — header precedence for routes
    - Docs pages to create/edit:
      - `docs/provider-kit.md`: header precedence (caller < extra < route < provider auth)
      - `CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-14):
    - Header assembly: `assembleProviderHeaders(request, route, options, apiKey, resolvedExtraHeaders?)` sits in a new module, `src/provider-kit/provider-headers.ts`. It is not in `routed-provider.ts`, because that file is `export *`'d by the provider-kit barrel, and an export there would add a public name. The fifth parameter carries the awaited `resolveExtraHeaders` result, so the function stays pure. `generate` awaits it under `raceAbort` and passes it in. The order is caller (minus `PROVIDER_OWNED_HEADERS`) < `extraHeaders` < resolved extra < route `headers` < affinity (`route.affinity`, else `codec.affinity`) < `content-type` + provider auth (`providerAuthHeaders`). Every layer, the provider layer included, replaces any casing of a name it sets. So a route `Authorization` cannot sit beside the provider's `authorization`. Behavior change, as planned: an extra, route or affinity header may now set a provider-owned name. With no key, a route `authorization` is now sent (before, it was stripped). `graft`/grep over `packages/providers/*/src`: no shipped package sets those names through extra, route or affinity headers, so no package output changes.
    - Accumulator (`src/provider-kit/codecs/tool-accumulator.ts`, internal; the barrel's `export *` covers only the three codec files): `createToolCallAccumulator<D extends ToolCallDraft>(empty?)` with `start`/`get`/`draft` (get-or-create)/`chatIndex` (Task 8's `wireToIndex`/`nextIndex` split rule, moved verbatim)/`firstIncomplete(isComplete?)`/`drafts()`, plus `draftToolCall(id, draft, toolNames)` for the final event. Chat uses the default draft and `chatIndex`. Messages keeps its `PartialBlock` (thinking blocks included) as the draft type, with `firstIncomplete` taking its own rule (non-tool blocks pass; tool blocks need id, name and `complete`). Responses uses `ResponsesCallDraft` (`itemId`/`callId`, id = `responsesCallId`). The incomplete-call error class (Chat `ProviderTransportError("incomplete_delta")`, Responses `Error`), completion evidence and error-frame mapping stay per codec: they differ.
    - Complexity (Biome `noExcessiveCognitiveComplexity`, run with a scratch config): `openAIChatBody` 45 → 29 (`mapMaxTokensField` extracted); `openAIChatEvents` 99 → 26 (`ChatStreamState`, `chatCommentEvents`, `chatChunkUsage`, `chatChoiceEvents` 19, `chatStreamFailure`, `reasoningDetailEvents`). Not in scope and unchanged: `serializeOpenAIChatMessageWithCodec` (51), `anthropicMessagesEvents` (103), `openAIResponsesEvents` (128), `toInputItems` (79). Plan 257 does not ask for them.
    - Tests (`src/__tests__/routed-provider.test.ts`, describe "routed-provider header precedence (plan 257 Task 16)"): `route_header_can_own_anthropic_version` (bearer route, through `generate`), `caller_header_cannot_shadow_auth` (every owned name in mixed case, `x-api-key+bearer`, and the keyless case), `header_layers_apply_in_order` (all five layers on one name). With the strip moved back after the route layer, `route_header_can_own_anthropic_version` fails and the other 15 pass. Codec suites and `packages/providers`: 482 pass / 52 skip / 0 fail, with no fixture change (the three Task 8 Chat tests are included).
    - Checks: full `bun test src/__tests__/` (it matches package tests too) gives 6,314 pass / 6 fail. None of the six is from this diff. `host-surface-gate` and `network-free-guard` are pre-existing (Task 12). The three `@arnilo/prism-tools/browser` tests pass alone (12/12). The governance `field-policy` microbenchmark fails alone too: it times `redactSecrets` at load average ~7, and this task touches no redaction code. `bun run typecheck` clean. Biome check clean on the touched files. `docs.test.ts` 71 pass; host-builder tests 82 pass. `release.mjs gate`: no compat diff (no new exports; checked that `assembleProviderHeaders`, `createToolCallAccumulator` and `draftToolCall` are absent from `./provider-kit`). The only reds are the pre-existing kernel budgets (Task 3), and this task adds 2 files and about 120 source lines to them. Request bytes: body serialization is unchanged apart from the extracted `mapMaxTokensField` (same logic), and the codec goldens pin it. There is no provider-kit benchmark. No retired names, no sweep.
    - Docs: `docs/provider-kit.md` (the precedence bullet under `createRoutedProvider`, and the `resolveExtraHeaders` bullet). `CHANGELOG.md` has an Unreleased entry under Changed, marked behavior-changing.
    - Later tasks: Task 17 edits the same codec files. `cleanObject` is now at the end of `openai-chat.ts` after the new helpers, and `productToolName` is used in `chatChoiceEvents` (once per delta, was twice). The legacy branch and overload lines have shifted, so re-read them before editing.

- [x] Task 17: Provider-kit duplicates and dead shims
  - Task 1 amendment (2026-12-13): Current lines: `cleanObject` `openai-chat.ts:773`, `openai-responses.ts:607`; `clean` `anthropic-messages.ts:546`, `ollama-cloud/src/native.ts:348`; legacy branch `openai-chat.ts:307-325`; overload `anthropic-messages.ts:181-190`; `productToolName` `openai-chat.ts:536`/`:542`/`:583`.
  - Acceptance Criteria:
    - Functional:
      - One `cleanObject` in `src/provider-kit/` replaces `openai-chat.ts:749`, `openai-responses.ts:601`, `anthropic-messages.ts:481` (`clean`) and `ollama-cloud/src/native.ts:346` (`clean`).
      - `kilo/src/auth.ts:79-85` and `litellm/src/spend-logs.ts:66` use the shared record/text helpers (or the kernel util subpath, if plan 267 has landed it; otherwise a provider-kit internal helper). `openai-codex/src/oauth.ts:142` is Task 18.
      - The legacy `(message, capabilities)` branch of `serializeOpenAIChatMessage` (`openai-chat.ts:309-321`) is deleted; its two test callers (`src/__tests__/tool-result-content.test.ts:78-79`, `:101-102`) pass options.
      - The `AbortSignal` overload of `anthropicMessagesEvents` (`anthropic-messages.ts:171-182`) is deleted; the second parameter is `AnthropicMessagesEventsOptions`; the test callers that pass `undefined` keep working.
      - `productToolName` is applied once per name (`openai-chat.ts:527`/`:571`; `anthropic-messages.ts:265`/`:331`).
    - Performance: n/a.
    - Code Quality: No alias for a removed overload.
    - Security: n/a.
  - Approach:
    - Documentation Reviewed:
      - the lines above; `scripts/compat-baseline/arnilo__prism.txt:1049`, `:1157`
    - Options Considered:
      - Keep the overloads until a later version — rejected: the roadmap rule is no compatibility alias, and no caller outside tests uses them.
    - Chosen Approach:
      - Delete and regenerate the baseline.
    - API Notes and Examples:
      ```ts
      anthropicMessagesEvents(body, { signal, secrets, toolNames });
      ```
    - Files to Create/Edit:
      - `src/provider-kit/codecs/{openai-chat,openai-responses,anthropic-messages}.ts`, `src/provider-kit/json.ts` (tentative name for the shared `cleanObject`)
      - `packages/providers/ollama-cloud/src/native.ts`, `packages/providers/kilo/src/auth.ts`, `packages/providers/litellm/src/spend-logs.ts`
      - `src/__tests__/tool-result-content.test.ts`
      - `scripts/compat-baseline/arnilo__prism.txt`: regenerate with `bun scripts/release.mjs gate --update-baseline`; the two signature changes are removals attributed to this task; then `bun scripts/retired-names.mjs --generate`
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `docs/provider-kit.md` (signatures), `CHANGELOG.md` (Removed)
    - References:
      - providers area "Simplification, duplication, dead code" (cleanObject ×3, isRecord/text, legacy serializer branch, `signalOrOptions` overload, `productToolName` twice; the `TRANSIENT_CODES` 408/425 item is Task 3)
  - Test Cases to Write:
    - `serialize_chat_message_requires_options`: a type test (`// @ts-expect-error` on the capabilities form).
    - `anthropic_events_take_options_only`: a type test.
    - Every existing codec test stays green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — two signatures narrowed
    - Docs pages to create/edit:
      - `docs/provider-kit.md`: the current signatures
      - `CHANGELOG.md`: `## [Unreleased]`, Removed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-14):
    - Shared helpers: there is a new module `src/provider-kit/json.ts` (`cleanObject(value, { dropEmptyArrays? })`, `isRecord`, `nonEmptyString`). It is exported from the provider-kit barrel because packages (Ollama Cloud, Kilo, LiteLLM) can only reach the kernel through `@arnilo/prism/provider-kit`. Plan 267's util subpath has not landed, and an unexported internal helper cannot be imported across the package boundary. The Messages `clean` also dropped empty arrays (`tools: []`). It is now `cleanObject(…, { dropEmptyArrays: true })` at all four of its call sites, so the Messages body is byte-identical. Chat, Responses and Ollama native use the default form. Kilo `auth.ts` drops its `isRecord`/`text` for the shared `isRecord`/`nonEmptyString`. LiteLLM keeps its local `text()` (string or `""`, 8 call sites) as `nonEmptyString(value) ?? ""`, which gives the same result. `openai-codex/src/oauth.ts:143-147` (`isRecord`/`text`) is left to Task 18, which can now import the same two helpers.
    - Legacy serializer branch: `serializeOpenAIChatMessage(message, options?: OpenAIChatCodecOptions, model?: ModelConfig)`. Finding: the old branch also caught a bare `(message)` call, because `Object.keys({})` is empty and so matches "every key is input/output". Every no-option test caller ran the legacy path, which is equivalent: same defaults, and `capabilities: {}` reads the same as an absent capability. All these callers stay green unchanged. `ModelCapabilities` is no longer imported in `openai-chat.ts`. The test callers named in the plan (`tool-result-content.test.ts:78-79`, `:101-102`) pass no capabilities today, so they needed no edit.
    - Overload: `anthropicMessagesEvents(body, options?: AnthropicMessagesEventsOptions)`. The `instanceof AbortSignal` / `"aborted" in` sniffing is gone. Callers that pass `undefined` or nothing still compile and pass. The only production caller (`routed-provider.ts:232`) already passed options.
    - `productToolName` once per name: Task 16's accumulator made `draftToolCall` map `draft.name` a second time, while every codec already stores the product name in the draft (Chat `chatChoiceEvents`, Messages `content_block_start`, Responses `output_item.added`). `draftToolCall(id, draft)` no longer takes `toolNames` or maps the name, so each name is mapped once on all three wires. Ollama native maps once at `native.ts:272` (unchanged).
    - Tests: `serialize_chat_message_requires_options` (`tool-result-content.test.ts`) and `anthropic_events_take_options_only` (`anthropic-messages.test.ts`). Each holds a `// @ts-expect-error` on the removed form, so `bun run typecheck` fails if the old signature comes back, plus a runtime call of the new form. Codec and provider suites: 166 pass across the 9 codec/routed/media/usage files. `packages/providers`: 388 pass / 52 skip / 0 fail. `bun run typecheck` is clean. `docs.test.ts`: 71 pass. `provider-kit.test.ts`, `public-export-contract.test.ts` and `host-builder-index.test.mjs`: 81 pass, after adding the three names to `provider_kit_exports_match_inventory` and `provider_kit_surface_is_frozen`.
    - Baseline diff (`release.mjs gate --update-baseline`), `arnilo__prism.txt` rows from this task: `anthropicMessagesEvents` changed (`signalOrOptions?: AbortSignal | AnthropicMessagesEventsOptions` → `options?: AnthropicMessagesEventsOptions`, a removal); `serializeOpenAIChatMessage` changed (`optionsOrCapabilities?: OpenAIChatCodecOptions | ModelCapabilities, modelOrPreserve?: ModelConfig | boolean` → `options?: OpenAIChatCodecOptions, model?: ModelConfig`, a removal); `cleanObject`, `isRecord` and `nonEmptyString` added. The regeneration also wrote rows that other uncommitted work had left unrecorded (`arnilo__prism-ai/-extensions/-hosts/-knowledge/-memory-system/-tools` and other root rows, e.g. `AgentEventPayload.principal`, `PackageLoadErrorCode` `config_scope_denied`, Kilo/commandcode options). None of those are from this task.
    - Sweep: `retired-names.mjs --generate` wrote no new retired names (the two narrowed signatures keep their export names); `retired-names.test.mjs` 7 pass. `host-builder-index.mjs` regenerated `api.json`/`errors.json`; `--check` is fresh.
    - `bun run test`: 3 of 9 stages red, none from this task. `performance budget` and the kernel budget rows are the pre-existing kernel budgets (Task 3 → 252; this task adds 1 file and 20 lines). `lint clean` fails on `packages/hosts/mcp-server` and `packages/hosts/remote` (non-null assertions, an unused import, an optional chain), files this task does not touch. `host_builder_eval_criteria_preregistered` fails because `criteria.lock.json` moves with `api.json`, and per standing practice it is re-registered only at release; other tasks' work had already moved `api.json` (`--check` was stale before this task). Also pre-existing: `host-surface-gate`, `network-free-guard`, `limit inventory`, the non-null budget, `package-truth`/phase54 docs evidence and the root tarball budget. `release.mjs gate`: only the kernel budget reds.
    - Docs: `docs/provider-kit.md` gets a JSON helpers row in the shared surface inventory and the `anthropicMessagesEvents` options-only signature (both mentions). `CHANGELOG.md` gets an Unreleased Added entry (the helpers) and a new `### Removed` with the two narrowed signatures.
    - Later tasks: Task 18 imports `isRecord`/`nonEmptyString` from `@arnilo/prism/provider-kit` for `oauth.ts`'s `isRecord`/`text`.

- [x] Task 18: `openai-codex` — token request timeout and abort, a sign-in that a stray callback cannot cancel (owner-gated)
  - Task 1 amendment (2026-12-13): Owner confirmed 2026-12-13 (Task 1 (h)); the task runs. Current lines: `openai-codex/src/index.ts:129` (`apiKey(undefined, request)`), `oauth.ts:251-261` (`postForm`), `:441-457` (callback server; any bad callback rejects at `:452`), `:145` (`text`), `provider.ts:75`.
  - Acceptance Criteria:
    - Functional:
      - **Owner confirmation point.** The task starts only after Task 1 (h) records the owner's confirmation that these items are fixed in `@arnilo/prism-ai/openai-codex` despite the 2026-11-13 first-party exclusion. Without it the task is marked `Dropped (owner): first-party exclusion` and nothing below is done.
      - `openai-codex/src/index.ts:127` passes the request's signal: `resolveApiKey: (request) => apiKey(request.signal, request)`.
      - `postForm` (`oauth.ts:248-258`) combines the caller's signal with its own 30 s timeout (`AbortSignal.any`), so a stalled token endpoint fails the refresh with a timeout error instead of hanging every turn on the shared refresh promise. A waiter that aborts leaves; the shared refresh keeps its own timeout.
      - The local callback server (`oauth.ts:444-451`): a request whose `state` does not match answers 400 and keeps waiting; only a matching callback, the paste fallback, or the caller's abort settles the login. (Amended 2026-12-14: the login has no timeout of its own; the host's abort is the bound. A login timeout is not added here.)
      - The unused `baseUrl` passed to `openAICodexApiKey` (`openai-codex/src/provider.ts:75`) is removed; the `text` helper at `oauth.ts:142` uses the shared one from Task 17.
      - Scenario (P8, read): the token endpoint stalls during a refresh; today the turn hangs, `abort()` does not end it, and every turn on that grant waits on the same promise.
      - Scenario (S3, read): during a ChatGPT sign-in, any local web page can request `http://localhost:<port>/auth/callback?state=x`; today the wrong `state` rejects the pending login.
    - Performance: n/a.
    - Code Quality: Plan 245 Task 6's re-read with backoff is kept; this task only adds the timeout and the signal.
    - Security: A page in the user's browser can no longer cancel a sign-in; a stalled token endpoint cannot hold the agent.
  - Approach:
    - Documentation Reviewed:
      - `packages/providers/openai-codex/src/index.ts:110-135`; `oauth.ts:240-265`, `:400-460`, `:680-720`; `provider.ts:60-85`
      - plan 245 Task 6
    - Options Considered:
      - Close the server on the first wrong callback — rejected: that is the defect.
    - Chosen Approach:
      - Signal plus timeout on the token request; ignore wrong-state callbacks.
    - API Notes and Examples:
      ```ts
      signal: AbortSignal.any([config.signal ?? new AbortController().signal, AbortSignal.timeout(30_000)])
      ```
    - Files to Create/Edit:
      - `packages/providers/openai-codex/src/{index,oauth,provider}.ts`
      - `packages/providers/openai-codex/src/__tests__/oauth.test.ts`, `package.test.ts`: new cases
      - `scripts/compat-baseline/arnilo__prism-ai.txt`: additive — `OPENAI_CODEX_TOKEN_TIMEOUT_MS` and `OpenAICodexOAuthConfig.tokenTimeoutMs` (amended 2026-12-14: `baseUrl` was never in `OpenAICodexOAuthConfig`, so its removal changes no baseline row)
      - `packages/hosts/host-builder/data/api.json`: regenerated for the new export
      - `packages/providers/openai-codex/README.md`, `packages/providers/CHANGELOG.md`
    - References:
      - providers P8 (`openai-codex` part); providers S3; providers area "Simplification" (unused `baseUrl`, `oauth.ts` `text`)
  - Test Cases to Write:
    - `codex_stalled_refresh_is_aborted_by_the_run_signal`.
    - `codex_token_request_times_out`.
    - `wrong_state_callback_answers_400_and_login_continues`: a wrong callback, then the right one, completes the login. Fails today.
    - Provider and package conformance pass for `openai-codex`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — refresh timeout; sign-in robustness
    - Docs pages to create/edit:
      - `packages/providers/openai-codex/README.md`: the refresh timeout; stray callbacks are ignored
      - `packages/providers/CHANGELOG.md`: `## [Unreleased]`, Fixed and Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-14):
    - What changed: `postForm` (`oauth.ts`) builds its signal as `AbortSignal.any([config.signal, AbortSignal.timeout(tokenTimeoutMs)])` (timer alone without a caller signal). When the timer, not the caller, ended the request it throws `OpenAICodexAuthError("openai_codex_token_timeout", "… timed out after <n> ms")`; a caller abort keeps its own reason. This covers the code exchange, refresh and revoke. New `OpenAICodexOAuthConfig.tokenTimeoutMs` (tests inject it, as `now`/`sleep`) and exported `OPENAI_CODEX_TOKEN_TIMEOUT_MS = 30_000`. `openAICodexApiKey`: the shared refresh now runs on the call's config without the caller's signal (before, the first caller's signal was baked into it, so its abort failed every waiter); each waiter, first or joining, awaits it through the existing `abortable(…, signal)`, and the map entry is dropped when the refresh settles. The callback listener checks `state` before parsing: a mismatch answers 400 and returns without settling; a matching callback with `error=` still rejects (a real denial). `index.ts` passes `request.signal`; `provider.ts` drops the unused `baseUrl`; `oauth.ts` imports `isRecord` and `nonEmptyString as text` from `@arnilo/prism/provider-kit` (Task 17) and deletes its local copies.
    - Findings: (1) the task text named a "login timeout"; the login has none (only the host's abort), so the criterion was amended rather than a timeout invented. (2) The run-level path was already covered by Task 4's kernel `raceAbort` around `resolveApiKey`: the package-level test (`codex_run_abort_ends_a_turn_waiting_on_a_stalled_refresh`) passes with the old `apiKey(undefined, request)` too. It stays as a regression guard; the oauth-level tests are the ones that fail without the fix. (3) Because a waiter's abort no longer kills the shared refresh, `codex_refresh_backoff_aborts_on_the_call_signal` left its refresh finishing the 3.75 s backoff in the module-level `refreshes` map, and the next test joined it; tests that refresh now use their own `refresh` value. The re-read backoff from plan 245 Task 6 is unchanged; its sleep is not abortable once the waiter has left (bounded at 3.75 s).
    - Tests: `codex_stalled_refresh_is_aborted_by_the_run_signal` (two waiters, the first aborts within 500 ms, the shared token request's signal is not aborted, the second still waits), `codex_token_request_times_out` (30 ms timeout, `openai_codex_token_timeout`, nothing stored, the next call starts a new request), `codex_default_token_timeout_is_30_seconds`, `wrong_state_callback_answers_400_and_login_continues` (a wrong-state and a wrong-state `error=` callback answer 400, then the real one completes the login; fails with the state guard removed, checked), and the package test above. `openai-codex` 55 pass / 1 skip (live); `packages/providers` 393 pass, 0 fail, 52 skip; provider and package conformance pass. `bun run typecheck` clean; `biome lint`/`format` clean (biome's import-sort assist reordered untouched imports in `index.ts`/`provider.ts`/`models.ts`; reverted, the repo gate does not run it).
    - Baseline diff (`release.mjs gate --update-baseline`, `arnilo__prism-ai.txt`, additive only): `+ ./openai-codex OPENAI_CODEX_TOKEN_TIMEOUT_MS const … = 30000`; `OpenAICodexOAuthConfig` gains `readonly tokenTimeoutMs?: number`. No other row moved. `host-builder-index.mjs` regenerated `api.json` (only the two openai-codex rows plus `contentHash`); `host-builder-index` and `indexes` tests 10/10. The gate's only reds are the pre-existing kernel budgets (packedBytes, unpackedBytes, fileCount, rootExports, sourceLines; Task 3).
    - Sweep: none (no retired name).
    - Docs: `openai-codex/README.md` (stray callbacks ignored; 30 s token-request timeout, aborted turns leave, shared refresh keeps its timeout), `packages/providers/CHANGELOG.md` Unreleased Fixed and Security.

- [x] Task 19: `anthropic` and `bedrock` — catalog fallback through the kit, Bedrock request-shape checks at setup (owner-gated)
  - Task 1 amendment (2026-12-13): Owner confirmed 2026-12-13 (Task 1 (h)); the task runs. Bedrock work is on `main` (Task 1 (i)). The guardrail failure is thrown per request in the guardrail header function (`bedrock/src/provider.ts:150-157`); `REGION` (`models.ts:13`) already accepts `cn-north-1`, only `bedrockRuntimeBaseUrl` (`:20-23`) changes. Anthropic's no-key offline path is `index.ts:94-99`.
  - Acceptance Criteria:
    - Functional:
      - **Owner confirmation point.** As Task 18, for `@arnilo/prism-ai/anthropic` and `@arnilo/prism-ai/bedrock`. Without it the task is dropped and its items go to `## Further Actions`.
      - `anthropic/src/index.ts:73-104` uses `registerKeyedProvider` (Task 6) with `offline: anthropicModels`, so a failed `GET /v1/models` falls back to the offline catalog instead of an empty one (providers P11), and `transport.maxCatalogBytes` bounds `listAnthropicModels` (`anthropic/src/models.ts:130-155`).
      - `bedrock`: an unsupported cache breakpoint on the Ergo routes is dropped with a once-per-provider `warn` note instead of throwing on every turn (`bedrock/src/provider.ts:12-24`) (amended 2026-12-14: the other per-turn breakpoint throws — a tools breakpoint without enabled tools, a system breakpoint without a system text block — are dropped the same way; one note per reason per provider); `guardrail` with `endpoint: "mantle"` fails `createAgent` at setup naming both fields, instead of every request (`:134-138`); `cn-*` regions get `https://bedrock-runtime.<region>.amazonaws.com.cn` (`bedrock/src/models.ts:13-22`).
      - Bedrock adopts `registerKeyedProvider` with its offline catalog if the review finds its setup fits (tentative).
      - The Bedrock work uncommitted on 2026-12-05 has landed first (Task 1 (i)); this task rebases on it.
    - Performance: n/a.
    - Code Quality: Same kit as the other packages.
    - Security: n/a beyond P11 — a misconfiguration fails at setup, not per request.
  - Approach:
    - Documentation Reviewed:
      - `packages/providers/anthropic/src/{index,models}.ts`; `packages/providers/bedrock/src/{index,provider,models}.ts`
      - AWS Bedrock endpoints page (cited in `bedrock/src/models.ts:17`) for the China partition host name
    - Options Considered:
      - Leave first-party packages on their own setup — the owner's call; this task exists so the call is explicit.
    - Chosen Approach:
      - Adopt the kit and move per-request failures to setup, once confirmed.
    - API Notes and Examples:
      ```ts
      bedrockRuntimeBaseUrl("cn-north-1"); // "https://bedrock-runtime.cn-north-1.amazonaws.com.cn"
      ```
    - Files to Create/Edit:
      - `packages/providers/anthropic/src/{index,models}.ts`; `packages/providers/bedrock/src/{index,provider,models}.ts`
      - `packages/providers/anthropic/src/__tests__/anthropic.test.ts`, `packages/providers/bedrock/src/__tests__/bedrock.test.ts`: new cases
      - `scripts/compat-baseline/arnilo__prism-ai.txt`: additive options
      - `packages/providers/anthropic/README.md`, `packages/providers/bedrock/README.md`, `packages/providers/CHANGELOG.md`
    - References:
      - providers P11 (`anthropic` part); providers P14 (Bedrock items)
  - Test Cases to Write:
    - `anthropic_discovery_failure_falls_back_to_offline_catalog`.
    - `anthropic_max_catalog_bytes_bounds_discovery`.
    - `bedrock_unsupported_breakpoint_is_dropped_with_a_note`.
    - `bedrock_guardrail_with_mantle_fails_at_setup`.
    - `bedrock_china_region_uses_the_cn_host`.
    - Provider and package conformance pass for both packages.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — catalog fallback; Bedrock setup validation and China hosts
    - Docs pages to create/edit:
      - `packages/providers/anthropic/README.md`, `packages/providers/bedrock/README.md`: failure behavior
      - `packages/providers/CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-14):
    - What changed (anthropic): `setup` is `registerKeyedProvider(prism, { id, ref: ANTHROPIC_DEFAULT_API_KEY_REF, label: "anthropic", create, list: listAnthropicModels, offline: anthropicModels, fetch })`; the hand-written ref resolution, warn note and `models()` are gone (the note text is the kit's default, identical to before). `listAnthropicModels` gains `maxBodyBytes` (passed to `readBoundedResponseJson` as `maxResponseBodyBytes`), so `transport.maxCatalogBytes` bounds each `/v1/models` page; unset keeps the transport's 64 KiB (same default rule as Task 6). No key and a failed or oversize discovery now share the kit's offline path.
    - What changed (bedrock): (1) `createBedrockProvider` throws when `guardrail` and `endpoint: "mantle"` are both set (`Bedrock \`guardrail\` requires \`endpoint: "runtime"\`: \`endpoint: "mantle"\` does not apply guardrails`); a non-optional package setup throw fails `createAgent` with `setup_failed`. The per-request guardrail check stays only for the Messages route (it depends on the model, so it cannot move to setup). (2) `ergoSystemCache` takes a `drop(reason)` callback: unsupported breakpoints (other location, long TTL) are filtered out and the supported ones kept; a tools breakpoint without enabled tools and a system breakpoint without a system text block are dropped too; with nothing left the body is unchanged (no `prompt_cache_options`). `createBedrockProvider` builds its own Chat/Responses routes whose `drop` records one note per distinct reason per provider through the new `BedrockProviderOptions.note`; the package passes `prism.status.note`. The exported `BEDROCK_CHAT_ROUTE`/`BEDROCK_RESPONSES_ROUTE` used on their own drop without a note (documented in their JSDoc). (3) `bedrockRuntimeBaseUrl` appends `.cn` for `cn-*` regions. (4) Bedrock adopts `registerKeyedProvider` (review: fits — region/endpoint/guardrail are read from `prism.config` in the `create` closure; `offline: bedrockModels`, no `list`, so `keyedCatalog` answers the configured list or the re-stamped offline catalog as before).
    - Findings: (1) The criterion named only the unsupported-location/TTL throw; the tools-without-tools and system-without-prompt throws are the same per-turn failure class, so they were converted too and the criterion amended. The old tests `ergo_rejects_unsupported_explicit_cache_breakpoints` ("must not be silently ignored") and the `tool_choice: "none"` error assertion in `ergo_tools_checkpoint_handles_absent_system_and_disabled_tools` pinned the old behavior; the first is replaced by `bedrock_unsupported_breakpoint_is_dropped_with_a_note`, the second now asserts the request is sent with no cache options. The drop is not silent: the note is the signal. (2) The mantle host derived from a China region becomes `bedrock-mantle.cn-north-1.api.aws.cn`; AWS does not document a Mantle endpoint in the China partition, so it is unverified (Further Actions). (3) `guardrails_fail_closed_for_unsupported_routes_and_invalid_config` now asserts the mantle case throws at construction.
    - Tests: `anthropic_discovery_failure_falls_back_to_offline_catalog` (500 from `/v1/models`, custom id: the offline entry answers re-stamped, with `cache.kind`), `anthropic_max_catalog_bytes_bounds_discovery` (a 4 KiB page passes at 64 KiB, rejects at 64 bytes; through the package `maxCatalogBytes: 64` answers the offline list) — both fail with the old `index.ts` (checked by swapping in `HEAD`). `bedrock_unsupported_breakpoint_is_dropped_with_a_note` (both wires: four breakpoint sets complete, a supported system breakpoint next to a dropped one is kept, exactly two notes for four turns), `bedrock_package_notes_a_dropped_breakpoint_once` (two runs, one `warn` status note), `bedrock_guardrail_with_mantle_fails_at_setup` (`setup_failed`, message names both fields, no fetch), `bedrock_china_region_uses_the_cn_host`. anthropic 17 pass / 1 skip, bedrock 30 pass / 21 skip (live); `packages/providers` 398 pass, 0 fail, 52 skip; package and provider conformance pass for both. `provider-package`, `docs`, `host-builder-index` tests 86 pass. `bun run typecheck` clean; `biome lint` and `biome format` clean (the two remaining `organizeImports` assists in `bedrock/src/index.ts:34` and `live.test.ts` are pre-existing; the repo gate does not run them).
    - Baseline diff (`release.mjs gate --update-baseline`, `arnilo__prism-ai.txt`, additive only): `ListAnthropicModelsOptions` gains `readonly maxBodyBytes?: number`; `BedrockProviderOptions` gains `readonly note?: (level: "warn", message: string) => void`. The other rows in the regenerated file come from earlier tasks' uncommitted work. `api.json` regenerated after the docs edits; `host-builder-index --check` fresh. Gate reds are the pre-existing kernel budgets only (Task 3).
    - Sweep: none (no retired name).
    - Docs: `anthropic/README.md` (`transport` and `models` rows: discovery bound and offline fallback), `bedrock/README.md` (`region` row: China host; `guardrail` row and Guardrails section: mantle fails at setup; Ergo section: dropped breakpoints and the note), `packages/providers/CHANGELOG.md` Unreleased Fixed.

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun test --timeout=0 src/__tests__/provider-transport.test.ts src/__tests__/retry.test.ts src/__tests__/retry-defaults.test.ts src/__tests__/retry-http.test.ts src/__tests__/routed-provider.test.ts src/__tests__/systemone.test.ts src/__tests__/package-loader.test.ts src/__tests__/provider-package.test.ts src/__tests__/openai-chat-codec.test.ts src/__tests__/openai-responses-codec.test.ts src/__tests__/anthropic-messages.test.ts src/__tests__/provider-media.test.ts src/__tests__/credentials-redaction.test.ts src/__tests__/runtime-redaction.test.ts src/__tests__/pinned-fetch.test.ts src/__tests__/tool-result-content.test.ts`
- `bun run --filter @arnilo/prism-ai test`
- `bun run --filter @arnilo/prism-agent test`
- `bun scripts/host-builder-index.mjs --check`
- `bun scripts/retired-names.mjs --generate` and `bun test scripts/retired-names.test.mjs`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `bun run test`
- `bun scripts/release.mjs gate`

## Compromises Made

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
- (recorded by Task 3, 2026-12-13) A host-listed `transientCodes` entry is not consulted by the after-output finality check (`src/agent-session/session/provider-round.ts:320` calls `isTransientErrorInfo(info)` with the default table only), so a listed 409 that fails mid-stream ends the turn while the same 409 before output retries. Fix would need the `RetryPolicy` to expose a transience predicate. Priority: low (4xx after output began is rare).
- (recorded by Task 19, 2026-12-14) `bedrock` with a `cn-*` region and `endpoint: "mantle"` derives `https://bedrock-mantle.<region>.api.aws.cn`, which AWS does not document; verify the China partition's Mantle host (or fail setup for `cn-*` + mantle) when someone needs it. Priority: low.
- (recorded by Task 1, 2026-12-13) `budgetProviderMedia` does not run on the OpenAI Chat and Responses wires (`openai-chat.ts:348`, `:421`; `openai-responses.ts:326` send every image as a URL or data URL), so a long screenshot session on those routes has no item/byte budget. Medium priority; carry to the backlog at plan end.
