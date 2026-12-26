import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCallbackBroker } from "../driver-kit/index.js";
import type {
  AgentEvent,
  ExternalActivity,
  ExternalToolDecision,
  JsonValue,
  Message,
  RunController,
  ToolCallDecision,
} from "../index.js";
import { createScriptedHostUi, loopConformance } from "../testing/index.js";

/** A driver-shaped loop: it never calls `turn()`, so every effect goes through the driver primitives. */
function driverLoop(body: (run: RunController) => Promise<void>, durable = false) {
  return {
    name: "driver",
    revision: "1",
    run: body,
    ...(durable ? { snapshot: () => null, restore: () => {} } : {}),
  };
}

const request = (name = "write_file") => ({ toolCallId: "t1", name, args: { path: "a.ts" }, effects: ["write" as const] });
const of = (events: readonly AgentEvent[], type: string) => events.filter((event) => event.type === type);

describe("driver primitives", () => {
  it("observe_never_fires_tool_call", async () => {
    let probes = 0;
    const { events } = await loopConformance({
      probe: false,
      loop: driverLoop(async (run) => {
        await run.observe({ kind: "tool.started", call: { id: "t1", name: "write_file", args: { path: "a.ts" } } });
        await run.observe({ kind: "tool.progress", toolCallId: "t1", progress: "half" });
        await run.observe({ kind: "tool.completed", toolCallId: "t1", status: "finished", result: "ok" });
      }),
      hooks: (hooks) => {
        hooks.on("tool.call", () => {
          probes += 1;
          return undefined;
        });
      },
    });
    assert.equal(probes, 0);
    for (const type of ["tool.started", "tool.progress", "tool.completed"]) {
      const [event] = of(events, type);
      assert.equal(event?.origin?.executedBy, "external", type);
    }
    assert.equal((of(events, "tool.completed")[0] as { status: string }).status, "finished");
  });

  it("thinking_deltas_persist_as_thinking_content", async () => {
    const { events, session } = await loopConformance({
      loop: driverLoop(async (run) => {
        await run.observe({ kind: "message.delta", content: { type: "thinking", text: "hm" } });
        await run.observe({
          kind: "message",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", text: "hm" },
              { type: "text", text: "done" },
            ],
          },
        });
      }),
    });
    assert.equal(of(events, "message.delta").length, 1);
    const assistant = (await session!.messages()).find((message) => message.role === "assistant");
    assert.deepEqual(
      assistant?.content.map((block) => block.type),
      ["thinking", "text"],
    );
    assert.equal((assistant?.metadata?.origin as { executedBy?: string } | undefined)?.executedBy, "external");
  });

  it("observe_every_activity_kind", async () => {
    const activities: ExternalActivity[] = [
      { kind: "message.delta", content: { type: "text", text: "a" } },
      { kind: "message", message: { role: "assistant", content: [{ type: "text", text: "a" }] } },
      { kind: "tool.started", call: { id: "t1", name: "x" } },
      { kind: "tool.progress", toolCallId: "t1", progress: 1 },
      { kind: "tool.completed", toolCallId: "t1", status: "error", error: "boom" },
      { kind: "skill", name: "s", source: "native", resolved: true },
      { kind: "file", path: "a", change: "created", source: "agent" },
      { kind: "plan", entries: [{ title: "x", status: "done" }] },
      { kind: "subagent", phase: "started", id: "sa", name: "n", parentToolCallId: "t0" },
      { kind: "file", path: "b", change: "modified", source: "diff" },
      { kind: "subagent", phase: "completed", id: "sa", result: "r" },
      { kind: "file", path: "c", change: "deleted", source: "diff" },
      { kind: "compaction", phase: "started" },
      { kind: "notice", level: "warn", code: "rate", message: "slow" },
      { kind: "usage", usage: { inputTokens: 3, outputTokens: 4 } },
      { kind: "raw", vendor: "v", type: "t", data: { a: 1 } },
    ];
    const { events, result } = await loopConformance({
      loop: driverLoop(async (run) => {
        for (const activity of activities) await run.observe(activity);
      }),
    });
    const packages = events.filter((event): event is Extract<AgentEvent, { type: "package.event" }> => event.type === "package.event");
    const names = packages.map((event) => event.name).filter((name) => name.startsWith("agent."));
    assert.deepEqual(names, [
      "agent.skill",
      "agent.file",
      "agent.plan",
      "agent.subagent",
      "agent.file",
      "agent.subagent",
      "agent.file",
      "agent.compaction",
      "agent.notice",
      "agent.raw",
    ]);
    const owners = new Set(packages.filter((event) => event.name.startsWith("agent.")).map((event) => event.package));
    assert.equal(owners.size, 1, "agent.* events are owned by the loop slot owner");
    // Activity inside a subagent inherits the nested scope; activity outside does not.
    const files = packages.filter((event) => event.name === "agent.file");
    assert.equal(files[0]?.origin?.depth, 0);
    assert.equal(files[1]?.origin?.depth, 1);
    assert.equal(files[1]?.origin?.subagentId, "sa");
    assert.equal(files[1]?.origin?.parentToolCallId, "t0");
    assert.equal(files[2]?.origin?.depth, 0);
    assert.equal((of(events, "tool.completed")[0] as { status: string }).status, "error");
    assert.equal(result?.usage?.inputTokens, 3);
    assert.equal(result?.usage?.outputTokens, 4);
  });

  it("observed_tool_calls_count_against_limits", async () => {
    const { result, error } = await loopConformance({
      limits: { maxToolCalls: 1 },
      loop: driverLoop(async (run) => {
        await run.observe({ kind: "tool.started", call: { id: "t1", name: "x" } });
        await run.observe({ kind: "tool.started", call: { id: "t2", name: "x" } });
      }),
    });
    assert.notEqual(result?.status, "completed");
    assert.ok(error, "expected the second observed call to exceed maxToolCalls");
  });

  it("non_resumable_ask_without_ui_denies", async () => {
    let decision: ExternalToolDecision | undefined;
    await loopConformance({
      loop: driverLoop(async (run) => {
        decision = await run.ask(request());
      }),
      hooks: (hooks) => {
        hooks.on("tool.call", () => ({ ask: "needs approval" }) satisfies ToolCallDecision);
      },
    });
    assert.deepEqual(decision, { allow: false, reason: "non_interactive" });
  });

  it("non_object_ask_arguments_are_denied_before_hooks_and_prompts", async () => {
    const inputs: readonly unknown[] = ["rm -rf /", ["rm", "-rf", "/"], 7, true];
    for (const input of inputs) {
      let decision: ExternalToolDecision | undefined;
      let hookCalls = 0;
      const scripted = createScriptedHostUi({ confirm: true });
      const { events } = await loopConformance({
        probe: false,
        host: { ui: scripted.ui },
        loop: driverLoop(async (run) => {
          decision = await run.ask({ toolCallId: "t1", name: "shell", args: input as JsonValue, effects: ["execute"] });
        }),
        hooks: (hooks) => {
          hooks.on("tool.call", () => {
            hookCalls += 1;
            return "allow";
          });
        },
      });
      assert.deepEqual(decision, { allow: false, reason: "invalid_arguments" }, `input ${JSON.stringify(input)}`);
      assert.equal(hookCalls, 0, "no tool.call hook runs, even one that allows");
      assert.equal(scripted.requests.length, 0, "no prompt is sent");
      if (typeof input === "string") assert.ok(!JSON.stringify(events).includes(input), "the raw input never reaches events");
    }
  });

  it("ask_treats_nullish_and_object_arguments_as_before", async () => {
    const cases: readonly { readonly args: unknown; readonly expected: unknown }[] = [
      { args: undefined, expected: {} },
      { args: null, expected: {} },
      { args: {}, expected: {} },
      { args: { path: "a.ts", nested: [1, { ok: true }] }, expected: { path: "a.ts", nested: [1, { ok: true }] } },
    ];
    for (const { args, expected } of cases) {
      let decision: ExternalToolDecision | undefined;
      let seenArgs: unknown;
      await loopConformance({
        probe: false,
        loop: driverLoop(async (run) => {
          decision = await run.ask({ toolCallId: "t1", name: "write_file", args: args as JsonValue, effects: ["write"] });
        }),
        hooks: (hooks) => {
          hooks.on("tool.call", (payload) => {
            seenArgs = payload.args;
            return "allow";
          });
        },
      });
      assert.deepEqual(decision, { allow: true });
      assert.deepEqual(seenArgs, expected);
    }
  });

  it("broker_denies_non_object_vendor_input", async () => {
    const dir = await mkdtemp(join(tmpdir(), "prism-broker-ask-"));
    const scripted = createScriptedHostUi({ confirm: true });
    let hookCalls = 0;
    let answer: unknown;
    try {
      await loopConformance({
        probe: false,
        host: { ui: scripted.ui },
        loop: driverLoop(async (run) => {
          const broker = await createCallbackBroker(run, {
            runDir: dir,
            hookCodec: {
              decode: () => ({
                kind: "pre-tool",
                request: { toolCallId: "v1", name: "shell", args: "rm -rf /" as JsonValue, effects: ["execute"] },
              }),
              encode: (value) => ({ exitCode: 0, stdout: JSON.stringify(value) }),
            },
            failClosed: { exitCode: 2, stdout: '{"allow":false}' },
            timeoutMs: 5_000,
          });
          try {
            const response = await fetch(`${broker.url}/hook`, {
              method: "POST",
              headers: { authorization: `Bearer ${broker.token}`, "content-type": "application/json" },
              body: "{}",
            });
            const relay = (await response.json()) as { stdout: string };
            answer = JSON.parse(relay.stdout);
          } finally {
            await broker.close();
          }
        }),
        hooks: (hooks) => {
          hooks.on("tool.call", () => {
            hookCalls += 1;
            return "allow";
          });
        },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    assert.deepEqual(answer, {
      allow: false,
      reason: "invalid_arguments",
      message: "the tool arguments must be a JSON object; the call was denied",
    });
    assert.equal(hookCalls, 0);
    assert.equal(scripted.requests.length, 0);
    assert.ok(!JSON.stringify(answer).includes("rm -rf /"), "raw input is not echoed");
  });

  it("ask_inline_confirm", async () => {
    const run = async (answer: boolean | { status: "dismissed" }) => {
      let decision: ExternalToolDecision | undefined;
      const scripted = createScriptedHostUi({ confirm: answer });
      await loopConformance({
        host: { ui: scripted.ui },
        loop: driverLoop(async (controller) => {
          decision = await controller.ask(request());
        }),
        hooks: (hooks) => {
          hooks.on("tool.call", () => ({ ask: "needs approval" }) satisfies ToolCallDecision);
        },
      });
      return decision;
    };
    assert.deepEqual(await run(true), { allow: true });
    assert.equal(((await run(false)) as { allow: boolean }).allow, false);
    assert.equal(((await run({ status: "dismissed" })) as { allow: boolean }).allow, false);
  });

  it("resumable_ask_stages_and_suspends_at_loop_end", async () => {
    let decision: ExternalToolDecision | undefined;
    const { result, events } = await loopConformance({
      loop: driverLoop(async (run) => {
        decision = await run.ask(request());
      }, true),
      hooks: (hooks) => {
        hooks.on("tool.call", () => ({ ask: "needs approval" }) satisfies ToolCallDecision);
      },
    });
    assert.deepEqual(decision, { allow: false, reason: "approval_pending" });
    assert.equal(of(events, "decision.pending").length, 1);
    assert.equal(result?.status, "suspended");
  });

  it("ask_rewrite_and_respond_flags", async () => {
    const decide = async (hookResult: ToolCallDecision, support: { rewrite?: boolean; respond?: boolean }) => {
      let decision: ExternalToolDecision | undefined;
      await loopConformance({
        loop: driverLoop(async (run) => {
          decision = await run.ask(request(), support);
        }),
        hooks: (hooks) => {
          hooks.on("tool.call", () => hookResult);
        },
      });
      return decision;
    };
    const rewrite: ToolCallDecision = { rewrite: { path: "b.ts" } };
    assert.deepEqual(await decide(rewrite, {}), { allow: false, reason: "rewrite_unsupported" });
    assert.deepEqual(await decide(rewrite, { rewrite: true }), { allow: true, args: { path: "b.ts" } });
    const respond: ToolCallDecision = { respond: { toolCallId: "t1", name: "write_file", value: "cached" } };
    assert.deepEqual(await decide(respond, {}), { allow: false, reason: "respond_unsupported" });
    assert.deepEqual(await decide(respond, { respond: true }), { respond: "cached" });
    assert.deepEqual(await decide({ deny: "no" }, {}), { allow: false, reason: "no" });
    assert.deepEqual(await decide("allow", {}), { allow: true });
  });

  it("driver_ask_regates_a_rewrite", async () => {
    let decision: ExternalToolDecision | undefined;
    await loopConformance({
      loop: driverLoop(async (run) => {
        decision = await run.ask(request(), { rewrite: true });
      }),
      hooks: (hooks) => {
        hooks.on("tool.call", () => ({ rewrite: { path: "b.ts" } }));
        hooks.on("tool.call", (call) => (String(call.args.path).endsWith(".ts") ? { deny: "no ts" } : undefined));
      },
    });
    assert.deepEqual(decision, { allow: false, reason: "no ts" });
  });

  it("ask_throwing_gate_denies", async () => {
    let decision: ExternalToolDecision | undefined;
    await loopConformance({
      probe: false,
      loop: driverLoop(async (run) => {
        decision = await run.ask(request());
      }),
      hooks: (hooks) => {
        hooks.on("tool.call", () => {
          throw new Error("gate down");
        });
      },
    });
    assert.equal((decision as { allow: boolean }).allow, false);
  });

  it("steers_yields_queued_input_without_turn", async () => {
    const seen: string[] = [];
    const { events } = await loopConformance({
      loop: driverLoop(async (run) => {
        const iterator = run.steers()[Symbol.asyncIterator]();
        const first = iterator.next();
        run.session.steer("keep this");
        run.session.steer("drop this");
        run.session.steer("and this");
        const a = (await first).value as Message;
        const b = (await iterator.next()).value as Message;
        seen.push(...[a, b].map((message) => (message.content[0] as { text: string }).text));
        await iterator.return?.();
      }),
      hooks: (hooks) => {
        hooks.on("run.input", (messages: readonly Message[]) =>
          messages.filter((message) => (message.content[0] as { text?: string }).text !== "drop this"),
        );
      },
    });
    assert.deepEqual(seen, ["keep this", "and this"]);
    assert.equal(of(events, "turn.started").length, 0);
  });

  it("end_returns_reason_from_callback", async () => {
    const results: unknown[] = [];
    await loopConformance({
      limits: { maxContinuations: 1 },
      loop: driverLoop(async (run) => {
        for (let i = 0; i < 2; i += 1) {
          results.push(await new Promise((resolve) => setTimeout(() => void run.end().then(resolve), 1)));
        }
      }),
      hooks: (hooks) => {
        hooks.on("run.end", () => ({ continue: { reason: "keep going" } }));
      },
    });
    assert.deepEqual(results, [{ continue: true, reason: "keep going" }, { continue: false }]);
  });
});

describe("json-rpc peer", () => {
  it("peer_awaits_async_on_notification", async () => {
    const { PassThrough } = await import("node:stream");
    const { createJsonRpcPeer } = await import("../driver-kit/index.js");
    const readable = new PassThrough();
    const seen: number[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const peer = createJsonRpcPeer({
      readable,
      writable: new PassThrough(),
      onNotification: async (_method, params) => {
        seen.push((params as { n: number }).n);
        if (seen.length === 1) await gate;
      },
    });
    readable.end(`${[1, 2, 3].map((n) => JSON.stringify({ jsonrpc: "2.0", method: "tick", params: { n } })).join("\n")}\n`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(seen, [1], "the read loop waits for the handler");
    release();
    await peer.closed;
    assert.deepEqual(seen, [1, 2, 3]);
  });

  it("peer_rejecting_on_notification_rejects_closed_and_pending", async () => {
    const { PassThrough } = await import("node:stream");
    const { createJsonRpcPeer } = await import("../driver-kit/index.js");
    const readable = new PassThrough();
    const peer = createJsonRpcPeer({
      readable,
      writable: new PassThrough(),
      onNotification: async () => {
        throw new Error("handler failed");
      },
    });
    const pending = peer.request("never");
    readable.write(`${JSON.stringify({ jsonrpc: "2.0", method: "tick" })}\n`);
    await assert.rejects(peer.closed, /handler failed/);
    await assert.rejects(pending, /json-rpc peer closed/);
  });

  it("request_handler_that_calls_back_does_not_deadlock", async () => {
    const { PassThrough } = await import("node:stream");
    const { createJsonRpcPeer, readJsonl } = await import("../driver-kit/index.js");
    // Vendor side: `toClient` carries vendor→client lines; `toVendor` carries the client's writes.
    const toClient = new PassThrough();
    const toVendor = new PassThrough();
    const peer = createJsonRpcPeer({
      readable: toClient,
      writable: toVendor,
      // Default concurrency (1): the handler awaits a round trip back to the vendor.
      onRequest: async () => ({ echoed: await peer.request("vendor.echo", { n: 7 }) }),
    });
    const vendor = (async () => {
      const replies: unknown[] = [];
      for await (const item of readJsonl(toVendor, { maxLineBytes: 4096 })) {
        const message = (item as { value: Record<string, unknown> }).value;
        if (message.method === "vendor.echo")
          toClient.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: message.params })}\n`);
        else {
          replies.push(message);
          return replies;
        }
      }
      return replies;
    })();
    toClient.write(`${JSON.stringify({ jsonrpc: "2.0", id: "approval-1", method: "approval.request" })}\n`);
    const replies = await Promise.race([vendor, new Promise((_, reject) => setTimeout(() => reject(new Error("deadlock")), 1000))]);
    assert.deepEqual(replies, [{ jsonrpc: "2.0", id: "approval-1", result: { echoed: { n: 7 } } }]);
    toClient.end();
    await peer.closed;
  });

  it("request_past_the_limit_gets_too_many_concurrent_requests", async () => {
    const { PassThrough } = await import("node:stream");
    const { createJsonRpcPeer, readJsonl } = await import("../driver-kit/index.js");
    const toClient = new PassThrough();
    const toVendor = new PassThrough();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const errors: unknown[] = [];
    const peer = createJsonRpcPeer({
      readable: toClient,
      writable: toVendor,
      onRequest: async () => {
        await gate;
        return "done";
      },
      onRequestError: (_method, error) => errors.push(error),
    });
    const replies = readJsonl(toVendor, { maxLineBytes: 4096 });
    toClient.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "slow" })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "slow" })}\n`,
    );
    const first = await replies.next();
    assert.deepEqual((first.value as { value: unknown }).value, {
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32000, message: "too many concurrent requests" },
    });
    release();
    const second = await replies.next();
    assert.deepEqual((second.value as { value: unknown }).value, { jsonrpc: "2.0", id: 1, result: "done" });
    assert.equal(errors.length, 1);
    toClient.end();
    await peer.closed;
  });

  it("peer_reports_an_oversize_line_and_keeps_reading", async () => {
    const { PassThrough } = await import("node:stream");
    const { createJsonRpcPeer } = await import("../driver-kit/index.js");
    const readable = new PassThrough();
    const invalid: unknown[] = [];
    const seen: string[] = [];
    const peer = createJsonRpcPeer({
      readable,
      writable: new PassThrough(),
      maxLineBytes: 64,
      onInvalid: (item) => invalid.push(item),
      onNotification: (method) => {
        seen.push(method);
      },
    });
    readable.end(
      `${JSON.stringify({ jsonrpc: "2.0", method: "a" })}\n${"x".repeat(500)}\n${JSON.stringify({ jsonrpc: "2.0", method: "b" })}\n`,
    );
    await peer.closed;
    assert.deepEqual(seen, ["a", "b"]);
    assert.deepEqual(invalid, [{ kind: "invalid", raw: "<line over 64 bytes>" }]);
  });
});

describe("readJsonl oversize", () => {
  const collect = async (iterable: AsyncIterable<unknown>) => {
    const out: unknown[] = [];
    for await (const item of iterable) out.push(item);
    return out;
  };

  it("default_read_jsonl_still_fails_on_oversize", async () => {
    const { readJsonl } = await import("../driver-kit/index.js");
    await assert.rejects(collect(readJsonl(['{"a":1}\n', "y".repeat(100), "\n"], { maxLineBytes: 16 })), /jsonl_line_too_long/);
    await assert.rejects(collect(readJsonl([`${"y".repeat(100)}\n`], { maxLineBytes: 16 })), /jsonl_line_too_long/);
  });

  it("skip_mode_discards_an_oversize_line_across_chunks", async () => {
    const { readJsonl } = await import("../driver-kit/index.js");
    const over = { kind: "invalid", raw: "<line over 16 bytes>" };
    // Split across chunks, whole in one chunk, and unterminated at the end of the stream.
    const chunks = ['{"a":1}\nzzzz', "z".repeat(40), 'zz\n{"b":2}\n', `${"q".repeat(40)}\n`, '{"c":3}\n', "w".repeat(40)];
    assert.deepEqual(await collect(readJsonl(chunks, { maxLineBytes: 16, oversize: "skip" })), [
      { kind: "value", value: { a: 1 } },
      over,
      { kind: "value", value: { b: 2 } },
      over,
      { kind: "value", value: { c: 3 } },
      over,
    ]);
  });

  it("skip_mode_counts_oversize_lines_against_max_lines", async () => {
    const { readJsonl } = await import("../driver-kit/index.js");
    await assert.rejects(
      collect(readJsonl([`${"q".repeat(40)}\n`, `${"q".repeat(40)}\n`], { maxLineBytes: 16, oversize: "skip", maxLines: 1 })),
      /more than 1 lines/,
    );
  });
});

describe("redactedStderr carry-over window", () => {
  const ring = async (chunks: readonly string[], secrets: readonly string[], maxBytes = 1000) => {
    const { redactedStderr } = await import("../driver-kit/index.js");
    const { createSecretRedactor } = await import("../index.js");
    const stderr = redactedStderr(
      (async function* () {
        yield* chunks;
      })(),
      createSecretRedactor(secrets),
      { maxBytes, secrets },
    );
    await stderr.done;
    return stderr.text();
  };

  it("secret_split_across_stderr_chunks_is_masked", async () => {
    const key = "sk-live-0123456789";
    assert.equal(await ring(["error: key=sk-li", "ve-0123", "456789 rejected"], [key]), "error: key=[REDACTED] rejected");
    // Every split point, including a secret that ends the stream.
    for (let at = 1; at < key.length; at++) {
      const text = await ring([`a ${key.slice(0, at)}`, `${key.slice(at)}`], [key]);
      assert.equal(text, "a [REDACTED]");
    }
  });

  it("window_flushes_at_end_and_keeps_text_that_is_no_secret", async () => {
    assert.equal(await ring(["abc", "def"], ["0123456789"]), "abcdef");
    assert.equal(await ring(["xx sk-1 yy sk-", "1"], ["sk-1"]), "xx [REDACTED] yy [REDACTED]");
    assert.equal(await ring(["lots of text sk-1 end"], ["sk-1"], 16), "f text [REDACTED] end".slice(-16));
  });
});
