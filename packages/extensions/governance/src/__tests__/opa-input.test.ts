/** Plan 271 Task 3: the OPA input carries effects, listed arguments, and groups only when the host asks for them. */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent } from "@arnilo/prism";
import governance, { createOpaPolicyEvaluator, type GovernanceOpaConfig, type PolicyInputOptions } from "../index.js";
import { withOpaStub } from "./opa-stub.js";
import { type GovernedCall, runGoverned, testIdentity } from "./run-governed.js";

const SHELL: GovernedCall = { tool: "shell", args: { command: "git status", env: { TOKEN: "sk-unlisted" }, argv: ["a", "b"], cwd: null } };

function opa(url: string, input?: PolicyInputOptions): GovernanceOpaConfig {
  return { url, ssrf: { allowedHostnames: ["127.0.0.1"] }, ...(input ? { input } : {}) };
}

describe("governance OPA input (plan 271 Task 3)", () => {
  it("opa_input_unchanged_without_input_config", async () => {
    await withOpaStub(async (stub) => {
      await runGoverned({ opa: opa(stub.url) }, [SHELL], testIdentity({ groups: ["sre"] }));
      assert.deepEqual(stub.bodies, [
        '{"input":{"action":"shell","resource":{"kind":"tool","id":"shell"},"identity":{"tenantId":"acme","userId":"u1","principal":{"kind":"user","id":"u1"},"scopes":["base"]}}}',
      ]);
    });
  });

  it("opa_input_includes_effects_and_listed_arguments_only", async () => {
    await withOpaStub(async (stub) => {
      const input = { effects: true, arguments: ["/command", "/argv/1", "/cwd", "/missing", "/argv/length", "/constructor"] };
      const run = await runGoverned({ opa: opa(stub.url, input) }, [SHELL]);
      assert.equal(run.executed.length, 1);
      const [body] = stub.bodies;
      assert.ok(body);
      const sent = JSON.parse(body).input;
      assert.deepEqual(Object.keys(sent), ["action", "resource", "identity", "effects", "arguments"]);
      assert.deepEqual(sent.effects, ["execute"]);
      assert.deepEqual(sent.arguments, { "/command": "git status", "/argv/1": "b", "/cwd": null });
      assert.equal(sent.identity.groups, undefined, "groups are sent only on request");
      assert.doesNotMatch(body, /sk-unlisted/);
      assert.doesNotMatch(JSON.stringify(run.records), /git status/, "a sent argument is still not recorded");
    });
  });

  it("opa_input_leaves_effects_and_arguments_out_of_a_run_request", async () => {
    await withOpaStub(async (stub) => {
      const input = { effects: true, arguments: ["/command"], groups: true };
      await runGoverned({ opa: opa(stub.url, input), hooks: { runInput: true } }, [], testIdentity({ groups: ["sre"] }));
      const sent = JSON.parse(stub.bodies[0] ?? "").input;
      assert.equal(sent.action, "run.input");
      assert.deepEqual(Object.keys(sent), ["action", "resource", "identity"]);
      assert.deepEqual(sent.identity.groups, ["sre"]);
    });
  });

  it("opa_input_over_bound_denies_and_records", async () => {
    await withOpaStub(async (stub) => {
      const run = await runGoverned({ opa: opa(stub.url, { arguments: ["/command"] }) }, [
        { tool: "shell", args: { command: `echo ${"x".repeat(20_000)}` } },
      ]);
      assert.deepEqual(run.executed, []);
      assert.equal(stub.bodies.length, 0, "an oversized input is not sent");
      assert.match(run.refusals[0] ?? "", /ERR_PRISM_OPA_RESPONSE_BOUNDS/);
      assert.equal(run.records.length, 1);
      assert.equal(run.records[0]?.outcome, "deny");
      assert.match(String(run.records[0]?.reason), /ERR_PRISM_OPA_RESPONSE_BOUNDS/);
    });
  });

  it("opa_input_groups_from_verified_identity", async () => {
    await withOpaStub(async (stub) => {
      await runGoverned({ opa: opa(stub.url, { groups: true }) }, [SHELL], testIdentity({ groups: ["sre", "leads"] }));
      await runGoverned({ opa: opa(stub.url, { groups: true }) }, [SHELL]);
      const sent = stub.bodies.map((body) => JSON.parse(body).input.identity.groups);
      assert.deepEqual(sent, [["sre", "leads"], []], "a session without a verifier has no groups");
    });
  });

  it("opa_cached_decision_is_not_reused_for_other_listed_arguments", async () => {
    const result = { outcome: "allow", expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
    await withOpaStub(async (stub) => {
      const call = (command: string): GovernedCall => ({ tool: "shell", args: { command } });
      const run = await runGoverned({ opa: opa(stub.url, { arguments: ["/command"] }) }, [
        call("git status"),
        call("rm -rf ./src"),
        call("git status"),
      ]);
      assert.equal(run.executed.length, 3);
      assert.equal(stub.bodies.length, 2);
    }, result);
  });

  it("map_input_still_refuses_an_arguments_key", async () => {
    const options = { url: "https://opa.internal", policyId: "p", policyVersion: "1", fetch: (() => assert.fail("not sent")) as never };
    const evaluator = createOpaPolicyEvaluator({ ...options, mapInput: () => ({ arguments: { path: "x" } }) });
    await assert.rejects(
      async () => evaluator.evaluate({ identity: testIdentity(), action: "a", resource: { kind: "tool", id: "a" } }),
      (error: { code?: string }) => error.code === "ERR_PRISM_POLICY_PAYLOAD",
    );
    assert.throws(() => createOpaPolicyEvaluator({ ...options, input: {}, mapInput: () => ({}) }), /cannot be combined/);
    assert.throws(() => createOpaPolicyEvaluator({ ...options, input: { arguments: ["path"] } }), /JSON Pointer/);
  });

  it("malformed_or_excess_input_pointers_fail_the_load", async () => {
    const load = (pointers: readonly string[]) =>
      createAgent({
        id: "opa-input-invalid",
        model: { provider: "mock", model: "m" },
        packages: [governance({ opa: { url: "https://opa.internal", input: { arguments: pointers } } })],
      });
    for (const pointer of ["path", "/a~2"]) {
      await assert.rejects(load(["/ok", pointer]), (error: { code?: string; path?: string }) => {
        assert.equal(error.code, "config_invalid");
        assert.equal(error.path, "/opa/input/arguments/1");
        return true;
      });
    }
    await assert.rejects(load(Array.from({ length: 33 }, (_, index) => `/a${index}`)), { code: "config_invalid" });
  });
});
