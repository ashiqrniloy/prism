import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createMemorySessionStore, type PersistencePage, type SessionBranchRead, type SessionEntry } from "@arnilo/prism";
import { decide, errorOf, fixture, payingFixture, responses, say, storedHandler } from "./fixtures.js";

const json = async (response: Response) => (await response.json()) as any;
const failure = async (response: Response) => {
  const { status, code } = await errorOf(response);
  return [status, code];
};

describe("response ownership", () => {
  it("another_principal_cannot_use_a_response_id", async () => {
    const { agent, paid, requests, sessionCount } = await payingFixture();
    const handler = storedHandler(agent, { allowDelete: true });
    const { id, prism } = await json(await handler(responses({ input: "pay the bill", store: true })));
    const attempts = [
      responses({ previous_response_id: id }, { key: "bob" }),
      responses({ previous_response_id: id, input: decide(prism.pending) }, { key: "bob" }),
      responses(id, { key: "bob" }),
      responses(id, { key: "bob", method: "DELETE" }),
    ];
    for (const attempt of attempts) assert.deepEqual(await failure(await handler(attempt)), [404, "not_found"]);
    assert.equal(paid.length, 0);
    assert.equal(requests.length, 1);
    assert.equal(await sessionCount(), 1);
    assert.equal((await handler(responses(id))).status, 200);
  });

  it("one_principal_in_two_tenants_has_two_owners", async () => {
    const { agent } = await fixture();
    let tenantId = "acme";
    const authorize = () => ({ principal: { kind: "user" as const, id: "alice" }, ownership: { tenantId } });
    const handler = storedHandler(agent, { authorize });
    const { id } = await json(await handler(responses({ store: true })));
    assert.equal((await agent.sessions.list({ tenantId: "acme" })).items.length, 1);
    tenantId = "globex";
    assert.deepEqual(await failure(await handler(responses({ previous_response_id: id }))), [404, "not_found"]);
    assert.deepEqual(await failure(await handler(responses(id))), [404, "not_found"]);
  });

  it("tampered_response_id_is_refused", async () => {
    const { agent, requests } = await fixture();
    const handler = storedHandler(agent);
    const { id } = await json(await handler(responses({ store: true })));
    const flip = (at: number) => `${id.slice(0, at)}${id[at] === "A" ? "B" : "A"}${id.slice(at + 1)}`;
    // Positions in the tag and in the payload, plus the last character, whose spare bits decode to the same bytes.
    const last = id.slice(0, -1) + "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").find((char) => char !== id.at(-1));
    for (const bad of [flip(8), flip(60), flip(id.length - 8), last, id.slice(0, -4), `${id}AAAA`, "resp_", "resp_abc", "nonsense"]) {
      assert.deepEqual(await failure(await handler(responses({ previous_response_id: bad }))), [404, "not_found"], bad);
      if (bad !== "resp_") assert.deepEqual(await failure(await handler(responses(bad))), [404, "not_found"], bad);
    }
    assert.equal(requests.length, 1);
  });

  it("an_id_signed_with_another_key_is_refused", async () => {
    const { agent } = await fixture();
    const { id } = await json(await storedHandler(agent)(responses({ store: true })));
    process.env.PRISM_TEST_OTHER_KEY = "f".repeat(32);
    const other = storedHandler(agent, { responseIdKey: "env:PRISM_TEST_OTHER_KEY" });
    assert.deepEqual(await failure(await other(responses(id))), [404, "not_found"]);
  });

  it("a_conversation_answers_one_request_at_a_time", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { agent } = await fixture(async function* (_request, turn) {
      if (turn === 2) {
        started();
        await gate;
      }
      yield* say(`Answer ${turn}.`);
    });
    const handler = storedHandler(agent, { allowDelete: true });
    const first = await json(await handler(responses({ store: true })));
    const slow = handler(responses({ previous_response_id: first.id }));
    await running;
    assert.deepEqual(await failure(await handler(responses({ previous_response_id: first.id }))), [409, "response_in_progress"]);
    assert.deepEqual(await failure(await handler(responses(first.id, { method: "DELETE" }))), [409, "response_in_progress"]);
    assert.equal((await handler(responses(first.id))).status, 200);
    open();
    assert.equal((await slow).status, 200);
  });

  it("reads_take_a_slot_and_close_waits_for_them", async () => {
    const memory = createMemorySessionStore();
    let gate: Promise<void> | undefined;
    const store = {
      ...memory,
      readBranchPath: async (query: SessionBranchRead) => {
        await gate;
        return memory.readBranchPath?.(query) as Promise<PersistencePage<SessionEntry>>;
      },
    };
    const { agent } = await fixture(undefined, { slots: { store } });
    const { id } = await json(await storedHandler(agent)(responses({ store: true })));
    const handler = storedHandler(agent, { limits: { maxConcurrentRuns: 2 } });
    let open!: () => void;
    gate = new Promise((resolve) => {
      open = resolve;
    });
    const reads = [1, 2, 3].map(() => handler(responses(id)));
    assert.deepEqual(await failure(await Promise.race(reads)), [429, "overloaded"]);
    let closed = false;
    const closing = handler.close().then(() => {
      closed = true;
    });
    await Bun.sleep(20);
    assert.equal(closed, false);
    open();
    await closing;
    assert.deepEqual((await Promise.all(reads)).map((response) => response.status).sort(), [200, 200, 429]);
  });
});
