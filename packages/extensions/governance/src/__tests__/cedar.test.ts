/** Plan 271 Task 4: Cedar policies evaluated in process, failing closed at load and per call. */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgent, type JsonObject } from "@arnilo/prism";
import governance, {
  type CedarPolicyEvaluatorOptions,
  createCedarPolicyEvaluator,
  type GovernanceCedarConfig,
  type PolicyEvaluateRequest,
} from "../index.js";
import { type GovernedCall, runGoverned, testIdentity } from "./run-governed.js";

const ALLOW_ALL = '@id("all") permit(principal, action, resource);';
const EVALUATION = "ERR_PRISM_CEDAR_EVALUATION: ";
const COMMAND = { arguments: ["/command"] };

const shell = (command: unknown): GovernedCall => ({ tool: "shell", args: { command } as JsonObject });

function request(args: Record<string, unknown> = {}, overrides: Partial<PolicyEvaluateRequest> = {}): PolicyEvaluateRequest {
  return {
    identity: testIdentity({ groups: ["leads"] }),
    action: "shell",
    resource: { kind: "tool", id: "shell" },
    context: { effects: ["execute"], args },
    ...overrides,
  };
}

async function rejectsWith(options: CedarPolicyEvaluatorOptions, message: RegExp): Promise<void> {
  await assert.rejects(createCedarPolicyEvaluator(options), (error: { code?: string; message: string }) => {
    assert.equal(error.code, "ERR_PRISM_CEDAR_POLICY");
    assert.match(error.message, message);
    return true;
  });
}

async function withFiles(files: Record<string, string>, body: (path: (name: string) => string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "prism-cedar-"));
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    await body((name) => join(dir, name));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const load = (config: Parameters<typeof governance>[0]) =>
  createAgent({ id: "cedar-load", model: { provider: "mock", model: "m" }, packages: [governance(config)] });

