# Changelog

## [Unreleased]

## [0.17.0] (release candidate)

### Added

- `./bedrock`: the offline catalog lists NVIDIA Nemotron 3 Super (`nvidia.nemotron-super-3-120b`).
- `./ollama-cloud`: the five offline models carry their published price; a discovered model with one of these ids keeps it (plan 273 Task 2). A provider-run tool of another provider becomes a short text note (plan 273 Task 8).
- `./opencode-go`: discovery reads the price from each `/models` entry (`OpenCodeGoModelEntry.cost`), and it wins over the offline price (plan 273 Task 2). Where the vendor varies a rate by hour or by cache lifetime, the highest one is used. Go prices are the rate at which a call uses up the plan's allowance, not an extra bill.
- `./anthropic`: counts tokens with `POST /v1/messages/count_tokens` for agents with `models.countTokens: "native"` (plan 273 Task 7). Requests with provider-run tools or the MCP connector are refused by the endpoint; those turns use the estimate.

### Fixed

- `./openai-codex` (and every other Responses route): a stream that reports `server_is_overloaded` before any output is retried by the default policy (plan 223 Task 1). Needs the kernel release with this wire code.
- `./bedrock`: Chat Completions reasoning (gpt-oss, Nemotron), which Bedrock streams as `<reasoning>` elements inside `content`, is thinking instead of answer text. Needs the kernel release with the Chat codec option `inlineReasoning`.
- Offline prices read again on 2026-12-24 (plan 273 Task 2): `./kilo` `google/gemma-4-26b-a4b-it` (was 15 to 20 times too low), `./hyper` `gpt-oss-120b` and `gemma-4-26b-a4b-it`, `./opencode-go` `deepseek-v4-pro` (peak-hours rate) and `kimi-k3` (cache write), `./typesafe` Jev models (0.042 instead of 0.04). `./anthropic` cache writes are priced at 2x input, the rate of the 1-hour writes the package requests.
- `./kilo`, `./openrouter` and `./litellm` discovery sets `unit: "per_million_tokens"` on every price (plan 273 Task 2). Without it, the model router read the price as per token, one million times too high.
- `./opencode-go` no longer guesses a price for `minimax-*` models it does not know (plan 273 Task 2).
- `./litellm`: a group with a deployment that has no input or output price is unpriced instead of free (plan 273 Task 2).

### Changed

- **Behavior-changing (plan 273 Task 2):** `./liquid`: `defineLiquidModel` no longer prices a hosted model at 0 when it has no `cost`; the model is unpriced, so a run with `maxCost` stops on it. Set `cost: { input }`. `liquid-local` models still cost 0.
- `./opencode-go`: the default bound for the `/models` body is 4 MiB instead of 64 KiB (plan 273 Task 2). `transport.maxCatalogBytes` still overrides it.
- `./litellm` reads its response headers through `onResponse` and no longer wraps `fetch` (plan 273 Task 6). `usage.metadata.litellm` is unchanged; the same record is now also on `turn.completed` as `metadata.response.litellm`.
- `./openai-codex` (plan 267 Task 4): the credential re-read wait is the kernel's `delay` from `@arnilo/prism/util` (same behavior). `./kilo` keeps its own sleep, which rejects with `ERR_KILO_AUTH_ABORTED`. Needs the kernel release that ships `@arnilo/prism/util`; the release that publishes Phase 21 raises the `@arnilo/prism` peer range with the kernel version.

## [0.16.0] (2026-12-15)

### Fixed

