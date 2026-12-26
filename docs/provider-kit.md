# Provider kit

## What it does

`@arnilo/prism/provider-kit` is the wire code that model providers share: bounded HTTP and SSE reading, the
routed-provider builder (`createRoutedProvider`), protocol codecs (`openai-chat`, `anthropic-messages`,
`openai-responses`),
System One client helpers, JSON-schema and media helpers, package helpers (`defineProviderPackage`, `providerPackageInstance`),
and the provider conformance suite. It holds no vendor catalog, endpoint, or credential default: the protocol wire mappings
it carries are named for their protocol and are configured through route declarations and codec options.
A provider package imports it; the kernel's built-in `openai-compatible` provider imports it from `src/provider-kit/`.

Importing it does not load the agent runtime (no `createAgent`, no session).

## When to use it

- A native provider package builds its `ModelProvider` on `createRoutedProvider` (or `createOpenAICompatibleProvider`),
  the protocol codecs (`openAIChatBody`/`openAIChatEvents`, `anthropicMessagesBody`/`anthropicMessagesEvents`), or transport helpers.
- A native provider package wraps itself in `defineProviderPackage` and exports the factory split from
  `providerPackageInstance` instead of hand-copying the schema, credential source, and envelope.
- A package or host wraps an existing `ModelProvider` in a `definePackage` instance with `providerPackage`.
- A provider package test asserts the shared stream/secret/usage/auth contract with `providerConformance` or verifies
  offline wire fidelity with `replayFetch` and `assertRecordedStreamConforms`.

## Inputs / request

Provider kit functions consume normalized kernel `ProviderRequest` objects:

```ts
export interface ProviderRequest {
  readonly model: ModelSpec;
  readonly messages: readonly Message[];
  readonly tools?: readonly ToolDefinition[];
  readonly limits?: ProviderLimits;
  readonly options?: ProviderRequestOptions;
  readonly headers?: Record<string, string>;
  readonly signal?: AbortSignal;
}
```

