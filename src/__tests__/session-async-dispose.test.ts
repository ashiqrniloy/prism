import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, definePackage, type ModelProvider, providerDone, providerTextDelta } from "../index.js";
import { providerPackage } from "../provider-kit/index.js";

const provider: ModelProvider = {
  id: "mock",
  async *generate() {
    yield providerTextDelta("ok");
    yield providerDone();
  },
};

async function agentWithCloseLog() {
  const closed: string[] = [];
  const watcher = definePackage<any>({
    name: "@test/watch",
    version: "1.0.0",
    requires: { api: 3 },
    setup: ({ hooks }) => hooks.on("session.closed", (event) => void closed.push(event.sessionId)),
  });
  const agent = await createAgent({
    model: { provider: "mock", model: "demo" },
    packages: [watcher, providerPackage("test-provider", [provider])],
  });
  return { agent, closed };
}

describe("Session [Symbol.asyncDispose]", () => {
  it("await_using_closes_the_session", async () => {
    const { agent, closed } = await agentWithCloseLog();
    const start = agent.inspect().sessions.open;
    let id = "";
    {
      await using session = await agent.session();
      id = session.id;
      assert.equal((await session.run("hi")).status, "completed");
      assert.equal(agent.inspect().sessions.open, start + 1);
    }
    assert.equal(agent.inspect().sessions.open, start);
    assert.deepEqual(closed, [id]);
    await agent.dispose();
  });

  it("await_using_closes_on_throw", async () => {
    const { agent, closed } = await agentWithCloseLog();
    let id = "";
    await assert.rejects(async () => {
      await using session = await agent.session();
      id = session.id;
      throw new Error("boom");
    }, /boom/);
    assert.equal(agent.inspect().sessions.open, 0);
    assert.deepEqual(closed, [id]);
    await agent.dispose();
  });
});
