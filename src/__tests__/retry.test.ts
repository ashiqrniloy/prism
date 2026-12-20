import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import { createDefaultRetryPolicy, isTransientErrorInfo, providerError, type RetryContext } from "../index.js";
import { errorToErrorInfo } from "../redaction.js";

describe("retry policy", () => {
  it("default retry policy retries known transient codes with capped backoff", async () => {
    // random: () => 0.5 lands the jitter factor at exactly 1, keeping delays deterministic.
    const policy = createDefaultRetryPolicy({ maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 15, random: () => 0.5 });
    const context: RetryContext = { sessionId: "s1", runId: "r1", attempt: 1, error: { message: "busy", code: 503 } };

    assert.deepEqual(await policy.decide(context), { retry: true, delayMs: 10 });
    assert.deepEqual(await policy.decide({ ...context, attempt: 2 }), { retry: true, delayMs: 15 });
    assert.deepEqual(await policy.decide({ ...context, attempt: 3 }), { retry: false });
  });

  it("jitters delays within the configured fraction", async () => {
    const policy = createDefaultRetryPolicy({ baseDelayMs: 100, maxDelayMs: 10_000, jitter: 0.25 });
    const context: RetryContext = { sessionId: "s1", runId: "r1", attempt: 1, error: { message: "busy", code: 503 } };

    assert.equal((await policy.decide(context)).retry, true);
    const low = createDefaultRetryPolicy({ baseDelayMs: 100, maxDelayMs: 10_000, jitter: 0.25, random: () => 0 });
    const high = createDefaultRetryPolicy({ baseDelayMs: 100, maxDelayMs: 10_000, jitter: 0.25, random: () => 1 });
    assert.equal((await low.decide(context)).delayMs, 75);
    assert.equal((await high.decide(context)).delayMs, 125);
    for (let i = 0; i < 50; i += 1) {
      const delay = (await policy.decide(context)).delayMs!;
      assert.ok(delay >= 75 && delay <= 125, `delay ${delay} outside ±25% jitter band`);
    }
  });

  it("honors error.retryAfterMs exactly within maxRetryAfterMs, unjittered and uncapped by maxDelayMs", async () => {
    const policy = createDefaultRetryPolicy({ baseDelayMs: 10, maxDelayMs: 1000, jitter: 0.5, random: () => 0 });
    const context: RetryContext = {
      sessionId: "s1",
      runId: "r1",
      attempt: 1,
      error: { message: "rate limited", code: 429, retryAfterMs: 500 },
    };

    assert.deepEqual(await policy.decide(context), { retry: true, delayMs: 500 });
    assert.deepEqual(await policy.decide({ ...context, error: { ...context.error, retryAfterMs: 60_000 } }), {
      retry: true,
      delayMs: 60_000,
    });
    // A hint past the bound stops retrying instead of sleeping.
    assert.deepEqual(await policy.decide({ ...context, error: { ...context.error, retryAfterMs: 60_001 } }), { retry: false });
  });

  it("errorToErrorInfo carries a numeric retryAfterMs hint", () => {
    const info = errorToErrorInfo(Object.assign(new Error("slow down"), { code: 429, retryAfterMs: 2500 }));
    assert.equal(info.retryAfterMs, 2500);
    assert.equal(errorToErrorInfo(Object.assign(new Error("x"), { retryAfterMs: -1 })).retryAfterMs, undefined);
    assert.equal(errorToErrorInfo(new Error("x")).retryAfterMs, undefined);
  });

  it("default retry policy does not retry abort or non transient errors", async () => {
    const policy = createDefaultRetryPolicy({ maxAttempts: 3 });

    assert.equal(
      (await policy.decide({ sessionId: "s1", runId: "r1", attempt: 1, error: { name: "AbortError", message: "aborted" } })).retry,
      false,
    );
    assert.equal(
      (await policy.decide({ sessionId: "s1", runId: "r1", attempt: 1, error: { message: "bad request", code: 400 } })).retry,
      false,
    );
    // Message text is never read: only `name`, `failureClass` and `code` decide.
    assert.equal(isTransientErrorInfo({ message: "temporary unavailable" }), false);
    assert.equal(isTransientErrorInfo({ message: "socket connection aborted", code: "ECONNABORTED" }), true);
  });

  describe("explicit transientCodes (plan 257 Task 3)", () => {
    const decide = (policy: ReturnType<typeof createDefaultRetryPolicy>, error: RetryContext["error"]) =>
      policy.decide({ sessionId: "s1", runId: "r1", attempt: 1, error });

    it("explicit_transient_code_retries_a_permanent_4xx", async () => {
      const conflict = { message: "409 conflict", code: 409, failureClass: "permanent" as const };
      assert.equal((await decide(createDefaultRetryPolicy(), conflict)).retry, false, "not without the host set");
      assert.equal((await decide(createDefaultRetryPolicy({ transientCodes: [409], baseDelayMs: 1 }), conflict)).retry, true);
      assert.equal(isTransientErrorInfo(conflict, undefined, new Set([409])), true);
      // A provider error built the normal way carries the status as `code` and `permanent` as its class.
      const built = providerError(Object.assign(new Error("request failed: 409"), { code: 409, failureClass: "permanent" })).error;
      assert.equal((await decide(createDefaultRetryPolicy({ transientCodes: [409], baseDelayMs: 1 }), built)).retry, true);
    });

    it("explicit_transient_code_never_retries_auth", async () => {
      const policy = createDefaultRetryPolicy({ transientCodes: [401, 429, 400], baseDelayMs: 1 });
      assert.equal((await decide(policy, { message: "401", code: 401, failureClass: "auth" })).retry, false);
      assert.equal((await decide(policy, { message: "429 quota", code: 429, failureClass: "quota" })).retry, false);
      assert.equal((await decide(policy, { message: "400 too long", code: 400, failureClass: "context_overflow" })).retry, false);
    });

    it("default_set_does_not_override_permanent", async () => {
      const policy = createDefaultRetryPolicy({ baseDelayMs: 1 });
      assert.equal((await decide(policy, { message: "400", code: 400, failureClass: "permanent" })).retry, false);
      // 503 is in the default table, but a provider that called it permanent is believed.
      assert.equal((await decide(policy, { message: "503", code: 503, failureClass: "permanent" })).retry, false);
      assert.equal(isTransientErrorInfo({ message: "503", code: 503, failureClass: "permanent" }), false);
      // A numeric code with no class still retries from the default table (custom providers).
      assert.equal((await decide(policy, { message: "408", code: 408 })).retry, true);
    });
  });

  it("a quota 429 is never retried while a rate limited 429 still is", async () => {
    const policy = createDefaultRetryPolicy({ maxAttempts: 3, baseDelayMs: 1 });
    const quota = {
      message: "openai-codex: 429 subscription_sharing_usage_limit_exceeded",
      code: 429,
      failureClass: "quota" as const,
    };
    assert.equal(isTransientErrorInfo(quota), false, "quota is a plan state, not congestion");
    assert.deepEqual(await policy.decide({ sessionId: "s1", runId: "r1", attempt: 1, error: quota }), { retry: false });

    const limited = { message: "429 rate limit", code: 429, failureClass: "rate_limited" as const };
    assert.equal(isTransientErrorInfo(limited), true, "an ordinary 429 keeps backing off");
    assert.equal((await policy.decide({ sessionId: "s1", runId: "r1", attempt: 1, error: limited })).retry, true);
  });

  it("provider error preserves safe error code for retry without leaking secrets", () => {
    const event = providerError(Object.assign(new Error("failed token-123"), { code: 429 }), ["token-123"]);
    const info = errorToErrorInfo({ message: "timeout token-123", code: "ETIMEDOUT" }, ["token-123"]);

    assert.equal(event.type === "error" ? event.error.code : undefined, 429);
    assert.equal(event.type === "error" ? event.error.message : undefined, "failed [REDACTED]");
    assert.deepEqual(info, { message: "timeout [REDACTED]", code: "ETIMEDOUT" });
  });
});
