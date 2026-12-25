# `@arnilo/prism-ai/anthropic`

Anthropic Claude API provider package for [Prism](https://github.com/ashiqrniloy/prism): registers the `anthropic` provider, resolves its key from an `env:`/`keyring:` ref per request, and speaks the Messages API with adaptive thinking, effort, prompt caching and native structured output. Model discovery goes through the Models API.

## Install

```sh
bun add @arnilo/prism @arnilo/prism-ai
```

## Use

```ts
import anthropic from "@arnilo/prism-ai/anthropic";
import { createAgent } from "@arnilo/prism";

const agent = await createAgent({
  model: "anthropic/claude-opus-5-5",
  packages: [anthropic],
});
```

`anthropic({ apiKey: "keyring:anthropic" })` returns an instance with other config. Use a Claude Console API key. Anthropic does not allow third-party products to route Claude.ai (Free/Pro/Max) credentials, so this package accepts API keys only.

## Config

| key | type | default | meaning |
| --- | --- | --- | --- |
| `apiKey` | `env:`/`keyring:` ref | `env:ANTHROPIC_API_KEY` | Resolved per request. A literal key is rejected (`secret_literal`). |
| `baseUrl` | string | `https://api.anthropic.com/v1` | API base. |
| `transport` | object | transport defaults | Wire ceilings the host sets. A provider response never raises them. `maxEventBytes` (one stream event) defaults to 4 MiB and `maxBufferBytes` to 8 MiB. `maxCatalogBytes` bounds each `GET /v1/models` page (default 64 KiB). |
| `models` | `ModelConfig[]` | none | Static catalog. When absent, `models()` asks `GET /v1/models`. Without a key, or when discovery fails (an HTTP error, a page over `transport.maxCatalogBytes`), it returns the offline catalog (`anthropicModels`), so the model keeps its limits, cache and thinking fields; the agent asks again after 60 s. |

Factory-only options: `id` (default `anthropic`) and `fetch` (test seam).

A ref that resolves to nothing adds the `warn` note `anthropic: no API key at <ref>`. The provider still registers, and a run fails with `credential_unavailable`.

## Wire

- `POST /v1/messages`, `stream: true`. The package sends `x-api-key` and `anthropic-version: 2023-06-01` and no `Authorization` header. Caller headers cannot replace either one. The version stays pinned because `2026-10-21` removes `temperature`, `top_p` and `top_k`.
- `max_tokens` defaults to the model's `limits.maxOutputTokens` (128K on the current lineup). Set `model.parameters.maxTokens` to change it.
- **Thinking.** On adaptive models (4.6 and later) a reasoning model sends `thinking: {type: "adaptive", display: "summarized"}` unless `compat.thinking` says otherwise. `compat.thinking: false` sends `{type: "disabled"}`, which some models reject (see the Models API `thinking.types`). A model marked `compat.adaptiveThinking: false` (Opus, Sonnet and Haiku 4.5) sends no thinking by default. A bare enable on that model sends `{type: "enabled", budget_tokens: 10000}`. Signed thinking blocks are replayed on later turns. Unsigned ones are dropped.
- **Effort.** `compat.reasoning_effort` (or a host thinking level) becomes `output_config.effort`, snapped to the model's declared `thinkingLevels`.
- **Prompt caching.** Cache breakpoints become `cache_control: {type: "ephemeral"}` markers, at most 4. `cacheRetention: "long"` adds `ttl: "1h"`. Usage reports `cache_read_input_tokens` and `cache_creation_input_tokens` as subsets of an inclusive `inputTokens`.
- **Structured output.** `options.structuredOutput` becomes `output_config.format: {type: "json_schema", schema}`. The schema is sent as given. The API rejects some JSON Schema features (`additionalProperties` other than `false`, numeric and string bounds, recursive schemas) with a 400. See the [limitations](https://platform.claude.com/docs/en/build-with-claude/structured-outputs#json-schema-limitations).
- **Media.** Images and PDFs (`document`, or a `file` with a PDF media type) go inline as base64.
- **Server tools.** Pass Anthropic tools such as web search in `providerOptions.extra.tools`; they are added after the agent's tools.
  See [Tools the provider runs](../../../docs/models.md#tools-the-provider-runs-citations-and-refusals) for what Prism does not control and for their cost.
- **Token counting.** With `createAgent({ models: { countTokens: "native" } })` the package calls
  `POST /v1/messages/count_tokens` before each request. That is one extra request per model request, with the body uploaded
  twice. Anthropic does not bill it and gives it its own requests-per-minute limit (5,000 to 20,000 by usage tier). Anthropic calls
  the number an estimate: billed input can differ a little. The endpoint refuses requests with server tools (all except
  the advisor tool), the MCP connector, or `url`/`file` media; such a turn uses Prism's estimate, at the cost of one refused request. A proxy
  `baseUrl` without this endpoint behaves the same way. See
  [Counting input before a send](../../../docs/models.md#counting-input-before-a-send).
- **Errors.** HTTP errors go through the shared classifier: 429 is `rate_limited`, 529 `overloaded_error` and 5xx are `transient`, and `prompt is too long` is `context_overflow`. Mid-stream `error` events are classified by their `error.type`.

## Models

`models()` pages through `GET /v1/models` and maps each entry:

| Models API | `ModelConfig` |
| --- | --- |
| `max_input_tokens` / `max_tokens` | `limits.contextWindow` / `limits.maxOutputTokens` |
| `capabilities.image_input`, `pdf_input` | `capabilities.input` (`image`; `document` and `file`) |
| `capabilities.structured_outputs` | `capabilities.structuredOutput: "json_schema"` |
| `capabilities.effort.<level>` | `capabilities.thinkingLevels` |
| `capabilities.thinking.types.adaptive` | `compat.adaptiveThinking` (only `false` is written) |

Retired models are dropped.

### Cost

The Models API publishes no prices. A discovered model takes the list price of the offline entry with the same id; any other model has no `cost`. Two rates can differ from your bill:

- **Cache writes** are priced at the 1-hour rate, twice the input price, so a cost cap never under-counts. A write with the default 5-minute lifetime costs 1.25 times the input price, so its reported cost is too high.
- **`claude-haiku-5-5`** carries the price for prompts up to 100,000 tokens. Longer prompts cost five times as much (0.50 input, 2.50 output, 0.05 cache read, 1.00 one-hour cache write per million tokens), so their reported cost, and what `maxCost` counts, is too low. If you send them, set `cost` on the model.

## Live tests

```sh
PRISM_LIVE_PROVIDER_TESTS=1 ANTHROPIC_API_KEY=... bun test --timeout=0 src/__tests__/live.test.ts
```

`PRISM_LIVE_ANTHROPIC_MESSAGES_MODEL` overrides the default `claude-haiku-5-5`. The wire fixtures in `src/__tests__/wire/` were written from the published streaming examples, not captured live. Their README has the re-record command.
