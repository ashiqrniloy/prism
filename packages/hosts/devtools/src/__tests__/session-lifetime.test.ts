import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type Agent, type AgentEvent, createAgent, providerDone, providerTextDelta, type Session } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { serveDevtools } from "../index.js";

/** Counts the handles `agent.session()` hands out that are not closed yet (plan 247 Task 3, HP-01). */
function countHandles(agent: Agent): () => number {
  let open = 0;
  const session = agent.session.bind(agent);
  (agent as { session: Agent["session"] }).session = async (options) => {
    const handle = await session(options);
    open += 1;
    const close = handle.close.bind(handle);
    let closed = false;
    (handle as { close: Session["close"] }).close = async () => {
      if (!closed) {
        closed = true;
        open -= 1;
      }
      await close();
    };
    return handle;
  };
  return () => open;
}

async function storedAgent(): Promise<Agent> {
  const agent = await createAgent({
    model: { provider: "mock", model: "offline" },
    packages: [mockProvider([[providerTextDelta("ok"), providerDone()]])],
  });
  const seed = await agent.session({ id: "s-1", create: true });
  await seed.run("first");
  await seed.close();
  return agent;
}

describe("devtools session lifetime", () => {
  it("devtools_replay_polls_leave_no_open_session", async () => {
    const agent = await storedAgent();
    const open = countHandles(agent);
    const devtools = serveDevtools(agent, { port: 0 });
    try {
      for (let poll = 0; poll < 10; poll += 1) {
        assert.equal((await fetch(`${devtools.url}/api/replay?session=s-1`)).status, 200);
        assert.equal((await fetch(`${devtools.url}/api/sessions/s-1/entries`)).status, 200);
      }
      assert.equal(open(), 0);
    } finally {
      await devtools.close();
      await agent.dispose();
    }
  });

  it("devtools_replay_does_not_end_a_live_hosts_session_state", async () => {
    const agent = await storedAgent();
    const events: AgentEvent[] = [];
    const feed = (async () => {
      for await (const event of agent.subscribe()) events.push(event);
    })();
    const live = await agent.session({ id: "s-1" });
    const devtools = serveDevtools(agent, { port: 0 });
    try {
      for (let poll = 0; poll < 3; poll += 1) await (await fetch(`${devtools.url}/api/replay?session=s-1`)).json();
      // The live host's handle is still the id's open handle, so no package saw the session end.
      assert.equal(
        events.some((event) => event.type === "session.closed"),
        false,
      );
      await live.close();
      assert.equal(events.filter((event) => event.type === "session.closed").length, 1);
    } finally {
      await devtools.close();
      await agent.dispose();
      await feed;
    }
  });

  it("devtools_event_feed_closes_its_handle_on_disconnect_and_close", async () => {
    const agent = await storedAgent();
    const open = countHandles(agent);
    const devtools = serveDevtools(agent, { port: 0 });
    try {
      const controller = new AbortController();
      const response = await fetch(`${devtools.url}/api/events?session=s-1`, { signal: controller.signal });
      const reader = response.body!.getReader();
      await reader.read();
      assert.equal(open(), 1, "the feed holds one handle while it streams");
      controller.abort();
      await reader.cancel().catch(() => undefined);
      for (let wait = 0; wait < 50 && open() > 0; wait += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(open(), 0, "a client disconnect closes the feed's handle");

      const second = await fetch(`${devtools.url}/api/events?session=s-1`);
      await second.body!.getReader().read();
      assert.equal(open(), 1);
      await devtools.close();
      assert.equal(open(), 0, "close() closes the feed's handle");
    } finally {
      await devtools.close();
      await agent.dispose();
    }
  });
});
