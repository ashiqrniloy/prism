import { describe, test } from "bun:test";
import assert from "node:assert/strict";
import type { AgentEvent, EventOrigin, JsonObject, PendingDecision } from "@arnilo/prism";
import type { A2AStreamResponse, A2ATask } from "../codec.js";
import type { A2ATransport } from "../connect.js";
import { resolveA2ALimits } from "../limits.js";
import { type A2AContextState, createA2ASession } from "../proxy.js";

const origin: EventOrigin = {
  kind: "external",
  agent: "peer",
  agentId: "peer",
  vendor: "a2a",
  remote: "x",
  depth: 0,
  executedBy: "external",
};
const pending = {
  approvalId: "ap-1",
  kind: "tool_approval",
  scope: { toolName: "publish" },
  reason: "publish?",
} as unknown as PendingDecision;

type Script = {
  readonly calls?: Record<string, (params: JsonObject) => unknown>;
  readonly streams: (() => AsyncGenerator<A2AStreamResponse>)[];
};

/** A transport that plays one scripted stream per `stream()` call, and answers `call()` from `calls`. */
function fakeTransport(script: Script): A2ATransport & { readonly methods: string[] } {
  const methods: string[] = [];
  let next = 0;
  return {
    methods,
    async call(method, params) {
      methods.push(method);
      const handler = script.calls?.[method];
      if (!handler) throw new Error(`unexpected ${method}`);
      return handler(params);
    },
    stream(method) {
      methods.push(method);
      const play = script.streams[next++];
      if (!play) throw new Error(`unexpected stream ${method}`);
      return play();
    },
  };
}

function session(transport: A2ATransport, state: A2AContextState) {
  return createA2ASession({ transport, origin, streaming: true, limits: resolveA2ALimits(), scrub: (text) => text }, state, () => {})
    .session;
}

const collect = async (events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> => {
  const out: AgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
};

const task = (state: A2ATask["status"]["state"], artifacts?: A2ATask["artifacts"]): A2ATask => ({
  id: "task-1",
  contextId: "ctx",
  status: { state, timestamp: "2026-12-17T00:00:00.000Z" },
  ...(artifacts ? { artifacts } : {}),
});
const status = (state: A2ATask["status"]["state"]): A2AStreamResponse => ({
  statusUpdate: { taskId: "task-1", contextId: "ctx", status: { state, timestamp: "2026-12-17T00:00:00.000Z" } },
});
const delta = (text: string, append: boolean): A2AStreamResponse => ({
  artifactUpdate: { taskId: "task-1", contextId: "ctx", artifact: { artifactId: "response-1", parts: [{ text }] }, append },
});

describe("connectA2A proxy (plan 262 Task 9)", () => {
  test("failed_resume_keeps_the_pending_task", async () => {
    const transport = fakeTransport({
      streams: [
        async function* () {
          throw new TypeError("fetch failed");
        },
        async function* () {
          yield { task: task("TASK_STATE_WORKING") };
          yield status("TASK_STATE_COMPLETED");
        },
      ],
    });
    const state: A2AContextState = { contextId: "ctx", task: { id: "task-1", pending: [pending] }, messages: [] };
    const proxy = session(transport, state);
    const first = await collect(proxy.resume([{ approvalId: "ap-1", outcome: "allow_once" }]));
    assert.equal(first.at(-1)?.type, "run.failed");
    assert.equal(state.task?.id, "task-1", "a transport error leaves the pending task set");
    const second = await collect(proxy.resume([{ approvalId: "ap-1", outcome: "allow_once" }]));
    assert.equal(second.at(-1)?.type, "run.completed");
    assert.equal(state.task, undefined, "a final state clears it");
  });

  test("final_text_prefers_terminal_artifacts", async () => {
    const full = "hello from the agent";
    const transport = fakeTransport({
      calls: {
        // The recovery read sees the task still working (the open artifact is not in a snapshot yet);
        // the read after the terminal status sees the closed artifact.
        GetTask: (() => {
          let reads = 0;
          return () =>
            ++reads === 1
              ? task("TASK_STATE_WORKING")
              : task("TASK_STATE_COMPLETED", [{ artifactId: "response-1", parts: [{ text: full }] }]);
        })(),
      },
      streams: [
        // Cut at maxStreamMs after the first delta.
        async function* () {
          yield { task: task("TASK_STATE_WORKING") };
          yield delta("hello ", false);
        },
        // SubscribeToTask: "from the " was sent while no stream was open.
        async function* () {
          yield { task: task("TASK_STATE_WORKING") };
          yield delta("agent", true);
          yield status("TASK_STATE_COMPLETED");
        },
      ],
    });
    const result = await session(transport, { contextId: "ctx", messages: [] }).run("hi");
    assert.equal(result.status, "completed");
    assert.equal(result.text, full);
    assert.deepEqual(transport.methods, ["SendStreamingMessage", "GetTask", "SubscribeToTask", "GetTask"]);
  });

  test("a resumed segment does not repeat the artifacts the earlier run reported", async () => {
    const transport = fakeTransport({
      streams: [
        async function* () {
          yield { task: task("TASK_STATE_WORKING", [{ artifactId: "response-0", parts: [{ text: "before " }] }]) };
          yield delta("after", false);
          yield {
            task: task("TASK_STATE_COMPLETED", [
              { artifactId: "response-0", parts: [{ text: "before " }] },
              { artifactId: "response-1", parts: [{ text: "after" }] },
            ]),
          };
        },
      ],
    });
    const state: A2AContextState = { contextId: "ctx", task: { id: "task-1", pending: [pending] }, messages: [] };
    const events = await collect(session(transport, state).resume([{ approvalId: "ap-1", outcome: "allow_once" }]));
    const completed = events.find((event) => event.type === "message.completed");
    assert.deepEqual(completed?.type === "message.completed" ? completed.message.content : [], [{ type: "text", text: "after" }]);
  });
});
