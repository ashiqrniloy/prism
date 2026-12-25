import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { askEveryTool, createMemorySessionStore, type JsonObject, providerDone, providerTextDelta, toolCallContent } from "@arnilo/prism";
import { createHostLifecycle } from "@arnilo/prism-hosts/kit";
import { chat, errorOf, fixture, framesOf, handlerFor, say, USAGE, user } from "./fixtures.js";

const PIXEL = "iVBORw0KGgo=";

function tool(name: string, runs: unknown[]) {
  return {
    name,
    parameters: { type: "object" },
    execute: (args: JsonObject, context: { toolCallId: string }) => {
      runs.push(args);
      return { toolCallId: context.toolCallId, name, value: "ok" };
    },
  };
}

describe("chat completions", () => {
  it("chat_completion_returns_the_agent_answer", async () => {
    const { agent, requests } = await fixture(() => say("Paris."));
    const response = await handlerFor(agent)(chat({ messages: [user("Capital of France?")] }));
    assert.equal(response.status, 200);
    const body = (await response.json()) as any;
    assert.equal(body.object, "chat.completion");
    assert.equal(body.model, "prism");
    assert.match(body.id, /^chatcmpl-/);
    assert.deepEqual(body.choices[0].message, { role: "assistant", content: "Paris.", refusal: null });
    assert.equal(body.choices[0].finish_reason, "stop");
    assert.deepEqual(body.usage, {
      prompt_tokens: USAGE.inputTokens,
      completion_tokens: USAGE.outputTokens,
      total_tokens: USAGE.totalTokens,
      prompt_tokens_details: { cached_tokens: USAGE.cacheReadTokens },
    });
    assert.equal(requests.length, 1);
  });

  it("the_agents_tools_run_on_the_server_and_are_not_shown", async () => {
    const runs: unknown[] = [];
    const { agent } = await fixture(
      async function* (_request, turn) {
        if (turn > 1) return yield* say("Done.");
        yield providerTextDelta("Looking.");
        yield { type: "tool_call" as const, call: toolCallContent("call-1", "lookup", { q: "x" }) };
        yield providerDone(USAGE, "tool_calls");
      },
      { tools: { add: [tool("lookup", runs)] } },
    );
    const handler = handlerFor(agent);
    const text = await (await handler(chat())).text();
    assert.equal(runs.length, 1);
    assert.equal(JSON.parse(text).choices[0].message.content, "Done.");
    assert.equal(JSON.parse(text).usage.prompt_tokens, 20);
    assert.ok(!text.includes("lookup"));
  });

  it("a_client_token_limit_ends_the_run_with_length", async () => {
    const { agent } = await fixture(() => say("A long answer."));
    const body = (await (await handlerFor(agent)(chat({ max_tokens: 2 }))).json()) as any;
    assert.equal(body.choices[0].finish_reason, "length");
    assert.equal(body.choices[0].message.content, "A long answer.");
    assert.deepEqual(body.usage, { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 });
  });

  it("the_providers_own_stop_reason_is_reported", async () => {
    for (const [stop, finish] of [
      ["max_output_tokens", "length"],
      ["content_filter", "content_filter"],
      ["refusal", "content_filter"],
    ] as const) {
      const { agent } = await fixture(async function* () {
        yield providerTextDelta("Cut");
        yield providerDone(USAGE, stop);
      });
      const body = (await (await handlerFor(agent)(chat())).json()) as any;
      assert.equal(body.choices[0].finish_reason, finish);
    }
  });

  it("a_client_cannot_raise_the_agents_own_limit", async () => {
    const { agent } = await fixture(() => say("Long."), { limits: { maxOutputTokens: 2 } });
    const body = (await (await handlerFor(agent)(chat({ max_completion_tokens: 1_000 }))).json()) as any;
    assert.equal(body.choices[0].finish_reason, "length");
  });

  it("json_schema_returns_the_validated_json_only", async () => {
    const { agent } = await fixture((_request, turn) => say(turn % 2 === 1 ? "not json" : '```json\n{"city":"Paris"}\n```'));
    const response_format = {
      type: "json_schema",
      json_schema: { name: "place", schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } },
    };
    const handler = handlerFor(agent);
    const body = (await (await handler(chat({ response_format }))).json()) as any;
    assert.equal(body.choices[0].message.content, '{"city":"Paris"}');
    const frames = await framesOf(await handler(chat({ response_format, stream: true })));
    assert.equal(frames.flatMap((frame) => frame.choices?.[0]?.delta.content ?? []).join(""), '{"city":"Paris"}');
  });

  it("an_answer_that_never_matches_the_schema_is_an_error", async () => {
    const { agent } = await fixture(() => say("not json"));
    const response_format = { type: "json_schema", json_schema: { name: "place", schema: { type: "object" } } };
    const response = await handlerFor(agent)(chat({ response_format }));
    assert.equal(response.headers.get("x-should-retry"), "false");
    const error = await errorOf(response);
    assert.equal(error.status, 502);
    assert.equal(error.code, "invalid_output");
  });

  it("inline_images_reach_the_model_and_remote_ones_are_refused", async () => {
    const { agent, requests } = await fixture();
    const handler = handlerFor(agent);
    const image = (url: string) =>
      chat({
        messages: [
          user([
            { type: "text", text: "What?" },
            { type: "image_url", image_url: { url } },
          ]),
        ],
      });
    assert.equal((await handler(image(`data:image/png;base64,${PIXEL}`))).status, 200);
    const block = requests[0]?.messages.at(-1)?.content.find((entry) => entry.type === "image");
    assert.equal(block?.type === "image" && block.data, PIXEL);
    for (const url of ["https://example.test/a.png", "data:image/svg+xml;base64,AAAA", "data:image/png;base64,<>", "file:///etc/passwd"]) {
      assert.equal((await errorOf(await handler(image(url)))).status, 400, url);
    }
    assert.equal(requests.length, 1);
  });

  it("an_image_is_refused_for_a_model_that_takes_text_only", async () => {
    const { agent } = await fixture(undefined, { model: { provider: "mock", model: "mock" } });
    const error = await errorOf(
      await handlerFor(agent)(chat({ messages: [user([{ type: "image_url", image_url: { url: `data:image/png;base64,${PIXEL}` } }])] })),
    );
    assert.equal(error.status, 400);
  });

  it("models_lists_the_hosts_ids_and_routes_to_their_model", async () => {
    const { agent, requests } = await fixture();
    const handler = handlerFor(agent, { models: { fast: "mock/small", smart: "mock/large" } });
    const list = await handler(new Request("http://localhost/v1/models", { headers: { authorization: "Bearer key-alice" } }));
    assert.deepEqual(
      ((await list.json()) as any).data.map((model: any) => [model.id, model.object, model.owned_by]),
      [
        ["fast", "model", "prism"],
        ["smart", "model", "prism"],
      ],
    );
    assert.equal(((await (await handler(chat({ model: "smart" }))).json()) as any).model, "smart");
    assert.equal(requests[0]?.model.model, "large");
    for (const model of ["prism", "mock/large", "__proto__"]) {
      const error = await errorOf(await handler(chat({ model })));
      assert.deepEqual([error.status, error.code], [404, "model_not_found"]);
    }
    assert.throws(() => handlerFor(agent, { models: { broken: "nobody/x" } }), { code: "ERR_PRISM_OPENAI_CONFIG" });
  });

  it("sampling_params_are_passed_only_when_the_host_allows", async () => {
    const { agent, requests } = await fixture();
    await handlerFor(agent)(chat({ temperature: 0.2, top_p: 0.9 }));
    await handlerFor(agent, { allowSamplingParams: true })(chat({ temperature: 0.2, top_p: 0.9 }));
    assert.equal(requests[0]?.options?.extra, undefined);
    assert.deepEqual(requests[1]?.options?.extra, { temperature: 0.2, top_p: 0.9 });
  });

  it("session_is_closed_after_each_request", async () => {
    const { agent, counts, sessionCount } = await fixture();
    const handler = handlerFor(agent);
    await (await handler(chat())).text();
    await (await handler(chat({ stream: true }))).text();
    await handler.close();
    assert.equal(await sessionCount(), 0);
    assert.equal(counts.opened, counts.closed);
  });

  it("keepSessions_leaves_the_session_under_the_callers_scope", async () => {
    const { agent, store, sessionCount } = await fixture();
    await (await handlerFor(agent, { keepSessions: true })(chat())).text();
    assert.equal(await sessionCount(), 1);
    assert.equal((await store.listSessions?.({ userId: "4:user:alice" }))?.items.length, 1);
    assert.equal((await store.listSessions?.({ userId: "4:user:bob" }))?.items.length, 0);
  });

  it("a_store_that_cannot_delete_needs_keepSessions", async () => {
    const { deleteSession: _none, ...store } = createMemorySessionStore();
    const { agent } = await fixture(undefined, { slots: { store } });
    assert.throws(() => handlerFor(agent), { code: "ERR_PRISM_OPENAI_SESSION_DELETE" });
    assert.equal((await handlerFor(agent, { keepSessions: true })(chat())).status, 200);
  });

  it("a_failed_cleanup_is_logged_and_does_not_change_the_answer", async () => {
    const store = {
      ...createMemorySessionStore(),
      deleteSession: async () => {
        throw new Error("disk full");
      },
    };
    const { agent, logged } = await fixture(undefined, { slots: { store } });
    const handler = handlerFor(agent, { limits: { maxConcurrentRuns: 1 } });
    for (const _ of [1, 2]) assert.equal((await handler(chat())).status, 200);
    assert.equal(logged.filter((entry) => JSON.stringify(entry).includes("disk full")).length, 2);
  });

  it("suspended_run_answers_approval_required_and_aborts", async () => {
    const runs: unknown[] = [];
    const { agent, sessionCount } = await fixture(
      async function* () {
        yield { type: "tool_call" as const, call: toolCallContent("call-1", "pay", { amount: 5 }) };
        yield providerDone(USAGE, "tool_calls");
      },
      { hooks: askEveryTool(), tools: { add: [tool("pay", runs)] } },
    );
    const handler = handlerFor(agent);
    const response = await handler(chat());
    // The OpenAI SDKs retry a 409 on their own; a repeat would run the agent again.
    assert.equal(response.headers.get("x-should-retry"), "false");
    const error = await errorOf(response);
    assert.deepEqual([error.status, error.code], [409, "approval_required"]);
    const frames = await framesOf(await handler(chat({ stream: true })));
    assert.equal(frames.at(-1).error.code, "approval_required");
    assert.ok(!JSON.stringify([error, frames]).includes("amount"));
    assert.equal(runs.length, 0);
    await handler.close();
    assert.equal(await sessionCount(), 0);
  });

  it("over_concurrency_answers_429", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { agent } = await fixture(async function* () {
      await gate;
      yield* say("ok");
    });
    const handler = handlerFor(agent, { limits: { maxConcurrentRuns: 1 } });
    const first = handler(chat());
    const refused = await handler(chat());
    assert.equal(refused.headers.get("retry-after"), "1");
    assert.equal((await errorOf(refused)).status, 429);
    open();
    assert.equal((await first).status, 200);
    assert.equal((await handler(chat())).status, 200);
  });

  it("a_request_past_its_time_is_aborted", async () => {
    const { agent, sessionCount } = await fixture(hang);
    const handler = handlerFor(agent, { limits: { runTimeoutMs: 30 } });
    assert.deepEqual(await statusAndCode(await handler(chat())), [504, "request_timeout"]);
    const frames = await framesOf(await handler(chat({ stream: true })));
    assert.equal(frames.at(-1).error.code, "request_timeout");
    await handler.close();
    assert.equal(await sessionCount(), 0);
  });

  it("close_stops_running_requests_and_refuses_later_ones", async () => {
    const { agent, sessionCount } = await fixture(hang);
    const handler = handlerFor(agent);
    const running = handler(chat());
    await Bun.sleep(5);
    await handler.close();
    assert.deepEqual(await statusAndCode(await running), [503, "host_closed"]);
    assert.deepEqual(await statusAndCode(await handler(chat())), [503, "host_closed"]);
    assert.equal(await sessionCount(), 0);
  });

  it("a_draining_host_refuses_new_requests_and_aborts_the_rest", async () => {
    const { agent } = await fixture(hang);
    const lifecycle = createHostLifecycle({ drainTimeoutMs: 30 });
    const handler = handlerFor(agent, { lifecycle });
    assert.equal((await handler(new Request("http://localhost/healthz"))).status, 200);
    const running = handler(chat());
    await Bun.sleep(5);
    const drained = lifecycle.drain();
    assert.deepEqual(await statusAndCode(await handler(chat())), [503, "host_draining"]);
    assert.deepEqual(await statusAndCode(await running), [503, "host_draining"]);
    assert.deepEqual(await drained, { finished: 0, aborted: 1 });
  });
});

async function* hang(request: { signal?: AbortSignal }): AsyncGenerator<never> {
  await new Promise((_resolve, reject) => {
    if (request.signal?.aborted) reject(request.signal.reason);
    request.signal?.addEventListener("abort", () => reject(request.signal?.reason), { once: true });
  });
}

async function statusAndCode(response: Response) {
  const { status, code } = await errorOf(response);
  return [status, code];
}
