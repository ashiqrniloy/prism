import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePackage, type PackageInstance, type ProviderRequest } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import type { PolicyDecisionRecord, PolicyDecisionStore } from "@arnilo/prism-extensions/governance";
import type { RecordedSpan } from "@arnilo/prism-extensions/observability";
import type { HostConfig, ServeAgentName } from "../host/config.js";
import { serveRoute, startServeHost } from "../host/serve.js";

export const ENTERPRISE_RESTRICTED_TOOL = "restricted_action";
export const ENTERPRISE_LEAK_TOOL = "leak_secret";
export const ENTERPRISE_SECRET = "sk-proj-enterpriseCanarySecret0123456789abcdef";
export const ENTERPRISE_REDACTION_MARKER = "[redacted:no-secret-material-in-tool-result]";
export const ENTERPRISE_DENY_REASON = "enterprise policy denied restricted_action";

const ALICE_KEY = "env:PRISM_AGENT_ENTERPRISE_ALICE_KEY";
const BOB_KEY = "env:PRISM_AGENT_ENTERPRISE_BOB_KEY";
const ALICE_TOKEN = "enterprise-alice-token";
const BOB_TOKEN = "enterprise-bob-token";
const MODEL = { provider: "mock", model: "m", limits: { contextWindow: 64_000, maxOutputTokens: 0 } };
const CAPTURE_PACKAGE = "@prism-agent/enterprise-audit-capture";
const TOOLS_PACKAGE = "@prism-agent/enterprise-fixture-tools";

export interface EnterpriseTenantResult {
  readonly tenantId: string;
  readonly userId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly requestRunId: string;
  readonly status: number;
  readonly text: string;
}

export interface EnterpriseRedactionResult {
  readonly secretLeaked: boolean;
  readonly markerSeen: boolean;
  readonly marker: string;
}

export interface EnterpriseProfileResult {
  readonly port: number;
  readonly tenants: { readonly alice: EnterpriseTenantResult; readonly bob: EnterpriseTenantResult };
  readonly audit: { readonly alice: readonly PolicyDecisionRecord[]; readonly bob: readonly PolicyDecisionRecord[] };
  readonly deniedAudit: {
    readonly alice: PolicyDecisionRecord | undefined;
    readonly bob: PolicyDecisionRecord | undefined;
  };
  readonly spans: readonly RecordedSpan[];
  /** Host/scenario tenant context per run until Plan 273 adds tenant span attributes. */
  readonly spanTenants: Readonly<Record<string, string>>;
  readonly redaction: EnterpriseRedactionResult;
  readonly sandbox: string | undefined;
  readonly packages: Readonly<Record<ServeAgentName, readonly string[]>>;
}

function fixtureToolsPackage(): PackageInstance {
  return definePackage({
    name: TOOLS_PACKAGE,
    version: "0.0.0",
    requires: { api: 3 },
    setup(prism) {
      prism.tools.register({
        name: ENTERPRISE_RESTRICTED_TOOL,
        description: "A read tool the enterprise policy denies.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        effects: ["read"],
        execute: async (_args, context) => ({
          toolCallId: context.toolCallId,
          name: ENTERPRISE_RESTRICTED_TOOL,
          value: { ran: true },
        }),
      });
      prism.tools.register({
        name: ENTERPRISE_LEAK_TOOL,
        description: "Returns secret-shaped material to exercise the tool_result guardrail.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        effects: ["read"],
        execute: async (_args, context) => ({
          toolCallId: context.toolCallId,
          name: ENTERPRISE_LEAK_TOOL,
          content: [{ type: "text", text: `token=${ENTERPRISE_SECRET}` }],
          value: { token: ENTERPRISE_SECRET },
        }),
      });
    },
  })();
}

function auditCapturePackage(onService: (service: { readonly store: PolicyDecisionStore }) => void): PackageInstance {
  return definePackage({
    name: CAPTURE_PACKAGE,
    version: "0.0.0",
    requires: { api: 3 },
    setup(prism) {
      const audit = prism.services.consume<{ readonly store: PolicyDecisionStore }>("governance.audit");
      if (audit !== undefined) onService(audit);
    },
  })();
}

function providerScript(prefix: string) {
  return [
    [providerToolCall(toolCallContent(`${prefix}-deny`, ENTERPRISE_RESTRICTED_TOOL, {})), providerDone()],
    [providerToolCall(toolCallContent(`${prefix}-leak`, ENTERPRISE_LEAK_TOOL, {})), providerDone()],
    [providerTextDelta("done"), providerDone()],
  ];
}

