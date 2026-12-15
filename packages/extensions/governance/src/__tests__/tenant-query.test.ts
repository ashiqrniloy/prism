// Plan 254 Task 10 (`ext-policy G5`): tenant-scoped ledger queries, session ownership as the actor,
// and approval resolution records that name who resolved them (`resolvedBy`) while preserving the
// session actor across approvers, tenant-only scope, verified identity, and restarts.
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgent,
  createMemorySessionStore,
  definePackage,
  type HostUi,
  type JsonObject,
  type ModelProvider,
  type Principal,
  type ToolCapabilityKind,
  type ToolDefinition,
} from "@arnilo/prism";
import { providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import governance, {
  type AgentIdentity,
  createFilePolicyDecisionStore,
  createMemoryPolicyDecisionStore,
  exportPolicyDecisions,
  type IdentityVerifier,
  PolicyError,
  type PolicyDecisionRecord,
  type PolicyDecisionStore,
  sessionIdentity,
} from "../index.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "prism-governance-tenant-"));
  dirs.push(dir);
  return dir;
}

function makeIdentity(overrides: Partial<AgentIdentity> = {}): AgentIdentity {
  return {
    tenantId: "acme",
    userId: "u1",
    principal: { kind: "user", id: "u1" },
    scopes: ["read"],
    issuedAt: new Date().toISOString(),
    verified: true,
    ...overrides,
  };
}

function recordingTool(name: string, executed: string[], effects: readonly ToolCapabilityKind[] = ["external"]): ToolDefinition {
  return {
    name,
    effects,
    parameters: { type: "object" },
    execute: (_args, ctx) => {
      executed.push(name);
      return { toolCallId: ctx.toolCallId, name, value: { ok: true } };
    },
  };
}

function singleCallProvider(tool: string, args: JsonObject = {}, id = "call_1"): ModelProvider {
  let turn = 0;
  return {
    id: "mock",
    async *generate() {
      turn += 1;
      if (turn === 1) yield providerToolCall(toolCallContent(id, tool, args));
      else yield providerTextDelta("done");
      yield providerDone();
    },
  };
}

function textOnlyProvider(text = "done"): ModelProvider {
  return {
    id: "mock",
    async *generate() {
      yield providerTextDelta(text);
      yield providerDone();
    },
  };
}

function providerPackageFor(provider: ModelProvider) {
  return definePackage({
    name: "@test/governance-tenant-provider",
    version: "0.0.0",
    requires: { api: 3 },
    setup(prism) {
      prism.providers.register(provider);
    },
  });
}

let capturedAudit: { store: PolicyDecisionStore } | undefined;
function captureAuditPackage() {
  capturedAudit = undefined;
  return definePackage({
    name: "@test/governance-tenant-capture",
    version: "0.0.0",
    requires: { api: 3 },
    setup(prism) {
      capturedAudit = prism.services.consume<{ store: PolicyDecisionStore }>("governance.audit");
    },
  });
}

function identityVerifierPackage(verifier: IdentityVerifier) {
  return definePackage({
    name: "@test/governance-tenant-verifier",
    version: "0.0.0",
    requires: { api: 3 },
    setup(prism) {
      prism.services.provide("identity.verifier", verifier);
    },
  });
}

