# Amazon Bedrock wire fixtures

- Authored: 2026-12. **Not live captures**: no Bedrock API key was available when the package landed.
  - `messages/`: the `@arnilo/prism-ai/anthropic` fixtures re-pathed to `/anthropic/v1/messages`. Bedrock's Messages
    API returns the Anthropic event stream unchanged
    (https://docs.aws.amazon.com/bedrock/latest/userguide/inference-messages-api.html).
  - `openai/`: OpenAI Chat Completions chunks on `/openai/v1/chat/completions`
    (https://docs.aws.amazon.com/bedrock/latest/userguide/inference-chat-completions.html). `error-throttling.json` is
    a 429 with `x-amzn-errortype: ThrottlingException`.
  - `responses/`: the documented Responses streaming events on `/openai/v1/responses`
    (https://docs.aws.amazon.com/bedrock/latest/userguide/inference-responses-api.html).
- Models: `global.anthropic.claude-haiku-5-5`, `openai.gpt-oss-120b-1:0`, `global.openai.gpt-6-luna`.
- Re-record (one wire per run; the proxy keeps the path):
  ```bash
  bun scripts/wire-proxy.mjs --upstream https://bedrock-runtime.us-east-1.amazonaws.com --listen 127.0.0.1:8787 \
    --record packages/providers/bedrock/src/__tests__/wire --secret-env BEDROCK_API_KEY
  ```
