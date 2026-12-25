import { mock, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePackage } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import { verifyPolicyLedger } from "@arnilo/prism-extensions/governance";
import { createSqlitePersistence } from "@arnilo/prism-extensions/store-sqlite";
import { codingSandboxConfig, createCodingWorker } from "../host/coding.js";
import type { HostConfig } from "../host/config.js";
import { HostStartError, loadHostConfig, startServeHost } from "../host/index.js";
import { createOrchestrator } from "../host/orchestrator.js";
import { createResearchWorker } from "../host/research.js";
import {
  ENTERPRISE_DENY_REASON,
  ENTERPRISE_LEAK_TOOL,
  ENTERPRISE_REDACTION_MARKER,
  ENTERPRISE_RESTRICTED_TOOL,
  type EnterpriseProfileResult,
  enterpriseProfile,
} from "../scenarios/enterprise-profile.js";

mock.module("playwright-core", () => ({
  chromium: {
    launch: async (): Promise<never> => {
      throw new Error("playwright-core is not installed");
    },
  },
}));

const MODEL = { provider: "mock", model: "m", limits: { contextWindow: 64_000, maxOutputTokens: 0 } };
const ENTERPRISE_PACKAGES = [
  "@arnilo/prism-extensions/governance",
  "@arnilo/prism-extensions/observability",
  "@arnilo/prism-extensions/guardrail-packs",
];

function config(root: string, extra: Partial<HostConfig> = {}): HostConfig {
  return {
    models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
    storePath: join(root, "sessions.db"),
    workspace: join(root, "workspace"),
    approval: "ask",
    web: { backend: "obscura" },
    ...extra,
  };
}

function withRoot<T>(body: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "prism-agent-enterprise-test-"));
  mkdirSync(join(root, "workspace"));
  return body(root).finally(() => rmSync(root, { recursive: true, force: true }));
}

let shared: Promise<EnterpriseProfileResult> | undefined;
function scenario(): Promise<EnterpriseProfileResult> {
  return (shared ??= enterpriseProfile());
}

test("default_profile_loads_no_enterprise_package", async () => {
  await withRoot(async (root) => {
    const base = config(root);
    const coding = await createCodingWorker(base, { packages: [mockProvider([[providerDone()]])] });
    const research = await createResearchWorker(base, { packages: [mockProvider([[providerDone()]])] });
    const orchestrator = await createOrchestrator(base, { packages: [mockProvider([[providerDone()]])] });
    try {
      for (const agent of [coding, research, orchestrator]) {
        const names = agent.inspect().packages.map((entry) => entry.name);
        for (const enterprise of ENTERPRISE_PACKAGES)
          assert.equal(names.includes(enterprise), false, `${enterprise} loaded in default profile`);
        assert.equal(names.includes("@arnilo/prism-extensions/mcp"), false);
        assert.equal(names.includes("@arnilo/prism-extensions/model-router"), false);
      }
    } finally {
      await coding.dispose();
      await research.dispose();
      await orchestrator.dispose();
    }
  });
});

test("enterprise_profile_refuses_unsandboxed_coding", async () => {
  await withRoot(async (root) => {
    const enterprise = config(root, { profile: "enterprise" });
    assert.throws(
      () => codingSandboxConfig(enterprise),
      (error: unknown) => error instanceof HostStartError && error.message.includes("enterprise") && error.message.includes("sandbox"),
    );
    await assert.rejects(
      () => createCodingWorker(enterprise, { packages: [mockProvider([[providerDone()]])] }),
      (error: unknown) => error instanceof HostStartError && error.message.includes("enterprise") && error.message.includes("sandbox"),
    );
    await assert.rejects(
      () => createCodingWorker({ ...enterprise, sandbox: "none" }, { packages: [mockProvider([[providerDone()]])] }),
      HostStartError,
    );
    assert.throws(
      () => codingSandboxConfig({ ...enterprise, sandbox: "e2b" }),
      (error: unknown) => error instanceof HostStartError && error.message.includes("e2b.apiKey"),
    );
  });
});