A routed provider is configured with `createRoutedProvider(options)`:
- `id`: Provider ID string.
- `baseUrl`: Base URL string.
- `apiKey`: a `SecretSource` (`() => Promise<string | undefined>`; build it with `refSource()` from an `env:`/`keyring:` ref). A literal string does not type-check. `resolveApiKey(request)` resolves per request instead.
- `resolveExtraHeaders(request)` can look up provider headers asynchronously. It runs after key resolution; its result goes over `extraHeaders` and under route, affinity and authentication headers.
- An abort of `request.signal` ends both awaits at once with the abort reason, even if the key or header lookup never answers. The lookup itself is not cancelled, so a shared refresh other turns wait on keeps running. `resolveProviderApiKey(source, resolveCustom, request)` honors `request.signal` the same way, so a custom provider that resolves its key through it gets the same bound.
- `routes`: Record of route definitions keyed by route name (`RoutedProviderRoute`). Each route declares `path`, `format` (`"openai-chat" | "anthropic-messages" | "openai-responses"`), `auth`, optional `codec` options, `affinity`, and optional `require`.
- `fetch`: Optional custom or replay `fetch` implementation.
- `onResponse({ status, headers }, request)`: Optional. Reads metadata from the response headers; see [Response metadata](#response-metadata).
- `streamLimits`: Optional wire ceilings, `{ maxEventBytes?, maxBufferBytes?, maxResponseBodyBytes? }` (defaults 256 KiB, 512 KiB, 64 KiB; on the Messages and Responses wires 4 MiB, 8 MiB, 64 KiB, because the result of a vendor-run tool is one event). They reach the SSE reader of every codec and the error-body read. The host sets them: a provider package exposes them as a `transport` config key (`transportProperty()` builds its schema, `ProviderTransportConfig` its type), and a provider response never raises them. Every limit and its host path is listed in [limits.md](limits.md).

## Outputs / response / events

A provider's `generate(request)` returns an `AsyncIterable<ProviderEvent>` yielding standard provider events:
- `content_delta`: Incremental text and thinking deltas (`TextContentDelta`, `ThinkingContentDelta`), citations on a text delta, and whole `server_tool` blocks.
- `tool_call_delta` / `tool_call`: Streaming and complete tool call descriptions.
- `usage`: Normalized inclusive usage tokens (`inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `totalTokens`).
- `done`: Terminal event with `stopReason` taxonomy and optional final usage. `responseModel` is the model id the response body names; the three codecs fill it, and it is absent when the body names none. `response` is the `onResponse` result.
- `error`: Terminal event with sanitized error code and message. `error.details.response` is the `onResponse` result.

### Response metadata

`onResponse` runs once per HTTP response, error responses too, before the body is read. A retry is a new response, so it
runs again. `standardResponseMetadata(headers)` reads the common headers:

```ts
createRoutedProvider({ id: "gw", baseUrl, routes, onResponse: ({ headers }) => standardResponseMetadata(headers) });
// { requestId: "req_123", rateLimit: { remainingRequests: 59, remainingTokens: 14000, resetRequests: "1s", resetTokens: "6m0s" } }
```

It reads `x-request-id` or `request-id`, and the `x-ratelimit-*` or `anthropic-ratelimit-*` counts and resets. A reset
stays as the provider wrote it: a duration or a timestamp. It returns `undefined` when no header is present.

- `turn.completed` carries the result as `metadata.response`. On a failed call `error.details.response` has it too.
  `run.failed` and `RunResult.error` do not. A turn that a steer or an abort ends early has no `metadata.response`.
- `metadata.response.requestId` is the provider's id for the HTTP request. `metadata.requestId` is Prism's own id.
- `mapUsage` gets the result as its third argument, so a provider can put a cost or an id from the headers on `usage`.
- The callback gets a copy of the headers without `Authorization`, cookie, API-key and other credential headers. It cannot
  read the body.
- The result is redacted with the provider's secrets. It must be a JSON object of at most 4 KiB and 64 keys, or it is
  dropped whole. A callback that throws is ignored: the turn goes on without metadata. Return only the headers you need,
  since the result reaches event subscribers.
- No built-in provider sets it. `createOpenAICompatibleProvider` takes the same option; `litellm` uses it for its telemetry.

`providerConformance` and `assertRecordedStreamConforms` verify that streams strictly produce terminal events without secret leaks or out-of-order events.

### Stream errors

Gateways answer HTTP 200 and then stream a terminal error frame. The OpenAI Chat codec treats both shapes as one
terminal `error` and never emits `done` after them:

- a top-level `error` object (OpenRouter: `{"error": {"code": 400, "message": "...", "metadata": {"error_type": "..."}}}`),
- a choice with `finish_reason: "error"`.

The error carries the status as `code`, the redacted `metadata.error_type` and message, and the
`classifyProviderFailure` class. Status 429 is `rate_limited` (`quota` on a quota code or daily-limit text; see [Provider failure classes](#provider-failure-classes)), 502/503
`transient`, and 400/402 `permanent`; a 400/413 frame whose message matches the overflow patterns (or 422, as
SystemOne answers) classifies `context_overflow`. Before any output that class drives the one compact-and-retry
recovery; after output started it fails the run with `ContextOverflowError`.

## Tool results on the wire

A `role: "tool"` message carries one `tool_result` block plus any image blocks. One projection, `serializeToolResultText(message)`, feeds every codec:

- text results reach the model as text — a joined `result` string is sent byte-for-byte, so quotes, tabs, and newlines are no longer JSON-escaped;
- a structured `ToolResult.value` is still `JSON.stringify`'d; a trusted result's text block the value does not already carry (its JSON, or a string inside it) rides after the `tool_result` and is appended to the payload, so text returned beside a status or summary value reaches the model;
- an error is sent as its `message` only when there is no `result`; the Anthropic Messages route also sets `is_error: true`;
- `EMPTY_TOOL_RESULT_TEXT` is sent unchanged;
- a result marked `UNTRUSTED_EXTERNAL_TRUST` arrives pre-wrapped in the kernel's untrusted envelope (`formatUntrustedToolText`), errored or not, so codecs never format or escape it themselves and never send its raw `error.message` (`docs/tools.md`, "Untrusted external results").

Parallel calls on the Messages wire: a run of consecutive `role: "tool"` messages goes out as **one** `user` message whose `content` lists their `tool_result` blocks in call order, the shape Anthropic documents for parallel tool use (separate user messages teach the model to stop calling tools in parallel). Each block keeps its own `cache_control` marker. A round with one result is byte-identical to the one-message-per-result shape. The kernel's message list is unchanged: the merge happens only in `anthropicMessagesBody`, so `./anthropic`, `./bedrock`, `commandcode`, `hyper`, `kilo` and `opencode-go` all send it.

Images follow the route. Anthropic Messages puts them in `tool_result.content` as `text` and `image` blocks (resolved through `resolveProviderMediaMessages`, so `tool_result` media needs no separate path). OpenAI Chat Completions accepts only text in a `tool` message, so `openAIChatBody` appends one `user` message — `Images returned by <tool> (<toolCallId>):` plus the images — after that round's contiguous `tool` replies. OpenAI Responses sends `function_call_output.output` as a list: one `input_text` with the result text, then one `input_image` per image (`url`, else a `data:` URL); a tool result without images keeps its string `output`. When the model declares no image input, all three routes send `[image omitted: the model does not accept images]` as text instead, and `assertMessagesSupportModelCapabilities` no longer fails for an image inside a tool message (images in any other message still fail closed).

**Media budget.** `resolveProviderMediaMessages` fails a request whose media blocks exceed `DEFAULT_MAX_MEDIA_ITEMS_PER_REQUEST` (32) or `DEFAULT_MAX_MEDIA_REQUEST_BYTES` (32 MiB inline), counting every role, tool results included. A long session would hit that on every turn, so a codec that resolves history media calls `budgetProviderMedia(messages, { bounds? })` first and uses its result for everything after: the cache plan, `cache_control` markers, resolution and serialization. Over budget it replaces the oldest media blocks with a text block `[<type> omitted: older than this request's media budget]`, removing `max(1, floor(maxItems / 4))` blocks at a time (the smallest multiple that fits). The omitted set depends only on the messages, so it stays the same until the history grows by another step: the cached prefix changes once per 8 new images, not every turn. Within budget it returns the input array itself. It changes only the provider view, never the stored branch, and it does not relax per-item checks: an item over `maxItemBytes`, a MIME mismatch or a URL fetch past the remaining budget still fail in resolution. The Anthropic Messages codec (so `./anthropic` and `./bedrock`), the Ollama Cloud native body and the System One provider call it; the Chat and Responses codecs pass image URLs/data without resolving and enforce no count.

**Media cache.** Each provider instance that resolves media (`createRoutedProvider`'s Messages route, the Ollama Cloud native route, `createSystemOneDecisionProvider`) owns a `ProviderMediaCache` from `createProviderMediaCache(maxUrlEntries?)` and passes it with the request's session to `resolveProviderMediaMessages(messages, model, { cache, scope: { sessionId } })`. Your own codec does the same; `AnthropicMessagesRouteHooks.mediaCache` hands one to `anthropicMessagesBody`. With a cache, a request resolves only new media instead of the whole history's:

- A **data** block's resolution is kept in a `WeakMap` keyed by the block object. It hits while the session hands the codec the same object: within a run, and across runs while the session's snapshot cache holds. A store re-read, a checkout or a new process creates new objects, which resolve once more. Nothing is hashed. A block that carries a moved `cache_control` marker is a copy and resolves again.
- A **URL** block is fetched once per session. Its first fetch is kept under `<tenantId>:<sessionId>:url:<url>` in a bounded cache (`DEFAULT_PROVIDER_UPLOAD_CACHE_ENTRIES`, 32 entries per provider instance, oldest out). Later requests in that session reuse those bytes, so the image is pinned: if the remote image changes or disappears, the cached prompt prefix does not change and the session does not fail. One session never reads another session's entries. Without a `sessionId`, URL blocks are not cached. The SSRF guard runs on the first fetch, as before.
- Resource (`resourceUri`) blocks are not cached: the loader's permission check runs on every request.
- The item, count and request-byte bounds still run over the whole set, cached items included.

URL blocks that miss the cache are fetched four at a time, after the request's data and resource blocks have been resolved in order. The first failure aborts the other fetches.

### Tool-call ids on the wire

The kernel gives a call whose provider id repeats a new session-unique `id` and keeps the provider's in `providerId` ([Tool-call ids](tools.md#tool-call-ids)). The provider must see only the ids it issued, so `openAIChatBody`, `openAIResponsesBody` and `anthropicMessagesBody` first pass the messages through `toWireToolCallIds(messages)`: each call is sent with `providerId ?? id`, and each tool result (and the Chat `Images returned by` label) with the wire id of the call it answers. A result whose call is not in the request keeps its `toolCallId`. When no call carries a `providerId` the helper returns the same array, so request bytes are unchanged for a session whose provider ids never repeat. `mapMessages`, `serializeMessage` and `applyCacheControl` hooks see the wire ids. A custom codec that does not call these body functions calls `toWireToolCallIds` itself.

### Server tools and citations on the wire

A `server_tool` block and a citation carry the raw vendor data in `wire`. The codec fills it, the kernel adds
`provider`, and only the session entry keeps both.

- `toWireServerTools(messages, provider, format?)`: keeps the blocks this wire can take back and turns every other one
  into a short text note. `format` is `"messages"` or `"responses"`; leave it out for a wire without such blocks. A
  block stays only when `provider` made it, on the same wire, and both halves of a Messages call are there: a vendor
  refuses half a pair. A raw web search citation stays only while a search result in the same request holds its page. The three codec body functions call it. A custom codec calls it itself.
- `messageWithoutWire(message)`: the message without `wire`. Use it before you show or send a stored message.

Both return their input unchanged when there is nothing to do. Citations go back only on the Messages wire, and only for
web search: other citations name a document's position in the request, which changes.

## Request/response example

```ts
const request: ProviderRequest = {
  model: { provider: "acme", model: "acme-fast" },
  messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
};
```

When sent to an `openai-chat` route, `openAIChatBody` serializes the JSON payload:
```json
{
  "model": "acme-fast",
  "messages": [{ "role": "user", "content": "Hello" }],
  "stream": true,
  "stream_options": { "include_usage": true }
}
```

### Tool names on the wire

OpenAI and Anthropic accept only `[a-zA-Z0-9_-]{1,64}` as a function name, while product tools may
carry dots (`memory.recall`, `context.build`). Each routed request therefore builds one
`ToolNameMap` (`createToolNameMap(request.tools)`), serializes the tool list and historical
`tool_call` blocks through `wireToolName`, and decodes the stream back through `productToolName`, so
the model's call reaches the registry under its product name. The map is a bijection: `memory.recall`
becomes `memory_recall`, and a tool already named `memory_recall` in the same request keeps that name
while the dotted one takes `memory_recall_2`. A replayed call for a tool the request no longer
offers is encoded too, because the fallback goes through `wireToolName` rather than passing the
product name through unchanged. A caller that overrides `openAIChatBody` /
`openAIChatEvents` (or the Anthropic and Responses equivalents) directly must pass the same
`toolNames` to both halves.

And `openAIChatEvents` normalizes incoming SSE frames into provider events:
```jsonc
data: {"choices":[{"delta":{"content":"Hi there"}}]}
data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6}}
data: [DONE]
```

## Implementation example

`examples/custom-provider.ts` provides a runnable, offline example of a multi-route custom provider built using `createRoutedProvider` and `replayFetch`.

## Writing a provider package

Writing a provider package follows a clear 5-step progression:
1. **Package shell**: Define package configuration and schema using `defineProviderPackage`, and split non-JSON factory options (`id`, `fetch`) from user config using `providerPackageInstance`.
2. **Routes table**: Declare provider routes using `createRoutedProvider`, configuring endpoint paths, auth headers, and protocol codecs.
3. **Codec options**: Configure serializer and parser behaviors (reasoning replay modes, image capability gating, completion token field names, thinking level resolvers).
4. **Catalog**: Provide static models or implement dynamic discovery in `models()`.
5. **Conformance & fixtures**: Assert stream and safety contracts with `providerConformance`, and verify wire fidelity using recorded recordings with `replayFetch` and `assertRecordedStreamConforms`.

### 1. Package shell

A provider package takes validated JSON configuration (`apiKey` secret ref, optional `baseUrl`, optional `models` catalog) and factory options (`id`, custom `fetch`):

```ts
import type { JsonSchema, ModelConfig, PackageInstance } from "@arnilo/prism";
import {
  baseUrlProperty,
  defineProviderPackage,
  modelsProperty,
  providerPackageInstance,
  registerKeyedProvider,
  secretRefProperty,
} from "@arnilo/prism/provider-kit";

export const ACME_DEFAULT_API_KEY_REF = "env:ACME_API_KEY";

export interface AcmeProviderConfig {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly models?: readonly ModelConfig[];
}

export interface AcmeProviderPackageOptions {
  readonly id?: string;
  readonly fetch?: typeof fetch;
}

const configSchema: JsonSchema = {
  type: "object",
  properties: {
    apiKey: secretRefProperty(ACME_DEFAULT_API_KEY_REF),
    baseUrl: baseUrlProperty("Official base; defaults to the vendor default."),
    models: modelsProperty("Static catalog. When absent, `models()` asks the vendor's `/models` endpoint."),
  },
  additionalProperties: false,
};
```

`defineProviderPackage` binds the kernel version and required API level, defaulting `capabilities: ["credentials"]`. `providerPackageInstance` extracts factory-only options like `fetch` and `id` so they never appear in serialized JSON config.

### 2. Routes table and `createRoutedProvider`

`createRoutedProvider` handles multi-route model providers without vendor-specific branching:
- Dispatches each request to a configured route by reading `request.model.compat?.route` (or defaulting to the first route in `routes`). Unknown routes fail closed with `ProviderRequirementError` (`requirement: "route"`).
- Enforces pre-fetch requirements before calling `fetch` (e.g. `require.sessionId: true` fails closed with `ProviderRequirementError` (`requirement: "sessionId"`)).
- Resolves credentials exactly once per request via `resolveApiKey` / `apiKey` (a `SecretSource` or a per-request resolver). The await is raced against `request.signal`, so `abort()` ends a stalled key read at once.
- Enforces header precedence, lowest to highest: caller headers (`request.options.headers`) < `extraHeaders` < `resolveExtraHeaders` < route `headers` < route affinity headers < the provider's `content-type` and auth headers. Each layer replaces any casing of a name it sets. Caller headers named `content-type`, `authorization`, `x-api-key`, `api-key` or `anthropic-version` are dropped before the other layers apply, so an extra, route or affinity header may set them (a route can pin its own `anthropic-version`). The provider's `content-type` and auth headers (`authorization`, `x-api-key`, `api-key`, and `anthropic-version` on `x-api-key` routes) still win last, so a caller header can never shadow them (`assertProviderOwnedHeadersWin`).
- Enforces bounded error extraction with secret redaction (`assertNoSecretLeak`).
- `routes[x].mapUsage(usage, chunk, response)`: per-route usage mapping. `chunk` is the decoded SSE chunk, so a
  route can read usage fields that only exist on the chunk (cost telemetry, request ids). `response` is the
  [`onResponse`](#response-metadata) result.
- `routes[x].countTokens: { path, body, tokens }`: the vendor's token-count endpoint for a route. Any route that sets it
  gives the provider `countTokens(request)`, which agents with [`models.countTokens: "native"`](models.md#counting-input-before-a-send)
  call. It posts `body(turnBody)` to `baseUrl` + `path` with the key and headers of a turn, and `tokens(json)` reads the total.
  `body` should keep only fields the endpoint accepts. Do not leave out a field that adds input tokens: a refused count
  falls back to the estimate, but a count that is too low misleads. A rejected count throws a redacted error. `onResponse`
  is not called. A provider without `createRoutedProvider` adds `countTokens` itself and must honor `request.signal`.

```ts
import type { ModelProvider } from "@arnilo/prism";
import { createRoutedProvider, type SecretSource } from "@arnilo/prism/provider-kit";

export function createAcmeProvider(options: { apiKey: SecretSource; baseUrl?: string; fetch?: typeof fetch }): ModelProvider {
  return createRoutedProvider({
    id: "acme",
    baseUrl: options.baseUrl ?? "https://api.acme.example/v1",
    apiKey: options.apiKey,
    fetch: options.fetch,
    routes: {
      openai: {
        format: "openai-chat",
        path: "/chat/completions",
        auth: "bearer",
        codec: {
          reasoningReplay: "reasoning_content",
          imageInput: "capability-gated",
          maxTokensField: "max_tokens",
        },
      },
      anthropic: {
        format: "anthropic-messages",
        path: "/messages",
        auth: "x-api-key+bearer",
      },
    },
  });
}
```

### 3. Codec options

Each route binds a wire protocol codec:
- **OpenAI Responses (`openai-responses`)**:
  - `store` (default `false`): the wire `store` flag. A stateless request also forces
    `include: ["reasoning.encrypted_content"]`, so the next turn can replay reasoning it was never allowed to keep.
  - `stream` (default `true`): the wire `stream` flag.
  - `include`: extra `include` values; merged with the encrypted-reasoning include when `store` is false.
  - `omitFields`: body keys deleted **after** construction, so a model's `parameters` or a caller's `extra` cannot
    re-add a field the route refuses. `OPENAI_RESPONSES_UNSUPPORTED_FIELDS` is the measured list of 14.
  - `promptCacheKeyMax` (default `64`): `prompt_cache_key` is `options.cacheKey ?? options.sessionId`, truncated to
    this many characters.
  - `reasoningSummary`: the `reasoning.summary` value; absent means the model's compat decides.
  - `imageInput`, `strictCompletion`, `stripOwnedCompat`, `transformBody`: as in the Chat codec.

  The body never sets `previous_response_id`: the HTTP route is stateless, so a stored response is not resumed even
  when a caller supplies a continuation or the compat key. `max_output_tokens` passes through from
  `parameters.max_output_tokens` (or the portable `maxTokens`); a value under
  `OPENAI_RESPONSES_MIN_OUTPUT_TOKENS` (16) throws `ResponsesMaxOutputTokensError` locally rather than failing at the
  provider.
- **OpenAI Chat (`openai-chat`)**:
  - `reasoningReplay`: Controls how previous thinking content is replayed to the model:
    - `"reasoning_content"`: emitted as OpenAI-compatible `reasoning_content` field on assistant messages.
    - `"reasoning_details"`: replayed as `assistant.reasoning_details` entries, unchanged and in order (the entries
      the stream produced, stored as each thinking block's `data`; a coalesced block's `signature` holds the list).
    - `"fold"`: folded into `content` as plain text parts, with no marker. Opt-in only: the model then reads the
      reasoning as something the assistant said, including reasoning another provider produced.
    - `"drop"` (default): omitted from the message payload.
    `createOpenAICompatibleProvider` takes the same `reasoningReplay` option and forwards it to its route; set
    `"reasoning_content"` for an endpoint that expects its reasoning back in that field (for example during a tool loop).
  - `cacheControl: "anthropic-blocks"` (Chat wire): stamps `cache_control: {type: "ephemeral"}` (plus `ttl: "1h"`
    when the model declares `cache.longRetention` and the request asks for long retention) at the breakpoints
    resolved by `resolvePromptCachePlan`. Default breakpoints match pi: `system_prompt`, `tools`, `last_message`;
    a string `content` becomes a one-part array and markers land only on non-empty text parts. Absent means no
    markers.
  - `cacheControlOnTools: true`: also marks the last tool definition, only for gateways that cache tool
    definitions.
  - `imageInput`:
    - `"capability-gated"` (default): throws `ProviderRequirementError` (`requirement: "images"`) if images are sent to a model without `image_input` capability.
    - `"always"`: passes image content parts through regardless of declared model capabilities.
  - `maxTokensField`:
    - `"max_tokens"` (default): uses standard OpenAI `max_tokens`.
    - `"max_completion_tokens"`: uses `max_completion_tokens` (for reasoning models such as o1/o3).
  - Thinking and compat resolvers:
    - `resolvePreserveThinking(req)` / `preserveThinking`
    - `resolveReasoningEffort(req, levels?)` / `reasoningEffort`: snaps reasoning effort to declared model levels.
    - `resolveThinkingObject(req)` / `thinkingObject`: transforms thinking into `{ type: "enabled", budget_tokens }`.
    - `resolveReasoningObject(req)` / `reasoningObject`: transforms reasoning into `{ effort }`.
    - `stripOwnedCompat(compat, extraKeys)`: cleans vendor-owned compat keys so they are not leaked to upstream providers.
- **Anthropic Messages (`anthropic-messages`)**:
  - `anthropicMessagesBody(request, hooks)`: builds Anthropic `/v1/messages` JSON payload with effort, thinking, and message mapping.
  - `anthropicMessagesEvents(body, options?: AnthropicMessagesEventsOptions)`: parses SSE events into `ProviderEvent` stream, normalizing usage via `normalizeUsage` and mapping stop reasons.
  - `structuredOutput` hook (default off): sends `options.structuredOutput` as `output_config.format` (`json_schema`). Only the first-party Claude API documents the field, so without the hook the codec throws `unsupported_model` instead of sending a schema a gateway may drop.
  - `transformBody(body, request)`: the final body transform, applied after `extra` and the resolved `thinking` / `output_config`, as in the Chat and Responses codecs. `encode()` shows its result. Kilo uses it to merge `provider.data_collection` into a host `extra.provider` object.
  - Route `auth`: `"x-api-key"` sends `x-api-key` and `anthropic-version: 2023-06-01` only (the first-party API, `@arnilo/prism-ai/anthropic`). `"x-api-key+bearer"` also sends `Authorization: Bearer`, which gateways expect.

### 4. Catalog

A keyed package registers through `registerKeyedProvider(prism, spec)`. It reads `prism.config.apiKey` (default `spec.ref`), records a status note when the ref resolves to nothing (`warn` `<label>: no API key at <ref>`, or `spec.missingKeyNote(ref)`), and registers the provider anyway, so a credential problem never becomes `Unknown provider`. `create({ apiKey, baseUrl, transport })` builds the provider; `apiKey` is a `refSource` that resolves through the credentials slot with each request, so a per-principal slot sees the caller. `auth(ref)` declares the provider's auth methods.

`models()` answers, in order:

1. the configured `prism.config.models`, as is;
2. else `list({ provider, apiKey, baseUrl, maxBodyBytes, fetch })`: live discovery, with `maxBodyBytes` set from `transport.maxCatalogBytes` when the host sets it. `models()` has no request, so discovery resolves the ref without one. A listed model without a `cost` takes the whole `cost` of the `offline` entry with the same model id; a live `cost` is used as is, and the two are never mixed;
3. else the package's `offline` catalog, re-stamped with the provider id, when `list` throws (no key, an HTTP error, an oversize body) or there is no `list`.

Without `offline`, a failed `list` rethrows. The kernel does not cache a rejected `models()`: the model is described from the bare ref for that call, and the catalog is asked again after 60 s (see [Packages](packages.md)).

```ts
setup: (prism) =>
  registerKeyedProvider(prism, {
    id,
    ref: ACME_DEFAULT_API_KEY_REF,
    label: "acme",
    create: ({ apiKey, baseUrl }) => createAcmeProvider({ apiKey, baseUrl, fetch: options.fetch }),
    list: listAcmeModels,
    offline: acmeModels,
    fetch: options.fetch,
  }),
```

A package with its own setup (Kilo: two refs, a per-request organization, device login) uses the same rule through `keyedCatalog({ id, configured, list, offline })`.

### 5. Conformance and recorded fixtures

A provider package asserts contract compliance using `providerConformance` and verifies wire behavior against offline fixtures using `replayFetch` and `assertRecordedStreamConforms`:

```ts
import { providerConformance, replayFetch, assertRecordedStreamConforms } from "@arnilo/prism/provider-kit";

// Contract validation: secret redaction, header priority, usage accounting, stream order
await providerConformance(() => createAcmeProvider({ apiKey: async () => "sk-test", fetch: fakeFetch }), {
  request,
  secrets: ["sk-test"],
  headers: {
    owned: { authorization: "Bearer sk-test" },
    caller: { authorization: "x-spoof", "x-trace": "1" },
    captured: () => lastHeaders,
  },
});

// Offline recorded replay fixture:
const recording = JSON.parse(readFileSync("path/to/fixture.json", "utf8"));
const provider = createAcmeProvider({
  apiKey: async () => "dummy-key",
  fetch: replayFetch(recording),
});
await assertRecordedStreamConforms({
  provider,
  request,
  recording,
  expect: { text: "Hello from recorded model" },
});
```

### Complete package implementation

`examples/custom-provider.ts` provides a runnable, offline example of a multi-route custom provider using `createRoutedProvider` and `replayFetch`.
The complete native package brings these pieces together:

```ts
import type { JsonSchema, ModelConfig, PackageInstance } from "@arnilo/prism";
import {
  baseUrlProperty,
  defineProviderPackage,
  modelsProperty,
  providerPackageInstance,
  registerKeyedProvider,
  secretRefProperty,
} from "@arnilo/prism/provider-kit";

export const ACME_DEFAULT_API_KEY_REF = "env:ACME_API_KEY";

export interface AcmeProviderConfig {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly models?: readonly ModelConfig[];
}

export interface AcmeProviderPackageOptions {
  readonly id?: string;
  readonly fetch?: typeof fetch;
}

const configSchema: JsonSchema = {
  type: "object",
  properties: {
    apiKey: secretRefProperty(ACME_DEFAULT_API_KEY_REF),
    baseUrl: baseUrlProperty("Official base; defaults to the vendor default."),
    models: modelsProperty("Static catalog. When absent, `models()` asks the vendor's `/models` endpoint."),
  },
  additionalProperties: false,
};

function definitionFor(options: AcmeProviderPackageOptions) {
  return defineProviderPackage<AcmeProviderConfig>({
    name: "@arnilo/prism-provider-acme",
    description: "Acme provider package for Prism.",
    config: configSchema,
    setup: (prism) => {
      const id = options.id ?? "acme";
      return registerKeyedProvider(prism, {
        id,
        ref: ACME_DEFAULT_API_KEY_REF,
        label: "acme",
        create: ({ apiKey, baseUrl }) => createAcmeProvider({ apiKey, baseUrl, fetch: options.fetch }),
        list: listAcmeModels,
        offline: acmeModels,
        fetch: options.fetch,
      });
    },
  });
}

const definition = definitionFor({});

export default definition;

export function acme(options: AcmeProviderPackageOptions & AcmeProviderConfig = {}): PackageInstance {
  return providerPackageInstance(definition, definitionFor, ["id", "fetch"], options);
}
```

### 4. System One decision providers (`systemOneProviderPackage`)

Prism decision models (such as `@arnilo/prism-ai/typesafe` and `@arnilo/prism-ai/laya`) follow a single standardized shape over `provider-kit`:
- **`systemOneProviderPackage(spec)`**: Generates the package definition and instance factory from a uniform specification (`name`, `providerId`, `label`, `defaultBaseUrl`, `defaultKeyRef`, `keyRequired`, `models`, and optional `createProvider`).
- **`createSystemOneDecisionProvider(options)`**: Implements the `ModelProvider` contract over `POST /v1/systemone`. Validates fail-closed that requests provide `options.structuredOutput` with a JSON schema, forbids `tools`, and checks `boolean_threshold` in `request.options.compat`. It also exposes `decisions()`, which returns raw answers (probabilities, confidence, legend, usage, timing) without the schema renderer.
- **`path` (default `/v1/systemone`)**: `createSystemOneDecisionProvider` and `systemOneProviderPackage` config accept a path so a host can target Foundry (`/providers/microsoft/v1/systemone`) or another deployment without forking. A path without a leading `/` is a construction error. `normalizeSystemOnePath` is exported for custom clients.
- **Images**: user image parts become inline `data:image/*` URLs in the request `images` field; the field is omitted when empty, so text-only bodies are byte-identical to earlier recordings. The generate path resolves media once (`resolveProviderMediaMessages`) and fails before fetch when the model does not declare `input: ["image"]`; the decide path enforces the same capability through the resolved model when the provider has a catalog. `SystemOneBody.images` mirrors the wire field.
- **Retries (`maxRetries`)**: the shared client (`postSystemOne`) retries 429 and 5xx itself, honoring `Retry-After` up to its 1 s ceiling. `decisions()` runs outside the agent loop and keeps the client default of 2 retries (3 requests). A model turn (`generate`) runs inside the agent's retry policy, and so does a package's `models.client` call, so it passes `maxRetries: 0` unless the package config sets `maxRetries`: one policy attempt is one request. Before this, a throttled endpoint took 4 policy attempts × 3 requests = 12 requests per failed turn; now it takes 4. A host that sets `maxRetries` gets both layers again (`maxAttempts × (maxRetries + 1)` requests).
- **`decisions()` and catalogs**: a provider built from a curated catalog (Jev, Laya) resolves the requested model id and rejects images for text-only entries; an id outside the catalog is trusted to the caller. 401/422 map to `DecisionsError("invalid_request")` with the credential redacted.
- **Plaintext endpoint warning (`warnIfPlaintextRemote`)**: Warns if a non-loopback `baseUrl` uses unencrypted `http://`. Prints the origin only (no path, query, or credentials) so userinfo is never leaked. Loopback hosts (`localhost`, `127.0.0.1`, `[::1]`) connect cleanly without warning.
- **Key-required vs key-optional**: Cloud hosted providers (e.g. TypeSafe Jev) declare `keyRequired: true` (missing key emits `status.note("warn", ...)`); local/self-hosted providers (e.g. Laya) declare `keyRequired: false` (missing key notes nothing and outgoing requests omit `Authorization` headers).
- **`systemOneConformance(options)`**: Comprehensive conformance test covering tool rejections, schema rendering, 401/422 status mapping, malformed success responses, single credential resolution per request, secret redaction, and wire fixture replay. It also covers `decisions()`: raw answers with probabilities intact, the omitted/forwarded `images` field, custom paths, decide-side 401/422 mapping, and one credential resolution per call.

## Provider failure classes

`classifyProviderFailure(error)` (also stamped by `httpStatusError` and `providerHttpError`) reads the wire evidence only and returns `ErrorInfo.failureClass`. The default retry policy (`isTransientErrorInfo`) acts on it, so a provider gets correct retries by stamping the class or a status `code`, never by wording its message.

| Evidence | `failureClass` | Retried by default |
| --- | --- | --- |
| Status 401 / 403 | `auth` | no |
| Status 429, a quota code: the error's `errorCode`, a `code=<token>` in the message, or a `"code"`/`"type"` string in the body equal to `insufficient_quota`, `quota_exceeded`, `billing_hard_limit_reached`, `usage_limit_reached`, `GoUsageLimitError`, or ending in `_usage_limit_exceeded` | `quota` | no |
| Status 429 with `retryAfterMs` (a `Retry-After` header) | `rate_limited` | yes, honoring `Retry-After` up to `maxRetryAfterMs` |
| Status 429, message names `insufficient quota`/`credit`/`balance`, `exceeded your current quota`, `usage limit`, `weekly limit`, `session limit`, `daily limit` or `daily quota` (case-insensitive; space, `_` or `-` between words) | `quota` | no |
| Status 429 | `rate_limited` | yes, honoring `Retry-After` up to `maxRetryAfterMs` |
| Status 400 / 413 / 422, body matches `context_length_exceeded`, `maximum context length`, `context window exceeds limit` or `prompt is too long` | `context_overflow` | no; one compaction-and-retry in [loops](loop.md) |
| Status 408 / 425 (request timeout, too early; OpenRouter answers 408 for an upstream timeout) | `transient` | yes |
| Status ≥ 500 | `transient` | yes |
| Any other 4xx (409 included) | `permanent` | no, unless the host lists the status in `createDefaultRetryPolicy({ transientCodes })` |
| No status, network `code` (`ECONNRESET`, `ECONNREFUSED`, `ECONNABORTED`, `ETIMEDOUT`, `EAI_AGAIN`, `ENETUNREACH`, `ENOTFOUND`, `EPIPE`, `UND_ERR_CONNECT_TIMEOUT`, on the error or its `cause`) | `transient` | yes |
| No status, stream wire `code` `rate_limit_error` (Anthropic) or `rate_limit_exceeded` (Responses) | `rate_limited` | yes |
| No status, stream wire `code` `overloaded_error` / `api_error` (Anthropic) or `server_error` / `server_is_overloaded` (Responses) | `transient` | yes |
| No status, a quota code or phrase as for 429 | `quota` | no |
| Anything else | `unknown` (an Anthropic `error` event of another type is `permanent`) | no |

Rows are checked top to bottom. The bare word "quota" decides nothing: an Azure OpenAI per-minute limit links `aka.ms/oai/quotaincrease` and a Gemini `RESOURCE_EXHAUSTED` says "check quota", and both are rate limits. Codes are read by a bounded token match over the first 64 KiB of the message, not `JSON.parse`, because a package hint can precede the body. `providerHttpError` sets a given `decision.errorCode` on the error (not enumerable) for this check. Cost: a quota that matches none of these is retried, so it spends up to `maxAttempts - 1` (by default three) more requests before the run fails.

A route whose overflow body is not distinguishable falls back to the session's estimate-versus-window check, not to a status-only rule. `ErrorInfo.code` keeps a string only when it is a short token (`/^[A-Za-z0-9_.:-]{1,64}$/`); provider text in any other shape is dropped, so it cannot reach events unredacted.

`parseRetryAfterMs(source, bodyRetryAfter?, now?)` is the one backpressure parser: it reads `retry-after-ms`, then `Retry-After` (delay-seconds or an HTTP date), then a body value in seconds the caller passes (for routes that put the hint in the error body), from `Headers`, a plain header record, or one raw header value. It returns whole milliseconds, or `undefined` for a missing, malformed or negative value. Put the result on the error as `retryAfterMs`: `httpStatusError` does this from the response headers, and `providerHttpError` sets the decision's `retryAfterMs` as a read-only property (a finite value ≥ 0; the message keeps `retry_after_ms=` for people), so `errorToErrorInfo` copies it and the default policy waits exactly that long, within `maxRetryAfterMs`. A package that knows better than the classifier passes `failureClass` in the decision (kilo: a 413 is `permanent`); the builder's `failureClass` property cannot be redefined afterwards.

`providerHttpErrorMapper({ name, hints?, body?, decide? })` builds a package's `mapHttpError` from a table instead of a hand-written function. `hints` maps a status to remediation text, or to a function of the raw body that returns it (`""` adds nothing); `default` answers any status without its own entry. The hint goes in front of the body, `Retry-After` is read with `parseRetryAfterMs(response.headers)`, and the error is built by `providerHttpError`, so the body still meets `redactSecrets` in one place. `body(bodyText, status)` rewrites the body after the hint is chosen (kilo drops a non-Kilo billing link; litellm masks key fingerprints), and `decide(response, bodyText)` sets the decision fields the package knows (`errorCode`, a `retryAfterMs` override where `undefined` drops the header's, or `failureClass`). It returns a `ProviderHttpErrorMapping`, the `(response, bodyText, secrets) => Error` shape `mapHttpError` takes.

```ts
mapHttpError: providerHttpErrorMapper({
  name: "OpenRouter",
  hints: {
    401: "Check the OPENROUTER_API_KEY ref and API key permissions. ",
    429: (body) => (/daily|per.day/i.test(body) ? "Daily quota exhausted. " : ""),
  },
}),
```

## Request timeouts

`fetchWithStreamTimeouts(input, init, { fetch, timeouts })` is the `fetch` for every provider turn request. It
arms a connect timer until the response headers arrive and, while the body is being read, an idle timer that every
chunk re-arms (one timer per request, refreshed, so a healthy stream allocates nothing per chunk). Either one aborts
the request and fails it with `code: "ETIMEDOUT"`, `failureClass: "transient"`, and a message that names the timeout
and its duration and carries no response body. It wraps the response body stream, so SSE, NDJSON and JSON readers
all get the idle timer, and it races the fetch so a timeout wins even over a transport that ignores its signal.
`init.signal` (the run's abort) still wins and surfaces as an abort. Defaults are 60,000 ms connect and 300,000 ms
idle; `timeouts` is `request.options?.timeouts`, `null` disables one, and a non-positive value fails before the fetch.

A run does not depend on any of this to stop. When the run is aborted or reaches `limits.maxWallTimeMs`, the kernel
stops reading the stream at once, calls the iterator's `return()` without waiting for it, and drops what arrives
later, so a custom provider or `model.call` wrapper that ignores `request.signal` cannot hold it. Such a provider
keeps its socket open until it notices, so honor the signal anyway. A provider also finds `request.signal` aborted
after its own turn failed, and a credential it resolves with an aborted request carries no session or principal.

`createRoutedProvider`, the SystemOne client (`postSystemOne`) and the Ollama Cloud native route call it. **A
provider that sends its own turn request must call it too, passing `request.options?.timeouts`**; there is no
per-provider timeout code. `providerConformance` (recorded mode) and `systemOneConformance` check this with a stalled
connect and a stalled body. Catalog, quota, OAuth and spend-log fetches are not turn requests and do not use it.

## Shared surface inventory

| Group | Exports |
| --- | --- |
| Transport | `fetchWithStreamTimeouts`, `readSseEvents`, `readSseData`, `readBoundedResponseText`, `readBoundedResponseJson`, `httpStatusError`, `ProviderTransportError`, `classifyProviderFailure`, `parseRetryAfterMs`, `parseJsonObjectArguments` |
| Routed provider | `createRoutedProvider`, `assertNotAborted`, `resolveProviderApiKey`, `createOpenAICompatibleProvider`, `standardResponseMetadata` |
| Codecs | `openAIChatBody`, `buildOpenAIChatBody`, `openAIChatEvents`, `serializeOpenAIChatMessage`, `serializeOpenAITool`, `mapOpenAIChatUsage`, `anthropicMessagesBody`, `anthropicMessagesEvents`, `toWireToolCallIds` |
| JSON helpers | `cleanObject(value, { dropEmptyArrays? })` (drops `undefined` fields, and empty arrays when asked), `isRecord` (the [`@arnilo/prism/util`](util.md#isrecord-and-asrecord) function), `nonEmptyString` |
| Wire replay | `replayFetch`, `assertRecordedStreamConforms` |
| System One | `createSystemOneDecisionProvider`, `systemOneProviderPackage`, `systemOneConformance`, `warnIfPlaintextRemote`, `askSystemOneDecisions`, `normalizeSystemOnePath`, `DEFAULT_SYSTEMONE_PATH`, `createSystemOneClient`, System One schema and options |
| Usage | `normalizeUsage`, `mapOpenAIChatUsage` (a positive `completion_tokens_details.reasoning_tokens` becomes `metadata.reasoningTokens`, as on Responses), `mapSystemOneUsage` |
| Retry | `providerHttpError`, `providerHttpErrorMapper`, `parseErrorBody`, `RETRYABLE_STATUSES` (and `parseRetryAfterMs`, under Transport) |
| Thinking | `normalizeThinkingLevel`, `snapThinkingLevel`, `applyThinkingLevel`, `applyThinkingLevelForModel`, `THINKING_LEVELS`, `resolvePreserveThinking`, `preserveThinking`, `resolveReasoningEffort`, `reasoningEffort`, `resolveThinkingObject`, `thinkingObject`, `resolveReasoningObject`, `reasoningObject`, `stripOwnedCompat`, `DEFAULT_OWNED_COMPAT_KEYS` |
| Cache | `anthropicCacheEnabled`, `applyCacheControl`, `resolvePromptCachePlan`, `sanitizeCacheKey`, `systemCacheControlField`, `cacheUsageReport`, `cacheHitRate`, `cacheSavings` |
| Request policy | `applyDefaultProviderRequestOptions`, `mergeProviderRequestOptions`, `ProviderRequirementError` |
| Structured output | `validateStructuredOutputOptions`, `assertStructuredOutputRequestSupported`, `parseStructuredOutput` (the kernel's parse-and-validate step behind `RunResult.output`), `resolveStructuredOutputRun` (a session run's `mode` resolution), `structuredOutputInstruction` (the prompted block), `structuredOutputRepairMessage`, `DEFAULT_STRUCTURED_OUTPUT_REPAIRS`, `MAX_STRUCTURED_OUTPUT_REPAIRS`, `StructuredOutputError`. A codec calls `assertStructuredOutputRequestSupported`; a codec whose wire cannot carry a schema throws `unsupported_model` instead of dropping it. See [Structured output](models.md#structured-output). `withoutStructuredOutput` and `artifactStructuredOutputRequest` were removed: they served an artifact-loop mode that never shipped. |
| Schema, media | `canonicalizeJsonSchema`, `budgetProviderMedia`, `resolveProviderMediaMessages`, `createProviderMediaCache`, `assertProviderMediaCapability`, upload-cache helpers |
| Package | `providerPackage(name, providers, description?)` |
| Provider package | `defineProviderPackage`, `providerPackageInstance`, `registerKeyedProvider`, `keyedCatalog`, `secretRefProperty`, `baseUrlProperty`, `modelsProperty`, `modelEntrySchema`, `refSource`, `optionalRefSource`, `ProviderPackageDefinitionSpec`, `RegisterKeyedProviderSpec`, `KeyedCatalogSpec` |
| Conformance | `systemOneConformance`, `providerConformance`, `assertProviderStreamConforms`, `assertAbortIsObserved`, `assertNoSecretLeak`, `assertProviderOwnedHeadersWin`, `assertUsageAccounting`, `assertModelsListValid`, `assertAuthDescriptorsWellFormed`, and the per-capability `run*Conformance` helpers |

## Extension and configuration notes

- A low-level factory takes the credential as a `SecretSource` or `ModelSpec.credential` ref, never a literal. A provider that needs a
  key takes a `resolveApiKey(request)` callback and lets the caller resolve the ref through the `credentials`
  slot; a provider *package* takes a `x-prism-secret` ref from config and wraps it with `refSource`.
- `secretRefProperty` defaults its description to the canonical ref sentence; a vendor-specific field (an
  optional key, a second key, a session token) passes its own.
- `defineProviderPackage` fixes `version` to the kernel version and declares `requires.api` (the current
  kernel API level), so every provider package stays in lockstep without a hand-copied literal.
- Protocol wire code shared by two or more providers lives here, named for its protocol (`openai-chat`, `anthropic-messages`,
  `systemone`) and driven by per-provider hooks and route definitions; a provider's own catalog, endpoint,
  credential default, and product-specific factory stay in its package. A test keeps provider-kit free of vendor
  ids in code.
- `providerConformance`'s factory is called once per check, so a provider must be cheap to construct.

## Security and performance notes

- The secret-leak and header-ownership checks cannot be turned off, and `secrets` must name at least one value.
- Byte caps in the transport (`maxEventBytes`, `maxBufferBytes`, response body caps) stay on by default.
- A conformance run is network-free: the provider's `fetch` is the test's fake.
- `strictCompletion` is `true` by default: a stream without `[DONE]` and a `finish_reason` yields an `error`, so
  truncated answers fail closed.

## Thinking replay per codec

A stored thinking block is replayed only in a form the route can accept. Stored history is never rewritten; each
codec decides what reaches the wire.

Each thinking block records who produced it in `ThinkingContent.provider`: the kernel sets it, at its provider call,
to the `model.provider` of the request that call sent — the model that answered, also when a `model.call` handler
sent the turn to another model. Coalescing keeps the field and never merges thinking blocks of different providers.
Blocks recorded before 0.15.0, and blocks a host builds itself, carry no `provider` ("legacy" below). A codec never
sends one vendor's signed or encrypted reasoning to another.

| Codec | Replayed | Dropped |
| --- | --- | --- |
| Anthropic Messages | `redacted_thinking` verbatim; `thinking` with its signature when `preserveThinking` is on; both only for blocks whose `provider` is the request's `model.provider`, or legacy blocks | blocks of another provider; legacy blocks whose `data` is Responses reasoning data or a Chat `reasoning_details` entry, or whose `signature` is a JSON list; unsigned blocks, and every non-redacted block when `preserveThinking` is off; never sent as `text`. An assistant message left empty is omitted and the user messages around it merge |
| OpenAI Responses | a `reasoning` item whose encrypted payload this provider produced | foreign items, summaries with no payload, thinking outside assistant messages |
| OpenAI Chat | per `reasoningReplay` (`reasoning_content`, `reasoning_details`, `fold`, `drop`) when `preserveThinking` is on; `reasoning_details` only from blocks of the request's own provider, or legacy blocks | everything when `preserveThinking` is off or `reasoningReplay: "drop"`; for `reasoning_details`, blocks of another provider and legacy blocks whose `data` is Responses reasoning data |

The Chat default is `drop`, so a route that does not choose a replay mode never sends reasoning as assistant text.
`fold` writes the reasoning into the assistant `content` as text; choose it only for a single-provider session whose
model needs its earlier reasoning and takes no `reasoning_content` or `reasoning_details` field.

## Anthropic Messages codec

The Anthropic Messages codec in `@arnilo/prism/provider-kit` (`src/provider-kit/codecs/anthropic-messages.ts`)
handles request serialization and SSE event parsing for providers implementing the Anthropic Messages protocol
(such as `opencode-go` and `hyper`):

- `anthropicMessagesBody(request, hooks)`: builds the JSON payload for Anthropic `/v1/messages` (or vendor routes).
  - Handles message and content block transformation, tool definitions, and system prompts.
  - Adds an `extra.tools` array after the request's tools; every other `extra` key replaces the body field.
  - Injects `output_config.effort` and generation-aware `thinking` options.
  - Thinking replay: a redacted thinking block replays verbatim as `type: "redacted_thinking"`; a signed thinking
    block replays as `type: "thinking"` with its signature when `preserveThinking` is on — both only when the block's
    `provider` is the request's `model.provider` (a legacy block without `provider` replays unless its payload is
    recognisably another wire's; see [Thinking replay per codec](#thinking-replay-per-codec)). Any other thinking
    block is omitted: it is never sent as `text`, because the route cannot verify it and the model would read another
    provider's reasoning as its own words. An assistant message left with no content is omitted, and the user-role
    messages that become adjacent merge into one, in order; no empty text block is sent. Stored history is not changed.
- `anthropicMessagesEvents(body, options)`: parses the Anthropic SSE event stream into the shared `ProviderEvent` stream.
  - The second parameter is `AnthropicMessagesEventsOptions` only (`{ signal, secrets, toolNames, mapUsage, streamLimits }`); the signal rides in it: `anthropicMessagesEvents(body, { signal, secrets, toolNames })`.
  - Handles `message_start`, `content_block_start`, `content_block_delta` (`text_delta`, `input_json_delta`, `thinking_delta`, `signature_delta`), `content_block_stop`, `message_delta`, and `message_stop`.
  - Merges wire usage across `message_start` and `message_delta` field-by-field and normalizes inclusive usage via `normalizeUsage`.
  - Maps `message_delta.stop_reason` through `mapProviderStopReason` and yields `providerUsage` with stop reason.
  - Parses `server_tool_use`, `mcp_tool_use` and `*_tool_result` blocks into `server_tool` content, and `citations_delta` into `citations`.
  - Ignores `event: ping` keep-alive frames.
  - Captures `signature_delta` and associates it with thinking content blocks.
  - Parses `redacted_thinking` content blocks into `ThinkingContent` with `redacted: true` and `data`.
  - Maps upstream stream `error` events to `providerError` with vendor error codes (`overloaded_error` and `api_error` marked transient, others permanent).
  - Terminal stream errors are emitted on malformed SSE frames or JSON parse failures.

## Prompt cache planning and affinity routing

`@arnilo/prism/provider-kit` provides unified prompt cache planning (`resolvePromptCachePlan`) and empty-block safe stamping (`applyCacheControl`):

- `resolvePromptCachePlan(messages, breakpoints, options)`: resolves a deterministic cache plan:
  - Supports breakpoint locations: `system_prompt`, `last_message` (newest message `messages.length - 1`), `last_stable_message` (`messages.length - 2` or `messages.length - 1`), `first_user_message`, and `tools`.
  - When `tools` is present in breakpoints, `markTools: true` marks the **last tool definition** on codecs supporting definition-level caching (e.g. Anthropic `tools` array). `resolveBreakpoint` returns `-1` for `tools`, bypassing message indices.
  - De-duplicates target message indices before enforcing `maxBreakpoints` (e.g., if multiple breakpoints point to the same message index, they consume only 1 slot towards `maxBreakpoints`).
  - When tool definition caching is enabled (`hasTools: true`), message breakpoints are clamped to `maxBreakpoints - 1` (defaulting to 3 message breakpoints when max is 4).
- Empty-block safety: `applyCacheControl` inspects blocks in reverse order (looking back up to 20 blocks) to place markers strictly on non-empty content blocks, skipping empty strings, whitespace-only text, and empty tool results.
- Why two default breakpoints are enough: `applyDefaultProviderRequestOptions` fills `system_prompt` and `last_message` only. On a cache read, Anthropic checks back up to 20 block positions from a breakpoint for an earlier cache entry, and a run of consecutive `tool_use` blocks counts as one position, as does a run of consecutive `tool_result` blocks. So one tool round (text, N `tool_use`, N merged `tool_result`) adds 3 positions however many calls it makes. `twelve_call_round_adds_fewer_than_twenty_lookback_positions` (`src/__tests__/anthropic-messages.test.ts`) checks that count on the encoded body. A third breakpoint would cost a cache write on every request and is not added.
- Chat-wire adapter: with `cacheControl: "anthropic-blocks"`, `openAIChatBody` runs the same `resolvePromptCachePlan`
  over the messages it serializes and stamps the marker on each planned message's last non-empty text part, plus the
  last tool when `cacheControlOnTools` is set. There is no second planner: the Anthropic field (`system`, `tools`) and
  the Chat field (`messages[].content[]`, `tools[]`) get the same plan.
- `affinity` on routed providers and codecs:
  - Both `createRoutedProvider` and individual codecs (`openai-chat`, `anthropic-messages`) accept route affinity hooks: `routes[x].affinity?: (request: ProviderRequest) => Record<string, string>`.
  - Route affinity headers (e.g., `sanitizeCacheKey(modelSpec.options?.promptCache?.key)`) are merged into outgoing request headers after caller headers and before provider-owned auth/content-type headers, allowing sticky routing to the same backend node.

### Cache-friendly encoders

`createRoutedProvider` (and `createOpenAICompatibleProvider`, which is a one-route instance of it) returns a `RoutedProvider`: a `ModelProvider` with `encode(request): Promise<JsonObject>`. `encode` selects the route and runs the codec exactly as `generate` does, then returns the body without resolving a key or touching the network. An upstream prompt cache keys on `tools`, `system` and the earlier messages, so an encoder is cache-friendly when each request's body keeps those segments byte-equal to the previous request's and only appends. Prove it with the `encode` option of `runPrefixStabilityConformance` ([Testing](testing.md#prefix-stability-atarniloprismtestingprefix-stability-conformance)); `hyper` and `opencode-go` run it for both routes over a ten-request tool loop with thinking replay on. The method is not on the kernel `ModelProvider` contract, so a hand-written provider adds its own `encode` (or builds its bodies through a shared function) to take part.

## Wire replay and stream conformance

`@arnilo/prism/provider-kit` exports offline replay fixtures and stream conformance verification:

- `replayFetch(exchanges)`: returns a `fetch` implementation that serves recorded exchanges in strict order. It asserts the request path matches `exchange.path` (and optional `method`), failing fast on unexpected paths or if requests exceed the recorded exchange count. Responses preserve the status, content-type header, and raw response body.
- `assertRecordedStreamConforms({ provider, request, recording, expect })`: runs `assertProviderStreamConforms` on the provider stream, verifying terminal event ordering (`done` or `error`), expected text content, and usage metrics against the recorded exchange. For HTTP status >= 400 recordings, and for 200 recordings whose body carries an error frame, it verifies the provider stream terminates with an `error` event.
- `providerConformance(factory, options?)`: runs comprehensive provider conformance checks. When `recordings` (a directory path, string path, or file/directory `URL`) is supplied, it discovers recorded scenarios (such as `text`, `tool-loop`, `thinking`, `cache`, `error`), reconstructs realistic multi-turn requests from recorded payloads, and replays each scenario through `replayFetch` with signature tracking:
  - Verifies event ordering and terminal `done` or `error` events.
  - Verifies tool call delta reconstruction and complete argument parsing.
  - Verifies usage token invariants: `cacheReadTokens + cacheWriteTokens <= inputTokens`.
  - Verifies thinking signature round-trip, throwing if thinking content is replayed onto the wire without a signature (`conformance_fails_on_unsigned_thinking_replay`).
  - Verifies abort pre-check (`assertAbortIsObserved`), header ownership (`assertProviderOwnedHeadersWin`), and secret leak scanning (`assertNoSecretLeak`).
  - Returns `ProviderConformanceResult` containing `{ ok: boolean, scenarios: ProviderConformanceScenarioResult[] }`.

```ts
import { providerConformance } from "@arnilo/prism/provider-kit";
import { createHyperProvider, hyperModels } from "@arnilo/prism-ai/hyper";

const result = await providerConformance(
  () => createHyperProvider({ apiKey: async () => "test-key" }),
  {
    recordings: new URL("./wire/anthropic", import.meta.url),
    models: hyperModels,
  },
);
```

## Scaffolding a new provider package

Hosts and package authors can scaffold a new standalone native provider package using:

```bash
prism new package --provider <name>
```

This generates a complete modern 0.13.0 package skeleton:
- `createRoutedProvider` with routes table and fail-closed resolution.
- One-model static catalog in `models()`.
- Package shell using `defineProviderPackage` with `secretRefProperty` and `providerPackageInstance`.
- `package.test.ts` running `providerConformance({ recordings })` offline.
- `wire/` directory with `README.md` recording instructions.
- `live.test.ts` integration skeleton skipping without live credentials.

## Shipping a provider: what the repo requires

Every provider package in `packages/providers/<vendor>` is enforced by the supported-provider packaging gate (`src/__tests__/packaging.test.ts`). No untested or unverified provider package can ship. To pass the packaging gate, a provider package must include:

1. **Wire recordings (`src/__tests__/wire/`)**: A non-empty directory containing recorded HTTP and SSE exchanges for offline replay. Routed providers record `text`, `tool-loop`, `thinking`, `cache`, `structured-output`, and error scenarios per route; System One decision providers record decision and error exchanges.
2. **Offline conformance test (`src/__tests__/*.test.ts`)**: A package test invoking `providerConformance({ recordings })` (for routed chat and messages providers) or `systemOneConformance` (for decision providers). Conformance runs entirely offline over `replayFetch` with zero network access and verifies event ordering, header precedence, usage invariants, thinking signature verification, and secret non-leakage.
3. **Live scenario suite (`src/__tests__/live.test.ts`)**: An integration test running shared tier-1 scenarios via `runProviderLiveScenarios` or `runSystemOneLiveScenarios` from `@arnilo/prism/testing`. The test must skip cleanly when credentials or opt-in flags are absent.
4. **Active matrix row (`scripts/live-matrix.json`)**: An entry under `suites` with `id: "providers/<vendor>"`, `status: "active"`, and declared credentials (`requires`), model overrides, and expected request bounds.

## Related APIs

- `docs/models.md`: `ModelRef`/`ModelSpec`, the provider registry, and the built-in provider.
- `@arnilo/prism/testing`: `mockProvider` and the provider event helpers.
- `docs/packages.md`: `definePackage`, `providerPackage`, and the `providers` registrar.
- `packages/providers/<vendor>/src/index.ts`: the eleven provider subpaths built on the surface above.

## OpenAI Responses codec

The OpenAI Responses codec in `@arnilo/prism/provider-kit` (`src/provider-kit/codecs/openai-responses.ts`) handles
request serialization and SSE event parsing for the `/responses` protocol (OpenAI and any gateway that speaks it):

- `openAIResponsesBody(request, options)`: builds the JSON payload. The first system message becomes `instructions`;
  later system content becomes `developer` input items, never `role: "system"`. User and assistant messages become
  `input_text`/`output_text` items with `input_image` parts; assistant `tool_call` blocks become `function_call` items
  and `tool` messages become `function_call_output` items. Function tools are flat (`name`/`parameters` on the tool
  object), structured output lands on `text.format` as a bare `json_schema`, and thinking becomes
  `reasoning: { effort, summary }` with the effort snapped to the model's declared levels.
- Encrypted reasoning round-trips: an `output_item.done` reasoning item is stored as a `thinking` block whose `data`
  is `{ provider, item }`. A replay sends the item's `id`, `encrypted_content`, and `summary` back byte-for-byte, and
  only to the provider that produced it — a block stamped with another provider id is dropped rather than sent.
- `openAIResponsesEvents(body, options)`: parses the documented stream sequence
  (`response.created → in_progress → output_item.added → content_part.added → output_text.delta… → response.metadata →
  output_text.done → content_part.done → output_item.done → response.completed`). Text and reasoning-summary deltas
  stream as they arrive; `function_call` items and their argument deltas reconstruct one tool call; `response.completed`
  yields usage (`input_tokens` is already inclusive, `input_tokens_details.cached_tokens` becomes `cacheReadTokens`,
  reasoning tokens ride in `metadata.reasoningTokens`) and then `done` with the mapped stop reason;
  `response.incomplete` maps `incomplete_details.reason` (`max_output_tokens`, `content_filter`).
- `response.refusal.delta` streams as text and the turn ends with `refusal`. `output_text.annotation.added` becomes a
  citation, and a finished `web_search_call`, `file_search_call` or `code_interpreter_call` item becomes `server_tool`
  content.
- A `response.failed` or `error` frame is terminal and classified: its `code` and `param` stay in the message, and an
  overflow payload (`context_length_exceeded` or the shared overflow strings) is reported with status 400 so
  `classifyProviderFailure` marks it `context_overflow` — which is what drives the one compact-and-retry before output
  and `ContextOverflowError` after it. A stream that ends without `response.completed`/`response.incomplete` is an
  error.
- `providerConformance({ recordings })` replays Responses recordings: terminal event order, tool reconstruction, the
  usage invariant, and the encrypted-reasoning round trip (a replayed reasoning item without `encrypted_content`
  fails the run).

## Removed

- The historical subpaths `@arnilo/prism/providers/{openai-compatible,transport,openai,schema,media}` and `@arnilo/prism/testing/provider-conformance` are gone.
- OpenAI Responses: `createOpenAIResponsesProvider`, `resolveOpenAIReasoning`, `applyOpenAIResponsesStructuredOutput`, `serializeOpenAIResponsesStructuredOutput`, and Responses media helpers `openAIAudioFormat`, `serializeOpenAIResponsesInputFile`, `serializeOpenAIResponsesInputAudio`.
  Responses itself came back in a new shape: the provider factory stays removed, and `openai-responses` is a
  **route format** on `createRoutedProvider` with its own codec.
- OpenAI uploads, prompt cache, and thinking: `createOpenAIFileUploadManager`, `promptCacheKey`, `promptCacheRetention`, `promptCacheOptions`, `applyPromptCacheBreakpoints`, `openAIThinkingLevels`, `openAIDefaultEffort`, `openAICompatThinkingExtra`, `declaredThinkingLevelsFor`.
- OAuth and device-code: `oauthCredentialsToSecret`, `secretToOAuthCredentials`, `refreshOAuthCredential`, `revokeOAuthCredential`, `pollDeviceCodeToken`, `redactOAuthError`, `abortableSleep`, `throwIfAborted` (from provider-kit).
- Image generation and model discovery: `ImageGenerationError`, `assertImageGenerationSupported`, `modelSupportsImageGeneration`, `runImageGenerationConformance`, `ModelDiscoveryError`, `createOpenAiCompatibleModelDiscovery`, `createCachedModelDiscovery`, `createFakeModelDiscovery`, `runModelDiscoveryConformance`, `assertModelsListValid`, `failDiscoveryOnStatus`, `mergeModelCatalog`, `resolveDiscoveryBearerToken`.
