// Plan 263 Task 1: admission — expired approvals re-issue their controls, `/cancel` is named, and
// only known commands are commands.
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
import { ownershipFromIdentity } from "../identity.js";
import { createChannelRuntime, createChannelStateStore } from "../index.js";
import { createMemoryCheckpointStore } from "../memory-stores.js";
import { AWAITING_DECISION_NOTICE, HELP_TEXT, parseCommand } from "../runtime-types.js";
import type { ChannelAdmission, ChannelAuthorization, ChannelInboundEvent, ChannelReply, ChannelRuntime } from "../types.js";

const CONNECTION = "tg-1";

const AUTHORIZATION: ChannelAuthorization = {
  identity: {
    tenantId: "tenant-1",
    userId: "user-1",
    principal: { kind: "user", id: "user-1" },
    scopes: ["chat"],
    issuedAt: new Date(0).toISOString(),
    verified: true,
  },
  grantRevision: "rev-1",
};

function event(overrides: Partial<ChannelInboundEvent>): ChannelInboundEvent {
  return {
    connectionId: CONNECTION,
    externalConversationId: "chat-1",
    externalActorId: "user-1",
    eventId: "1",
    text: "hello",
    ...overrides,
  };
}

/** "tool …" asks for an approved tool; a tool result answers "resumed"; anything else answers "answer-<text>". */
function provider(calls: { model: number }): ModelProvider {
  return {
    id: "mock",
    async *generate(request) {
      calls.model += 1;
      const last = request.messages.at(-1);
      if (last?.role === "tool") {
        yield providerTextDelta("resumed");
      } else {
        const text = /"text":"([^"]*)"/.exec(JSON.stringify(last?.content ?? ""))?.[1] ?? "";
        if (text.startsWith("tool")) {
          yield providerToolCall(toolCallContent(`call-${calls.model}`, "write", {}));
          yield providerDone();
          return;
        }
        yield providerTextDelta(`answer-${text}`);
      }
      yield providerDone();
    },
  };
}

