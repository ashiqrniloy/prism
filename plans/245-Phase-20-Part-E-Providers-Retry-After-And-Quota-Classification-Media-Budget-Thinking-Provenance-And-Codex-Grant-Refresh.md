# Phase 20 Part E — providers: Retry-After and quota classification, a media budget, thinking provenance, and the Codex grant refresh

## Objectives

- Make `Retry-After` reach the retry policy for every provider package that builds its error with `providerHttpError` (providers P1). Only `httpStatusError` sets `error.retryAfterMs` (`src/provider-kit/transport.ts:99-106`); `providerHttpError` writes the hint into the message text only (`src/provider-kit/retry-http.ts:36-55`). Probe `providers/retry-after.ts`: a 429 with `retry-after: 30` gives `delayMs: 30000` on the default path and `retryAfterMs: undefined, delayMs: 500` on kilo, litellm, openrouter, commandcode and ollama-cloud; all four attempts are spent in about 3.5 s and the turn fails.
- Stop a 429 being classed `quota` (never retried) because its body contains the word "quota" (providers P2). `QUOTA_BODY` runs over the whole message, which is the response body (`transport.ts:35-36`, `:67`). Probe `providers/classify.ts`: an Azure OpenAI per-minute limit ("…Please retry after 6 seconds… https://aka.ms/oai/quotaincrease", `retry-after: 6`) and a Gemini `RESOURCE_EXHAUSTED (e.g. check quota)` are both `quota, retry: false`.
- Stop the 33rd image in a session's history from failing every later turn on the Messages and Ollama native wires (providers P3).
- Stop the Anthropic codec from replaying another provider's encrypted or signed reasoning, and from sending an empty text block (providers P4).
- Stop a ChatGPT grant from being lost when two processes refresh it at once, and let the refreshed grant be written back for the principal it was read for (providers P5).

## Expected Outcome

- Every provider error built by `providerHttpError` carries `retryAfterMs` as a property, so `errorToErrorInfo` and the default retry policy pace a retry exactly as on the default path.
- A 429 is `rate_limited` unless structured evidence says quota: a known quota code in the body's `code`/`type` (or the provider's `errorCode`), or one phrase from a short fixed list. A 429 that carries `Retry-After` is always `rate_limited`. The bare word "quota" decides nothing.
- When a request's history holds more media blocks than the request budget (32 items, 32 MiB by default), the oldest media blocks are replaced in the provider view by a one-line text note, in steps of a quarter of the item cap, so the turn goes through and the cached prefix changes once per step, not once per turn. The stored branch is not changed.
- Thinking blocks record the provider that produced them. The Anthropic codec replays `redacted_thinking` data and signed `thinking` only for blocks produced by the request's own provider, drops the rest, and omits an assistant message left with no blocks instead of sending `{ type: "text", text: "" }`.
- `PackageAPI.credentials.store` and `delete` accept the provider request as an optional last argument, as `resolve` already does, so a slot's `CredentialContext` names the session and principal on a write. The `openai-codex` refresh writes back with the request, and a `refresh_token_reused`/`invalid_grant` answer is followed by a bounded re-read with backoff before the grant is declared dead.

This plan implements roadmap **Phase 20 Part E** (entry written by plan 241 Task 2; Phase 20 is not in `roadmap.md` until that task lands). It changes kernel contracts — a new optional `ThinkingContent.provider`, an optional argument on `PackageAPI.credentials.store`/`delete`, a provider-kit media helper, and the failure classification rule — so **Task 1 is the phase review**. Ships in 0.15.0; this plan bumps no version and publishes nothing (plan 252 does). Tasks 4 and 5 edit the provider-round ingestion block that plan 243 Task 2 also edits; run this plan after 243. Plan 254 (principal-aware credentials, Phase 21) builds on Task 6's `store`/`delete` argument and must not add a second one. Owner note: on 2026-11-13 the owner excluded first-party provider packages (Anthropic, OpenAI, Gemini, Bedrock, Vertex, Azure) from Phase 19. Tasks 2–5 change only the kernel provider-kit and non-first-party packages (their codec changes reach the `anthropic` and `bedrock` packages without editing them). **Task 6 edits the `openai-codex` package**; the owner's 2026-12-05 instruction ("all critical and high findings ship in 0.15.0") overrides the 2026-11-13 exclusion for providers P5 only, and Task 6 opens with an owner confirmation point. The probe scripts are in `code-reviews/2026-12-05-non-memory/probes/providers/` (git-ignored); each task restates its scenario and turns the probe into a named test first.

Cost knobs: none added. Task 3 can turn a failed turn into up to `maxAttempts` (default 4) retries of a 429 that is in fact a quota; the README of each provider and `docs/models.md` state that trade-off.

## Tasks

