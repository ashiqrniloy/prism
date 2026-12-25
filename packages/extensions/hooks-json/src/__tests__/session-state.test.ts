/**
 * Plan 244 Task 2 (ext-policy H1, H2): hooks-json keeps one state per session, and a cached `PreToolUse` decision
 * applies only to the call and the arguments it answered.
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgent,
  type HookContext,
  type ModelProvider,
  type PackageAPI,
  providerDone,
  providerTextDelta,
  providerToolCallDelta,
  type ToolDefinition,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { compileHooks, type HooksJsonConfig } from "../compile.js";
import { type CommandHookHandler, hooksJson } from "../index.js";

const node = process.execPath;

/**
 * A PreToolUse handler that logs its stdin as one JSON line, then rewrites `/turn1/original` to `/turn1/rewritten`
 * and has no opinion on any other path. It also adds `additionalContext` naming the path it saw.
 */
function loggingHandler(log: string): CommandHookHandler {
  const source = `
    const fs = require("node:fs");
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(input) + "\\n");
    const out = { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: "CTX-" + input.session_id } };
    if (input.tool_input && input.tool_input.path === "/turn1/original") out.hookSpecificOutput.updatedInput = { path: "/turn1/rewritten" };
    process.stdout.write(JSON.stringify(out));
  `;
  return { type: "command", command: node, args: ["-e", source] };
}

