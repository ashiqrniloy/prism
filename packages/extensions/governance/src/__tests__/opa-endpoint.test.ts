import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type CredentialResolver,
  createAgent,
  createMemorySessionStore,
  definePackage,
  type JsonObject,
  type ModelProvider,
  type ToolDefinition,
} from "@arnilo/prism";
import { providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import governance, { type GovernanceConfig, type PolicyDecisionStore } from "../index.js";
import { withOpaStub } from "./opa-stub.js";

/** Plan 259 Task 2: package-config OPA on a host-named private endpoint, a named SSRF deny, rotating headers. */

const CANARY = "sk-live-opa-header-canary";

function scriptedProvider(calls: number): ModelProvider {
  let turn = 0;
  return {
    id: "mock",
    async *generate() {
      turn += 1;
      if (turn <= calls) yield providerToolCall(toolCallContent(`c${turn}`, "write_file", { path: `${turn}.txt` } as JsonObject));
      else yield providerTextDelta("done");
      yield providerDone();
    },
  };
}

function writeTool(executed: string[]): ToolDefinition {
  return {
    name: "write_file",
    effects: ["write"],
    parameters: { type: "object" },
    execute: (args, ctx) => {
      executed.push("write_file");
      return { toolCallId: ctx.toolCallId, name: "write_file", value: { args } };
    },
  };
}

interface Harness {
  readonly executed: string[];
  readonly refusals: string[];
  readonly records: () => Promise<readonly JsonObject[]>;
  readonly events: unknown[];
}

async function runWith(
  config: GovernanceConfig,
  options: { calls?: number; credentials?: CredentialResolver["resolve"] } = {},
): Promise<Harness> {
  const store = createMemorySessionStore();
  const executed: string[] = [];
  const events: unknown[] = [];
  let audit: { store: PolicyDecisionStore } | undefined;
  const agent = await createAgent({
    id: "opa-endpoint",
    model: { provider: "mock", model: "m" },
    slots: { store, ...(options.credentials ? { credentials: { resolve: options.credentials } } : {}) },
    packages: [
      definePackage({
        name: "@test/opa-endpoint-provider",
        version: "0.0.0",
        requires: { api: 3 },
        setup(prism) {
          prism.providers.register(scriptedProvider(options.calls ?? 1));
        },
      }),
      governance(config),
      definePackage({
        name: "@test/opa-endpoint-capture",
        version: "0.0.0",
        requires: { api: 3 },
        setup(prism) {
          audit = prism.services.consume<{ store: PolicyDecisionStore }>("governance.audit");
          const record = (event: unknown): void => {
            events.push(event);
          };
          for (const hook of ["package.event", "tool.completed", "run.completed", "run.failed"] as const) prism.hooks.on(hook, record);
        },
      }),
    ],
    tools: { add: [writeTool(executed)] },
  });
  const result = await (await agent.session({ id: "s", create: true })).run("go");
  const refusals: string[] = [];
  for (const entry of await store.list(result.sessionId)) {
    for (const part of entry.message?.content ?? []) {
      if (part.type === "tool_result" && part.error?.message) refusals.push(part.error.message);
    }
  }
  await agent.dispose();
  return {
    executed,
    refusals,
    events,
    records: async () => ((await audit?.store.query({ tenantId: "local", userId: "s" }))?.items ?? []) as unknown as JsonObject[],
  };
}

describe("governance OPA endpoint (plan 259 Task 2)", () => {
  it("opa_loopback_without_allow_list_is_a_named_deny", async () => {
    await withOpaStub(async (stub) => {
      const run = await runWith({ opa: { url: stub.url } });
      assert.deepEqual(run.executed, []);
      assert.match(run.refusals[0] ?? "", /ERR_PRISM_OPA_SSRF_DENIED: OPA endpoint host is not allowed/);
      assert.equal(stub.requests.length, 0);
    });
  });

  it("opa_loopback_with_allowed_hostname_evaluates", async () => {
    await withOpaStub(async (stub) => {
      const run = await runWith({ opa: { url: stub.url, ssrf: { allowedHostnames: ["127.0.0.1"] } } });
      assert.deepEqual(run.executed, ["write_file"]);
      assert.equal(stub.requests.length, 1);
    });
  });

  it("opa_ssrf_deny_writes_a_ledger_record", async () => {
    await withOpaStub(async (stub) => {
      const run = await runWith({ opa: { url: stub.url }, audit: { store: "memory" } });
      const records = await run.records();
      assert.equal(records.length, 1, "the SSRF deny is recorded");
      assert.equal(records[0]?.outcome, "deny");
      assert.match(String(records[0]?.reason), /ERR_PRISM_OPA_SSRF_DENIED/);
    });
  });

  it("opa_headers_resolve_per_evaluation", async () => {
    await withOpaStub(async (stub) => {
      let n = 0;
      const run = await runWith(
        {
          opa: {
            url: stub.url,
            ssrf: { allowedHostnames: ["127.0.0.1"] },
            headers: { authorization: { ref: "env:OPA_TOKEN", prefix: "Bearer " } },
          },
        },
        {
          calls: 2,
          credentials: (ref) => (ref === "env:OPA_TOKEN" ? { type: "api_key", value: `token-${++n}` } : undefined),
        },
      );
      assert.deepEqual(run.executed, ["write_file", "write_file"]);
      assert.deepEqual(stub.requests, ["Bearer token-1", "Bearer token-2"], "a rotated credential is sent on the next call");
    });
  });

  it("opa_unresolvable_header_ref_denies_without_value", async () => {
    await withOpaStub(async (stub) => {
      const run = await runWith(
        {
          opa: {
            url: stub.url,
            ssrf: { allowedHostnames: ["127.0.0.1"] },
            headers: { "x-tenant": { ref: "env:OPA_TENANT" }, authorization: { ref: "env:OPA_TOKEN", prefix: "Bearer " } },
          },
          audit: { store: "memory" },
        },
        { credentials: (ref) => (ref === "env:OPA_TENANT" ? { type: "api_key", value: CANARY } : undefined) },
      );
      assert.deepEqual(run.executed, []);
      assert.equal(stub.requests.length, 0);
      assert.match(
        run.refusals[0] ?? "",
        /ERR_PRISM_OPA_CREDENTIAL_UNAVAILABLE: OPA credential unavailable: OPA header authorization ref env:OPA_TOKEN is unavailable/,
      );
      const records = await run.records();
      assert.equal(records.length, 1);
      assert.match(String(records[0]?.reason), /ERR_PRISM_OPA_CREDENTIAL_UNAVAILABLE/);
      for (const text of [JSON.stringify(run.refusals), JSON.stringify(records), JSON.stringify(run.events)]) {
        assert.equal(text.includes(CANARY), false, "a resolved header value never leaves the request");
      }
    });
  });

  it("opa_ssrf_metadata_hostname_fails_the_load", async () => {
    await assert.rejects(
      async () =>
        runWith({
          opa: { url: "https://metadata.google.internal", ssrf: { allowedHostnames: ["opa.internal", "Metadata.Google.Internal."] } },
        }),
      (error: unknown) =>
        error instanceof Error &&
        /config_invalid|metadata endpoint/.test(`${(error as { code?: string }).code} ${error.message}`) &&
        /\/opa\/ssrf\/allowedHostnames\/1/.test(JSON.stringify(error) + error.message),
    );
  });

  it("opa_ssrf_allow_list_is_bounded", async () => {
    const hosts = Array.from({ length: 33 }, (_, i) => `opa-${i}.internal`);
    await assert.rejects(
      async () => runWith({ opa: { url: "https://opa-0.internal", ssrf: { allowedHostnames: hosts } } }),
      /config|invalid/i,
    );
  });

  it("opa_cache_hit_is_audited (package config, plan 259 Task 4)", async () => {
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    await withOpaStub(
      async (stub) => {
        let resolves = 0;
        const run = await runWith(
          {
            opa: {
              url: stub.url,
              ssrf: { allowedHostnames: ["127.0.0.1"] },
              headers: { authorization: { ref: "env:OPA_TOKEN", prefix: "Bearer " } },
              cacheMaxEntries: 8,
            },
            audit: { store: "memory" },
          },
          { calls: 2, credentials: () => ({ type: "api_key", value: `token-${++resolves}` }) },
        );
        assert.deepEqual(run.executed, ["write_file", "write_file"]);
        assert.equal(stub.requests.length, 1, "the second call is a cache hit");
        assert.equal(resolves, 1, "a hit resolves no credential");
        const records = await run.records();
        assert.equal(records.length, 2, "the hit is still recorded");
        const hits = records.filter((record) => (record.evidenceRefs as string[]).includes("opa_cache:hit"));
        assert.equal(hits.length, 1);
        const [hit] = hits;
        assert.ok(hit);
        assert.ok((hit.evidenceRefs as string[]).some((ref) => ref.startsWith("tool_call:")));
      },
      { outcome: "allow", expiresAt },
    );
  });

  it("opa cache fields are validated at load", async () => {
    await assert.rejects(async () => runWith({ opa: { url: "https://opa.internal", cacheMaxEntries: -1 } }), /config|invalid/i);
  });
});
