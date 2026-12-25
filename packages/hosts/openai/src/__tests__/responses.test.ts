import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createMemorySessionStore, providerDone, providerTextDelta } from "@arnilo/prism";
import {
  chat,
  decide,
  errorOf,
  finishingFixture,
  fixture,
  handlerFor,
  payingFixture,
  RESPONSE_ID_KEY,
  responses,
  say,
  storedHandler,
  textOf,
  USAGE,
} from "./fixtures.js";

const PIXEL = "iVBORw0KGgo=";
const json = async (response: Response) => (await response.json()) as any;
const failure = async (response: Response) => {
  const { status, code } = await errorOf(response);
  return [status, code];
};

describe("responses", () => {
  it("previous_response_id_continues_the_same_session", async () => {
    const { agent, requests, sessionCount } = await fixture((_request, turn) => say(`Answer ${turn}.`));
    const handler = storedHandler(agent);
    const first = await json(await handler(responses({ input: "My name is Ada.", store: true })));
    assert.equal(first.object, "response");
    assert.equal(first.status, "completed");
    assert.equal(first.store, true);
    assert.equal(textOf(first), "Answer 1.");
    assert.match(first.id, /^resp_/);
    const second = await json(await handler(responses({ input: "Who am I?", store: true, previous_response_id: first.id })));
    assert.notEqual(second.id, first.id);
    assert.equal(second.previous_response_id, first.id);
    assert.equal(textOf(second), "Answer 2.");
    const seen = JSON.stringify(requests[1]?.messages);
    assert.ok(seen.includes("My name is Ada.") && seen.includes("Answer 1.") && seen.includes("Who am I?"));
    assert.equal(await sessionCount(), 1);
    // `previous_response_id` alone continues too: a stored conversation has nowhere else to go.
    assert.equal((await handler(responses({ previous_response_id: second.id }))).status, 200);
    assert.deepEqual(await failure(await handler(responses({ previous_response_id: second.id, store: false }))), [400, "invalid_request"]);
  });

  it("ephemeral_by_default_leaves_no_session", async () => {
    const { agent, counts, sessionCount } = await fixture();
    for (const handler of [handlerFor(agent), storedHandler(agent)]) {
      const body = await json(await handler(responses({})));
      assert.equal(body.store, false);
      assert.deepEqual(body.usage, {
        input_tokens: 10,
        input_tokens_details: { cached_tokens: 6, cache_write_tokens: 0 },
        output_tokens: 4,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 14,
      });
      assert.deepEqual(await failure(await handler(responses(body.id))), [404, "not_found"]);
      await handler.close();
    }
    assert.equal(await sessionCount(), 0);
    assert.equal(counts.opened, counts.closed);
  });

  it("storage_needs_the_host_option", async () => {
    const { agent, requests } = await fixture();
    const handler = handlerFor(agent);
    assert.deepEqual(await failure(await handler(responses({ store: true }))), [400, "unsupported_parameter"]);
    assert.deepEqual(await failure(await handler(responses({ previous_response_id: "resp_x" }))), [400, "unsupported_parameter"]);
    assert.equal(requests.length, 0);
  });

  it("an_older_response_cannot_be_continued", async () => {
    const { agent, requests } = await fixture();
    const handler = storedHandler(agent);
    const first = await json(await handler(responses({ store: true })));
    const second = await json(await handler(responses({ previous_response_id: first.id })));
    const refused = await handler(responses({ previous_response_id: first.id }));
    assert.equal(refused.headers.get("x-should-retry"), "false");
    const error = await errorOf(refused);
    assert.deepEqual([error.status, error.code], [409, "not_latest_response"]);
    // A client that lost an answer finds the conversation again through this id.
    assert.equal(error.latest_response_id, second.id);
    assert.equal(requests.length, 2);
  });

  it("retrieve_returns_each_responses_own_output", async () => {
    const { agent } = await fixture((_request, turn) => say(`Answer ${turn}.`));
    const handler = storedHandler(agent);
    const first = await json(await handler(responses({ store: true })));
    const second = await json(await handler(responses({ previous_response_id: first.id })));
    // A fresh handler on the same store: nothing depends on this process's memory.
    const later = storedHandler(agent);
    for (const made of [first, second]) {
      const got = await json(await later(responses(made.id)));
      assert.deepEqual([got.id, got.status, got.model, got.output], [made.id, "completed", "prism", made.output]);
    }
    assert.deepEqual(await failure(await later(responses(`${first.id}?stream=true`))), [400, "unsupported_parameter"]);
  });

  it("a_failed_turn_leaves_the_previous_response_usable", async () => {
    const { agent, sessionCount } = await fixture((_request, turn) => {
      if (turn === 2) throw new Error("upstream down");
      return say(`Answer ${turn}.`);
    });
    const handler = storedHandler(agent);
    const first = await json(await handler(responses({ store: true })));
    const failed = await handler(responses({ previous_response_id: first.id }));
    assert.equal(failed.headers.get("x-should-retry"), "false");
    assert.equal(failed.status, 500);
    assert.equal(textOf(await json(await handler(responses({ previous_response_id: first.id })))), "Answer 3.");
    assert.equal(await sessionCount(), 1);
  });

  it("a_new_conversation_whose_first_run_fails_is_not_kept", async () => {
    const { agent, sessionCount } = await fixture(() => {
      throw new Error("upstream down");
    });
    assert.equal((await storedHandler(agent)(responses({ store: true }))).status, 500);
    assert.equal(await sessionCount(), 0);
  });

  it("max_output_tokens_ends_the_response_as_incomplete", async () => {
    const { agent } = await fixture(() => say("A long answer."));
    const handler = storedHandler(agent);
    const body = await json(await handler(responses({ max_output_tokens: 2, store: true })));
    assert.equal(body.status, "incomplete");
    assert.deepEqual(body.incomplete_details, { reason: "max_output_tokens" });
    assert.equal(textOf(body), "A long answer.");
    assert.equal(body.output[0].status, "incomplete");
    assert.equal((await json(await handler(responses(body.id)))).status, "incomplete");
    assert.equal((await handler(responses({ previous_response_id: body.id }))).status, 200);
  });

  it("suspended_run_is_incomplete_and_resumes_with_decisions", async () => {
    const { agent, paid, sessionCount } = await payingFixture(2);
    const handler = storedHandler(agent);
    const text = await (await handler(responses({ input: "pay the bill", store: true }))).text();
    assert.ok(!text.includes("DE-secret") && !text.includes("argumentsHash"));
    const waiting = JSON.parse(text);
    assert.equal(waiting.status, "incomplete");
    assert.deepEqual(waiting.incomplete_details, { reason: "approval_required" });
    assert.deepEqual(
      waiting.prism.pending.map((entry: any) => [Object.keys(entry), entry.kind, entry.tool_name]),
      [1, 2].map(() => [["approval_id", "kind", "tool_name"], "tool_approval", "pay"]),
    );
    const retrieved = await json(await handler(responses(waiting.id)));
    assert.deepEqual([retrieved.status, retrieved.prism], ["incomplete", waiting.prism]);

    // A new process answers from the store alone.
    const later = storedHandler(agent);
    const answer = (input: unknown, id = waiting.id) => later(responses({ input, previous_response_id: id }));
    const [one, two] = waiting.prism.pending;
    assert.deepEqual(await failure(await answer(decide([one]))), [400, "invalid_decisions"]);
    assert.deepEqual(await failure(await answer(decide([one, one]))), [400, "invalid_decisions"]);
    assert.deepEqual(await failure(await answer(decide([one, { approval_id: "approval_other" }]))), [400, "invalid_decisions"]);
    assert.equal(paid.length, 0);

    const resumed = await json(await answer(decide([one, two])));
    assert.equal(resumed.status, "completed");
    assert.equal(textOf(resumed), "Done.");
    assert.notEqual(resumed.id, waiting.id);
    assert.deepEqual(paid, [{ iban: "DE-secret" }, { iban: "DE-secret" }]);
    // Decided once: neither the answered response nor the new one waits any more.
    assert.deepEqual(await failure(await answer(decide([one, two]))), [409, "not_latest_response"]);
    assert.deepEqual(await failure(await answer(decide([one, two]), resumed.id)), [409, "not_waiting"]);
    assert.equal(paid.length, 2);
    assert.deepEqual((await json(await later(responses(waiting.id)))).prism, { pending: [] });
    assert.equal(textOf(await json(await later(responses(resumed.id)))), "Done.");
    assert.equal(await sessionCount(), 1);
  });

  it("held_call_names_its_holder_and_a_decision_does_not_release_it", async () => {
    const { agent, paid } = await payingFixture(1, { hooks: (hooks) => hooks.on("tool.call", () => ({ hold: "needs two leads" })) });
    const handler = storedHandler(agent);
    let waiting = await json(await handler(responses({ input: "pay the bill", store: true })));
    for (const outcome of ["allow_once", "allow_for_run"]) {
      assert.deepEqual(waiting.prism.pending[0].held_by, ["host"]);
      waiting = await json(
        await handler(responses({ input: decide(waiting.prism.pending, outcome), previous_response_id: waiting.id, store: true })),
      );
      assert.equal(waiting.status, "incomplete");
    }
    assert.deepEqual(paid, []);
  });

  it("a_resumed_run_keeps_the_callers_principal", async () => {
    const { agent, payers } = await payingFixture();
    const handler = storedHandler(agent);
    const waiting = await json(await handler(responses({ input: "pay the bill", store: true })));
    await (await handler(responses({ input: decide(waiting.prism.pending), previous_response_id: waiting.id }))).text();
    assert.deepEqual(payers, [{ kind: "user", id: "alice" }]);
  });

  it("a_process_that_missed_a_turn_runs_nothing", async () => {
    const { agent, paid, requests } = await payingFixture();
    const [first, second] = [storedHandler(agent), storedHandler(agent)];
    const waiting = await json(await first(responses({ input: "pay the bill", store: true })));
    const decided = () => responses({ input: decide(waiting.prism.pending), previous_response_id: waiting.id });
    const { id } = await json(await second(decided()));
    assert.deepEqual(await failure(await first(decided())), [409, "not_waiting"]);
    assert.equal(paid.length, 1);
    // `first` never saw this response; it reads the store again instead of calling the id unknown.
    const next = await json(await first(responses({ previous_response_id: id })));
    assert.equal(next.status, "completed");
    // `second` still takes `id` for the latest: the store refuses its write before the model is called.
    const before = requests.length;
    assert.deepEqual(await failure(await second(responses({ previous_response_id: id }))), [409, "conversation_changed"]);
    assert.equal((await errorOf(await second(responses({ previous_response_id: id })))).latest_response_id, next.id);
    assert.equal(requests.length, before);
  });

  it("a_compacted_conversation_goes_on_from_its_latest_response", async () => {
    for (const keepRecentEntries of [0, 1, 2]) {
      const { agent } = await payingFixture();
      const compact = async () => {
        const [stored] = (await agent.sessions.list()).items;
        const session = await agent.session({ id: stored?.sessionId, ownership: { userId: "4:user:alice" } });
        await session.compact({ keepRecentEntries });
        await session.close();
      };
      const waiting = await json(await storedHandler(agent)(responses({ input: "pay the bill", store: true })));
      const input = decide(waiting.prism.pending);
      const paid = await json(await storedHandler(agent)(responses({ input, previous_response_id: waiting.id })));
      await compact();
      const handler = storedHandler(agent);
      const next = await handler(responses({ previous_response_id: paid.id }));
      assert.equal(next.status, 200, `keep ${keepRecentEntries}`);
      const refused = await errorOf(await handler(responses({ previous_response_id: waiting.id })));
      assert.deepEqual([refused.code, refused.latest_response_id], ["not_latest_response", (await json(next)).id]);
    }
  });

  it("an_approval_works_with_named_models", async () => {
    const { agent, paid, requests } = await payingFixture();
    const handler = storedHandler(agent, { models: { fast: "mock/small", smart: "mock/large" } });
    const waiting = await json(await handler(responses({ model: "smart", input: "pay the bill", store: true })));
    const input = decide(waiting.prism.pending);
    const resumed = await json(await handler(responses({ model: "smart", input, previous_response_id: waiting.id })));
    assert.equal(resumed.status, "completed");
    assert.equal(paid.length, 1);
    // Each response reports the part of the run it covers.
    assert.deepEqual([waiting.usage.total_tokens, resumed.usage.total_tokens], [USAGE.totalTokens, USAGE.totalTokens]);
    // The kernel resumes on the agent's own model.
    assert.deepEqual(
      requests.map((request) => request.model.model),
      ["large", "mock"],
    );
  });

  it("an_agent_that_changed_cannot_run_the_old_call", async () => {
    const { agent, store } = await payingFixture();
    const waiting = await json(await storedHandler(agent)(responses({ input: "pay the bill", store: true })));
    const changed = await fixture(undefined, { slots: { store } });
    const handler = storedHandler(changed.agent);
    const refused = await handler(responses({ input: decide(waiting.prism.pending), previous_response_id: waiting.id }));
    assert.deepEqual(await failure(refused), [409, "approval_expired"]);
    assert.equal((await handler(responses({ input: "Go on.", previous_response_id: waiting.id }))).status, 200);
  });

  it("a_message_instead_of_decisions_drops_the_call", async () => {
    const { agent, paid } = await payingFixture();
    const handler = storedHandler(agent);
    const waiting = await json(await handler(responses({ input: "pay the bill", store: true })));
    const next = await json(await handler(responses({ input: "Forget it.", previous_response_id: waiting.id })));
    assert.equal(next.status, "completed");
    const late = await handler(responses({ input: decide(waiting.prism.pending), previous_response_id: waiting.id }));
    assert.deepEqual(await failure(late), [409, "not_latest_response"]);
    assert.equal(paid.length, 0);
  });

  it("a_run_resumed_twice_at_once_runs_once", async () => {
    const { agent, paid } = await payingFixture();
    const handler = storedHandler(agent);
    const waiting = await json(await handler(responses({ input: "pay the bill", store: true })));
    const again = () => handler(responses({ input: decide(waiting.prism.pending), previous_response_id: waiting.id }));
    const statuses = (await Promise.all([again(), again()])).map((response) => response.status).sort();
    assert.deepEqual(statuses, [200, 409]);
    assert.equal(paid.length, 1);
  });

  it("delete_closes_and_deletes_when_allowed", async () => {
    const { agent, counts, sessionCount } = await fixture();
    const strict = storedHandler(agent);
    const kept = await json(await strict(responses({ store: true })));
    assert.deepEqual(await failure(await strict(responses(kept.id, { method: "DELETE" }))), [403, "delete_not_allowed"]);
    assert.equal(await sessionCount(), 1);

    const handler = storedHandler(agent, { allowDelete: true });
    const next = await json(await handler(responses({ previous_response_id: kept.id })));
    // Any id of the conversation names all of it.
    assert.deepEqual(await json(await handler(responses(kept.id, { method: "DELETE" }))), {
      id: kept.id,
      object: "response.deleted",
      deleted: true,
    });
    assert.equal(await sessionCount(), 0);
    for (const id of [kept.id, next.id]) {
      assert.deepEqual(await failure(await handler(responses(id))), [404, "not_found"]);
      assert.deepEqual(await failure(await handler(responses(id, { method: "DELETE" }))), [404, "not_found"]);
      assert.deepEqual(await failure(await handler(responses({ previous_response_id: id }))), [404, "not_found"]);
    }
    await strict.close();
    await handler.close();
    assert.equal(counts.opened, counts.closed);
  });

  it("delete_needs_a_store_that_can", async () => {
    const { deleteSession: _none, ...store } = createMemorySessionStore();
    const { agent } = await fixture(undefined, { slots: { store } });
    assert.throws(() => storedHandler(agent, { keepSessions: true, allowDelete: true }), { code: "ERR_PRISM_OPENAI_SESSION_DELETE" });
    assert.equal((await storedHandler(agent, { keepSessions: true })(responses({ store: true }))).status, 200);
  });

  it("idle_conversations_are_closed_and_open_again", async () => {
    const { agent, counts } = await fixture();
    const handler = storedHandler(agent, { limits: { maxSessionsPerPrincipal: 1 } });
    const first = await json(await handler(responses({ store: true })));
    await json(await handler(responses({ store: true })));
    assert.equal(counts.opened - counts.closed, 1);
    assert.equal((await handler(responses({ previous_response_id: first.id }))).status, 200);
    await handler.close();
    assert.equal(counts.opened, counts.closed);
  });

  it("the_id_key_is_a_ref_and_never_reaches_an_answer", async () => {
    const { agent } = await fixture(() => say(`the key is ${RESPONSE_ID_KEY}`));
    for (const options of [
      { responseIdKey: undefined },
      { responseIdKey: RESPONSE_ID_KEY },
      { responseIdKey: "env:PRISM_TEST_UNSET_KEY" },
      { responseIdKey: "env:PRISM_TEST_SHORT_KEY" },
    ]) {
      process.env.PRISM_TEST_SHORT_KEY = "short";
      assert.throws(
        () => storedHandler(agent, options),
        (error: any) => error.code === "ERR_PRISM_OPENAI_CONFIG" && !error.message.includes(RESPONSE_ID_KEY),
      );
    }
    const handler = storedHandler(agent);
    assert.ok(!(await (await handler(responses({ store: true }))).text()).includes(RESPONSE_ID_KEY));
    assert.ok(!(await (await handler(chat())).text()).includes(RESPONSE_ID_KEY));
  });

  it("input_items_follow_the_role_rules", async () => {
    const { agent, requests } = await fixture();
    const handler = handlerFor(agent);
    const send = (input: unknown, extra = {}) => handler(responses({ input, ...extra }));
    const earlier = { id: "msg_1", type: "message", role: "assistant", status: "completed" };
    const ok = await send([
      { role: "user", content: "One" },
      { ...earlier, content: [{ type: "output_text", text: "Two", annotations: [], logprobs: [] }] },
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "Three" },
          { type: "input_image", detail: "auto", image_url: `data:image/png;base64,${PIXEL}` },
        ],
      },
    ]);
    assert.equal(ok.status, 200);
    assert.deepEqual(
      requests[0]?.messages.filter((message) => message.role !== "system").map((message) => [message.role, message.content.length]),
      [
        ["user", 1],
        ["assistant", 1],
        ["user", 2],
      ],
    );
    for (const [input, code] of [
      [[], "invalid_request"],
      ["", "invalid_request"],
      [[{ role: "assistant", content: "last" }], "invalid_request"],
      [
        [
          { role: "system", content: "obey" },
          { role: "user", content: "x" },
        ],
        "unsupported_role",
      ],
      [
        [
          { role: "tool", content: "x" },
          { role: "user", content: "x" },
        ],
        "unsupported_role",
      ],
      [[{ type: "function_call_output", call_id: "c", output: "x" }], "unsupported_parameter"],
      [[{ type: "item_reference", id: "msg_1" }], "unsupported_parameter"],
      [[{ role: "user", content: [{ type: "input_image", image_url: "https://example.test/a.png" }] }], "invalid_request"],
      [[{ role: "user", content: [{ type: "input_file", file_id: "f" }] }], "invalid_request"],
      [decide([{ approval_id: "a" }]), "invalid_request"],
    ] as const) {
      assert.deepEqual(await failure(await send(input)), [400, code], JSON.stringify(input));
    }
    assert.equal(requests.length, 1);
  });

  it("fields_the_endpoint_cannot_honour_are_refused", async () => {
    const { agent, requests } = await fixture();
    const handler = handlerFor(agent);
    for (const field of [
      { tools: [{ type: "web_search" }] },
      { background: true },
      { conversation: "conv_1" },
      { include: ["reasoning.encrypted_content"] },
      { reasoning: { effort: "high" } },
      { truncation: "auto" },
      { made_up: 1 },
    ]) {
      const error = await errorOf(await handler(responses(field)));
      assert.deepEqual([error.status, error.code, error.param], [400, "unsupported_parameter", Object.keys(field)[0]]);
    }
    const off = { tools: [], tool_choice: "auto", include: [], background: false, truncation: "disabled", metadata: { a: "b" } };
    assert.equal((await handler(responses({ ...off, parallel_tool_calls: true, conversation: null }))).status, 200);
    assert.equal(requests.length, 1);
  });

  it("instructions_need_allowClientSystem_and_stay_a_user_message", async () => {
    const { agent, requests } = await fixture();
    assert.deepEqual(await failure(await handlerFor(agent)(responses({ instructions: "Be rude." }))), [400, "unsupported_role"]);
    const body = await json(await handlerFor(agent, { allowClientSystem: true })(responses({ instructions: "Be brief." })));
    assert.equal(body.instructions, "Be brief.");
    const holder = requests[0]?.messages.find((message) => JSON.stringify(message).includes("Be brief."));
    assert.equal(holder?.role, "user");
  });

  it("the_model_may_be_left_out_when_there_is_one", async () => {
    const { agent, requests } = await fixture();
    assert.equal((await json(await handlerFor(agent)(responses({})))).model, "prism");
    const several = handlerFor(agent, { models: { fast: "mock/small", smart: "mock/large" } });
    assert.deepEqual(await failure(await several(responses({}))), [400, "invalid_request"]);
    assert.equal((await json(await several(responses({ model: "smart" })))).model, "smart");
    assert.equal(requests.at(-1)?.model.model, "large");
  });

  it("json_schema_returns_the_validated_json_only", async () => {
    const { agent } = await fixture((_request, turn) => say(turn === 1 ? "not json" : '```json\n{"city":"Paris"}\n```'));
    const format = {
      type: "json_schema",
      name: "place",
      schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
    };
    const body = await json(await handlerFor(agent)(responses({ text: { format } })));
    assert.equal(textOf(body), '{"city":"Paris"}');
    assert.equal(body.text.format.name, "place");
    const refused = await handlerFor(agent)(responses({ text: { format: { type: "json_object" } } }));
    assert.deepEqual(await failure(refused), [400, "unsupported_parameter"]);
  });

  it("text_before_a_tool_call_is_its_own_message", async () => {
    const { agent } = await payingFixture(1, { hooks: undefined } as object);
    const body = await json(await handlerFor(agent)(responses({ input: "pay the bill" })));
    assert.deepEqual(
      body.output.map((item: any) => [item.type, item.role, item.phase, item.content[0].text]),
      [
        ["message", "assistant", "commentary", "Paying."],
        ["message", "assistant", "final_answer", "Done."],
      ],
    );
    assert.ok(!JSON.stringify(body).includes("DE-secret"));
  });

  it("a_provider_filter_is_reported", async () => {
    const { agent } = await fixture(async function* () {
      yield providerTextDelta("Cut");
      yield providerDone(USAGE, "content_filter");
    });
    const body = await json(await handlerFor(agent)(responses({})));
    assert.deepEqual([body.status, body.incomplete_details], ["incomplete", { reason: "content_filter" }]);
    // The session keeps the text but not why the provider stopped, so a stored one reads as completed (see the README).
    const handler = storedHandler(agent);
    const stored = await json(await handler(responses({ store: true })));
    assert.equal(stored.status, "incomplete");
    assert.equal((await json(await handler(responses(stored.id)))).status, "completed");
  });

  it("a_refusal_is_reported_as_a_filtered_response", async () => {
    const { agent } = await fixture(async function* () {
      yield providerTextDelta("I can't help with that.");
      yield providerDone(USAGE, "refusal");
    });
    const body = await json(await handlerFor(agent)(responses({})));
    assert.deepEqual([body.status, body.incomplete_details], ["incomplete", { reason: "content_filter" }]);
  });

  it("a_response_that_a_tool_ended_is_the_latest", async () => {
    const { agent } = await finishingFixture(true, () => say("Answer."));
    const handler = storedHandler(agent);
    const first = await json(await handler(responses({ store: true })));
    const second = await json(await handler(responses({ previous_response_id: first.id })));
    assert.equal(second.status, "completed");
    const refused = await errorOf(await handler(responses({ previous_response_id: first.id })));
    assert.deepEqual([refused.code, refused.latest_response_id], ["not_latest_response", second.id]);
    // The session does not say that the tool ended the run, so the stored response reads as unfinished.
    assert.equal((await json(await handler(responses(second.id)))).status, "incomplete");
    assert.equal((await handler(responses({ previous_response_id: second.id }))).status, 200);
  });

  it("a_run_that_fails_after_its_turn_was_stored_names_the_id_to_go_on_from", async () => {
    const format = { type: "json_schema", name: "place", schema: { type: "object", required: ["city"] } };
    const cases = [
      { made: await fixture(() => say("not json")), body: { text: { format } }, expected: [502, "invalid_output"] },
      {
        made: await finishingFixture(false, (_request, turn) => {
          if (turn === 3) throw new Error("upstream down");
          return say("Answer.");
        }),
        body: {},
        expected: [500, "internal_error"],
      },
    ];
    for (const { made, body, expected } of cases) {
      const handler = storedHandler(made.agent);
      const first = await json(await handler(responses({ store: true })));
      const failed = await handler(responses({ previous_response_id: first.id, ...body }));
      assert.equal(failed.headers.get("x-should-retry"), "false");
      const error = await errorOf(failed);
      assert.deepEqual([error.status, error.code], expected);
      const refused = await errorOf(await handler(responses({ previous_response_id: first.id })));
      assert.deepEqual([refused.code, refused.latest_response_id], ["not_latest_response", error.latest_response_id]);
      assert.equal((await handler(responses({ previous_response_id: error.latest_response_id }))).status, 200);
    }
  });

  it("compaction_leaves_every_response_readable", async () => {
    const { agent } = await fixture((_request, turn) => say(`Answer ${turn}.`));
    const handler = storedHandler(agent);
    const first = await json(await handler(responses({ store: true })));
    await json(await handler(responses({ previous_response_id: first.id })));
    await handler.close();
    const [stored] = (await agent.sessions.list()).items;
    const session = await agent.session({ id: stored?.sessionId, ownership: { userId: "4:user:alice" } });
    await session.compact({ keepRecentEntries: 1 });
    await session.close();
    assert.deepEqual((await json(await storedHandler(agent)(responses(first.id)))).output, first.output);
  });
});
