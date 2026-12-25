import {
  createAgent,
  createMemorySessionStore,
  definePackage,
  type JsonObject,
  type ModelProvider,
  type ToolCapabilityKind,
} from "@arnilo/prism";
import { providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import type { AgentIdentity } from "../identity/index.js";
import governance, { type GovernanceConfig, type PolicyDecisionStore } from "../index.js";

export interface GovernedCall {
  readonly tool: string;
  readonly args: JsonObject;
  readonly effects?: readonly ToolCapabilityKind[];
}

export interface GovernedRun {
  /** The arguments of each call that ran, in order. */
  readonly executed: readonly JsonObject[];
  /** The message of each refused call, in order. */
  readonly refusals: readonly string[];
  readonly records: readonly JsonObject[];
  /** Package events and status notes, the two channels governance itself writes to besides the ledger. */
  readonly notices: readonly unknown[];
  /** Why the run failed, when it did. */
  readonly error?: string;
}

export function testIdentity(overrides: Partial<AgentIdentity> = {}): AgentIdentity {
  return {
    tenantId: "acme",
    userId: "u1",
    principal: { kind: "user", id: "u1" },
    scopes: ["base"],
    issuedAt: new Date().toISOString(),
    verified: true,
    ...overrides,
  };
}

/** One mock-provider turn per call, under `governance(config)` with a memory ledger. */
export async function runGoverned(
  config: GovernanceConfig,
  calls: readonly GovernedCall[],
  verified?: AgentIdentity,
): Promise<GovernedRun> {
  const store = createMemorySessionStore();
  const executed: JsonObject[] = [];
  const notices: unknown[] = [];
  let ledger: { store: PolicyDecisionStore } | undefined;
  let turn = 0;
  const provider: ModelProvider = {
    id: "mock",
    async *generate() {
      const call = calls[turn];
      turn += 1;
      yield call ? providerToolCall(toolCallContent(`c${turn}`, call.tool, call.args)) : providerTextDelta("done");
      yield providerDone();
    },
  };
  const effects = new Map(calls.map((call) => [call.tool, call.effects ?? ["execute" as const]]));
  const agent = await createAgent({
    id: "governed",
    model: { provider: "mock", model: "m" },
    slots: { store },
    packages: [
      definePackage({
        name: "@test/governed-host",
        version: "0.0.0",
        requires: { api: 2 },
        setup(prism) {
          prism.providers.register(provider);
          if (verified) prism.services.provide("identity.verifier", { verify: () => verified });
        },
      }),
      governance({ audit: { store: "memory" }, ...(verified ? { identity: { verifier: "service" as const } } : {}), ...config }),
      definePackage({
        name: "@test/governed-capture",
        version: "0.0.0",
        requires: { api: 2 },
        setup(prism) {
          ledger = prism.services.consume<{ store: PolicyDecisionStore }>("governance.audit");
          prism.hooks.on("package.event", (event) => {
            notices.push(event);
          });
        },
      }),
    ],
    tools: {
      add: [...effects].map(([name, toolEffects]) => ({
        name,
        effects: toolEffects,
        parameters: { type: "object" },
        execute: (args: JsonObject, context: { readonly toolCallId: string }) => {
          executed.push(args);
          return { toolCallId: context.toolCallId, name, value: { ok: true } };
        },
      })),
    },
  });
  try {
    const result = await (await agent.session({ id: "s", create: true })).run("go");
    const refusals: string[] = [];
    for (const entry of await store.list(result.sessionId)) {
      for (const part of entry.message?.content ?? []) {
        if (part.type === "tool_result" && part.error?.message) refusals.push(part.error.message);
      }
    }
    // A ledger the test broke on purpose has no records to read.
    const page = await ledger?.store.query({ tenantId: verified?.tenantId ?? "local", scope: "tenant" }).catch(() => undefined);
    notices.push(...agent.inspect().statusNotes);
    return {
      executed,
      refusals,
      records: (page?.items ?? []) as unknown as JsonObject[],
      notices,
      ...(result.error !== undefined ? { error: result.error.message } : {}),
    };
  } finally {
    await agent.dispose();
  }
}