async function agent(calls: { model: number }): Promise<Agent> {
  return await createAgent({
    hooks: askEveryTool(),
    id: "channel-admission-agent",
    model: { provider: "mock", model: "demo" },
    slots: { store: createMemorySessionStore() },
    packages: [providerPackage("test-provider", [provider(calls)])],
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

interface Harness {
  readonly runtime: ChannelRuntime;
  readonly delivered: ChannelReply[];
  readonly calls: { model: number };
  readonly checkpoints: ReturnType<typeof createMemoryCheckpointStore>;
}

async function harness(approvalTtlMs?: number): Promise<Harness> {
  const calls = { model: 0 };
  const delivered: ChannelReply[] = [];
  const checkpoints = createMemoryCheckpointStore();
  const runtime = createChannelRuntime(await agent(calls), {
    authorize: () => AUTHORIZATION,
    deliver: (reply) => {
      delivered.push(reply);
      return { delivered: true };
    },
    checkpoints,
    ...(approvalTtlMs === undefined ? {} : { limits: { approvalTtlMs } }),
  });
  return { runtime, delivered, calls, checkpoints };
}

async function admit(h: Harness, input: Partial<ChannelInboundEvent>): Promise<ChannelAdmission> {
  const outcome = await h.runtime.admit(event(input));
  await h.runtime.drain();
  return outcome;
}

function token(reply: ChannelReply | undefined, label: "Allow once" | "Deny"): string {
  const value = reply?.controls?.find((control) => control.label === label)?.value.split(":")[2];
  assert.ok(value !== undefined, `no ${label} control`);
  return value;
}

/** Suspend on an approval and let its controls expire. */
async function expiredApproval(): Promise<{ readonly h: Harness; readonly expired: string }> {
  const h = await harness(40);
  assert.equal((await admit(h, { eventId: "t1", text: "tool please" })).status, "accepted");
  const expired = token(h.delivered.at(-1), "Allow once");
  await new Promise((resolve) => setTimeout(resolve, 60));
  return { h, expired };
}

describe("plan 263 Task 1: expired approvals re-issue their controls", () => {
  it("expired_token_from_bound_actor_reissues_controls", async () => {
    const { h, expired } = await expiredApproval();
    const modelCalls = h.calls.model;
    const before = h.delivered.length;
    const outcome = await admit(h, { eventId: "late", text: "", approval: { token: expired, outcome: "allow_once" } });
    assert.equal(outcome.status, "accepted");
    assert.equal(h.delivered.length, before + 1);
    const reissued = h.delivered.at(-1);
    assert.equal(
      reissued?.text,
      "That approval expired; here it is again.\n\nApproval required for tool write: Tool call requires approval\n```\n{}\n```",
    );
    assert.equal(reissued?.controls?.length, 2);
    assert.notEqual(token(reissued, "Allow once"), expired);
    assert.equal(h.calls.model, modelCalls, "a re-issue never resumes the run");
    const journal = createChannelStateStore({ checkpoints: h.checkpoints, maxJournalRecordBytes: 128 * 1024 });
    const stored = await journal.loadOperation({
      ownership: ownershipFromIdentity(AUTHORIZATION.identity),
      connectionId: CONNECTION,
      operationId: outcome.status === "accepted" ? (outcome.operationId ?? "") : "",
    });
    assert.equal(stored?.record.kind, "approval");
    assert.equal(stored?.record.errorCode, "approval_reissued");

    // One stale click re-issues once: the expired token is retired.
    assert.deepEqual(await admit(h, { eventId: "late-again", text: "", approval: { token: expired, outcome: "allow_once" } }), {
      status: "denied",
      reason: "rejected",
    });
    // The fresh control answers the same pending decision.
    assert.equal(
      (await admit(h, { eventId: "fresh", text: "", approval: { token: token(reissued, "Allow once"), outcome: "allow_once" } })).status,
      "accepted",
    );
    assert.equal(h.delivered.at(-1)?.text, "resumed");
    await h.runtime.stop();
  });

  it("expired_token_from_other_actor_is_silently_rejected", async () => {
    const { h, expired } = await expiredApproval();
    const before = h.delivered.length;
    const outcome = await admit(h, {
      eventId: "stranger",
      externalActorId: "user-2",
      text: "",
      approval: { token: expired, outcome: "allow_once" },
    });
    assert.deepEqual(outcome, { status: "denied", reason: "rejected" });
    assert.equal(h.delivered.length, before, "a stranger gets no controls and no reply");
    await h.runtime.stop();
  });

  it("awaiting_notice_names_cancel", async () => {
    const h = await harness();
    await admit(h, { eventId: "t1", text: "tool please" });
    assert.deepEqual(await admit(h, { eventId: "t2", text: "are you there?" }), { status: "denied", reason: "awaiting_decision" });
    assert.equal(h.delivered.at(-1)?.text, AWAITING_DECISION_NOTICE);
    assert.match(AWAITING_DECISION_NOTICE, /\/cancel/);
    assert.match(HELP_TEXT, /\/cancel stops the current request or drops one awaiting a decision/);
    await h.runtime.stop();
  });
});

describe("plan 263 Task 1: only known commands are commands", () => {
  it("parses known names, one bot suffix, and nothing else", () => {
    assert.deepEqual(parseCommand("/status@prism_bot", "prism_bot"), { name: "status", args: "" });
    assert.deepEqual(parseCommand("/STATUS@Prism_Bot", "prism_bot"), { name: "status", args: "" });
    assert.deepEqual(parseCommand("/new@any_bot"), { name: "new", args: "" });
    assert.deepEqual(parseCommand("  /help  extra words "), { name: "help", args: "extra words" });
    assert.equal(parseCommand("/status@other_bot", "prism_bot"), "ignored");
    assert.equal(parseCommand("/etc/hosts is down"), undefined);
    assert.equal(parseCommand("/model gpt"), undefined);
    assert.equal(parseCommand("/"), undefined);
    assert.equal(parseCommand("hello /status"), undefined);
  });

  it("slash_text_that_is_not_a_command_is_a_turn", async () => {
    const h = await harness();
    const text = "/etc/hosts is not resolving, why?";
    assert.equal((await admit(h, { eventId: "p4", text })).status, "accepted");
    assert.equal(h.calls.model, 1);
    assert.equal(h.delivered.at(-1)?.text, `answer-${text}`);
    await h.runtime.stop();
  });

  it("command_with_own_bot_suffix_is_a_command", async () => {
    const h = await harness();
    assert.equal((await admit(h, { eventId: "s1", text: "/status@MyBot", botUsername: "MyBot" })).status, "accepted");
    assert.match(h.delivered.at(-1)?.text ?? "", /state: idle/);
    assert.equal((await admit(h, { eventId: "s2", text: "/help@SomeBot" })).status, "accepted", "unknown bot name: the suffix is stripped");
    assert.equal(h.delivered.at(-1)?.text, HELP_TEXT);
    assert.equal(h.calls.model, 0);
    await h.runtime.stop();
  });

  it("command_for_another_bot_is_ignored", async () => {
    const h = await harness();
    assert.deepEqual(await admit(h, { eventId: "o1", text: "/status@OtherBot", botUsername: "MyBot" }), {
      status: "unsupported",
      reason: "unknown_command",
    });
    assert.equal(h.delivered.length, 0);
    assert.equal(h.calls.model, 0);
    await h.runtime.stop();
  });
});
