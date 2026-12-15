import assert from "node:assert/strict";
import { it } from "bun:test";
import {
  AgentDelegationSuspendedError,
  createAgent,
  createMemoryToolEffectStore,
  createToolRegistry,
  type CredentialContext,
  definePackage,
  dispatchToolCall,
  type PackageAPI,
  type ToolDefinition,
  type ToolExecutionContext,
} from "../index.js";
import { providerDone, providerTextDelta, toolCallContent } from "../testing/index.js";

const principal = { kind: "user", id: "tool-user" };
const packageOnly = { package: "credential-tool" };
const ref = "keyring:tool";
const call = toolCallContent("call", "credential_tool", {});

async function setup(tool: Omit<ToolDefinition, "name">, use: (credentials: PackageAPI["credentials"]) => void) {
  const seen: CredentialContext[] = [];
  const definition = { ...tool, name: call.name };
  let turn = 0;
  const agent = await createAgent({
    model: { provider: "test", model: "test" },
    effectStore: createMemoryToolEffectStore(),
    slots: {
      credentials: {
        resolve: (_ref, context) => {
          seen.push(context);
          return undefined;
        },
        store: (_ref, _secret, context) => void seen.push(context),
        delete: (_ref, context) => void seen.push(context),
      },
    },
    packages: [
      definePackage({
        name: packageOnly.package,
        version: "1.0.0",
        requires: { api: 3 },
        capabilities: ["credentials", "credentials:write"],
        setup(prism) {
          use(prism.credentials);
          prism.tools.register(definition);
          prism.providers.register({
            id: "test",
            async *generate() {
              if (turn++ === 0) yield { type: "tool_call", call };
              else yield providerTextDelta("done");
              yield providerDone();
            },
          });
        },
      }),
    ],
  });
  return { agent, seen, definition };
}

it("resolve, store and delete recognize only the live final tool context, including a keyed effect", async () => {
  let credentials!: PackageAPI["credentials"];
  let kept!: ToolExecutionContext;
  const { agent, seen } = await setup(
    {
      effect: { kind: "external_mutation", idempotency: "required" },
      async execute(_args, context) {
        kept = context;
        await credentials.resolve(ref, context);
        await credentials.store!(ref, { type: "api_key", value: "fixture" }, context);
        await credentials.delete!(ref, context);
        await credentials.resolve(ref, { ...context });
        await credentials.resolve(ref, { sessionId: "forged", runId: "forged", toolCallId: "forged", principal });
        return { toolCallId: context.toolCallId, name: call.name };
      },
    },
    (api) => (credentials = api),
  );
  try {
    const session = await agent.session({ ownership: { tenantId: "test", userId: principal.id } });
    assert.equal((await session.run("go", { principal })).status, "completed");
    assert.ok(kept.idempotencyKey);
    assert.ok(kept.signal instanceof AbortSignal);
    await credentials.resolve(ref, kept);
    const live = { ...packageOnly, sessionId: session.id, principal, signal: kept.signal };
    assert.deepEqual(seen, [live, live, live, packageOnly, packageOnly, packageOnly]);
  } finally {
    await agent.dispose();
  }
});

it("standalone dispatch leaves caller-supplied identity package-only", async () => {
  let credentials!: PackageAPI["credentials"];
  const { agent, seen, definition } = await setup(
    {
      async execute(_args, context) {
        await credentials.resolve(ref, context);
        return { toolCallId: context.toolCallId, name: call.name };
      },
    },
    (api) => (credentials = api),
  );
  try {
    const result = await dispatchToolCall({
      call,
      registry: createToolRegistry([definition]),
      context: { sessionId: "forged", runId: "forged", toolCallId: "forged", principal },
    });
    assert.equal(result.error, undefined);
    assert.deepEqual(seen, [packageOnly]);
  } finally {
    await agent.dispose();
  }
});

for (const interrupt of ["timeout", "abort"] as const) {
  it(`revokes the tool context on ${interrupt} even if the tool is still running`, async () => {
    let credentials!: PackageAPI["credentials"];
    let kept!: ToolExecutionContext;
    const abort = new AbortController();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { agent, seen } = await setup(
      {
        ...(interrupt === "timeout" ? { timeoutMs: 10 } : {}),
        async execute(_args, context) {
          kept = context;
          await credentials.resolve(ref, context);
          if (interrupt === "abort") abort.abort();
          await held;
          return { toolCallId: call.id, name: call.name };
        },
      },
      (api) => (credentials = api),
    );
    try {
      const session = await agent.session();
      await session.run("go", { principal, signal: abort.signal });
      assert.ok(kept.signal?.aborted);
      await credentials.resolve(ref, kept);
      assert.deepEqual(seen, [{ ...packageOnly, sessionId: session.id, principal, signal: kept.signal }, packageOnly]);
    } finally {
      release();
      await agent.dispose();
    }
  });
}

it("nested resume binds its fresh context and does not reactivate the suspended execute context", async () => {
  let credentials!: PackageAPI["credentials"];
  let executed!: ToolExecutionContext;
  let resumed!: ToolExecutionContext;
  const { agent, seen } = await setup(
    {
      execute(_args, context) {
        executed = context;
        throw new AgentDelegationSuspendedError({ runId: "child" }, [
          { approvalId: "approval", kind: "tool_approval", toolCallId: "child-call", reason: "test", scope: {} },
        ]);
      },
      async resumeNested(_nested, _decisions, context) {
        resumed = context;
        await credentials.resolve(ref, executed);
        await credentials.resolve(ref, context);
        return { status: "completed", value: "done" };
      },
    },
    (api) => (credentials = api),
  );
  try {
    const session = await agent.session();
    const run = await session.run("go", { principal });
    assert.equal(run.status, "suspended");
    const decisions = run.pending!.map(({ approvalId }) => ({ approvalId, outcome: "allow_once" as const }));
    for await (const _event of session.resume(decisions, { principal })) {
      // Drain the resumed run.
    }
    await credentials.resolve(ref, resumed);
    assert.ok(resumed.signal instanceof AbortSignal);
    assert.deepEqual(seen, [packageOnly, { ...packageOnly, sessionId: session.id, principal, signal: resumed.signal }, packageOnly]);
  } finally {
    await agent.dispose();
  }
});