- `./anthropic`: a failed `GET /v1/models` (an HTTP error, a page over the bound) answers the offline catalog instead of an empty one, so the model keeps its `limits`, `cache` and thinking fields; the package now registers through the provider-kit's `registerKeyedProvider` (plan 257 Task 19, providers P11). `transport.maxCatalogBytes` bounds each discovery page (`ListAnthropicModelsOptions.maxBodyBytes`; default stays 64 KiB).
- `./bedrock`: a `guardrail` with `endpoint: "mantle"` fails `createAgent` at setup, naming both fields, instead of failing every request. An Ergo cache breakpoint the runtime Chat or Responses route cannot honor (another location, the long TTL, a tools checkpoint without enabled tools, a system checkpoint without a system prompt) is dropped with one `warn` status note per reason instead of failing every turn (new `BedrockProviderOptions.note`). The China Regions (`cn-*`) get `https://bedrock-runtime.<region>.amazonaws.com.cn`. The package registers through `registerKeyedProvider` with its offline catalog (plan 257 Task 19, providers P14).
- `./openai-codex`: a token-endpoint request (exchange, refresh, revoke) fails after 30 s with `openai_codex_token_timeout` (new `OPENAI_CODEX_TOKEN_TIMEOUT_MS`; `tokenTimeoutMs` on `OpenAICodexOAuthConfig`), combined with the caller's signal (plan 257 Task 18, providers P8). Before, a stalled token endpoint hung the turn and every other turn waiting on the same grant's refresh. A model call now hands its signal to the grant read, so an aborted turn stops waiting at once; the shared refresh is no longer tied to the first caller's signal and keeps running under its own timeout for the other turns. The unused `baseUrl` passed to `openAICodexApiKey` is gone.
- `./ollama-cloud`: a native tool call without an `id` gets `call_<n>`, with `n` counting every call in the response (plan 257 Task 8, providers P13). Before, the fallback was `call_<position in frame>_1`, so calls that each arrived in their own frame were all `call_0_1`; the kernel had to mint ids for them and record the repeated wire id as `providerId`.
- `./commandcode`, `./hyper`, `./opencode-go`, `./ollama-cloud`, `./openrouter`, `./kilo`: a failed `/models` discovery (no key, an HTTP error, a body over the bound) answers the package's offline catalog instead of an empty one, so the model keeps its `limits`, `cache` and thinking fields (plan 257 Task 6, providers P11). `transport.maxCatalogBytes` now bounds discovery in commandcode, hyper, opencode-go and ollama-cloud (default stays 64 KiB); their `list*Models` options gain `maxBodyBytes`. `./ollama-cloud`: one failing `/api/show` keeps that model with its `/api/tags` fields and no limits instead of rejecting the whole list.
- `./kilo`: `dataCollection` merges `provider.data_collection` into the host's `extra.provider` object instead of replacing it (plan 257 Task 5, providers P10). Before, a host that pinned upstreams with `extra: { provider: { only: [...] } }` lost the pin as soon as `dataCollection` was set, so a request meant to avoid prompt-logging upstreams could reach them. The other keys (`only`, `order`, `ignore`, …) now survive; the configured `dataCollection` overwrites a host `data_collection`. The field is set in each route's `transformBody` (Chat, Responses, Messages), so `encode()` shows it.

### Changed

