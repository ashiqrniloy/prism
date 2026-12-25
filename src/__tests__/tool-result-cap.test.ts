/**
 * `limits.maxToolResultBytes`: a tool result is bounded before events, the ledger, the effect store and the
 * branch see it, on every path a result can take into the run.
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type AgentConfig,
  AgentDelegationSuspendedError,
  type AgentEvent,
  type ContentBlock,
  createAgent,
  createMemorySessionStore,
  createMemoryToolEffectStore,
  createSecretRedactor,
  createToolRegistry,
  dispatchToolCall,
  type LoopStrategy,
  type Message,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
  type RunController,
  resolveRunLimits,
  type ToolDefinition,
  type ToolResult,
  toolCallContent,
  UNTRUSTED_EXTERNAL_TRUST,
} from "../index.js";
import { toToolResultMessage } from "../input.js";
import { providerPackage } from "../provider-kit/index.js";
import { RunLimitTracker } from "../run-limits.js";
import { capToolResult, isOverResultCap } from "../tool-result-cap.js";

const CAP = 8_192;
const MARKER =
  /\[tool result truncated: (\d+) of (\d+) bytes shown(?:; read the rest with read_tool_result, ref prism-result:[0-9a-f]{32})?\]/;
const model = { provider: "mock", model: "demo" } as const;

const text = (value: string): ContentBlock => ({ type: "text", text: value });
const textOf = (result: ToolResult): string => (result.content ?? []).map((block) => (block.type === "text" ? block.text : "")).join("");
const result = (extra: Partial<ToolResult>): ToolResult => ({ toolCallId: "c1", name: "big", ...extra });
const bytes = (value: unknown): number => (value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value)));

/** The size the cap is defined on: text, value, error message and cause, metadata. */
function measured(value: ToolResult): number {
  const error = value.error;
  return (
    Buffer.byteLength(textOf(value)) +
    bytes(value.value) +
    Buffer.byteLength(error?.message ?? "") +
    bytes(error?.cause) +
    bytes(value.metadata)
  );
}

/** First turn calls `big`, the second answers with text. */
async function runWith(
  execute: ToolDefinition["execute"],
  config: Partial<AgentConfig> = {},
  runLimits?: { readonly maxToolResultBytes: number | null },
) {
  const requests: ProviderRequest[] = [];
  const tool: ToolDefinition = { name: "big", effects: ["read"], execute };
  const agent = await createAgent({
    id: "capped",
    model,
    packages: [
      providerPackage("p", [
        {
          id: "mock",
          async *generate(request) {
            requests.push(request);
            if (requests.length === 1) yield { type: "tool_call" as const, call: toolCallContent("c1", "big", {}) };
            else yield providerTextDelta("done");
            yield providerDone();
          },
        },
      ]),
    ],
    slots: { store: createMemorySessionStore() },
    tools: { add: [tool] },
    ...config,
  });
  const session = await agent.session({ id: "s", create: true });
  const events: AgentEvent[] = [];
  for await (const event of session.stream("go", runLimits ? { limits: runLimits } : {})) events.push(event);
  const messages = await session.messages();
  await agent.dispose();
  const completed = events.filter((event): event is Extract<AgentEvent, { type: "tool.completed" }> => event.type === "tool.completed");
  const tools = messages.filter((message) => message.role === "tool");
  return { events, completed, tools, requests, ended: events.at(-1)?.type };
}

