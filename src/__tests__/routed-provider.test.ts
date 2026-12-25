import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { ProviderEvent, ProviderRequest } from "../contracts.js";
import { createBuiltinProvider } from "../models/builtin.js";
import { assertNoSecretLeak, assertProviderOwnedHeadersWin } from "../provider-kit/conformance.js";
import { assembleProviderHeaders } from "../provider-kit/provider-headers.js";
import { ProviderRequirementError } from "../provider-kit/provider-request-policy.js";
import { createRoutedProvider } from "../provider-kit/routed-provider.js";

function sse(lines: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(`data: ${line}\n\n`));
      controller.close();
    },
  });
}

const STOP = JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] });

describe("routed-provider", () => {
  it("routed_provider_x_api_key_auth_sends_no_authorization_header", async () => {
    let captured: Headers | undefined;
    const provider = createRoutedProvider({
      id: "x-api-key-test",
      baseUrl: "https://api.test.example/v1",
      apiKey: async () => "test-key-xyz",
      fetch: (async (_url, init) => {
        captured = new Headers(init?.headers);
        return new Response(sse([STOP, "[DONE]"]), { status: 200 });
      }) as typeof fetch,
      routes: { anthropic: { format: "anthropic-messages", path: "/messages", auth: "x-api-key" } },
    });
    for await (const _ of provider.generate({
      model: { provider: "x-api-key-test", model: "m" },
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      options: { headers: { authorization: "Bearer hijack", "anthropic-version": "1999-01-01" } },
    })) {
      // drain
    }
    assert.equal(captured?.get("x-api-key"), "test-key-xyz");
    assert.equal(captured?.get("anthropic-version"), "2023-06-01");
    assert.equal(captured?.get("authorization"), null);
  });

  it("routed_provider_unknown_route_fails_closed", async () => {
    const provider = createRoutedProvider({
      id: "test-routed",
      baseUrl: "https://api.test.example/v1",
      routes: {
        openai: { format: "openai-chat", path: "/chat/completions", auth: "bearer" },
      },
    });

    const request: ProviderRequest = {
      model: { provider: "test-routed", model: "model-a", compat: { route: "nonexistent" } },
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    };

    await assert.rejects(
      async () => {
        for await (const _ of provider.generate(request)) {
          // drain
        }
      },
      (err: unknown) => {
        assert.ok(err instanceof ProviderRequirementError);
        assert.equal(err.requirement, "route");
        assert.match(err.message, /Unknown route 'nonexistent'/);
        return true;
      },
    );
  });

  it("routed_provider_requires_session_before_fetch", async () => {
    let fetchCalled = false;
    const provider = createRoutedProvider({
      id: "session-required",
      baseUrl: "https://api.test.example/v1",
      fetch: (async () => {
        fetchCalled = true;
        return new Response(sse([STOP, "[DONE]"]), { status: 200 });
      }) as typeof fetch,
      require: { sessionId: true },
      routes: {
        openai: { format: "openai-chat", path: "/chat/completions", auth: "bearer" },
      },
    });

    const requestWithoutSession: ProviderRequest = {
      model: { provider: "session-required", model: "model-a" },
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    };

    await assert.rejects(
      async () => {
        for await (const _ of provider.generate(requestWithoutSession)) {
          // drain
        }
      },
      (err: unknown) => {
        assert.ok(err instanceof ProviderRequirementError);
        assert.equal(err.requirement, "sessionId");
        assert.match(err.message, /requires session correlation/);
        return true;
      },
    );

    assert.equal(fetchCalled, false, "fetch must not be called when sessionId requirement fails");

    const requestWithSession: ProviderRequest = {
      ...requestWithoutSession,
      options: { sessionId: "sess-1234" },
    };

    const events: ProviderEvent[] = [];
    for await (const event of provider.generate(requestWithSession)) {
      events.push(event);
    }
    assert.equal(fetchCalled, true);
    assert.ok(events.some((e) => e.type === "done"));
  });

  it("routed_provider_owned_headers_win", async () => {
    let capturedHeaders = new Headers();
    const provider = createRoutedProvider({
      id: "headers-test",
      baseUrl: "https://api.test.example/v1",
      apiKey: async () => "secret-key-12345",
      fetch: (async (_url, init) => {
        capturedHeaders = new Headers(init?.headers);
        return new Response(sse([STOP, "[DONE]"]), { status: 200 });
      }) as typeof fetch,
      routes: {
        openai: { format: "openai-chat", path: "/chat/completions", auth: "bearer" },
      },
    });

    const callerHeaders = {
      authorization: "Bearer attacker-injected-token",
      "content-type": "text/plain",
      "x-caller-header": "retained-value",
    };

    for await (const _ of provider.generate({
      model: { provider: "headers-test", model: "demo" },
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      options: { headers: callerHeaders },
    })) {
      // drain
    }

    assertProviderOwnedHeadersWin(capturedHeaders, {
      owned: {
        authorization: "Bearer secret-key-12345",
        "content-type": "application/json",
      },
      caller: callerHeaders,
    });
  });

  it("routed_provider_resolves_key_once", async () => {
    let resolveCount = 0;
    let fetchCount = 0;

    const provider = createRoutedProvider({
      id: "key-counter",
      baseUrl: "https://api.test.example/v1",
      resolveApiKey: async () => {
        resolveCount += 1;
        return "resolved-token-999";
      },
      fetch: (async () => {
        fetchCount += 1;
        return new Response(sse([JSON.stringify({ choices: [{ delta: { content: "ok" } }] }), STOP, "[DONE]"]), {
          status: 200,
        });
      }) as typeof fetch,
      routes: {
        openai: { format: "openai-chat", path: "/chat/completions", auth: "bearer" },
      },
    });

    const events: ProviderEvent[] = [];
    for await (const event of provider.generate({
      model: { provider: "key-counter", model: "m" },
      messages: [{ role: "user", content: [{ type: "text", text: "run" }] }],
    })) {
      events.push(event);
    }

    assert.equal(resolveCount, 1, "resolveApiKey must be called exactly once per request");
    assert.equal(fetchCount, 1, "fetch must be called once per request");
    assert.ok(events.some((e) => e.type === "content_delta"));
    assert.ok(events.some((e) => e.type === "done"));
  });

  it("routed_provider_redacts_error_body", async () => {
    const SECRET = "sk-super-secret-token-to-hide";
    const provider = createRoutedProvider({
      id: "redact-test",
      baseUrl: "https://api.test.example/v1",
      apiKey: async () => SECRET,
      fetch: (async () => {
        return new Response(`Error: Invalid key ${SECRET} supplied in authorization header`, { status: 401 });
      }) as typeof fetch,
      routes: {
        openai: { format: "openai-chat", path: "/chat/completions", auth: "bearer" },
      },
    });

    const events: ProviderEvent[] = [];
    for await (const event of provider.generate({
      model: { provider: "redact-test", model: "demo" },
      messages: [{ role: "user", content: [{ type: "text", text: "trigger" }] }],
    })) {
      events.push(event);
    }

    assertNoSecretLeak(events, [SECRET]);
    const errorEvent = events.find((e) => e.type === "error");
    assert.ok(errorEvent && errorEvent.type === "error");
    assert.ok(errorEvent.error.message.includes("[REDACTED]"));
    assert.equal(errorEvent.error.message.includes(SECRET), false);
  });

  it("builtin_provider_on_routed_builder_unchanged", async () => {
    let capturedUrl = "";
    let capturedHeaders = new Headers();

    const builtin = createBuiltinProvider({
      resolveCredential: (ref) => (ref === "env:MY_KEY" ? { type: "api_key", value: "key-abc" } : undefined),
      fetch: (async (url, init) => {
        capturedUrl = String(url);
        capturedHeaders = new Headers(init?.headers);
        return new Response(sse([JSON.stringify({ choices: [{ delta: { content: "Builtin reply" } }] }), STOP, "[DONE]"]), { status: 200 });
      }) as typeof fetch,
    });

    const events: ProviderEvent[] = [];
    for await (const event of builtin.generate({
      model: {
        provider: "openai-compatible",
        model: "gpt-4o",
        baseUrl: "https://endpoint.local/v1",
        credential: "env:MY_KEY",
      },
      messages: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    })) {
      events.push(event);
    }

    assert.equal(capturedUrl, "https://endpoint.local/v1/chat/completions");
    assert.equal(capturedHeaders.get("authorization"), "Bearer key-abc");
    assert.deepEqual(events, [
      { type: "content_delta", content: { type: "text", text: "Builtin reply" } },
      { type: "done", usage: undefined, stopReason: "end_turn" },
    ]);
  });

  it("affinity_header_is_sanitized_cache_key", async () => {
    let capturedHeaders = new Headers();
    const provider = createRoutedProvider({
      id: "affinity-test",
      baseUrl: "https://api.test.example/v1",
      apiKey: async () => "test-key-xyz",
      fetch: (async (_url, init) => {
        capturedHeaders = new Headers(init?.headers);
        return new Response(sse([STOP, "[DONE]"]), { status: 200 });
      }) as typeof fetch,
      routes: {
        openai: {
          format: "openai-chat",
          path: "/chat/completions",
          auth: "bearer",
          affinity: (req): Record<string, string> => {
            const key = req.options?.cacheKey ?? req.options?.sessionId;
            const sanitized =
              key
                ?.replace(/[^A-Za-z0-9_.:-]+/g, "-")
                .replace(/^-+|-+$/g, "")
                .slice(0, 128) || undefined;
            return sanitized ? { "x-opencode-session": sanitized } : {};
          },
        },
        anthropic: {
          format: "anthropic-messages",
          path: "/messages",
          auth: "x-api-key+bearer",
          affinity: (req): Record<string, string> => {
            const key = req.options?.cacheKey ?? req.options?.sessionId;
            const sanitized =
              key
                ?.replace(/[^A-Za-z0-9_.:-]+/g, "-")
                .replace(/^-+|-+$/g, "")
                .slice(0, 128) || undefined;
            return sanitized ? { "x-affinity-id": sanitized } : {};
          },
        },
      },
    });

    // 1. OpenAI route with unsanitized sessionId and caller header spoof attempt
    for await (const _ of provider.generate({
      model: { provider: "affinity-test", model: "model-1", compat: { route: "openai" } },
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      options: {
        sessionId: "session/dirty#with$forbidden!chars?",
        headers: { "x-opencode-session": "spoofed-session" },
      },
    })) {
      // drain
    }

    assert.equal(capturedHeaders.get("x-opencode-session"), "session-dirty-with-forbidden-chars");
    assert.equal(capturedHeaders.get("x-opencode-session")?.includes("$"), false);
    assert.equal(capturedHeaders.get("x-opencode-session")?.includes("#"), false);
    assert.equal(capturedHeaders.get("x-opencode-session")?.includes("!"), false);

    // 2. Anthropic route
    for await (const _ of provider.generate({
      model: { provider: "affinity-test", model: "model-2", compat: { route: "anthropic" } },
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      options: {
        sessionId: "anthropic/route#session!42",
      },
    })) {
      // drain
    }

    assert.equal(capturedHeaders.get("x-affinity-id"), "anthropic-route-session-42");
  });
});

