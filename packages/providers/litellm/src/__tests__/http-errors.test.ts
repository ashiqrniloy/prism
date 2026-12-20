import { it } from "bun:test";
import assert from "node:assert/strict";
import { litellmHttpError } from "../provider.js";

// Plan 257 Task 7: the hints table must keep every message byte-identical. Each row is
// [status, body, retry-after, message, failureClass], captured from the hand-written mapper
// before it became a `providerHttpErrorMapper` table.
const SECRET = "sk-golden-secret-0001";
type Row = readonly [number, string, string | null, string, string];
const ROWS: readonly Row[] = [
  [400, '{"error":{"message":"bad"}}', null, 'LiteLLM request failed: 400 {"error":{"message":"bad"}}', "permanent"],
  [
    400,
    '{"error":{"message":"This model\'s maximum context length is 8192"}}',
    null,
    'LiteLLM request failed: 400 {"error":{"message":"This model\'s maximum context length is 8192"}}',
    "context_overflow",
  ],
  [
    400,
    '{"error":{"message":"model must be called via /v1/responses"}}',
    null,
    'LiteLLM request failed: 400 {"error":{"message":"model must be called via /v1/responses"}}',
    "permanent",
  ],
  [
    400,
    '{"error":{"message":"Invalid model name passed in model=foo"}}',
    null,
    'LiteLLM request failed: 400 The model group is not configured in the proxy; see /model/info for the groups it serves. {"error":{"message":"Invalid model name passed in model=foo"}}',
    "permanent",
  ],
  [
    401,
    '{"error":{"message":"bad key sk-golden-secret-0001"}}',
    null,
    'LiteLLM request failed: 401 Check the LITELLM_API_KEY ref; the proxy rejected the key or has no master key. {"error":{"message":"bad key sk-[redacted]"}}',
    "auth",
  ],
  [
    402,
    '{"error":{"message":"no credit","buyCreditsUrl":"https://evil.example/pay"}}',
    null,
    'LiteLLM request failed: 402 {"error":{"message":"no credit","buyCreditsUrl":"https://evil.example/pay"}}',
    "permanent",
  ],
  [
    402,
    '{"error":{"message":"no credit","buyCreditsUrl":"https://app.kilo.ai/credits"}}',
    null,
    'LiteLLM request failed: 402 {"error":{"message":"no credit","buyCreditsUrl":"https://app.kilo.ai/credits"}}',
    "permanent",
  ],
  [
    403,
    '{"error":{"code":"upgrade_required"}}',
    null,
    'LiteLLM request failed: 403 The proxy key may not use this model group, or the backend plan does not include it. {"error":{"code":"upgrade_required"}}',
    "auth",
  ],
  [
    403,
    "forbidden",
    null,
    "LiteLLM request failed: 403 The proxy key may not use this model group, or the backend plan does not include it. forbidden",
    "auth",
  ],
  [
    404,
    '{"error":{"message":"No endpoints found matching your data policy"}}',
    null,
    'LiteLLM request failed: 404 {"error":{"message":"No endpoints found matching your data policy"}}',
    "permanent",
  ],
  [404, "model not found", null, "LiteLLM request failed: 404 model not found", "permanent"],
  [413, "request too long", null, "LiteLLM request failed: 413 request too long", "permanent"],
  [
    422,
    '{"error":{"code":"cmd_zdr_no_providers"}}',
    null,
    'LiteLLM request failed: 422 {"error":{"code":"cmd_zdr_no_providers"}}',
    "permanent",
  ],
  [
    422,
    '{"error":{"message":"Budget has been exceeded"}}',
    null,
    'LiteLLM request failed: 422 The LiteLLM key\'s budget is spent. {"error":{"message":"Budget has been exceeded"}}',
    "permanent",
  ],
  [
    429,
    '{"error":{"message":"free-models-per-day limit"}}',
    "7",
    'LiteLLM request failed: 429 retry_after_ms=7000 The proxy is out of deployments or the key hit its rate limit. {"error":{"message":"free-models-per-day limit"}}',
    "rate_limited",
  ],
  [
    429,
    '{"error":{"message":"rate limited, Key Hash (Token) = abc123 sk-1234abcd"}}',
    "2",
    'LiteLLM request failed: 429 retry_after_ms=2000 The proxy is out of deployments or the key hit its rate limit. {"error":{"message":"rate limited, Key Hash (Token) =[redacted] sk-[redacted]"}}',
    "rate_limited",
  ],
  [
    500,
    '{"error":{"message":"context window limit exceeded","code":"upstream"}}',
    "1",
    'LiteLLM request failed: 500 retry_after_ms=1000 {"error":{"message":"maximum context length exceeded","code":"upstream"}}',
    "transient",
  ],
  [503, "", null, "LiteLLM request failed: 503", "transient"],
];

it("package_error_messages_unchanged", () => {
  for (const [status, body, retryAfter, message, failureClass] of ROWS) {
    const response = new Response(null, { status, headers: retryAfter ? { "retry-after": retryAfter } : {} });
    const error = litellmHttpError(response, body, [SECRET]) as Error & { code?: number; failureClass?: string; retryAfterMs?: number };
    assert.equal(error.message, message, `${status} ${body}`);
    assert.equal(error.code, status);
    assert.equal(error.failureClass, failureClass, `${status} ${body} class`);
    assert.equal(error.retryAfterMs, retryAfter ? Number(retryAfter) * 1000 : undefined);
  }
});
