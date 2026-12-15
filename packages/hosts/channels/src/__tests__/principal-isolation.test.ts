import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  type Principal,
  providerDone,
  providerTextDelta,
  providerToolCall,
  type SessionStore,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { principalIsolationConformance } from "@arnilo/prism/testing";
import { createChannelRuntime, createMemoryCheckpointStore } from "../index.js";
import type { AgentIdentity } from "../identity.js";
import type { ChannelInboundEvent, ChannelReply } from "../types.js";

function identityFor(principal: Principal): AgentIdentity {
  return {
    tenantId: `tenant-${principal.id}`,
    userId: principal.id,
    principal,
    scopes: ["chat"],
    issuedAt: new Date(0).toISOString(),
    verified: true,
  };
}

describe("channels two-principal isolation conformance", () => {
  it("principal_isolation_channels", async () => {
    const innerStore = createMemorySessionStore();
    const seenSessionIds = new Set<string>();
    const store: SessionStore = {
      ...innerStore,
      async append(entry, options) {
        seenSessionIds.add(entry.sessionId);
        await innerStore.append(entry, options);
      },
      list: (sessionId) => innerStore.list(sessionId),
    };

    const executed: string[] = [];
    let callSeq = 0;

    const agent = await createAgent({
      id: "channels-principal-isolation",
      model: { provider: "mock", model: "mock" },
      slots: { store },
      hooks: askEveryTool("approval required"),
      packages: [
        providerPackage("test-pi-channels", [
          {
            id: "mock",
            async *generate(request) {
              const last = request.messages.at(-1);
              if (last?.role === "tool") {
                yield providerTextDelta("approved-channel");
                yield providerDone();
                return;
              }
              const text =
                last?.role === "user"
                  ? last.content
                      .filter((p): p is { readonly type: "text"; readonly text: string } => p.type === "text")
                      .map((p) => p.text)
                      .join(" ")
                  : "";
              if (text.startsWith("suspend:")) {
                yield providerToolCall(toolCallContent(`chan-call-${++callSeq}`, "publish_draft", { text }));
                yield providerDone();
                return;
              }
              yield providerTextDelta(`reply:${text}`);
              yield providerDone();
            },
          },
        ]),
      ],
      tools: {
        add: [
          {
            name: "publish_draft",
            parameters: { type: "object" },
            execute: (_args, context) => {
              executed.push(context.toolCallId);
              return { toolCallId: context.toolCallId, name: "publish_draft", value: "published" };
            },
          },
        ],
      },
    });

    const delivered: ChannelReply[] = [];
    const checkpoints = createMemoryCheckpointStore();
    const byActor: Record<string, Principal> = {
      alice: { kind: "user", id: "alice" },
      bob: { kind: "user", id: "bob" },
    };

    const runtime = createChannelRuntime(agent, {
      checkpoints,
      authorize: (input) => {
        const principal = byActor[input.externalActorId];
        if (!principal) return false;
        return { identity: identityFor(principal), grantRevision: "rev-1" };
      },
      deliver: (reply) => {
        delivered.push(reply);
        return { delivered: true };
      },
    });

    let eventSeq = 0;
    const tokenBySession = new Map<string, { readonly token: string; readonly chatId: string; readonly connectionId: string }>();

    const inbound = (principal: Principal, chatId: string, overrides: Partial<ChannelInboundEvent> = {}): ChannelInboundEvent => ({
      connectionId: `conn-${principal.id}`,
      externalConversationId: chatId,
      externalActorId: principal.id,
      eventId: `ev-${++eventSeq}`,
      text: "hello",
      ...overrides,
    });

    try {
      const result = await principalIsolationConformance(
        {
          surface: "channels",
          snapshot: (id) => store.list(id),
          skipReasons: {
            list: "channels wire exposes no session list operation",
            read: "channels wire exposes no session transcript read operation",
            search: "channels wire exposes no session search operation",
            fork: "channels wire exposes no session fork operation",
            delete: "channels wire exposes no session delete operation",
          },
          open: (principal) => ({
            async create({ marker }) {
              const beforeIds = new Set(seenSessionIds);
              const chatId = `chat-${principal.id}-main-${++eventSeq}`;
              const admission = await runtime.admit(inbound(principal, chatId, { text: `hello ${marker}` }));
              assert.equal(admission.status, "accepted");
              await runtime.drain();
              const newId = [...seenSessionIds].find((id) => !beforeIds.has(id));
              assert.ok(newId, "expected channels turn to create a backing session");
              return newId;
            },
            async createSuspended({ marker }) {
              const beforeIds = new Set(seenSessionIds);
              const beforeReplies = delivered.length;
              const chatId = `chat-${principal.id}-susp-${++eventSeq}`;
              const admission = await runtime.admit(inbound(principal, chatId, { text: `suspend:${marker}` }));
              assert.equal(admission.status, "accepted");
              await runtime.drain();
              const newId = [...seenSessionIds].find((id) => !beforeIds.has(id));
              assert.ok(newId, "expected suspended channels turn to create a backing session");
              const approvalReply = delivered.slice(beforeReplies).find((reply) => reply.controls && reply.controls.length > 0);
              const allowControl = approvalReply?.controls?.find((c) => c.label === "Allow once");
              const token = allowControl?.value.split(":")[2];
              assert.ok(token, "expected approval control token on suspended channel turn");
              tokenBySession.set(newId, { token, chatId, connectionId: `conn-${principal.id}` });
              return newId;
            },
            async resume(id) {
              const target = tokenBySession.get(id);
              const token = target?.token ?? `missing-token-${id}`;
              const connectionId = target?.connectionId ?? `conn-${principal.id}`;
              const chatId = target?.chatId ?? `chat-missing-${id}`;
              const admission = await runtime.admit({
                connectionId,
                externalConversationId: chatId,
                externalActorId: principal.id,
                eventId: `ev-${++eventSeq}`,
                text: "",
                approval: { token, outcome: "allow_once" },
              });
              if (admission.status !== "accepted") {
                throw Object.assign(new Error("approval rejected"), {
                  name: "ChannelApprovalRejected",
                  code: admission.status === "denied" ? admission.reason : admission.status,
                });
              }
              await runtime.drain();
              return admission.status;
            },
          }),
        },
        {
          principals: [
            { kind: "user", id: "alice" },
            { kind: "user", id: "bob" },
          ],
        },
      );

      assert.equal(result.ok, true, JSON.stringify(result.failures));
      assert.deepEqual(result.failures, []);
      assert.equal(executed.length, 2);
      assert.deepEqual([...new Set(result.skipped.map((c) => c.operation))].sort(), ["delete", "fork", "list", "read", "search"]);
    } finally {
      await runtime.stop();
      await agent.dispose();
    }
  });
});
