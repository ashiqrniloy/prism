import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, definePackage, type HookContext, type PackageDefinitionInput, type ToolDefinition } from "../index.js";
import { providerPackage } from "../provider-kit/index.js";
import { twoTurnProvider } from "../testing/index.js";

/**
 * Plan 259 Task 7: a hook dispatched inside a run sees the run's abort signal as `HookContext.signal`, so a hook
 * that does slow work (a `hooks-json` command, an HTTP call) can stop when the run is aborted.
 */

const MODEL = { provider: "mock", model: "demo" } as const;
type Loose = PackageDefinitionInput<any>;

describe("HookContext.signal", () => {
  it("run_scoped_hooks_see_the_run_signal", async () => {
    const seen = new Map<string, AbortSignal | undefined>();
    const record = (name: string) => (_payload: unknown, context: HookContext) => {
      seen.set(name, context.signal);
      return undefined;
    };
    const setup: Loose["setup"] = (prism) => {
      prism.hooks.on("run.input", record("run.input"));
      prism.hooks.on("tool.call", record("tool.call"));
      prism.hooks.on("tool.result", record("tool.result"));
      prism.hooks.on("run.end", record("run.end"));
    };
    const echo: ToolDefinition = {
      name: "echo",
      parameters: { type: "object", properties: {} },
      execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "echo", value: "ok" }),
    };
    const agent = await createAgent({
      model: MODEL,
      packages: [
        providerPackage("test-provider", [twoTurnProvider({ id: "call_1", name: "echo" })]),
        definePackage<any>({ name: "signal-probe", version: "1.0.0", requires: { api: 3 }, setup }),
      ],
      tools: { add: [echo] },
    });
    const controller = new AbortController();
    const result = await (await agent.session({ id: "signal", create: true })).run("go", { signal: controller.signal });
    assert.equal(result.status, "completed");
    for (const name of ["run.input", "tool.call", "tool.result", "run.end"]) {
      const signal = seen.get(name);
      assert.ok(signal instanceof AbortSignal, `${name} sees a signal`);
      assert.equal(signal.aborted, false);
    }
  });
});
