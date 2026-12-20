import { it } from "bun:test";
import assert from "node:assert/strict";
import { listOllamaCloudModels } from "../models.js";
import { ollamaCloudHttpError } from "../native.js";

// Plan 257 Task 7: the hints table must keep every message byte-identical. Each row is
// [status, body, retry-after, message, failureClass], captured from the hand-written mapper
// before it became a `providerHttpErrorMapper` table.
const SECRET = "sk-golden-secret-0001";
type Row = readonly [number, string, string | null, string, string];
const ROWS: readonly Row[] = [
  [400, '{"error":{"message":"bad"}}', null, 'Ollama Cloud request failed: 400 {"error":{"message":"bad"}}', "permanent"],
  [
    400,
    '{"error":{"message":"This model\'s maximum context length is 8192"}}',
    null,
    'Ollama Cloud request failed: 400 {"error":{"message":"This model\'s maximum context length is 8192"}}',
    "context_overflow",
  ],
  [
    400,
    '{"error":{"message":"model must be called via /v1/responses"}}',
    null,
    'Ollama Cloud request failed: 400 {"error":{"message":"model must be called via /v1/responses"}}',
    "permanent",
  ],
  [
    400,
    '{"error":{"message":"Invalid model name passed in model=foo"}}',
    null,
    'Ollama Cloud request failed: 400 {"error":{"message":"Invalid model name passed in model=foo"}}',
    "permanent",
  ],
  [
    401,
    '{"error":{"message":"bad key sk-golden-secret-0001"}}',
    null,
    'Ollama Cloud request failed: 401 Check the OLLAMA_API_KEY ref and that the key is active. {"error":{"message":"bad key [REDACTED]"}}',
    "auth",
  ],
  [
    402,
    '{"error":{"message":"no credit","buyCreditsUrl":"https://evil.example/pay"}}',
    null,
    'Ollama Cloud request failed: 402 {"error":{"message":"no credit","buyCreditsUrl":"https://evil.example/pay"}}',
    "permanent",
  ],
  [
    402,
    '{"error":{"message":"no credit","buyCreditsUrl":"https://app.kilo.ai/credits"}}',
    null,
    'Ollama Cloud request failed: 402 {"error":{"message":"no credit","buyCreditsUrl":"https://app.kilo.ai/credits"}}',
    "permanent",
  ],
  [
    403,
    '{"error":{"code":"upgrade_required"}}',
    null,
    'Ollama Cloud request failed: 403 Check the OLLAMA_API_KEY ref and that the key is active. {"error":{"code":"upgrade_required"}}',
    "auth",
  ],
  [403, "forbidden", null, "Ollama Cloud request failed: 403 Check the OLLAMA_API_KEY ref and that the key is active. forbidden", "auth"],
  [
    404,
    '{"error":{"message":"No endpoints found matching your data policy"}}',
    null,
    'Ollama Cloud request failed: 404 Unknown model; list models with GET /api/tags. {"error":{"message":"No endpoints found matching your data policy"}}',
    "permanent",
  ],
  [
    404,
    "model not found",
    null,
    "Ollama Cloud request failed: 404 Unknown model; list models with GET /api/tags. model not found",
    "permanent",
  ],
  [413, "request too long", null, "Ollama Cloud request failed: 413 request too long", "permanent"],
  [
    422,
    '{"error":{"code":"cmd_zdr_no_providers"}}',
    null,
    'Ollama Cloud request failed: 422 {"error":{"code":"cmd_zdr_no_providers"}}',
    "permanent",
  ],
  [
    422,
    '{"error":{"message":"Budget has been exceeded"}}',
    null,
    'Ollama Cloud request failed: 422 {"error":{"message":"Budget has been exceeded"}}',
    "permanent",
  ],
  [
    429,
    '{"error":{"message":"free-models-per-day limit"}}',
    "7",
    'Ollama Cloud request failed: 429 retry_after_ms=7000 {"error":{"message":"free-models-per-day limit"}}',
    "rate_limited",
  ],
  [
    429,
    '{"error":{"message":"rate limited, Key Hash (Token) = abc123 sk-1234abcd"}}',
    "2",
    'Ollama Cloud request failed: 429 retry_after_ms=2000 {"error":{"message":"rate limited, Key Hash (Token) = abc123 sk-1234abcd"}}',
    "rate_limited",
  ],
  [
    500,
    '{"error":{"message":"context window limit exceeded","code":"upstream"}}',
    "1",
    'Ollama Cloud request failed: 500 retry_after_ms=1000 {"error":{"message":"context window limit exceeded","code":"upstream"}}',
    "transient",
  ],
  [503, "", null, "Ollama Cloud request failed: 503", "transient"],
];

