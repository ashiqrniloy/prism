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
  model: "bedrock/global.amazon.ergo-1.0",
  packages: [bedrock],
});
```

`bedrock({ region: "eu-west-1", apiKey: "keyring:bedrock" })` returns an instance with other config. Use `bedrock({ endpoint: "mantle" })` for the Mantle endpoint; model IDs and supported APIs can differ between endpoints.

Authentication is a [Bedrock API key](https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys.html) (a bearer token), short-term (up to 12 hours, minted from IAM credentials) or long-term. The key's IAM principal needs `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on the model or inference profile. SigV4 signing with IAM access keys is not supported.

## Config

| key | type | default | meaning |
| --- | --- | --- | --- |
| `apiKey` | `env:`/`keyring:` ref | `env:BEDROCK_API_KEY` | Resolved per request. A literal key is rejected (`secret_literal`). |
| `region` | string | `us-east-1` | AWS Region of `https://bedrock-runtime.{region}.amazonaws.com` (`.amazonaws.com.cn` for the China Regions, `cn-*`). Validated as a Region id. |
| `endpoint` | `runtime` or `mantle` | `runtime` | Endpoint family; determines host and OpenAI wire paths. |
| `mantlePathPrefix` | `/v1` or `/openai/v1` | `/v1` | OpenAI path prefix for Mantle; check the model card. |
| `baseUrl` | string | from `region` and `endpoint` | Endpoint root override, e.g. a VPC interface endpoint. Wire paths are appended to it. |
| `transport` | object | transport defaults | Wire ceilings the host sets. A provider response never raises them. One stream event may have 4 MiB and the stream buffer 8 MiB unless you set `maxEventBytes` or `maxBufferBytes`. |
| `guardrail` | `{ identifier: string, version: string }` | none | Apply an existing AWS Guardrail to runtime Chat and Responses requests. With `endpoint: "mantle"`, `createAgent` fails at setup; a Messages (Claude) request fails closed. |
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
- **Chat Completions.** Standard OpenAI wire with `reasoning_effort`. Historical reasoning is not replayed. Bedrock streams the reasoning of gpt-oss and Nemotron inline, each delta wrapped in its own `<reasoning>` tag inside `content`; the provider reads those deltas as thinking. Mantle Chat also accepts a finish reason followed by a final usage-only frame as completion evidence when `[DONE]` is missing; a stream lacking either still fails as truncated.
- **Errors.** HTTP errors go through the shared classifier: 429 (`ThrottlingException`) is `rate_limited`, 5xx is `transient`, and other 4xx are permanent. The key is redacted from every message.

On Mantle the OpenAI paths use `/v1` by default; select `mantlePathPrefix: "/openai/v1"` for models requiring that prefix. Messages retains `/anthropic/v1/messages`. Server-side tools, background Responses and the native Converse/InvokeModel APIs are not used.

### Guardrails

```ts
bedrock({ guardrail: { identifier: "your-guardrail-id-or-arn", version: "1" } });
```

Create the guardrail in AWS first and grant the key's principal permission to use it. The provider sets AWS's guardrail identifier and version headers on every runtime Chat and Responses request. Caller headers cannot override these configured values. A guardrail with `endpoint: "mantle"` fails `createAgent` (the error names both fields), and a configured guardrail makes a Messages (Claude) request fail before sending, rather than silently run without protection. `version` is a positive version number or `DRAFT`. Without this config, no guardrail is applied by default. AWS can reject a request for an unavailable guardrail or insufficient permission; Prism does not retry it unguarded. See [AWS Chat Completions guardrails](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-chat-completions.html) and [Responses guardrails](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-responses-api.html).

## Ergo support and exclusions

Ergo support is **not yet comprehensive**. The runtime Chat Completions and Responses routes have live coverage for streaming text, client-side tool use, structured output, aborts and errors. Native structured output combined with tool use is not reliable: the live scenario completed without calling its tool on both routes, and AWS rejects `tool_choice: "required"` together with a native response format. A prompted structured-output live scenario passed on both routes with tool choice forced only on the first turn and automatic thereafter. This is not a guarantee: prompted output can fail validation, and a `required` choice left on every turn can force repeated calls. Verify tool execution and output before trusting a response that depends on tool data. Support for any individual request still depends on AWS account, Region and model availability.

On Mantle Responses, gpt-oss live structured tool loops have returned `response.completed` containing reasoning but no final message when tools and a prompted JSON schema are both present. This is an observed upstream limitation; Prism does not promote reasoning into an answer. A diagnostic final request without tools returned JSON, but removing tools changes tool-loop behavior and is not done automatically.

