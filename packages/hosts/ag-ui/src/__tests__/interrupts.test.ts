import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { HttpAgent } from "@ag-ui/client";
import { EventType } from "@ag-ui/core";
import {
  type Agent,
  type AgentConfig,
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  createSecretRedactor,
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
function deployment(gatedTurns = 1, before = "", calls = 1, hooks: AgentConfig["hooks"] = askEveryTool()) {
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
                if (before) yield providerTextDelta(before);
                for (let n = 0; n < calls; n += 1) {
                  yield { type: "tool_call" as const, call: toolCallContent(`call-${turn + n}`, "publish_draft", { path: "a.txt" }) };
                }
              } else yield providerTextDelta("published");
              yield providerDone();
            },
          },
        ]),
      ],
      hooks,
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
    for (const wrong of ["other-run:1:0", `${interruptId}0`, interruptId.slice(0, -1)]) {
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

  it("interrupt_carries_redacted_arguments_or_says_why_not", async () => {
    const metadataOf = async (options: Parameters<typeof createAgUiHandler>[1]) => {
      const { build } = deployment();
      const handler = createAgUiHandler(await build(), { authorize: () => authorization, ...options });
      const start = await events(await handler(request(body())));
      await handler.close();
      const { outcome } = start.at(-1) as { outcome: { interrupts: { metadata: Record<string, unknown> }[] } };
      return outcome.interrupts[0]?.metadata ?? {};
    };
    assert.equal((await metadataOf({})).arguments, '{\n  "path": "a.txt"\n}');
    const redacted = await metadataOf({ redactor: createSecretRedactor(["a.txt"]) });
    assert.equal(redacted.arguments, '{\n  "path": "[REDACTED]"\n}');
    const withheld = await metadataOf({ approvalArguments: false });
    assert.equal("arguments" in withheld, false);
    assert.equal(withheld.argumentsOmitted, "withheld");
    // The interrupt event has a byte limit of its own; the arguments give way, not the interrupt.
    const small = await metadataOf({ limits: { maxEventBytes: 1_500 } });
    assert.equal("arguments" in small, false);
    assert.equal(small.argumentsOmitted, "too_long");
  });

  it("held_interrupt_names_its_holder_and_survives_an_allow", async () => {
    const { build, executed } = deployment(1, "", 1, (hooks) => hooks.on("tool.call", () => ({ hold: "needs two leads" })));
    const handler = createAgUiHandler(await build(), { authorize: () => authorization });
    let id = await suspend(handler);
    for (const outcome of ["allow_once", "allow_for_run"]) {
      const resumed = await events(
        await handler(request(body({ runId: `r-${outcome}`, resume: [{ interruptId: id, status: "resolved", payload: { outcome } }] }))),
      );
      const { outcome: end } = resumed.at(-1) as {
        outcome: { type: string; interrupts: { id: string; metadata: { heldBy?: string[] }; responseSchema: unknown }[] };
      };
      assert.equal(end.type, "interrupt");
      assert.deepEqual(end.interrupts[0]?.metadata.heldBy, ["host"]);
      assert.equal(JSON.stringify(end.interrupts[0]?.responseSchema).includes("allow_for_run"), false);
      id = end.interrupts[0]?.id ?? "";
    }
    assert.deepEqual(executed, []);
    await handler.close();
  });

  it("a_check_delivered_twice_does_not_answer_the_next_ask", async () => {
    let held = true;
    const { build, executed } = deployment(1, "", 1, (hooks) =>
      hooks.on("tool.call", () => (held ? { hold: "needs two leads" } : { ask: "publish to prod?" })),
    );
    const handler = createAgUiHandler(await build(), { authorize: () => authorization });
    const interruptOf = (list: Awaited<ReturnType<typeof events>>) =>
      (list.at(-1) as { outcome?: { interrupts?: { id: string; reason: string }[] } }).outcome?.interrupts?.[0];
    const second = interruptOf(await events(await handler(request(resumeBody(await suspend(handler))))));
    held = false;
    const asked = interruptOf(await events(await handler(request(resumeBody(second?.id ?? "")))));
    assert.equal(asked?.reason, "publish to prod?");
    assert.notEqual(asked?.id, second?.id);
    assert.equal((await handler(request(resumeBody(second?.id ?? "")))).status, 400);
    assert.deepEqual(executed, []);
    assert.equal((await handler(request(resumeBody(asked?.id ?? "")))).status, 200);
    await handler.close();
  });

  it("ag_ui_client_resumes_and_keeps_chatting", async () => {
    const { build, executed } = deployment();
    const handler = createAgUiHandler(await build(), { authorize: () => authorization });
    const client = new HttpAgent({
      url: "https://example.test/ag-ui",
      threadId: "thread-1",
      fetch: (url, init) => handler(new Request(url, init)),
    });
    client.addMessage({ id: "user-1", role: "user", content: "hello" });
    await client.runAgent();
    const [interrupt] = client.pendingInterrupts;
    assert.ok(interrupt);
    await client.runAgent({ resume: [{ interruptId: interrupt.id, status: "resolved", payload: { outcome: "allow_once" } }] });
    assert.deepEqual(executed, ["call-1"]);
    assert.equal(client.pendingInterrupts.length, 0);
    // The client sends back the state it was given.
    assert.ok(Object.keys(client.state as object).length > 0);
    client.addMessage({ id: "user-2", role: "user", content: "again" });
    await client.runAgent();
    const replies = client.messages.filter((message) => message.role === "assistant" && message.content);
    assert.deepEqual(
      replies.map((message) => message.content),
      ["published", "published"],
    );
    await handler.close();
  });

  it("resumed_messages_get_their_own_ids", async () => {
    const { build } = deployment(1, "Let me publish.");
    const handler = createAgUiHandler(await build(), { authorize: () => authorization });
    const first = await events(await handler(request(body())));
    const { outcome } = first.at(-1) as { outcome: { interrupts: { id: string }[] } };
    const resumed = await events(await handler(request(resumeBody(outcome.interrupts[0]?.id ?? ""))));
    assert.equal(resumed[0]?.type, EventType.RUN_STARTED);
    assert.equal(resumed.filter((event) => event.type === EventType.RUN_STARTED).length, 1);
    const ids = [first, resumed].map((list) => list.find((event) => event.type === EventType.TEXT_MESSAGE_START)?.messageId);
    assert.ok(ids[0] && ids[1]);
    assert.notEqual(ids[0], ids[1]);
    await handler.close();
  });

  it("ag_ui_client_gets_the_reply_after_a_denial", async () => {
    const { build, executed } = deployment();
    const handler = createAgUiHandler(await build(), { authorize: () => authorization });
    const interruptId = await suspend(handler);
    const denied = await events(await handler(request(body({ runId: "run-2", resume: [{ interruptId, status: "cancelled" }] }))));
    assert.equal(denied[0]?.type, EventType.RUN_STARTED);
    assert.deepEqual((denied[1] as { snapshot?: unknown }).snapshot, { prism: { run: { status: "denied" } } });
    assert.equal(denied.at(-1)?.type, EventType.RUN_FINISHED);
    assert.deepEqual(executed, []);
    await handler.close();
    // The same through the protocol's own client, with one call allowed and one denied.
    const mixed = deployment(1, "", 2);
    const serving = createAgUiHandler(await mixed.build(), { authorize: () => authorization });
    const client = new HttpAgent({
      url: "https://example.test/ag-ui",
      threadId: "thread-1",
      fetch: (url, init) => serving(new Request(url, init)),
    });
    client.addMessage({ id: "user-1", role: "user", content: "hello" });
    await client.runAgent();
    const outcomes = ["allow_once", "reject_once"];
    assert.equal(client.pendingInterrupts.length, 2);
    await client.runAgent({
      resume: client.pendingInterrupts.map(({ id }, index) => ({
        interruptId: id,
        status: "resolved" as const,
        payload: { outcome: outcomes[index] },
      })),
    });
    assert.equal(mixed.executed.length, 1);
    assert.equal(client.messages.filter((message) => message.role === "assistant").at(-1)?.content, "published");
    await serving.close();
  });

  it("client_state_of_its_own_is_still_refused", async () => {
    const { build } = deployment(0);
    const agent = await build();
    const plain = createAgUiHandler(agent, { authorize: () => authorization });
    assert.equal((await plain(request(body({ state: { selected: "x" } })))).status, 400);
    assert.equal((await plain(request(body({ state: { prism: { run: { status: "suspended" } } } })))).status, 200);
    await plain.close();
    const projecting = createAgUiHandler(agent, {
      authorize: () => authorization,
      projection: { stateSnapshot: () => ({ selected: "x" }) },
    });
    assert.equal((await projecting(request(body({ threadId: "thread-2", state: { selected: "x" } })))).status, 200);
    await projecting.close();
  });
});
