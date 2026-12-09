/**
 * Plan 243 Task 2: every tool call the kernel ingests from a provider has an id unique within its session. A
 * provider id that is new to the run is kept; a repeated one becomes `call_<uuid>` with the provider's id in
 * `providerId`, and the codecs send the provider's id back on the wire for the call and its results.
 */

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type AgentEvent,
  askEveryTool,
  type Compactor,
  createAgent,
  createMemorySessionStore,
  createMemoryToolEffectStore,
  createSessionEntry,
  type Decision,
  type JsonObject,
  type LoopStrategy,
  type Message,
  type ModelProvider,
  type ProviderEvent,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
  type RunResult,
  type ToolCallContent,
  type ToolDefinition,
  toolCallContent,
} from "../index.js";
import { anthropicMessagesBody, openAIChatBody, openAIResponsesBody, providerPackage, toWireToolCallIds } from "../provider-kit/index.js";

const MODEL = { provider: "mock", model: "demo" } as const;
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/** Plays `turns` in order (one array of events per provider turn), then answers with text; records each request. */
function scripted(turns: readonly (readonly ProviderEvent[])[], requests: ProviderRequest[] = []): ModelProvider {
  let turn = 0;
  return {
    id: "mock",
    async *generate(request) {
      requests.push(request);
      const events = turns[turn++];
      if (events) {
        yield* events;
      } else {
        yield providerTextDelta("finished");
      }
      yield providerDone();
    },
  };
}

const callEvent = (id: string, args: JsonObject = { value: "ok" }): ProviderEvent => ({
  type: "tool_call",
  call: toolCallContent(id, "write", args),
});

function harness(
  provider: ModelProvider,
  options: { readonly ask?: boolean; readonly loop?: LoopStrategy; readonly tool?: Partial<ToolDefinition> } = {},
) {
  const executed: { readonly id: string; readonly args: JsonObject }[] = [];
  const store = createMemorySessionStore();
  const build = () =>
    createAgent({
      id: "call-ids",
      model: MODEL,
      slots: { store, compaction: keepLast(1), ...(options.loop ? { loop: options.loop } : {}) },
      ...(options.ask ? { hooks: askEveryTool() } : {}),
      packages: [providerPackage("p", [provider])],
      tools: {
        add: [
          {
            name: "write",
            parameters: { type: "object", properties: { value: { type: "string" } } },
            execute: async (args: JsonObject, context: { readonly toolCallId: string }) => {
              executed.push({ id: context.toolCallId, args });
              return { toolCallId: context.toolCallId, name: "write", value: "done" };
            },
            ...options.tool,
          },
        ],
      },
    });
  return { build, store, executed };
}

/** Keeps the last `keep` entries after a compaction entry. */
function keepLast(keep: number): Compactor {
  return {
    name: "keep-last",
    compact(context) {
      const through = context.entries.at(-keep - 1);
      const kept = context.entries.slice(-keep).map((entry) => entry.id);
      return {
        summary: "summary",
        entries: [
          createSessionEntry({
            sessionId: context.sessionId,
            kind: "compaction",
            summary: "summary",
            data: { throughEntryId: through?.id, keepEntryIds: kept },
          }),
        ],
      };
    },
  };
}

const storedCalls = (messages: readonly Message[]): ToolCallContent[] =>
  messages.flatMap((message) => message.content.filter((block): block is ToolCallContent => block.type === "tool_call"));

