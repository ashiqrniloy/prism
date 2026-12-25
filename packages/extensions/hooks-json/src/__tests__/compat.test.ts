/**
 * Plan 259 Task 9 (ext-policy H4, P1 hooks-json part): Claude/Codex compatibility — `stop_hook_active` from the
 * kernel's continuation counter, Claude tool-name aliases, a warning for a matcher that matches nothing, and
 * matchers compiled once at setup.
 */
import { describe, expect, it, spyOn } from "bun:test";
import {
  createAgent,
  type ModelProvider,
  providerDone,
  providerTextDelta,
  providerToolCallDelta,
  type ToolDefinition,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { type CommandHookHandler, type HooksJsonConfig, type HooksWarning, hooksJson } from "../index.js";
import * as matchers from "../matchers.js";
import { CLAUDE_TOOL_ALIASES, compileMatcher, toolMatchNames } from "../matchers.js";

const node = process.execPath;

function script(source: string): CommandHookHandler {
  return { type: "command", command: node, args: ["-e", source] };
}

/** A hook with no opinion: reads its input and prints nothing. */
const RECORD = script("process.stdin.resume()");

function tool(name: string, executed: string[]): ToolDefinition {
  return {
    name,
    execute: (_args, context) => {
      executed.push(name);
      return { toolCallId: context.toolCallId, name, value: "ok" };
    },
  };
}

/** A model that calls each named tool once (one call per turn), then answers. */
async function agentCalling(calls: readonly string[], config: object, tools: readonly string[] = calls) {
  const requests: unknown[] = [];
  const executed: string[] = [];
  const warnings: HooksWarning[] = [];
  const provider: ModelProvider = {
    id: "mock",
    async *generate(request) {
      requests.push(request);
      const next = calls[requests.length - 1];
      if (next !== undefined) {
        yield providerToolCallDelta({
          index: 0,
          id: `call_${requests.length}`,
          name: next,
          argumentsText: `{"path":"${requests.length}.txt"}`,
        });
      } else {
        yield providerTextDelta("done");
      }
      yield providerDone();
    },
  };
  const agent = await createAgent({
    model: { provider: "mock", model: "demo" },
    tools: { add: [...new Set(tools)].map((name) => tool(name, executed)) },
    packages: [
      providerPackage("test-provider", [provider]),
      hooksJson({ allowCommands: "all", onWarning: (warning) => warnings.push(warning), config: config as HooksJsonConfig }),
    ],
  });
  return { agent, requests, executed, warnings };
}

const DENY = script('process.stdout.write(JSON.stringify({ decision: "block", reason: "denied by claude matcher" }))');

describe("hooks-json Claude/Codex compatibility", () => {
  it("stop_hook_active_false_on_first_stop_true_on_continuation", async () => {
    const stop = script(
      'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{const i=JSON.parse(s);' +
        'if(!i.stop_hook_active)process.stdout.write(JSON.stringify({decision:"block",reason:"keep going turn "+i.turn}))})',
    );
    const { agent, requests } = await agentCalling([], { Stop: [{ hooks: [stop] }] });
    const result = await (await agent.session({ id: "stop", create: true })).run("go");
    expect(result.status).toBe("completed");
    // Blocked once (first Stop, flag false), then the continuation's Stop sees the flag true and lets the run end.
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1])).toContain("keep going turn 1");
    await agent.dispose();
  });

  it("claude_matcher_bash_runs_on_shell", async () => {
    const { agent, executed } = await agentCalling(["shell"], { PreToolUse: [{ matcher: "Bash", hooks: [DENY] }] });
    await (await agent.session({ id: "bash", create: true })).run("go");
    expect(executed).toHaveLength(0);
    await agent.dispose();
  });

  it("claude_matcher_write_edit_runs_on_write_and_edit", async () => {
    const { agent, executed, requests } = await agentCalling(["write", "edit", "read"], {
      PreToolUse: [{ matcher: "Write|Edit", hooks: [DENY] }],
    });
    await (await agent.session({ id: "we", create: true })).run("go");
    expect(executed).toEqual(["read"]);
    expect(JSON.stringify(requests[1])).toContain("denied by claude matcher");
    expect(JSON.stringify(requests[2])).toContain("denied by claude matcher");
    await agent.dispose();
  });

  it("claude_regex_matcher_matches_an_alias", async () => {
    const { agent, executed, requests } = await agentCalling(["edit"], { PostToolUse: [{ matcher: "^(Edit|MultiEdit)$", hooks: [DENY] }] });
    await (await agent.session({ id: "re", create: true })).run("go");
    // PostToolUse runs after the tool: the result is withheld with the hook's reason.
    expect(executed).toEqual(["edit"]);
    expect(JSON.stringify(requests[1])).toContain("denied by claude matcher");
    await agent.dispose();
  });

  it("matcher_that_matches_nothing_warns_once", async () => {
    const { agent, warnings } = await agentCalling(
      [],
      {
        PreToolUse: [
          { matcher: "Write|NotebookEdit|write", hooks: [RECORD] },
          { matcher: "^Note.*", hooks: [RECORD] },
        ],
        PostToolUse: [{ matcher: "NotebookEdit", hooks: [RECORD] }],
      },
      ["write"],
    );
    const session = await agent.session({ id: "dead", create: true });
    await session.run("one");
    await session.run("two");
    const dead = warnings.filter((warning) => warning.code === "matcher_matches_nothing");
    // One warning per dead literal (keyed by name), across runs; aliases of registered tools and regexes pass.
    expect(dead.map((warning) => warning.handler)).toEqual(["NotebookEdit"]);
    expect(dead[0]?.message).toContain("NotebookEdit");
    await agent.dispose();
  });

  it("matchers_compiled_once", async () => {
    const spy = spyOn(matchers, "compileMatcher");
    try {
      const calls = Array.from({ length: 10 }, () => "write");
      const { agent, executed } = await agentCalling(calls, {
        PreToolUse: [{ matcher: "Write", hooks: [RECORD] }],
        PostToolUse: [{ matcher: "write", hooks: [RECORD] }],
      });
      expect(spy).toHaveBeenCalledTimes(2);
      await (await agent.session({ id: "once", create: true })).run("go");
      expect(executed).toHaveLength(10);
      expect(spy).toHaveBeenCalledTimes(2);
      await agent.dispose();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("CLAUDE_TOOL_ALIASES", () => {
  const rows: readonly [string, string][] = [
    ["shell", "Bash"],
    ["read", "Read"],
    ["write", "Write"],
    ["edit", "Edit"],
    ["edit", "MultiEdit"],
    ["apply_patch", "Edit"],
    ["apply_patch", "MultiEdit"],
    ["apply_patch", "Write"],
    ["rename_symbol", "Edit"],
    ["notebook_edit", "NotebookEdit"],
    ["glob", "Glob"],
    ["grep", "Grep"],
    ["web_fetch", "WebFetch"],
    ["web_crawl", "WebFetch"],
    ["web_search", "WebSearch"],
    ["delegate", "Task"],
  ];
  for (const [prism, claude] of rows) {
    it(`${claude} matches ${prism}`, () => {
      const matches = compileMatcher(claude);
      expect(toolMatchNames(prism).some((name) => matches(name))).toBe(true);
    });
  }

  it("has exactly the rows tested", () => {
    expect(Object.entries(CLAUDE_TOOL_ALIASES).flatMap(([prism, names]) => names.map((name) => [prism, name]))).toEqual(
      rows.map(([prism, claude]) => [prism, claude]),
    );
  });

  it("an unaliased tool matches only its own name", () => {
    expect(toolMatchNames("constructor")).toEqual(["constructor"]);
    expect(toolMatchNames("shell_output")).toEqual(["shell_output"]);
  });
});