describe("capToolResult", () => {
  it("under_cap_result_is_unchanged", () => {
    const small = result({ content: [text("hello")], value: { a: 1 }, metadata: { x: 1 } });
    assert.equal(capToolResult(small, { maxBytes: CAP }), small);
    assert.equal(isOverResultCap(small, CAP), false);
    const huge = result({ value: "x".repeat(CAP * 2) });
    assert.equal(isOverResultCap(huge, CAP), true);
    assert.equal(capToolResult(huge, { maxBytes: null }), huge);
    assert.equal(capToolResult(huge, { maxBytes: undefined }), huge);
  });

  it("capped_result_keeps_head_and_tail_and_marker", () => {
    const body = `${"h".repeat(50_000)}${"t".repeat(50_000)}`;
    const image: ContentBlock = { type: "image", data: "A".repeat(CAP * 2) };
    const capped = capToolResult(result({ content: [image, text(body)] }), { maxBytes: CAP });
    const shown = textOf(capped);
    const [head = "", tail = ""] = shown.split(MARKER.exec(shown)?.[0] ?? "missing marker");
    assert.ok(head.trim().length >= CAP * 0.59 && /^h+$/.test(head.trim()), `head ${head.length}`);
    assert.ok(tail.trim().length >= CAP * 0.19 && /^t+$/.test(tail.trim()), `tail ${tail.length}`);
    assert.deepEqual(capped.metadata?.truncated, {
      originalBytes: 100_000,
      shownBytes: head.trim().length + tail.trim().length,
    });
    assert.equal(capped.content?.[0], image, "media keeps its place and its own limits");
  });

  it("cap_cuts_on_utf8_boundaries", () => {
    for (const unit of ["é", "漢", "😀", "a😀"]) {
      for (const shift of ["", "a", "ab", "abc"]) {
        const capped = capToolResult(result({ content: [text(shift + unit.repeat(20_000))] }), { maxBytes: CAP });
        assert.ok(!textOf(capped).includes("\uFFFD"), `${unit} after ${shift.length}`);
        assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(textOf(capped)));
        assert.ok(measured(capped) <= CAP);
      }
    }
  });

  it("measured_total_never_exceeds_cap", () => {
    const huge = "x".repeat(200_000);
    const parts: Partial<ToolResult>[] = [
      { content: [text(huge)] },
      { value: { data: huge } },
      { value: "y".repeat(700) },
      { error: { message: huge, code: "failed", cause: huge } },
      { error: { message: "short", name: huge, cause: { huge } } },
      { metadata: { huge } },
      { metadata: { trust: UNTRUSTED_EXTERNAL_TRUST, source: `https://example.com/${"p".repeat(3_000)}`, note: huge } },
      { metadata: { trust: UNTRUSTED_EXTERNAL_TRUST, source: "https://example.com/" } },
    ];
    for (const cap of [4_096, CAP, 100_000]) {
      for (const a of parts) {
        for (const b of parts) {
          const capped = capToolResult(result({ ...a, ...b }), { maxBytes: cap, ref: `prism-result:${"a".repeat(32)}` });
          assert.ok(measured(capped) <= cap, `${Object.keys(a)}+${Object.keys(b)} at ${cap}: ${measured(capped)}`);
          assert.equal(capToolResult(capped, { maxBytes: cap }), capped, "a capped result fits");
        }
      }
    }
  });

  it("value_only_result_shows_its_json", () => {
    const capped = capToolResult(result({ value: { rows: "r".repeat(50_000) } }), { maxBytes: CAP });
    assert.equal("value" in capped, false);
    assert.match(textOf(capped), /^\{"rows":"rrr/);
    // A short status line inside a large value must not stand for the value.
    const status = capToolResult(result({ content: [text("ok")], value: { status: "ok", rows: "r".repeat(50_000) } }), { maxBytes: CAP });
    assert.match(textOf(status), /rrrr/);
    // A small value survives beside the cut text.
    const small = capToolResult(result({ content: [text("z".repeat(50_000))], value: { status: "ok" } }), { maxBytes: CAP });
    assert.deepEqual(small.value, { status: "ok" });
  });

  it("capped_untrusted_result_keeps_its_envelope", () => {
    const metadata = { trust: UNTRUSTED_EXTERNAL_TRUST, source: "https://example.com/", headers: "h".repeat(CAP) };
    const capped = capToolResult(result({ content: [text("page ".repeat(20_000))], metadata }), { maxBytes: CAP });
    assert.equal(capped.metadata?.trust, UNTRUSTED_EXTERNAL_TRUST);
    assert.equal(capped.metadata?.headers, undefined);
    const [block] = toToolResultMessage(capped).content;
    assert.ok(block?.type === "tool_result");
    assert.match(String(block.result), /<untrusted_external_content tool="big" source="https:\/\/example\.com\/">/);
    assert.match(String(block.result), MARKER);
  });

  it("marker_names_the_stored_result", () => {
    const ref = `prism-result:${"0123456789abcdef".repeat(2)}`;
    const first = capToolResult(result({ value: "x".repeat(50_000) }), { maxBytes: CAP, ref });
    assert.equal(first.metadata?.resultRef, ref);
    assert.ok(textOf(first).includes(`; read the rest with read_tool_result, ref ${ref}]`));
    // A transform enlarges it: the second cut keeps the ref and the first original size.
    const second = capToolResult({ ...first, content: [text(`note ${"n".repeat(CAP)}`), ...(first.content ?? [])] }, { maxBytes: CAP });
    assert.ok(textOf(second).includes(ref));
    assert.match(textOf(second), / of 50002 bytes shown; read the rest/);
    // Any other `resultRef` is not a stored result.
    const foreign = capToolResult(result({ value: "x".repeat(50_000), metadata: { resultRef: "my-ref" } }), { maxBytes: CAP });
    assert.ok(!textOf(foreign).includes("read_tool_result"));
  });

  it("an_error_that_is_not_an_object_is_cut_like_a_message", () => {
    const untyped = (error: unknown) => result({ error: error as ToolResult["error"] });
    for (const error of ["e".repeat(100_000), ["e".repeat(100_000)]]) {
      const capped = capToolResult(untyped(error), { maxBytes: CAP });
      assert.match(capped.error?.message ?? "", MARKER);
      assert.ok(measured(capped) <= CAP);
    }
    const small = untyped("failed");
    assert.equal(capToolResult(small, { maxBytes: CAP }), small);
    // `null` reports no failure, and a cut must not make it one.
    const none = capToolResult({ ...untyped(null), value: "x".repeat(100_000) }, { maxBytes: CAP });
    assert.ok(!none.error);
  });

  it("a_result_that_is_not_serializable_or_not_an_object_is_left_alone", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const value = result({ value: cyclic });
    assert.equal(capToolResult(value, { maxBytes: CAP }), value);
    assert.equal(capToolResult(undefined as unknown as ToolResult, { maxBytes: CAP }), undefined);
  });
});

