// Plan 244 Task 1 (`ext-policy G1`): one ledger record per evaluation, linked to the call by an evidence
// ref. The kernel evaluates one call more than once by design (a rewrite's second gate round, the re-gate
// on resume), and provider call ids repeat across sessions, so a record id equal to the call id collides.
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgent,
  createMemorySessionStore,
  definePackage,
  type HookContext,
  type JsonObject,
  type ModelProvider,
  type PackageAPI,
  type ToolCapabilityKind,
  type ToolDefinition,
} from "@arnilo/prism";
import { providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import governance, {
  createFilePolicyDecisionStore,
  type GovernanceConfig,
  type PolicyDecisionRecord,
  type PolicyDecisionStore,
} from "../index.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "prism-governance-ids-"));
  dirs.push(dir);
  return dir;
}

function recordingTool(
  name: string,
  executed: { name: string; args: JsonObject }[],
  effects: readonly ToolCapabilityKind[],
): ToolDefinition {
  return {
    name,
    effects,
    parameters: { type: "object" },
    execute: (args, ctx) => {
      executed.push({ name, args });
      return { toolCallId: ctx.toolCallId, name, value: { ok: true } };
    },
  };
}

/** Odd turns call `tool` with `args` under the fixed provider id `id`; even turns end the run. */
function repeatingIdProvider(tool: string, args: JsonObject, id = "call_0_1"): ModelProvider {
  let turn = 0;
  return {
    id: "mock",
    async *generate() {
      turn += 1;
      if (turn % 2 === 1) yield providerToolCall(toolCallContent(id, tool, args));
      else yield providerTextDelta("done");
      yield providerDone();
    },
  };
}

function providerPackageFor(provider: ModelProvider) {
  return definePackage({
    name: "@test/governance-ids-provider",
    version: "0.0.0",
    requires: { api: 2 },
    setup(prism) {
      prism.providers.register(provider);
    },
  });
}

let capturedAudit: { store: PolicyDecisionStore } | undefined;
function captureAuditPackage() {
  capturedAudit = undefined;
  return definePackage({
    name: "@test/governance-ids-capture",
    version: "0.0.0",
    requires: { api: 2 },
    setup(prism) {
      capturedAudit = prism.services.consume<{ store: PolicyDecisionStore }>("governance.audit");
    },
  });
}

/** Another package's gate that rewrites a relative `path` to an absolute one (stable on the second round). */
function rewriterPackage() {
  return definePackage({
    name: "@test/governance-ids-rewriter",
    version: "0.0.0",
    requires: { api: 2 },
    setup(prism) {
      prism.hooks.on("tool.call", (payload) =>
        payload.args.path === "a.txt" ? { rewrite: { ...payload.args, path: "/abs/a.txt" } } : undefined,
      );
    },
  });
}

async function recordsFor(store: PolicyDecisionStore | undefined, userId: string): Promise<PolicyDecisionRecord[]> {
  assert.ok(store, "governance.audit is provided");
  return [...(await store.query({ tenantId: "local", userId })).items];
}

async function approvalResumeRun(): Promise<{ executed: { name: string; args: JsonObject }[]; records: PolicyDecisionRecord[] }> {
  const executed: { name: string; args: JsonObject }[] = [];
  const agent = await createAgent({
    id: "audit-resume",
    model: { provider: "mock", model: "m" },
    slots: { store: createMemorySessionStore() },
    packages: [
      providerPackageFor(repeatingIdProvider("deploy", { version: "prod-7" })),
      governance({ default: "allow", rules: [{ tools: ["deploy"], outcome: "approval" }], audit: { store: "memory" } }),
      captureAuditPackage(),
    ],
    tools: { add: [recordingTool("deploy", executed, ["external"])] },
  });
  const session = await agent.session({ id: "s", create: true });
  const first = await session.run("ship");
  assert.equal(first.status, "suspended", "no UI: the approval suspends the run");
  for await (const _event of session.resume(
    (first.pending ?? []).map((pending) => ({ approvalId: pending.approvalId, outcome: "allow_once" as const })),
  )) {
    // drain
  }
  const records = await recordsFor(capturedAudit?.store, "s");
  await agent.dispose();
  return { executed, records };
}