The Ergo catalog declares implicit caching. Live tests check writes and reads for identical prompts on both routes. For explicit caching, pass `providerOptions: { cache: { breakpoints: [{ location: "tools" }, { location: "system_prompt" }] } }` to a run; either checkpoint may be used alone. Runtime Chat and Responses live tests observed tool-prefix reads with changing system and user messages, system-prefix reads with changing user messages, and a tool loop with the tools checkpoint. A tools checkpoint requires enabled tools. A breakpoint the route cannot honor (another location, the long TTL, a tools checkpoint with no tools or `tool_choice: "none"`, a system checkpoint without a system prompt) is dropped and the request is still sent; the agent records one `warn` status note per reason, not one per turn.

For the tools checkpoint, Prism prepends a whitespace system text block with an explicit breakpoint. This is a workaround for the OpenAI-compatible wires, not a documented tool-object checkpoint; AWS may change its behavior. On Responses, Prism moves the existing system instructions into a system input item after that block. Explicit caching requires an eligible prefix of at least 1,024 tokens; AWS caching is best effort, and hits are not guaranteed. See [AWS prompt caching](https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html) for limits and billing.

**Excluded from the Ergo support claim:** native Converse and InvokeModel, explicit cache checkpoints other than tools and the system prompt, SigV4, Guardrails on Mantle and Messages, server-side web search, batch inference, background Responses and other Bedrock management APIs. Mantle does not support Ergo according to its [AWS model card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html). Other models and endpoints exposed by this package are experimental and excluded from any comprehensive-support claim.

## Model access

The Mantle model list does not guarantee that a particular account can invoke a listed model. Verify access with an inference request:

```sh
curl -sS https://bedrock-mantle.us-east-1.api.aws/v1/models -H "Authorization: Bearer $BEDROCK_API_KEY"
```

An API key reaches only `bedrock-runtime` and `bedrock-mantle`; `ListFoundationModels` and the console's model-access page speak the control plane, which needs SigV4 credentials. Verified with a Bedrock API key on `us-east-1` (2026-12):

| Endpoint | Works | Rejected |
| --- | --- | --- |
| `bedrock-mantle` `/v1/chat/completions` | `openai.gpt-oss-120b`, `openai.gpt-oss-20b`, `qwen.qwen3-32b`, `deepseek.v3.2`, `zai.glm-5`, `moonshotai.kimi-k2.5` | `openai.gpt-6-luna`, `openai.gpt-6-sol`, `openai.gpt-5.6-luna` (`not available for this account`); `google.gemma-4-e2b`, `xai.grok-4.3` (`isn't supported on this route`) |
| `bedrock-mantle` `/v1/responses` | `openai.gpt-oss-120b`, `openai.gpt-oss-20b` | tested DeepSeek, Qwen and GLM models (`does not support the '/v1/responses' API`) |
| `bedrock-runtime` `/openai/v1/chat/completions` | `openai.gpt-oss-120b-1:0`, `deepseek.v3.2`, `zai.glm-5`, `moonshotai.kimi-k2.5` | `openai.gpt-6-luna` (`not available for this account`) |
| `bedrock-runtime` `/openai/v1/responses` | `global.amazon.ergo-1.0` | `openai.gpt-oss-120b-1:0` (404), `global.openai.gpt-oss-120b-1:0` (invalid id) |

Availability depends on account, Region, model, endpoint and API. See the AWS model card for supported combinations; Ergo requires a cross-Region profile and supports runtime, not Mantle.

## Models

`models()` returns the offline catalog, or `models` config when set. `bedrock-runtime` has no `GET /models`, and `ListInferenceProfiles` carries no limits or capabilities.

| id | route | context / output |
| --- | --- | --- |
| `global.amazon.ergo-1.0` | openai (runtime) | 1M / 131,072 |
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

Then run `PRISM_LIVE_FILTER=providers/bedrock bun run test:live`. Optional: `PRISM_LIVE_BEDROCK_REGION` (default `us-east-1`), `PRISM_LIVE_BEDROCK_CHAT_MODEL`, `PRISM_LIVE_BEDROCK_RESPONSES_MODEL`, `PRISM_LIVE_BEDROCK_MANTLE_MODEL`, `PRISM_LIVE_BEDROCK_MANTLE_RESPONSES_MODEL`.

The suite exercises Ergo on runtime Chat Completions and Responses, GLM-5 on Mantle Chat Completions, and gpt-oss on Mantle Responses. It does not call Anthropic models. The guardrail rejection test uses a nonexistent ID; to also test an existing guardrail, set `PRISM_LIVE_BEDROCK_GUARDRAIL_ID` and `PRISM_LIVE_BEDROCK_GUARDRAIL_VERSION` in the live environment. That optional test verifies AWS accepts the configuration, not that a particular safety policy blocks content.
