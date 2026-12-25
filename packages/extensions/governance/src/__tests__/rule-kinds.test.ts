/**
 * Plan 259 Task 1 (`ext-policy G3`): an inline rule applies only to the hook kind it names (`on`,
 * default `"tool"`). Tool fields never match a run id or a model id, and a run or model request no
 * longer crashes on a rule that names `effects`.
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  createAgent,
  createMemorySessionStore,
  definePackage,
  type JsonObject,
  type ModelProvider,
  type ToolCapabilityKind,
  type ToolDefinition,
} from "@arnilo/prism";
import { providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import { sessionIdentity } from "../hooks.js";
import governance, { createRuleEvaluator, type GovernanceConfig, type PolicyEvaluateRequest } from "../index.js";

function recordingTool(name: string, executed: string[], effects: readonly ToolCapabilityKind[]): ToolDefinition {
  return {
    name,
    effects,
    parameters: { type: "object" },
    execute: (args, ctx) => {
      executed.push(name);
      return { toolCallId: ctx.toolCallId, name, value: { args } };
    },
  };
}

function scriptedProvider(calls: readonly { tool: string; args: JsonObject }[]): ModelProvider {
  let turn = 0;
  return {
    id: "mock",
    async *generate() {
      const step = calls[turn];
      turn += 1;
      if (step) yield providerToolCall(toolCallContent(`c${turn}`, step.tool, step.args));
      else yield providerTextDelta("done");
      yield providerDone();
    },
  };
}

function providerPackageFor(provider: ModelProvider) {
  return definePackage({
    name: "@test/governance-rule-kinds-provider",
    version: "0.0.0",
    requires: { api: 3 },
    setup(prism) {
      prism.providers.register(provider);
    },
  });
}

async function runWith(config: GovernanceConfig): Promise<{ status: string; executed: string[] }> {
  const executed: string[] = [];
  const agent = await createAgent({
    id: "rule-kinds",
    model: { provider: "mock", model: "m" },
    slots: { store: createMemorySessionStore() },
    packages: [providerPackageFor(scriptedProvider([{ tool: "read_file", args: { path: "a.txt" } }])), governance(config)],
    tools: { add: [recordingTool("read_file", executed, ["read"])] },
  });
  try {
    let status: string;
    try {
      status = (await (await agent.session({ id: "s", create: true })).run("go")).status;
    } catch {
      status = "rejected";
    }
    return { status, executed };
  } finally {
    await agent.dispose();
  }
}

const identity = sessionIdentity({ id: "s", principal: { kind: "user", id: "u" } });

function request(kind: "tool" | "run" | "model", id: string, context?: JsonObject): PolicyEvaluateRequest {
  return {
    identity,
    action: kind === "tool" ? id : `${kind}.${kind === "run" ? "input" : "request"}`,
    resource: { kind, id },
    ...(context ? { context } : {}),
  };
}

describe("governance rule kinds", () => {
  it("run_input_with_effects_rule_does_not_crash", async () => {
    const result = await runWith({
      default: "allow",
      rules: [{ effects: ["write"], outcome: "deny" }],
      hooks: { runInput: true, modelRequest: true },
    });
    assert.equal(result.status, "completed");
    assert.deepEqual(result.executed, ["read_file"]);
  });

  it("tool_rule_does_not_admit_a_run", async () => {
    const result = await runWith({ default: "deny", rules: [{ tools: ["read_file"], outcome: "allow" }], hooks: { runInput: true } });
    assert.notEqual(result.status, "completed", "default deny with no run rule rejects the run");
    assert.deepEqual(result.executed, []);
  });

  it("catch_all_tool_rule_does_not_admit_a_run", async () => {
    const result = await runWith({ default: "deny", rules: [{ outcome: "allow" }], hooks: { runInput: true } });
    assert.notEqual(result.status, "completed");
  });

  it("run_rule_admits_a_run_and_not_a_tool", async () => {
    const result = await runWith({
      default: "deny",
      rules: [{ on: "run", outcome: "allow" }],
      hooks: { runInput: true },
    });
    assert.equal(result.status, "completed", "the run rule admits the run");
    assert.deepEqual(result.executed, [], "and does not allow the tool");
  });

  it("model_rule_matches_model_id", async () => {
    const evaluator = createRuleEvaluator({
      default: "deny",
      rules: [
        { on: "model", models: ["gpt-x"], outcome: "allow" },
        { on: "model", outcome: "deny", reason: "other model" },
      ],
    });
    assert.equal((await evaluator.evaluate(request("model", "gpt-x"))).outcome, "allow");
    const other = await evaluator.evaluate(request("model", "gpt-y"));
    assert.equal(other.outcome, "deny");
    assert.equal(other.reason, "other model");
    assert.equal(
      (await evaluator.evaluate(request("tool", "gpt-x", { effects: [] }))).outcome,
      "deny",
      "a model rule never matches a tool",
    );

    const result = await runWith({
      default: "deny",
      rules: [
        { on: "model", models: ["m"], outcome: "allow" },
        { tools: ["read_file"], outcome: "allow" },
      ],
      hooks: { modelRequest: true },
    });
    assert.equal(result.status, "completed");
    assert.deepEqual(result.executed, ["read_file"]);
  });

  it("principal_fields_apply_to_run_rules", async () => {
    const evaluator = createRuleEvaluator({ default: "deny", rules: [{ on: "run", principalKinds: ["user"], outcome: "allow" }] });
    assert.equal((await evaluator.evaluate(request("run", "r1", { principalKind: "user", principalId: "u" }))).outcome, "allow");
    assert.equal((await evaluator.evaluate(request("run", "r1", { principalKind: "agent", principalId: "a" }))).outcome, "deny");
  });

  for (const field of ["tools", "effects", "scopes"] as const) {
    it(`run_rule_with_tool_field_fails_the_load (${field})`, async () => {
      const value = field === "effects" ? ["write"] : ["x"];
      await assert.rejects(
        createAgent({
          id: "rule-kinds-invalid",
          model: { provider: "mock", model: "m" },
          packages: [governance({ rules: [{ on: "run", [field]: value, outcome: "allow" } as never] })],
        }),
        (error: Error & { code?: string; path?: string }) => {
          assert.equal(error.code, "config_invalid");
          assert.equal(error.path, `/rules/0/${field}`);
          return true;
        },
      );
    });
  }

  it("models_on_a_tool_rule_fails_the_load", async () => {
    await assert.rejects(
      createAgent({
        id: "rule-kinds-invalid-models",
        model: { provider: "mock", model: "m" },
        packages: [governance({ rules: [{ outcome: "allow" }, { models: ["m"], outcome: "allow" }] })],
      }),
      (error: Error & { code?: string; path?: string }) => error.code === "config_invalid" && error.path === "/rules/1/models",
    );
  });
});