- [x] Task 1: Phase review (read-only)
  - Notes (executed 2026-12-07):
    - All four probes reproduce at HEAD (`retry-after.ts`: default `delayMs: 30000`, kilo/litellm/openrouter/commandcode/ollama `retryAfterMs: undefined, delayMs: 500`; `classify.ts`: Azure and Gemini 429 `quota, retry: false`; `media-cap.ts`: 33 screenshots → `too_many_items`, `failureClass: unknown`; `codecs.ts`: Codex `{provider:"openai-codex",item}` sent as `redacted_thinking`, unsigned-only turn sent as `[{type:"text",text:""}]`).
    - **(a) Classification.**
      - `classifyProviderFailure` (`src/provider-kit/transport.ts:64-81`) is called by `httpStatusError` (`transport.ts:104`), `providerHttpError` (`retry-http.ts:48-53`), `providerError` (`src/models/events.ts:154`, only when the `ErrorInfo` carries no class) and the Anthropic stream error path (`anthropic-messages.ts:235-236`, `unknown` → `permanent`). `QUOTA_BODY` (`transport.ts:35-36`) is read at `:67` (429) and `:80` (no status).
      - `failureClass` readers: `src/models/retry.ts:62`, `:98-100` (`NEVER_RETRIED`, then `transient`/`rate_limited`); `errorToErrorInfo` (`src/redaction.ts:164-187`, copies `failureClass` and a finite `retryAfterMs ≥ 0` via `readErrorRetryAfterMs` `:201-205`); context-overflow recovery reads `info.failureClass === "context_overflow"` at `src/agent-session/session/provider-round.ts:287` (`src/agent-session/context-overflow.ts` only defines the error, `:23`); `openai-codex/src/errors.ts:66-67` (appends `USAGE_LIMIT_NOTE` only when `quota`); `kilo/src/provider.ts:150` (413 override); ag-ui mapper `packages/hosts/ag-ui/src/ag-ui-mapper.ts:361` (pass-through). The model-router (`packages/extensions/model-router`) reads no `failureClass`; it fails over on thrown errors in its `model.call` around-hook.
      - `providerHttpError` callers and `retryAfterMs`: kilo `provider.ts:142-147`, litellm `:82-86`, openrouter `:69-74`, commandcode `:104-109`, ollama-cloud `native.ts:286-291` and `models.ts:389-394` pass `parseRetryAfterMs(response.headers)`; hyper `provider.ts:98-105` passes it only for `RETRYABLE_STATUSES`; System One `systemone.ts:339-343` takes only the message and keeps its own `retryAfterMs` on its error classes; `openai-codex/src/errors.ts:65` passes none (Task 6).
      - Pinned quota fixtures (all must stay `quota`): `src/__tests__/provider-transport.test.ts:59-61` (`{"error":{"code":"GoUsageLimitError"}}`, "weekly limit reached…", "session limit reached…" at 429), `provider-events.test.ts:100,109` and `run-ledger.test.ts:403,414-418` (bare message `GoUsageLimitError <secret>` at 429), `openai-chat-codec.test.ts:71` ("You exceeded your current quota"), `openai-responses-codec.test.ts:377` (no-status frame, `subscription_sharing_usage_limit_exceeded`), `commandcode.test.ts:221-222` ("insufficient quota for this key", with a space), `ollama-cloud.test.ts:316` ("weekly limit reached…"), `openrouter.test.ts:139` (429 "Free daily limit exceeded" — quota only because the package's hint `Daily quota exhausted.` (`openrouter/src/provider.ts:68`) contains "quota"), `openai-codex/src/__tests__/package.test.ts:192-197`, `:234-253`. Class-only cases (`retry.test.ts:78-80`, `retry-defaults.test.ts:150`) build `ErrorInfo` directly and are unaffected.
      - Task 3 assumed literal phrases and a JSON parse of "the body part"; the code does separator-tolerant matching, two fixtures only match that way ("insufficient quota", "GoUsageLimitError"), one matches only through the bare word ("Daily quota exhausted."), and the message often has a package hint before the body (kilo, openrouter, commandcode, litellm, ollama), so no clean JSON part exists; Task 3 changes to: separator-tolerant phrases plus `daily limit`/`daily quota`, `GoUsageLimitError` in the code set, codes read by a bounded token regex over the message (and `errorCode`), not `JSON.parse`.
      - Task 3 assumed "Retry-After wins" is safe; once Task 6 makes Codex errors carry `retryAfterMs`, a Codex usage-limit 429 with a `Retry-After` header would become `rate_limited` and lose `USAGE_LIMIT_NOTE` (`errors.ts:67`); Task 3 changes to: a structured quota code wins first, then `Retry-After`, then the phrase list.
      - Pre-existing bug found: `providerHttpError` defines `failureClass` non-writable and non-configurable (`retry-http.ts:48-53`), and kilo then redefines it to `permanent` on a 413 (`kilo/src/provider.ts:148-151`). When the 413 body matches the overflow regex ("prompt is too long"), the first classification is `context_overflow` and the redefine throws `TypeError: Attempting to change value of a readonly property` (reproduced with `bun`). Task 2 assumed no per-package change; Task 2 changes to: `providerHttpError` takes an optional `failureClass` override in its decision fields, and kilo passes `permanent` for a 413 instead of redefining.
    - **(b) Media.**
      - `resolveProviderMediaMessages` (`src/provider-kit/media.ts:102-111`) has three callers: Anthropic Messages body (`anthropic-messages.ts:139`), Ollama native body (`ollama-cloud/src/native.ts:54`), System One (`src/provider-kit/systemone-provider.ts:78`). It counts top-level media blocks of every message, tool messages included, and then `resolveMediaContentBlocks` (`src/content.ts:233-251`) runs `assertMediaBlocksWithinBounds` (`:174-198`, item count `:180-182`, inline bytes `:185-192`) and the fetched-bytes budget (`:243-246`). `resolveMediaContentBlock` (`:225-230`) has no caller outside the root export.
      - No other codec enforces a media count: Chat (`openai-chat.ts:342-349`, `:421`) and Responses (`openai-responses.ts:328`) pass image URLs/data without resolving.
      - Tool-result images: Anthropic renders them in `tool_result.content` (`anthropic-messages.ts:353-377`), or as `OMITTED_TOOL_RESULT_IMAGE_NOTE` when the model takes no images — but those images are still resolved and counted, so a non-vision model can hit `too_many_items` with images it never sends.
      - Task 4 assumed the budget call goes "before `resolveProviderMediaMessages`"; the Anthropic code builds the cache plan from `request.messages` (`:127`) and attaches `cache_control` (`:133-137`) before resolving at `:139`, so a block replaced after that loses or misplaces its marker and the plan no longer matches the body; Task 4 changes to: budget once at the top of the body builder and use the budgeted messages for the cache plan, `applyCacheControl` (and `hooks.applyCacheControl`, given `{ ...request, messages }`), resolution and serialization. The same applies to Ollama (`native.ts:54` resolves and `:73` serializes `request.messages`) and System One (`systemone-provider.ts:78-79`, `compileSystemOneState(request.messages, media)`).
    - **(c) Thinking.**
      - Producers: Anthropic stream (`anthropic-messages.ts:275-285` redacted `data`, `:302-307` signature as a later `providerThinkingDelta("", signature)`); Chat `reasoning_details` (`openai-chat.ts:570-578`: every entry gets `data` = entry JSON, `signature` = whole list JSON, `redacted` for `reasoning.encrypted`); Responses `reasoningBlock` (`openai-responses.ts:524-530`, `data` = `{ provider, item }`, provider is the routed provider's `options.id`, `routed-provider.ts:99`, `:289`).
      - Consumers: Anthropic `:384-392` (replays any `redacted` block's `data` and any signed block, no provider check) and `:410-413` (empty assistant → `[{type:"text",text:""}]`); Chat `reasoning_content` (`openai-chat.ts:372-375`, text only) and `reasoning_details` (`:376-377`, `replayReasoningDetails` `:665-684`: any `data` that parses as a JSON object is sent, then any `signature` that parses as an array); Responses `replayReasoningItem` (`openai-responses.ts:291-296`, `:342-352`, checks `data.provider`).
      - The Chat leak the plan left open is reachable: a Codex block's `data` (`{provider, item}`) parses as an object and is sent as a `reasoning_details` entry on the openrouter (`openrouter/src/provider.ts:90`), kilo (`:184`) and commandcode (`:54`) Chat routes. Task 5 changes to: the Chat `reasoning_details` replay applies the same `part.provider === request.model.provider` rule (legacy blocks: drop a `data` that parses as Responses reasoning data), so the Security line ("never sent to another vendor") holds.
      - Ingestion and coalescing: `provider-round.ts:446-460` turns each `content_delta` into a block and `pushCoalescedContent` (`:49-53`) merges it via `mergeContentBlocks` (`src/agent-session/coalesce.ts:16-35`), which rebuilds a thinking block as `{ type, text, signature? }` — it drops any other field, so `coalesce.ts` must change (not tentative).
      - Task 5 assumed stamping `request.model.provider` at ingestion; the model-router is a `model.call` around-hook (`packages/extensions/model-router/src/around.ts`) that sends the turn to another model, so the outer request's provider is not the one that answered; and an Anthropic signature arrives as a later delta merged into an unsigned block. Task 5 changes to: stamp inside the kernel's `call(target, request)` closure (`provider-round.ts:421-422`), from the inner `request.model.provider`, on every thinking block that call yields; `mergeContentBlocks` keeps `provider` and does not merge thinking blocks with different `provider`.
    - **(d) Credential writes.**
      - `PackageAPI.credentials.store?(ref, secret)` / `delete?(ref)` (`src/packages/api.ts:234`, `:236`); loader per-package members (`src/packages/loader.ts:1234-1246`) call `writeCredentialRef` (`:846-860`), which passes `{ package: owner }` to the slot (`:853`, `:859`); `callerContext` (`:825-829`) already does what Task 6 needs.
      - Writers: `openai-codex` (setup slot `index.ts:96-106` drops any request on `store`/`delete`; per-call slot `oauth.ts:691-701` binds `resolve` to the request but `store`/`delete` unbound; `persist` `:635-640`; `refreshGrant` `:642-680`, single immediate re-read `:655-660`; login writes `:603`, `:746`, `:758` through the host's login context); kilo writes through the host login context only (`kilo/src/auth.ts:314`, `:327`); MCP OAuth writes through `slot.store`/`delete` without a request (`packages/extensions/mcp/src/oauth-state.ts:86`, `:104`) — unchanged by an optional argument, still `{ package }` (plan 254's ground).
      - Docs: `docs/credentials-and-redaction.md:54` ("`store` and `delete` keep the `{ package }` context") and `:61` (the per-ref workaround); `docs/packages.md:129`.
      - Task 6 as written holds; `refreshGrant` already receives the call's `signal` on `attempt` (`oauth.ts:707`), so the backoff can abort on it.
    - **(e) Owner confirmation for Task 6:** confirmed 2026-12-07 — asked "Do you confirm P5 is fixed in `openai-codex` in 0.15.0 anyway?", owner answered "Confirm". Task 6 runs.
    - **Security.** No change makes a 401/403 retryable: the 401/403 → `auth` branch (`transport.ts:66`) precedes the 429 branch Task 3 edits, and the retry policy checks `NEVER_RETRIED` (`retry.ts:98`) before it reads `retryAfterMs` (`:76-80`), so a `Retry-After` on an auth failure (all callers but hyper pass it on any status) is never used.
  - Acceptance Criteria:
    - Functional: The task note records, citing `file:line`:
      - (a) **Classification.** Every caller of `classifyProviderFailure` (`transport.ts:59-80`) and every reader of `failureClass` (`src/models/retry.ts:62`, `:91-99`; context-overflow recovery in `src/agent-session/context-overflow.ts`; model-router), every `providerHttpError` caller (`kilo/src/provider.ts:142`, `litellm/src/provider.ts:82`, `openrouter/src/provider.ts:69`, `commandcode/src/provider.ts:104`, `hyper/src/provider.ts:98`, `ollama-cloud/src/native.ts:286`, `ollama-cloud/src/models.ts:389`, `openai-codex/src/errors.ts:65`, `src/provider-kit/systemone.ts:339`), and which pass `retryAfterMs` (all but `openai-codex`). The quota bodies and codes the shipped provider tests pin (`openai-codex/src/__tests__/package.test.ts:195`, `:234-253`, and the `quota` cases in `src/__tests__/retry.test.ts`, `retry-defaults.test.ts`, `provider-transport.test.ts`, the ollama-cloud, openrouter and commandcode suites).
      - (b) **Media.** Every caller of `resolveProviderMediaMessages` (`anthropic-messages.ts:136`, `ollama-cloud/src/native.ts:54`) and of `resolveMediaContentBlocks` (`src/content.ts:228-250`); whether any other codec enforces a media count; where tool-result images are rendered (`anthropic-messages.ts:360-377`).
      - (c) **Thinking.** Each producer of a thinking block with `signature`, `redacted` or `data` (`anthropic-messages.ts` stream, `openai-chat.ts:557-569`, `openai-responses.ts:515-530`), each consumer that replays them (`anthropic-messages.ts:384-392`, `openai-chat.ts:372-378`, `:660-672`, `openai-responses.ts:293`, `:340-350`), the kernel ingestion and coalescing of thinking (`provider-round.ts:444-456`, `src/agent-session/coalesce.ts`), and which provider id each route passes its codec (`routed-provider.ts:278-300`).
      - (d) **Credential writes.** `PackageAPI.credentials.store`/`delete` (`src/packages/api.ts:229-235`), the loader's write path (`src/packages/loader.ts:846-861`, `:1233-1245`) and `callerContext` (`:825-829`); every package that writes (`openai-codex/src/index.ts:96-106`, `oauth.ts:603`, `:636-640`; `kilo/src/auth.ts:314`, `:327`, which writes through the host login context, not the package API); `docs/credentials-and-redaction.md:54`, `:61`.
      - (e) **Owner confirmation for Task 6** recorded: the date and words of the owner's confirmation that P5 is planned in the `openai-codex` package despite the 2026-11-13 exclusion, or "not confirmed", in which case Task 6 is dropped and P5 goes to `## Further Actions` at plan end.
    - Performance: n/a — read-only.
    - Code Quality: Each finding that changes Tasks 2–6 is written as "Task N assumed X; the code does Y; Task N changes to Z".
    - Security: Records whether any classifier change can make a 401/403 retryable (it must not).
  - Approach:
    - Documentation Reviewed:
      - `code-reviews/2026-12-05-non-memory/areas/providers.md` P1–P5 (and P7, P8, P11, C1 which plan 257 carries)
      - `docs/models.md` (retry), `docs/provider-kit.md:240-250`, `:490-525`, `docs/credentials-and-redaction.md`, `docs/limits.md:49`
    - Options Considered:
      - No review, because each fix is local — rejected: Tasks 5 and 6 add contract surface, and (a) decides which existing tests encode the old quota rule.
    - Chosen Approach:
      - Read, record, confirm or re-cut Tasks 2–6.
    - API Notes and Examples:
      ```bash
      timeout 60 graft callers classifyProviderFailure --depth all
      timeout 60 graft callers resolveProviderMediaMessages --depth all
      timeout 60 graft grep "credentials.store"
      ```
    - Files to Create/Edit:
      - `plans/245-…md`: the task note only
    - References:
      - providers P1, P2, P3, P4, P5
  - Test Cases to Write:
    - none — read-only
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — the review changes no behavior
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 2: `Retry-After` reaches the retry policy through `providerHttpError`
  - Notes (executed 2026-12-07):
    - `providerHttpError` (`src/provider-kit/retry-http.ts:44-67`) sets `retryAfterMs` as a read-only, enumerable, non-configurable property when `decision.retryAfterMs` is finite and ≥ 0, before it classifies; the message keeps `retry_after_ms=`. `RetryDecisionFields` (module-private) gains optional `failureClass`, used instead of `classifyProviderFailure`'s answer.
    - Kilo (`kiloHttpError`, `packages/providers/kilo/src/provider.ts`) passes `failureClass: "permanent"` for a 413 in the decision and no longer redefines the property (the old redefine threw `TypeError` on a 413 body matching the overflow regex).
    - No other package needed a change; nothing in the tree writes `retryAfterMs` onto a `providerHttpError` error afterwards (checked: only `httpStatusError` and the System One classes set it, on their own errors), so the read-only property breaks no caller.
    - Tests: `src/__tests__/retry-http.test.ts` — `provider_http_error_carries_retry_after_ms`, `retry_after_over_the_bound_is_not_retried`, `provider_http_error_skips_non_finite_or_negative_hints`, `provider_http_error_failure_class_override_wins`. Per package, through the provider with a fetch stub answering 429 + `retry-after: 30` and the default policy's decision (`{ retry: true, delayMs: 30000 }`; the decision is pure, so no fake clock was needed): `kilo_429_retry_after_is_honored`, `litellm_…`, `openrouter_…`, `commandcode_…`, `ollama_429_retry_after_is_honored`; plus `kilo_413_overflow_body_is_permanent_without_throwing`. The per-package tests are in each package's main suite (`kilo.test.ts`, `litellm.test.ts`, `openrouter.test.ts`, `commandcode.test.ts`, `ollama-cloud.test.ts`).
    - Docs: `docs/provider-kit.md` (the `parseRetryAfterMs` paragraph now states what both builders set and the `failureClass` override); `CHANGELOG.md` and `packages/providers/CHANGELOG.md` `## [Unreleased]` Fixed entries. `packages/hosts/host-builder/data/api.json` regenerated (the doc edit adds `docs/provider-kit.md` to one error's doc refs; content hash only).
    - Checks: `bun run typecheck` green; `retry-http`, `provider-transport`, `retry`, `retry-defaults`, `provider-kit` suites and the kilo, litellm, openrouter, commandcode, ollama-cloud, hyper, openai-codex package suites green (338 pass); `docs.test.ts` green; `host-builder-index --check` fresh; host-builder suite green. No export moved, so no baseline diff; no retired name, so no sweep.
    - Finding for Task 3: a `providerHttpError` error now carries `retryAfterMs` before classification, so Task 3's "`rate_limited` when the error carries `retryAfterMs`" branch reads it directly. Hyper passes the hint only for `RETRYABLE_STATUSES`; every other caller passes it on any status (unchanged; 401/403 → `auth` is checked first).
  - Acceptance Criteria:
    - Functional:
      - `providerHttpError` sets `retryAfterMs` on the returned error when `decision.retryAfterMs` is a finite number ≥ 0 (enumerable, like `code`), before it classifies, so `errorToErrorInfo` copies it and `createDefaultRetryPolicy` (`src/models/retry.ts:73-80`) uses it as the delay.
      - The message keeps `retry_after_ms=` for humans.
      - Kilo, litellm, openrouter, commandcode, hyper and ollama-cloud already pass the parsed header and need no change; `openai-codex` (`errors.ts:65`) passes none and is fixed in Task 6.
      - The System One error classes keep their own `retryAfterMs` (`systemone.ts:339-344`).
      - (Task 1 finding) The decision fields take an optional `failureClass` override, applied instead of the classifier's answer; kilo passes `permanent` for a 413 (`kilo/src/provider.ts:142-151`) instead of redefining the non-configurable property, which today throws `TypeError` when a 413 body matches the overflow regex.
      - Scenario (probe `providers/retry-after.ts`): a fetch stub answers 429 with `retry-after: 30`, then 200. Today the five packages retry after about 500 ms and spend all attempts; after the fix each waits 30,000 ms (a fake clock in the test).
    - Performance: n/a — one property.
    - Code Quality: One change in the shared builder; the only per-package change is kilo's 413 override (Task 1).
    - Security: The hint stays bounded by `maxRetryAfterMs` (default 60 s): a longer hint fails the turn at once (`retry.ts:77-80`).
  - Approach:
    - Documentation Reviewed:
      - `src/provider-kit/retry-http.ts:14-55`; `src/provider-kit/transport.ts:96-106`; `src/models/retry.ts:63-87`
    - Options Considered:
      - Have every package call `httpStatusError` instead — rejected: the packages need their own hint text and error codes, which is why `providerHttpError` exists.
    - Chosen Approach:
      - Set the property in the shared builder.
    - API Notes and Examples:
      ```ts
      const error = providerHttpError("Kilo", { status: 429, code: 429, retryAfterMs: 30_000 }, body, secrets);
      error.retryAfterMs; // 30000
      ```
    - Files to Create/Edit:
      - `src/provider-kit/retry-http.ts`; `packages/providers/kilo/src/provider.ts` (413 override)
      - `src/__tests__/provider-transport.test.ts` (or `retry.test.ts`): new cases
      - `packages/providers/kilo/src/__tests__/*`, `litellm`, `openrouter`, `commandcode`, `ollama-cloud`: one end-to-end case each in the existing suites (tentative file names, chosen by the executor from each package's provider test)
      - `CHANGELOG.md`; `packages/providers/CHANGELOG.md`
    - References:
      - providers P1; probe `providers/retry-after.ts`; plan 227 (the default-path fix this completes)
  - Test Cases to Write:
    - `provider_http_error_carries_retry_after_ms` (probe first): fails without the property.
    - `kilo_429_retry_after_is_honored`, and the same for litellm, openrouter, commandcode, ollama-cloud: the policy's decision has `delayMs: 30000`.
    - `retry_after_over_the_bound_is_not_retried`.
    - `kilo_413_overflow_body_is_permanent_without_throwing`: throws `TypeError` today.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — retry pacing for six packages
    - Docs pages to create/edit:
      - `docs/provider-kit.md`: `providerHttpError` sets `retryAfterMs`
      - `CHANGELOG.md`, `packages/providers/CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 3: A 429 is a rate limit unless structured evidence says quota
  - Notes (executed 2026-12-07):
    - `src/provider-kit/transport.ts`: `QUOTA_BODY` deleted; new module-private `QUOTA_CODES`, `QUOTA_CODE_SUFFIX` (`_usage_limit_exceeded`), `QUOTA_PHRASES`, `BODY_CODE_TOKEN` (`"code"`/`"type"` string values), `MESSAGE_CODE_TOKEN` (`code=<token>`), `MAX_QUOTA_SCAN_CHARS` (= `DEFAULT_MAX_RESPONSE_BODY_BYTES`). A 429 is `quota` on a code (`errorCode` property or a token in the first 64 KiB of the message), else `rate_limited` with a finite `retryAfterMs ≥ 0`, else `quota` on a phrase, else `rate_limited`. The no-status path is `quota` on a code or a phrase. 401/403, overflow and status rules unchanged.
    - `providerHttpError` sets `decision.errorCode` as a read-only, **non-enumerable** property (so serialized errors and `ErrorInfo` keep their shape; the code is also in the message as `code=`).
    - Phrase list as amended by Task 1; `billing (limit|quota)` from the old regex is gone (its structured form `billing_hard_limit_reached` is in the code set).
    - Tests: `src/__tests__/provider-transport.test.ts` `describe("429 quota rule (plan 245 Task 3)")` — the eight listed cases; the Azure and Gemini cases run the probe's scenario through `httpStatusError`, `providerError` and the default policy (Azure: `{ retry: true, delayMs: 6000 }`). No case added to `retry.test.ts`: the policy decision is asserted in the transport cases.
    - Every pinned quota fixture from Task 1 (a) stayed green unchanged: `provider-transport`, `provider-events`, `run-ledger`, `openai-chat-codec`, `openai-responses-codec`, `retry`, `retry-defaults`, `retry-http`, `provider-kit*`, `anthropic-messages` and all `packages/providers` suites (483 pass).
    - Docs: `docs/provider-kit.md` (failure-class table split into code / `Retry-After` / phrase rows, the order and cost paragraph, the OpenRouter line), `docs/models.md` (retry section: the rule and its cost), `CHANGELOG.md`, `packages/providers/CHANGELOG.md`. `docs.test.ts` green; `host-builder-index --check` fresh (no regeneration needed). `bun run typecheck` green. No export changed (no baseline diff), no retired public name (no sweep).
    - Finding for Task 6: once `openAICodexHttpError` passes `retryAfterMs`, its usage-limit 429 stays `quota` because `openAICodexErrorCode` already passes the `*_usage_limit_exceeded` code as `errorCode` (pinned by `quota_code_wins_over_retry_after`).
  - Acceptance Criteria:
    - Functional:
      - For status 429, `classifyProviderFailure` returns:
        - `quota` when the error's `errorCode` property, the message's `code=<token>`, or a `"code"`/`"type"` string value in the message (read by a bounded token regex, `/"(?:code|type)"\s*:\s*"([A-Za-z0-9_.:-]{1,64})"/g`, over at most the existing 64 KiB; not `JSON.parse`, because kilo, openrouter, commandcode, litellm and ollama put a hint before the body) is in a fixed set: `insufficient_quota`, `quota_exceeded`, `billing_hard_limit_reached`, `usage_limit_reached`, `GoUsageLimitError`, and any code ending in `_usage_limit_exceeded` (Task 1: structured quota evidence wins over `Retry-After`, so a Codex usage-limit 429 that carries the header stays `quota` once Task 6 passes it);
        - else `rate_limited` when the error carries `retryAfterMs`;
        - else `quota` when the message matches one separator-tolerant phrase (`[\s_-]*` between words, case-insensitive) of a fixed list: `insufficient quota|credit|balance`, `exceeded your current quota`, `usage limit` (also matches a bare `GoUsageLimitError`), `weekly limit`, `session limit`, `daily limit`, `daily quota` (OpenRouter's own hint, `openrouter/src/provider.ts:68`);
        - else `rate_limited`.
      - The no-status path (a 200 stream whose error frame reports a plan limit, `transport.ts:78-80`) uses the same code set and phrase list, so the Codex usage limit is still `quota` (`openai-codex/src/__tests__/package.test.ts:234-253` stays green).
      - `providerHttpError` sets `errorCode` on the error when `decision.errorCode` is given, so the classifier reads it.
      - 401/403 stay `auth`; context overflow and the 5xx rule are unchanged. 408/425 and `transientCodes` for 4xx are providers P7 (plan 257) and are not changed here.
      - Scenario (probe `providers/classify.ts`): the Azure per-minute body with `retry-after: 6` and the Gemini `RESOURCE_EXHAUSTED (e.g. check quota)` body each classify `rate_limited` and the default policy retries them; `{"error":{"code":"insufficient_quota"}}` stays `quota`.
    - Performance: Two bounded token regexes and one phrase regex over at most 64 KiB of the message, for a 429 or a no-status failure only (no `JSON.parse`, Task 1).
    - Code Quality: The code set and phrase list are named constants next to `QUOTA_BODY`, which is deleted (it was module-private; no sweep).
    - Security: A misclassified quota now costs at most `maxAttempts` requests instead of failing at once; documented. No status other than 429 changes class.
  - Approach:
    - Documentation Reviewed:
      - `src/provider-kit/transport.ts:35-80`; `src/models/retry.ts:46-99`; `src/provider-kit/retry-http.ts:23-28` (`parseErrorBody`)
      - `openai-codex/src/errors.ts:30-70` (`openAICodexErrorCode`)
    - Options Considered:
      - Run the regex over the first 256 bytes only — rejected: Azure puts the word "quota" in its first sentence's link.
      - Never class a 429 as quota — rejected: OpenAI `insufficient_quota` and the Codex plan limit would then burn four attempts every turn.
    - Chosen Approach:
      - Structured quota code first, then `Retry-After`, then a short phrase list (order amended by Task 1).
    - API Notes and Examples:
      ```ts
      classifyProviderFailure(Object.assign(new Error("429 … quotaincrease"), { code: 429, retryAfterMs: 6000 })); // "rate_limited"
      classifyProviderFailure(Object.assign(new Error('429 {"error":{"code":"insufficient_quota"}}'), { code: 429 })); // "quota"
      ```
    - Files to Create/Edit:
      - `src/provider-kit/transport.ts`, `src/provider-kit/retry-http.ts`
      - `src/__tests__/provider-transport.test.ts`, `src/__tests__/retry.test.ts`: new cases. Every existing `quota` assertion listed in Task 1 (a) stays as written and must stay green unchanged (`provider-transport`, `provider-events`, `run-ledger`, `openai-chat-codec`, `openai-responses-codec`, commandcode, ollama-cloud, openrouter, openai-codex suites)
      - `docs/models.md` (retry section), `CHANGELOG.md`
    - References:
      - providers P2; probe `providers/classify.ts`
  - Test Cases to Write:
    - `azure_per_minute_429_is_rate_limited` (probe first): fails with the old regex.
    - `gemini_resource_exhausted_429_is_rate_limited`.
    - `insufficient_quota_code_is_quota`.
    - `codex_usage_limit_frame_is_still_quota`.
    - `retry_after_wins_over_quota_words`.
    - `quota_code_wins_over_retry_after`.
    - `hinted_body_codes_are_read`: an openrouter-style hint before `{"error":{"code":"insufficient_quota"}}` is `quota`.
    - `auth_statuses_are_unchanged`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — which 429s are retried
    - Docs pages to create/edit:
      - `docs/models.md`: the quota rule and its cost (up to `maxAttempts` retries of a misread quota)
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 4: The oldest media leave the provider view when a request is over its media budget
  - Notes (executed 2026-12-07):
    - `budgetProviderMedia(messages, { bounds? })` and `BudgetProviderMediaOptions` (`bounds: Pick<MediaContentBounds, "maxItems" | "maxRequestBytes">`) in `src/provider-kit/media.ts`, exported through `export * from "./media.js"` (no `index.ts` edit needed). It counts top-level media blocks of every role (same predicate as `resolveProviderMediaMessages`), sums inline bytes with `estimateInlineMediaBytes` (`src/content.ts`, now `export`ed from the module but not from the root `src/index.ts`, which lists names), and omits the oldest `k` blocks, `k` the smallest multiple of `step = max(1, floor(maxItems / 4))` that fits both budgets. Within budget it returns the input array itself (byte-identical bodies for every request that fits).
    - Call sites: `anthropicMessagesBody` budgets first and uses the view for `resolvePromptCachePlan`, `applyCacheControl`, `hooks.applyCacheControl` (given `{ ...request, messages }` only when the view differs), resolution and serialization; `ollamaCloudNativeBody` for resolution and `serializeNativeMessage`; System One for resolution and `compileSystemOneState`.
    - Side effect, Ollama native: a replaced tool-result image becomes text, so an old screenshot no longer hits the native route's "does not support images in tool results" throw (newer ones still do).
    - Tests: `src/__tests__/provider-media-budget.test.ts` (new) — `returns_the_same_messages_within_budget`, `omitted_set_is_stable_within_a_step` (33–40 omit the same 8, 41 omits 16), `byte_budget_omits_oldest_first`, `single_oversize_item_still_fails`, `stored_branch_is_unchanged`, `budgeted_view_resolves_within_the_item_cap`; `src/__tests__/anthropic-messages.test.ts` — `thirty_three_images_build_a_messages_body` (the probe's scenario: 25 images + 8 notes), `cache_markers_follow_the_budgeted_messages` (a `message_id` breakpoint on a message whose image is omitted lands on the note), `prefix_stability_holds_for_a_growing_image_history` (33→40, `assertWireSegmentsStable`); `ollama-cloud.test.ts` — `ollama_native_body_applies_the_budget`. `provider-kit.test.ts` export inventory gains `budgetProviderMedia`. Probe `providers/media-cap.ts` now prints "body built" for 33.
    - Baseline (`gate --update-baseline`): this task adds `./provider-kit budgetProviderMedia` and `./provider-kit BudgetProviderMediaOptions` to `arnilo__prism.txt`. The same run also rewrote rows from other in-flight uncommitted Phase 20 work (e.g. `toWireToolCallIds`, `OpenAIChatCodecOptions.allowFinalUsageWithoutDone`, tool-effect-store `maxResultBytes`, and rows in `-ai`, `-extensions`, `-memory-system`, `-tools`); none is a removal by this task. Gate otherwise red only on the kernel size budget (pre-existing, plan 252). No retired name, so no sweep.
    - Docs: `docs/provider-kit.md` (a **Media budget** paragraph after the tool-result images paragraph; `budgetProviderMedia` in the export table), `docs/limits.md` (the `DEFAULT_MAX_MEDIA_ITEMS_PER_REQUEST` row), `CHANGELOG.md`, `packages/providers/CHANGELOG.md`. `api.json` regenerated; `host-builder-index --check` fresh; host-builder suite, `docs.test.ts`, `bun run typecheck` green; provider-kit/codec/retry suites and all `packages/providers` suites green (580 pass).
  - Acceptance Criteria:
    - Functional:
      - A new provider-kit helper `budgetProviderMedia(messages, { bounds? })` returns the messages unchanged when the media blocks (images, documents, files, audio, in any role including tool results) fit `bounds.maxItems` (default `DEFAULT_MAX_MEDIA_ITEMS_PER_REQUEST`, 32) and the estimated inline bytes fit `bounds.maxRequestBytes` (default 32 MiB).
      - Over either budget it replaces the oldest media blocks with a text block `[<type> omitted: older than this request's media budget]`, removing `step = max(1, floor(maxItems / 4))` blocks at a time (the count removed is the smallest multiple of `step` that fits), so the omitted set is a pure function of the messages and stays the same until the history grows by another `step` items.
      - The Anthropic Messages codec and the Ollama native body (`ollama-cloud/src/native.ts:54`) call it once, first, and use the budgeted messages for everything after: in the Anthropic body builder the cache plan (`anthropic-messages.ts:127`), `applyCacheControl` and `hooks.applyCacheControl` (given `{ ...request, messages }`, `:133-137`), resolution (`:139`) and serialization; in Ollama both resolution and `serializeNativeMessage` (`native.ts:73`). (Task 1: budgeting after `applyCacheControl` would drop or misplace `cache_control` markers.)
      - The third caller of `resolveProviderMediaMessages`, the System One provider (`src/provider-kit/systemone-provider.ts:78`, found while drafting plan 257), calls it too, and passes the budgeted messages to `compileSystemOneState` (`:79`) as well, so all three media paths behave the same (coordinator note 2026-12-05).
      - A single item over `maxItemBytes`, a MIME mismatch, or a URL that fetches more than the remaining budget still fail as today.
      - The stored branch is not changed; the note exists only in the request.
      - Scenario (probe `providers/media-cap.ts`): a session whose history holds 33 screenshots in tool results. Today building the Messages body throws `MediaContentError too_many_items` with `failureClass: unknown`, every later turn fails the same way, and no compaction runs. After the fix the body holds the newest 25 images (33 − 8) and eight notes.
    - Performance: One pass over the request's messages, the same pass `resolveProviderMediaMessages` makes; no extra fetch. The cached prefix changes once per `step` new media items.
    - Code Quality: One helper used by both call sites; the codecs gain no media logic of their own.
    - Security: The budget bounds are unchanged; this only decides what to drop instead of throwing.
  - Approach:
    - Documentation Reviewed:
      - `src/content.ts:20-36`, `:153-200`, `:228-250`; `src/provider-kit/codecs/anthropic-messages.ts:120-145`, `:360-377`; `packages/providers/ollama-cloud/src/native.ts:50-80`
      - `src/provider-kit/media.ts:45-71` (upload cache, no caller; providers C1, plan 257)
      - `docs/limits.md:49`, `docs/provider-kit.md:84`
    - Options Considered:
      - Class `too_many_items` as `context_overflow` so compaction runs — rejected: a session with compaction off, or with images in its last few turns, stays stuck; and a compaction pass to drop images costs a model call.
      - Drop exactly one image per turn over the cap — rejected: the prefix would change on every turn once over the cap, losing the prompt cache each turn.
      - Make the bounds host-configurable now — rejected: no host seam reaches these call sites today, and adding an `AgentConfig` field is not needed to stop the failure.
    - Chosen Approach:
      - Omit the oldest media in steps, in the provider view, before resolution.
    - API Notes and Examples:
      ```ts
      const messages = budgetProviderMedia(request.messages); // 33 images → 25 images + 8 notes
      const media = await resolveProviderMediaMessages(messages, request.model, { signal: request.signal });
      ```
    - Files to Create/Edit:
      - `src/provider-kit/media.ts`: `budgetProviderMedia` (exported by the existing `export *`); `src/content.ts`: `estimateInlineMediaBytes` exported from the module (not the root)
      - `src/provider-kit/codecs/anthropic-messages.ts`; `packages/providers/ollama-cloud/src/native.ts`; `src/provider-kit/systemone-provider.ts`
      - `src/__tests__/anthropic-messages.test.ts`, `src/__tests__/provider-media-budget.test.ts` (new), `src/__tests__/provider-kit.test.ts` (export inventory); `packages/providers/ollama-cloud/src/__tests__/ollama-cloud.test.ts`
      - `scripts/compat-baseline/arnilo__prism.txt`: additive (`budgetProviderMedia`)
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `docs/provider-kit.md`, `docs/limits.md` (the row's description), `CHANGELOG.md`, `packages/providers/CHANGELOG.md`
    - References:
      - providers P3; probe `providers/media-cap.ts`
  - Test Cases to Write:
    - `thirty_three_images_build_a_messages_body` (probe first): fails with the old throw.
    - `omitted_set_is_stable_within_a_step`: 33 to 40 images omit the same oldest 8.
    - `byte_budget_omits_oldest_first`.
    - `single_oversize_item_still_fails`.
    - `ollama_native_body_applies_the_budget`.
    - `cache_markers_follow_the_budgeted_messages`: an Anthropic body over the budget carries its breakpoints on blocks that are sent.
    - `stored_branch_is_unchanged`.
    - Prefix-stability conformance passes for a growing image history.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new provider-kit export; requests over the media budget now succeed with notes
    - Docs pages to create/edit:
      - `docs/provider-kit.md`: `budgetProviderMedia`, the step rule, its cache effect
      - `docs/limits.md`: the `DEFAULT_MAX_MEDIA_ITEMS_PER_REQUEST` row says older media are omitted on the Messages and Ollama native wires
      - `CHANGELOG.md`, `packages/providers/CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 5: Thinking blocks record their provider; the Anthropic codec replays only its own
  - Notes (executed 2026-12-07):
    - `ThinkingContent.provider?: string` (`src/contracts-core/content.ts`), documented as kernel-set.
    - Stamp: `provider-round.ts` wraps the `call(target, request)` closure's stream in a module-private `stampThinkingProvider(stream, request.model.provider)`, so both the normal path and a `model.call` handler's onward `context.call` stamp the inner request's provider on every thinking `content_delta` (stored blocks and `message.delta` events alike).
    - `mergeContentBlocks` (`src/agent-session/coalesce.ts`) merges thinking only when `provider` is equal (stamped and legacy do not merge) and keeps it.
    - Anthropic codec: module-private `replaysOwnThinking` (stamped → same provider; legacy → not `isForeignThinkingData` — `data` with an object `item` (Responses) or a `type: "reasoning.*"` object (Chat entry) — and `signature` not a JSON array). `toMessage` returns an empty assistant message; `omitEmptyAssistantMessages` drops it and merges only the two user-role messages the omission made adjacent (concatenated content, markers kept). A first cut merged every adjacent user-role pair, which joined a tool-result message to the following user text and moved the kilo/commandcode `cache_levers_match_*: messages` markers; user messages that were already adjacent stay separate, as before. User messages with no content still get the empty-text placeholder as before.
    - Chat codec: `replaysAsReasoningDetail` filters the parts before `replayReasoningDetails`, so a foreign block contributes neither its `data` nor its `signature` list.
    - The existing `message_with_only_unsigned_thinking_stays_valid` pinned the old `[{type:"text",text:""}]`; it is replaced by `empty_assistant_message_is_omitted_and_users_merge`.
    - Tests: `src/__tests__/anthropic-messages.test.ts` (`describe("Anthropic thinking provenance (plan 245 Task 5)")`: `codex_redacted_reasoning_is_not_sent_to_anthropic` (stamped and legacy), `chat_reasoning_details_signature_is_not_sent_to_anthropic`, `own_signed_thinking_still_replays`, `legacy_unstamped_anthropic_block_still_replays`; plus `empty_assistant_message_is_omitted_and_users_merge`); `src/__tests__/openai-chat-codec.test.ts` (`codex_reasoning_is_not_sent_as_chat_reasoning_details`, `chat_reasoning_details_replay_only_to_their_own_provider`); `src/__tests__/thinking-provenance.test.ts` (new: `ingestion_stamps_provider_on_thinking` incl. a later signature delta and the `message.delta` stream, `routed_turn_stamps_the_serving_provider`, `coalescing_keeps_provider_and_splits_on_change`). Probe `providers/codecs.ts`: B prints `[{"type":"text","text":"hi"}]`; C now throws at the probe's own `messages[1]` index because the empty assistant is omitted and the two users merged.
    - Docs: `docs/provider-kit.md` (Thinking replay per codec: provenance paragraph, Anthropic and Chat rows; Anthropic codec bullet); `CHANGELOG.md`, `packages/providers/CHANGELOG.md`. `api.json` regenerated; `host-builder-index --check` fresh.
    - Baseline (`gate --update-baseline`), `arnilo__prism.txt`, one row, additive: `ThinkingContent` gains `readonly provider?: string`. Gate otherwise red only on the known `ranges` version bumps and kernel/bundle size budgets (plan 252). No retired name, so no sweep.
    - Prerequisite fix (Task 4 leftover): `src/__tests__/public-export-contract.test.ts` frozen provider-kit list lacked `budgetProviderMedia`, so `provider_kit_surface_is_frozen` was red; added.
    - Checks: `bun run typecheck` green. `bun test src`: 7728 pass, 2 fail — `tools_browser_disposes_manager` and `tools_browser_missing_playwright_notes`, which pass on their own (the browser package is untouched; order/load interaction in the full run). `@arnilo/prism-ai` suite: green but for `hyper_wire_prefix_stable_openai`, which passes on its own in 200 ms (3 s timeout under load avg ~48). `docs.test.ts`: 68 pass, `examples_demos_run_to_completion_and_emit_no_secret` hit its fixed 60 s budget under the same load (`examples/custom-adapter.ts` completes when run directly). Re-run these three in the whole-plan verification on a quiet machine.
  - Acceptance Criteria:
    - Functional:
      - `ThinkingContent` gains `readonly provider?: string` (`src/contracts-core/content.ts:81-87`). The kernel sets it inside its `call(target, request)` closure (`provider-round.ts:421-422`), from that inner request's `model.provider`, on every thinking block the call yields (Task 1: the model-router's `model.call` around-hook sends a turn to another model, so the outer request's provider may not be the one that answered; and an Anthropic signature arrives as a later delta merged into an unsigned block). `mergeContentBlocks` (`src/agent-session/coalesce.ts:16-35`) keeps `provider` and does not merge thinking blocks whose `provider` differs.
      - The Anthropic codec (`anthropic-messages.ts:384-392`) replays a `redacted` block as `redacted_thinking`, and a signed block as `thinking`, only when `part.provider === request.model.provider`. A block from another provider is dropped.
      - A legacy block (no `provider`) is replayed as today unless it is recognisably another wire's: its `data` parses as Responses reasoning data (`{ provider, item }`, `openai-responses.ts:99`, `:524`) or as a Chat `reasoning_details` entry, or its `signature` parses as a JSON array (`openai-chat.ts:565-567`). Those are dropped.
      - An assistant message with no replayable block is omitted from the body instead of becoming `[{ type: "text", text: "" }]` (`anthropic-messages.ts:410-413`); two user-role messages that become adjacent are merged into one, in order.
      - (Task 1 finding: reachable) The Chat `reasoning_details` replay (`openai-chat.ts:665-684`) applies the same rule: a stamped block replays only when `part.provider === request.model.provider`; a legacy block whose `data` parses as Responses reasoning data (`{ provider, item }`) is dropped. Today a Codex block is sent as a `reasoning_details` entry on the openrouter, kilo and commandcode Chat routes.
      - Scenario (probe `providers/codecs.ts`): a turn recorded on `openai-codex` (Responses, encrypted reasoning) replayed to an Anthropic model. Today the body contains `{"type":"redacted_thinking","data":"{\"provider\":\"openai-codex\",…}"}`; an assistant turn holding only unsigned thinking sends an empty text block. After the fix neither appears.
    - Performance: n/a — one comparison per thinking block.
    - Code Quality: The stamp is set in one place (the kernel's provider call), not by each codec. The Responses codec's own `data.provider` check stays.
    - Security: Opaque reasoning from one vendor is never sent to another.
  - Approach:
    - Documentation Reviewed:
      - `src/provider-kit/codecs/anthropic-messages.ts:378-414`; `openai-responses.ts:99`, `:290-350`, `:515-530`; `openai-chat.ts:557-569`, `:660-672`
      - `docs/provider-kit.md:240-250`, `:490-515`
      - plan 227 (thinking replay)
    - Options Considered:
      - Wrap the Anthropic `data`/`signature` in JSON with the provider, as the Responses codec does — rejected: replay must be byte-identical for the prompt cache, so the codec would unwrap on every replay, and Chat and Messages blocks would each need their own wrapper.
      - Strip all thinking on a model switch in the kernel — rejected: the kernel does not know which wires accept which reasoning; the consuming codec does.
      - Leave the Chat codec's `reasoning_details` replay to plan 257 — rejected by Task 1: it is reachable (Codex data reaches openrouter, kilo, commandcode), and without it the Security line is false; the check is one comparison on the same stamp.
    - Chosen Approach:
      - Kernel stamps the producing provider at its provider call; the Anthropic codec and the Chat `reasoning_details` replay check it.
    - API Notes and Examples:
      ```ts
      { type: "thinking", text: "", redacted: true, data: "…", provider: "openai-codex" } // dropped on an anthropic request
      ```
    - Files to Create/Edit:
      - `src/contracts-core/content.ts`, `src/agent-session/session/provider-round.ts`, `src/agent-session/coalesce.ts` (it rebuilds thinking as `{ type, text, signature? }` and drops other fields)
      - `src/provider-kit/codecs/anthropic-messages.ts`, `src/provider-kit/codecs/openai-chat.ts`
      - `src/__tests__/anthropic-messages.test.ts`, `src/__tests__/openai-chat-codec.test.ts`: new cases
      - `scripts/compat-baseline/arnilo__prism.txt`: additive
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `docs/provider-kit.md` (the replay table), `CHANGELOG.md`
    - References:
      - providers P4; probe `providers/codecs.ts`
  - Test Cases to Write:
    - `codex_redacted_reasoning_is_not_sent_to_anthropic` (probe first): fails with the old codec.
    - `chat_reasoning_details_signature_is_not_sent_to_anthropic`.
    - `own_signed_thinking_still_replays`.
    - `legacy_unstamped_anthropic_block_still_replays`.
    - `empty_assistant_message_is_omitted_and_users_merge`.
    - `ingestion_stamps_provider_on_thinking`.
    - `routed_turn_stamps_the_serving_provider`: a `model.call` hook that answers from another model stamps that model's provider.
    - `coalescing_keeps_provider_and_splits_on_change`.
    - `codex_reasoning_is_not_sent_as_chat_reasoning_details`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new content field and the Anthropic replay rule
    - Docs pages to create/edit:
      - `docs/provider-kit.md`: the Anthropic and Chat `reasoning_details` rows of the replay table; `ThinkingContent.provider`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 6: The Codex grant survives a concurrent refresh and is written back for its principal (owner-gated)
  - Notes (executed 2026-12-07):
    - Owner gate: confirmed in Task 1 (e) (2026-12-07, "Confirm"), so the task ran.
    - Kernel: `PackageAPI.credentials.store?(ref, secret, request?)` and `delete?(ref, request?)` (`src/packages/api.ts`, JSDoc states the context rule). The loader's per-package members take the optional `request` and `writeCredentialRef` passes `callerContext(request, owner)` to the slot's `store`/`delete` (`src/packages/loader.ts`), so a kernel-built request (or a spread copy) names `sessionId` and `principal`; no request or a package-built object gives `{ package }` as before. MCP OAuth (no request) is unchanged.
    - `openai-codex`: `OpenAICodexCredentialSlot.store`/`delete` take an optional `request`; the setup slot (`index.ts`) forwards it to `prism.credentials.store`/`delete`; the per-call slot in `openAICodexApiKey` (`oauth.ts`) binds the call's request on `store`/`delete` as on `resolve` (no non-null assertions: the methods are captured first). On `refresh_token_reused`/`invalid_grant`, `refreshGrant` calls module-private `rereadRotated`: waits 250, 500, 1,000, 2,000 ms (module-private `REFRESH_REREAD_DELAYS_MS`) before each re-read and returns the first record whose refresh token differs from the one sent; the wait is an abortable timer on the call's signal. New `OpenAICodexOAuthConfig.sleep?` (like `now`) lets tests inject the wait. `openAICodexHttpError` passes `retryAfterMs: parseRetryAfterMs(response.headers)`; the usage-limit 429 stays `quota` with its note (Task 3's code rule).
    - Tests: `src/__tests__/credential-context-caller.test.ts` — `store_with_request_names_session_and_principal` (request and spread copy, `store` and `delete`), `store_with_package_built_object_names_package_only`; the existing `store_and_delete_keep_the_package_only` (no request) stays green. `openai-codex/src/__tests__/oauth.test.ts` — `codex_loser_recovers_after_winner_persists_late` (winner visible 600 ms after the refusal; waits `[250, 500]`), `codex_dead_grant_still_asks_for_sign_in_after_backoff` (both codes, four waits), `codex_refresh_backoff_aborts_on_the_call_signal` (default timer), `codex_refresh_writes_back_with_the_callers_context`; `refresh_terminal_codes_require_reauthorize` now injects `sleep` (it covers `invalid_grant`, which now re-reads). `package.test.ts` — `codex_429_retry_after_is_honored` (`{ retry: true, delayMs: 30000 }`; usage-limit body with the header stays `quota` + `USAGE_LIMIT_NOTE`). Provider and package conformance in `package.test.ts` green.
    - Baseline (`gate --update-baseline`), three rows, all this task's, additive: `arnilo__prism.txt` `PackageAPI` (`credentials.store`/`delete` optional `request`); `arnilo__prism-ai.txt` `./openai-codex OpenAICodexCredentialSlot` (optional `request` on `store`/`delete`) and `OpenAICodexOAuthConfig` (`sleep?`). Gate otherwise red only on the known `ranges` bumps and tarball/kernel size budgets (plan 252). No retired name, so no sweep.
    - Docs: `docs/credentials-and-redaction.md` (the `{ package }`-only sentence replaced by the write-context rule; the `openai-codex` limit rewritten: write-back with the request, re-read backoff, no cross-process lock), `docs/packages.md` (`credentials.store`/`delete` row), `packages/providers/openai-codex/README.md` (refresh race, per-principal write-back, `Retry-After`), `CHANGELOG.md`, `packages/providers/CHANGELOG.md`. `api.json` regenerated; `host-builder-index --check` fresh.
    - Checks: `bun run typecheck` green; `@arnilo/prism-ai` suite 360 pass; openai-codex suites 50 pass (1 live skip); credential, transport, retry, export-contract and `docs.test.ts` suites 223 pass; biome lint/format clean on the touched files.
  - Acceptance Criteria:
    - Functional:
      - **Owner confirmation point.** The task starts only after Task 1 (e) records the owner's confirmation that P5 is fixed in `@arnilo/prism-ai/openai-codex` despite the 2026-11-13 first-party exclusion. Without it the task is marked `Dropped (owner): first-party exclusion` and nothing below is done.
      - Kernel: `PackageAPI.credentials.store?(ref, secret, request?)` and `delete?(ref, request?)` (`src/packages/api.ts:229-235`). The loader passes `callerContext(request, owner)` (`loader.ts:825-829`) to the slot's `store`/`delete` instead of `{ package: owner }` (`:853`, `:859`), so a write made inside a kernel-built request names its `sessionId` and `principal`; without a request, or with a package-built object, the context is `{ package }` as today.
      - `openai-codex`: the per-call slot (`oauth.ts:686-700`) binds `store` and `delete` with the call's request, so `persist` (`:636-640`) writes the rotated record with the caller's context.
      - `openai-codex`: on `refresh_token_reused` or `invalid_grant` (`oauth.ts:655-662`), the refresh re-reads the record up to 4 times with 250, 500, 1,000 and 2,000 ms waits (abortable by the call's signal) and returns the first record whose refresh token differs from the one it sent; only then does it treat the grant as dead.
      - `openai-codex`: `openAICodexHttpError` (`errors.ts:65`) passes `retryAfterMs: parseRetryAfterMs(response.headers)`, so providers P1's fix reaches this package too.
      - Scenario (read end to end, no probe): two processes share `keyring:openai-codex`; both see an expiring token and refresh. The winner's refresh rotates the token; the loser gets `refresh_token_reused`, re-reads once immediately, and if the winner has not persisted yet throws "sign in again". Separately, a host whose slot keeps one grant per principal under one ref cannot write the rotated record back to the principal it was read for, because `store` carries `{ package }` only.
    - Performance: The re-read wait adds at most 3.75 s, only on a refresh race.
    - Code Quality: The kernel change mirrors `resolve(ref, request)`; no new slot method. No cross-process lock is added (Options).
    - Security: The write context is kernel-set from the request token, so a package cannot name another session or principal (same rule as `resolve`). The written value joins the redaction set as today.
  - Approach:
    - Documentation Reviewed:
      - `packages/providers/openai-codex/src/oauth.ts:615-720`, `index.ts:85-130`, `errors.ts:55-70`
      - `src/packages/api.ts:215-236`; `src/packages/loader.ts:800-861`, `:1228-1247`; `src/contracts-core/resources.ts:43-71`
      - `docs/credentials-and-redaction.md:20-61`, `:105-112`
    - Options Considered:
      - A cross-process lock around refresh — rejected: the credentials slot has no atomic primitive, and the keyring's own concurrent-write loss is ext-policy K1 (plan 244); the bounded re-read covers the loser's window without one.
      - Leave `store` without a context and document one ref per principal (today's advice, `credentials-and-redaction.md:61`) — rejected: it is the defect.
    - Chosen Approach:
      - Re-read with backoff; pass the request on writes as on reads.
    - API Notes and Examples:
      ```ts
      await prism.credentials.store?.(ref, secret, request); // slot ctx: { package, sessionId, principal }
      ```
    - Files to Create/Edit:
      - `src/packages/api.ts`, `src/packages/loader.ts`
      - `packages/providers/openai-codex/src/oauth.ts`, `index.ts`, `errors.ts`
      - `src/__tests__/package-credentials-write.test.ts`, `src/__tests__/credential-context-caller.test.ts`: new cases
      - `packages/providers/openai-codex/src/__tests__/package.test.ts` (or its oauth test file): new cases
      - `scripts/compat-baseline/arnilo__prism.txt`: the `credentials` member signatures (additive optional argument)
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `docs/credentials-and-redaction.md`, `docs/packages.md` (the `credentials` member), `packages/providers/openai-codex/README.md`, `CHANGELOG.md`, `packages/providers/CHANGELOG.md`
    - References:
      - providers P5; providers P1 (the `openai-codex` caller); `docs/credentials-and-redaction.md:61`; plan 254 (builds on this argument)
  - Test Cases to Write:
    - `store_with_request_names_session_and_principal`: fails while the loader passes `{ package }`.
    - `store_with_package_built_object_names_package_only`.
    - `codex_refresh_writes_back_with_the_callers_context`.
    - `codex_loser_recovers_after_winner_persists_late`: the stored record changes after 600 ms; the loser returns it. Fails with the single immediate re-read.
    - `codex_dead_grant_still_asks_for_sign_in_after_backoff`.
    - `codex_429_retry_after_is_honored`.
    - Provider conformance (`@arnilo/prism/provider-kit`) and the package conformance suite pass for `openai-codex`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — an optional argument on a `PackageAPI` member; Codex refresh behavior
    - Docs pages to create/edit:
      - `docs/credentials-and-redaction.md`: `store`/`delete` contexts (replace the `{ package }`-only sentence at `:54` and the workaround at `:61`)
      - `docs/packages.md:129`: the `credentials.store`/`delete` row gains the optional `request`
      - `packages/providers/openai-codex/README.md`: concurrent refresh and per-principal grants
      - `CHANGELOG.md`, `packages/providers/CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun test --timeout=0 src/__tests__/provider-transport.test.ts src/__tests__/retry.test.ts src/__tests__/retry-defaults.test.ts src/__tests__/anthropic-messages.test.ts src/__tests__/provider-media-budget.test.ts src/__tests__/package-credentials-write.test.ts src/__tests__/credential-context-caller.test.ts src/__tests__/prefix-stability-conformance.test.ts`
- `bun run --filter @arnilo/prism-ai test`
- `bun run --filter @arnilo/prism-agent test`
- `bun scripts/host-builder-index.mjs --check`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `bun run test`
- `bun scripts/release.mjs gate`

## Whole-plan verification (executed 2026-12-07)

- `bun run build:core`, `bun run typecheck`: green.
- The listed `src/__tests__` files (transport, retry, retry-defaults, anthropic-messages, provider-media-budget, package-credentials-write, credential-context-caller, prefix-stability-conformance): green.
- `bun run --filter @arnilo/prism-ai test`: 360 pass, 0 fail (Task 5's `hyper_wire_prefix_stable_openai` timeout did not recur).
- `bun scripts/host-builder-index.mjs --check`: fresh. `docs.test.ts`: green (Task 5's examples timeout did not recur).
- `bun run test` (load average ~37): red, none attributable to this plan. Workspace suites: two timing tests (`detectors_scan_linear_time`, plan 244; `trigger_matching_under_1ms_p95_at_200_triggers`, plan 220.1); `@arnilo/prism-agent` and the other workspace suites green. Gate suites: the size/export/non-null budgets (plan 252, and in-flight memory work), the limits inventory (`MAX_PRIOR_FAILURE_NOTES`, `STM_FAILURE_LINE_CHARS`, plan 220.1), dead-export candidates (`EMPTY_LEXICAL_STATS`, `isScopeSetData`, `rehearsalNoteChannelValues`, memory), the memory-system annotated suite `settings.test.ts`, the live-matrix credential table (bedrock row), the host-builder eval lock (skill and index hashes), the generated `phase54-package-map.md` evidence, the npm-in-tooling scan (`scripts/memory-bench/mechanism-probes/activation.mjs`), and biome lint (11 diagnostics in `guardrail-packs/src/detectors/secrets.ts` and `scripts/memory-bench/retrieval-gate.test.mjs`). Timing benchmarks: `contextBudget-10k-history p95 1167 ms > 1000 ms` under load.
- `bun scripts/release.mjs gate`: red only on `ranges` version bumps and tarball/kernel size budgets (plan 252).

## Compromises Made

- No cross-process lock around the Codex refresh (Task 6): the loser of a race re-reads for at most 3.75 s and then asks for a new sign-in. A winner slower than that to persist (a stalled keyring write) still costs the loser its grant. Priority: P3. Recorded in plans/backlog.md.
- `budgetProviderMedia` bounds are fixed at the request defaults (Task 4): no host seam reaches the three call sites, so a host cannot raise or lower the media budget per agent. Priority: P3. Recorded in plans/backlog.md.

## Further Actions

- Re-run the whole `bun run test` on a quiet machine once the in-flight Phase 20 and 220.1 work lands, and confirm the plan-245 suites stay green there (P2): the verification above ran at load ~37 with other plans' failures in the tree. Recorded in plans/backlog.md.
- Plan 254 (principal-aware credentials) builds on the `store`/`delete` `request` argument added here and must not add a second one (P2). Recorded in plans/backlog.md.
