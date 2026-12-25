import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { EventType } from "@ag-ui/core";
import { EventSchemas } from "@ag-ui/core/schemas";
import { type AgentEvent, createAgent, createSecretRedactor, providerDone, providerTextDelta } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { createAgUiEventMapper, packageName, resolveAgUiLimits } from "../index.js";

describe("@arnilo/prism-hosts/ag-ui", () => {
  it("a_refused_turn_opens_no_tool_call_and_a_citation_adds_no_text", async () => {
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [
        providerPackage("mock-provider", [
          {
            id: "mock",
            async *generate() {
              yield providerTextDelta("Sure, ");
              yield {
                type: "content_delta",
                content: { type: "text", text: "", citations: [{ url: "https://example.com", start: -4, end: 0 }] },
              };
              yield { type: "content_delta", content: { type: "server_tool", id: "s1", name: "web_search", status: "completed" } };
              yield { type: "tool_call_delta", index: 0, id: "c1", name: "echo", argumentsText: '{"a"' };
              yield providerDone(undefined, "refusal");
            },
          },
        ]),
      ],
    });
    const session = await agent.session();
    const mapper = createAgUiEventMapper();
    const mapped: unknown[] = [];
    for await (const event of session.stream("hi")) mapped.push(...(await mapper.map(event)));
    await agent.dispose();
    assert.deepEqual(
      (mapped as { type: string }[]).map((event) => event.type).filter((type) => !type.startsWith("STEP_") && type !== EventType.CUSTOM),
      [
        EventType.RUN_STARTED,
        EventType.TEXT_MESSAGE_START,
        EventType.TEXT_MESSAGE_CONTENT,
        EventType.TEXT_MESSAGE_END,
        EventType.RUN_FINISHED,
      ],
    );
    for (const event of mapped) EventSchemas.parse(event);
  });

  it("maps a redacted message, safe tool lifecycle, usage, and finish through official schemas", async () => {
    const mapper = createAgUiEventMapper({
      redactor: createSecretRedactor(["secret", "/host/workspace"]),
      includeCustomEvents: true,
      projection: {
        toolArguments: () => "safe args",
        toolResult: () => "safe result",
        state: () => ({ safe: true }),
      },
    });
    const events = [
      ...(await mapper.map({ type: "run.started", sessionId: "thread-1", runId: "run-1" })),
      ...(await mapper.map({
        type: "message.delta",
        sessionId: "thread-1",
        runId: "run-1",
        content: { type: "text", text: "hello secret" },
      })),
      ...(await mapper.map({
        type: "message.completed",
        sessionId: "thread-1",
        runId: "run-1",
        message: { id: "message-1", role: "assistant", content: [] },
      })),
      ...(await mapper.map({
        type: "tool.started",
        sessionId: "thread-1",
        runId: "run-1",
        call: { type: "tool_call", id: "tool-1", name: "read", arguments: { path: "/host/workspace/secret" } },
      })),
      ...(await mapper.map({
        type: "tool.progress",
        sessionId: "thread-1",
        runId: "run-1",
        toolCallId: "tool-1",
        name: "read",
        progress: { path: "/host/workspace" },
      })),
      ...(await mapper.map({
        type: "tool.completed",
        status: "finished",
        sessionId: "thread-1",
        runId: "run-1",
        result: { toolCallId: "tool-1", name: "read", value: "secret" },
        metadata: { durationMs: 1, status: "finished" },
      })),
      ...(await mapper.map({
        type: "turn.completed",
        sessionId: "thread-1",
        runId: "run-1",
        turn: 1,
        metadata: { providerId: "fake", model: { provider: "fake", model: "fake" } },
        usage: { inputTokens: 3, outputTokens: 5 },
      })),
      ...(await mapper.map({ type: "run.completed", sessionId: "thread-1", runId: "run-1", status: "completed" })),
    ];

    for (const event of events) assert.equal(EventSchemas.safeParse(event).success, true);
    assert.deepEqual(
      events.map((event) => event.type),
      [
        EventType.RUN_STARTED,
        EventType.TEXT_MESSAGE_START,
        EventType.TEXT_MESSAGE_CONTENT,
        EventType.TEXT_MESSAGE_END,
        EventType.TOOL_CALL_START,
        EventType.TOOL_CALL_ARGS,
        EventType.CUSTOM,
        EventType.TOOL_CALL_RESULT,
        EventType.TOOL_CALL_END,
        EventType.CUSTOM,
        EventType.RUN_FINISHED,
      ],
    );
    const output = JSON.stringify(events);
    assert.ok(!output.includes("secret"));
    assert.ok(!output.includes("/host/workspace"));
    assert.equal(events.at(-1)?.type, EventType.RUN_FINISHED);
  });

  it("closes active sequences before suspension/error and never maps unknown events", async () => {
    const mapper = createAgUiEventMapper();
    await mapper.map({ type: "run.started", sessionId: "session-1", runId: "run-1" });
    await mapper.map({ type: "message.delta", sessionId: "session-1", runId: "run-1", content: { type: "text", text: "hi" } });
    const suspended = await mapper.map({
      type: "run.suspended",
      sessionId: "session-1",
      runId: "run-1",
      version: 3,
      interruption: { kind: "tool_approval", reason: "approval required", toolCallId: "tool-1", toolName: "shell" },
    });
    assert.deepEqual(
      suspended.map((event) => event.type),
      [EventType.TEXT_MESSAGE_END, EventType.STATE_SNAPSHOT],
    );
    assert.deepEqual((suspended.at(-1) as { snapshot: unknown }).snapshot, { prism: { run: { status: "suspended", version: 3 } } });

    const failed = createAgUiEventMapper();
    await failed.map({ type: "message.delta", sessionId: "session-1", runId: "run-1", content: { type: "text", text: "hi" } });
    const error = await failed.map({
      type: "run.failed",
      sessionId: "session-1",
      runId: "run-1",
      error: { message: "secret failure", code: "E_FAIL" },
    });
    assert.deepEqual(
      error.map((event) => event.type),
      [EventType.TEXT_MESSAGE_END, EventType.RUN_ERROR],
    );
    assert.deepEqual(await failed.map({ type: "future" } as unknown as AgentEvent), []);
  });

  it("ag_ui_mapper_discards_failed_attempt_text", async () => {
    // Plan 227 Task 4: a failed attempt ends its message and is not the run's end; the retry names
    // the message to drop, and the retried attempt's text opens a new one.
    const mapper = createAgUiEventMapper({ includeCustomEvents: true });
    const metadata = { providerId: "mock", model: { provider: "mock", model: "demo" } };
    const base = { sessionId: "s1", runId: "r1" } as const;
    const events = [
      ...(await mapper.map({ type: "run.started", ...base })),
      ...(await mapper.map({ type: "turn.started", ...base, turn: 1, metadata: { ...metadata, attempt: 1 } })),
      ...(await mapper.map({ type: "message.delta", ...base, content: { type: "text", text: "partial" } })),
      ...(await mapper.map({
        type: "turn.completed",
        ...base,
        turn: 1,
        metadata,
        error: { message: "socket reset", code: "ECONNRESET", failureClass: "transient" },
      })),
      ...(await mapper.map({
        type: "turn.started",
        ...base,
        turn: 1,
        attempt: 2,
        metadata: { ...metadata, attempt: 2 },
        retry: { delayMs: 0, error: { message: "socket reset", code: "ECONNRESET", failureClass: "transient" } },
      })),
      ...(await mapper.map({ type: "message.delta", ...base, content: { type: "text", text: "ok" } })),
      ...(await mapper.map({ type: "message.completed", ...base, message: { id: "m1", role: "assistant", content: [] } })),
      ...(await mapper.map({ type: "turn.completed", ...base, turn: 1, metadata })),
      ...(await mapper.map({ type: "run.completed", ...base, status: "completed" })),
    ];
    for (const mapped of events) assert.equal(EventSchemas.safeParse(mapped).success, true);
    assert.equal(
      events.some((event) => event.type === EventType.RUN_ERROR),
      false,
      "a retried attempt is not a run error",
    );
    assert.equal(events.at(-1)?.type, EventType.RUN_FINISHED);
    const starts = events.filter((event) => event.type === EventType.TEXT_MESSAGE_START) as { messageId: string }[];
    assert.equal(starts.length, 2);
    const ends = events.filter((event) => event.type === EventType.TEXT_MESSAGE_END) as { messageId: string }[];
    assert.deepEqual(
      ends.map((event) => event.messageId),
      starts.map((event) => event.messageId),
    );
    const retry = events.find((event) => event.type === EventType.CUSTOM && (event as { name: string }).name === "prism.retry") as
      | { value: { attempt: number; discardMessageIds: string[] } }
      | undefined;
    assert.ok(retry);
    assert.equal(retry.value.attempt, 2);
    assert.deepEqual(retry.value.discardMessageIds, [starts[0]?.messageId]);
    const content = events.filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT) as { messageId: string; delta: string }[];
    assert.deepEqual(
      content.map((event) => [event.messageId === starts[1]?.messageId, event.delta]),
      [
        [false, "partial"],
        [true, "ok"],
      ],
    );

    // Without lifecycle events a client still learns which messages to drop, and nothing more.
    const plain = createAgUiEventMapper();
    await plain.map({ type: "message.delta", ...base, content: { type: "text", text: "partial" } });
    const failure = { message: "socket reset", code: "ECONNRESET" };
    await plain.map({ type: "turn.completed", ...base, turn: 1, metadata, error: failure });
    const again = await plain.map({ type: "turn.started", ...base, turn: 1, attempt: 2, metadata, retry: { delayMs: 0, error: failure } });
    assert.deepEqual(
      again.filter((event) => event.type === EventType.CUSTOM).map((event) => (event as { value: unknown }).value),
      [{ discardMessageIds: ["r1:message-1"] }],
    );

    // A final failure still ends the run with one RUN_ERROR, from `run.failed`.
    const failed = createAgUiEventMapper();
    await failed.map({ type: "run.started", ...base });
    const settled = [
      ...(await failed.map({ type: "turn.completed", ...base, turn: 1, metadata, error: { message: "bad", code: 400 } })),
      ...(await failed.map({ type: "run.failed", ...base, error: { message: "bad", code: 400 } })),
    ];
    assert.deepEqual(settled.filter((event) => event.type === EventType.RUN_ERROR).length, 1);
  });

  it("a_failure_after_a_denial_is_still_a_run_error", async () => {
    const base = { sessionId: "s1", runId: "r1" } as const;
    const mapper = createAgUiEventMapper();
    const denied = await mapper.map({
      type: "decision.resolved",
      ...base,
      via: "resume",
      decisions: [{ toolCallId: "call-1", outcome: "deny" }],
    });
    assert.deepEqual(
      denied.map((event) => event.type),
      [EventType.STATE_SNAPSHOT],
    );
    const failed = await mapper.map({ type: "run.failed", ...base, error: { message: "provider down", code: "E_DOWN" } });
    assert.deepEqual(
      failed.map((event) => [event.type, (event as { message?: string }).message]),
      [[EventType.RUN_ERROR, "provider down"]],
    );
    assert.deepEqual(await mapper.map({ type: "run.completed", ...base, status: "completed" }), []);
  });

  it("maps every current standard event family through explicit host projections", async () => {
    const mapper = createAgUiEventMapper({
      projection: {
        stateSnapshot: () => ({ stage: "snapshot" }),
        stateDelta: () => [{ op: "add", path: "/stage", value: "delta" }],
        messages: () => [{ id: "snapshot-user", role: "user", content: "safe" }],
        activity: (event) =>
          event.type === "turn.started"
            ? { type: "snapshot", messageId: "activity-1", activityType: "turn", content: { status: "started" } }
            : event.type === "turn.completed"
              ? {
                  type: "delta",
                  messageId: "activity-1",
                  activityType: "turn",
                  patch: [{ op: "replace", path: "/status", value: "finished" }],
                }
              : undefined,
        reasoning: ({ text }) => ({ text: `summary:${text}`, encryptedValue: "host-encrypted" }),
        raw: (event) => ({ event: { type: event.type }, source: "prism" }),
        custom: (event) => ({ name: "host.event", value: { type: event.type } }),
      },
    });
    const events = [
      ...(await mapper.map({ type: "run.started", sessionId: "s1", runId: "r1" })),
      ...(await mapper.map({
        type: "turn.started",
        sessionId: "s1",
        runId: "r1",
        turn: 1,
        metadata: { providerId: "mock", model: { provider: "mock", model: "demo" } },
      })),
      ...(await mapper.map({ type: "message.delta", sessionId: "s1", runId: "r1", content: { type: "thinking", text: "safe" } })),
      ...(await mapper.map({ type: "message.delta", sessionId: "s1", runId: "r1", content: { type: "text", text: "answer" } })),
      ...(await mapper.map({
        type: "message.completed",
        sessionId: "s1",
        runId: "r1",
        message: { id: "m1", role: "assistant", content: [] },
      })),
      ...(await mapper.map({
        type: "turn.completed",
        sessionId: "s1",
        runId: "r1",
        turn: 1,
        metadata: { providerId: "mock", model: { provider: "mock", model: "demo" } },
      })),
      ...(await mapper.map({ type: "run.completed", sessionId: "s1", runId: "r1", status: "completed" })),
    ];
    for (const mapped of events) assert.equal(EventSchemas.safeParse(mapped).success, true);
    for (const type of [
      EventType.RUN_STARTED,
      EventType.RUN_FINISHED,
      EventType.STEP_STARTED,
      EventType.STEP_FINISHED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.STATE_SNAPSHOT,
      EventType.STATE_DELTA,
      EventType.MESSAGES_SNAPSHOT,
      EventType.ACTIVITY_SNAPSHOT,
      EventType.ACTIVITY_DELTA,
      EventType.REASONING_START,
      EventType.REASONING_MESSAGE_START,
      EventType.REASONING_MESSAGE_CONTENT,
      EventType.REASONING_MESSAGE_END,
      EventType.REASONING_END,
      EventType.REASONING_ENCRYPTED_VALUE,
      EventType.RAW,
      EventType.CUSTOM,
    ]) {
      assert.ok(
        events.some((event) => event.type === type),
        `missing ${type}`,
      );
    }
  });

  it("projects delegated steps to bounded activity/custom metadata without transcript or raw details", async () => {
    const mapper = createAgUiEventMapper({ includeCustomEvents: true });
    const event = {
      type: "package.event" as const,
      sessionId: "session-1",
      runId: "run-1",
      package: "kernel",
      name: "agent.step",
      data: {
        adapterId: "delegated-cli",
        externalConversationId: "conversation-1",
        stepIndex: 4,
        state: "done",
        kind: "tool",
        toolName: "prism:edit",
        durationMs: 70,
        usage: { inputTokens: 100, outputTokens: 20, thinkingTokens: 4, totalTokens: 124 },
        detail: { referenceId: "opaque-1", label: "safe" },
      },
    };
    const mapped = await mapper.map(event);
    assert.deepEqual(
      mapped.map((item) => item.type),
      [EventType.ACTIVITY_SNAPSHOT, EventType.CUSTOM],
    );
    const activity = mapped[0] as { content: Record<string, unknown> };
    assert.equal(activity.content.kind, "tool");
    assert.deepEqual(activity.content.usage, { inputTokens: 100, outputTokens: 20, thinkingTokens: 4, totalTokens: 124 });
    assert.equal(JSON.stringify(mapped).includes("arguments"), false);
    assert.equal(JSON.stringify(mapped).includes("result"), false);
    assert.equal(EventSchemas.safeParse(mapped[0]).success, true);
    assert.equal(EventSchemas.safeParse(mapped[1]).success, true);
  });

  it("maps live sequence metadata into rawEvent only", async () => {
    const mapper = createAgUiEventMapper();
    const started = await mapper.map({ type: "run.started", sessionId: "s1", runId: "r1", seq: 4 });
    assert.equal(started.length, 1);
    assert.equal(EventSchemas.safeParse(started[0]).success, true);
    assert.deepEqual((started[0] as { rawEvent?: unknown }).rawEvent, { seq: 4 });
    assert.equal(Object.hasOwn(started[0]!, "seq"), false);

    const delta = await mapper.map({
      type: "message.delta",
      sessionId: "s1",
      runId: "r1",
      seq: 7,
      seqFrom: 5,
      content: { type: "text", text: "x" },
    });
    assert.ok(delta.length > 0);
    for (const mapped of delta) {
      assert.equal(EventSchemas.safeParse(mapped).success, true);
      assert.deepEqual((mapped as { rawEvent?: unknown }).rawEvent, { seq: 7, seqFrom: 5 });
      assert.equal(Object.hasOwn(mapped, "seq"), false);
      assert.equal(Object.hasOwn(mapped, "seqFrom"), false);
    }
  });

  it("enforces finite limits and truncates oversized text before schema output", async () => {
    assert.equal(packageName, "@arnilo/prism-hosts/ag-ui");
    assert.throws(() => resolveAgUiLimits({ maxEventBytes: 1_000 }), /maxEventBytes/);
    assert.equal(resolveAgUiLimits({ maxErrorBytes: 65_537 }).maxErrorBytes, 65_537);
    const mapper = createAgUiEventMapper();
    const events = await mapper.map({
      type: "message.delta",
      sessionId: "session-1",
      runId: "run-1",
      content: { type: "text", text: "x".repeat(100_000) },
    });
    assert.equal(events[1]?.type, EventType.TEXT_MESSAGE_CONTENT);
    assert.ok(Buffer.byteLength(JSON.stringify(events[1]), "utf8") <= 64 * 1024);
  });
});
