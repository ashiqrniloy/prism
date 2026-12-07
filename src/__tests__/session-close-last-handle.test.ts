import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type Agent, type AgentEvent, createAgent, definePackage, type LoopStrategy, type PackageDefinitionInput } from "../index.js";
import { providerPackage } from "../provider-kit/index.js";
import { textProvider } from "../testing/index.js";

/**
 * Plan 247 Task 2 (enabling HP-01): several handles of one session id can be open in one agent. `session.opened`
 * fires for the first handle of an id and `session.closed` for the last, so closing one handle never ends the
 * per-session package state another handle still uses.
 */

const MODEL = { provider: "mock", model: "demo" } as const;
type Loose = PackageDefinitionInput<any>;

const customLoop: LoopStrategy = {
  name: "custom",
  async run(controller) {
    await controller.turn();
  },
};

/** An agent whose package records every `session.opened` / `session.closed` as `type:sessionId`. */
async function watched(options: { loop?: LoopStrategy; extra?: Loose["setup"] } = {}): Promise<{ agent: Agent; events: string[] }> {
  const events: string[] = [];
  const watch = definePackage<any>({
    name: "@acme/watch",
    version: "1.0.0",
    requires: { api: 2 },
    capabilities: ["sessions"],
    setup: (api) => {
      for (const name of ["session.opened", "session.closed"] as const) {
        api.hooks.on(name, (event: AgentEvent) => {
          if (event.type === "session.opened" || event.type === "session.closed") events.push(`${event.type}:${event.sessionId}`);
        });
      }
      options.extra?.(api);
    },
  });
  const agent = await createAgent({
    model: MODEL,
    packages: [providerPackage("test-provider", [textProvider("ok")]), watch],
    ...(options.loop ? { slots: { loop: options.loop } } : {}),
  });
  return { agent, events };
}

describe("session lifecycle events per session id (plan 247 Task 2)", () => {
  it("closing_one_of_two_handles_does_not_emit_session_closed", async () => {
    const { agent, events } = await watched();
    const a = await agent.session({ id: "t1", create: true });
    const b = await agent.session({ id: "t1", create: true });
    await b.close();
    assert.deepEqual(events, ["session.opened:t1"]);
    await a.close();
    await agent.dispose();
  });

  it("last_handle_close_emits_session_closed_once", async () => {
    for (const loop of [undefined, customLoop]) {
      const { agent, events } = await watched({ loop });
      const a = await agent.session({ id: "t1", create: true });
      await a.run("hi");
      const b = await agent.session({ id: "t1" });
      await b.run("again");
      await a.close();
      await b.close();
      await b.close();
      assert.deepEqual(events, ["session.opened:t1", "session.closed:t1"], loop ? "custom loop" : "default loop");
      await agent.dispose();
      assert.deepEqual(events, ["session.opened:t1", "session.closed:t1"], "dispose closes nothing twice");
    }
  });

  it("concurrent_close_of_two_handles_emits_session_closed_once", async () => {
    const { agent, events } = await watched();
    const a = await agent.session({ id: "t1", create: true });
    const b = await agent.session({ id: "t1", create: true });
    await Promise.all([a.close(), b.close()]);
    assert.deepEqual(events, ["session.opened:t1", "session.closed:t1"]);
    await agent.dispose();
  });

  it("dispose_emits_one_session_closed_per_id", async () => {
    const { agent, events } = await watched();
    await agent.session({ id: "t1", create: true });
    await agent.session({ id: "t1", create: true });
    await agent.session({ id: "t2", create: true });
    await agent.session({ id: "t2", create: true });
    await agent.dispose();
    assert.deepEqual(events.filter((event) => event.startsWith("session.closed")).sort(), ["session.closed:t1", "session.closed:t2"]);
    assert.deepEqual(events.filter((event) => event.startsWith("session.opened")).sort(), ["session.opened:t1", "session.opened:t2"]);
  });

  it("second_handle_does_not_emit_session_opened", async () => {
    const { agent, events } = await watched();
    const a = await agent.session({ id: "t1", create: true });
    await a.run("hi");
    const b = await agent.session({ id: "t1" });
    const c = await agent.session({ id: "t1" });
    assert.deepEqual(events, ["session.opened:t1"]);
    await Promise.all([a.close(), b.close(), c.close()]);
    await agent.dispose();
  });

  it("reopen_after_last_close_emits_session_opened", async () => {
    const restored: boolean[] = [];
    const { agent, events } = await watched({
      extra: (api) => api.hooks.on("session.opened", (event: AgentEvent) => void restored.push((event as { restored: boolean }).restored)),
    });
    const a = await agent.session({ id: "t1", create: true });
    await a.run("hi");
    await a.close();
    const b = await agent.session({ id: "t1" });
    await b.close();
    assert.deepEqual(events, ["session.opened:t1", "session.closed:t1", "session.opened:t1", "session.closed:t1"]);
    assert.deepEqual(restored, [false, true]);
    await agent.dispose();
  });

  it("fork_and_child_handles_are_counted", async () => {
    let sessionsApi: { open(options: { parent: { sessionId: string } }): Promise<{ id: string; close(): Promise<void> }> } | undefined;
    const { agent, events } = await watched({ extra: (api) => void (sessionsApi = api.sessions as never) });
    const parent = await agent.session({ id: "p", create: true });
    await parent.run("hi");

    // Fork: a second handle of the fork's id keeps it open after the fork handle closes.
    const forked = await parent.fork();
    const forkAgain = await agent.session({ id: forked.id });
    events.length = 0;
    await forked.close();
    assert.deepEqual(events, [], "the fork's id still has a handle");
    await forkAgain.close();
    assert.deepEqual(events, [`session.closed:${forked.id}`]);

    // Child: a child handle and a second handle of the child's id count as two.
    const child = await (sessionsApi as NonNullable<typeof sessionsApi>).open({ parent: { sessionId: "p" } });
    const childAgain = await agent.session({ id: child.id });
    events.length = 0;
    await childAgain.close();
    assert.deepEqual(events, [], "the child handle is still open");
    await parent.close();
    assert.deepEqual(events, [`session.closed:${child.id}`, "session.closed:p"], "the parent closes its child first");
    await agent.dispose();
  });
});
