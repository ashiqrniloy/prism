import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { providerError } from "../models/events.js";
import { createDefaultRetryPolicy } from "../models/retry.js";
import { parseErrorBody, providerHttpError, providerHttpErrorMapper, RETRYABLE_STATUSES } from "../provider-kit/retry-http.js";
import { parseRetryAfterMs } from "../provider-kit/transport.js";

describe("@arnilo/prism/provider-kit (retry-http)", () => {
  it("retry_http_status_table_covers_429_and_5xx_only", () => {
    for (const status of [429, 500, 502, 503]) assert.equal(RETRYABLE_STATUSES.has(status), true, `${status} retryable`);
    for (const status of [400, 401, 402, 403, 404, 418, 501, 504])
      assert.equal(RETRYABLE_STATUSES.has(status), false, `${status} not retryable`);
  });

  it("retry_http_reads_retry_after_from_header_objects_and_headers_instances", () => {
    assert.equal(parseRetryAfterMs({ "retry-after": "2" }), 2000);
    assert.equal(parseRetryAfterMs({ "Retry-After": "2" }), 2000, "header names are case-insensitive");
    assert.equal(parseRetryAfterMs({ "retry-after": "1.5" }), 1500, "fractional seconds round to ms");
    assert.equal(parseRetryAfterMs(new Headers({ "retry-after": "3" })), 3000);
    assert.equal(parseRetryAfterMs({ "retry-after": " 4 " }), 4000, "surrounding whitespace is tolerated");
  });

  it("retry_http_returns_no_hint_for_absent_or_malformed_values", () => {
    assert.equal(parseRetryAfterMs(undefined), undefined);
    assert.equal(parseRetryAfterMs({}), undefined);
    assert.equal(parseRetryAfterMs({ "retry-after": "" }), undefined);
    assert.equal(parseRetryAfterMs({ "retry-after": "   " }), undefined);
    assert.equal(parseRetryAfterMs({ "retry-after": "soon" }), undefined);
    assert.equal(parseRetryAfterMs({ "retry-after": "-1" }), undefined, "negative delays are not a hint");
    // The body fallback is off unless the caller passes it (NeuralWatt's `error.retry_after`).
    assert.equal(parseRetryAfterMs({}, 5), 5000);
    assert.equal(parseRetryAfterMs({}, "5"), 5000);
    assert.equal(parseRetryAfterMs({}, Number.NaN), undefined);
    assert.equal(parseRetryAfterMs({}, { seconds: 5 }), undefined);
    assert.equal(parseRetryAfterMs({ "retry-after": "1" }, 9), 1000, "an explicit header wins over the body field");
  });

  it("retry_http_parse_error_body_accepts_only_object_envelopes", () => {
    assert.deepEqual(parseErrorBody({ error: { code: "rate_limit_error" } }), { error: { code: "rate_limit_error" } });
    for (const body of [undefined, null, "text", 42, [], { error: "x" }, { error: [1] }, {}]) {
      assert.equal(parseErrorBody(body), undefined, JSON.stringify(body) ?? "undefined");
    }
  });

  it("retry_http_builds_a_redacted_error_with_a_numeric_code", () => {
    const error = providerHttpError(
      "Provider",
      { status: 429, code: 429, errorCode: "rate_limit_error", retryAfterMs: 2000 },
      '{"error":{"message":"slow down secret-token-123"}}',
      ["secret-token-123"],
    );
    assert.match(error.message, /^Provider request failed: 429 code=rate_limit_error retry_after_ms=2000 /);
    assert.doesNotMatch(error.message, /secret-token-123/);
    assert.match(error.message, /\[REDACTED\]/);
    assert.equal((error as { code?: number }).code, 429);
    assert.equal((error as { failureClass?: string }).failureClass, "rate_limited");
    const descriptor = Object.getOwnPropertyDescriptor(error, "code");
    assert.deepEqual({ enumerable: descriptor?.enumerable, writable: descriptor?.writable }, { enumerable: true, writable: false });
  });

  it("retry_http_omits_optional_message_parts", () => {
    const plain = providerHttpError("Provider", { status: 500, code: 500 }, "", []);
    assert.equal(plain.message, "Provider request failed: 500");
    assert.equal((plain as { code?: number }).code, 500);
    assert.equal((plain as { failureClass?: string }).failureClass, "transient");
    const withBody = providerHttpError("Provider", { status: 503, code: 503 }, "upstream unavailable", []);
    assert.equal(withBody.message, "Provider request failed: 503 upstream unavailable");
  });
  it("provider_http_error_carries_retry_after_ms", () => {
    // Plan 245 Task 2 (providers P1): before, the hint lived only in the message and the policy fell back to backoff.
    const error = providerHttpError("Kilo", { status: 429, code: 429, retryAfterMs: 30_000 }, "slow down", []);
    assert.equal((error as { retryAfterMs?: number }).retryAfterMs, 30_000);
    assert.match(error.message, /retry_after_ms=30000/, "the message keeps the hint for humans");
    const descriptor = Object.getOwnPropertyDescriptor(error, "retryAfterMs");
    assert.deepEqual({ enumerable: descriptor?.enumerable, writable: descriptor?.writable }, { enumerable: true, writable: false });
    const info = providerError(error).error;
    assert.equal(info.retryAfterMs, 30_000);
    const decision = createDefaultRetryPolicy({ random: () => 0.5 }).decide({ sessionId: "s", runId: "r", attempt: 1, error: info });
    assert.deepEqual(decision, { retry: true, delayMs: 30_000 });
  });

  it("retry_after_over_the_bound_is_not_retried", () => {
    const error = providerHttpError("Kilo", { status: 429, code: 429, retryAfterMs: 120_000 }, "slow down", []);
    const info = providerError(error).error;
    assert.equal(info.retryAfterMs, 120_000);
    assert.deepEqual(createDefaultRetryPolicy().decide({ sessionId: "s", runId: "r", attempt: 1, error: info }), { retry: false });
  });

  it("provider_http_error_skips_non_finite_or_negative_hints", () => {
    for (const retryAfterMs of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      const error = providerHttpError("Provider", { status: 429, code: 429, retryAfterMs }, "", []);
      assert.equal(Object.hasOwn(error, "retryAfterMs"), false, String(retryAfterMs));
    }
    assert.equal(Object.hasOwn(providerHttpError("Provider", { status: 429, code: 429 }, "", []), "retryAfterMs"), false);
  });

  it("provider_http_error_failure_class_override_wins", () => {
    const overflowBody = '{"error":{"message":"prompt is too long"}}';
    assert.equal(
      (providerHttpError("Provider", { status: 413, code: 413 }, overflowBody, []) as { failureClass?: string }).failureClass,
      "context_overflow",
    );
    const error = providerHttpError("Provider", { status: 413, code: 413, failureClass: "permanent" }, overflowBody, []);
    assert.equal((error as { failureClass?: string }).failureClass, "permanent");
  });

  it("mapper_prepends_status_hint_and_retry_after", () => {
    const map = providerHttpErrorMapper({ name: "Acme", hints: { 401: "Check the ACME_KEY ref. ", default: "Generic. " } });
    const auth = map(new Response(null, { status: 401 }), "denied sk-acme-secret", ["sk-acme-secret"]) as Error & {
      code?: number;
      failureClass?: string;
    };
    assert.equal(auth.message, "Acme request failed: 401 Check the ACME_KEY ref. denied [REDACTED]");
    assert.equal(auth.code, 401);
    assert.equal(auth.failureClass, "auth");
    const limited = map(new Response(null, { status: 429, headers: { "retry-after": "3" } }), "slow down", []) as Error & {
      retryAfterMs?: number;
    };
    assert.equal(
      limited.message,
      "Acme request failed: 429 retry_after_ms=3000 Generic. slow down",
      "default answers statuses without an entry",
    );
    assert.equal(limited.retryAfterMs, 3000);
    assert.equal(
      providerHttpErrorMapper({ name: "Bare" })(new Response(null, { status: 500 }), "", []).message,
      "Bare request failed: 500",
    );
  });

  it("mapper_body_dependent_hint", () => {
    const map = providerHttpErrorMapper({
      name: "Acme",
      hints: { 429: (body) => (/daily/i.test(body) ? "Daily quota exhausted. " : "") },
      body: (text, status) => (status === 429 ? text.replace(/https:\/\/\S+/g, "[link]") : text),
      decide: () => ({ errorCode: "quota_x", failureClass: "permanent" }),
    });
    const daily = map(new Response(null, { status: 429 }), "daily limit https://pay.example", []) as Error & { failureClass?: string };
    assert.equal(
      daily.message,
      "Acme request failed: 429 code=quota_x Daily quota exhausted. daily limit [link]",
      "hint reads the raw body",
    );
    assert.equal(daily.failureClass, "permanent", "decide overrides the classifier");
    assert.equal(map(new Response(null, { status: 429 }), "per minute", []).message, "Acme request failed: 429 code=quota_x per minute");
    const dropped = providerHttpErrorMapper({ name: "Acme", decide: () => ({ retryAfterMs: undefined }) });
    assert.equal(
      dropped(new Response(null, { status: 400, headers: { "retry-after": "5" } }), "", []).message,
      "Acme request failed: 400",
      "decide can drop the header's retry-after",
    );
  });
});
