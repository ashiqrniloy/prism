# `@arnilo/prism-ai/opencode-go`

OpenCode Go provider package for [Prism](https://github.com/ashiqrniloy/prism): registers the `opencode-go` provider, resolves its key from an `env:`/`keyring:` ref per request, and ships the three-route wire (Anthropic Messages, OpenAI Chat and OpenAI Responses) plus the model catalog.

## Install

```sh
bun add @arnilo/prism-ai
```

## Use

```ts
import opencodeGo from "@arnilo/prism-ai/opencode-go";
import { createAgent } from "@arnilo/prism";

const agent = await createAgent({
  model: "opencode-go/mimo-v2.5",
  packages: [opencodeGo({ apiKey: "env:OPENCODE_GO_API_KEY" })],
});
```

The bare definition uses the schema defaults, so `packages: [opencodeGo]` is the same as
`opencodeGo({ apiKey: "env:OPENCODE_GO_API_KEY" })`.

## Config

| key | type | default | meaning |
| --- | --- | --- | --- |
| `apiKey` | `env:`/`keyring:` ref | `env:OPENCODE_GO_API_KEY` | Resolved through the credentials slot on every request. A literal key is rejected (`secret_literal`). |
| `baseUrl` | string | `https://opencode.ai/zen/go/v1` | Official base. |
| `transport` | object | transport defaults | Wire ceilings the host sets; a provider response never raises them. `maxEventBytes` (SSE event, default 256 KiB, 4 MiB on Messages and Responses routes), `maxBufferBytes` (SSE buffer, default 512 KiB, 8 MiB on those routes), `maxResponseBodyBytes` (an error body, default 64 KiB). `maxCatalogBytes` bounds the `/models` catalog body (default 4 MiB). |
| `models` | `ModelConfig[]` | — | Static catalog. When absent, `models()` asks the vendor's `/models` endpoint. A failed discovery (no key, an HTTP error, a body over `transport.maxCatalogBytes`) answers the offline catalog (`openCodeGoModels`) instead of an empty one. |

Set config through the code instance (`opencodeGo({ apiKey: "env:OPENCODE_GO_API_KEY" })`) or through `AgentConfig.packageConfig`
(which wins). Factory-only options — `id`, `fetch` — are not JSON and cannot come from a manifest.

## Cost

Prices are in USD per million tokens. **OpenCode Go is a subscription:** a price is the rate at which a
call uses up the plan's allowance, so `Usage.cost` is allowance value and not an extra bill.

- **Live discovery** reads the price from each `/models` entry. It always wins over the offline price. A model
  whose entry has no price keeps the offline one; without either it stays unpriced. A price is never guessed.
- **Offline** (`openCodeGoModels`): `kimi-k3`, `minimax-m3`, `qwen3.7-plus` and `deepseek-v4-pro` carry the
  price from <https://opencode.ai/zen/go/v1/models>, read 2026-12-24. The other ids are no longer listed there
  and keep the last price the Go usage table gave for them.
- **One flat rate.** Where the vendor varies a rate by hour, or a cache write by cache lifetime, the catalog has
  the highest one, so a spend cap never under-counts. `deepseek-v4-pro` costs half outside 01:00-04:00 and
  06:00-10:00 UTC on weekdays.
- **Not modelled:** the higher rates for long prompts, for example `minimax-m3` above 512K and `qwen3.7-plus`
  above 256K tokens. A run with longer prompts costs more than Prism reports.

## Behaviour

- **Three routes, one provider.** Built on the routed provider builder (`createRoutedProvider`). `compat.route` or `routeForOpenCodeGoModel` picks the wire: `anthropic` (`minimax-*`, `qwen*`) posts to `/messages` with `x-api-key` + `anthropic-version`; `responses` (`subq-*`, OpenCode's `@ai-sdk/openai` models) posts to `/responses` with `store: false` (the gateway's conversion from the other two wires rejects their tool results); and default `openai` posts to `/chat/completions` with bearer token. Replays thinking (`reasoning_content` on chat route; thinking blocks on Anthropic route).
- **Session correlation requirement.** Fails closed with `ProviderRequirementError` before any fetch if `options.sessionId` is missing.
- **Session affinity.** Injects `x-opencode-session` header derived from sanitized `cacheKey ?? sessionId` (max 128 characters) to maintain worker cache affinity across forks.
- **Structured output.** Native `json_schema` supported on live-verified models (`mimo-v2.5`, `mimo-v2.5-pro`). Unverified models (e.g. `deepseek-v4-pro`) reject before dispatch.
- **Prompt caching.** Implicit caching on the OpenAI Chat route; explicit `cache_control` breakpoints with optional `ttl: "1h"` long retention on the Anthropic Messages route.
- **Missing key.** `createAgent` still succeeds. Setup records
  `status.note("warn", "opencode-go: no API key at <ref>")` and registers the provider anyway, so
  `agent.models` still lists the catalog and the failure is not `Unknown provider`. A run then fails
  with `credential_unavailable`, naming the ref and never a value.
- **Discovery is caller-gated.** Nothing fetches during setup. `models()` runs only when
  `agent.models.list()` is called.
- **Secrets never surface.** The resolved key joins the agent's redaction set, so it is masked in
  events, `inspect()`, status notes, and errors.

## Named exports

`createOpenCodeGoProvider`, `OPENCODE_GO_CHAT_ROUTE`, `OPENCODE_GO_MESSAGES_ROUTE`, `OPENCODE_GO_RESPONSES_ROUTE`, `opencodeSession`, `OPENCODE_SESSION_ID_MAX_LENGTH`, and the catalog (`openCodeGoModels`, `defineOpenCodeGoModel`, `listOpenCodeGoModels`, `mapOpenCodeGoModel`, `routeForOpenCodeGoModel`, `openCodeGoThinkingLevels`, `openCodeGoThinkingFamily`).

## License

MIT
