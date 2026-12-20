import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { EventType } from "@ag-ui/core";
import {
  type Agent,
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  providerDone,
  providerTextDelta,
  type SessionStore,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { createAgUiHandler } from "../index.js";

// Plan 262 Task 4 (HP-06): a resume's interrupts come from the thread's durable `suspended_run` entry.

const authorization = { ownership: { userId: "user-1" } };

function body(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    threadId: "thread-1",
    runId: "run-1",
    state: {},
    messages: [{ id: "user-1", role: "user", content: "hello" }],
    tools: [],
    context: [],
    forwardedProps: {},
    ...overrides,
  });
}

function request(value: string) {
  return new Request("https://example.test/ag-ui", { method: "POST", headers: { "content-type": "application/json" }, body: value });
}

async function events(response: Response) {
  return (await response.text())
    .trim()
    .split("\n\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

/** One "deployment": each `build()` is a process over the same store. The first model turn asks for a gated tool. */
function deployment(gatedTurns = 1) {
  const store: SessionStore = createMemorySessionStore();
  const executed: string[] = [];
  let turn = 0;
  const build = (): Promise<Agent> =>
    createAgent({
      id: "interrupts-agent",
      model: { provider: "mock", model: "mock" },
      slots: { store },
      packages: [
        providerPackage("test-provider", [
          {
            id: "mock",
            async *generate() {
              if (++turn <= gatedTurns) {
                yield { type: "tool_call" as const, call: toolCallContent(`call-${turn}`, "publish_draft", { path: "a.txt" }) };
              } else yield providerTextDelta("published");
              yield providerDone();
            },
          },
        ]),
      ],
      hooks: askEveryTool(),
      tools: {
        add: [
          {
            name: "publish_draft",
            parameters: { type: "object" },
            execute: (_args, context) => {
              executed.push(context.toolCallId);
              return { toolCallId: context.toolCallId, name: "publish_draft", value: "published" };
            },
          },
        ],
      },
    });
  return { build, executed };
}

async function suspend(handler: ReturnType<typeof createAgUiHandler>): Promise<string> {
  const start = await events(await handler(request(body())));
  const finish = start.at(-1) as { outcome?: { type?: string; interrupts?: Array<{ id: string }> } } | undefined;
  assert.equal(finish?.outcome?.type, "interrupt");
  const id = finish?.outcome?.interrupts?.[0]?.id;
  assert.ok(id, "the suspension carries one interrupt");
  return id;
}

const resumeBody = (interruptId: string) =>
  body({ runId: "run-2", resume: [{ interruptId, status: "resolved", payload: { outcome: "allow_once" } }] });

describe("AG-UI durable interrupts", () => {
  it("ag_ui_resume_works_on_a_new_handler_instance", async () => {
    const { build, executed } = deployment();
    const first = await build();
    const before = createAgUiHandler(first, { authorize: () => authorization });
    const interruptId = await suspend(before);
    // The process restarts: the old handler and agent are gone; a new pair serves the same store.
    await before.close();
    await first.dispose();
    const after = createAgUiHandler(await build(), { authorize: () => authorization });
    const response = await after(request(resumeBody(interruptId)));
    assert.equal(response.status, 200);
    const resumed = await events(response);
    assert.equal(resumed.at(-1)?.type, EventType.RUN_FINISHED);
    assert.ok(resumed.some((event) => event.type === EventType.TEXT_MESSAGE_CONTENT && event.delta === "published"));
    assert.deepEqual(executed, ["call-1"]);
    // The suspension was consumed: a second resume of the same interrupt no longer matches.
    const again = await after(request(resumeBody(interruptId)));
    assert.equal(again.status, 400);
    await after.close();
  });

  it("ag_ui_resume_with_wrong_interrupt_id_is_400", async () => {
    const { build, executed } = deployment();
    const handler = createAgUiHandler(await build(), { authorize: () => authorization });
    const interruptId = await suspend(handler);
    for (const wrong of ["other-run:1:0", `${interruptId}0`, interruptId.replace(/:\d+$/, ":1")]) {
      const response = await handler(request(resumeBody(wrong)));
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), {
        error: { code: "ERR_PRISM_AG_UI_INPUT", message: "Resume does not match the pending interrupt" },
      });
    }
    // A repeated id in one batch is refused too.
    const repeated = await handler(
      request(
        body({
          runId: "run-2",
          resume: [
            { interruptId, status: "resolved", payload: { outcome: "allow_once" } },
            { interruptId, status: "cancelled" },
          ],
        }),
      ),
    );
    assert.equal(repeated.status, 400);
    assert.deepEqual(executed, []);
    // The stored suspension is untouched by the refusals.
    assert.equal((await handler(request(resumeBody(interruptId)))).status, 200);
    await handler.close();
  });

  it("ag_ui_keeps_no_per_suspension_state", async () => {
    const { build, executed } = deployment();
    // A short idle timeout: once the stream ends the thread handle is closed, so the handler holds nothing for it.
    const handler = createAgUiHandler(await build(), { authorize: () => authorization, limits: { idleSessionMs: 20 } });
    const interruptId = await suspend(handler);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const resumed = await events(await handler(request(resumeBody(interruptId))));
    assert.equal(resumed.at(-1)?.type, EventType.RUN_FINISHED);
    assert.deepEqual(executed, ["call-1"]);
    await handler.close();
  });

  // Plan 262 Task 5 (HP-12): a resume uses the same run options as the first run.
  it("resume_uses_the_first_runs_options", async () => {
    const { build, executed } = deployment(2);
    const agent = await build();
    const calls: Array<{ method: string; options: Record<string, unknown> }> = [];
    const open = agent.session.bind(agent);
    Object.assign(agent, {
      session: async (...args: Parameters<Agent["session"]>) => {
        const session = await open(...args);
        for (const method of ["stream", "resume"] as const) {
          const original = session[method].bind(session) as (input: unknown, options: Record<string, unknown>) => unknown;
          Object.assign(session, {
            [method]: (input: unknown, options: Record<string, unknown>) => {
              calls.push({ method, options });
              return original(input, options);
            },
          });
        }
        return session;
      },
    });
    const handler = createAgUiHandler(agent, { authorize: () => authorization, limits: { maxQueuedEvents: 77 } });
    const interruptId = await suspend(handler);
    const resumed = await events(await handler(request(resumeBody(interruptId))));
    // The second approval suspends the resumed run exactly as the first one did: a second interrupt, not a denial.
    const finish = resumed.at(-1) as { outcome?: { type?: string; interrupts?: Array<{ id: string; toolCallId?: string }> } };
    assert.equal(finish.outcome?.type, "interrupt");
    assert.equal(finish.outcome?.interrupts?.[0]?.toolCallId, "call-2");
    assert.deepEqual(executed, ["call-1"]);
    assert.deepEqual(
      calls.map(({ method }) => method),
      ["stream", "resume"],
    );
    for (const { options } of calls) {
      assert.equal(options.interactive, false);
      assert.equal(options.maxQueuedEvents, 77);
      assert.equal(options.overflow, "coalesce");
    }
    await handler.close();
  });
});