- **Breaking (plan 260.1 Task 5):** migrated all first-party provider packages and docs to kernel API level **3** (`requires: { api: 3 }` via `defineProviderPackage`).
- **Behavior-changing:** `commandcode`, `hyper`, `kilo` and `opencode-go` Messages routes (through the provider-kit's `anthropicMessagesBody`) send the results of parallel tool calls as one `user` message with one `tool_result` block per call, in order. A round with one result is unchanged (plan 257 Task 12).
- `commandcode`, `hyper`, `kilo`, `litellm`, `ollama-cloud` and `openrouter` build their HTTP error mappers with the provider-kit's `providerHttpErrorMapper` (one hints table each). Exported mapper names and signatures are unchanged and every message is byte-identical (plan 257 Task 7).
- `commandcode`, `hyper`, `opencode-go`, `ollama-cloud`, `liquid`, `openrouter` and `litellm` register through the provider-kit's `registerKeyedProvider`; `kilo` keeps its own setup and answers `models()` through `keyedCatalog`. Package names, config schemas and exports are unchanged (plan 257 Task 6).
- `./ollama-cloud` native route: the structured-output buffer bound and the NDJSON line bound keep a running UTF-8 byte count instead of re-encoding the whole accumulated text on every delta or chunk, so a long structured answer or a long line costs O(delta) per frame, not O(text so far). Both bounds fire at the same byte counts with the same messages (plan 257 Task 11, providers C2).
- **Behavior-changing:** `laya`, `typesafe` and `liquid`: a model turn makes one request per agent retry attempt. `maxRetries` (default 2) now applies to `decisions()`, and to model turns only when the config sets it. A throttled endpoint takes 4 requests per failed turn instead of 12 (plan 257 Task 3).

### Security

- `./openai-codex`: a request to the sign-in listener (`127.0.0.1:<port>/auth/callback`) that does not carry this sign-in's `state` is answered 400 and ignored (plan 257 Task 18, providers S3). Before, any page in the person's browser could cancel a pending ChatGPT sign-in by requesting the callback with a wrong `state`.

## [0.15.0] - 2026-12-09

Requires `@arnilo/prism` `^0.15.0` (kernel API level 2).

- Fixed (plan 220.1 Task 12): `./opencode-go` gains a third route, `responses` (`/responses`, `store: false`, `OPENCODE_GO_RESPONSES_ROUTE`), for the Go models OpenCode serves on the OpenAI Responses API. `subq-savant-1.4-free` (any `subq-` id) now routes there by default: on `/chat/completions` and `/messages` the gateway rejected every tool result upstream (`input/2/output: must be string`), so no session got past its first tool call. `compat.route: "responses"` selects it for any other model. `OpenCodeGoRoute` widens to `"openai" | "anthropic" | "responses"`.
- Fixed (plan 220.1 Task 12): `./opencode-go` declares SubQ's thinking levels (`minimal` through `max`; any `subq-` id). The gateway refuses `reasoning.effort: "none"` for these models (400 "Thinking cannot be disabled for this model"), which session memory's STM worker sends when it retries a batch with thinking off; a `none` request now snaps to `minimal`.
- Fixed (plan 245 Task 6, providers P5): `./openai-codex` — a ChatGPT grant survives two processes refreshing it at once: after `refresh_token_reused` or `invalid_grant` the loser re-reads the record up to four times (250, 500, 1,000, 2,000 ms, abortable) and uses the winner's rotation before it asks for a new sign-in. The refreshed record is written back with the call's request (kernel `credentials.store(ref, secret, request?)`), so a slot keeping one grant per principal stores it for the right principal. A 429's `Retry-After` now paces the retry; the plan usage limit stays `quota`.
- Fixed (plan 245 Task 5, kernel provider-kit): thinking blocks carry the provider that produced them, and replay goes only back to that provider. `./anthropic`, `./bedrock`, `./opencode-go` and `./hyper` Messages routes no longer send another provider's encrypted or signed reasoning (for example `./openai-codex` reasoning after a model switch) and no longer send an empty text block for an assistant turn with nothing replayable; `./openrouter`, `./kilo` and `./commandcode` Chat routes no longer send Codex reasoning as `reasoning_details`.
- Fixed (plan 245 Task 4, kernel provider-kit): `./ollama-cloud` native route — a history with more than 32 images (or 32 MiB of inline media) no longer fails every turn; the oldest images are sent as `[image omitted: older than this request's media budget]` in steps of 8 (`budgetProviderMedia`). `./anthropic` and `./bedrock` get the same through the shared Messages codec.
- Fixed (plan 245 Task 3, kernel provider-kit): a 429 is `quota` (never retried) only on a quota code, or on a quota phrase when no `Retry-After` is sent; the bare word "quota" no longer decides, so an Azure per-minute limit or a Gemini `RESOURCE_EXHAUSTED` through litellm, openrouter or kilo is retried with backoff. OpenAI `insufficient_quota`, the Codex plan usage limit, OpenCode Go's `GoUsageLimitError`, OpenRouter's daily limit and commandcode/ollama-cloud plan limits stay `quota`. A quota reported in none of these forms now costs up to `maxAttempts - 1` retries.
- Fixed (plan 245 Task 2, kernel provider-kit): kilo, litellm, openrouter, commandcode, hyper and ollama-cloud now honor a 429's `Retry-After` — `providerHttpError` sets `retryAfterMs` on the error, so the default retry policy waits the hinted delay (bounded by `maxRetryAfterMs`, default 60 s) instead of its own backoff. `./kilo`: a 413 whose body reads like context overflow is `permanent` again instead of throwing `TypeError`.
- `./bedrock` (new): Amazon Bedrock on the `bedrock-runtime` endpoint with a Bedrock API key (`env:BEDROCK_API_KEY`) and a configurable `region`. Claude goes over Anthropic Messages (`/anthropic/v1/messages`), closed GPT models over Responses (`/openai/v1/responses`, `store: false`), and every other model over Chat Completions (`/openai/v1/chat/completions`). `compat.route` overrides the choice. Ships an offline catalog and a three-wire live suite.
- `./anthropic` (new): the first-party Claude API (`https://api.anthropic.com/v1`). `x-api-key` auth with `anthropic-version: 2023-06-01`; adaptive thinking (`display: "summarized"`) with `output_config.effort` on 4.6+ models and manual `budget_tokens` thinking on 4.5 models; `cache_control` prompt caching with the 1h TTL; native structured output through `output_config.format`; model discovery through `GET /v1/models` (limits, effort levels, thinking types, image/PDF input and structured output read from the capability object). Without a key, `models()` lists an offline catalog of the current lineup.

## [0.14.1] - 2026-11-23

- Provider packages pass the request they serve to `credentials.resolve(ref, request)`, so on kernel 0.14.1 the credentials slot's `CredentialContext` carries the call's `sessionId` and `principal`. On kernel 0.14.0 the extra argument is ignored. This covers `commandcode`, `hyper`, `kilo`, `liquid`, `litellm`, `ollama-cloud`, `opencode-go`, `openrouter` and `openai-codex`.
- `./openai-codex`: `OpenAICodexCredentialSlot.resolve(ref, request?)`; `openAICodexApiKey(config)` returns `(signal?, request?)`; `OpenAICodexProviderOptions.resolveApiKey` (new) resolves per request. Concurrent refreshes are single-flight per grant (ref and refresh token), not per ref, so a slot that answers one ref with a different grant per principal never hands one principal another's refreshed token. The refreshed grant is still written with `{ package }` only.

## [0.14.0] - 2026-11-23

- Consolidate eleven providers into `@arnilo/prism-ai`, with one import per provider.

## ./commandcode

## [Unreleased]

- Route `reflection/beam:free` through Chat with `reasoning_content` replay so tool follow-ups preserve the upstream's required reasoning.

- Restore Command Code as a lockstep Prism provider on the Provider API: three wires (Chat Completions, Responses, Anthropic Messages) selected by catalog `supported_endpoints` and `claude-*`, per-request secret refs, provider-owned `x-cmd-zdr`, discovery, `reasoning_details` replay on Chat, the 64-char `prompt_cache_key` and `x-client-request-id` affinity on Responses, and explicit `cache_control` markers on Messages with adaptive thinking for Claude 5.x. Wire fixtures replay all three routes offline; live tests default to the three exemplars.

## ./hyper

## [Unreleased]

### Changed

- Rebuilt `createHyperProvider` on the shared routed builder (`createRoutedProvider`) with dual routes: `openai` (`/chat/completions`) and `anthropic` (`/messages`) (plan 183 Task 2).
- Surfaced Hyper usage monetization fields (`cost.usd`, `cost.hypercredits`, `remaining.hypercredits`) into `Usage.cost`, `Usage.currency`, and `Usage.metadata.hyper`.
- Added wire test recordings in `src/__tests__/wire/` (`openai` and `anthropic`) with full `providerConformance({ recordings })` coverage.
- Exported route definitions `HYPER_CHAT_ROUTE`, `HYPER_MESSAGES_ROUTE`, and usage mapper `withHyperCost`.

### Removed

- Removed obsolete wire and retry helper exports: `hyperChatBody`, `hyperChatEvents`, `serializeHyperChatMessage`, `classifyHyperError`, `hyperHttpError`, `applyHyperAnthropicCacheControl`, `hyperAnthropicCacheEnabled`, `hyperPreserveThinking`, `hyperReasoningEffort`, `hyperThinking`, `stripHyperOwnedCompat`.

### Added

- New provider package (plan 152 Task 5): `@arnilo/prism-ai/hyper` replaces the
  `@arnilo/prism-providers/hyper` subpath. The default export is a `definePackage` definition that
  registers the `hyper` provider, declares `capabilities: ["credentials"]`, and takes a ref-only config
  (`apiKey` defaults to `env:HYPER_API_KEY`, plus `baseUrl`, `models`). The key resolves through the
  credentials slot on every request; a missing key records a `warn` status note, registers anyway, and fails
  a run with `credential_unavailable`. The raw factory, the wire helpers, the cache/thinking helpers, and the
  catalog stay named exports.

## [0.1.0] - 2026-08-09

- Release-graph anchor: every first-party manifest carries `0.1.0` and `0.0.28` changelog sections.
  This package is introduced on the lockstep line by plan 152 Part B.

## [0.0.28] - 2026-08-08

- Release-graph anchor (see above); no published artifacts predate the 0.12 line.

## ./kilo

## [Unreleased]

- Add Kilo AI Gateway as a Prism provider: three wires (Chat Completions, Responses, Anthropic Messages) selected by the catalog's `opencode.ai_sdk_provider`, `env:`/`keyring:` key resolution with a device-login fallback, `X-KILOCODE-TASKID` affinity, optional organization and mode headers, `provider.data_collection`, USD cost and cache usage mapping, catalog discovery with `isFree`/`mayTrainOnYourPrompts`/alias metadata, and recorded wire fixtures for all three routes.
- Add the `kilo` device login as an `oauth` `AuthMethod`: initiate, allowlisted verification URL, 3-second polling with approval/denial/expiry/busy mapping, profile organization choice, a v1 bearer credential with JWT expiry (one-year fallback), request-time key-first resolution, and local logout. The package now declares `credentials:write`.
- Match the Kilo CLI's cache levers per wire: the Responses route sends no `prompt_cache_key` (the CLI sends none and the gateway places its own breakpoints), Messages keeps the CLI's first-two-system/last-two-message `cache_control` placement, and the offline `cache_levers_match_kilo_cli` test pins the task-id header, marker placement, and a byte-stable prefix across the plan-203 turns against recorded CLI 7.8.18 requests.

## ./laya

## [Unreleased]

### Added

- New provider package (plan 152 Task 5): `@arnilo/prism-ai/laya` replaces the
  `@arnilo/prism-providers/laya` subpath. The default export is a `definePackage` definition that
  registers the `laya` provider, declares `capabilities: ["credentials"]`, and takes a ref-only config
  (`apiKey` defaults to `env:LAYA_API_KEY`, plus `baseUrl`, `models`). The key resolves through the
  credentials slot on every request; a missing key records a `warn` status note, registers anyway, and fails
  a run with `credential_unavailable`. The raw factory, the wire helpers, the cache/thinking helpers, and the
  catalog stay named exports.

### Changed

- Rebuilt on `systemOneProviderPackage` from `@arnilo/prism/provider-kit` sharing single-shape decision-provider implementation with TypeSafe Jev.
- Renamed `DEFAULT_LAYA_BASE_URL` to `LAYA_DEFAULT_BASE_URL` and added `LAYA_DEFAULT_API_KEY_REF`. Removed obsolete `layaBaseUrl`.
- Plaintext remote endpoint warning now warns through System One in `provider-kit`, printing only the origin without userinfo.
- Implemented `systemOneConformance` coverage and added skip probe for local `laya-serve` instance in `live.test.ts`.

## [0.1.0] - 2026-08-09

- Release-graph anchor: every first-party manifest carries `0.1.0` and `0.0.28` changelog sections.
  This package is introduced on the lockstep line by plan 152 Part B.

## [0.0.28] - 2026-08-08

- Release-graph anchor (see above); no published artifacts predate the 0.12 line.

## ./liquid

## [Unreleased]

### Added

- New provider package (plan 196 Task 2): `@arnilo/prism-ai/liquid` registers two System One
  decision providers from one vendor package — hosted `liquid` (`d1.1`, `d1-ultra` at
  `https://api.liquid.ai/decisions/v1/systemone`, key from `env:LIQUID_API_KEY`) and `liquid-local`
  (`d1-3B` served by llama.cpp `llama-server` at `http://127.0.0.1:8080`, optional `localApiKey`).
  `hosted: false` is a local-only setup that skips the hosted missing-key note. Built on
  `@arnilo/prism/provider-kit`'s `createSystemOneDecisionProvider`; the package avoids
  `systemOneProviderPackage` because that helper registers exactly one provider.

## [0.13.0]

- Release-graph anchor: introduced on the 0.13.0 lockstep line by plan 196 (Phase 18 Part B).

## ./litellm

## [Unreleased]

- Add `@arnilo/prism-ai/litellm`: one Chat Completions route to a host-run LiteLLM Proxy, conservative
  per-group discovery from `/model/info` (fallback `/v1/models`), a Prism-minted `x-litellm-call-id` with
  `x-litellm-*` response telemetry on `usage.metadata.litellm`, cost from `x-litellm-response-cost` with the
  catalog as fallback, marker-free prompt caching with a per-model `anthropic-blocks` opt-in, and error mapping
  including the proxy's 422 budget refusal and 413 `context window limit` overflow (plan 214 Task 2).
- Add `litellmSpendLogs` and the pure `normalizeSpendRow`: read the proxy's `/spend/logs` for a set of call ids
  (≤20 indexed single-id reads, otherwise ≤50 paged `/spend/logs/v2` range reads), poll for rows the proxy has
  not flushed yet (default 24 s, cap 60 s), filter every row to a requested id, and return
  `{ callId, model, modelGroup, modelId, spend, promptTokens, completionTokens, cacheReadTokens, startTime,
  endTime, status }` with `messages`/`response`/`api_key`/`api_base`/`metadata` never copied (plan 214 Task 3).

## ./ollama-cloud

## [Unreleased]

### Added

- New provider package (plan 206 Task 2): `@arnilo/prism-ai/ollama-cloud` registers the
  `ollama-cloud` provider with the measured native NDJSON `/api/chat` route (default) and the
  OpenAI-compatible `/v1/chat/completions` route used by `pi-ollama-cloud`.
- Native route streams text, thinking, tool calls, images, and JSON-schema structured output, and maps
  `prompt_eval_cached_count` to `cacheReadTokens`.
- `ollamaCloudBalance()` exposes `/api/balance` session/weekly limits and purchased balance.
- Caller-gated `listOllamaCloudModels()` discovery via `/api/tags` + `/api/show` (concurrency 4), with
  context windows and thinking values.
- Wire recordings for both routes, including the measured overflow body and the fenced structured
  output reply.
- Live scenarios for the native and compat routes.
- Decision models (plan 210 Task 5): a model whose `/api/show` capabilities include `decision` (for
  example `clef:27b`) maps to `capabilities.decisions: true`, and the provider serves
  `decisions()` plus structured-output runs over the System One wire at `/v1/systemone`
  (`OLLAMA_CLOUD_SYSTEMONE_PATH`, `defineOllamaCloudDecisionModel()`).
- `ollamaCloudBalance()` reads the current plans' monthly included credit (`included.balanceUsd`,
  `allowanceUsd`, `periodFrom`, `periodUntil`) besides the legacy session/weekly windows.

