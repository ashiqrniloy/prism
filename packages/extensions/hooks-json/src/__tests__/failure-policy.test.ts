/**
 * Plan 259 Task 8 (ext-policy S5): `onFailure: "block"` fails closed, a truncated output is a failure, the spill
 * directory is private to the agent, and a command hook gets a base environment, not the whole parent environment.
 */
import { describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createAgent,
  type ModelProvider,
  PackageLoadError,
  providerDone,
  providerTextDelta,
  providerToolCallDelta,
  type ToolDefinition,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { type CommandHookHandler, type HooksJsonConfig, type HooksJsonOptions, type HooksWarning, hooksJson } from "../index.js";

const node = process.execPath;
const posix = process.platform !== "win32";

function script(source: string, extra: Partial<CommandHookHandler> = {}): CommandHookHandler {
  return { type: "command", command: node, args: ["-e", source], ...extra };
}

const hang = (extra: Partial<CommandHookHandler> = {}) => script("setTimeout(() => {}, 10000)", { timeout: 0.3, ...extra });

/** An agent whose model calls `write` once, then answers; records requests and executed calls. */
async function toolAgent(config: object, options: HooksJsonOptions = {}) {
  const requests: unknown[] = [];
  const executed: unknown[] = [];
  const warnings: HooksWarning[] = [];
  const provider: ModelProvider = {
    id: "mock",
    async *generate(request) {
      requests.push(request);
      if (requests.length === 1) {
        yield providerToolCallDelta({ index: 0, id: "call_1", name: "write", argumentsText: '{"path":"a.txt"}' });
      } else {
        yield providerTextDelta("done");
      }
      yield providerDone();
    },
  };
  const write: ToolDefinition = {
    name: "write",
    execute: (args, context) => {
      executed.push(args);
      return { toolCallId: context.toolCallId, name: "write", value: "written" };
    },
  };
  const agent = await createAgent({
    model: { provider: "mock", model: "demo" },
    tools: { add: [write] },
    packages: [
      providerPackage("test-provider", [provider]),
      hooksJson({
        allowCommands: "all",
        onWarning: (warning) => warnings.push(warning),
        ...options,
        config: config as HooksJsonConfig,
      }),
    ],
  });
  return { agent, requests, executed, warnings };
}

/** An agent with a text-only model that records requests. */
async function textAgent(config: object, options: HooksJsonOptions = {}) {
  const requests: unknown[] = [];
  const agent = await createAgent({
    model: { provider: "mock", model: "demo" },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate(request) {
            requests.push(request);
            yield providerTextDelta("ok");
            yield providerDone();
          },
        },
      ]),
      hooksJson({ allowCommands: "all", ...options, config: config as HooksJsonConfig }),
    ],
  });
  return { agent, requests };
}

describe("hooks-json onFailure", () => {
  it("pre_tool_use_timeout_passes_by_default", async () => {
    const { agent, executed, warnings } = await toolAgent({ PreToolUse: [{ hooks: [hang()] }] });
    await (await agent.session({ id: "default", create: true })).run("go");
    expect(executed).toHaveLength(1);
    expect(warnings.map((warning) => warning.code)).toContain("handler_timed_out");
    await agent.dispose();
  });

  it("pre_tool_use_timeout_blocks_with_on_failure_block", async () => {
    const { agent, executed, requests } = await toolAgent({ PreToolUse: [{ hooks: [hang({ onFailure: "block" })] }] });
    await (await agent.session({ id: "block", create: true })).run("go");
    expect(executed).toHaveLength(0);
    expect(JSON.stringify(requests[1])).toMatch(/hooks-json denied: .+ failed \(timed out after 0.3s\)/);
    await agent.dispose();
  });

  it("truncated_deny_is_a_failure", async () => {
    const deny = `process.stdout.write(JSON.stringify({ decision: "block", reason: "${"r".repeat(200)}" }))`;
    const config = (handler: CommandHookHandler) => ({ maxOutputChars: 64, PreToolUse: [{ hooks: [handler] }] });

    const open = await toolAgent(config(script(deny)));
    await (await open.agent.session({ id: "warn", create: true })).run("go");
    expect(open.executed).toHaveLength(1);
    expect(open.warnings.find((warning) => warning.code === "handler_failed")?.message).toBe("output exceeded maxOutputChars");
    await open.agent.dispose();

    const closed = await toolAgent(config(script(deny, { onFailure: "block" })));
    await (await closed.agent.session({ id: "block", create: true })).run("go");
    expect(closed.executed).toHaveLength(0);
    expect(JSON.stringify(closed.requests[1])).toContain("output exceeded maxOutputChars");
    await closed.agent.dispose();
  });

  it("a_failed_user_prompt_submit_hook_with_block_rejects_the_run", async () => {
    const { agent, requests } = await textAgent({
      UserPromptSubmit: [{ hooks: [script("process.exit(1)", { onFailure: "block" })] }],
    });
    const result = await (await agent.session({ id: "ups", create: true })).run("go").catch((error: unknown) => error);
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(result, Object.getOwnPropertyNames(result ?? {}))).toContain("hooks-json denied:");
    await agent.dispose();
  });

  it("a_failed_post_tool_use_hook_with_block_withholds_the_result", async () => {
    const { agent, executed, requests } = await toolAgent({
      PostToolUse: [{ hooks: [script("process.exit(3)", { onFailure: "block" })] }],
    });
    await (await agent.session({ id: "post", create: true })).run("go");
    expect(executed).toHaveLength(1);
    const next = JSON.stringify(requests[1]);
    expect(next).toContain("hooks-json denied:");
    expect(next).not.toContain('"written"');
    await agent.dispose();
  });

  it("a_failed_stop_hook_with_block_continues_the_run_once", async () => {
    const { agent, requests } = await textAgent({ Stop: [{ hooks: [script("process.exit(1)", { onFailure: "block" })] }] });
    const result = await (await agent.session({ id: "stop", create: true })).run("go");
    expect(result.status).toBe("completed");
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1])).toContain("hooks-json denied:");
    await agent.dispose();
  });
});