describe("routed-provider credential abort (plan 257 Task 4)", () => {
  const okFetch = (counter: { n: number }) =>
    (async () => {
      counter.n += 1;
      return new Response(sse([JSON.stringify({ choices: [{ delta: { content: "ok" } }] }), STOP, "[DONE]"]), { status: 200 });
    }) as unknown as typeof fetch;
  const request = (signal?: AbortSignal): ProviderRequest => ({
    model: { provider: "p", model: "m" },
    messages: [{ role: "user", content: [{ type: "text", text: "run" }] }],
    ...(signal ? { signal } : {}),
  });
  const collect = async (iterable: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> => {
    const events: ProviderEvent[] = [];
    for await (const event of iterable) events.push(event);
    return events;
  };
  const routes = { openai: { format: "openai-chat", path: "/chat/completions", auth: "bearer" } } as const;

  it("stalled_key_resolution_is_aborted_by_the_run_signal", async () => {
    const fetched = { n: 0 };
    const provider = createRoutedProvider({
      id: "p",
      baseUrl: "https://api.test.example/v1",
      resolveApiKey: () => new Promise<string>(() => {}),
      fetch: okFetch(fetched),
      routes,
    });
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(new Error("run aborted by host")), 10);
    const events = await collect(provider.generate(request(controller.signal)));
    assert.ok(Date.now() - started < 60, "abort must end the stalled key read at once");
    const error = events.find((event) => event.type === "error");
    assert.ok(error && error.type === "error");
    assert.match(error.error.message, /run aborted by host/);
    assert.equal(fetched.n, 0);
  });

  it("stalled_secret_source_is_aborted_by_the_run_signal", async () => {
    const provider = createRoutedProvider({
      id: "p",
      baseUrl: "https://api.test.example/v1",
      apiKey: () => new Promise<string | undefined>(() => {}),
      fetch: okFetch({ n: 0 }),
      routes,
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("stop")), 10);
    const events = await collect(provider.generate(request(controller.signal)));
    const error = events.find((event) => event.type === "error");
    assert.ok(error && error.type === "error");
    assert.match(error.error.message, /stop/);
  });

  it("shared_resolution_keeps_running_for_other_turns", async () => {
    let release!: (value: string) => void;
    const shared = new Promise<string>((resolve) => {
      release = resolve;
    });
    const fetched = { n: 0 };
    const provider = createRoutedProvider({
      id: "p",
      baseUrl: "https://api.test.example/v1",
      resolveApiKey: () => shared,
      fetch: okFetch(fetched),
      routes,
    });
    const aborted = new AbortController();
    const first = collect(provider.generate(request(aborted.signal)));
    const second = collect(provider.generate(request(new AbortController().signal)));
    aborted.abort(new Error("first turn aborted"));
    const firstEvents = await first;
    assert.ok(firstEvents.some((event) => event.type === "error"));
    release("shared-key");
    const secondEvents = await second;
    assert.ok(
      secondEvents.some((event) => event.type === "done"),
      "the other turn still gets the shared key",
    );
    assert.equal(fetched.n, 1);
  });

  it("abort_is_not_classified_as_credential_error", async () => {
    const provider = createRoutedProvider({
      id: "p",
      baseUrl: "https://api.test.example/v1",
      resolveApiKey: () => new Promise<string>(() => {}),
      fetch: okFetch({ n: 0 }),
      routes,
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 5);
    const events = await collect(provider.generate(request(controller.signal)));
    const error = events.find((event) => event.type === "error");
    assert.ok(error && error.type === "error");
    assert.equal(error.error.name, "AbortError");
    assert.notEqual(error.error.failureClass, "auth");
  });

  it("resolve_extra_headers_is_aborted", async () => {
    const fetched = { n: 0 };
    const provider = createRoutedProvider({
      id: "p",
      baseUrl: "https://api.test.example/v1",
      resolveApiKey: async () => "k",
      resolveExtraHeaders: () => new Promise<Record<string, string>>(() => {}),
      fetch: okFetch(fetched),
      routes,
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("headers aborted")), 10);
    const events = await collect(provider.generate(request(controller.signal)));
    const error = events.find((event) => event.type === "error");
    assert.ok(error && error.type === "error");
    assert.match(error.error.message, /headers aborted/);
    assert.equal(fetched.n, 0);
  });
});

describe("routed-provider header precedence (plan 257 Task 16)", () => {
  const demoRequest = (headers: Record<string, string>): ProviderRequest => ({
    model: { provider: "p", model: "demo" },
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    options: { headers },
  });

  it("route_header_can_own_anthropic_version", async () => {
    let captured = new Headers();
    const provider = createRoutedProvider({
      id: "p",
      baseUrl: "https://api.test.example/v1",
      apiKey: async () => "secret-key-12345",
      fetch: (async (_url, init) => {
        captured = new Headers(init?.headers);
        return new Response(sse([STOP, "[DONE]"]), { status: 200 });
      }) as typeof fetch,
      routes: {
        // A bearer route: with `x-api-key` auth the provider's own `anthropic-version` wins last.
        messages: {
          format: "openai-chat",
          path: "/chat/completions",
          auth: "bearer",
          headers: () => ({ "Anthropic-Version": "2024-10-22" }),
        },
      },
    });
    for await (const _ of provider.generate(demoRequest({ "anthropic-version": "1999-01-01" }))) {
      // drain
    }
    assert.equal(captured.get("anthropic-version"), "2024-10-22");
    assert.equal(captured.get("authorization"), "Bearer secret-key-12345");
  });

  it("caller_header_cannot_shadow_auth", () => {
    const route = { format: "openai-chat", path: "/chat/completions", auth: "x-api-key+bearer" } as const;
    const headers = assembleProviderHeaders(
      demoRequest({
        Authorization: "Bearer attacker",
        "X-API-KEY": "attacker",
        "Api-Key": "attacker",
        "Anthropic-Version": "1999-01-01",
        "Content-Type": "text/plain",
        "x-caller": "kept",
      }),
      route,
      {},
      "secret-key-12345",
    );
    assert.deepEqual(headers, {
      "x-caller": "kept",
      "content-type": "application/json",
      authorization: "Bearer secret-key-12345",
      "x-api-key": "secret-key-12345",
      "anthropic-version": "2023-06-01",
    });
    // With no key the provider sets no auth header, and a caller still cannot set one.
    const keyless = assembleProviderHeaders(demoRequest({ authorization: "Bearer attacker" }), route, {}, undefined);
    assert.deepEqual(keyless, { "content-type": "application/json" });
  });

  it("header_layers_apply_in_order", () => {
    const headers = assembleProviderHeaders(
      demoRequest({ "x-layer": "caller", "x-caller": "kept" }),
      {
        format: "openai-chat",
        path: "/c",
        auth: "bearer",
        headers: () => ({ "X-Layer": "route" }),
        affinity: () => ({ "x-affinity": "a" }),
      },
      { extraHeaders: () => ({ "x-layer": "extra", "x-extra": "e" }) },
      "k",
      { "x-layer": "resolved", "x-resolved": "r" },
    );
    assert.deepEqual(headers, {
      "x-caller": "kept",
      "x-extra": "e",
      "x-resolved": "r",
      "X-Layer": "route",
      "x-affinity": "a",
      "content-type": "application/json",
      authorization: "Bearer k",
    });
  });

  it("count_tokens_makes_the_checks_generate_makes_and_no_response_callback", async () => {
    const urls: string[] = [];
    let responses = 0;
    const provider = createRoutedProvider({
      id: "counted",
      baseUrl: "https://api.test.example/v1/",
      apiKey: async () => "secret-key-12345",
      require: { sessionId: true },
      onResponse: () => {
        responses += 1;
        return undefined;
      },
      fetch: (async (url: string) => {
        urls.push(url);
        return Response.json({ total: 7 });
      }) as unknown as typeof fetch,
      routes: {
        chat: {
          format: "openai-chat",
          path: "/c",
          countTokens: {
            path: "/count",
            body: ({ messages }) => ({ messages: messages! }),
            tokens: (body) => (body as { total: number }).total,
          },
        },
        plain: { format: "openai-chat", path: "/p" },
      },
    });
    const request = (route?: string): ProviderRequest => ({
      model: { provider: "counted", model: "m", ...(route ? { compat: { route } } : {}) },
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    });
    const options = { sessionId: "s" };
    await assert.rejects(provider.countTokens!(request()), ProviderRequirementError, "no session id");
    await assert.rejects(provider.countTokens!({ ...request("plain"), options }), /'plain'.*no token count endpoint/);
    const aborted = AbortSignal.abort(new Error("stop"));
    await assert.rejects(provider.countTokens!({ ...request(), options, signal: aborted }), /stop/);
    assert.deepEqual(urls, []);
    assert.deepEqual(await provider.countTokens!({ ...request(), options }), { inputTokens: 7 });
    assert.deepEqual(urls, ["https://api.test.example/v1/count"]);
    assert.equal(responses, 0);
  });
});