### Changed

- The shared context-overflow classifier now matches Ollama's measured
  `exceeded max context length` body, and quota classification recognizes session/weekly limit
  wording.
- `providerConformance` no longer mistakes the native `/api/chat` path for an OpenAI Chat route.
- `runProviderLiveScenarios` accepts a `native` route.

### Removed

- No Anthropic Messages route: the native route is the measured default and no reference harness uses
  `/v1/messages`.

## ./openai-codex

## [Unreleased]

- New provider package (plan 204 Task 5): `@arnilo/prism-ai/openai-codex` registers the
  `openai-codex` provider for OpenAI models on a ChatGPT plan through Sign in with ChatGPT. The
  grant lives in a writable `keyring:` ref (default `keyring:openai-codex`), is refreshed per request
  inside a five-minute margin, and persists the rotated record before it is used. The package declares
  `capabilities: ["credentials", "credentials:write"]`; an `env:` credential ref is refused at load,
  and a missing record records `openai-codex: not signed in` and still registers the provider.
- One stateless route: `POST /responses` with `store: false`, `stream: true`, and
  `include: ["reasoning.encrypted_content"]`. `prompt_cache_key` is clamped to 64 characters; the same
  key travels as `session_id` and `x-client-request-id`. Fourteen route-refused fields are deleted
  after the body is built, `max_output_tokens` passes through with a local minimum of 16, and
  `previous_response_id` is never sent.
