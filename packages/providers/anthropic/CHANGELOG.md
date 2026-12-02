# Changelog

## [Unreleased]

### Added

- First-party Claude API provider on the shared routed builder: one `messages` route (`/v1/messages`, `x-api-key` + `anthropic-version: 2023-06-01`, no `Authorization`).
- `anthropicThinking`: adaptive thinking (`{type: "adaptive", display: "summarized"}`) by default on reasoning models; `compat.adaptiveThinking: false` models (4.5 generation) get manual thinking with a default `budget_tokens` of 10,000 on a bare enable.
- Native structured output (`output_config.format`, `json_schema`) and `output_config.effort`.
- `listAnthropicModels` / `mapAnthropicModel`: `GET /v1/models` discovery with `after_id` paging; retired models are dropped.
- `anthropicModels`: offline catalog (Opus 5.5, Fable 5.2, Sonnet 5.5, Haiku 5.5) used when no key resolves.