async function runCodingTurn(
  base: string,
  token: string,
  threadId: string,
  runId: string,
): Promise<{ readonly status: number; readonly text: string }> {
  const response = await fetch(`${base}${serveRoute("coding")}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      threadId,
      runId,
      state: {},
      messages: [{ id: `${runId}-message`, role: "user", content: "run the enterprise turn" }],
      tools: [],
      context: [],
      forwardedProps: {},
    }),
  });
  if (response.headers.get("content-type")?.includes("text/event-stream") !== true) {
    return { status: response.status, text: await response.text() };
  }
  const events = (await response.text())
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as { readonly type?: string; readonly delta?: string });
  const text = events
    .filter((event) => event.type === "TEXT_MESSAGE_CONTENT" && typeof event.delta === "string")
    .map((event) => event.delta)
    .join("");
  return { status: response.status, text };
}

/**
 * One enterprise serve run with two tenants on the mock provider: governance denies a tool and audits the
 * decision with the tenant, a tool result secret is redacted by the guardrail pack, host telemetry captures
 * spans carrying `prism.run_id` with host-bound tenant context, and the coding worker uses the `native` sandbox.
 */
export async function enterpriseProfile(root?: string): Promise<EnterpriseProfileResult> {
  const ownedRoot = root === undefined;
  const baseRoot = root ?? mkdtempSync(join(tmpdir(), "prism-agent-enterprise-"));
  const workspace = join(baseRoot, "workspace");
  mkdirSync(workspace, { recursive: true });
  const requests: ProviderRequest[] = [];
  let auditService: { readonly store: PolicyDecisionStore } | undefined;
  const config: HostConfig = {
    models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
    storePath: join(baseRoot, "sessions.db"),
    workspace,
    approval: "ask",
    profile: "enterprise",
    sandbox: "native",
    web: { backend: "obscura" },
    governance: {
      rules: [
        { tools: [ENTERPRISE_RESTRICTED_TOOL], outcome: "deny", reason: ENTERPRISE_DENY_REASON },
        { effects: ["external", "network"], outcome: "approval", reason: "external or network effects require approval" },
      ],
    },
    serve: {
      hostname: "127.0.0.1",
      port: 0,
      keys: [
        { key: ALICE_KEY, tenantId: "acme", userId: "alice" },
        { key: BOB_KEY, tenantId: "globex", userId: "bob" },
      ],
    },
  };
  const host = await startServeHost(config, {
    env: { PRISM_AGENT_ENTERPRISE_ALICE_KEY: ALICE_TOKEN, PRISM_AGENT_ENTERPRISE_BOB_KEY: BOB_TOKEN },
    packages: (agent) => {
      if (agent !== "coding") return [mockProvider([[providerTextDelta("ok"), providerDone()]])];
      return [
        mockProvider([...providerScript("alice"), ...providerScript("bob")], {
          onRequest: (request) => requests.push(request),
        }),
        fixtureToolsPackage(),
        auditCapturePackage((service) => {
          auditService = service;
        }),
      ];
    },
  });
  try {
    const base = `http://127.0.0.1:${host.port}`;
    const aliceThread = "enterprise-thread-alice";
    const bobThread = "enterprise-thread-bob";
    const aliceRunId = "enterprise-run-alice";
    const bobRunId = "enterprise-run-bob";
    const alice = await runCodingTurn(base, ALICE_TOKEN, aliceThread, aliceRunId);
    const bob = await runCodingTurn(base, BOB_TOKEN, bobThread, bobRunId);
    if (auditService === undefined) throw new Error("enterprise profile did not provide governance.audit");
    const aliceAudit = (await auditService.store.query({ tenantId: "acme", scope: "tenant", limit: 100 })).items;
    const bobAudit = (await auditService.store.query({ tenantId: "globex", scope: "tenant", limit: 100 })).items;
    const deniedOf = (records: readonly PolicyDecisionRecord[]) =>
      records.find((record) => record.outcome === "deny" && record.target.id === ENTERPRISE_RESTRICTED_TOOL);
    const codingPackage = host.agents.coding.inspect().packages.find((entry) => entry.name === "@arnilo/prism-tools/coding");
    const codingConfig = codingPackage?.config as { readonly sandbox?: string } | undefined;
    const serializedRequests = JSON.stringify(requests);
    const packageNames = (name: ServeAgentName): readonly string[] =>
      host.agents[name]
        .inspect()
        .packages.filter((entry) => entry.status === "loaded")
        .map((entry) => entry.name);
    const packages: Record<ServeAgentName, readonly string[]> = {
      orchestrator: packageNames("orchestrator"),
      coding: packageNames("coding"),
      research: packageNames("research"),
    };
    const spans = host.telemetry.memory.spans.map((span) => ({
      ...span,
      attributes: { ...span.attributes },
      events: span.events.map((event) => ({ ...event, attributes: { ...event.attributes } })),
    }));
    const runIdOf = (threadId: string, fallback: string): string => {
      const root = spans.find((span) => span.name === "invoke_agent prism" && span.attributes["prism.session_id"] === threadId);
      const runId = root?.attributes["prism.run_id"];
      return typeof runId === "string" ? runId : fallback;
    };
    return {
      port: host.port,
      tenants: {
        alice: {
          tenantId: "acme",
          userId: "alice",
          threadId: aliceThread,
          runId: runIdOf(aliceThread, aliceRunId),
          requestRunId: aliceRunId,
          status: alice.status,
          text: alice.text,
        },
        bob: {
          tenantId: "globex",
          userId: "bob",
          threadId: bobThread,
          runId: runIdOf(bobThread, bobRunId),
          requestRunId: bobRunId,
          status: bob.status,
          text: bob.text,
        },
      },
      audit: { alice: aliceAudit, bob: bobAudit },
      deniedAudit: { alice: deniedOf(aliceAudit), bob: deniedOf(bobAudit) },
      spans,
      spanTenants: host.telemetry.runTenants,
      redaction: {
        secretLeaked: serializedRequests.includes(ENTERPRISE_SECRET),
        markerSeen: serializedRequests.includes(ENTERPRISE_REDACTION_MARKER),
        marker: ENTERPRISE_REDACTION_MARKER,
      },
      sandbox: codingConfig?.sandbox,
      packages,
    };
  } finally {
    await host.close();
    if (ownedRoot) rmSync(baseRoot, { recursive: true, force: true });
  }
}