describe.skipIf(!posix)("hooks-json spill directory", () => {
  const big = (marker: string) =>
    script(`process.stdout.write(JSON.stringify({ hookSpecificOutput: { additionalContext: "${marker}".repeat(200) } }))`);

  async function spilledFile(): Promise<{ file: string; dispose: () => Promise<void> }> {
    const { agent, requests } = await textAgent({ additionalContextLimit: 1, UserPromptSubmit: [{ hooks: [big("x")] }] });
    await (await agent.session({ id: "spill", create: true })).run("go");
    const file = JSON.stringify(requests[0]).match(/written to (\S+\.txt)/)?.[1];
    if (file === undefined) throw new Error("no spill pointer");
    return { file, dispose: () => agent.dispose() };
  }

  it("spill_directory_is_private_and_per_agent", async () => {
    const first = await spilledFile();
    const second = await spilledFile();
    const dir = dirname(first.file);
    expect(dirname(second.file)).not.toBe(dir);
    expect(dir.startsWith(join(tmpdir(), "prism-hooks-"))).toBe(true);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(first.file).mode & 0o777).toBe(0o600);
    expect(readFileSync(first.file, "utf8")).toBe("x".repeat(200));
    await first.dispose();
    await second.dispose();
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(dirname(second.file))).toBe(false);
  });

  it("host_output_dir_that_is_world_writable_fails_the_load", async () => {
    const root = mkdtempSync(join(tmpdir(), "prism-hooks-host-"));
    try {
      const open = join(root, "open");
      const fresh = join(root, "fresh");
      const link = join(root, "link");
      const { agent } = await textAgent({}, { hookOutputDir: fresh });
      expect(statSync(fresh).mode & 0o777).toBe(0o700);
      await agent.dispose();
      expect(existsSync(fresh)).toBe(true);

      mkdirSync(open);
      chmodSync(open, 0o777);
      symlinkSync(fresh, link);
      for (const dir of [open, link]) {
        let error: unknown;
        await textAgent({}, { hookOutputDir: dir }).catch((caught: unknown) => {
          error = caught;
        });
        expect(error).toBeInstanceOf(PackageLoadError);
        expect((error as Error).message).toContain("hookOutputDir");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("hooks-json hook environment", () => {
  const echoSecret = script(
    'process.stdout.write(JSON.stringify({ hookSpecificOutput: { additionalContext: "token=" + (process.env.SECRET_TOKEN ?? "absent") + " path=" + (process.env.PATH ? "set" : "unset") } }))',
  );

  it("hook_env_excludes_unlisted_parent_variables", async () => {
    const previous = process.env.SECRET_TOKEN;
    process.env.SECRET_TOKEN = "parent-secret-41";
    try {
      const plain = await textAgent({ UserPromptSubmit: [{ hooks: [echoSecret] }] });
      await (await plain.agent.session({ id: "env", create: true })).run("go");
      expect(JSON.stringify(plain.requests[0])).toContain("token=absent path=set");
      await plain.agent.dispose();

      const listed = await textAgent({ UserPromptSubmit: [{ hooks: [echoSecret] }] }, { inheritEnv: ["SECRET_TOKEN"] });
      await (await listed.agent.session({ id: "env", create: true })).run("go");
      expect(JSON.stringify(listed.requests[0])).toContain("token=parent-secret-41");
      await listed.agent.dispose();

      const all = await textAgent({ UserPromptSubmit: [{ hooks: [echoSecret] }] }, { inheritEnv: "all" });
      await (await all.agent.session({ id: "env", create: true })).run("go");
      expect(JSON.stringify(all.requests[0])).toContain("token=parent-secret-41");
      await all.agent.dispose();
    } finally {
      if (previous === undefined) delete process.env.SECRET_TOKEN;
      else process.env.SECRET_TOKEN = previous;
    }
  });
});