it("package_error_messages_unchanged", () => {
  for (const [status, body, retryAfter, message, failureClass] of ROWS) {
    const response = new Response(null, { status, headers: retryAfter ? { "retry-after": retryAfter } : {} });
    const error = ollamaCloudHttpError(response, body, [SECRET]) as Error & { code?: number; failureClass?: string; retryAfterMs?: number };
    assert.equal(error.message, message, `${status} ${body}`);
    assert.equal(error.code, status);
    assert.equal(error.failureClass, failureClass, `${status} ${body} class`);
    assert.equal(error.retryAfterMs, retryAfter ? Number(retryAfter) * 1000 : undefined);
  }
});

const CATALOG_ROWS: readonly Row[] = [
  [400, '{"error":{"message":"bad"}}', null, 'Ollama Cloud request failed: 400 {"error":{"message":"bad"}}', "permanent"],
  [
    400,
    '{"error":{"message":"This model\'s maximum context length is 8192"}}',
    null,
    'Ollama Cloud request failed: 400 {"error":{"message":"This model\'s maximum context length is 8192"}}',
    "context_overflow",
  ],
  [
    400,
    '{"error":{"message":"model must be called via /v1/responses"}}',
    null,
    'Ollama Cloud request failed: 400 {"error":{"message":"model must be called via /v1/responses"}}',
    "permanent",
  ],
  [
    400,
    '{"error":{"message":"Invalid model name passed in model=foo"}}',
    null,
    'Ollama Cloud request failed: 400 {"error":{"message":"Invalid model name passed in model=foo"}}',
    "permanent",
  ],
  [
    401,
    '{"error":{"message":"bad key sk-golden-secret-0001"}}',
    null,
    'Ollama Cloud request failed: 401 {"error":{"message":"bad key [REDACTED]"}}',
    "auth",
  ],
  [
    402,
    '{"error":{"message":"no credit","buyCreditsUrl":"https://evil.example/pay"}}',
    null,
    'Ollama Cloud request failed: 402 {"error":{"message":"no credit","buyCreditsUrl":"https://evil.example/pay"}}',
    "permanent",
  ],
  [
    402,
    '{"error":{"message":"no credit","buyCreditsUrl":"https://app.kilo.ai/credits"}}',
    null,
    'Ollama Cloud request failed: 402 {"error":{"message":"no credit","buyCreditsUrl":"https://app.kilo.ai/credits"}}',
    "permanent",
  ],
  [403, '{"error":{"code":"upgrade_required"}}', null, 'Ollama Cloud request failed: 403 {"error":{"code":"upgrade_required"}}', "auth"],
  [403, "forbidden", null, "Ollama Cloud request failed: 403 forbidden", "auth"],
  [
    404,
    '{"error":{"message":"No endpoints found matching your data policy"}}',
    null,
    'Ollama Cloud request failed: 404 {"error":{"message":"No endpoints found matching your data policy"}}',
    "permanent",
  ],
  [404, "model not found", null, "Ollama Cloud request failed: 404 model not found", "permanent"],
  [413, "request too long", null, "Ollama Cloud request failed: 413 request too long", "permanent"],
  [
    422,
    '{"error":{"code":"cmd_zdr_no_providers"}}',
    null,
    'Ollama Cloud request failed: 422 {"error":{"code":"cmd_zdr_no_providers"}}',
    "permanent",
  ],
  [
    422,
    '{"error":{"message":"Budget has been exceeded"}}',
    null,
    'Ollama Cloud request failed: 422 {"error":{"message":"Budget has been exceeded"}}',
    "permanent",
  ],
  [
    429,
    '{"error":{"message":"free-models-per-day limit"}}',
    "7",
    'Ollama Cloud request failed: 429 retry_after_ms=7000 {"error":{"message":"free-models-per-day limit"}}',
    "rate_limited",
  ],
  [
    429,
    '{"error":{"message":"rate limited, Key Hash (Token) = abc123 sk-1234abcd"}}',
    "2",
    'Ollama Cloud request failed: 429 retry_after_ms=2000 {"error":{"message":"rate limited, Key Hash (Token) = abc123 sk-1234abcd"}}',
    "rate_limited",
  ],
  [
    500,
    '{"error":{"message":"context window limit exceeded","code":"upstream"}}',
    "1",
    'Ollama Cloud request failed: 500 retry_after_ms=1000 {"error":{"message":"context window limit exceeded","code":"upstream"}}',
    "transient",
  ],
  [503, "", null, "Ollama Cloud request failed: 503", "transient"],
];

it("package_error_messages_unchanged_for_catalog_errors", async () => {
  for (const [status, body, retryAfter, message, failureClass] of CATALOG_ROWS) {
    const fetchImpl = (async () =>
      new Response(body, { status, headers: retryAfter ? { "retry-after": retryAfter } : {} })) as unknown as typeof fetch;
    await assert.rejects(
      listOllamaCloudModels({ apiKey: async () => SECRET, fetch: fetchImpl }),
      (error: Error & { failureClass?: string }) => {
        assert.equal(error.message, message, `${status} ${body}`);
        assert.equal(error.failureClass, failureClass);
        return true;
      },
    );
  }
});
