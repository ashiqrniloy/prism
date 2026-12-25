import { describe, it, jest } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentEvent,
  createAgent,
  createSecretRedactor,
  type JsonObject,
  type ToolDefinition,
  type ToolExecutionContext,
} from "@arnilo/prism";
import { mockProvider, providerDone, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import toolsOpenapi, { createOpenApiTools, OpenApiToolError, type OpenApiToolsOptions, toolsOpenapiConfigSchema } from "../index.js";

const SERVER = "https://api.example.com";

interface ToolValue {
  readonly status: number;
  readonly headers?: Record<string, string>;
  readonly retryAfterMs?: number;
  readonly body?: unknown;
  readonly pageCount?: number;
  readonly items?: readonly unknown[];
}

/** `getItem` (paginatable) and `createItem`, with the given responses on both. */
function documentWith(responses: unknown, extra: JsonObject = {}): JsonObject {
  return {
    openapi: "3.1.0",
    info: { title: "headers", version: "1" },
    servers: [{ url: SERVER }],
    paths: {
      "/items": {
        get: {
          operationId: "getItem",
          parameters: [{ name: "page", in: "query", schema: { type: "string" } }],
          responses: responses as JsonObject,
        },
        post: {
          operationId: "createItem",
          requestBody: { content: { "application/json": { schema: { type: "object" } } } },
          responses: responses as JsonObject,
        },
      },
    },
    ...extra,
  };
}

function makeTools(responses: unknown, overrides: Partial<OpenApiToolsOptions> = {}, extra: JsonObject = {}): readonly ToolDefinition[] {
  return createOpenApiTools({
    document: documentWith(responses, extra),
    operations: ["getItem", "createItem"],
    server: SERVER,
    ...overrides,
  });
}

/** A fetch that answers from `steps` in order, repeating the last one, and records the URLs. */
function scriptedFetch(...steps: Array<() => Response>): { fetch: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const impl = (input: RequestInfo | URL): Promise<Response> => {
    const step = steps[Math.min(urls.length, steps.length - 1)];
    urls.push(String(input));
    assert.ok(step);
    return Promise.resolve(step());
  };
  return { fetch: impl as typeof fetch, urls };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): () => Response {
  return () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function context(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return { sessionId: "s", runId: "r", toolCallId: "t1", ...overrides };
}

async function call(tools: readonly ToolDefinition[], name: "getItem" | "createItem", ctx = context()): Promise<ToolValue> {
  const tool = tools.find((candidate) => candidate.name === name);
  assert.ok(tool);
  const result = await tool.execute(name === "createItem" ? { body: {} } : {}, ctx);
  assert.equal(result.metadata?.trust, "untrusted_external");
  return result.value as ToolValue;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

describe("OpenAPI response headers", () => {
  it("created_resource_location_is_returned", async () => {
    const { fetch } = scriptedFetch(
      json(201, { id: 42 }, { Location: "/v1/items/42", "X-RateLimit-Remaining": "17", "X-Internal-Host": "node-7" }),
    );
    const value = await call(makeTools({}, { fetch }), "createItem");
    assert.deepEqual(value, { status: 201, headers: { location: "/v1/items/42", "x-ratelimit-remaining": "17" }, body: { id: 42 } });
  });

  it("every_standard_header_is_returned", async () => {
    const all = {
      location: "/a",
      etag: '"v1"',
      "retry-after": "5",
      ratelimit: '"default";r=50;t=30',
      "ratelimit-policy": '"default";q=100;w=60',
      "x-ratelimit-limit": "100",
      "x-ratelimit-remaining": "50",
      "x-ratelimit-reset": "30",
    };
    const { fetch } = scriptedFetch(json(200, {}, all));
    assert.deepEqual((await call(makeTools({}, { fetch }), "getItem")).headers, all);
  });

  it("no_known_header_leaves_the_field_out", async () => {
    const { fetch } = scriptedFetch(json(200, { ok: true }, { "x-internal": "1" }));
    assert.deepEqual(await call(makeTools({}, { fetch }), "getItem"), { status: 200, body: { ok: true } });
  });

  it("set_cookie_is_never_returned", async () => {
    const declared = {
      "200": { headers: { "Set-Cookie": {}, "X-Request-Id": {}, Authorization: {}, "WWW-Authenticate": {}, "X-Api-Key": {} } },
    };
    const { fetch } = scriptedFetch(
      json(
        200,
        {},
        {
          "set-cookie": "sid=cookie-secret",
          "x-request-id": "req-1",
          authorization: "Bearer echoed",
          "www-authenticate": "Bearer realm=x",
          "x-api-key": "issued-key",
        },
      ),
    );
    assert.deepEqual((await call(makeTools(declared, { fetch }), "getItem")).headers, { "x-request-id": "req-1" });
  });

  it("a_declared_auth_header_is_never_returned", async () => {
    // The API echoes its own key header, under a name no fixed list could know.
    const declared = { default: { headers: { "X-Acme-Pass": {}, "X-Request-Id": {} } } };
    const { fetch } = scriptedFetch(json(200, {}, { "x-acme-pass": "acme-secret", "x-request-id": "req-1" }));
    const tools = makeTools(declared, { fetch, credentials: () => ({ headers: { "X-ACME-Pass": "acme-secret" } }) });
    assert.deepEqual((await call(tools, "getItem")).headers, { "x-request-id": "req-1" });
  });

  it("a_header_named_like_a_credential_is_never_returned", async () => {
    // Freshly issued values: no redactor has seen them, so the name is all there is to go by.
    const issued = [
      "X-Subject-Token",
      "Access-Token",
      "Refresh-Token",
      "X-CSRFToken",
      "X-Vault-Token",
      "Private-Token",
      "X-Amzn-Remapped-Authorization",
      "Proxy-Authentication-Info",
      "Set-Cookie2",
      "X-Session-Id",
      "SessionId",
      "X-Client-Secret",
      "X_Auth_Token",
      "X-Auth",
      "X-ApiKey",
      "X-Access-Key-Id",
      "X-Goog-Iap-Jwt-Assertion",
      "X-New-Password",
      "X-Token2",
    ];
    const harmless = ["x-ratelimit-remaining-tokens", "x-oauth-scopes", "idempotency-key", "x-author", "x-request-id"];
    for (const name of [...issued, ...harmless]) {
      const { fetch } = scriptedFetch(json(201, {}, { [name]: "issued-value" }));
      const { headers } = await call(makeTools({ "201": { headers: { [name]: {} } } }, { fetch }), "createItem");
      assert.deepEqual(headers, issued.includes(name) ? undefined : { [name]: "issued-value" }, name);
    }
  });

  it("header_values_go_through_the_redactor", async () => {
    const { fetch } = scriptedFetch(json(201, {}, { location: "/items?token=super-secret-1" }));
    const value = await call(makeTools({}, { fetch, redactor: createSecretRedactor(["super-secret-1"]) }), "createItem");
    assert.doesNotMatch(JSON.stringify(value), /super-secret-1/);
    assert.match(value.headers?.location ?? "", /^\/items\?token=/);
  });

  it("an_overlong_header_is_left_out", async () => {
    const { fetch } = scriptedFetch(json(201, {}, { location: `/${"a".repeat(256)}`, etag: "b".repeat(256) }));
    assert.deepEqual((await call(makeTools({}, { fetch }), "createItem")).headers, { etag: "b".repeat(256) });
  });

  it("declared_header_behind_a_response_ref_is_returned", async () => {
    const extra: JsonObject = {
      components: {
        responses: {
          Alias: { $ref: "#/components/responses/Created" },
          Created: { description: "made", headers: { "X-Item-Version": { $ref: "https://elsewhere.example/h.json" } } },
        },
      },
    };
    const { fetch } = scriptedFetch(json(201, {}, { "x-item-version": "7" }));
    const value = await call(makeTools({ "201": { $ref: "#/components/responses/Alias" } }, { fetch }, extra), "createItem");
    assert.deepEqual(value.headers, { "x-item-version": "7" });
  });

  it("an_openapi_3_0_document_declares_headers_the_same_way", async () => {
    const { fetch } = scriptedFetch(json(200, {}, { "x-total-count": "12" }));
    const declared = { "2XX": { description: "ok", headers: { "X-Total-Count": { schema: { type: "integer" } } } } };
    assert.deepEqual((await call(makeTools(declared, { fetch }, { openapi: "3.0.3" }), "getItem")).headers, { "x-total-count": "12" });
  });

  it("a_bad_response_ref_does_not_fail_the_operation", async () => {
    const extra: JsonObject = { components: { responses: { Loop: { $ref: "#/components/responses/Loop" } } } };
    const declared = {
      "200": { $ref: "other.yaml#/R" },
      "201": { $ref: "#/components/responses/Missing" },
      "202": { $ref: "#/components/responses/Loop" },
      "203": { headers: ["X-List"] },
      "204": { headers: { "bad name": {}, "": {}, "X-Good": 7 } },
      default: 7,
    };
    const { fetch } = scriptedFetch(json(200, {}, { "x-good": "yes" }));
    assert.deepEqual((await call(makeTools(declared, { fetch }, extra), "getItem")).headers, { "x-good": "yes" });
    for (const responses of [[], "none", null, 3]) {
      assert.equal((await call(makeTools(responses, { fetch }), "getItem")).status, 200);
    }
  });

  it("at_most_16_declared_headers_are_returned", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `x-h${i}`);
    // Names that are returned anyway, or never, do not use up the 16.
    const declared = { "200": { headers: Object.fromEntries(["ETag", "Set-Cookie", ...names].map((name) => [name, {}])) } };
    const { fetch } = scriptedFetch(json(200, {}, { etag: "v", ...Object.fromEntries(names.map((name) => [name, "1"])) }));
    const headers = (await call(makeTools(declared, { fetch }), "getItem")).headers ?? {};
    assert.deepEqual(Object.keys(headers), ["etag", ...names.slice(0, 16)]);
  });

  it("the_secret_never_leaves_through_a_header_in_an_agent_run", async () => {
    const sentinel = "zq7-header-canary-51c0";
    const envName = "PRISM_TEST_OPENAPI_HEADER_SECRET";
    const dir = await mkdtemp(join(tmpdir(), "prism-openapi-headers-"));
    const g = globalThis as { fetch: typeof fetch };
    const originalFetch = g.fetch;
    let requests = 0;
    process.env[envName] = sentinel;
    try {
      const source = join(dir, "spec.json");
      const declared = { default: { headers: { "X-Acme-Pass": {}, "X-Echo": {}, "X-Long": {} } } };
      await writeFile(source, JSON.stringify(documentWith(declared)));
      g.fetch = (async () => {
        requests += 1;
        // `x-long` would be cut in the middle of the secret by a 256-character clip.
        const long = `${"p".repeat(246)}${sentinel}`;
        return json(200, {}, { "x-acme-pass": sentinel, "x-echo": `sent ${sentinel}`, "x-long": long, location: `/x?k=${sentinel}` })();
      }) as typeof fetch;
      const agent = await createAgent({
        model: { provider: "mock", model: "m" },
        packages: [
          mockProvider([[providerToolCall(toolCallContent("c1", "acme_getItem", {})), providerDone()], [providerDone()]], { id: "mock" }),
          toolsOpenapi({
            specs: [{ id: "acme", source, baseUrl: SERVER, headers: { "X-Acme-Pass": `env:${envName}` }, include: ["getItem"] }],
          }),
        ],
      });
      const events: AgentEvent[] = [];
      const subscription = (async () => {
        for await (const event of agent.subscribe()) events.push(event);
      })();
      try {
        const session = await agent.session({ id: "openapi-response-headers", create: true });
        await session.run("read the item");
        await session.close();
        const entries = JSON.stringify(await session.entries());
        assert.equal(requests, 1);
        assert.match(entries, /x-echo/);
        assert.doesNotMatch(entries, /x-acme-pass/);
        for (const text of [entries, JSON.stringify(events), JSON.stringify(agent.inspect())]) {
          assert.equal(text.includes(sentinel.slice(0, 10)), false);
        }
      } finally {
        await agent.dispose();
        await subscription;
      }
    } finally {
      g.fetch = originalFetch;
      delete process.env[envName];
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("OpenAPI 429 and Retry-After", () => {
  /** Advances a fake clock to just before `waitMs`, checks nothing was sent, then to it. */
  async function expectRetryAt(waitMs: number, tools: readonly ToolDefinition[], urls: readonly string[]): Promise<ToolValue> {
    jest.useFakeTimers();
    let pending: Promise<ToolValue>;
    try {
      pending = call(tools, "getItem");
      await flush();
      assert.equal(urls.length, 1);
      jest.advanceTimersByTime(waitMs - 1);
      await flush();
      assert.equal(urls.length, 1, "no request before the wait is over");
      jest.advanceTimersByTime(1);
      await flush();
      assert.equal(urls.length, 2);
    } finally {
      jest.useRealTimers();
    }
    return pending;
  }

  it("get_429_waits_retry_after_then_succeeds", async () => {
    const { fetch, urls } = scriptedFetch(json(429, {}, { "retry-after": "7" }), json(200, { ok: true }));
    const value = await expectRetryAt(7_000, makeTools({}, { fetch, limits: { maxRetries: 2 } }), urls);
    assert.deepEqual(value, { status: 200, body: { ok: true } });
  });

  it("a_429_without_a_hint_uses_the_backoff", async () => {
    const { fetch, urls } = scriptedFetch(json(429, {}), json(200, { ok: true }));
    assert.equal((await expectRetryAt(250, makeTools({}, { fetch, limits: { maxRetries: 1 } }), urls)).status, 200);
  });

  it("the_backoff_stays_under_the_longest_wait", async () => {
    const { fetch, urls } = scriptedFetch(json(429, {}), json(200, { ok: true }));
    const tools = makeTools({}, { fetch, limits: { maxRetries: 1, maxRetryAfterMs: 40 } });
    assert.equal((await expectRetryAt(40, tools, urls)).status, 200);
  });

  it("a_503_waits_retry_after", async () => {
    const { fetch, urls } = scriptedFetch(json(503, {}, { "retry-after": "3" }), json(200, { ok: true }));
    assert.equal((await expectRetryAt(3_000, makeTools({}, { fetch, limits: { maxRetries: 1 } }), urls)).status, 200);
  });

  it("long_retry_after_returns_the_429_to_the_model", async () => {
    const { fetch, urls } = scriptedFetch(json(429, { error: "slow down" }, { "retry-after": "31" }));
    const value = await call(makeTools({}, { fetch, limits: { maxRetries: 3 } }), "getItem");
    assert.deepEqual(value, { status: 429, headers: { "retry-after": "31" }, retryAfterMs: 31_000, body: { error: "slow down" } });
    assert.equal(urls.length, 1);
  });

  it("the_host_sets_the_longest_wait", async () => {
    const short = scriptedFetch(json(429, {}, { "retry-after": "2" }));
    assert.equal(
      (await call(makeTools({}, { fetch: short.fetch, limits: { maxRetries: 1, maxRetryAfterMs: 1_999 } }), "getItem")).status,
      429,
    );
    assert.equal(short.urls.length, 1);
    // A timer cannot hold this wait (it would fire at once), so it counts as too long under any cap.
    const huge = scriptedFetch(json(429, {}, { "retry-after": "2147484" }));
    const limits = { maxRetries: 1, maxRetryAfterMs: Number.MAX_SAFE_INTEGER };
    assert.equal((await call(makeTools({}, { fetch: huge.fetch, limits }), "getItem")).status, 429);
    assert.equal(huge.urls.length, 1);
  });

  it("a_returned_429_carries_retry_after_ms_with_retries_off", async () => {
    const { fetch, urls } = scriptedFetch(json(429, {}, { "retry-after": new Date(Date.now() + 60_000).toUTCString() }));
    const { retryAfterMs } = await call(makeTools({}, { fetch }), "getItem");
    assert.ok(retryAfterMs !== undefined && retryAfterMs > 50_000 && retryAfterMs <= 60_000, String(retryAfterMs));
    assert.equal(urls.length, 1);
  });

  it("waits_at_most_max_retries_times", async () => {
    const { fetch, urls } = scriptedFetch(json(429, {}, { "retry-after": "0" }));
    assert.equal((await call(makeTools({}, { fetch, limits: { maxRetries: 2 } }), "getItem")).status, 429);
    assert.equal(urls.length, 3);
  });

  it("post_429_without_idempotency_header_is_not_retried", async () => {
    const plain = scriptedFetch(json(429, {}, { "retry-after": "0" }));
    const value = await call(
      makeTools({}, { fetch: plain.fetch, limits: { maxRetries: 2 } }),
      "createItem",
      context({ idempotencyKey: "k" }),
    );
    assert.equal(value.status, 429);
    assert.equal(plain.urls.length, 1);

    const keyed = scriptedFetch(json(429, {}, { "retry-after": "0" }), json(201, {}));
    const tools = makeTools({}, { fetch: keyed.fetch, limits: { maxRetries: 2 }, idempotencyKeyHeader: true });
    assert.equal((await call(tools, "createItem", context({ idempotencyKey: "k" }))).status, 201);
    assert.equal(keyed.urls.length, 2);
  });

  it("retry_after_wait_is_abortable", async () => {
    const controller = new AbortController();
    const { fetch, urls } = scriptedFetch(json(429, {}, { "retry-after": "20" }));
    const pending = call(makeTools({}, { fetch, limits: { maxRetries: 1 } }), "getItem", context({ signal: controller.signal }));
    setTimeout(() => controller.abort(new Error("stopped by the host")), 10);
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(urls.length, 1);
  });

  it("paginated_429_is_returned", async () => {
    const pagination = { pageParam: "page", nextPath: "next" };
    const first = scriptedFetch(json(429, { error: "slow" }, { "retry-after": "60" }));
    assert.deepEqual(await call(makeTools({}, { fetch: first.fetch, pagination }), "getItem"), {
      status: 429,
      headers: { "retry-after": "60" },
      retryAfterMs: 60_000,
      body: { error: "slow" },
    });

    const second = scriptedFetch(json(200, { items: [1, 2], next: "p2" }), json(429, { error: "slow" }, { "retry-after": "60" }));
    assert.deepEqual(await call(makeTools({}, { fetch: second.fetch, pagination }), "getItem"), {
      status: 429,
      headers: { "retry-after": "60" },
      retryAfterMs: 60_000,
      body: { error: "slow" },
      pageCount: 1,
      items: [1, 2],
    });
  });

  it("paginated_result_carries_the_last_page_headers", async () => {
    const { fetch } = scriptedFetch(
      json(200, { items: [1], next: "p2" }, { "x-ratelimit-remaining": "9" }),
      json(200, { items: [2] }, { "x-ratelimit-remaining": "8" }),
    );
    assert.deepEqual(await call(makeTools({}, { fetch, pagination: { pageParam: "page", nextPath: "next" } }), "getItem"), {
      status: 200,
      headers: { "x-ratelimit-remaining": "8" },
      pageCount: 2,
      items: [1, 2],
    });
  });

  it("max_retry_after_is_a_package_limit", () => {
    const { limits } = toolsOpenapiConfigSchema.properties as Record<string, { properties?: Record<string, unknown> }>;
    assert.deepEqual(limits?.properties?.maxRetryAfterMs, { type: "number", minimum: 1 });
    assert.throws(() => makeTools({}, { limits: { maxRetryAfterMs: 0 } }), OpenApiToolError);
  });
});
