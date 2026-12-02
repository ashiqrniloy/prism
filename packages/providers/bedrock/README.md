# `@arnilo/prism-ai/bedrock`

Amazon Bedrock provider package for [Prism](https://github.com/ashiqrniloy/prism): registers the `bedrock` provider, resolves a Bedrock API key from an `env:`/`keyring:` ref per request, and speaks the three wires the `bedrock-runtime` endpoint serves to API keys: Anthropic Messages, OpenAI Responses and OpenAI Chat Completions.

## Install

```sh
bun add @arnilo/prism @arnilo/prism-ai
```

## Use

```ts
import bedrock from "@arnilo/prism-ai/bedrock";
import { createAgent } from "@arnilo/prism";

const agent = await createAgent({
  model: "bedrock/global.anthropic.claude-sonnet-5-5",
  packages: [bedrock],
});
```

`bedrock({ region: "eu-west-1", apiKey: "keyring:bedrock" })` returns an instance with other config.

Authentication is a [Bedrock API key](https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys.html) (a bearer token), short-term (up to 12 hours, minted from IAM credentials) or long-term. The key's IAM principal needs `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on the model or inference profile. SigV4 signing with IAM access keys is not supported.

## Config

| key | type | default | meaning |
| --- | --- | --- | --- |
| `apiKey` | `env:`/`keyring:` ref | `env:BEDROCK_API_KEY` | Resolved per request. A literal key is rejected (`secret_literal`). |
| `region` | string | `us-east-1` | AWS Region of `https://bedrock-runtime.{region}.amazonaws.com`. Validated as a Region id. |
| `baseUrl` | string | from `region` | Endpoint root override, e.g. a VPC interface endpoint. Wire paths are appended to it. |
| `transport` | object | transport defaults | Wire ceilings the host sets. A provider response never raises them. |
| `models` | `ModelConfig[]` | none | Static catalog. It replaces the offline catalog (`bedrockModels`). |

Factory-only options: `id` (default `bedrock`) and `fetch` (test seam).

A ref that resolves to nothing adds the `warn` note `bedrock: no API key at <ref>`. The provider still registers, and a run fails with `credential_unavailable`.

## Wire

The route comes from the model id, ignoring an inference-profile prefix (`global.`, `us.`, `eu.`, ...). `compat.route` (`"anthropic"`, `"responses"` or `"openai"`) overrides it per model.

| Models | Route | Path | Auth |
| --- | --- | --- | --- |
| `*anthropic.claude*` | `anthropic` (Messages) | `/anthropic/v1/messages` | `x-api-key` + `anthropic-version: 2023-06-01` |
| `*openai.gpt-*` except `gpt-oss` | `responses` | `/openai/v1/responses` | `Authorization: Bearer` |
| everything else (gpt-oss, Kimi, DeepSeek, Qwen, MiniMax, Mistral, ...) | `openai` (Chat Completions) | `/openai/v1/chat/completions` | `Authorization: Bearer` |

- **Model ids.** Claude and the closed GPT models have no in-Region endpoint on `bedrock-runtime`. Use a cross-Region inference profile: `global.` routes anywhere, and `us.`/`eu.`/`jp.`/... keep data in a geography. Other models take their base model id (`openai.gpt-oss-120b-1:0`). Each model card in [Models at a glance](https://docs.aws.amazon.com/bedrock/latest/userguide/model-cards.html) lists the ids and the APIs it supports on each endpoint.
- **Messages (Claude).** Same codec as `@arnilo/prism-ai/anthropic`: adaptive thinking (`{type: "adaptive", display: "summarized"}`) on reasoning models, `output_config.effort` from a level, native structured output through `output_config.format`, and `cache_control` prompt caching (up to 4 checkpoints, `ttl: "1h"` with `cacheRetention: "long"`). Claude 4.5 models take manual thinking only. Set `compat.thinking` on them.
- **Responses.** Sends `store: false`. Bedrock otherwise keeps each request and response for 30 days, and this route never continues a stored response. Encrypted reasoning is requested and replayed.
- **Chat Completions.** Standard OpenAI wire with `reasoning_effort`. Historical reasoning is not replayed.
- **Errors.** HTTP errors go through the shared classifier: 429 (`ThrottlingException`) is `rate_limited`, 5xx is `transient`, and other 4xx are permanent. The key is redacted from every message.

`bedrock-mantle`, Guardrails headers, server-side tools, background Responses and the native Converse/InvokeModel APIs are not used.

## Models

`models()` returns the offline catalog, or `models` config when set. `bedrock-runtime` has no `GET /models`, and `ListInferenceProfiles` carries no limits or capabilities.

| id | route | context / output |
| --- | --- | --- |
| `global.anthropic.claude-sonnet-5-5` | anthropic | 1M / 128K |
| `global.anthropic.claude-haiku-5-5` | anthropic | 1M / 128K |
| `global.openai.gpt-6-luna` | responses | 1.05M / 128K |
| `openai.gpt-oss-120b-1:0` | openai | 128K / 16K |

Any other id works as `{ provider: "bedrock", model: "<id>" }` or through `models` config. Use `defineBedrockModel` to fill route defaults. Prices vary by Region, so the catalog carries no `cost`.

## Live tests

Add the Bedrock API key to `~/.config/prism/live.env`, like the other provider keys:

```sh
BEDROCK_API_KEY=...
```

Then run `PRISM_LIVE_FILTER=providers/bedrock bun run test:live`. Optional: `PRISM_LIVE_BEDROCK_REGION` (default `us-east-1`).