- Errors map through `providerHttpError`: a plan usage limit classifies `quota` with a message naming
  ChatGPT Settings → Usage, `invalid_user` asks for a new sign-in, and nothing in the table is retried.
- Model catalog: static `gpt-6.1-sol` (500 000 context) and `gpt-6-luna` (272 000), plus `GET /models`
  discovery that keeps `visibility: "list"` entries and maps their windows, modalities, and reasoning
  levels. `maxOutputTokens` is left undeclared because the route enforces no ceiling.
- Wire recordings for the Responses route (`text`, `tool-loop`, `structured-output`, `image`, `cache`,
  and three error bodies), plus `runProviderLiveScenarios` on the new `responses` route.

## ./opencode-go

## [Unreleased]

### Changed

- Rebuilt `createOpenCodeGoProvider` on the shared routed builder (`createRoutedProvider`) with dual routes: `openai` (`/chat/completions`) and `anthropic` (`/messages`) (plan 183 Task 3).
- Enforced session correlation requirement (`require: { sessionId: true }`) failing closed with `ProviderRequirementError` before any fetch when `options.sessionId` is missing.
- Added session affinity routing via `x-opencode-session` header derived from sanitized `cacheKey ?? sessionId` (clamped to 128 characters).
- Added wire test recordings in `src/__tests__/wire/openai/` with full `providerConformance({ recordings })` coverage across both routes.
- Exported route definitions `OPENCODE_GO_CHAT_ROUTE`, `OPENCODE_GO_MESSAGES_ROUTE`, affinity helper `opencodeSession`, and `OPENCODE_SESSION_ID_MAX_LENGTH`.