describe("governance Cedar policies (plan 271 Task 4)", () => {
  it("cedar_permit_and_forbid_map_to_allow_and_deny", async () => {
    const policies = `
      @id("shell") permit(principal, action == Prism::Action::"tool:shell", resource == Prism::Tool::"shell")
        when { context.effects.contains("execute") };
      @id("no-sudo") forbid(principal, action == Prism::Action::"tool:shell", resource)
        when { context.arguments has "/command" && context.arguments["/command"] like "*sudo*" };`;
    const run = await runGoverned({ cedar: { policies, input: COMMAND } }, [
      shell("git status"),
      shell("sudo rm"),
      { tool: "deploy", args: {} },
    ]);
    assert.deepEqual(run.executed, [{ command: "git status" }]);
    assert.deepEqual(run.refusals.length, 2);
    assert.match(run.refusals[0] ?? "", /denied by Cedar policy no-sudo/);
    assert.match(run.refusals[1] ?? "", /no Cedar policy permits this request/);
    assert.deepEqual(
      run.records.map((record) => `${record.policyId} ${record.outcome} ${(record.evidenceRefs as string[]).slice(1)}`).sort(),
      ["governance.cedar allow cedar_policy:shell", "governance.cedar deny ", "governance.cedar deny cedar_policy:no-sudo"],
    );
    assert.doesNotMatch(JSON.stringify(run.records), /sudo rm|git status/, "no argument value is recorded");
  });

  it("cedar_approval_annotation_maps_to_approval", async () => {
    const evaluator = await createCedarPolicyEvaluator({
      policies: `${ALLOW_ALL}
        @id("leads-deploy") @outcome("approval") permit(principal, action == Prism::Action::"tool:deploy", resource)
          when { principal.groups.contains("leads") };`,
    });
    const deploy = { action: "deploy", resource: { kind: "tool", id: "deploy" } };
    assert.deepEqual(await evaluator.evaluate(request({}, deploy)), {
      outcome: "approval",
      reason: "approval required by Cedar policy leads-deploy",
      evidenceRefs: ["cedar_policy:leads-deploy"],
    });
    assert.equal((await evaluator.evaluate(request())).outcome, "allow");
    assert.equal((await evaluator.evaluate(request({}, { ...deploy, identity: testIdentity() }))).outcome, "allow", "not a lead");
  });

  it("cedar_invalid_policy_fails_setup_naming_the_policy", async () => {
    // Two-byte characters before the error: Cedar's offsets are bytes, the line must still be right.
    const policies = `// éééé\n${ALLOW_ALL}\n@id("broken")\npermit(principal action, resource);\n`;
    await assert.rejects(load({ cedar: { policies } }), (error: { code?: string; path?: string; message: string }) => {
      assert.equal(error.code, "config_invalid");
      assert.equal(error.path, "/cedar");
      assert.match(error.message, /ERR_PRISM_CEDAR_POLICY: policies line 4 \(policy "broken"\): /);
      return true;
    });
    await rejectsWith({ policies: "" }, /empty/);
    await rejectsWith({ policies: `${ALLOW_ALL}\n${ALLOW_ALL}` }, /"all": the id is used twice/);
    await rejectsWith(
      { policies: '@id("policy1") permit(principal, action, resource); forbid(principal, action, resource);' },
      /used twice/,
    );
    await rejectsWith({ policies: '@id("a b") permit(principal, action, resource);' }, /@id must be/);
    await rejectsWith({ policies: "permit(principal == ?principal, action, resource);" }, /template/);
    await rejectsWith({}, /exactly one of/);
    await rejectsWith({ policies: ALLOW_ALL, policiesPath: "/x" }, /exactly one of/);
  });

  it("cedar_unknown_outcome_annotation_fails_setup", async () => {
    for (const policy of [
      '@id("p") @outcome("aproval") permit(principal, action, resource);',
      '@id("p") @outcome permit(principal, action, resource);',
      '@id("p") @outcome("approval") forbid(principal, action, resource);',
    ]) {
      await rejectsWith({ policies: policy }, /policy "p": @outcome must be "approval" and on a permit/);
    }
  });

  it("cedar_requirements_annotation_is_not_ignored", async () => {
    const approval = (id: string, requirements: string) =>
      `@id("${id}") @outcome("approval") ${requirements} permit(principal, action, resource);`;
    const evaluator = await createCedarPolicyEvaluator({
      policies: [
        approval("a", '@requirements("lead:2, security:1")'),
        approval("b", '@requirements("lead:1,org:ops:3")'),
        approval("c", ""),
      ].join("\n"),
    });
    const result = await evaluator.evaluate(request());
    assert.equal(result.outcome, "approval");
    assert.deepEqual(Object.fromEntries((result.approval?.requirements ?? []).map(({ role, quorum }) => [role, quorum])), {
      lead: 2,
      security: 1,
      "org:ops": 3,
    });
    for (const requirements of ["", "lead", "lead:0", "lead:101", "lead:1.5", ":2", "lead:1,", "lead:1,lead:2"]) {
      await rejectsWith({ policies: approval("p", `@requirements("${requirements}")`) }, /policy "p": @requirements must be like/);
    }
    await rejectsWith({ policies: approval("p", "@requirements") }, /policy "p": @requirements must be like/);
    await rejectsWith(
      { policies: '@id("p") @requirements("lead:2") permit(principal, action, resource);' },
      /policy "p": @requirements needs @outcome/,
    );
  });

  it("cedar_evaluation_error_denies_and_records", async () => {
    const policies = `permit(principal, action, resource) when { context.arguments["/command"] like "git *" };`;
    const run = await runGoverned({ cedar: { policies, input: COMMAND } }, [{ tool: "shell", args: {} }, shell(["secret-arg"])]);
    assert.deepEqual(run.executed, []);
    for (const record of run.records) {
      assert.equal(record.outcome, "deny");
      assert.equal(record.reason, `${EVALUATION}Cedar policy policy0 failed`);
    }
    assert.equal(run.records.length, 2);
    assert.doesNotMatch(JSON.stringify([run.records, run.refusals]), /secret-arg/);
  });

  it("cedar_errored_forbid_with_satisfied_permit_denies", async () => {
    const evaluator = await createCedarPolicyEvaluator({
      policies: `${ALLOW_ALL} @id("typed") forbid(principal, action, resource) when { context.arguments["/command"] like "*sudo*" };`,
      input: COMMAND,
    });
    assert.equal((await evaluator.evaluate(request({ command: "ls" }))).outcome, "allow");
    for (const args of [{}, { command: ["sudo"] }, { command: 1 }]) {
      const result = await evaluator.evaluate(request(args));
      assert.deepEqual([result.outcome, result.reason], ["deny", `${EVALUATION}Cedar policy typed failed`], JSON.stringify(args));
    }
  });

  it("cedar_unlisted_argument_in_policy_fails_setup", async () => {
    const forbid = (when: string) => `@id("f") forbid(principal, action, resource) when { ${when} };`;
    for (const [when, message] of [
      ['context.arguments has "/path"', /"f" reads the argument "\/path"/],
      ['context.arguments["/path"] == "x"', /reads the argument "\/path"/],
      ['context.arguments.command == "x"', /reads the argument "command"/],
      ["context has arguments.command", /reads the argument "command"/],
      ['if context.arguments["/command"] == 1 then principal.groups.contains(context.arguments["/path"]) else false', /"\/path"/],
      ["context has tenant", /reads context.tenant/],
      ['context["effects"].isEmpty() && context.args == 1', /reads context.args/],
      ["context.arguments == {}", /context.arguments other than through a literal key/],
      ['{a: context.arguments}.a has "/path"', /context.arguments other than/],
      ['{a: context}.a.arguments has "/path"', /uses context other than/],
      ['(if true then context else context).arguments has "/path"', /uses context other than/],
      ['[context.arguments].contains({"/path": 1})', /context.arguments other than/],
      ['principal has group && principal.group.contains("contractors")', /reads principal.group, which is never supplied/],
      ["principal has team.name", /reads principal.team/],
      ['principal.hasTag("contractor")', /reads a tag of principal/],
      ["resource has owner && resource.owner == 1", /reads resource.owner, which is never supplied/],
    ] as const) {
      await rejectsWith({ policies: `${ALLOW_ALL} ${forbid(when)}`, input: COMMAND }, message);
      await rejectsWith(
        { policies: `${ALLOW_ALL} ${forbid("true").replace("when", "unless").replace("true", when)}`, input: COMMAND },
        message,
      );
    }
    // Listed keys, effects, and text that only looks like an operator are fine.
    await createCedarPolicyEvaluator({
      policies: forbid(
        'principal has groups && principal.tenantId == "acme" && context has arguments && context has effects && context.arguments["/command"] == "context.arguments" && {"has": 1, "Var": "context"}["has"] == 1',
      ),
      input: COMMAND,
    });
  });

  it("cedar_more_than_ten_policies_keep_their_ids", async () => {
    const policies = Array.from({ length: 12 }, (_, i) => {
      const id = i % 2 ? `@id("named-${i}") ` : "";
      return `${id}permit(principal, action == Prism::Action::"tool:t${i}", resource);`;
    }).join("\n");
    const evaluator = await createCedarPolicyEvaluator({ policies });
    for (let i = 0; i < 12; i += 1) {
      const result = await evaluator.evaluate(request({}, { action: `t${i}`, resource: { kind: "tool", id: `t${i}` } }));
      assert.deepEqual([result.outcome, result.evidenceRefs], ["allow", [`cedar_policy:${i % 2 ? `named-${i}` : `policy${i}`}`]]);
    }
  });

  it("cedar_many_determining_policies_stay_inside_the_ledger_bounds", async () => {
    const policies = Array.from({ length: 30 }, (_, i) => `@id("${"x".repeat(126)}${i + 10}") permit(principal, action, resource);`).join(
      "\n",
    );
    const run = await runGoverned({ cedar: { policies }, hooks: { runInput: true } }, [shell("ls")]);
    assert.equal(run.executed.length, 1);
    assert.equal(run.records.length, 2);
    assert.match(String(run.records[0]?.reason), / and 24 more$/);
  });

  it("cedar_unrepresentable_argument_denies_without_its_value", async () => {
    const evaluator = await createCedarPolicyEvaluator({ policies: ALLOW_ALL, input: COMMAND });
    let deep: unknown = "secret";
    for (let i = 0; i < 40; i += 1) deep = [deep];
    for (const command of [1234.5, 2 ** 53, null, ["secret", null], { a: 1234.5 }, Number.NaN, 1234n, deep]) {
      const result = await evaluator.evaluate(request({ command }));
      assert.deepEqual([result.outcome, result.reason], ["deny", `${EVALUATION}argument /command has no Cedar representation`]);
    }
    // Ill-formed text is refused by Cedar itself, and leaves the module usable.
    assert.equal((await evaluator.evaluate(request({ command: "\ud800" }))).reason, `${EVALUATION}the request could not be evaluated`);
    for (const command of ["é\u0000", true, 7, -0, [1, "a"], { a: { b: [] } }, {}]) {
      assert.equal((await evaluator.evaluate(request({ command }))).outcome, "allow");
    }
    assert.equal((await evaluator.evaluate(request({ command: "ls", other: null }))).outcome, "allow", "an unlisted argument is not read");
  });

  it("cedar_entity_escape_in_arguments_denies", async () => {
    const evaluator = await createCedarPolicyEvaluator({
      policies: `permit(principal, action, resource) when { context.arguments["/who"] == principal };`,
      input: { arguments: ["/who"] },
    });
    const uid = { type: "Prism::Principal", id: "user:u1" };
    for (const who of [{ __entity: uid }, { __extn: { fn: "ip", arg: "10.0.0.1" } }, { __expr: "principal" }]) {
      const result = await evaluator.evaluate(request({ who }));
      assert.deepEqual([result.outcome, result.reason], ["deny", `${EVALUATION}argument /who has no Cedar representation`]);
    }
    assert.equal((await evaluator.evaluate(request({ who: uid }))).outcome, "deny");
  });

  it("cedar_static_entities_may_give_a_resource_attributes", async () => {
    await createCedarPolicyEvaluator({
      policies: `permit(principal, action, resource) when { resource has owner && resource.owner == "ops" };`,
      entities: [{ uid: { type: "Prism::Tool", id: "shell" }, attrs: { owner: "ops" }, parents: [] }],
    });
  });

  it("cedar_static_principal_entity_fails_setup", async () => {
    const id = { type: "Prism::Principal", id: "user:u1" };
    for (const uid of [id, { __entity: id }] as readonly JsonObject[]) {
      await rejectsWith({ policies: ALLOW_ALL, entities: [{ uid, attrs: {}, parents: [] }] }, /may not contain a Prism::Principal/);
    }
    await rejectsWith({ policies: ALLOW_ALL, entities: {} as never }, /must be a JSON array/);
    await rejectsWith({ policies: ALLOW_ALL, entities: [{ uid: 1 }] as never }, /entities: /);
  });

  it("cedar_files_schema_and_static_entities_are_read_at_setup", async () => {
    const schema = `
      namespace Prism {
        entity Principal = { tenantId: String, scopes: Set<String>, groups: Set<String> };
        entity ToolSet;
        entity Tool in [ToolSet];
        action "tool:shell" appliesTo { principal: Principal, resource: Tool,
          context: { effects: Set<String>, arguments: { "/command"?: String } } };
      }`;
    const entities = JSON.stringify([
      { uid: { type: "Prism::Tool", id: "shell" }, attrs: {}, parents: [{ type: "Prism::ToolSet", id: "ops" }] },
      { uid: { type: "Prism::ToolSet", id: "ops" }, attrs: {}, parents: [] },
    ]);
    const policy = '@id("ops") permit(principal, action, resource in Prism::ToolSet::"ops") when { principal.tenantId == "acme" };';
    const files = {
      "p.cedar": policy,
      "s.cedarschema": schema,
      "e.json": entities,
      "bad.json": "{",
      "bad.cedar": policy.replace("action,", 'action == Prism::Action::"tool:shel",'),
    };
    await withFiles(files, async (path) => {
      const cedar: GovernanceCedarConfig = {
        policiesPath: path("p.cedar"),
        schemaPath: path("s.cedarschema"),
        entitiesPath: path("e.json"),
        input: COMMAND,
      };
      const run = await runGoverned({ cedar }, [shell("ls"), shell(1), { tool: "deploy", args: {} }], testIdentity());
      assert.deepEqual(run.executed, [{ command: "ls" }]);
      assert.deepEqual(
        run.records.map((record) => record.reason).sort(),
        [
          `${EVALUATION}the request could not be evaluated`,
          `${EVALUATION}the request could not be evaluated`,
          "allowed by Cedar policy ops",
        ],
        "a mistyped argument and an undeclared action are refused by the schema",
      );
      const fails = async (overrides: GovernanceCedarConfig, message: RegExp) =>
        assert.rejects(load({ cedar: { ...cedar, ...overrides } }), (error: { code?: string; message: string }) => {
          assert.equal(error.code, "config_invalid");
          assert.match(error.message, message);
          return true;
        });
      await fails({ policiesPath: path("bad.cedar") }, /policy "ops": .*tool:shel\b/);
      await fails({ schemaPath: path("bad.json") }, /schema is not valid JSON/);
      await fails({ entitiesPath: path("bad.json") }, /entitiesPath is not valid JSON/);
      await fails({ policiesPath: path("missing") }, /policiesPath could not be read \(ENOENT\)/);
      await fails({ policiesPath: path(".") }, /not a file/);
      await fails({ policiesPath: "policy.cedar" }, /policiesPath must be an absolute path/);
      writeFileSync(path("big"), "/".repeat(1024 * 1024 + 1));
      await fails({ policiesPath: path("big") }, /exceeds 1048576 bytes/);
    });
  });

  it("cedar_json_schema_is_accepted_as_object_and_text", async () => {
    const schema: JsonObject = {
      Prism: {
        entityTypes: {
          Principal: {
            shape: {
              type: "Record",
              attributes: {
                tenantId: { type: "String" },
                scopes: { type: "Set", element: { type: "String" } },
                groups: { type: "Set", element: { type: "String" } },
              },
            },
          },
          Tool: {},
        },
        actions: {
          "tool:shell": {
            appliesTo: {
              principalTypes: ["Principal"],
              resourceTypes: ["Tool"],
              context: {
                type: "Record",
                attributes: {
                  effects: { type: "Set", element: { type: "String" } },
                  arguments: { type: "Record", attributes: {} },
                },
              },
            },
          },
        },
      },
    };
    for (const input of [schema, JSON.stringify(schema)]) {
      const evaluator = await createCedarPolicyEvaluator({ policies: ALLOW_ALL, schema: input });
      assert.equal((await evaluator.evaluate(request())).outcome, "allow");
    }
  });

  it("cedar_scopes_and_groups_come_from_a_verified_identity_only", async () => {
    const policies = `
      @id("session-scope") permit(principal, action, resource) when { principal.scopes.contains("prism.session") };
      @id("scoped") permit(principal, action, resource) when { principal.scopes.contains("base") && principal.groups.contains("sre") };`;
    const config = { cedar: { policies }, hooks: { runInput: true, modelRequest: true } };
    const unverified = await runGoverned(config, [shell("ls")]);
    assert.deepEqual(
      unverified.records.map((record) => record.outcome),
      ["deny"],
      "the scope of an unverified session is not a grant",
    );
    const verified = await runGoverned(config, [shell("ls")], testIdentity({ groups: ["sre"] }));
    assert.deepEqual(
      verified.records.map((record) => [(record.target as JsonObject).kind, record.outcome, record.reason]).sort(),
      ["model", "model", "run", "tool"].map((kind) => [kind, "allow", "allowed by Cedar policy scoped"]),
    );
  });

  it("cedar_run_and_model_requests_have_empty_effects_and_arguments", async () => {
    const policies = `
      permit(principal, action == Prism::Action::"run.input", resource is Prism::Run)
        when { context.effects.isEmpty() && !(context.arguments has "/command") };`;
    const run = await runGoverned({ cedar: { policies, input: COMMAND }, hooks: { runInput: true } }, []);
    assert.deepEqual(
      run.records.map((record) => record.outcome),
      ["allow"],
    );
  });

  it("cedar_and_opa_together_fail_the_load", async () => {
    await assert.rejects(load({ cedar: { policies: ALLOW_ALL }, opa: { url: "https://opa.internal" } }), {
      code: "config_invalid",
      path: "/cedar",
    });
    await assert.rejects(load({ cedar: { policies: ALLOW_ALL, input: { arguments: ["command"] } } }), {
      code: "config_invalid",
      path: "/cedar/input/arguments/0",
    });
  });

  it("cedar_peer_missing_fails_create_agent", () => {
    const probe = child(`
      import { mock } from "bun:test";
      mock.module("@cedar-policy/cedar-wasm/nodejs", () => { throw new Error("Cannot find package"); });
      const { createAgent } = await import("@arnilo/prism");
      const { default: governance } = await import("@arnilo/prism-extensions/governance");
      const model = { provider: "mock", model: "m" };
      const failure = await createAgent({ model, packages: [governance({ cedar: { policies: ${JSON.stringify(ALLOW_ALL)} } })] }).then(
        () => undefined,
        (error) => ({ code: error.code, message: error.message }),
      );
      const inline = await createAgent({ model, packages: [governance({})] });
      await inline.dispose();
      console.log(JSON.stringify(failure ?? null));
    `) as { code: string; message: string } | null;
    assert.equal(probe?.code, "config_invalid");
    assert.match(probe?.message ?? "", /cedar requires @cedar-policy\/cedar-wasm; install it/);
  });

  it("cedar_not_loaded_unless_configured", () => {
    const probe = child(`
      const { createAgent } = await import("@arnilo/prism");
      const { default: governance } = await import("@arnilo/prism-extensions/governance");
      const loaded = () => Object.keys(require.cache).some((path) => path.includes("@cedar-policy"));
      const seen = [];
      for (const config of [{ rules: [{ outcome: "allow" }] }, { cedar: { policies: ${JSON.stringify(ALLOW_ALL)} } }]) {
        const agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [governance(config)] });
        await agent.dispose();
        seen.push(loaded());
      }
      console.log(JSON.stringify(seen));
    `);
    assert.deepEqual(probe, [false, true], "the second value shows the probe can see the module");
  });
});

/** Runs a module in its own process, so a mocked or loaded peer cannot leak into this one. */
function child(source: string): unknown {
  const cwd = fileURLToPath(new URL("../../../../..", import.meta.url));
  const result = spawnSync("bun", ["-e", source], { cwd, encoding: "utf8", timeout: 110_000 });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim());
}
