import { it } from "bun:test";
import assert from "node:assert/strict";
import { kiloHttpError } from "../provider.js";

// Plan 257 Task 7: the hints table must keep every message byte-identical. Each row is
// [status, body, retry-after, message, failureClass], captured from the hand-written mapper
// before it became a `providerHttpErrorMapper` table.
const SECRET = "sk-golden-secret-0001";
type Row = readonly [number, string, string | null, string, string];
const ROWS: readonly Row[] = [
  [
    400,
    '{"error":{"message":"bad"}}',
    null,
    'Kilo request failed: 400 The model is served by a different route; compat.route or routeForKiloModel picks the wire. {"error":{"message":"bad"}}',
    "permanent",
  ],
  [
    400,
    '{"error":{"message":"This model\'s maximum context length is 8192"}}',
    null,
    'Kilo request failed: 400 {"error":{"message":"This model\'s maximum context length is 8192"}}',
    "context_overflow",
  ],
  [
    400,
    '{"error":{"message":"model must be called via /v1/responses"}}',
    null,
    'Kilo request failed: 400 The model is served by a different route; compat.route or routeForKiloModel picks the wire. {"error":{"message":"model must be called via /v1/responses"}}',
    "permanent",
  ],
  [
    400,
    '{"error":{"message":"Invalid model name passed in model=foo"}}',
    null,
    'Kilo request failed: 400 The model is served by a different route; compat.route or routeForKiloModel picks the wire. {"error":{"message":"Invalid model name passed in model=foo"}}',
    "permanent",
  ],
  [
    401,
    '{"error":{"message":"bad key sk-golden-secret-0001"}}',
    null,
    'Kilo request failed: 401 Check the KILO_API_KEY ref and keyring:kilo login; run the kilo login again. A device token cannot refresh. {"error":{"message":"bad key [REDACTED]"}}',
    "auth",
  ],
  [
    402,
    '{"error":{"message":"no credit","buyCreditsUrl":"https://evil.example/pay"}}',
    null,
    'Kilo request failed: 402 Add Kilo credits; :free models stay reachable without credit. {"error":{"message":"no credit","buyCreditsUrl":"[redacted]"}}',
    "permanent",
  ],
  [
    402,
    '{"error":{"message":"no credit","buyCreditsUrl":"https://app.kilo.ai/credits"}}',
    null,
    'Kilo request failed: 402 Add Kilo credits; :free models stay reachable without credit. {"error":{"message":"no credit","buyCreditsUrl":"https://app.kilo.ai/credits"}}',
    "permanent",
  ],
  [
    403,
    '{"error":{"code":"upgrade_required"}}',
    null,
    'Kilo request failed: 403 The model is not allowed by the organization\'s policy. {"error":{"code":"upgrade_required"}}',
    "auth",
  ],
  [403, "forbidden", null, "Kilo request failed: 403 The model is not allowed by the organization's policy. forbidden", "auth"],
  [
    404,
    '{"error":{"message":"No endpoints found matching your data policy"}}',
    null,
    'Kilo request failed: 404 {"error":{"message":"No endpoints found matching your data policy"}}',
    "permanent",
  ],
  [404, "model not found", null, "Kilo request failed: 404 model not found", "permanent"],
  [413, "request too long", null, "Kilo request failed: 413 request too long", "permanent"],
  [
    422,
    '{"error":{"code":"cmd_zdr_no_providers"}}',
    null,
    'Kilo request failed: 422 {"error":{"code":"cmd_zdr_no_providers"}}',
    "permanent",
  ],
  [
    422,
    '{"error":{"message":"Budget has been exceeded"}}',
    null,
    'Kilo request failed: 422 {"error":{"message":"Budget has been exceeded"}}',
    "permanent",
  ],
  [
    429,
    '{"error":{"message":"free-models-per-day limit"}}',
    "7",
    'Kilo request failed: 429 retry_after_ms=7000 Kilo\'s free models are limited to 200 requests per hour. {"error":{"message":"free-models-per-day limit"}}',
    "rate_limited",
  ],
  [
    429,
    '{"error":{"message":"rate limited, Key Hash (Token) = abc123 sk-1234abcd"}}',
    "2",
    'Kilo request failed: 429 retry_after_ms=2000 Kilo\'s free models are limited to 200 requests per hour. {"error":{"message":"rate limited, Key Hash (Token) = abc123 sk-1234abcd"}}',
    "rate_limited",
  ],
  [
    500,
    '{"error":{"message":"context window limit exceeded","code":"upstream"}}',
    "1",
    'Kilo request failed: 500 retry_after_ms=1000 {"error":{"message":"context window limit exceeded","code":"upstream"}}',
    "transient",
  ],
  [503, "", null, "Kilo request failed: 503", "transient"],
];

it("package_error_messages_unchanged", () => {
  for (const [status, body, retryAfter, message, failureClass] of ROWS) {
    const response = new Response(null, { status, headers: retryAfter ? { "retry-after": retryAfter } : {} });
    const error = kiloHttpError(response, body, [SECRET]) as Error & { code?: number; failureClass?: string; retryAfterMs?: number };
    assert.equal(error.message, message, `${status} ${body}`);
    assert.equal(error.code, status);
    assert.equal(error.failureClass, failureClass, `${status} ${body} class`);
    assert.equal(error.retryAfterMs, retryAfter ? Number(retryAfter) * 1000 : undefined);
  }
});
