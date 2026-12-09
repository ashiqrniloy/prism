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

- [ ] Task 1: Phase review (read-only)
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

- [ ] Task 2: Stream readers cancel the body before releasing it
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

- [ ] Task 3: 408 and 425 are transient, `transientCodes` reaches a 4xx, and System One does not retry inside the kernel's retry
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

- [ ] Task 4: Credential resolution runs inside the request's abort envelope
  - Acceptance Criteria:
    - Functional:
      - A provider-kit helper `raceAbort(promise, signal)` rejects with `signal.reason` (or an `AbortError`) as soon as the signal aborts, and detaches its listener when the promise settles.
      - `createRoutedProvider.generate` (`routed-provider.ts:172`), the System One provider (`systemone-provider.ts:75`) and the Ollama native provider await the key through it.
      - The underlying resolution is not cancelled (the slot API has no signal); a shared refresh promise other turns wait on keeps running, so only the aborted turn leaves.
      - Scenario (read): a host's vault slot (or a token endpoint behind a package's `resolveApiKey`) never answers. Today the turn hangs, `agent.abort()` does not interrupt it, and every turn on that credential waits on the same promise. After the fix `abort()` ends the turn at once with the abort reason.
    - Performance: One listener per request.
    - Code Quality: One helper, used at three call sites; no per-package timeout.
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
      apiKey = await raceAbort(resolveProviderApiKey(options.apiKey, options.resolveApiKey, request), request.signal);
      ```
    - Files to Create/Edit:
      - `src/provider-kit/abort.ts` (new; or the existing abort helper module the review names), `src/provider-kit/index.ts` (export)
      - `src/provider-kit/routed-provider.ts`, `src/provider-kit/systemone-provider.ts`, `packages/providers/ollama-cloud/src/native.ts` (or its provider file)
      - `src/__tests__/routed-provider.test.ts`, `src/__tests__/systemone.test.ts`, the ollama-cloud test file: new cases
      - `scripts/compat-baseline/arnilo__prism.txt`: additive (`raceAbort`)
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `docs/provider-kit.md`, `CHANGELOG.md`
    - References:
      - providers P8 (kernel part; the `openai-codex` part is Task 18)
  - Test Cases to Write:
    - `stalled_key_resolution_is_aborted_by_the_run_signal`: a never-settling `resolveApiKey`; `abort()` ends `generate` with the abort reason within 50 ms. Fails while the await is bare.
    - `systemone_stalled_key_is_aborted`, `ollama_native_stalled_key_is_aborted`.
    - `shared_resolution_keeps_running_for_other_turns`.
    - `abort_is_not_classified_as_credential_error`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a provider-kit export; abort now interrupts key resolution
    - Docs pages to create/edit:
      - `docs/provider-kit.md`: `raceAbort`; custom providers await credentials through it
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 5: Kilo merges `data_collection` into the host's provider object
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

- [ ] Task 6: A failed catalog is not cached, and `registerKeyedProvider` falls back to the offline catalog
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
      - `src/packages/loader.ts`; `src/provider-kit/provider-package.ts`, `src/provider-kit/index.ts`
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

- [ ] Task 7: One HTTP error mapper with a hints table
  - Acceptance Criteria:
    - Functional:
      - `retry-http.ts` gains `providerHttpErrorMapper({ name, hints })`, returning a `mapHttpError(response, bodyText, secrets)` that prepends the hint for the status (a string, or a function of the body for the body-dependent cases), passes `parseRetryAfterMs(response.headers)`, and calls `providerHttpError`.
      - The packages whose mapper only adds hints use it: openrouter (`openrouter/src/provider.ts:60-74`), commandcode (`:104`), hyper (`:98`), litellm (`:82`), and ollama-cloud native and catalog errors (`native.ts:286`, `models.ts:389`), as the review confirms in (a). Kilo keeps its own mapper for the 402 link redaction and the 413 override (`kilo/src/provider.ts:125-155`) and builds its hint through the same table.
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

- [ ] Task 8: Chat calls without `index` stay separate; Ollama native ids do not repeat within a response
  - Acceptance Criteria:
    - Functional:
      - In `openAIChatEvents` (`src/provider-kit/codecs/openai-chat.ts:523-536`), a delta that brings a non-empty `id` different from the `id` already held for its index closes that call and starts a new accumulator. The new accumulator takes the next free index (one past the highest index seen), and the `tool_call_delta` event carries that index, so plan 243's per-index id assignment sees two calls.
      - A delta with no `id` keeps appending to the current accumulator of its index, as today.
      - Ollama native (`packages/providers/ollama-cloud/src/native.ts:195-196`, `:256`): a call without `id` gets `call_<n>`, where `n` counts every call in the response, not the position within one frame.
      - After plan 243 Task 2 the kernel assigns a session-unique id anyway; this task removes the repeated ids at their source so the kernel keeps the package's id and sets no `providerId` for them.
      - Scenario (probe `providers/codecs.ts`): a Chat stream sends two whole calls, `call_a` and `call_b`, each with arguments and no `index`. Today they merge into one call `call_b` whose arguments are the two JSON objects concatenated, reported with `argumentsError`. After the fix there are two calls with their own arguments.
      - Scenario (Ollama, read): when the wire sends no `id`, each call arriving in its own frame is `call_0_1`.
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

- [ ] Task 9: Responses tool results keep their images; Chat usage keeps reasoning tokens
  - Acceptance Criteria:
    - Functional:
      - `toInputItems` (`src/provider-kit/codecs/openai-responses.ts:262-285`): a tool message with images sends `function_call_output.output` as an array: one `input_text` with today's text, then one `input_image` per image (`data:` URL from the resolved bytes), when the model takes image input under the codec's `imageInput` rule; otherwise it appends the same omitted-image note the Messages codec uses (`OMITTED_TOOL_RESULT_IMAGE_NOTE`). A tool message without images serializes exactly as today (string `output`).
      - The Responses body resolves tool-result media through `resolveProviderMediaMessages`, as it does for user images.
      - `mapOpenAIChatUsage` (`src/provider-kit/openai-primitives.ts:76-92`) reads `completion_tokens_details.reasoning_tokens` and sets `metadata.reasoningTokens` when it is a positive number, as the Responses usage mapper does (`openai-responses.ts:577-587`).
      - Scenario (probe `providers/codecs.ts` case E): a `browser_screenshot` result with one image replayed on a Responses route. Today the model receives only the text, with no note that an image existed. After the fix it receives the image, or the note on a text-only model.
    - Performance: n/a — same media resolution as user images.
    - Code Quality: The omitted-image note is one exported constant shared by both codecs.
    - Security: Images stay inside the media bounds (plan 245 Task 4's budget applies to them like any other media block).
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
      - `src/provider-kit/codecs/openai-responses.ts`, `src/provider-kit/openai-primitives.ts`, `src/provider-kit/codecs/anthropic-messages.ts` (export the note constant from a shared module)
      - `src/__tests__/openai-responses-codec.test.ts`, `src/__tests__/openai-chat-codec.test.ts`: new cases (these files carry uncommitted Bedrock work today; rebase on what has landed)
      - `scripts/compat-baseline/arnilo__prism.txt`: additive if the note constant is exported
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

- [ ] Task 10: Media blocks are resolved once per session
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
      - `src/provider-kit/media.ts`, `src/content.ts` (parallel URL fetch inside `resolveMediaContentBlocks`, tentative: the review decides whether parallelism lives there or in the provider-kit wrapper)
      - `src/provider-kit/codecs/anthropic-messages.ts`, `src/provider-kit/systemone-provider.ts`, `packages/providers/ollama-cloud/src/native.ts`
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

- [ ] Task 11: Ollama structured output and line bounds keep a running byte count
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

- [ ] Task 12: Parallel tool results go to the Messages wire in one user message; the cache lookback is pinned by a test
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
      - `src/__tests__/anthropic-messages.test.ts`: new cases; golden bodies with parallel results updated (each listed in the task note)
      - `packages/providers/{kilo,opencode-go,hyper,commandcode}/src/__tests__/wire/*` fixtures with parallel results (tentative: only those the review finds)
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

- [ ] Task 13: A provided `allow` list is closed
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

- [ ] Task 14: `redactSecrets` redacts the longest secret first and short secrets only as whole tokens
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
      - `src/__tests__/credentials-redaction.test.ts`, `src/__tests__/runtime-redaction.test.ts`: new cases
      - `docs/credentials-and-redaction.md`, `CHANGELOG.md`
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

- [ ] Task 15: The SSRF guard decodes NAT64 and 6to4 addresses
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

- [ ] Task 16: Codec complexity — one tool-call accumulator, header assembly as a pure function
  - Acceptance Criteria:
    - Functional:
      - `createRoutedProvider.generate` (`routed-provider.ts:150-314`): header assembly (`:184-246`) moves into an exported-for-test pure function `assembleProviderHeaders(request, route, options, apiKey)`. It strips caller headers named `content-type`, `authorization`, `x-api-key`, `api-key`, `anthropic-version` **before** `extraHeaders`, route and affinity headers are applied, so a route can own them (today the strip runs after, `:219-231`); the provider's auth headers still win last.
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
      - `src/provider-kit/routed-provider.ts`, `src/provider-kit/codecs/{openai-chat,anthropic-messages,openai-responses}.ts`, `src/provider-kit/codecs/tool-accumulator.ts` (new)
      - `src/__tests__/routed-provider.test.ts`: the header-order case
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

- [ ] Task 17: Provider-kit duplicates and dead shims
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

- [ ] Task 18: `openai-codex` — token request timeout and abort, a sign-in that a stray callback cannot cancel (owner-gated)
  - Acceptance Criteria:
    - Functional:
      - **Owner confirmation point.** The task starts only after Task 1 (h) records the owner's confirmation that these items are fixed in `@arnilo/prism-ai/openai-codex` despite the 2026-11-13 first-party exclusion. Without it the task is marked `Dropped (owner): first-party exclusion` and nothing below is done.
      - `openai-codex/src/index.ts:127` passes the request's signal: `resolveApiKey: (request) => apiKey(request.signal, request)`.
      - `postForm` (`oauth.ts:248-258`) combines the caller's signal with its own 30 s timeout (`AbortSignal.any`), so a stalled token endpoint fails the refresh with a timeout error instead of hanging every turn on the shared refresh promise. A waiter that aborts leaves; the shared refresh keeps its own timeout.
      - The local callback server (`oauth.ts:444-451`): a request whose `state` does not match answers 400 and keeps waiting; only a matching callback, the paste fallback, the caller's abort, or the login timeout settles the login.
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
      - `scripts/compat-baseline/arnilo__prism-ai.txt`: the `openAICodexApiKey` options change (removal attributed to this task)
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

- [ ] Task 19: `anthropic` and `bedrock` — catalog fallback through the kit, Bedrock request-shape checks at setup (owner-gated)
  - Acceptance Criteria:
    - Functional:
      - **Owner confirmation point.** As Task 18, for `@arnilo/prism-ai/anthropic` and `@arnilo/prism-ai/bedrock`. Without it the task is dropped and its items go to `## Further Actions`.
      - `anthropic/src/index.ts:73-104` uses `registerKeyedProvider` (Task 6) with `offline: anthropicModels`, so a failed `GET /v1/models` falls back to the offline catalog instead of an empty one (providers P11), and `transport.maxCatalogBytes` bounds `listAnthropicModels` (`anthropic/src/models.ts:130-155`).
      - `bedrock`: an unsupported cache breakpoint on the Ergo routes is dropped with a once-per-provider `warn` note instead of throwing on every turn (`bedrock/src/provider.ts:12-24`); `guardrail` with `endpoint: "mantle"` fails `createAgent` at setup naming both fields, instead of every request (`:134-138`); `cn-*` regions get `https://bedrock-runtime.<region>.amazonaws.com.cn` (`bedrock/src/models.ts:13-22`).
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
