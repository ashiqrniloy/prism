import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { providerDone, providerTextDelta } from "@arnilo/prism";
import { decide, eventsOf, fixture, hang, payingFixture, responses, say, storedHandler, textOf, USAGE, untilText } from "./fixtures.js";

const types = (events: any[]) => events.map((event) => event.type.replace("response.", ""));
const deltas = (events: any[]) => events.flatMap((event) => (event.type === "response.output_text.delta" ? event.delta : [])).join("");
const get = async (handler: (request: Request) => Promise<Response>, id: string) => (await (await handler(responses(id))).json()) as any;

describe("streamed responses", () => {
  it("streaming_events_are_ordered_and_numbered", async () => {
    const { agent } = await fixture(async function* () {
      yield providerTextDelta("Hel");
      yield providerTextDelta("lo.");
      yield providerDone(USAGE, "end_turn");
    });
    const handler = storedHandler(agent);
    const response = await handler(responses({ stream: true, store: true }));
    assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
    const events = await eventsOf(response);
    assert.deepEqual(
      types(events).filter((type, index, all) => type !== all[index - 1]),
      [
        "created",
        "in_progress",
        "output_item.added",
        "content_part.added",
        "output_text.delta",
        "output_text.done",
        "content_part.done",
        "output_item.done",
        "completed",
      ],
    );
    assert.deepEqual(
      events.map((event) => event.sequence_number),
      events.map((_, index) => index),
    );
    assert.equal(deltas(events), "Hello.");
    const [created, end] = [events[0].response, events.at(-1).response];
    assert.deepEqual([created.id, created.status, created.output, created.usage], [end.id, "in_progress", [], null]);
    assert.equal(end.usage.total_tokens, USAGE.totalTokens);
    const item = events.find((event) => event.type === "response.output_item.done").item;
    assert.deepEqual(end.output, [item]);
    assert.equal(events.find((event) => event.type === "response.output_text.done").item_id, item.id);
    assert.deepEqual((await get(handler, end.id)).output, end.output);
  });

  it("a_tool_round_makes_two_output_items", async () => {
    const { agent } = await payingFixture(1, { hooks: undefined } as object);
    const events = await eventsOf(await storedHandler(agent)(responses({ input: "pay the bill", stream: true })));
    assert.deepEqual(
      events.filter((event) => event.type === "response.output_item.added").map((event) => event.output_index),
      [0, 1],
    );
    assert.equal(textOf(events.at(-1).response), "Paying.|Done.");
    assert.ok(!JSON.stringify(events).includes("DE-secret"));
  });

  it("a_failure_mid_stream_is_response_failed", async () => {
    const { agent, logged } = await fixture(async function* (_request, turn) {
      if (turn === 2) return yield* say("Better.");
      yield providerTextDelta("Par");
      throw new Error("upstream at 10.0.0.7 refused");
    });
    const handler = storedHandler(agent);
    const events = await eventsOf(await handler(responses({ stream: true, store: true })));
    const last = events.at(-1);
    assert.equal(last.type, "response.failed");
    assert.equal(last.sequence_number, events.length - 1);
    assert.equal(last.response.status, "failed");
    assert.equal(last.response.error.code, "internal_error");
    assert.ok(!JSON.stringify(events).includes("10.0.0.7"));
    assert.ok(JSON.stringify(logged).includes(last.response.error.correlation_id));
    // The client has the id, so the conversation is kept and can go on.
    assert.equal((await get(handler, last.response.id)).status, "incomplete");
    assert.equal((await handler(responses({ previous_response_id: last.response.id }))).status, 200);
  });

  it("a_cut_answer_ends_in_response_incomplete", async () => {
    const { agent } = await fixture(() => say("A long answer."));
    const events = await eventsOf(await storedHandler(agent)(responses({ stream: true, max_output_tokens: 2 })));
    const last = events.at(-1);
    assert.equal(last.type, "response.incomplete");
    assert.deepEqual(last.response.incomplete_details, { reason: "max_output_tokens" });
    assert.equal(textOf(last.response), "A long answer.");
    assert.equal(events.at(-2).item.status, "incomplete");
  });

  it("an_approval_ends_the_stream_and_a_decision_streams_on", async () => {
    const { agent, paid } = await payingFixture();
    const handler = storedHandler(agent);
    const events = await eventsOf(await handler(responses({ input: "pay the bill", stream: true, store: true })));
    const waiting = events.at(-1);
    assert.equal(waiting.type, "response.incomplete");
    assert.deepEqual(waiting.response.incomplete_details, { reason: "approval_required" });
    assert.ok(!JSON.stringify(events).includes("DE-secret"));
    const { id, prism } = waiting.response;
    const resumed = await eventsOf(await handler(responses({ input: decide(prism.pending), previous_response_id: id, stream: true })));
    assert.equal(resumed.at(-1).type, "response.completed");
    assert.equal(deltas(resumed), "Done.");
    assert.equal(paid.length, 1);
  });

  it("a_retrieved_response_that_still_runs_is_in_progress", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { agent } = await fixture(async function* () {
      yield providerTextDelta("Wait");
      await gate;
      yield providerDone(USAGE, "end_turn");
    });
    const handler = storedHandler(agent);
    const response = await handler(responses({ stream: true, store: true }));
    const { reader, id } = await untilText(response);
    assert.equal((await get(handler, id)).status, "in_progress");
    open();
    while (!(await reader.read()).done);
    assert.equal((await get(handler, id)).status, "completed");
  });

  it("a_client_that_goes_away_aborts_the_run_and_frees_the_conversation", async () => {
    let aborted!: () => void;
    const gone = new Promise<void>((resolve) => {
      aborted = resolve;
    });
    const { agent, counts } = await fixture(async function* (request, turn) {
      if (turn > 1) return yield* say("Back.");
      yield providerTextDelta("first");
      await new Promise((_resolve, reject) => {
        request.signal?.addEventListener("abort", () => {
          aborted();
          reject(request.signal?.reason);
        });
      });
    });
    const handler = storedHandler(agent, { limits: { maxConcurrentRuns: 1 } });
    const { reader, id } = await untilText(await handler(responses({ stream: true, store: true })));
    await reader.cancel();
    await gone;
    const next = await handler(responses({ previous_response_id: id }));
    assert.equal(next.status, 200);
    await handler.close();
    assert.equal(counts.opened, counts.closed);
  });

  it("a_stopped_run_ends_in_response_failed", async () => {
    const cases = [
      { code: "request_timeout", limits: { runTimeoutMs: 100 }, close: false },
      { code: "host_closed", limits: {}, close: true },
    ];
    for (const { code, limits, close } of cases) {
      const { agent } = await fixture(hang);
      const handler = storedHandler(agent, { limits });
      const { reader } = await untilText(await handler(responses({ stream: true })));
      const closed = close ? handler.close() : undefined;
      // A client that is slow to read still gets the end.
      await Bun.sleep(150);
      let text = "";
      for (let next = await reader.read(); !next.done; next = await reader.read()) text += new TextDecoder().decode(next.value);
      const last = JSON.parse(text.trim().split("data: ").at(-1) ?? "null");
      assert.deepEqual([last.type, last.response.error.code, textOf(last.response)], ["response.failed", code, "Partial"]);
      await closed;
    }
  });

  it("a_client_that_reads_nothing_does_not_hold_the_close", async () => {
    const { agent, counts } = await fixture(hang);
    const handler = storedHandler(agent, { limits: { keepAliveMs: 50 } });
    await untilText(await handler(responses({ stream: true })));
    await handler.close();
    assert.equal(counts.opened, counts.closed);
  });

  it("a_response_is_done_once_its_last_event_is_sent", async () => {
    for (const [fails, sent, stored] of [
      [false, "response.completed", "completed"],
      [true, "response.failed", "incomplete"],
    ] as const) {
      const { agent } = await fixture(async function* () {
        yield providerTextDelta("Text");
        if (fails) throw new Error("upstream down");
        yield providerDone(USAGE, "end_turn");
      });
      const handler = storedHandler(agent);
      const { reader, id } = await untilText(await handler(responses({ stream: true, store: true })));
      let text = "";
      while (!text.includes(`event: ${sent}`)) text += new TextDecoder().decode((await reader.read()).value);
      assert.equal((await get(handler, id)).status, stored);
      await reader.cancel();
    }
  });
});
