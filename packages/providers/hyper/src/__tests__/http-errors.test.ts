import { it } from "bun:test";
import assert from "node:assert/strict";
import type { ProviderEvent, ProviderRequest } from "@arnilo/prism";
import { createHyperProvider } from "../provider.js";

// Plan 257 Task 7: the hints table must keep every message byte-identical. Each row is
// [status, body, retry-after, message, failureClass], captured from the hand-written mapper
// before it became a `providerHttpErrorMapper` table.
const SECRET = "sk-golden-secret-0001";
type Row = readonly [number, string, string | null, string, string];
const ROWS: readonly Row[] = [
  [400, '{"error":{"message":"bad"}}', null, 'Hyper request failed: 400 {"error":{"message":"bad"}}', "permanent"],
  [
    400,
    '{"error":{"message":"This model\'s maximum context length is 8192"}}',
    null,
    'Hyper request failed: 400 {"error":{"message":"This model\'s maximum context length is 8192"}}',
    "context_overflow",
  ],
  [
    400,
    '{"error":{"message":"model must be called via /v1/responses"}}',
    null,
    'Hyper request failed: 400 {"error":{"message":"model must be called via /v1/responses"}}',
    "permanent",
  ],
  [
    400,
    '{"error":{"message":"Invalid model name passed in model=foo"}}',
    null,
    'Hyper request failed: 400 {"error":{"message":"Invalid model name passed in model=foo"}}',
    "permanent",
  ],
  [
    401,
    '{"error":{"message":"bad key sk-golden-secret-0001"}}',
    null,
    'Hyper request failed: 401 {"error":{"message":"bad key [REDACTED]"}}',
    "auth",
  ],
  [
    402,
    '{"error":{"message":"no credit","buyCreditsUrl":"https://evil.example/pay"}}',
    null,
    'Hyper request failed: 402 {"error":{"message":"no credit","buyCreditsUrl":"https://evil.example/pay"}}',
    "permanent",
  ],
  [
    402,
    '{"error":{"message":"no credit","buyCreditsUrl":"https://app.kilo.ai/credits"}}',
    null,
    'Hyper request failed: 402 {"error":{"message":"no credit","buyCreditsUrl":"https://app.kilo.ai/credits"}}',
    "permanent",
  ],
  [
    403,
    '{"error":{"code":"upgrade_required"}}',
    null,
    'Hyper request failed: 403 code=upgrade_required {"error":{"code":"upgrade_required"}}',
    "auth",
  ],
  [403, "forbidden", null, "Hyper request failed: 403 forbidden", "auth"],
  [
    404,
    '{"error":{"message":"No endpoints found matching your data policy"}}',
    null,
    'Hyper request failed: 404 {"error":{"message":"No endpoints found matching your data policy"}}',
    "permanent",
  ],
  [404, "model not found", null, "Hyper request failed: 404 model not found", "permanent"],
  [413, "request too long", null, "Hyper request failed: 413 request too long", "permanent"],
  [
    422,
    '{"error":{"code":"cmd_zdr_no_providers"}}',
    null,
    'Hyper request failed: 422 code=cmd_zdr_no_providers {"error":{"code":"cmd_zdr_no_providers"}}',
    "permanent",
  ],
  [
    422,
    '{"error":{"message":"Budget has been exceeded"}}',
    null,
    'Hyper request failed: 422 {"error":{"message":"Budget has been exceeded"}}',
    "permanent",
  ],
  [
    429,
    '{"error":{"message":"free-models-per-day limit"}}',
    "7",
    'Hyper request failed: 429 retry_after_ms=7000 {"error":{"message":"free-models-per-day limit"}}',
    "rate_limited",
  ],
  [
    429,
    '{"error":{"message":"rate limited, Key Hash (Token) = abc123 sk-1234abcd"}}',
    "2",
    'Hyper request failed: 429 retry_after_ms=2000 {"error":{"message":"rate limited, Key Hash (Token) = abc123 sk-1234abcd"}}',
    "rate_limited",
  ],
  [
    500,
    '{"error":{"message":"context window limit exceeded","code":"upstream"}}',
    "1",
    'Hyper request failed: 500 code=upstream retry_after_ms=1000 {"error":{"message":"context window limit exceeded","code":"upstream"}}',
    "transient",
  ],
  [503, "", null, "Hyper request failed: 503", "transient"],
];

const request = {
  model: { provider: "hyper", model: "deepseek-v4-pro" },
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
} as ProviderRequest;

it("package_error_messages_unchanged", async () => {
  for (const [status, body, retryAfter, message, failureClass] of ROWS) {
    const provider = createHyperProvider({
      apiKey: async () => SECRET,
      fetch: (async () =>
        new Response(body, { status, headers: retryAfter ? { "retry-after": retryAfter } : {} })) as unknown as typeof fetch,
    });
    const events: ProviderEvent[] = [];
    for await (const event of provider.generate(request)) events.push(event);
    const last = events.at(-1) as Extract<ProviderEvent, { type: "error" }>;
    const error = last.error as Error & { failureClass?: string };
    assert.equal(error.message, message, `${status} ${body}`);
    assert.equal(error.failureClass, failureClass, `${status} ${body} class`);
  }
});