async function drain(stream: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

const decide = (result: RunResult): Decision[] =>
  (result.pending ?? []).map((pending) => ({ approvalId: pending.approvalId, outcome: "allow_once" as const }));

/** A custom per-run loop that reaches tools only through `executeTools`. */
const executeToolsLoop: LoopStrategy = {
  name: "execute-tools",
  revision: "1",
  state: "run",
  async run(run) {
    for (;;) {
      const turn = await run.turn();
      if (turn.toolCalls.length === 0) return;
      const results = await run.executeTools(turn.toolCalls);
      if (results.some((result) => result.error?.code === "approval_pending")) return;
    }
  },
};

describe("session-unique tool-call ids (plan 243 Task 2)", () => {
  for (const [label, loop] of [
    ["default loop", undefined],
    ["custom loop calling executeTools", executeToolsLoop],
  ] as const) {
    it(`repeated_provider_call_id_gets_a_new_session_id (${label})`, async () => {
      const { build, executed } = harness(scripted([[callEvent("call_0")], [callEvent("call_0")]]), loop ? { loop } : {});
      const session = await (await build()).session({ id: "s", create: true });
      const result = await session.run("go");
      assert.equal(result.status, "completed");
      const [first, second] = storedCalls(await session.messages());
      assert.equal(first?.id, "call_0");
      assert.equal(first?.providerId, undefined);
      assert.match(String(second?.id), /^call_[0-9a-f-]{36}$/);
      assert.equal(second?.providerId, "call_0");
      assert.deepEqual(
        executed.map((call) => call.id),
        ["call_0", second?.id],
      );
    });

    it(`allow_once_does_not_cover_a_later_call_with_the_same_provider_id (${label})`, async () => {
      // Probe kernel-run/p1b.ts case B: `call_0` on every turn, one `allow_once`.
      const { build, executed } = harness(scripted([[callEvent("call_0")], [callEvent("call_0")], [callEvent("call_0")]]), {
        ask: true,
        ...(loop ? { loop } : {}),
      });
      const session = await (await build()).session({ id: "s", create: true });
      const first = await session.run("go");
      assert.equal(first.status, "suspended");
      const events = await drain(session.resume(decide(first)));
      assert.equal(executed.length, 1, "one allow_once, one execution");
      const pending = events.filter((event) => event.type === "decision.pending");
      assert.equal(pending.length, 1, "the second call asks again");
      const asked = pending[0] as Extract<AgentEvent, { type: "decision.pending" }>;
      assert.notEqual(asked.decisions[0]?.toolCallId, "call_0", "the second call is a different call");
      assert.equal(executed[0]?.id, "call_0");
    });
  }

  it("same_turn_duplicate_provider_ids_are_two_calls", async () => {
    // The Ollama native shape: two calls in one frame, both `call_0_1`.
    const { build, executed } = harness(scripted([[callEvent("call_0_1", { value: "a" }), callEvent("call_0_1", { value: "b" })]]));
    const session = await (await build()).session({ id: "s", create: true });
    await session.run("go");
    assert.equal(executed.length, 2);
    assert.notEqual(executed[0]?.id, executed[1]?.id);
    const results = (await session.messages()).flatMap((message) =>
      message.content.flatMap((block) => (block.type === "tool_result" ? [block.toolCallId] : [])),
    );
    assert.deepEqual(results.sort(), executed.map((call) => call.id).sort());
  });

  it("unique_provider_ids_are_kept_unchanged", async () => {
    const { build } = harness(scripted([[callEvent("c1")], [callEvent("c2")]]));
    const session = await (await build()).session({ id: "s", create: true });
    await session.run("go");
    const calls = storedCalls(await session.messages());
    assert.deepEqual(
      calls.map((call) => call.id),
      ["c1", "c2"],
    );
    assert.ok(calls.every((call) => !("providerId" in call)));
  });

  it("delta_and_whole_call_share_one_assigned_id", async () => {
    const deltas: ProviderEvent[] = [
      { type: "tool_call_delta", index: 0, id: "call_0", name: "write", argumentsText: '{"value":' },
      // A Chat continuation chunk names no id.
      { type: "tool_call_delta", index: 0, argumentsText: '"ok"}' },
      callEvent("call_0"),
    ];
    const { build, executed } = harness(scripted([[callEvent("call_0")], deltas]));
    const session = await (await build()).session({ id: "s", create: true });
    const events = await drain(session.stream("go"));
    const second = storedCalls(await session.messages())[1];
    assert.ok(second && second.id !== "call_0");
    assert.equal(executed.length, 2, "the whole call after the deltas is not a second call");
    const shown = events.flatMap((event) =>
      event.type === "message.delta" && (event.content.type === "tool_call" || event.content.type === "tool_call_delta")
        ? [event.content]
        : [],
    );
    // Turn 1 shows `call_0`; every block of turn 2 shows the assigned id, never the raw one.
    assert.deepEqual(
      shown.map((block) => block.id),
      ["call_0", second.id, second.id, second.id],
    );
    assert.ok(shown.slice(1).every((block) => block.providerId === "call_0"));
  });

  it("chat_continuation_deltas_carry_the_assigned_id", async () => {
    const deltas: ProviderEvent[] = [
      { type: "tool_call_delta", index: 0, id: "call_0", name: "write", argumentsText: "{" },
      { type: "tool_call_delta", index: 0, argumentsText: '"value":"ok"' },
      { type: "tool_call_delta", index: 0, argumentsText: "}" },
    ];
    const { build, executed } = harness(scripted([[callEvent("call_0")], deltas]));
    const session = await (await build()).session({ id: "s", create: true });
    const events = await drain(session.stream("go"));
    const ids = events.flatMap((event) =>
      event.type === "message.delta" && event.content.type === "tool_call_delta" ? [event.content.id] : [],
    );
    const second = executed[1]?.id;
    assert.ok(second && second !== "call_0");
    assert.deepEqual(ids, [second, second, second]);
    // The call rebuilt from the deltas alone keeps the assigned id and the provider's.
    const rebuilt = storedCalls(await session.messages())[1];
    assert.equal(rebuilt?.id, second);
    assert.equal(rebuilt?.providerId, "call_0");
  });

  it("whole_call_after_deltas_is_not_duplicated", async () => {
    const { build, executed } = harness(
      scripted([[{ type: "tool_call_delta", index: 0, id: "c1", name: "write", argumentsText: '{"value":"ok"}' }, callEvent("c1")]]),
    );
    const session = await (await build()).session({ id: "s", create: true });
    await session.run("go");
    assert.deepEqual(
      executed.map((call) => call.id),
      ["c1"],
    );
    assert.deepEqual(
      storedCalls(await session.messages()).map((call) => call.id),
      ["c1"],
    );
  });

  it("host_input_tool_call_ids_join_the_set", async () => {
    const input: Message[] = [
      { role: "assistant", content: [{ type: "tool_call", id: "call_1", name: "write", arguments: {} }] },
      { role: "tool", content: [{ type: "tool_result", toolCallId: "call_1", name: "write", result: "host" }] },
      { role: "user", content: [{ type: "text", text: "go" }] },
    ];
    const { build, executed } = harness(scripted([[callEvent("call_1")]]));
    const session = await (await build()).session({ id: "s", create: true });
    await session.run(input);
    assert.equal(executed.length, 1);
    assert.notEqual(executed[0]?.id, "call_1");
    const calls = storedCalls(await session.messages());
    assert.equal(calls[0]?.id, "call_1", "the host's id is left as given");
    assert.equal(calls[1]?.providerId, "call_1");
  });

  it("calls_after_a_compaction_are_always_assigned", async () => {
    const requests: ProviderRequest[] = [];
    const { build, executed } = harness(scripted([[], [callEvent("fresh-1")]], requests));
    const session = await (await build()).session({ id: "s", create: true });
    await session.run("first");
    await session.compact();
    await session.run("second");
    const id = executed[0]?.id;
    assert.match(String(id), /^call_[0-9a-f-]{36}$/, "an id never seen in the snapshot is still assigned");
    // The kernel's request carries the kernel id; the wire carries the provider's for the call and its result.
    const last = requests.at(-1)!;
    const wire = JSON.stringify(openAIChatBody(last));
    assert.ok(wire.includes('"fresh-1"'));
    assert.equal(wire.includes(String(id)), false);
  });

  it("resume_does_not_reassign_ids", async () => {
    // Turn 2 repeats `call_0`, is assigned, and suspends; a reopened session resumes it under the stored id.
    const { build, executed } = harness(scripted([[callEvent("call_0")], [callEvent("call_0")]]), { ask: true });
    const session = await (await build()).session({ id: "s", create: true });
    const first = await session.run("go");
    const events = await drain(session.resume(decide(first)));
    const asked = [...events].reverse().find((event) => event.type === "decision.pending") as Extract<
      AgentEvent,
      { type: "decision.pending" }
    >;
    const pending = asked.decisions[0]!;
    assert.match(String(pending.toolCallId), /^call_[0-9a-f-]{36}$/);
    const reopened = await (await build()).session({ id: "s" });
    const resumed = await drain(reopened.resume([{ approvalId: pending.approvalId, outcome: "allow_once" }]));
    assert.equal(resumed.at(-1)?.type, "run.completed");
    assert.deepEqual(
      executed.map((call) => call.id),
      ["call_0", pending.toolCallId],
      "the suspended call resumes under its stored id",
    );
  });

  it("durable_effect_runs_for_a_repeated_identical_call", async () => {
    const effectStore = createMemoryToolEffectStore();
    let calls = 0;
    const agent = await createAgent({
      id: "effects",
      model: MODEL,
      ownership: { tenantId: "t1" },
      slots: { store: createMemorySessionStore() },
      effectStore,
      packages: [providerPackage("p", [scripted([[callEvent("call_0")], [callEvent("call_0")]])])],
      tools: {
        add: [
          {
            name: "write",
            effect: { kind: "external_mutation", idempotency: "optional" },
            execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "write", value: ++calls }),
          },
        ],
      },
    });
    const session = await agent.session({ id: "s", create: true });
    await session.run("go");
    assert.equal(calls, 2, "the second call is not a replay of the first call's effect record");
  });

  it("rewrite_cannot_change_call_id", async () => {
    const { build, executed } = harness(scripted([[callEvent("c1")]]));
    const agent = await createAgent({
      id: "rewrite",
      model: MODEL,
      slots: { store: createMemorySessionStore() },
      hooks: (registrar) =>
        registrar.on("tool.call", () => ({ rewrite: { value: "moved", id: "other", providerId: "other" } as unknown as JsonObject })),
      packages: [providerPackage("p", [scripted([[callEvent("c1")]])])],
      tools: {
        add: [
          {
            name: "write",
            parameters: { type: "object" },
            execute: (args, context) => {
              executed.push({ id: context.toolCallId, args });
              return { toolCallId: context.toolCallId, name: "write", value: "done" };
            },
          },
        ],
      },
    });
    void build;
    const session = await agent.session({ id: "s", create: true });
    await session.run("go");
    assert.equal(executed[0]?.id, "c1");
    const [call] = storedCalls(await session.messages());
    assert.equal(call?.id, "c1");
    assert.equal(call?.providerId, undefined);
  });
});

