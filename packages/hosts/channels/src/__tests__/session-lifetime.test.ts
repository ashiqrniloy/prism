// Plan 263 Task 8: resumes hold a `maxActiveSessions` slot, per-turn sessions are closed, and a Slack
// file share gets a reply.
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type Agent,
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  type ModelProvider,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import type { AgentIdentity } from "../identity.js";
import { createChannelRuntime } from "../index.js";
import { createMemoryCheckpointStore } from "../memory-stores.js";
import { UNSUPPORTED_MEDIA_NOTICE } from "../runtime-types.js";
import { parseSlackEventCallback } from "../slack.js";
import type { ChannelInboundEvent, ChannelReply, ChannelRuntimeOptions } from "../types.js";

function identity(): AgentIdentity {
  return {
    tenantId: "tenant-1",
    userId: "user-1",
    principal: { kind: "user", id: "user-1" },
    scopes: ["chat"],
    issuedAt: new Date(0).toISOString(),
    verified: true,
  };
}

function message(externalActorId: string, eventId: string, text: string): ChannelInboundEvent {
  return { connectionId: "tg-1", externalConversationId: "chat-1", externalActorId, eventId, text };
}

interface Gate {
  open: () => void;
  readonly wait: Promise<void>;
}

function gate(): Gate {
  let open = (): void => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

/** "tool …" asks for an approved tool; every other model call waits for `hold` (when set) and answers. */
function provider(stats: { inFlight: number; peak: number; calls: number }, hold?: Gate): ModelProvider {
  return {
    id: "mock",
    async *generate(request) {
      stats.calls += 1;
      const last = request.messages.at(-1);
      const text = last?.role === "user" ? JSON.stringify(last.content) : "";
      if (text.includes("tool")) {
        yield providerToolCall(toolCallContent(`call-${stats.calls}`, "write", {}));
        yield providerDone();
        return;
      }
      stats.inFlight += 1;
      stats.peak = Math.max(stats.peak, stats.inFlight);
      try {
        await hold?.wait;
        yield providerTextDelta("answer");
        yield providerDone();
      } finally {
        stats.inFlight -= 1;
      }
    },
  };
}

async function agent(model: ModelProvider): Promise<Agent> {
  return await createAgent({
    hooks: askEveryTool(),
    id: "lifetime-agent",
    model: { provider: "mock", model: "demo" },
    packages: [providerPackage("test-provider", [model])],
    slots: { store: createMemorySessionStore() },
    tools: {
      add: [
        {
          name: "write",
          parameters: { type: "object" },
          execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "write", value: "ok" }),
        },
      ],
    },
  });
}

function runtimeOn(target: Agent, extra: Partial<ChannelRuntimeOptions> = {}) {
  const delivered: ChannelReply[] = [];
  const runtime = createChannelRuntime(target, {
    authorize: () => ({ identity: identity(), grantRevision: "rev-1" }),
    deliver: (reply) => {
      delivered.push(reply);
      return { delivered: true };
    },
    checkpoints: createMemoryCheckpointStore(),
    ...extra,
  });
  return { runtime, delivered };
}

function allowOnce(reply: ChannelReply | undefined): { token: string; outcome: "allow_once" } {
  const token = reply?.controls?.find((entry) => entry.label === "Allow once")?.value.split(":")[2];
  assert.ok(token !== undefined, "the suspended turn offers an approval");
  return { token, outcome: "allow_once" };
}

const openSessions = (target: Agent): number => target.inspect().sessions.open;

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
}

