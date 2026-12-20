// Plan 060 leak tests: N=200 subscribe/dispose + event-queue drain cycles must
// not grow the session subscriber registry. Deterministic: every op awaited,
// no sleeps. Skips when the heap is too small for 200 live sessions.
import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import { getHeapStatistics } from "node:v8";
import { EventSubscriber } from "../agent-session/event-subscriber.js";
import { type AgentEvent, createAgent } from "../index.js";
import { mockProvider } from "../testing/index.js";

const N = 200;
const LOW_MEM = getHeapStatistics().heap_size_limit < 512 * 1024 * 1024;

function subscribersOf(session: object): Set<unknown> {
  return (session as unknown as { subscribers: Set<unknown> }).subscribers;
}

function event(n: number): AgentEvent {
  return { type: "turn.started", sessionId: "leak", runId: "leak", turn: n } as AgentEvent;
}

describe.skipIf(Boolean(LOW_MEM))("leak: sessions/subscribers/event-queue return to baseline", () => {
  it("200 subscribe/dispose cycles leave zero subscribers", async () => {
    const agent = await createAgent({ model: { provider: "mock", model: "demo" }, packages: [mockProvider()] });
    const session = await agent.session();
    for (let i = 0; i < N; i++) {
      const iterator = session.subscribe({ maxQueuedEvents: 8, overflow: "drop_oldest" })[Symbol.asyncIterator]();
      assert.equal(subscribersOf(session).size, 1, `cycle ${i}: subscribe must register`);
      void iterator.return?.();
      assert.equal(subscribersOf(session).size, 0, `cycle ${i}: dispose must deregister`);
    }
  });

  it("200 subscribe/wait/drain/dispose cycles release parked waiters", async () => {
    for (let i = 0; i < N; i++) {
      const sub = new EventSubscriber("leak", { maxQueuedEvents: 8, overflow: "drop_oldest" }, () => {});
      const iterator = sub[Symbol.asyncIterator]();
      const parked = iterator.next(); // waiter parks (queue empty)
      sub.push(event(i));
      assert.equal(((await parked).value as AgentEvent).type, "turn.started", `cycle ${i}: parked waiter must get its event`);
      for (let j = 0; j < 10; j++) sub.push(event(j)); // 10 into cap 8 → drop_oldest
      const drained: AgentEvent[] = [];
      for (let j = 0; j < 8; j++) drained.push((await iterator.next()).value!);
      assert.equal(drained.length, 8, `cycle ${i}: bounded queue must drain exactly its cap`);
      await iterator.return?.();
      assert.equal((await iterator.next()).done, true, `cycle ${i}: disposed queue must be done`);
    }
  });
  // Plan 255 Task 2 (kernel-run K4): `close()` releases the subscriber, so finished streams and
  // run-scoped subscribers do not pile up in the set and receive every later event.
  it("finished_streams_leave_no_subscribers", async () => {
    const agent = await createAgent({ model: { provider: "mock", model: "demo" }, packages: [mockProvider()] });
    const session = await agent.session();
    for (let i = 0; i < N; i++) {
      for await (const _event of session.stream("x")) {
        // read to the end
      }
    }
    assert.equal(subscribersOf(session).size, 0);
    await agent.dispose();
  });

  it("subscribe_until_done_leaves_no_subscriber", async () => {
    const agent = await createAgent({ model: { provider: "mock", model: "demo" }, packages: [mockProvider()] });
    const session = await agent.session();
    for (let i = 0; i < N / 2; i++) {
      const consumed = (async () => {
        let count = 0;
        for await (const _event of session.subscribe()) count += 1;
        return count;
      })();
      await session.run("y");
      assert.ok((await consumed) > 0, `round ${i}: the consumer saw the run`);
    }
    assert.equal(subscribersOf(session).size, 0);
    await agent.dispose();
  });

  it("acrossRuns_subscriber_stays_until_closed", async () => {
    const agent = await createAgent({ model: { provider: "mock", model: "demo" }, packages: [mockProvider()] });
    const session = await agent.session();
    const watcher = session.subscribe({ acrossRuns: true }) as EventSubscriber;
    await session.run("one");
    assert.equal(subscribersOf(session).size, 1, "an acrossRuns subscriber survives the run end");
    watcher.close();
    assert.equal(subscribersOf(session).size, 0, "close() removes it");
    await agent.dispose();
  });
});
