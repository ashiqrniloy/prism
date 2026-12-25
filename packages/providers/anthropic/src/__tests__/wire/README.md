# Anthropic Messages wire fixtures

- Authored: 2026-11 from the published Claude API streaming examples
  (https://platform.claude.com/docs/en/build-with-claude/streaming,
  https://platform.claude.com/docs/en/build-with-claude/thinking,
  https://platform.claude.com/docs/en/api/errors). **Not live captures**: no `ANTHROPIC_API_KEY` was
  available when the package landed. Re-record with the proxy below and replace these files.
- Model: `claude-haiku-5-5`
- Route: `/v1/messages`
- Recording command:
  ```bash
  bun scripts/wire-proxy.mjs --upstream https://api.anthropic.com/v1 --listen 127.0.0.1:8787 \
    --record packages/providers/anthropic/src/__tests__/wire --secret-env ANTHROPIC_API_KEY
  ```
- Scenarios:
  - `text.json`: single turn with a `ping` event and usage merged from `message_start` + `message_delta`.
  - `tool-loop.json`: `tool_use` streamed as `input_json_delta` chunks, then the `tool_result` turn.
  - `thinking.json`: adaptive thinking block with `thinking_delta` and `signature_delta`.
  - `cache.json`: `cache_control` system block, write turn then read turn.
  - `web-search.json`: a `server_tool_use` call, its `web_search_tool_result` and a cited text, then the turn that sends them back.
  - `error-overloaded.json`: HTTP 529 `overloaded_error`.
  - `error-stream.json`: an `error` event mid-stream after a 200.
