import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type CreateOpenAIHandlerOptions, createOpenAIHandler } from "../index.js";
import { chat, errorOf, fixture, handlerFor } from "./fixtures.js";

describe("access", () => {
  it("import_is_inert", async () => {
    const real = globalThis.setTimeout;
    let timers = 0;
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      timers += 1;
      return real(...args);
    }) as typeof setTimeout;
    try {
      assert.equal(typeof (await import(`../index.ts?inert=${Date.now()}`)).createOpenAIHandler, "function");
    } finally {
      globalThis.setTimeout = real;
    }
    assert.equal(timers, 0);
  });

  it("construction_without_authorize_throws", async () => {
    const { agent } = await fixture();
    for (const options of [undefined, {}]) {
      assert.throws(() => createOpenAIHandler(agent, options as unknown as CreateOpenAIHandlerOptions), {
        name: "OpenAIHostConfigError",
        code: "ERR_PRISM_OPENAI_AUTHORIZE_REQUIRED",
      });
    }
    assert.throws(() => handlerFor(agent, { limits: { maxConcurrentRuns: 0 } }), { code: "ERR_PRISM_OPENAI_CONFIG" });
  });

  it("unauthorized_request_gets_401", async () => {
    const { agent, requests } = await fixture();
    const handler = handlerFor(agent);
    const denied = await handler(chat({}, { headers: { authorization: "Bearer wrong" } }));
    assert.equal(denied.headers.get("www-authenticate"), "Bearer");
    const error = await errorOf(denied);
    assert.deepEqual([error.status, error.type, error.code], [401, "authentication_error", "invalid_api_key"]);
    assert.equal((await handler(new Request("http://localhost/v1/models"))).status, 401);
    const throwing = handlerFor(agent, {
      authorize: () => {
        throw new Error("key table offline");
      },
    });
    const text = await (await throwing(chat())).text();
    assert.ok(!text.includes("offline"));
    assert.equal(requests.length, 0);
  });

  it("the_callers_principal_reaches_the_run", async () => {
    const seen: unknown[] = [];
    const { agent } = await fixture();
    const handler = handlerFor(agent, {
      authorize: () => {
        seen.push("called");
        return { principal: { kind: "service", id: "ci" }, ownership: { tenantId: "acme" } };
      },
      keepSessions: true,
    });
    assert.equal((await handler(chat())).status, 200);
    assert.deepEqual(seen, ["called"]);
    const [session] = (await agent.sessions.list({ tenantId: "acme" })).items;
    assert.ok(session);
    assert.equal((await agent.sessions.list({ tenantId: "other" })).items.length, 0);
  });

  it("only_loopback_hosts_are_served_by_default", async () => {
    const { agent } = await fixture();
    const get = (host: string, origin?: string) =>
      new Request("http://localhost/v1/models", { headers: { host, authorization: "Bearer key-alice", ...(origin ? { origin } : {}) } });
    const local = handlerFor(agent);
    assert.equal((await local(get("127.0.0.1:9000"))).status, 200);
    assert.equal((await errorOf(await local(get("evil.example")))).code, "forbidden_host");
    const named = handlerFor(agent, { allowedHosts: ["ai.example.test"], allowedOrigins: ["https://app.example.test"] });
    assert.equal((await named(get("ai.example.test"))).status, 200);
    assert.equal((await named(get("ai.example.test", "https://app.example.test"))).status, 200);
    assert.equal((await errorOf(await named(get("127.0.0.1:9000")))).code, "forbidden_host");
    assert.equal((await errorOf(await named(get("ai.example.test", "https://evil.example")))).code, "forbidden_origin");
  });

  it("wrong_paths_methods_and_bodies_are_refused", async () => {
    const { agent, requests } = await fixture();
    const handler = handlerFor(agent, { limits: { maxRequestBytes: 200 } });
    const send = async (path: string, init: RequestInit) => {
      const headers = { "content-type": "application/json", authorization: "Bearer key-alice", ...(init.headers as object) };
      return (await handler(new Request(`http://localhost${path}`, { ...init, headers }))).status;
    };
    const path = "/v1/chat/completions";
    assert.equal(await send("/v1/embeddings", { method: "POST", body: "{}" }), 404);
    assert.equal(await send(path, { method: "GET" }), 405);
    assert.equal(await send(path, { method: "POST", body: "{}", headers: { "content-type": "text/plain" } }), 415);
    assert.equal(await send(path, { method: "POST", body: "{" }), 400);
    assert.equal(await send(path, { method: "POST", body: "[]" }), 400);
    assert.equal(await send(path, { method: "POST", body: JSON.stringify({ user: "x".repeat(300) }) }), 413);
    assert.equal(requests.length, 0);
  });

  it("internal_error_text_is_not_sent", async () => {
    const { agent, logged } = await fixture(() => {
      throw new Error("connect ECONNREFUSED 10.0.0.7:443");
    });
    const response = await handlerFor(agent)(chat());
    assert.equal(response.headers.get("x-should-retry"), "false");
    const id = response.headers.get("x-request-id");
    const error = await errorOf(response);
    assert.deepEqual([error.status, error.type, error.message], [500, "server_error", "Internal error"]);
    assert.equal(error.correlation_id, id);
    assert.ok(JSON.stringify(logged).includes("ECONNREFUSED") && JSON.stringify(logged).includes(id ?? "?"));
  });
});
