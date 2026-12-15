import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, createDefaultRetryPolicy, definePackage, type ModelClient } from "../index.js";
import { providerPackage } from "../provider-kit/index.js";
import {
  DEFAULT_SYSTEMONE_MAX_RETRIES,
  isRetryableSystemOneStatus,
  mapSystemOneUsage,
  postSystemOne,
  SystemOneAuthError,
  type SystemOneBody,
  type SystemOneClientOptions,
  SystemOneInvalidRequestError,
  SystemOneRetryExhaustedError,
  warnIfPlaintextRemote,
} from "../provider-kit/systemone.js";
import { createSystemOneDecisionProvider } from "../provider-kit/systemone-provider.js";

interface FakeCall {
  readonly url: string;
  readonly init?: RequestInit;
}

function fakeFetch(handler: (call: FakeCall) => Response | Promise<Response>) {
  const calls: FakeCall[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const call = { url, init };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { impl, calls };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function sentHeaders(call: FakeCall): Record<string, string> {
  assert.ok(call.init?.headers, "request carried headers");
  return call.init.headers as Record<string, string>;
}

const BODY: SystemOneBody = {
  model: "jev-latest",
  state: '{"body":"run the tests"}',
  questions: { risky: { type: "noul", instructions: "Is this destructive?" } },
};

const OK_RESPONSE = {
  model: "jev-1.13.0",
  answers: { risky: { type: "noul", noul: 0.91 } },
  usage: { input_tokens: 96, output_tokens: 0 },
};

function options(fetchImpl: typeof fetch, overrides: Partial<SystemOneClientOptions> = {}): SystemOneClientOptions {
  return {
    provider: "TypeSafe Jev",
    baseUrl: "https://api.typesafe.ai/",
    apiKey: async () => "sk-secret",
    fetch: fetchImpl,
    jitter: 0,
    baseDelayMs: 0,
    maxDelayMs: 0,
    ...overrides,
  };
}

describe("@arnilo/prism/provider-kit (systemone)", () => {
  it("systemone_posts_to_v1_systemone_with_bearer_auth_and_parses_answers", async () => {
    const { impl, calls } = fakeFetch(() => jsonResponse(OK_RESPONSE));
    const result = await postSystemOne(BODY, options(impl));
    assert.deepEqual(result, OK_RESPONSE);
    assert.equal(calls.length, 1, "one round trip per successful request");
    assert.equal(calls[0].url, "https://api.typesafe.ai/v1/systemone", "base URL trailing slash is trimmed");
    assert.equal(calls[0].init?.method, "POST");
    assert.equal(sentHeaders(calls[0]).authorization, "Bearer sk-secret");
    assert.deepEqual(JSON.parse(calls[0].init?.body as string), BODY);
  });

  it("systemone_omits_authorization_when_no_key_is_configured", async () => {
    const { impl, calls } = fakeFetch(() => jsonResponse(OK_RESPONSE));
    await postSystemOne(BODY, options(impl, { apiKey: undefined }));
    assert.equal(sentHeaders(calls[0]).authorization, undefined);
  });

  it("systemone_maps_usage_to_input_tokens_only", () => {
    assert.deepEqual(mapSystemOneUsage({ input_tokens: 96, output_tokens: 0 }), { inputTokens: 96, outputTokens: 0, totalTokens: 96 });
    assert.deepEqual(mapSystemOneUsage({ input_tokens: 12 }), { inputTokens: 12, outputTokens: 0, totalTokens: 12 });
    assert.equal(mapSystemOneUsage(undefined), undefined);
  });

  it("systemone_retry_status_table_covers_429_and_every_5xx", () => {
    for (const status of [429, 500, 501, 503, 529, 599]) assert.equal(isRetryableSystemOneStatus(status), true, `${status} retryable`);
    for (const status of [400, 401, 403, 404, 422]) assert.equal(isRetryableSystemOneStatus(status), false, `${status} not retryable`);
  });

  it("systemone_401_is_an_auth_error_with_redacted_body_and_no_retry", async () => {
    const { impl, calls } = fakeFetch(() => jsonResponse({ error: { code: "invalid_api_key", message: "bad key sk-secret" } }, 401));
    await assert.rejects(postSystemOne(BODY, options(impl)), (error: unknown) => {
      assert.ok(error instanceof SystemOneAuthError);
      assert.equal(error.status, 401);
      assert.equal(error.code, 401, "numeric code is the HTTP status");
      assert.match(error.message, /invalid_api_key/);
      assert.match(error.message, /bad key/);
      assert.doesNotMatch(error.message, /sk-secret/, "the API key is redacted from the echoed body");
      assert.match(error.message, /\[REDACTED\]/);
      return true;
    });
    assert.equal(calls.length, 1, "401 is never retried");
  });

  it("systemone_422_surfaces_field_detail_without_retry", async () => {
    const { impl, calls } = fakeFetch(() =>
      jsonResponse({ error: { message: "questions.verdict.criteria: expected 2-255 options" } }, 422),
    );
    await assert.rejects(postSystemOne(BODY, options(impl)), (error: unknown) => {
      assert.ok(error instanceof SystemOneInvalidRequestError);
      assert.equal(error.code, 422);
      assert.match(error.message, /questions\.verdict\.criteria/);
      assert.match(error.message, /2-255 options/);
      return true;
    });
    assert.equal(calls.length, 1, "422 is never retried");
  });

  it("systemone_retries_a_429_honoring_retry_after_then_succeeds", async () => {
    let attempts = 0;
    const { impl, calls } = fakeFetch(() =>
      ++attempts === 1 ? jsonResponse({ error: { message: "rate limited" } }, 429, { "retry-after": "1" }) : jsonResponse(OK_RESPONSE),
    );
    const result = await postSystemOne(BODY, options(impl));
    assert.deepEqual(result, OK_RESPONSE);
    assert.equal(calls.length, 2, "one retry after the 429");
  });

  it("systemone_retries_529_twice_then_succeeds", async () => {
    assert.equal(DEFAULT_SYSTEMONE_MAX_RETRIES, 2);
    let attempts = 0;
    const { impl, calls } = fakeFetch(() =>
      ++attempts <= 2 ? jsonResponse({ error: { message: "overloaded" } }, 529) : jsonResponse(OK_RESPONSE),
    );
    const result = await postSystemOne(BODY, options(impl));
    assert.deepEqual(result, OK_RESPONSE);
    assert.equal(calls.length, 3, "two retries + the original attempt");
  });

  it("systemone_exhausted_retries_throw_a_typed_error_carrying_retry_after", async () => {
    const { impl, calls } = fakeFetch(() => jsonResponse({ error: { message: "overloaded" } }, 529, { "retry-after": "2" }));
    await assert.rejects(postSystemOne(BODY, options(impl)), (error: unknown) => {
      assert.ok(error instanceof SystemOneRetryExhaustedError);
      assert.equal(error.status, 529);
      assert.equal(error.retryAfterMs, 2000);
      return true;
    });
    assert.equal(calls.length, 3, "bounded by maxRetries");
  });

  it("systemone_rejects_malformed_answers_and_usage_without_retry", async () => {
    for (const response of [
      { ...OK_RESPONSE, answers: { risky: { type: "noul" } } },
      { ...OK_RESPONSE, answers: { risky: { type: "noul", noul: "0.9" } } },
      { ...OK_RESPONSE, answers: { risky: { type: "noul", noul: 1.1 } } },
      { ...OK_RESPONSE, answers: { risky: { type: "score", score: null } } },
      { ...OK_RESPONSE, answers: { risky: { type: "choice", choice: 1 } } },
      { ...OK_RESPONSE, usage: { input_tokens: -1 } },
      { ...OK_RESPONSE, usage: { input_tokens: "96" } },
      { ...OK_RESPONSE, usage: { input_tokens: 0.5 } },
    ]) {
      const { impl, calls } = fakeFetch(() => jsonResponse(response));
      await assert.rejects(postSystemOne(BODY, options(impl)), { code: "response_body_shape" });
      assert.equal(calls.length, 1);
    }
  });

  it("systemone_already_aborted_signal_never_fetches", async () => {
    const { impl, calls } = fakeFetch(() => jsonResponse(OK_RESPONSE));
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(postSystemOne(BODY, options(impl), controller.signal));
    assert.equal(calls.length, 0);
  });

  it("plaintext_remote_endpoint_warns_for_both_vendors", () => {
    const seen: string[] = [];
    const warn = (msg: string) => seen.push(msg);

    // Loopback stays silent
    for (const loopback of [
      "http://localhost:8000",
      "http://127.0.0.1:8000",
      "http://127.255.0.1:8000",
      "http://[::1]:8000",
      "https://remote.example.com",
    ]) {
      seen.length = 0;
      assert.equal(warnIfPlaintextRemote("TypeSafe Jev", loopback, warn), false);
      assert.equal(warnIfPlaintextRemote("Laya", loopback, warn), false);
      assert.equal(seen.length, 0);
    }

    // Remote plaintext warns for both vendors
    for (const vendor of ["TypeSafe Jev", "Laya"]) {
      seen.length = 0;
      const warned = warnIfPlaintextRemote(vendor, "http://10.0.0.5:8443", warn);
      assert.equal(warned, true);
      assert.equal(seen.length, 1);
      assert.match(seen[0]!, new RegExp(vendor));
      assert.match(seen[0]!, /plaintext/);
      assert.match(seen[0]!, /http:\/\/10\.0\.0\.5:8443/);
      assert.match(seen[0]!, /https:\/\//);
    }
  });

  it("plaintext_warning_prints_origin_only", () => {
    const seen: string[] = [];
    const warn = (msg: string) => seen.push(msg);

    warnIfPlaintextRemote("Laya", "http://user:super-secret-password@192.168.1.50:9000/path/to/resource", warn);
    assert.equal(seen.length, 1);
    assert.match(seen[0]!, /http:\/\/192\.168\.1\.50:9000/);
    assert.doesNotMatch(seen[0]!, /super-secret-password/);
    assert.doesNotMatch(seen[0]!, /user/);
    assert.doesNotMatch(seen[0]!, /path\/to\/resource/);
  });
});

describe("System One retry ownership (plan 257 Task 3)", () => {
  const MODEL = { provider: "jev", model: "jev-latest", capabilities: { structuredOutput: "json_schema" } } as const;
  const SCHEMA = {
    type: "object",
    properties: { verdict: { type: "string", enum: ["allow", "deny"], description: "Select a verdict" } },
    required: ["verdict"],
  };
  /** Four kernel attempts, no wait. */
  const retry = { policy: createDefaultRetryPolicy({ maxAttempts: 4, baseDelayMs: 0, jitter: 0 }) };

  async function throttledAgent(maxRetries?: number) {
    const { impl, calls } = fakeFetch(() => jsonResponse({ error: { message: "slow down" } }, 429));
    let client: ModelClient | undefined;
    const caller = definePackage<any>({
      name: "@acme/caller",
      version: "1.0.0",
      requires: { api: 3 },
      capabilities: ["models"],
      setup: ({ models }: any) => {
        client = models.client();
      },
    });
    const provider = createSystemOneDecisionProvider({
      id: "jev",
      label: "TypeSafe Jev",
      baseUrl: "https://api.typesafe.ai",
      models: [MODEL],
      apiKey: async () => "sk-secret",
      fetch: impl,
      ...(maxRetries === undefined ? {} : { maxRetries }),
    });
    const agent = await createAgent({ model: MODEL, packages: [providerPackage("jev-provider", [provider]), caller], retry });
    return { agent, calls, client: () => client! };
  }

  it("systemone_model_turn_makes_one_request_per_kernel_attempt", async () => {
    const { agent, calls } = await throttledAgent();
    try {
      const session = await agent.session();
      const result = await session.run("decide", { providerOptions: { structuredOutput: { name: "decision", schema: SCHEMA } } });
      assert.equal(result.status, "failed");
      assert.equal(calls.length, 4, "4 kernel attempts × 1 request, not 4 × 3");
    } finally {
      await agent.dispose();
    }
  });

  it("systemone_package_model_call_makes_one_request_per_kernel_attempt", async () => {
    const { agent, calls, client } = await throttledAgent();
    try {
      const drain = async () => {
        for await (const _event of client().generate({
          messages: [{ role: "user", content: [{ type: "text", text: "decide" }] }],
          options: { structuredOutput: { name: "decision", schema: SCHEMA } },
        }));
      };
      await assert.rejects(drain());
      assert.equal(calls.length, 4, "prism.model.call runs inside the kernel retry too");
    } finally {
      await agent.dispose();
    }
  });

  it("systemone_model_turn_honors_an_explicit_max_retries", async () => {
    const { agent, calls } = await throttledAgent(1);
    try {
      const session = await agent.session();
      await session.run("decide", { providerOptions: { structuredOutput: { name: "decision", schema: SCHEMA } } });
      assert.equal(calls.length, 8, "the host asked for client retries: 4 × 2");
    } finally {
      await agent.dispose();
    }
  });

  it("systemone_decisions_keep_their_own_retries", async () => {
    const { impl, calls } = fakeFetch(() => jsonResponse({ error: { message: "slow down" } }, 429));
    const provider = createSystemOneDecisionProvider({
      id: "jev",
      label: "TypeSafe Jev",
      baseUrl: "https://api.typesafe.ai",
      apiKey: async () => "sk-secret",
      fetch: impl,
    });
    await assert.rejects(
      provider.decisions!().decide({ model: "jev-latest", questions: { risky: { type: "noul", instructions: "Is this destructive?" } } }),
    );
    assert.equal(calls.length, 1 + DEFAULT_SYSTEMONE_MAX_RETRIES, "decisions run outside the kernel loop: 3 requests");
  });
});
