import { it } from "bun:test";
import assert from "node:assert/strict";
import {
  createAgent,
  createMemorySessionStore,
  definePackage,
  type ModelProvider,
  providerDone,
  providerTextDelta,
  providerToolCall,
  type SessionContext,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import delegate, { type DelegateService } from "../index.js";

for (const scenario of ["through_service_delivers_answer", "isolated", "directly_keeps_old_behavior", "refused"]) {
  it(scenario === "isolated" ? "async_isolated_child_resume_settles_branch" : `async_child_resumed_${scenario}`, async () => {
    let service: DelegateService | undefined;
    let session: SessionContext | undefined;
    let delegationId = "";
    const effects: string[] = [];
    const provider: ModelProvider = {
      id: "mock",
      async *generate(request) {
        const last = request.messages.at(-1);
        const text = JSON.stringify(last?.content);
        if (request.tools?.some((tool) => tool.name === "delegate")) {
          if (!delegationId && last?.role === "user") {
            yield providerToolCall(toolCallContent("start", "delegate", { child: "worker", input: "edit", mode: "async" }));
          } else if (!delegationId || last?.role === "user") {
            delegationId ||= /dlg_\w+/.exec(text)?.[0] ?? "missing";
            yield providerToolCall(toolCallContent(`wait-${request.messages.length}`, "delegate_wait", { delegationId }));
          } else yield providerTextDelta(text);
        } else if (last?.role === "user") {
          yield providerTextDelta("Let me edit.");
          yield providerToolCall(toolCallContent("edit", "edit", {}));
        } else if (scenario === "refused") {
          yield providerDone(undefined, "refusal");
          return;
        } else yield providerTextDelta("child answer");
        yield providerDone();
      },
    };
    const host = definePackage({
      name: "test-host",
      version: "0.0.1",
      requires: { api: 2 },
      capabilities: ["session-state"],
      setup(prism) {
        service = prism.services.require<DelegateService>("delegate");
        prism.commands.register({
          name: "capture",
          description: "test",
          run: (_, ctx) => {
            session = ctx.session;
          },
        });
        prism.hooks.on("tool.call", ({ name }) => (name === "edit" ? { ask: "approve" } : "allow"));
        prism.tools.register({
          name: "edit",
          description: "edit",
          execute: (_, ctx) => {
            effects.push("edit");
            return { name: "edit", toolCallId: ctx.toolCallId, content: [] };
          },
        });
        prism.services.provide("workspace", {
          worktree: {
            create: async () => ({
              path: "/child",
              branch: "work",
              parentBranch: "main",
              async dispose() {
                effects.push("dispose");
              },
            }),
          },
          async merge(path: string, options: { into: string }) {
            effects.push(`merge ${path} into ${options.into}`);
            return { status: "merged", commit: "abcd1234" };
          },
        });
      },
    });
    const agent = await createAgent({
      id: "async-parent",
      model: { provider: "mock", model: "m" },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackage("mock-provider", [provider]),
        delegate({
          announceAsync: false,
          children: {
            worker: {
              inherit: ["test-host"],
              ...(scenario === "isolated" && { isolation: "worktree" as const }),
            },
          },
        }),
        host,
      ],
    });
    try {
      const parent = await agent.session();
      const first = await parent.run("start");
      assert.match(first.text, /worker: suspended/);
      assert.deepEqual(effects, []);
      await agent.commands.run("capture", {}, { session: parent });
      assert.ok(session && service);
      const owner = session;
      const pending = await service.wait(delegationId, owner);
      const childSessionId = pending.sessionId;
      const approvalId = pending.pending?.[0]?.approvalId;
      assert.ok(childSessionId && approvalId);
      const decisions = [{ approvalId, outcome: "allow_once" as const }];
      if (scenario === "directly_keeps_old_behavior") {
        const child = await agent.session({ id: childSessionId });
        for await (const _event of child.resume(decisions)) {
          /* drain */
        }
        assert.match(JSON.stringify(await child.messages()), /child answer/);
        assert.match((await parent.run("wait")).text, /worker: suspended/);
        return;
      }
      await agent.commands.run("capture", {}, { session: await agent.session() });
      await assert.rejects(service.resume({ childSessionId, decisions, session }), /Unknown suspended child/);
      const resumed = service.resume({ childSessionId, decisions, session: owner });
      await assert.rejects(service.resume({ childSessionId, decisions, session: owner }), /already resuming/);
      const outcome = await resumed;
      assert.equal(outcome.status, "completed", outcome.error);
      assert.equal(outcome.delegationId, delegationId);
      const answer = await parent.run("wait");
      if (scenario === "refused") assert.doesNotMatch(answer.text, /Let me edit/);
      else assert.match(answer.text, /child answer/);
      if (scenario === "isolated") {
        assert.match(answer.text, /merged abcd123/);
        assert.deepEqual(effects, ["edit", "merge /child into main", "dispose"]);
      }
      await assert.rejects(service.wait(delegationId, owner), /Unknown delegation/);
      await assert.rejects(service.resume({ childSessionId, decisions, session: owner }), /Unknown suspended child/);
    } finally {
      await agent.dispose();
    }
  });
}