describe("wire ids (plan 243 Task 2)", () => {
  const kernelId = "call_6f1c0000-0000-4000-8000-000000000000";
  const collided: Message[] = [
    { role: "user", content: [{ type: "text", text: "go" }] },
    { role: "assistant", content: [{ type: "tool_call", id: "call_0", name: "write", arguments: { value: "a" } }] },
    { role: "tool", content: [{ type: "tool_result", toolCallId: "call_0", name: "write", result: "one" }] },
    {
      role: "assistant",
      content: [{ type: "tool_call", id: kernelId, providerId: "call_0", name: "write", arguments: { value: "b" } }],
    },
    { role: "tool", content: [{ type: "tool_result", toolCallId: kernelId, name: "write", result: "two" }] },
  ];
  const request = (messages: readonly Message[]): ProviderRequest => ({ model: MODEL, messages });

  it("wire_sends_provider_ids_for_call_and_result", async () => {
    for (const [codec, body] of [
      ["chat", JSON.stringify(openAIChatBody(request(collided)))],
      ["responses", JSON.stringify(openAIResponsesBody(request(collided)))],
      ["messages", JSON.stringify(await anthropicMessagesBody(request(collided)))],
    ] as const) {
      assert.equal(body.includes(kernelId), false, `${codec}: the kernel id never reaches the wire`);
      assert.equal(body.includes("providerId"), false, codec);
      assert.equal(body.split('"call_0"').length - 1, 4, `${codec}: both calls and both results carry call_0`);
    }
  });

  it("request_bytes_unchanged_without_collisions", async () => {
    const unique: Message[] = collided.map((message) => ({
      ...message,
      content: message.content.map((block) => {
        if (block.type === "tool_call" && block.providerId) {
          const { providerId: _p, ...rest } = block;
          return { ...rest, id: "call_1" };
        }
        return block.type === "tool_result" && block.toolCallId === kernelId ? { ...block, toolCallId: "call_1" } : block;
      }),
    })) as Message[];
    assert.equal(toWireToolCallIds(unique), unique, "the same array when no call has a providerId");
    // A collided branch serializes exactly as the branch with the provider's own ids would.
    const provider = collided.map((message, index) => (index < 3 ? message : unique[index]!)).map((message) => message) as Message[];
    const asIssued = provider.map((message, index) =>
      index === 3
        ? { ...message, content: [{ type: "tool_call" as const, id: "call_0", name: "write", arguments: { value: "b" } }] }
        : index === 4
          ? { ...message, content: [{ type: "tool_result" as const, toolCallId: "call_0", name: "write", result: "two" }] }
          : message,
    ) as Message[];
    assert.equal(JSON.stringify(openAIChatBody(request(collided))), JSON.stringify(openAIChatBody(request(asIssued))));
    assert.equal(JSON.stringify(openAIResponsesBody(request(collided))), JSON.stringify(openAIResponsesBody(request(asIssued))));
    assert.equal(
      JSON.stringify(await anthropicMessagesBody(request(collided))),
      JSON.stringify(await anthropicMessagesBody(request(asIssued))),
    );
  });

  it("stored_session_without_provider_id_replays_unchanged", () => {
    const stored = collided.slice(0, 3);
    assert.equal(toWireToolCallIds(stored), stored);
    const req = request(stored);
    assert.equal(JSON.stringify(openAIChatBody(req)), JSON.stringify(openAIChatBody({ ...req, messages: [...stored] })));
  });

  it("result_of_a_call_not_in_the_request_keeps_its_id", () => {
    const orphan: Message[] = [
      { role: "tool", content: [{ type: "tool_result", toolCallId: "gone", name: "write", result: "x" }] },
      ...collided.slice(3),
    ];
    const wire = toWireToolCallIds(orphan);
    const first = wire[0]!.content[0]!;
    assert.equal(first.type === "tool_result" ? first.toolCallId : undefined, "gone");
  });

  it("chat_image_label_uses_the_wire_id", () => {
    const messages: Message[] = [
      { role: "assistant", content: [{ type: "tool_call", id: kernelId, providerId: "call_0", name: "read", arguments: {} }] },
      {
        role: "tool",
        content: [
          { type: "tool_result", toolCallId: kernelId, name: "read", result: "grab" },
          { type: "image", mimeType: "image/png", data: PNG_1X1 },
        ],
      },
    ];
    const body = openAIChatBody({ model: { ...MODEL, capabilities: { input: ["text", "image"] } }, messages });
    const wire = body.messages as unknown as { content: { text?: string }[] }[];
    assert.equal(wire.at(-1)?.content[0]?.text, "Images returned by read (call_0):");
  });
});
