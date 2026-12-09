# Changelog

## [Unreleased]

### Added

- Amazon Bedrock provider on the shared routed builder, against `https://bedrock-runtime.{region}.amazonaws.com` with a Bedrock API key (`env:BEDROCK_API_KEY` by default). Three routes picked by model id, with `compat.route` overriding: `anthropic` (`/anthropic/v1/messages`, `x-api-key` + `anthropic-version`) for Claude, `responses` (`/openai/v1/responses`, Bearer, `store: false`) for closed GPT models, and `openai` (`/openai/v1/chat/completions`, Bearer) for the rest.
- `region` config (validated as a Region id) and `baseUrl` override for VPC endpoints.
- `bedrockModels`: offline catalog (Claude Sonnet 5.5 and Haiku 5.5 global profiles, GPT-6 Luna global profile, gpt-oss-120b).
- Live suite `providers/bedrock` covering all three wires, reading the key from `~/.config/prism/live.env`.