### Removed

- Removed obsolete internal wire, cache, and thinking helper exports: `openAIChatBody`, `openAIChatEvents`, `serializeOpenCodeGoChatMessage`, `anthropicMessagesBody`, `anthropicMessagesEvents`, `applyOpencodeAnthropicCacheControl`, `opencodeAnthropicCacheEnabled`, `opencodeOwnedHeaders`, `opencodeSessionId`, `openCodeGoPreserveThinking`, `openCodeGoReasoning`, `openCodeGoReasoningEffort`, `openCodeGoThinking`, `stripOpenCodeGoOwnedCompat`.


- New provider package (plan 152 Task 4): `@arnilo/prism-ai/opencode-go` replaces the
  `@arnilo/prism-providers/opencode-go` subpath. The default export is a `definePackage` definition
  that registers the `opencode-go` provider, declares `capabilities: ["credentials"]`, and takes a
  ref-only config (`apiKey` defaults to `env:OPENCODE_GO_API_KEY`). The key resolves through the credentials slot on every request; a
  missing key records a `warn` status note, registers anyway, and fails a run with
  `credential_unavailable`. `models()` delegates to `listOpenCodeGoModels` and runs only when `agent.models.list()` is called. The raw factories, the wire helpers, and the catalog stay
  named exports.