describe("plan 263 Task 8: session lifetime", () => {
  it("resume_counts_against_max_active_sessions", async () => {
    const stats = { inFlight: 0, peak: 0, calls: 0 };
    const hold = gate();
    const target = await agent(provider(stats, hold));
    const { runtime, delivered } = runtimeOn(target, { limits: { maxActiveSessions: 1 } });

    assert.equal((await runtime.admit(message("actor-a", "1", "tool please"))).status, "accepted");
    await runtime.drain();
    const approval = allowOnce(delivered.at(-1));

    // A's resume continues into a model call that waits; B's new turn must wait for the one slot.
    assert.equal((await runtime.admit({ ...message("actor-a", "2", ""), approval })).status, "accepted");
    await settle();
    assert.equal(runtime.diagnostics().active, 1, "the resume holds the slot");
    assert.equal((await runtime.admit(message("actor-b", "3", "hello"))).status, "accepted");
    await settle();
    assert.equal(stats.inFlight, 1, "the new turn waits behind the resume");

    hold.open();
    await runtime.drain();
    assert.equal(stats.peak, 1, "never more runs than maxActiveSessions");
    assert.equal(delivered.filter((reply) => reply.text === "answer").length, 2);
    assert.equal(runtime.diagnostics().active, 0);
    await runtime.stop();
  });

  it("per_turn_sessions_are_closed", async () => {
    const stats = { inFlight: 0, peak: 0, calls: 0 };
    const target = await agent(provider(stats));
    const { runtime, delivered } = runtimeOn(target);

    assert.equal((await runtime.admit(message("actor-a", "1", "hello"))).status, "accepted");
    await runtime.drain();
    assert.equal(openSessions(target), 0, "an ordinary turn closes its session");

    assert.equal((await runtime.admit(message("actor-a", "2", "tool please"))).status, "accepted");
    await runtime.drain();
    assert.equal(openSessions(target), 0, "a suspended turn closes its session");

    assert.equal((await runtime.admit({ ...message("actor-a", "3", ""), approval: allowOnce(delivered.at(-1)) })).status, "accepted");
    await runtime.drain();
    assert.equal(delivered.at(-1)?.text, "answer", "the resume still runs on a freshly opened handle");
    assert.equal(openSessions(target), 0, "a resume closes its session");
    await runtime.stop();
  });
});

describe("plan 263 Task 8: Slack file shares", () => {
  const share = (files: unknown[], text = "") => ({
    type: "event_callback",
    team_id: "T1",
    event_id: "EvFile",
    event: { type: "message", subtype: "file_share", channel_type: "im", user: "U1", channel: "D1", ts: "1700000100.000100", text, files },
  });

  it("slack_file_share_gets_a_reply", async () => {
    const event = parseSlackEventCallback("slack-default", share([{ id: "F1", mimetype: "application/pdf", name: "a.pdf", size: 10 }]));
    assert.ok(event !== undefined, "a file share is no longer dropped");
    assert.deepEqual(event.attachments, [
      { kind: "document", transportFileId: "F1", mimeType: "application/pdf", byteLength: 10, fileName: "a.pdf" },
    ]);

    const stats = { inFlight: 0, peak: 0, calls: 0 };
    const { runtime, delivered } = runtimeOn(await agent(provider(stats)));
    assert.equal((await runtime.admit(event)).status, "accepted");
    await runtime.drain();
    assert.equal(delivered.at(-1)?.text, UNSUPPORTED_MEDIA_NOTICE);
    assert.equal(stats.calls, 0, "no model call for a file the agent cannot take");
    await runtime.stop();

    // An image with a caption, an agent that takes images, and a host fetch: a normal turn.
    const image = parseSlackEventCallback("slack-default", share([{ id: "F2", mimetype: "image/png", size: 4 }], "what is this?"));
    assert.equal(image?.attachments?.[0]?.kind, "image");
    const seen: string[] = [];
    const vision = await createAgent({
      id: "vision",
      model: { provider: "mock", model: "vision", capabilities: { input: ["text", "image"] } },
      packages: [providerPackage("test-provider", [provider(stats)])],
      slots: { store: createMemorySessionStore() },
    });
    const turn = runtimeOn(vision, {
      fetchAttachment: (ref) => {
        seen.push(ref.transportFileId);
        return Promise.resolve({ bytes: new Uint8Array([1, 2, 3, 4]), mimeType: "image/png" });
      },
    });
    assert.equal((await turn.runtime.admit(image as ChannelInboundEvent)).status, "accepted");
    await turn.runtime.drain();
    assert.deepEqual(seen, ["F2"]);
    assert.equal(turn.delivered.at(-1)?.text, "answer");
    await turn.runtime.stop();

    // Other subtypes (edits, joins) stay ignored, and a share without a usable file id is dropped.
    assert.equal(
      parseSlackEventCallback("slack-default", { ...share([]), event: { ...share([]).event, subtype: "message_changed" } }),
      undefined,
    );
    assert.equal(parseSlackEventCallback("slack-default", share([{ mimetype: "image/png" }])), undefined);
  });
});
