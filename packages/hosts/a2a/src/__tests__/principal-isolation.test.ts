import { describe, it } from "bun:test";
import assert from "node:assert/strict";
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
import { type A2AAgentCard, type A2AAuthorization, PRISM_DECISIONS_EXTENSION, type ServeA2AOptions, serveA2A } from "../index.js";

// Plan 247 Task 7 (HP-S2): `authorize` returns principals only, and no `ownershipFor` is set.

const ENDPOINT = "https://agents.example.test/a2a";
const card: A2AAgentCard = {
  name: "Reviewer",
  description: "Reviews diffs.",
  version: "1.0.0",
  supportedInterfaces: [{ url: ENDPOINT, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  skills: [{ id: "review", name: "Review", description: "Reviews a diff.", tags: ["code"] }],
};

/** Principals only: no `ownership` in the authorization. */
function byBearer({ request }: { request: Request }): A2AAuthorization | false {
  const user = request.headers.get("authorization")?.replace(/^Bearer /, "");
  return user === "alice" || user === "bob" ? { principal: { kind: "user", id: user } } : false;
}

let seq = 0;
function rpc(method: string, params: unknown, user: string): Request {
  return new Request(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", "a2a-version": "1.0", authorization: `Bearer ${user}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }),
  });
}

function send(text: string, contextId: string) {
  return { message: { messageId: `m-${++seq}`, role: "ROLE_USER", parts: [{ text }], contextId } };
}

async function body(response: Response): Promise<{ result?: any; error?: { code: number; message: string } }> {
  return (await response.json()) as never;
}

function textAgent(store: SessionStore): Promise<Agent> {
  return createAgent({
    id: "a2a-scope",
    model: { provider: "mock", model: "mock" },
    slots: { store },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate() {
            yield providerTextDelta("alice's secret");
            yield providerDone();
          },
        },
      ]),
    ],
  });
}

function approvalAgent(store: SessionStore, executed: string[], turns: { n: number }): Promise<Agent> {
  return createAgent({
    id: "a2a-scope-approvals",
    model: { provider: "mock", model: "mock" },
    slots: { store },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate() {
            if (++turns.n % 2 === 1) {
              yield { type: "tool_call" as const, call: toolCallContent(`call-${turns.n}`, "publish_draft", { path: "a.txt" }) };
              yield providerDone();
              return;
            }
            yield providerTextDelta("published");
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
}

function serve(agent: Agent, extra: Partial<ServeA2AOptions> = {}) {
  return serveA2A(agent, { card, authorize: byBearer, ...extra });
}

describe("serveA2A principal-derived ownership", () => {
  it("a2a_evicted_context_is_not_adoptable", async () => {
    const handle = serve(await textAgent(createMemorySessionStore()), { limits: { maxContexts: 2 } });
    const task = (await body(await handle(rpc("SendMessage", send("remember this", "ctx-alice"), "alice")))).result.task;
    assert.equal(task.status.state, "TASK_STATE_COMPLETED");
    // Bob opens two contexts: Alice's context is evicted from the process.
    for (const contextId of ["ctx-b1", "ctx-b2"]) {
      assert.equal((await body(await handle(rpc("SendMessage", send("hi", contextId), "bob")))).error, undefined);
    }
    const read = await body(await handle(rpc("GetTask", { id: task.id, historyLength: 10 }, "bob")));
    assert.equal(read.error?.code, -32001);
    const adopt = await body(await handle(rpc("SendMessage", send("what was it?", "ctx-alice"), "bob")));
    assert.notEqual(adopt.result?.task?.status?.state, "TASK_STATE_COMPLETED");
    assert.equal(adopt.error?.code, -32001);
    // Alice still reads her own context after the eviction.
    const own = await body(await handle(rpc("GetTask", { id: task.id, historyLength: 10 }, "alice")));
    assert.equal(own.error, undefined);
    assert.match(JSON.stringify(own.result.history), /alice's secret/);
    await handle.close();
  });

  it("a2a_pending_decision_after_restart_is_not_answerable_by_another_principal", async () => {
    const store = createMemorySessionStore();
    const executed: string[] = [];
    const turns = { n: 0 };
    const first = serve(await approvalAgent(store, executed, turns));
    const task = (await body(await first(rpc("SendMessage", send("publish", "ctx-r"), "alice")))).result.task;
    assert.equal(task.status.state, "TASK_STATE_INPUT_REQUIRED");
    const approvalId = task.status.message.parts[0].data.approvalId;
    await first.close();

    const second = serve(await approvalAgent(store, executed, turns));
    const decide = (user: string) =>
      second(
        rpc(
          "SendMessage",
          {
            message: {
              messageId: `m-${++seq}`,
              role: "ROLE_USER",
              taskId: task.id,
              extensions: [PRISM_DECISIONS_EXTENSION],
              parts: [{ data: { decisions: [{ approvalId, outcome: "allow_once" }] } }],
            },
          },
          user,
        ),
      );
    assert.equal((await body(await second(rpc("GetTask", { id: task.id }, "bob")))).error?.code, -32001);
    assert.equal((await body(await decide("bob"))).error?.code, -32001);
    assert.deepEqual(executed, []);
    const resumed = await body(await decide("alice"));
    assert.equal(resumed.result.task.status.state, "TASK_STATE_COMPLETED");
    assert.equal(executed.length, 1);
    await second.close();
  });

  it("a2a_explicit_shared_ownership_keeps_sharing", async () => {
    const handle = serve(await textAgent(createMemorySessionStore()), { limits: { maxContexts: 2 }, ownershipFor: () => ({}) });
    await handle(rpc("SendMessage", send("remember this", "ctx-alice"), "alice"));
    for (const contextId of ["ctx-b1", "ctx-b2"]) await handle(rpc("SendMessage", send("hi", contextId), "bob"));
    // Once evicted, the unscoped context is open to whoever names it first.
    const adopt = await body(await handle(rpc("SendMessage", send("what was it?", "ctx-alice"), "bob")));
    assert.equal(adopt.error, undefined);
    assert.equal(adopt.result.task.status.state, "TASK_STATE_COMPLETED");
    await handle.close();
  });
});