test("enterprise_profile_config_loads_and_validates_governance_rules", async () => {
  await withRoot(async (root) => {
    const path = join(root, "prism-agent.json");
    const write = (extra: Record<string, unknown>) =>
      writeFileSync(
        path,
        JSON.stringify({
          models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
          storePath: "sessions.db",
          workspace: "workspace",
          approval: "ask",
          web: { backend: "obscura" },
          profile: "enterprise",
          ...extra,
        }),
      );
    write({
      sandbox: "native",
      governance: {
        rules: [
          { tools: ["shell"], outcome: "deny" },
          { effects: ["external"], outcome: "approval" },
          { scopes: ["admin"], tools: [ENTERPRISE_RESTRICTED_TOOL], outcome: "allow" },
        ],
        audit: { store: "file", path: "audit.jsonl" },
      },
      mcp: { servers: [] },
      router: { candidates: ["mock/m"] },
      devtools: { port: 0 },
    });
    const loaded = await loadHostConfig(path);
    assert.equal(loaded.profile, "enterprise");
    assert.equal(loaded.governance?.rules?.length, 3);
    assert.equal(loaded.governance?.default, undefined, "embedded package schema defaults are not materialized");
    assert.equal(loaded.governance?.rules?.[0]?.outcome, "deny");
    assert.equal(loaded.governance?.rules?.[2]?.scopes?.[0], "admin");
    assert.equal(loaded.governance?.audit?.path, join(root, "audit.jsonl"));
    assert.deepEqual(loaded.mcp, { servers: [] });
    assert.deepEqual(loaded.router, { candidates: ["mock/m"] });
    assert.deepEqual(loaded.devtools, { port: 0 });
    write({ sandbox: "native", governance: { rules: [{ tools: ["shell"], decision: "deny" }] } });
    await assert.rejects(() => loadHostConfig(path), /governance\.rules\.0 has unknown key decision/);
    write({ sandbox: "native", governance: { rules: [{ tools: ["shell"], outcome: "maybe" }] } });
    await assert.rejects(() => loadHostConfig(path), /governance\.rules\.0\.outcome must be allow, deny, or approval/);
    write({ sandbox: "native", profile: "enterprise2" });
    await assert.rejects(() => loadHostConfig(path), /profile must be default or enterprise/);
  });
});

test("enterprise_audit_service_keeps_every_agents_decisions_in_the_session_file", async () => {
  await withRoot(async (root) => {
    const enterprise = config(root, { profile: "enterprise", sandbox: "native", governance: { audit: { store: "service" } } });
    const ownership = { tenantId: "acme", userId: "alice" };
    const deps = (callId: string) => ({
      ownership,
      packages: [
        mockProvider([
          [providerToolCall(toolCallContent(callId, "probe", {})), providerDone()],
          [providerTextDelta("ok"), providerDone()],
        ]),
        definePackage({
          name: "@prism-agent-test/probe",
          version: "0.0.0",
          requires: { api: 2 },
          setup: (prism) =>
            prism.tools.register({
              name: "probe",
              parameters: { type: "object" },
              execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "probe", value: "ok" }),
            }),
        })({}),
      ],
    });
    // Every agent opens the file itself, so all of them append to one chain through their own connection.
    const agents = [
      await createCodingWorker(enterprise, deps("coding")),
      await createResearchWorker(enterprise, deps("research")),
      await createOrchestrator(enterprise, deps("orchestrator")),
    ];
    try {
      await Promise.all(agents.map(async (agent) => (await agent.session({ ownership })).run("go")));
    } finally {
      for (const agent of agents) await agent.dispose();
    }
    const persistence = createSqlitePersistence({ filename: enterprise.storePath });
    try {
      const { items } = await persistence.policyDecisions.query({ tenantId: "acme", scope: "tenant", orderBy: "append" });
      assert.equal(verifyPolicyLedger({ records: items, tenantId: "acme" }).ok, true);
      assert.deepEqual(
        items.map((record) => record.sequence),
        items.map((_, i) => i + 1),
      );
      const calls = new Set(items.flatMap((record) => record.evidenceRefs).filter((ref) => ref.startsWith("tool_call:")));
      assert.deepEqual([...calls].map((ref) => ref.split("/").at(-1)).sort(), ["coding", "orchestrator", "research"]);
    } finally {
      persistence.close();
    }
  });
});

