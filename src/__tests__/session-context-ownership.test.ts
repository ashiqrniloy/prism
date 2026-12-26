import assert from "node:assert/strict";
import { it } from "bun:test";
import {
  type OwnershipScope,
  type SessionContext,
  createAgent,
  createMemorySessionStore,
  definePackage,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";

async function harness(ownership?: OwnershipScope, spawnChild = false) {
  const opened = new Map<string, SessionContext>();
  const hookScopes: (OwnershipScope | undefined)[] = [];
  const toolScopes: (OwnershipScope | undefined)[] = [];
  let childId: string | undefined;
  let turn = 0;
  const agent = await createAgent({
    ownership,
    model: { provider: "mock", model: "demo" },
    slots: { store: createMemorySessionStore() },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate() {
            if (turn++ === 0) yield { type: "tool_call", call: toolCallContent("call-1", "probe", {}) };
            else yield providerTextDelta("done");
            yield providerDone();
          },
        },
      ]),
      definePackage({
        name: "scope-probe",
        version: "1.0.0",
        requires: { api: 3 },
        capabilities: ["sessions"],
        setup(prism) {
          prism.hooks.on("session.opened", (event, context) => {
            if (context.session) opened.set(event.sessionId, context.session);
          });
          prism.hooks.on("run.started", (_event, context) => {
            hookScopes.push(context.session?.ownership);
          });
          prism.commands.register({
            name: "scope",
            description: "Read session ownership",
            run: (_args, context) => context.session?.ownership,
          });
          prism.tools.register({
            name: "probe",
            parameters: { type: "object" },
            async execute(_args, context) {
              toolScopes.push(context.session?.ownership);
              if (spawnChild) {
                const child = await prism.sessions.open({
                  parent: { sessionId: context.sessionId },
                  ownership: { userId: "child" },
                });
                childId = child.id;
                assert.equal((await child.run("child")).status, "completed");
              }
              return { name: "probe", toolCallId: context.toolCallId, value: null };
            },
          });
        },
      }),
    ],
  });
  return { agent, opened, hookScopes, toolScopes, childId: () => childId };
}

it("tool_and_hook_contexts_carry_session_ownership", async () => {
  const { agent, opened, hookScopes, toolScopes } = await harness({ tenantId: "tenant" });
  try {
    const session = await agent.session({ ownership: { accountId: "account" } });
    const base = opened.get(session.id)?.ownership;
    assert.deepEqual(base, { tenantId: "tenant", accountId: "account" });
    assert.strictEqual(await agent.commands.run("scope", {}, { session }), base);
    assert.equal((await session.run("probe")).status, "completed");
    assert.equal(hookScopes.length, 1);
    assert.equal(toolScopes.length, 1);
    assert.strictEqual(hookScopes[0], base);
    assert.strictEqual(toolScopes[0], base);
  } finally {
    await agent.dispose();
  }
});

it("run_scope_narrows_session_ownership", async () => {
  const { agent, opened, hookScopes, toolScopes } = await harness({ tenantId: "tenant" });
  try {
    // Start with a branch whose entries satisfy the narrower run's ownership check.
    const original = await agent.session({ ownership: { userId: "user" }, actor: { kind: "prism", agent: "seed" } });
    await original.close();
    const session = await agent.session({ id: original.id });
    const view = opened.get(session.id);
    assert.deepEqual(view?.ownership, { tenantId: "tenant" });
    const ownership = { userId: "user" };
    assert.equal((await session.run("probe", { ownership })).status, "completed");
    assert.deepEqual(hookScopes, [{ tenantId: "tenant", userId: "user" }]);
    assert.equal(toolScopes.length, 1);
    assert.strictEqual(toolScopes[0], hookScopes[0]);
    assert.ok(Object.isFrozen(toolScopes[0]));
    assert.ok(!Object.isFrozen(ownership));
    assert.deepEqual(view?.ownership, { tenantId: "tenant" });
  } finally {
    await agent.dispose();
  }
});

it("delegate_child_carries_its_own_scope", async () => {
  const { agent, opened, hookScopes, toolScopes, childId } = await harness({ tenantId: "tenant" }, true);
  try {
    const parent = await agent.session();
    assert.equal((await parent.run("probe")).status, "completed");
    const id = childId();
    assert.ok(id);
    const child = opened.get(id);
    assert.equal(child?.parentSessionId, parent.id);
    assert.deepEqual(child?.ownership, { tenantId: "tenant", userId: "child" });
    assert.deepEqual(hookScopes, [{ tenantId: "tenant" }, child.ownership]);
    assert.strictEqual(hookScopes[1], child.ownership);
    assert.deepEqual(toolScopes, [{ tenantId: "tenant" }]);
  } finally {
    await agent.dispose();
  }
});

it("unscoped_agent_has_no_ownership", async () => {
  const { agent, opened, hookScopes, toolScopes } = await harness();
  try {
    const session = await agent.session();
    assert.ok(opened.has(session.id));
    assert.equal(opened.get(session.id)?.ownership, undefined);
    assert.equal((await session.run("probe")).status, "completed");
    assert.deepEqual(hookScopes, [undefined]);
    assert.deepEqual(toolScopes, [undefined]);
  } finally {
    await agent.dispose();
  }
});

it("ownership_is_frozen", async () => {
  const { agent, opened } = await harness();
  try {
    const ownership = { tenantId: "tenant", hostOnly: "private" };
    const session = await agent.session({ ownership });
    const effective = opened.get(session.id)?.ownership;
    assert.ok(effective && Object.isFrozen(effective));
    assert.equal(Reflect.set(effective, "tenantId", "other"), false);
    ownership.tenantId = "changed by host";
    assert.deepEqual(effective, { tenantId: "tenant" });
  } finally {
    await agent.dispose();
  }
});