describe("the cap in a run", () => {
  it("thirty_megabyte_result_is_capped_before_the_branch", async () => {
    const body = "0123456789".repeat(3_000_000);
    const run = await runWith((_args, context) => result({ toolCallId: context.toolCallId, content: [text(body)] }));
    assert.equal(run.ended, "run.completed");
    assert.equal(run.requests.length, 2, "the next request is sent");
    const [event] = run.completed;
    assert.ok(event && measured(event.result) <= 512 * 1024);
    assert.ok(JSON.stringify(run.tools).length < 600 * 1024);
    assert.match(JSON.stringify(run.requests[1]), /truncated: \d+ of 30000000 bytes shown/);
  });

  it("transform_that_enlarges_is_capped_again", async () => {
    const run = await runWith((_args, context) => result({ toolCallId: context.toolCallId, value: "small" }), {
      limits: { maxToolResultBytes: CAP },
      hooks: (hooks) => hooks.on("tool.result", (value) => ({ ...value, value: "e".repeat(100_000) })),
    });
    assert.equal(run.completed[0]?.result.value, "small");
    assert.ok(JSON.stringify(run.tools).length < CAP * 2);
    assert.match(JSON.stringify(run.tools), MARKER);
  });

  it("respond_decision_is_capped", async () => {
    const run = await runWith(() => assert.fail("never runs"), {
      limits: { maxToolResultBytes: CAP },
      hooks: (hooks) => hooks.on("tool.call", (call) => ({ respond: result({ toolCallId: call.callId, value: "r".repeat(100_000) }) })),
    });
    assert.match(JSON.stringify(run.tools), MARKER);
    assert.ok(JSON.stringify(run.tools).length < CAP * 2);
  });

  it("thrown_error_message_is_capped", async () => {
    const run = await runWith(
      () => {
        throw new Error("e".repeat(100_000));
      },
      { limits: { maxToolResultBytes: CAP } },
    );
    const [event] = run.completed;
    assert.equal(event?.status, "error");
    assert.match(event?.error?.message ?? "", MARKER);
    assert.ok(event && measured(event.result) <= CAP);
    assert.ok(JSON.stringify(run.tools).length < CAP * 2);
  });

  it("cut_never_splits_a_secret", async () => {
    const secret = "sk-very-secret-value-0123456789";
    // The secret sits across every head cut in reach, so an unredacted cut leaves a prefix of it.
    const body = `${"a".repeat(Math.floor(CAP * 0.6) - 40)}${secret.repeat(3)}${"b".repeat(100_000)}`;
    const config: Partial<AgentConfig> = { limits: { maxToolResultBytes: CAP }, redactor: createSecretRedactor([secret]) };
    const thrown = await runWith(() => {
      throw new Error(body);
    }, config);
    const transformed = await runWith((_args, context) => result({ toolCallId: context.toolCallId, value: "ok" }), {
      ...config,
      hooks: (hooks) => hooks.on("tool.result", (value) => ({ ...value, value: body })),
    });
    for (const run of [thrown, transformed]) {
      assert.match(JSON.stringify(run.tools), MARKER);
      assert.ok(!JSON.stringify([run.tools, run.events]).includes("sk-very"), "no part of the secret is left");
    }
  });

  it("null_disables_the_cap", async () => {
    const execute: ToolDefinition["execute"] = (_args, context) => result({ toolCallId: context.toolCallId, value: "x".repeat(700_000) });
    const off = await runWith(execute, { limits: { maxToolResultBytes: null } });
    assert.equal(off.completed[0]?.result.value, "x".repeat(700_000));
    const runOnly = await runWith(execute, {}, { maxToolResultBytes: null });
    assert.equal(runOnly.completed[0]?.result.value, "x".repeat(700_000));
  });

  it("run_limit_narrows_agent_limit", async () => {
    const execute: ToolDefinition["execute"] = (_args, context) => result({ toolCallId: context.toolCallId, value: "x".repeat(20_000) });
    const config = { limits: { maxToolResultBytes: 100_000 } };
    assert.equal((await runWith(execute, config)).completed[0]?.result.value, "x".repeat(20_000));
    const narrowed = await runWith(execute, config, { maxToolResultBytes: CAP });
    assert.match(textOf(narrowed.completed[0]?.result ?? result({})), MARKER);
  });

  it("durable_effect_stores_and_replays_the_capped_result", async () => {
    const ownership = { tenantId: "t", accountId: "a", userId: "u" };
    const effectStore = createMemoryToolEffectStore({ limits: { maxResultBytes: 64_000, maxRecordBytes: 128_000 } });
    let runs = 0;
    const tool: ToolDefinition = {
      name: "big",
      effect: { kind: "external_mutation", idempotency: "required" },
      execute: (_args, context) => {
        runs += 1;
        return result({ toolCallId: context.toolCallId, value: "d".repeat(100_000) });
      },
    };
    const dispatch = (maxToolResultBytes: number) =>
      dispatchToolCall({
        call: toolCallContent("c1", "big", {}),
        registry: createToolRegistry([tool]),
        context: { sessionId: "s", runId: "r", toolCallId: "c1" },
        effectStore,
        ownership,
        limitTracker: new RunLimitTracker(resolveRunLimits({ maxToolResultBytes })),
      });
    const first = await dispatch(32_000);
    assert.ok(measured(first) <= 32_000);
    const replay = await dispatch(32_000);
    assert.equal(runs, 1);
    assert.deepEqual(replay, first, "the store holds the capped result");
    const narrower = await dispatch(CAP);
    assert.equal(runs, 1);
    assert.ok(measured(narrower) <= CAP, "a replay is bounded by the run that reads it");
  });

  it("durable_result_with_a_huge_array_is_cut_and_not_failed", async () => {
    const rows = new Array<number>(1_000_000).fill(1);
    const tool: ToolDefinition = {
      name: "big",
      effect: { kind: "external_mutation", idempotency: "required" },
      execute: (_args, context) => result({ toolCallId: context.toolCallId, value: { rows }, content: [text("Created\nrows")] }),
    };
    const settled = await dispatchToolCall({
      call: toolCallContent("c1", "big", {}),
      registry: createToolRegistry([tool]),
      context: { sessionId: "s", runId: "r", toolCallId: "c1" },
      effectStore: createMemoryToolEffectStore(),
      ownership: { tenantId: "t", accountId: "a", userId: "u" },
      limitTracker: new RunLimitTracker(resolveRunLimits()),
    });
    assert.equal(settled.error, undefined);
    assert.match(textOf(settled), /^Created\nrows\n\{"rows":\[1,1,/);
    assert.match(textOf(settled), MARKER);
    // The branch message scans the same value when the cap is off.
    const [block, beside] = toToolResultMessage(result({ value: { rows }, content: [text("Created\nrows")] })).content;
    assert.ok(block?.type === "tool_result" && beside?.type === "text");
  });

  it("nested_child_result_is_capped", async () => {
    let turn = 0;
    const agent = await createAgent({
      id: "parent",
      model,
      limits: { maxToolResultBytes: CAP },
      packages: [
        providerPackage("p", [
          {
            id: "mock",
            async *generate() {
              turn += 1;
              if (turn === 1) yield { type: "tool_call" as const, call: toolCallContent("c1", "delegate", {}) };
              yield providerDone();
            },
          },
        ]),
      ],
      slots: { store: createMemorySessionStore() },
      tools: {
        add: [
          {
            name: "delegate",
            effects: ["read"],
            execute: () => {
              throw new AgentDelegationSuspendedError({ runId: "child" }, [
                {
                  approvalId: "c-1",
                  kind: "tool_approval",
                  toolCallId: "child-call",
                  scope: { toolName: "write", argumentsHash: "h" },
                  reason: "approve",
                },
              ]);
            },
            resumeNested: async () => ({ status: "completed", value: "n".repeat(100_000) }),
          },
        ],
      },
    });
    const session = await agent.session({ id: "s", create: true });
    const first = await session.run("go");
    const events: AgentEvent[] = [];
    for await (const event of session.resume((first.pending ?? []).map(({ approvalId }) => ({ approvalId, outcome: "allow_once" }))))
      events.push(event);
    const stored = (await session.messages()).filter((message) => message.role === "tool");
    for (const rows of [events.filter((event) => event.type === "tool.completed"), stored]) {
      assert.equal(rows.length, 1);
      assert.match(JSON.stringify(rows), MARKER);
      assert.ok(JSON.stringify(rows).length < CAP * 2);
    }
    await agent.dispose();
  });

  it("driver_reported_result_is_capped", async () => {
    const report: Message = {
      role: "tool",
      content: [
        { type: "tool_result", toolCallId: "v1", name: "shell", result: "m".repeat(100_000) },
        { type: "tool_result", toolCallId: "v2", name: "shell", error: { message: "f".repeat(100_000) } },
        { type: "tool_result", toolCallId: "v3", name: "shell", result: { small: true } },
      ],
    };
    const loop: LoopStrategy = {
      name: "driver",
      revision: "1",
      snapshot: () => null,
      restore: () => {},
      async run(run: RunController) {
        await run.observe({ kind: "tool.completed", toolCallId: "v0", status: "finished", result: "o".repeat(100_000) });
        await run.observe({ kind: "tool.completed", toolCallId: "v0", status: "error", error: "e".repeat(100_000) });
        await run.observe({ kind: "message", message: report });
      },
    };
    const run = await runWith(() => assert.fail("never runs"), {
      limits: { maxToolResultBytes: CAP },
      slots: { store: createMemorySessionStore(), loop },
    });
    assert.equal(run.completed.length, 2);
    for (const event of run.completed) assert.ok(JSON.stringify(event).length < CAP * 3, `event of ${JSON.stringify(event).length}`);
    const blocks = (run.tools[0]?.content ?? []) as Extract<ContentBlock, { type: "tool_result" }>[];
    assert.match(String(blocks[0]?.result), MARKER);
    assert.match(blocks[1]?.error?.message ?? "", MARKER);
    assert.deepEqual(blocks[2]?.result, { small: true });
    assert.ok(JSON.stringify(blocks).length < CAP * 3);
  });
});