describe("governance tenant ledger, session ownership actor, and resolvedBy (plan 254 Task 10)", () => {
  it("tenant_scope_query_returns_all_users_of_the_tenant", async () => {
    const dir = await tempDir();
    const path = join(dir, "ledger.jsonl");
    const stores: { name: string; store: PolicyDecisionStore }[] = [
      { name: "memory", store: createMemoryPolicyDecisionStore() },
      { name: "file", store: createFilePolicyDecisionStore({ path }) },
    ];

    for (const { name, store } of stores) {
      await store.append({
        id: `${name}-u1`,
        policyId: "p",
        policyVersion: "1",
        outcome: "allow",
        identity: makeIdentity({ tenantId: "acme", userId: "u1", principal: { kind: "user", id: "u1" } }),
        target: { kind: "tool", id: "read_file" },
        createdAt: "2026-12-11T00:00:01.000Z",
      });
      await store.append({
        id: `${name}-u2`,
        policyId: "p",
        policyVersion: "1",
        outcome: "deny",
        identity: makeIdentity({ tenantId: "acme", userId: "u2", principal: { kind: "user", id: "u2" } }),
        target: { kind: "tool", id: "deploy" },
        createdAt: "2026-12-11T00:00:02.000Z",
      });
      await store.append({
        id: `${name}-tenant-only`,
        policyId: "p",
        policyVersion: "1",
        outcome: "allow",
        identity: makeIdentity({ tenantId: "acme", userId: undefined, accountId: undefined, principal: { kind: "service", id: "bot" } }),
        target: { kind: "tool", id: "status" },
        createdAt: "2026-12-11T00:00:03.000Z",
      });
      await store.append({
        id: `${name}-other`,
        policyId: "p",
        policyVersion: "1",
        outcome: "allow",
        identity: makeIdentity({ tenantId: "beta", userId: "u1", principal: { kind: "user", id: "u1" } }),
        target: { kind: "tool", id: "read_file" },
        createdAt: "2026-12-11T00:00:04.000Z",
      });

      const page = await store.query({ tenantId: "acme", scope: "tenant" });
      assert.deepEqual(
        page.items.map((record) => record.id),
        [`${name}-u1`, `${name}-u2`, `${name}-tenant-only`],
        `${name} store returns all users and tenant-only records in acme, excluding beta`,
      );

      // Export also forwards `scope: "tenant"`.
      const exported: PolicyDecisionRecord[] = [];
      for await (const exportedPage of exportPolicyDecisions({ store, tenantId: "acme", scope: "tenant", limit: 2 })) {
        exported.push(...exportedPage.items);
      }
      assert.deepEqual(
        exported.map((record) => record.id),
        [`${name}-u1`, `${name}-u2`, `${name}-tenant-only`],
        `${name} store export supports tenant scope`,
      );
    }

    // Reopened file store preserves tenant query behavior.
    const reopened = createFilePolicyDecisionStore({ path });
    const reopenedPage = await reopened.query({ tenantId: "acme", scope: "tenant" });
    assert.deepEqual(
      reopenedPage.items.map((record) => record.id),
      ["file-u1", "file-u2", "file-tenant-only"],
    );
  });

  it("tenant_query_without_flag_is_refused", async () => {
    const dir = await tempDir();
    const stores = [createMemoryPolicyDecisionStore(), createFilePolicyDecisionStore({ path: join(dir, "ledger.jsonl") })];

    for (const store of stores) {
      await assert.rejects(
        () => store.query({ tenantId: "acme" }),
        (error: unknown) => error instanceof PolicyError && error.code === "ERR_PRISM_POLICY_OWNERSHIP",
        "omitted scope refuses tenant-only query",
      );
      await assert.rejects(
        () => store.query({ tenantId: "acme", scope: "owner" }),
        (error: unknown) => error instanceof PolicyError && error.code === "ERR_PRISM_POLICY_OWNERSHIP",
        "owner scope refuses tenant-only query",
      );
      await assert.rejects(
        () => store.query({ scope: "tenant" }),
        (error: unknown) => error instanceof PolicyError && error.code === "ERR_PRISM_POLICY_OWNERSHIP",
        "tenant scope still requires tenantId",
      );
      await assert.rejects(
        () => store.query({ tenantId: "acme", scope: "all" as never }),
        (error: unknown) => error instanceof PolicyError && error.code === "ERR_PRISM_POLICY_OWNERSHIP",
        "unknown scope fails closed",
      );
    }
  });

  it("actor_is_the_session_ownership", async () => {
    // Unit checks on `sessionIdentity`.
    const scoped = sessionIdentity({
      id: "s1",
      principal: { kind: "user", id: "u1" },
      ownership: { tenantId: "acme", userId: "u1" },
    });
    assert.equal(scoped.tenantId, "acme");
    assert.equal(scoped.userId, "u1");
    assert.equal(scoped.accountId, undefined);
    assert.deepEqual(scoped.principal, { kind: "user", id: "u1" });

    const accountScoped = sessionIdentity({
      id: "s2",
      principal: { kind: "service", id: "svc-1" },
      ownership: { tenantId: "acme", accountId: "acct-9" },
    });
    assert.equal(accountScoped.tenantId, "acme");
    assert.equal(accountScoped.accountId, "acct-9");
    assert.equal(accountScoped.userId, undefined);

    const tenantOnly = sessionIdentity({
      id: "s3",
      principal: { kind: "user", id: "u3" },
      ownership: { tenantId: "acme" },
    });
    assert.equal(tenantOnly.tenantId, "acme");
    assert.equal(tenantOnly.accountId, undefined);
    assert.equal(tenantOnly.userId, undefined);

    const unscoped = sessionIdentity({ id: "s4" });
    assert.equal(unscoped.tenantId, "local");
    assert.equal(unscoped.userId, "s4");

    // End-to-end: two users in one tenant on a shared agent without `identity` config.
    const executed: string[] = [];
    const agent = await createAgent({
      id: "actor-ownership-agent",
      model: { provider: "mock", model: "m" },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackageFor({
          id: "mock",
          async *generate(req) {
            const hasToolResult = req.messages.some((message) => message.role === "tool");
            if (!hasToolResult) yield providerToolCall(toolCallContent("c1", "read_file", { path: "a.txt" }));
            else yield providerTextDelta("done");
            yield providerDone();
          },
        }),
        governance({ default: "allow", audit: { store: "memory" } }),
        captureAuditPackage(),
      ],
      tools: { add: [recordingTool("read_file", executed, ["read"])] },
    });

    const s1 = await agent.session({ id: "s1", create: true, ownership: { tenantId: "acme", userId: "u1" } });
    await s1.run("go", { principal: { kind: "user", id: "u1" } });

    const s2 = await agent.session({ id: "s2", create: true, ownership: { tenantId: "acme", userId: "u2" } });
    await s2.run("go", { principal: { kind: "user", id: "u2" } });

    assert.ok(capturedAudit);
    const tenantRecords = await capturedAudit.store.query({ tenantId: "acme", scope: "tenant" });
    assert.equal(tenantRecords.items.length, 2);
    assert.deepEqual(
      tenantRecords.items.map((record) => ({
        tenantId: record.tenantId,
        userId: record.userId,
        actorTenant: record.actor.tenantId,
        actorUser: record.actor.userId,
        principalId: record.actor.principalId,
      })),
      [
        { tenantId: "acme", userId: "u1", actorTenant: "acme", actorUser: "u1", principalId: "u1" },
        { tenantId: "acme", userId: "u2", actorTenant: "acme", actorUser: "u2", principalId: "u2" },
      ],
    );
    await agent.dispose();
  });

  it("resume_records_the_resolver_principal", async () => {
    const executed: string[] = [];
    const approver: Principal = { kind: "user", id: "lead-7" };
    const agent = await createAgent({
      id: "resume-resolver-agent",
      model: { provider: "mock", model: "m" },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackageFor(singleCallProvider("deploy", { version: "v1" })),
        governance({ default: "allow", rules: [{ tools: ["deploy"], outcome: "approval" }], audit: { store: "memory" } }),
        captureAuditPackage(),
      ],
      tools: { add: [recordingTool("deploy", executed, ["external"])] },
    });

    // Session has tenant scope; run narrows to user u1.
    const session = await agent.session({ id: "s-1", create: true, ownership: { tenantId: "acme" } });
    const suspended = await session.run("ship", {
      ownership: { tenantId: "acme", userId: "u1" },
      principal: { kind: "user", id: "u1" },
    });
    assert.equal(suspended.status, "suspended");

    // A different approver resumes without re-specifying u1's user scope.
    for await (const _event of session.resume(
      suspended.pending!.map((pending) => ({ approvalId: pending.approvalId, outcome: "allow_once" as const })),
      { principal: approver },
    )) {
      // drain
    }

    assert.deepEqual(executed, ["deploy"]);
    assert.ok(capturedAudit);
    const records = (await capturedAudit.store.query({ tenantId: "acme", scope: "tenant" })).items;
    const approvalClose = records.find((record) => record.target.kind === "tool_approval");
    assert.ok(approvalClose, "closing tool_approval record exists");
    assert.equal(approvalClose.outcome, "allow");
    assert.equal(approvalClose.tenantId, "acme");
    assert.equal(approvalClose.userId, "u1", "preserves the tracked session actor's narrowed scope");
    assert.equal(approvalClose.actor.tenantId, "acme");
    assert.equal(approvalClose.actor.userId, "u1");
    assert.equal(approvalClose.actor.principalId, "u1");
    assert.deepEqual(approvalClose.resolvedBy, { kind: "user", id: "lead-7" });
    await agent.dispose();
  });

  it("inline_approval_records_active_principal_and_resume_without_principal_omits_resolvedBy", async () => {
    const executedInline: string[] = [];
    const confirmUi: HostUi = { request: (async () => ({ status: "answered", value: true })) as HostUi["request"] };
    const inlineAgent = await createAgent({
      id: "inline-resolver-agent",
      model: { provider: "mock", model: "m" },
      host: { ui: confirmUi },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackageFor(singleCallProvider("deploy", {})),
        governance({ default: "allow", rules: [{ tools: ["deploy"], outcome: "approval" }], audit: { store: "memory" } }),
        captureAuditPackage(),
      ],
      tools: { add: [recordingTool("deploy", executedInline, ["external"])] },
    });
    const inlineSession = await inlineAgent.session({ id: "s-in", create: true, ownership: { tenantId: "acme", userId: "u1" } });
    await inlineSession.run("ship", { principal: { kind: "user", id: "u1" } });
    const inlineRecords = (await capturedAudit!.store.query({ tenantId: "acme", scope: "tenant" })).items;
    const inlineClose = inlineRecords.find((record) => record.target.kind === "tool_approval");
    assert.ok(inlineClose);
    assert.equal(inlineClose.outcome, "allow");
    assert.deepEqual(inlineClose.resolvedBy, { kind: "user", id: "u1" });
    await inlineAgent.dispose();

    // Wire with no approver principal: closing record still records actor, omits resolvedBy.
    const executedNoPrincipal: string[] = [];
    const noPrincipalAgent = await createAgent({
      id: "resume-no-principal",
      model: { provider: "mock", model: "m" },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackageFor(singleCallProvider("deploy", {})),
        governance({ default: "allow", rules: [{ tools: ["deploy"], outcome: "approval" }], audit: { store: "memory" } }),
        captureAuditPackage(),
      ],
      tools: { add: [recordingTool("deploy", executedNoPrincipal, ["external"])] },
    });
    const s2 = await noPrincipalAgent.session({ id: "s-nop", create: true, ownership: { tenantId: "acme", userId: "u1" } });
    const suspended = await s2.run("ship");
    assert.equal(suspended.status, "suspended");
    for await (const _event of s2.resume(
      suspended.pending!.map((pending) => ({ approvalId: pending.approvalId, outcome: "allow_once" as const })),
    )) {
      // drain
    }
    const r2 = (await capturedAudit!.store.query({ tenantId: "acme", scope: "tenant" })).items;
    const close2 = r2.find((record) => record.target.kind === "tool_approval");
    assert.ok(close2);
    assert.equal(close2.actor.tenantId, "acme");
    assert.equal(close2.actor.userId, "u1");
    assert.equal("resolvedBy" in close2, false);
    await noPrincipalAgent.dispose();
  });

  it("tenant_only_scope_and_restart_preserve_session_actor_and_resolvedBy", async () => {
    const dir = await tempDir();
    const auditPath = join(dir, "audit.jsonl");
    const sessionStore = createMemorySessionStore();
    const executed: string[] = [];

    const agent1 = await createAgent({
      id: "restart-tenant-only",
      model: { provider: "mock", model: "m" },
      slots: { store: sessionStore },
      packages: [
        providerPackageFor(singleCallProvider("deploy", { env: "prod" }, "call_restart_1")),
        governance({ default: "allow", rules: [{ tools: ["deploy"], outcome: "approval" }], audit: { store: "file", path: auditPath } }),
      ],
      tools: { add: [recordingTool("deploy", executed, ["external"])] },
    });

    const session1 = await agent1.session({ id: "s-tenant-only", create: true, ownership: { tenantId: "acme" } });
    const suspended = await session1.run("ship", { principal: { kind: "user", id: "u1" } });
    assert.equal(suspended.status, "suspended");
    await agent1.dispose();

    // Fresh process / agent over the same session store and file audit ledger.
    const agent2 = await createAgent({
      id: "restart-tenant-only",
      model: { provider: "mock", model: "m" },
      slots: { store: sessionStore },
      packages: [
        providerPackageFor(textOnlyProvider("done")),
        governance({ default: "allow", rules: [{ tools: ["deploy"], outcome: "approval" }], audit: { store: "file", path: auditPath } }),
      ],
      tools: { add: [recordingTool("deploy", executed, ["external"])] },
    });

    const session2 = await agent2.session({ id: "s-tenant-only", ownership: { tenantId: "acme" } });
    for await (const _event of session2.resume(
      suspended.pending!.map((pending) => ({ approvalId: pending.approvalId, outcome: "allow_once" as const })),
      { principal: { kind: "user", id: "lead-7" } },
    )) {
      // drain
    }
    await agent2.dispose();

    assert.deepEqual(executed, ["deploy"]);
    const ledger = createFilePolicyDecisionStore({ path: auditPath });
    const records = (await ledger.query({ tenantId: "acme", scope: "tenant" })).items;
    const approvalClose = records.find((record) => record.target.kind === "tool_approval");
    assert.ok(approvalClose, "closing tool_approval record is written even after restart");
    assert.equal(approvalClose.outcome, "allow");
    assert.equal(approvalClose.tenantId, "acme");
    assert.equal(approvalClose.userId, undefined, "tenant-only scope does not invent a userId");
    assert.equal(approvalClose.accountId, undefined);
    assert.equal(approvalClose.actor.tenantId, "acme");
    assert.equal(approvalClose.actor.principalId, "u1", "preserves original requester actor across restart");
    assert.deepEqual(approvalClose.resolvedBy, { kind: "user", id: "lead-7" });
  });

  it("verified_identity_actor_is_preserved_when_different_approver_resumes", async () => {
    const executed: string[] = [];
    const verifier: IdentityVerifier = {
      verify: async (input) => {
        const principal = (input as { principal?: Principal }).principal;
        const id = principal?.id ?? "unknown";
        return {
          tenantId: "acme",
          userId: id,
          principal: { kind: "user", id },
          scopes: ["deploy"],
          issuedAt: new Date().toISOString(),
          verified: true,
        };
      },
    };
    const agent = await createAgent({
      id: "verified-resume-agent",
      model: { provider: "mock", model: "m" },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackageFor(singleCallProvider("deploy", {})),
        identityVerifierPackage(verifier),
        governance({
          default: "allow",
          identity: { verifier: "service" },
          rules: [{ tools: ["deploy"], scopes: ["deploy"], outcome: "approval" }],
          audit: { store: "memory" },
        }),
        captureAuditPackage(),
      ],
      tools: { add: [recordingTool("deploy", executed, ["external"])] },
    });

    const session = await agent.session({ id: "s-ver", create: true, ownership: { tenantId: "acme" } });
    const suspended = await session.run("ship", { principal: { kind: "user", id: "u1" } });
    assert.equal(suspended.status, "suspended");

    for await (const _event of session.resume(
      suspended.pending!.map((pending) => ({ approvalId: pending.approvalId, outcome: "allow_once" as const })),
      { principal: { kind: "user", id: "lead-7" } },
    )) {
      // drain
    }

    assert.deepEqual(executed, ["deploy"]);
    const records = (await capturedAudit!.store.query({ tenantId: "acme", scope: "tenant" })).items;
    const close = records.find((record) => record.target.kind === "tool_approval");
    assert.ok(close);
    assert.equal(close.actor.tenantId, "acme");
    assert.equal(close.actor.userId, "u1", "closing approval preserves verified requester actor");
    assert.equal(close.actor.principalId, "u1");
    assert.deepEqual(close.resolvedBy, { kind: "user", id: "lead-7" });
    await agent.dispose();
  });

  it("malformed_resolvedBy_fails_closed_and_tenant_scope_respects_account_narrowing", async () => {
    const store = createMemoryPolicyDecisionStore();
    const id = makeIdentity({ tenantId: "acme", accountId: "acct-1", userId: "u1" });
    await assert.rejects(
      () =>
        store.append({
          id: "bad-resolved-by",
          policyId: "p",
          policyVersion: "1",
          outcome: "allow",
          identity: id,
          resolvedBy: { kind: "user", id: "   " },
          target: { kind: "tool_approval", id: "c1" },
        }),
      (error: unknown) => error instanceof PolicyError && error.code === "ERR_PRISM_POLICY_VALIDATION",
    );

    // Extra opaque properties on a host Principal are stripped when persisted in `resolvedBy`.
    const saved = await store.append({
      id: "clean-resolved-by",
      policyId: "p",
      policyVersion: "1",
      outcome: "allow",
      identity: id,
      resolvedBy: { kind: "user", id: "lead-7", displayName: "Lead 7", rawToken: "secret-should-drop" } as Principal,
      target: { kind: "tool_approval", id: "c1" },
    });
    assert.deepEqual(saved.resolvedBy, { kind: "user", id: "lead-7", displayName: "Lead 7" });

    await store.append({
      id: "other-account",
      policyId: "p",
      policyVersion: "1",
      outcome: "allow",
      identity: makeIdentity({ tenantId: "acme", accountId: "acct-2", userId: "u2" }),
      target: { kind: "tool", id: "read_file" },
    });
    const acct1Only = await store.query({ tenantId: "acme", accountId: "acct-1", scope: "tenant" });
    assert.deepEqual(
      acct1Only.items.map((record) => record.id),
      ["clean-resolved-by"],
    );
  });
});