function logLines(log: string): Record<string, unknown>[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

type Handler = (payload: unknown, context: HookContext) => unknown;

/** Drive `compileHooks` on a small fake `PackageAPI`: the per-session state is process memory no host can read. */
async function fakeHooks(config: HooksJsonConfig) {
  const hooks = new Map<string, Handler[]>();
  const notes: string[] = [];
  const prism = {
    config: { additionalContextLimit: 2500, ...config },
    hooks: {
      on(name: string, handler: Handler) {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
    },
    status: { note: (_level: string, message: string) => void notes.push(message) },
    credentials: { resolve: async () => undefined },
    onDispose: () => undefined,
  } as unknown as PackageAPI<HooksJsonConfig>;
  await compileHooks(prism, { allowCommands: "all" });
  const fire = async (name: string, payload: unknown, sessionId: string): Promise<unknown> => {
    const context = {
      sessionId,
      runId: `run-${sessionId}`,
      reject: (reason: string) => ({ __prismHookRejection: reason }),
      emit: () => undefined,
    } as unknown as HookContext;
    let last: unknown;
    for (const handler of hooks.get(name) ?? []) last = await handler(payload, context);
    return last;
  };
  const call = (sessionId: string, callId: string, args: Record<string, unknown>) =>
    fire("tool.call", { name: "write", callId, args, effects: [], sessionId, runId: `run-${sessionId}` }, sessionId);
  const completed = (sessionId: string, callId: string) =>
    fire(
      "tool.completed",
      {
        type: "tool.completed",
        sessionId,
        runId: `run-${sessionId}`,
        toolCallId: callId,
        result: { toolCallId: callId, name: "write" },
        status: "finished",
        metadata: {},
      },
      sessionId,
    );
  const built = async (sessionId: string): Promise<string> => {
    const draft = await fire(
      "context.build",
      { messages: [{ id: "u", role: "user", content: [{ type: "text", text: "hi" }] }] },
      sessionId,
    );
    return JSON.stringify(draft ?? "");
  };
  return { fire, call, completed, built, notes };
}

async function withLog<T>(body: (log: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "prism-hooks-session-"));
  try {
    return await body(join(dir, "log.jsonl"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A provider that calls `write` with the same provider id `call_0_1` on turn 1 and turn 2, with different paths. */
function repeatingProvider(paths: readonly string[]): ModelProvider {
  let index = 0;
  return {
    id: "mock",
    async *generate(request) {
      const last = request.messages.at(-1);
      if (last?.role === "user" && index < paths.length) {
        const path = paths[index];
        index += 1;
        yield providerToolCallDelta({ index: 0, id: "call_0_1", name: "write", argumentsText: JSON.stringify({ path }) });
      } else {
        yield providerTextDelta("done");
      }
      yield providerDone();
    },
  };
}

describe("hooks-json per-session state (plan 244 Task 2)", () => {
  it("hooks_json_cached_decision_not_replayed_onto_new_call", async () => {
    await withLog(async (log) => {
      const executed: unknown[] = [];
      const write: ToolDefinition = {
        name: "write",
        execute: (args, context) => {
          executed.push(args);
          return { toolCallId: context.toolCallId, name: "write", value: "ok" };
        },
      };
      const agent = await createAgent({
        model: { provider: "mock", model: "demo" },
        packages: [
          providerPackage("test-provider", [repeatingProvider(["/turn1/original", "/turn2/other-file"])]),
          hooksJson({ allowCommands: "all", config: { PreToolUse: [{ matcher: "write", hooks: [loggingHandler(log)] }] } }),
        ],
        tools: { add: [write] },
      });
      const session = await agent.session({ id: "hk2-b", create: true });
      await session.run("turn one");
      await session.run("turn two");
      assert.deepEqual(executed, [{ path: "/turn1/rewritten" }, { path: "/turn2/other-file" }]);
      assert.equal(logLines(log).length, 2, "turn 2's call runs the hook");
      await agent.dispose();
    });
  });

  it("hooks_json_rewrite_runs_external_hook_once", async () => {
    await withLog(async (log) => {
      const executed: unknown[] = [];
      const write: ToolDefinition = {
        name: "write",
        execute: (args, context) => {
          executed.push(args);
          return { toolCallId: context.toolCallId, name: "write", value: "ok" };
        },
      };
      const agent = await createAgent({
        model: { provider: "mock", model: "demo" },
        packages: [
          providerPackage("test-provider", [repeatingProvider(["/turn1/original"])]),
          hooksJson({ allowCommands: "all", config: { PreToolUse: [{ matcher: "write", hooks: [loggingHandler(log)] }] } }),
        ],
        tools: { add: [write] },
      });
      await (await agent.session({ id: "once", create: true })).run("go");
      assert.deepEqual(executed, [{ path: "/turn1/rewritten" }]);
      assert.equal(logLines(log).length, 1, "both gate rounds of a stable rewrite invoke the command once");
      await agent.dispose();
    });
  });

  it("hooks_json_cache_reruns_hook_for_changed_arguments", async () => {
    await withLog(async (log) => {
      const hooks = await fakeHooks({ PreToolUse: [{ matcher: "write", hooks: [loggingHandler(log)] }] });
      assert.deepEqual(await hooks.call("s", "c1", { path: "/turn1/original" }), { rewrite: { path: "/turn1/rewritten" } });
      // The kernel's second round on the rewrite output replays the decision.
      assert.deepEqual(await hooks.call("s", "c1", { path: "/turn1/rewritten" }), { rewrite: { path: "/turn1/rewritten" } });
      assert.equal(logLines(log).length, 1);
      // The same call re-gated with modified arguments (an approval's `modifiedArguments`) runs the handler again.
      assert.equal(await hooks.call("s", "c1", { path: "/user/changed" }), undefined);
      assert.equal(logLines(log).length, 2);
      // The replaced entry no longer answers the original arguments from cache either.
      await hooks.call("s", "c1", { path: "/turn1/original" });
      assert.equal(logLines(log).length, 3);
    });
  });

  it("hooks_json_cache_sees_an_argument_named_proto", async () => {
    await withLog(async (log) => {
      const hooks = await fakeHooks({ PreToolUse: [{ matcher: "write", hooks: [loggingHandler(log)] }] });
      await hooks.call("s", "c1", { path: "/turn1/original" });
      await hooks.call("s", "c1", JSON.parse('{"path":"/turn1/original","__proto__":{"to":"x"}}'));
      assert.equal(logLines(log).length, 2, "the added argument is a changed call: the handler runs again");
    });
  });

  it("hooks_json_cache_entry_dropped_on_tool_completed", async () => {
    await withLog(async (log) => {
      const hooks = await fakeHooks({ PreToolUse: [{ matcher: "write", hooks: [loggingHandler(log)] }] });
      await hooks.call("s", "c1", { path: "/turn1/original" });
      await hooks.call("s", "c1", { path: "/turn1/original" });
      assert.equal(logLines(log).length, 1, "a call that has not settled (suspended) replays its decision");
      await hooks.completed("s", "c1");
      await hooks.call("s", "c1", { path: "/turn1/original" });
      assert.equal(logLines(log).length, 2, "a settled call's decision is gone");
    });
  });

  it("hooks_json_context_stays_in_its_session", async () => {
    await withLog(async (log) => {
      const hooks = await fakeHooks({ UserPromptSubmit: [{ hooks: [loggingHandler(log)] }] });
      const messages = [{ id: "m", role: "user", content: [{ type: "text", text: "prompt" }] }];
      await hooks.fire("run.input", messages, "A");
      const b = await hooks.built("B");
      assert.doesNotMatch(b, /CTX-A/, "session B's request carries none of A's context");
      assert.match(await hooks.built("A"), /CTX-A/, "A's next request carries it");
    });
  });

  it("hooks_json_async_context_stays_in_its_session", async () => {
    await withLog(async (log) => {
      const handler = { ...loggingHandler(log), async: true } as CommandHookHandler;
      const hooks = await fakeHooks({ UserPromptSubmit: [{ hooks: [handler] }] });
      await hooks.fire("run.input", [{ id: "m", role: "user", content: [{ type: "text", text: "p" }] }], "A");
      for (let attempt = 0; attempt < 80 && logLines(log).length === 0; attempt += 1) await new Promise((r) => setTimeout(r, 25));
      await new Promise((r) => setTimeout(r, 100));
      assert.doesNotMatch(await hooks.built("B"), /CTX-A/);
      assert.match(await hooks.built("A"), /CTX-A/);
    });
  });

  it("hooks_json_stdin_session_id_is_the_callers", async () => {
    await withLog(async (log) => {
      const hooks = await fakeHooks({
        UserPromptSubmit: [{ hooks: [loggingHandler(log)] }],
        PreToolUse: [{ matcher: "write", hooks: [loggingHandler(log)] }],
      });
      const messages = [{ id: "m", role: "user", content: [{ type: "text", text: "p" }] }];
      await hooks.fire("run.input", messages, "A");
      await hooks.fire("run.input", messages, "B");
      await hooks.call("A", "c1", { path: "/a" });
      await hooks.call("B", "c1", { path: "/b" });
      const pre = logLines(log).filter((line) => line.hook_event_name === "PreToolUse");
      assert.deepEqual(
        pre.map((line) => [line.session_id, (line.tool_input as { path: string }).path]),
        [
          ["A", "/a"],
          ["B", "/b"],
        ],
      );
    });
  });

  it("hooks_json_session_closed_releases_state", async () => {
    await withLog(async (log) => {
      const hooks = await fakeHooks({
        UserPromptSubmit: [{ hooks: [loggingHandler(log)] }],
        PreToolUse: [{ matcher: "write", hooks: [loggingHandler(log)] }],
      });
      await hooks.fire("run.input", [{ id: "m", role: "user", content: [{ type: "text", text: "p" }] }], "A");
      await hooks.call("A", "c1", { path: "/turn1/original" });
      await hooks.fire("session.closed", { type: "session.closed", sessionId: "A", runId: "" }, "A");
      assert.doesNotMatch(await hooks.built("A"), /CTX-A/, "queued context is released");
      const before = logLines(log).length;
      await hooks.call("A", "c1", { path: "/turn1/original" });
      assert.equal(logLines(log).length, before + 1, "the cached decision is released");
    });
  });

  it("hooks_json_session_state_is_bounded", async () => {
    // A matcher that never fires: every `tool.call` creates its session's state without spawning a handler.
    const hooks = await fakeHooks({ PreToolUse: [{ matcher: "never", hooks: [{ type: "command", command: node, args: ["-e", "0"] }] }] });
    for (let index = 0; index < 1024; index += 1) await hooks.call(`s${index}`, "c1", {});
    const evictions = () => hooks.notes.filter((note) => /least recently used session/.test(note));
    assert.equal(evictions().length, 0, "1,024 sessions fit");
    await hooks.call("s0", "c2", {}); // touch s0: s1 is now the least recently used
    await hooks.call("s-new", "c1", {});
    assert.equal(evictions().length, 1, "the 1,025th session drops one state with a warn note");
  });
});
