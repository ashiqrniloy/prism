// Shared by the approval-card and designated-approver tests (plan 270 Task 5).
import {
  type AgentConfig,
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  type JsonObject,
  providerDone,
  providerTextDelta,
  providerToolCall,
  type SessionStore,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { createChannelRuntime, createMemoryCheckpointStore } from "../index.js";
import type { ChannelAuthorization, ChannelAuthorizeInput, ChannelInboundEvent, ChannelReply, ChannelRuntimeOptions } from "../types.js";

export interface ToolRun {
  readonly args: JsonObject;
  readonly principal: string | undefined;
}

/** The first message makes one gated `shell` call per entry of `calls`; after the results it answers `done`. */
export async function approvalAgent(
  calls: readonly JsonObject[],
  config: { readonly store?: SessionStore; readonly ceilings?: AgentConfig["ceilings"]; readonly hooks?: AgentConfig["hooks"] } = {},
) {
  const runs: ToolRun[] = [];
  const agent = await createAgent({
    id: "approval-agent",
    hooks: config.hooks ?? askEveryTool(),
    model: { provider: "mock", model: "demo" },
    slots: { store: config.store ?? createMemorySessionStore() },
    ...(config.ceilings === undefined ? {} : { ceilings: config.ceilings }),
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate(request) {
            if (request.messages.at(-1)?.role === "user") {
              for (const [index, args] of calls.entries()) yield providerToolCall(toolCallContent(`call-${index}`, "shell", args));
            } else yield providerTextDelta("done");
            yield providerDone();
          },
        },
      ]),
    ],
    tools: {
      add: [
        {
          name: "shell",
          parameters: { type: "object" },
          execute: (args, context) => {
            runs.push({ args: args as JsonObject, principal: context.principal?.id });
            return { toolCallId: context.toolCallId, name: "shell", value: "ok" };
          },
        },
      ],
    },
  });
  return { agent, runs };
}

export function grant(userId: string, tenantId = "acme", grantRevision = "1"): ChannelAuthorization {
  return {
    identity: {
      tenantId,
      userId,
      principal: { kind: "user", id: userId },
      scopes: ["chat"],
      issuedAt: new Date(0).toISOString(),
      verified: true,
    },
    grantRevision,
  };
}

export function runtimeFor(agent: Awaited<ReturnType<typeof approvalAgent>>["agent"], options: Partial<ChannelRuntimeOptions> = {}) {
  const replies: ChannelReply[] = [];
  const checkpoints = options.checkpoints ?? createMemoryCheckpointStore();
  const runtime = createChannelRuntime(agent, {
    authorize: (input: ChannelAuthorizeInput) => grant(input.externalActorId),
    deliver: (reply) => {
      replies.push(reply);
      return { delivered: true };
    },
    ...options,
    checkpoints,
  });
  const admit = async (event: ChannelInboundEvent) => {
    const admission = await runtime.admit(event);
    await runtime.drain();
    return admission;
  };
  return { runtime, replies, checkpoints, admit };
}

let events = 0;
export function message(actor: string, text: string, extra: Partial<ChannelInboundEvent> = {}): ChannelInboundEvent {
  events += 1;
  return { connectionId: "c1", externalConversationId: "room", externalActorId: actor, eventId: `e${events}`, text, ...extra };
}

/** A click on a card's button, where the card is unless `extra` says otherwise. */
export function click(
  card: ChannelReply | undefined,
  actor: string,
  label: "Allow once" | "Check again" | "Deny",
  extra: Partial<ChannelInboundEvent> = {},
) {
  const value = card?.controls?.find((control) => control.label === label)?.value;
  if (card === undefined || value === undefined) throw new Error(`the card has no ${label} control`);
  return message(actor, "", {
    externalConversationId: card.externalConversationId,
    ...(card.threadId === undefined ? {} : { threadId: card.threadId }),
    approval: { token: value.slice(4), outcome: label === "Deny" ? "reject_once" : "allow_once" },
    ...extra,
  });
}

export const labels = (reply: ChannelReply | undefined): readonly string[] => (reply?.controls ?? []).map((control) => control.label);