describe("governance audit record ids (plan 244 Task 1)", () => {
  it("governance_audit_approval_resume_executes_once", async () => {
    const { executed, records } = await approvalResumeRun();
    assert.deepEqual(
      executed.map((call) => call.name),
      ["deploy"],
      "the resumed call executes exactly once",
    );
    assert.deepEqual(
      records.map((record) => `${record.target.kind}:${record.outcome}`).sort(),
      ["tool:approval", "tool:approval", "tool_approval:allow"],
      "first evaluation, the resolved close, and the re-gate's evaluation",
    );
    assert.equal(new Set(records.map((record) => record.evidenceRefs[0])).size, 1, "all three link the same call");
  });

  it("governance_audit_rewritten_call_executes", async () => {
    const executed: { name: string; args: JsonObject }[] = [];
    const agent = await createAgent({
      id: "audit-rewrite",
      model: { provider: "mock", model: "m" },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackageFor(repeatingIdProvider("write_file", { path: "a.txt" })),
        rewriterPackage(),
        governance({ default: "allow", audit: { store: "memory" } }),
        captureAuditPackage(),
      ],
      tools: { add: [recordingTool("write_file", executed, ["write"])] },
    });
    const result = await (await agent.session({ id: "s", create: true })).run("go");
    assert.equal(result.status, "completed");
    assert.deepEqual(executed, [{ name: "write_file", args: { path: "/abs/a.txt" } }], "runs once, with the rewritten arguments");
    const records = await recordsFor(capturedAudit?.store, "s");
    assert.equal(records.length, 2, "both gate rounds are recorded");
    assert.equal(new Set(records.map((record) => record.id)).size, 2);
    await agent.dispose();
  });

  it("governance_audit_repeated_provider_id_across_sessions", async () => {
    const executed: { name: string; args: JsonObject }[] = [];
    const agent = await createAgent({
      id: "audit-repeat",
      model: { provider: "mock", model: "m" },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackageFor(repeatingIdProvider("read_file", { path: "a.txt" })),
        governance({ default: "allow", audit: { store: "memory" } }),
        captureAuditPackage(),
      ],
      tools: { add: [recordingTool("read_file", executed, ["read"])] },
    });
    for (const id of ["s1", "s2"]) {
      const result = await (await agent.session({ id, create: true })).run("go");
      assert.equal(result.status, "completed");
    }
    assert.equal(executed.length, 2, "the provider's repeated id does not deny the second session's call");
    const s1 = await recordsFor(capturedAudit?.store, "s1");
    const s2 = await recordsFor(capturedAudit?.store, "s2");
    assert.deepEqual(s1[0]?.evidenceRefs, ["tool_call:s1/call_0_1"]);
    assert.deepEqual(s2[0]?.evidenceRefs, ["tool_call:s2/call_0_1"], "the refs differ by session id");
    await agent.dispose();
  });

  it("governance_audit_file_ledger_survives_restart_and_old_records", async () => {
    const path = join(await tempDir(), "audit.jsonl");
    // A ledger written before this change: its record id is a bare call id.
    await createFilePolicyDecisionStore({ path }).append({
      id: "call_0_1",
      policyId: "governance",
      policyVersion: "1",
      outcome: "allow",
      identity: {
        tenantId: "local",
        userId: "s",
        principal: { kind: "agent", id: "s" },
        scopes: ["prism.session"],
        issuedAt: new Date().toISOString(),
        verified: true,
      },
      target: { kind: "tool", id: "read_file" },
    });
    const executed: { name: string; args: JsonObject }[] = [];
    for (const id of ["first", "restart"]) {
      const agent = await createAgent({
        id: `audit-file-${id}`,
        model: { provider: "mock", model: "m" },
        slots: { store: createMemorySessionStore() },
        packages: [
          providerPackageFor(repeatingIdProvider("read_file", { path: "a.txt" })),
          governance({ default: "allow", audit: { store: "file", path } }),
          captureAuditPackage(),
        ],
        tools: { add: [recordingTool("read_file", executed, ["read"])] },
      });
      const result = await (await agent.session({ id: "s", create: true })).run("go");
      assert.equal(result.status, "completed");
      await agent.dispose();
    }
    assert.equal(executed.length, 2, "both agents on one ledger execute the call");
    const records = await recordsFor(createFilePolicyDecisionStore({ path }), "s");
    assert.equal(records.length, 3, "the seeded record plus one per evaluation");
  });

  it("governance_audit_records_link_call_by_evidence_ref", async () => {
    const { records } = await approvalResumeRun();
    for (const record of records) {
      assert.match(record.evidenceRefs[0] ?? "", /^tool_call:s\/.+/);
      assert.notEqual(record.id, record.evidenceRefs[0]?.slice("tool_call:s/".length), "the call id is never the record id");
      assert.match(record.id, /^[0-9a-f-]{36}$/);
    }
  });

  it("governance_required_audit_failure_still_denies", async () => {
    // A file store whose path is under a regular file cannot append.
    const dir = await tempDir();
    await writeFile(join(dir, "blocker"), "x");
    const executed: { name: string; args: JsonObject }[] = [];
    const agent = await createAgent({
      id: "audit-required-ids",
      model: { provider: "mock", model: "m" },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackageFor(repeatingIdProvider("read_file", { path: "a.txt" })),
        governance({ default: "allow", audit: { store: "file", path: join(dir, "blocker", "audit.jsonl") } }),
      ],
      tools: { add: [recordingTool("read_file", executed, ["read"])] },
    });
    await (await agent.session({ id: "s", create: true })).run("go");
    assert.deepEqual(executed, [], "a required append failure denies the call");
    await agent.dispose();
  });

  it("governance_pending_cleared_after_resumed_call", async () => {
    // The pending map is process memory the host cannot read, so drive the package's hooks directly.
    const hooks = new Map<string, ((payload: unknown, context: HookContext) => unknown)[]>();
    const states = new Map<string, { value: unknown }>();
    const services = new Map<string, unknown>();
    const config: GovernanceConfig = { default: "allow", rules: [{ tools: ["deploy"], outcome: "approval" }], audit: { store: "memory" } };
    const prism = {
      config,
      hooks: {
        on(name: string, handler: (payload: unknown, context: HookContext) => unknown) {
          hooks.set(name, [...(hooks.get(name) ?? []), handler]);
        },
      },
      state: {
        agent<T>(key: string, initial: T) {
          const holder = { value: initial as unknown };
          states.set(key, holder);
          return { get: () => holder.value as T, set: (value: T) => void (holder.value = value) };
        },
      },
      services: {
        provide: (name: string, value: unknown) => void services.set(name, value),
        consume: (name: string) => services.get(name),
        require: (name: string) => services.get(name),
      },
      status: { note() {} },
    } as unknown as PackageAPI<GovernanceConfig>;
    await (governance as unknown as { setup(api: PackageAPI<GovernanceConfig>): Promise<void> }).setup(prism);
    const context = { sessionId: "s", runId: "r", session: { id: "s" }, signal: new AbortController().signal } as unknown as HookContext;
    const fire = async (name: string, payload: unknown) => {
      const results: unknown[] = [];
      for (const handler of hooks.get(name) ?? []) results.push(await handler(payload, context));
      return results;
    };
    const call = { name: "deploy", callId: "c1", args: { version: "prod-7" }, effects: ["external"], sessionId: "s", runId: "r" };
    const pending = () => states.get("pendingApprovals")?.value as Record<string, string>;

    const [decision] = await fire("tool.call", call);
    assert.ok(decision && typeof decision === "object" && "ask" in decision, "the rule asks");
    assert.equal(pending()["tool_call:s/c1"], "c1", "the ask is tracked");
    await fire("decision.resolved", { sessionId: "s", runId: "r", decisions: [{ toolCallId: "c1", outcome: "allow" }] });
    assert.equal(pending()["tool_call:s/c1"], undefined, "the resolution closes it");
    await fire("tool.call", call); // the resumed run re-gates the approved call
    assert.equal(pending()["tool_call:s/c1"], "c1", "the re-gate tracks it again");
    await fire("tool.completed", { toolCallId: "c1", status: "ok", result: { toolCallId: "c1", name: "deploy", value: {} } });
    assert.deepEqual(pending(), {}, "the completed call leaves no pending entry");
  });
});
