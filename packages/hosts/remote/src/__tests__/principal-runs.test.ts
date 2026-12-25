import { expect, test } from "bun:test";
import { serveAgent } from "../index.js";
import { holdingAgent, networkClient, refusalOf, tokenAuth, until } from "./helpers.js";

test("fifth_concurrent_run_is_busy", async () => {
  const held = await holdingAgent();
  const served = serveAgent(held.agent, {
    transport: { kind: "websocket", port: 0 },
    authenticate: tokenAuth({ a: { id: "a" }, b: { id: "b" } }),
  });
  await served.ready;
  try {
    const first = await networkClient(served.url ?? "", "websocket", "a");
    const second = await networkClient(served.url ?? "", "websocket", "a");
    const other = await networkClient(served.url ?? "", "websocket", "b");
    const running = [await first.run(), await first.run(), await second.run(), await second.run()];

    const { sessionId } = (await first.call("sessions.open")) as { sessionId: string };
    // The cap is the principal's, not the connection's.
    const refused = first.call("run", { sessionId, input: "go" });
    await expect(refused).rejects.toThrow("maxActiveRunsPerPrincipal (4)");
    expect(await refusalOf(first.call("sessions.continue", { sessionId }))).toBe("busy");
    await other.run();

    await first.call("abort", { sessionId: running[0]?.sessionId ?? "" });
    await until(() => first.settled.length === 1);
    expect(await refusalOf(first.call("run", { sessionId, input: "go" }))).toBeUndefined();
  } finally {
    held.release();
    await served.close();
    await held.agent.dispose();
  }
});

test("a_host_value_caps_runs_and_a_refused_start_frees_its_slot", async () => {
  const held = await holdingAgent();
  const served = serveAgent(held.agent, {
    transport: { kind: "websocket", port: 0 },
    authenticate: tokenAuth({ a: { id: "a" } }),
    limits: { maxActiveRunsPerPrincipal: 1 },
  });
  await served.ready;
  try {
    const client = await networkClient(served.url ?? "", "websocket", "a");
    const { sessionId } = (await client.call("sessions.open")) as { sessionId: string };
    // Nothing to continue: the run never starts, so it must not keep the slot.
    expect(await refusalOf(client.call("sessions.continue", { sessionId }))).toBe("nothing_to_continue");
    await client.run();
    expect(await refusalOf(client.call("run", { sessionId, input: "go" }))).toBe("busy");
  } finally {
    held.release();
    await served.close();
    await held.agent.dispose();
  }
});
