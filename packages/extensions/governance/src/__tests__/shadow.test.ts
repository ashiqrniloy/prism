/** Plan 271 Task 5: shadow decisions are recorded and change no call. */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { createAgent, createMemorySessionStore, definePackage, type HostUi, type JsonObject, type ModelProvider } from "@arnilo/prism";
import {
  bindManifestInstance,
  mockProvider,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism/testing";
import coding from "@arnilo/prism-tools/coding";
import governance, {
  createMemoryPolicyDecisionStore,
  type GovernanceConfig,
  inspectHostComposition,
  type PolicyDecisionStore,
} from "../index.js";
import { withOpaStub } from "./opa-stub.js";
import { type GovernedCall, type GovernedRun, runGoverned, testIdentity } from "./run-governed.js";

const DEPLOY: GovernedCall = { tool: "deploy", args: { env: "prod" } };
const PROD_DENY = { tools: ["deploy"], when: [{ arg: "/env", equals: "prod" }], outcome: "deny", observe: true } as const;
const NO_AUDIT: GovernanceConfig = { audit: undefined };

const refs = (record: JsonObject | undefined): string[] => [...((record?.evidenceRefs ?? []) as string[])];
/** Enforced records first: records of one millisecond are listed by random id. */
const byKind = (run: GovernedRun) => [...run.records].sort((a, b) => Number(b.enforced !== false) - Number(a.enforced !== false));
const outcomes = (run: GovernedRun) => byKind(run).map((record) => [record.outcome, record.enforced]);
/** `governance.shadow` payloads, in order. */
const shadows = (run: GovernedRun) =>
  (run.notices as { name: string; data: JsonObject }[]).filter((event) => event.name === "governance.shadow").map((event) => event.data);
const notes = (run: GovernedRun) => JSON.stringify(run.notices);

/** One `shell` call with the coding package loaded beside governance. */
async function runShell(config: GovernanceConfig, ui?: HostUi) {
  let turn = 0;
  let ledger: { store: PolicyDecisionStore } | undefined;
  const provider: ModelProvider = {
    id: "mock",
    async *generate() {
      turn += 1;
      yield turn === 1 ? providerToolCall(toolCallContent("c1", "shell", { command: "true" })) : providerTextDelta("done");
      yield providerDone();
    },
  };
  const agent = await createAgent({
    id: "guard",
    model: { provider: "mock", model: "m" },
    slots: { store: createMemorySessionStore() },
    ...(ui ? { host: { ui } } : {}),
    packages: [
      coding({ root: process.cwd() }),
      governance({ audit: { store: "memory" }, ...config }),
      definePackage({
        name: "@test/shell-host",
        version: "0.0.0",
        requires: { api: 4 },
        setup(prism) {
          prism.providers.register(provider);
          ledger = prism.services.consume<{ store: PolicyDecisionStore }>("governance.audit");
        },
      }),
    ],
  });
  try {
    const result = await (await agent.session({ id: "s", create: true })).run("go");
    const page = await ledger?.store.query({ tenantId: "local", scope: "tenant" });
    return { status: result.status, notes: agent.inspect().statusNotes.map((note) => note.message), records: page?.items ?? [] };
  } finally {
    await agent.dispose();
  }
}

describe("governance shadow mode (plan 271 Task 5)", () => {
  it("observe_mode_records_deny_and_allows_the_call", async () => {
    for (const outcome of ["deny", "approval"] as const) {
      const run = await runGoverned({ mode: "observe", rules: [{ tools: ["deploy"], outcome }] }, [DEPLOY]);
      assert.deepEqual(run.executed, [{ env: "prod" }]);
      assert.deepEqual(run.refusals, []);
      assert.deepEqual(outcomes(run), [[outcome, false]], "one record, and no approval is closed that was never asked");
      assert.deepEqual(refs(run.records[0]).length, 1);
      assert.deepEqual(shadows(run), [], "the ledger has it, so no event repeats it");
    }
  });

  it("observe_mode_covers_run_and_model_requests", async () => {
    const config: GovernanceConfig = { mode: "observe", hooks: { runInput: true, modelRequest: true } };
    const run = await runGoverned(config, [DEPLOY]);
    assert.equal(run.executed.length, 1);
    assert.deepEqual(outcomes(run), Array(4).fill(["deny", false]), "one run, one tool, and two model requests");
    const events = shadows(await runGoverned({ ...config, ...NO_AUDIT }, []));
    assert.deepEqual(
      events.map((event) => Object.keys(event)[0]),
      ["run", "model"],
    );
  });

  it("observe_rule_records_shadow_beside_enforced_record", async () => {
    const rules: GovernanceConfig["rules"] = [
      { tools: ["deploy"], outcome: "allow" },
      PROD_DENY,
      { tools: ["deploy"], outcome: "approval", observe: true },
    ];
    const run = await runGoverned({ rules }, [DEPLOY, { tool: "deploy", args: { env: "dev" } }]);
    assert.equal(run.executed.length, 2);
    assert.deepEqual(outcomes(run).map(String).sort(), ["allow,", "allow,", "approval,false", "deny,false"]);
    const shadow = run.records.find((record) => record.outcome === "deny");
    const enforced = run.records.find((record) => refs(shadow).includes(`shadow_of:${record.id}`));
    assert.equal(Object.hasOwn(enforced ?? {}, "enforced"), false);
    const callRef = refs(enforced)[0];
    assert.match(callRef ?? "", /^tool_call:s\//);
    assert.deepEqual(refs(shadow), [callRef, `shadow_of:${enforced?.id}`, "shadow_rule:/rules/1"]);
    assert.equal(shadow?.policyId, "governance.inline");
  });

  it("observe_rule_never_decides_the_enforced_outcome", async () => {
    const run = await runGoverned({ default: "deny", rules: [{ tools: ["deploy"], outcome: "allow", observe: true }] }, [DEPLOY]);
    assert.deepEqual(run.executed, []);
    assert.deepEqual(outcomes(run), [
      ["deny", undefined],
      ["allow", false],
    ]);
  });

  it("observe_rule_scopes_are_recorded_not_required", async () => {
    const rules: GovernanceConfig["rules"] = [
      { tools: ["deploy"], scopes: ["ops"], outcome: "allow", observe: true },
      { tools: ["deploy"], outcome: "allow" },
    ];
    const run = await runGoverned({ rules }, [DEPLOY], testIdentity());
    assert.equal(run.executed.length, 1);
    assert.deepEqual(outcomes(run), [
      ["allow", undefined],
      ["deny", false],
    ]);
    assert.equal(byKind(run)[1]?.reason, "identity lacks scope ops");
  });

  it("observe_rule_works_beside_opa_without_another_request", async () => {
    await withOpaStub(async (stub) => {
      const opa = { url: stub.url, ssrf: { allowedHostnames: ["127.0.0.1"] } };
      const run = await runGoverned({ opa, rules: [PROD_DENY] }, [DEPLOY]);
      assert.equal(run.executed.length, 1);
      assert.equal(stub.requests.length, 1);
      assert.deepEqual(
        byKind(run).map((record) => record.policyId),
        ["governance.opa", "governance.inline"],
      );
    });
  });

  it("observe_mode_still_rejects_unverified_identity", async () => {
    const expired = testIdentity({ expiresAt: new Date(Date.now() - 1000).toISOString() });
    const unverified = await runGoverned({ mode: "observe", default: "allow" }, [DEPLOY], expired);
    assert.deepEqual(unverified.executed, []);
    assert.match(unverified.error ?? "", /identity/);
    const unmet = await runGoverned({ mode: "observe", default: "allow", require: { principal: true } }, [DEPLOY]);
    assert.deepEqual(unmet.executed, []);
    assert.match(unmet.error ?? "", /require\.principal/);
  });

  it("observe_mode_records_a_missing_scope_and_allows_the_call", async () => {
    const rules: GovernanceConfig["rules"] = [{ tools: ["deploy"], scopes: ["ops"], outcome: "allow" }];
    const observed = await runGoverned({ mode: "observe", rules }, [DEPLOY], testIdentity());
    assert.equal(observed.executed.length, 1);
    assert.deepEqual(outcomes(observed), [["deny", false]]);
    assert.match(String(observed.records[0]?.reason), /identity lacks scope ops/);
    const enforced = await runGoverned({ rules }, [DEPLOY], testIdentity());
    assert.deepEqual(enforced.executed, []);
  });

  it("shadow_without_audit_emits_package_event", async () => {
    const rules: GovernanceConfig["rules"] = [{ tools: ["deploy"], outcome: "allow" }, PROD_DENY];
    assert.deepEqual(shadows(await runGoverned({ ...NO_AUDIT, rules }, [DEPLOY])), [
      { tool: "deploy", enforced: "allow", wouldBe: "deny", rule: "/rules/1" },
    ]);
    const observed = await runGoverned({ ...NO_AUDIT, mode: "observe", rules: [{ outcome: "deny" }] }, [DEPLOY]);
    assert.equal(observed.executed.length, 1);
    assert.deepEqual(shadows(observed), [{ tool: "deploy", enforced: "allow", wouldBe: "deny" }]);
  });

  it("shadow_failures_never_change_a_call", async () => {
    // An evaluator that cannot answer: nothing listens on this port.
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const opa = { url: `http://127.0.0.1:${port}`, ssrf: { allowedHostnames: ["127.0.0.1"] } };
    const unreachable = await runGoverned({ mode: "observe", opa }, [DEPLOY]);
    assert.equal(unreachable.executed.length, 1);
    assert.match(String(unreachable.records[0]?.reason), /ERR_PRISM_OPA_TRANSPORT/);

    // A ledger that cannot take the record, although `audit.required` defaults to true.
    const audit = { store: "file", path: "/dev/null/ledger.jsonl" } as const;
    const unrecorded = await runGoverned({ mode: "observe", audit }, [DEPLOY]);
    assert.equal(unrecorded.executed.length, 1);
    assert.match(notes(unrecorded), /audit append failed/);
  });

  it("shadow_append_failure_only_warns", async () => {
    // 1,536 bytes of reason: past the ledger's bound, so only the shadow append fails.
    const rules: GovernanceConfig["rules"] = [
      { tools: ["deploy"], outcome: "allow" },
      { ...PROD_DENY, reason: "漢".repeat(512) },
    ];
    const run = await runGoverned({ rules }, [DEPLOY]);
    assert.equal(run.executed.length, 1);
    assert.deepEqual(outcomes(run), [["allow", undefined]]);
    assert.match(notes(run), /audit append failed/);
  });

  it("observe_mode_leaves_the_shell_guard_active", async () => {
    const enforced = await runShell({ default: "allow" });
    assert.equal(enforced.status, "completed", "the policy allows, so the shell guard stands down");
    assert.ok(!enforced.notes.some((message) => message.includes("observe")));
    const observed = await runShell({ default: "allow", mode: "observe" });
    assert.notEqual(observed.status, "completed", "nothing enforces policy, so the shell guard asks");
    assert.ok(observed.notes.some((message) => message.includes('mode "observe"')));
  });

  it("shadow_approval_is_not_closed_when_another_package_asked", async () => {
    // The shell guard asks and the user says yes. Governance only recorded a would-be approval of the same call.
    const ui: HostUi = { request: (async () => ({ status: "answered", value: true })) as HostUi["request"] };
    const observed = await runShell({ mode: "observe", rules: [{ tools: ["shell"], outcome: "approval" }] }, ui);
    assert.equal(observed.status, "completed");
    assert.deepEqual(
      observed.records.map((record) => [record.target.kind, record.outcome, record.enforced]),
      [["tool", "approval", false]],
    );
  });

  it("observe_mode_from_project_manifest_is_refused", async () => {
    const load = (scope: "user" | "project") =>
      createAgent({
        id: "shadow-scope",
        model: { provider: "mock", model: "m" },
        packages: [
          bindManifestInstance(
            governance,
            { mode: "observe" },
            { optional: false, source: { kind: "manifest", scope, scopes: { mode: scope } } },
          ),
        ],
      });
    await assert.rejects(load("project"), { code: "config_scope_denied", path: "/mode" });
    await (await load("user")).dispose();
  });

  it("observe_mode_is_a_readiness_warning", async () => {
    const warnings = async (config: GovernanceConfig) => {
      const agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [mockProvider(), governance(config)] });
      try {
        return inspectHostComposition({ agent }).readiness.warnings;
      } finally {
        await agent.dispose();
      }
    };
    assert.match((await warnings({ mode: "observe" })).join(), /recorded, not enforced/);
    assert.deepEqual(await warnings({}), []);
  });

  it("memory_store_keeps_the_enforced_mark", async () => {
    const store: PolicyDecisionStore = createMemoryPolicyDecisionStore();
    const input = {
      policyId: "p",
      policyVersion: "1",
      outcome: "deny",
      identity: testIdentity(),
      target: { kind: "tool", id: "t" },
    } as const;
    assert.equal((await store.append({ ...input, id: "a", enforced: false })).enforced, false);
    assert.equal(Object.hasOwn(await store.append({ ...input, id: "b", enforced: true }), "enforced"), false);
  });
});