test("enterprise_profile_audits_deny_with_tenant", async () => {
  const result = await scenario();
  assert.equal(result.tenants.alice.status, 200);
  assert.equal(result.tenants.bob.status, 200);
  assert.equal(result.tenants.alice.text, "done");
  assert.equal(result.tenants.bob.text, "done");
  const aliceDeny = result.deniedAudit.alice;
  const bobDeny = result.deniedAudit.bob;
  assert.ok(aliceDeny, "governance deny is audited for acme");
  assert.equal(aliceDeny.tenantId, "acme");
  assert.equal(aliceDeny.userId, "alice");
  assert.equal(aliceDeny.outcome, "deny");
  assert.equal(aliceDeny.target.id, ENTERPRISE_RESTRICTED_TOOL);
  assert.equal(aliceDeny.reason, ENTERPRISE_DENY_REASON);
  assert.equal(aliceDeny.actor.tenantId, "acme");
  assert.ok(result.audit.alice.some((record) => record.outcome === "allow" && record.target.id === ENTERPRISE_LEAK_TOOL));
  assert.ok(bobDeny, "governance deny is audited for globex");
  assert.equal(bobDeny.tenantId, "globex");
  assert.equal(bobDeny.userId, "bob");
  assert.equal(bobDeny.target.id, ENTERPRISE_RESTRICTED_TOOL);
  for (const agent of ["orchestrator", "coding", "research"] as const) {
    for (const pkg of ENTERPRISE_PACKAGES) assert.ok(result.packages[agent].includes(pkg), `${agent} loads ${pkg}`);
  }
  assert.equal(result.sandbox, "native");
});

test("enterprise_profile_span_has_tenant_and_run", async () => {
  const result = await scenario();
  for (const tenant of [result.tenants.alice, result.tenants.bob]) {
    const runSpans = result.spans.filter((span) => span.attributes["prism.run_id"] === tenant.runId);
    assert.ok(runSpans.length > 0, `span carries prism.run_id ${tenant.runId}`);
    const root = runSpans.find((span) => span.name === "invoke_agent prism");
    assert.ok(root, "run span exists");
    assert.equal(root.ended, true);
    assert.equal(result.spanTenants[tenant.runId], tenant.tenantId, "host binds the run to its tenant context");
  }
});

test("enterprise_profile_redacts_planted_secret", async () => {
  const result = await scenario();
  assert.equal(result.redaction.secretLeaked, false, "the secret never reaches a provider request");
  assert.equal(result.redaction.markerSeen, true, "the output-secrets pack redacts the tool_result");
  assert.equal(result.redaction.marker, ENTERPRISE_REDACTION_MARKER);
});

test("enterprise_profile_optional_entries_load_when_configured", async () => {
  await withRoot(async (root) => {
    const base = config(root, {
      profile: "enterprise",
      sandbox: "native",
      mcp: { servers: [] },
      router: { candidates: ["mock/m"] },
      devtools: { port: 0 },
      serve: { port: 0, keys: [{ key: "env:PRISM_AGENT_ENTERPRISE_OPTIONAL_KEY", tenantId: "acme", userId: "alice" }] },
    });
    const host = await startServeHost(base, {
      env: { PRISM_AGENT_ENTERPRISE_OPTIONAL_KEY: "optional-token" },
      packages: () => [mockProvider([[providerTextDelta("ok"), providerDone()]])],
    });
    try {
      assert.ok(host.devtools, "devtools entry starts its inspector");
      assert.ok(host.devtools.port > 0);
      const page = await fetch(`${host.devtools.url}/`);
      assert.equal(page.status, 200);
      await page.text();
      for (const agent of ["orchestrator", "coding", "research"] as const) {
        const names = host.agents[agent].inspect().packages.map((entry) => entry.name);
        assert.ok(names.includes("@arnilo/prism-extensions/mcp"), `${agent} loads mcp`);
        assert.ok(names.includes("@arnilo/prism-extensions/model-router"), `${agent} loads model-router`);
      }
    } finally {
      await host.close();
    }
  });
});

test("enterprise_profile_invalid_policy_fails_closed", async () => {
  await withRoot(async (root) => {
    const base = config(root, {
      profile: "enterprise",
      sandbox: "native",
      governance: { rules: [{ on: "run", tools: ["shell"], outcome: "allow" } as never] },
    });
    await assert.rejects(() => createCodingWorker(base, { packages: [mockProvider([[providerDone()]])] }), /does not apply to the rule/);
  });
});