## [0.1.0] - 2026-08-09

- Release-graph anchor: every first-party manifest carries `0.1.0` and `0.0.28` changelog sections.
  This package is introduced on the lockstep line by plan 152 Part B.

## [0.0.28] - 2026-08-08

- Release-graph anchor (see above); no published artifacts predate the 0.12 line.

## ./openrouter

## [Unreleased]

- Restore OpenRouter as a lockstep Prism provider: Chat Completions, per-request secret refs, discovery, routing and attribution, reasoning replay, explicit Anthropic cache markers and sticky affinity. Offline synthetic fixtures cover terminal errors, tools and cache usage; paid live cache tests default off.

## ./typesafe

## [Unreleased]

### Added

- New provider package (plan 152 Task 5): `@arnilo/prism-ai/typesafe` replaces the
  `@arnilo/prism-providers/typesafe` subpath. The default export is a `definePackage` definition that
  registers the `typesafe` provider, declares `capabilities: ["credentials"]`, and takes a ref-only config
  (`apiKey` defaults to `env:TYPESAFE_API_KEY`, plus `baseUrl`, `models`). The key resolves through the
  credentials slot on every request; a missing key records a `warn` status note, registers anyway, and fails
  a run with `credential_unavailable`. The raw factory, the wire helpers, the cache/thinking helpers, and the
  catalog stay named exports.

### Changed

- Rebuilt on `systemOneProviderPackage` from `@arnilo/prism/provider-kit` sharing single-shape decision-provider implementation with Laya.
- Added `TYPESAFE_DEFAULT_API_KEY_REF` to named exports.
- Plaintext remote endpoint warning now warns through System One in `provider-kit`, printing only the origin without userinfo.
- Implemented `systemOneConformance` coverage with offline wire recordings and symmetrical source equivalence check (`jev_and_laya_sources_match_with_vendor_masked`).

## [0.1.0] - 2026-08-09

- Release-graph anchor: every first-party manifest carries `0.1.0` and `0.0.28` changelog sections.
  This package is introduced on the lockstep line by plan 152 Part B.

## [0.0.28] - 2026-08-08

- Release-graph anchor (see above); no published artifacts predate the 0.12 line.
