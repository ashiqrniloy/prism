import { describe, expect, test } from "bun:test";
import { type Agent, createAgent, createMemorySessionStore, providerDone, providerTextDelta, type Session } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { type AgUiLimitOptions, createAgUiHandler } from "../index.js";

/** Counts the handles `agent.session()` hands out that are not closed yet (plan 247 Task 4, HP-01). */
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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await sleep(5);
  }
}

async function setup(limits: AgUiLimitOptions = {}) {
  const agent = await createAgent({
    id: "registry-agent",
    model: { provider: "mock", model: "mock" },
    slots: { store: createMemorySessionStore() },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate() {
            yield providerTextDelta("hello");
            yield providerDone();
          },
        },
      ]),
    ],
  });
  const open = countHandles(agent);
  const handler = createAgUiHandler(agent, { authorize: () => ({ ownership: { userId: "u1" } }), limits });
  let run = 0;
  const post = (threadId: string, signal?: AbortSignal) =>
    handler(
      new Request("https://example.test/ag-ui", {
        method: "POST",
        headers: { "content-type": "application/json" },
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
          threadId,
          runId: `run-${++run}`,
          state: {},
          messages: [{ id: `m-${run}`, role: "user", content: "hello" }],
          tools: [],
          context: [],
          forwardedProps: {},
        }),
      }),
    );
  return { agent, open, handler, post };
}

const errorCode = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code;

describe("AG-UI thread session registry (plan 247 Task 4)", () => {
  test("agui_requests_on_one_thread_share_one_handle", async () => {
    const { agent, open, handler, post } = await setup({ idleSessionMs: 40 });
    for (let i = 0; i < 20; i++) {
      const response = await post("t1");
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("RUN_FINISHED");
    }
    expect(open()).toBe(1);
    await handler.close();
    await agent.dispose();
  });

  test("agui_idle_handle_is_closed", async () => {
    const { agent, open, handler, post } = await setup({ idleSessionMs: 40 });
    await (await post("t1")).text();
    expect(open()).toBe(1);
    await until(() => open() === 0);
    // The next request reopens the thread from the store.
    expect((await (await post("t1")).text()).includes("RUN_FINISHED")).toBe(true);
    expect(open()).toBe(1);
    await handler.close();
    await agent.dispose();
  });

  test("agui_lru_handle_is_closed_at_cap", async () => {
    const { agent, open, handler, post } = await setup({ maxOpenSessions: 2 });
    await (await post("t1")).text();
    await (await post("t2")).text();
    await (await post("t1")).text(); // t2 is now the least recently used
    await (await post("t3")).text();
    expect(open()).toBe(2);
    // Every held handle busy (responses not read yet): no room.
    const busyA = await post("t1");
    const busyB = await post("t3");
    const refused = await post("t4");
    expect(refused.status).toBe(429);
    expect(await errorCode(refused)).toBe("ERR_PRISM_AG_UI_OVERLOADED");
    expect(open()).toBe(2);
    await busyA.text();
    await busyB.text();
    expect((await post("t4")).status).toBe(200);
    await handler.close();
    await agent.dispose();
  });

  test("agui_busy_thread_answers_409", async () => {
    const { agent, handler, post } = await setup();
    const first = await post("t1");
    const second = await post("t1");
    expect(second.status).toBe(409);
    expect(await errorCode(second)).toBe("ERR_PRISM_AG_UI_BUSY");
    await first.text();
    const third = await post("t1");
    expect(third.status).toBe(200);
    await third.text();
    await handler.close();
    await agent.dispose();
  });

  test("agui_abandoned_response_returns_its_handle", async () => {
    const { agent, handler, post } = await setup();
    const controller = new AbortController();
    const abandoned = await post("t1", controller.signal);
    expect(abandoned.status).toBe(200);
    controller.abort();
    await sleep(20); // the aborted run unwinds, then the handle returns
    const next = await post("t1");
    expect(next.status).toBe(200);
    await next.text();
    await handler.close();
    await agent.dispose();
  });

  test("agui_close_closes_every_handle", async () => {
    const { agent, open, handler, post } = await setup();
    await (await post("t1")).text();
    await (await post("t2")).text();
    const running = await post("t3");
    expect(open()).toBe(3);
    await handler.close();
    expect(open()).toBe(0);
    await running.text().catch(() => "");
    const after = await post("t1");
    expect(after.status).toBe(503);
    expect(await errorCode(after)).toBe("ERR_PRISM_AG_UI_CLOSED");
    await agent.dispose();
  });
});
