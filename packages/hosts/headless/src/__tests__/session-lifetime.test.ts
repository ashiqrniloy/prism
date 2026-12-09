import { expect, test } from "bun:test";
import { type Agent, type AgentEvent, createAgent, createMemorySessionStore, providerTextDelta, type Session } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { continueInterrupted, createResumeAuthority, routeHostUi } from "../index.js";
import { build } from "./fixtures/agent.js";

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

const drain = async (events: AsyncIterable<AgentEvent>) => {
  const seen: AgentEvent[] = [];
  for await (const event of events) seen.push(event);
  return seen;
};

/** A suspended session whose own handle is already closed, as a host leaves it between requests. */
async function suspended() {
  const built = await build();
  const session = await built.agent.session();
  const result = await session.run("deploy");
  expect(result.status).toBe("suspended");
  await session.close();
  return {
    ...built,
    id: session.id,
    approvalId: result.pending?.[0]?.approvalId ?? "",
    open: countHandles(built.agent),
    authority: createResumeAuthority(built.agent),
  };
}

test("headless_resume_closes_its_handle", async () => {
  const { agent, id, approvalId, open, authority, executed } = await suspended();
  const events = await drain(authority.resume(id, [{ approvalId, outcome: "allow_once" }]));
  expect(events.at(-1)?.type).toBe("run.completed");
  expect(executed()).toBe(1);
  expect(open()).toBe(0);
  await agent.dispose();
});

test("headless_resume_when_answered_closes_its_reader", async () => {
  const { agent, id, open, authority } = await suspended();
  const unavailable = routeHostUi([{ name: "channel", ui: { request: async () => ({ status: "unavailable" }) as never } }], {
    resumeAuthority: authority,
  });
  expect((await unavailable.resumeWhenAnswered({ id } as Session)).status).toBe("unavailable");
  expect(open()).toBe(0);

  const router = routeHostUi([{ name: "channel", ui: { request: async () => ({ status: "answered", value: true }) as never } }], {
    resumeAuthority: authority,
  });
  const result = await router.resumeWhenAnswered({ id } as Session);
  if (result.status !== "resumed") throw new Error(result.status);
  expect(open()).toBe(0);
  expect((await drain(result.events)).at(-1)?.type).toBe("run.completed");
  expect(open()).toBe(0);
  expect(await router.resumeWhenAnswered({ id } as Session)).toEqual({ status: "already_resolved" });
  expect(open()).toBe(0);
  await agent.dispose();
});

test("headless_recovery_closes_each_handle", async () => {
  const agent = await createAgent({
    id: "recover-lifetime",
    model: { provider: "mock", model: "test" },
    slots: { store: createMemorySessionStore() },
    packages: [mockProvider([[{ type: "error", error: { message: "boom" } }], [providerTextDelta("done"), { type: "done" }]])],
  });
  const broken = await agent.session();
  await broken.run("do the thing").catch(() => undefined);
  await broken.close();
  const open = countHandles(agent);
  const startedAt = new Date().toISOString();
  const outcomes = await continueInterrupted(agent, [
    { sessionId: broken.id, runId: "r-1", startedAt },
    { sessionId: "gone", runId: "r-2", startedAt },
  ]);
  expect(outcomes.map((outcome) => outcome.status)).toEqual(["continued", "skipped"]);
  expect(open()).toBe(0);
  await agent.dispose();
});
