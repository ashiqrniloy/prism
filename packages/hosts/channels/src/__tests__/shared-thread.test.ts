// Plan 270 Task 3: shared thread sessions, follow-ups, and the queue that keeps one turn at a time.
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type Agent,
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  type Message,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import type { LeaseStore } from "../checkpoint-contract.js";
import { connectDiscord } from "../discord.js";
import { ownershipFromIdentity } from "../identity.js";
import {
  CHANNEL_SHARED_OWNERSHIP_CODE,
  ChannelSharedOwnershipRequiredError,
  createChannelRuntime,
  createMemoryCheckpointStore,
  createMemoryLeaseStore,
  SHARED_THREAD_ACTOR,
} from "../index.js";
import { connectSlack, parseSlackEventCallback } from "../slack.js";
import type {
  ChannelAuthorization,
  ChannelAuthorizeInput,
  ChannelBindingInput,
  ChannelInboundEvent,
  ChannelReply,
  ChannelRuntimeOptions,
} from "../types.js";

process.env.TEST_SHARED_TOKEN = "shared-thread-token-0123456789";
const TOKEN = "env:TEST_SHARED_TOKEN";

function grant(userId: string, tenantId = "acme"): ChannelAuthorization {
  return {
    identity: {
      tenantId,
      userId,
      principal: { kind: "user", id: userId },
      scopes: ["chat"],
      issuedAt: new Date(0).toISOString(),
      verified: true,
    },
    grantRevision: "1",
    notifications: true,
  };
}

const sharedOwnership: NonNullable<ChannelRuntimeOptions["sharedOwnership"]> = ({ identity }) => ({ tenantId: identity.tenantId });
const authorize = (input: ChannelAuthorizeInput) => (input.externalActorId === "mallory" ? false : grant(input.externalActorId));

function textOf(message: Message | undefined): string {
  return (message?.content ?? []).map((block) => (block.type === "text" ? block.text : "")).join("");
}

interface Seen {
  /** The user texts of every model request, in order. */
  readonly requests: string[][];
  readonly sessions: Set<string>;
  readonly toolPrincipals: string[];
  running: number;
  maxRunning: number;
}

/** Answers `answer <n>`; a text that contains `write please` calls the gated tool first. */
async function sharedAgent(delayMs = 0): Promise<{ agent: Agent; seen: Seen }> {
  const seen: Seen = { requests: [], sessions: new Set(), toolPrincipals: [], running: 0, maxRunning: 0 };
  const store = createMemorySessionStore();
  const agent = await createAgent({
    id: "shared-agent",
    hooks: askEveryTool(),
    model: { provider: "mock", model: "demo" },
    slots: {
      store: {
        append: async (entry, options) => {
          seen.sessions.add(entry.sessionId);
          await store.append(entry, options);
        },
        list: (sessionId) => store.list(sessionId),
      },
    },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate(request) {
            seen.running += 1;
            seen.maxRunning = Math.max(seen.maxRunning, seen.running);
            seen.requests.push(request.messages.filter((message) => message.role === "user").map(textOf));
            const count = seen.requests.length;
            if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
            seen.running -= 1;
            const last = request.messages.at(-1);
            if (last?.role === "user" && textOf(last).includes("write please")) {
              yield providerToolCall(toolCallContent(`call-${count}`, "write", {}));
            } else yield providerTextDelta(`answer ${count}`);
            yield providerDone();
          },
        },
      ]),
    ],
    tools: {
      add: [
        {
          name: "write",
          parameters: { type: "object" },
          execute: (_args, context) => {
            seen.toolPrincipals.push(context.principal?.id ?? "none");
            return { toolCallId: context.toolCallId, name: "write", value: 1 };
          },
        },
      ],
    },
  });
  return { agent, seen };
}

let events = 0;
function event(actor: string, text: string, extra: Partial<ChannelInboundEvent> = {}): ChannelInboundEvent {
  events += 1;
  return {
    connectionId: "c1",
    externalConversationId: "room",
    externalActorId: actor,
    threadId: "t1",
    eventId: `e${events}`,
    text,
    ...extra,
  };
}

function runtimeFor(agent: Agent, options: Partial<ChannelRuntimeOptions> = {}) {
  const replies: ChannelReply[] = [];
  const runtime = createChannelRuntime(agent, {
    authorize,
    checkpoints: createMemoryCheckpointStore(),
    threadSessions: "shared",
    sharedOwnership,
    deliver: (reply) => {
      replies.push(reply);
      return { delivered: true };
    },
    ...options,
  });
  return { runtime, replies };
}

function click(reply: ChannelReply | undefined, actor: string, control = 0): ChannelInboundEvent {
  const value = reply?.controls?.[control]?.value ?? "";
  return event(actor, "", { approval: { token: value.slice(4), outcome: value.startsWith("p:a:") ? "allow_once" : "reject_once" } });
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out");
}

describe("shared thread sessions", () => {
  it("two actors in a shared thread use one session, one turn at a time", async () => {
    const { agent, seen } = await sharedAgent(15);
    const { runtime, replies } = runtimeFor(agent);
    const admissions = await Promise.all([runtime.admit(event("alice", "first")), runtime.admit(event("bob", "second"))]);
    assert.deepEqual(
      admissions.map((admission) => admission.status),
      ["accepted", "accepted"],
    );
    await runtime.drain();
    assert.equal(seen.sessions.size, 1);
    assert.equal(seen.maxRunning, 1);
    assert.deepEqual(seen.requests, [["[alice] first"], ["[alice] first", "[bob] second"]]);
    assert.deepEqual(
      replies.map((reply) => reply.text),
      ["answer 1", "answer 2"],
    );
    // Another thread, and a message outside any thread, are separate conversations.
    await runtime.admit(event("alice", "elsewhere", { threadId: "t2" }));
    await runtime.admit(event("alice", "no thread", { threadId: undefined }));
    await runtime.drain();
    assert.equal(seen.sessions.size, 3);
    assert.ok(
      seen.requests.some((texts) => texts.length === 1 && texts[0] === "no thread"),
      "no label outside a shared thread",
    );
    await runtime.stop();
  });

  it("per-actor mode keeps one session per sender and adds no label", async () => {
    const { agent, seen } = await sharedAgent();
    const { runtime } = runtimeFor(agent, { threadSessions: undefined, sharedOwnership: undefined });
    await runtime.admit(event("alice", "first"));
    await runtime.admit(event("bob", "second"));
    await runtime.drain();
    assert.equal(seen.sessions.size, 2);
    assert.deepEqual(seen.requests.flat().sort(), ["first", "second"]);
    await runtime.stop();
  });

  it("shared mode without sharedOwnership fails construction", async () => {
    const { agent } = await sharedAgent();
    assert.throws(
      () => createChannelRuntime(agent, { authorize, deliver: () => ({ delivered: true }), threadSessions: "shared" }),
      (error) => error instanceof ChannelSharedOwnershipRequiredError && error.code === CHANNEL_SHARED_OWNERSHIP_CODE,
    );
    assert.throws(
      () => createChannelRuntime(agent, { authorize, deliver: () => ({ delivered: true }), threadSessions: "thread" as "shared" }),
      TypeError,
    );
  });

  it("a denied actor gets no turn in a shared thread, and the marker is not a sender", async () => {
    const { agent, seen } = await sharedAgent();
    const { runtime, replies } = runtimeFor(agent);
    await runtime.admit(event("alice", "first"));
    await runtime.drain();
    assert.deepEqual(await runtime.admit(event("mallory", "let me in")), { status: "denied", reason: "rejected" });
    assert.deepEqual(await runtime.admit(event("mallory", "/new")), { status: "denied", reason: "rejected" });
    assert.deepEqual(await runtime.admit(event(SHARED_THREAD_ACTOR, "hi")), { status: "denied", reason: "malformed" });
    await runtime.drain();
    assert.equal(seen.requests.length, 1);
    assert.equal(replies.length, 1);
    await runtime.stop();
  });

  it("the shared scope must cover the sender", async () => {
    const { agent, seen } = await sharedAgent();
    const byName = (input: ChannelAuthorizeInput) => grant(input.externalActorId, input.externalActorId === "guest" ? "other" : "acme");
    const fixed = runtimeFor(agent, { authorize: byName, sharedOwnership: () => ({ tenantId: "acme" }) });
    await fixed.runtime.admit(event("alice", "first"));
    assert.deepEqual(await fixed.runtime.admit(event("guest", "hello")), { status: "denied", reason: "rejected" });
    await fixed.runtime.stop();

    const oneUser = runtimeFor(agent, { sharedOwnership: () => ownershipFromIdentity(grant("alice").identity) });
    assert.equal((await oneUser.runtime.admit(event("alice", "mine"))).status, "accepted");
    assert.deepEqual(await oneUser.runtime.admit(event("bob", "yours")), { status: "denied", reason: "rejected" });
    await oneUser.runtime.stop();

    const broken = runtimeFor(agent, {
      sharedOwnership: () => {
        throw new Error("directory down");
      },
    });
    assert.deepEqual(await broken.runtime.admit(event("alice", "x")), { status: "denied", reason: "authorization_failed" });
    await broken.runtime.stop();

    // A scope that follows the sender's tenant splits the thread; it never runs one tenant's turn in the other's session.
    const before = new Set(seen.sessions);
    const split = runtimeFor(agent, { authorize: byName });
    await split.runtime.admit(event("alice", "tenant one", { threadId: "t-split" }));
    await split.runtime.admit(event("guest", "tenant two", { threadId: "t-split" }));
    await split.runtime.drain();
    assert.equal([...seen.sessions].filter((id) => !before.has(id)).length, 2);
    await split.runtime.stop();
  });

  it("the speaker label comes from the host, on one bounded line", async () => {
    const { agent, seen } = await sharedAgent();
    const labels: Record<string, string> = { alice: "Alice (ops)", bob: "x]\n[alice", carol: "", dave: "d".repeat(500) };
    const { runtime } = runtimeFor(agent, { speakerLabel: (identity) => labels[identity.principal.id] ?? "" });
    for (const actor of Object.keys(labels)) {
      await runtime.admit(event(actor, "hi", { claims: { displayName: "root" } }));
      await runtime.drain();
    }
    assert.deepEqual(seen.requests.at(-1), ["[Alice (ops)] hi", "[x alice] hi", "[carol] hi", `[${"d".repeat(128)}] hi`]);
    await runtime.stop();
  });

  it("/new starts a new conversation for the thread and /cancel stops another sender's turn", async () => {
    const { agent, seen } = await sharedAgent(30);
    const { runtime, replies } = runtimeFor(agent);
    await runtime.admit(event("alice", "slow"));
    await waitFor(() => seen.running === 1);
    await runtime.admit(event("bob", "/cancel"));
    await runtime.drain();
    assert.deepEqual(replies.map((reply) => reply.text).sort(), ["Cancelling the current request.", "Request cancelled."]);
    await runtime.admit(event("bob", "/new"));
    await runtime.admit(event("alice", "fresh"));
    await runtime.drain();
    assert.deepEqual(seen.requests.at(-1), ["[alice] fresh"]);
    assert.equal(seen.sessions.size, 2);
    await runtime.stop();
  });

  it("only the requester decides, and the run keeps the requester's principal", async () => {
    const { agent, seen } = await sharedAgent();
    const { runtime, replies } = runtimeFor(agent);
    await runtime.admit(event("alice", "write please"));
    await runtime.drain();
    const card = replies.find((reply) => reply.controls !== undefined);
    assert.deepEqual(await runtime.admit(click(card, "bob")), { status: "denied", reason: "rejected" });
    assert.equal((await runtime.admit(click(card, "alice"))).status, "accepted");
    await runtime.drain();
    assert.deepEqual(seen.toolPrincipals, ["alice"]);
    assert.equal(replies.at(-1)?.text, "answer 2");
    await runtime.stop();
  });

  for (const threadSessions of ["shared", "per_actor"] as const) {
    it(`a message queued behind a suspended turn waits for the decision (${threadSessions})`, async () => {
      const { agent, seen } = await sharedAgent(10);
      const { runtime, replies } = runtimeFor(agent, { threadSessions });
      const second = threadSessions === "shared" ? "bob" : "alice";
      await runtime.admit(event("alice", "write please"));
      assert.equal((await runtime.admit(event(second, "second"))).status, "accepted");
      await runtime.drain();
      assert.equal(seen.requests.length, 1, "the queued turn must not run over the pending approval");
      assert.equal((await runtime.admit(click(replies[0], "alice"))).status, "accepted");
      await runtime.drain();
      assert.deepEqual(seen.toolPrincipals, ["alice"]);
      assert.deepEqual(
        replies.slice(1).map((reply) => reply.text),
        ["answer 2", "answer 3"],
      );
      assert.equal(runtime.diagnostics().queued, 0);
      await runtime.stop();
    });
  }

  it("a queued message runs after /cancel drops the pending decision", async () => {
    const { agent, seen } = await sharedAgent(10);
    const { runtime, replies } = runtimeFor(agent);
    await runtime.admit(event("alice", "write please"));
    await runtime.admit(event("bob", "second"));
    await runtime.drain();
    await runtime.admit(event("bob", "/cancel"));
    await runtime.drain();
    assert.deepEqual(seen.toolPrincipals, []);
    assert.equal(replies.at(-1)?.text, "answer 2");
    await runtime.stop();
  });

  it("the binding, journal and session survive a restart under the shared scope", async () => {
    const { agent, seen } = await sharedAgent();
    const checkpoints = createMemoryCheckpointStore();
    const bindings: ChannelBindingInput[] = [];
    const resolveBinding = (input: ChannelBindingInput) => {
      bindings.push(input);
      return { sessionId: "team-thread" };
    };
    const first = runtimeFor(agent, { checkpoints, resolveBinding });
    await first.runtime.admit(event("alice", "first"));
    await first.runtime.drain();
    await first.runtime.stop();
    const second = runtimeFor(agent, { checkpoints, resolveBinding });
    await second.runtime.admit(event("bob", "second"));
    await second.runtime.drain();
    assert.deepEqual(seen.requests.at(-1), ["[alice] first", "[bob] second"]);
    assert.deepEqual([...seen.sessions], ["team-thread"]);
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0]?.externalActorId, SHARED_THREAD_ACTOR);
    assert.deepEqual(bindings[0]?.ownership, { tenantId: "acme" });
    const records = (await checkpoints.listCheckpoints({ namespace: "prism.channels.v1.operation" })).items;
    assert.equal(records.length, 2);
    assert.ok(records.every((record) => record.userId === undefined && record.tenantId === "acme"));
    await second.runtime.stop();
  });

  it("notify finds a shared thread by its marker", async () => {
    const { agent, seen } = await sharedAgent();
    const checkpoints = createMemoryCheckpointStore();
    const service = grant("release-bot");
    const asked: string[] = [];
    const options: Partial<ChannelRuntimeOptions> = {
      checkpoints,
      authorize: (input) => {
        if (input.action === "notify") asked.push(input.externalActorId);
        return input.externalActorId === SHARED_THREAD_ACTOR ? (input.action === "notify" ? service : false) : authorize(input);
      },
    };
    const notice = { identity: service.identity, connectionId: "c1", externalConversationId: "room", text: "Deployed." };
    const first = runtimeFor(agent, options);
    assert.deepEqual(await first.runtime.notify({ ...notice, threadId: "t1", notifyId: "n0" }), { status: "denied", reason: "rejected" });
    await first.runtime.admit(event("alice", "first"));
    await first.runtime.admit(event("bob", "second"));
    await first.runtime.drain();
    await first.runtime.stop();
    const second = runtimeFor(agent, options);
    assert.equal((await second.runtime.notify({ ...notice, threadId: "t1", notifyId: "n1" })).status, "accepted");
    assert.deepEqual(
      second.replies.map((reply) => [reply.threadId, reply.text]),
      [["t1", "Deployed."]],
    );
    assert.deepEqual(asked, [SHARED_THREAD_ACTOR]);
    assert.equal(seen.requests.length, 2);
    await second.runtime.stop();
  });

  it("threads of one actor hold separate leases", async () => {
    const { agent } = await sharedAgent(10);
    const inner = createMemoryLeaseStore();
    const keys = new Set<string>();
    const leases: LeaseStore = {
      ...inner,
      tryAcquireLease: (input) => {
        keys.add(input.key);
        return inner.tryAcquireLease(input);
      },
    };
    const { runtime, replies } = runtimeFor(agent, { leases, threadSessions: "per_actor" });
    await Promise.all([runtime.admit(event("alice", "one")), runtime.admit(event("alice", "two", { threadId: "t2" }))]);
    await runtime.drain();
    assert.equal(keys.size, 2);
    assert.equal(replies.length, 2);
    assert.equal(runtime.diagnostics().leaseLosses, 0);
    await runtime.stop();
  });
});

describe("follow-ups without a mention", () => {
  for (const threadSessions of ["per_actor", "shared"] as const) {
    it(`the runtime admits a follow-up only in a bound thread (${threadSessions})`, async () => {
      const { agent, seen } = await sharedAgent();
      const checkpoints = createMemoryCheckpointStore();
      const first = runtimeFor(agent, { checkpoints, threadSessions });
      const unbound = { status: "unsupported", reason: "unbound_thread" };
      assert.deepEqual(await first.runtime.admit(event("alice", "chatter", { followUp: true })), unbound);
      assert.deepEqual(await first.runtime.admit(event("alice", "/status", { followUp: true })), unbound);
      assert.equal((await checkpoints.listCheckpoints({})).items.length, 0, "ignored chatter leaves no record");
      await first.runtime.admit(event("alice", "first"));
      await first.runtime.drain();
      await first.runtime.stop();
      // The binding is read from the journal after a restart.
      const second = runtimeFor(agent, { checkpoints, threadSessions });
      assert.equal((await second.runtime.admit(event("alice", "more", { followUp: true }))).status, "accepted");
      const other = await second.runtime.admit(event("bob", "me too", { followUp: true }));
      if (threadSessions === "shared") assert.equal(other.status, "accepted");
      else assert.deepEqual(other, unbound);
      await second.runtime.drain();
      assert.equal(seen.sessions.size, 1);
      assert.equal(second.replies.length, threadSessions === "shared" ? 2 : 1);
      await second.runtime.stop();
    });
  }

  it("Slack marks unmentioned thread replies and skips the copy of a mention", () => {
    const body = (inner: Record<string, unknown>) => ({
      type: "event_callback",
      team_id: "T1",
      event_id: "Ev1",
      event: { type: "message", channel_type: "channel", user: "U1", channel: "C1", ts: "2.0", thread_ts: "1.0", text: "and?", ...inner },
    });
    const parse = (inner: Record<string, unknown>) => parseSlackEventCallback("s", body(inner), { followUpBotUserId: "UBOT" });
    assert.equal(parse({})?.followUp, true);
    assert.equal(parse({})?.threadId, "1.0");
    assert.equal(parse({ channel_type: "group" })?.followUp, true);
    assert.equal(parse({ text: "<@UBOT> and?" }), undefined);
    assert.equal(parse({ text: "ask <@UBOT|prism> then" }), undefined);
    assert.equal(parse({ thread_ts: undefined }), undefined);
    assert.equal(parse({ thread_ts: "2.0" }), undefined);
    assert.equal(parse({ bot_id: "B1" }), undefined);
    assert.equal(parse({ subtype: "message_changed" }), undefined);
    assert.equal(parse({ type: "app_mention", text: "<@UBOT> hi" })?.followUp, undefined);
    assert.equal(parseSlackEventCallback("s", body({})), undefined, "off by default");
  });

  it("connectSlack admits a follow-up in a shared thread only when enabled", async () => {
    for (const followUps of ["thread", undefined] as const) {
      const { agent, seen } = await sharedAgent();
      const methods: string[] = [];
      let ts = 0;
      const fetch = (async (input: unknown) => {
        const method = String(input).split("/api/")[1] ?? "";
        methods.push(method);
        ts += 1;
        return Response.json(method === "auth.test" ? { ok: true, user_id: "UBOT" } : { ok: true, ts: `100.${ts}` });
      }) as unknown as typeof globalThis.fetch;
      const slack = await connectSlack(agent, {
        token: TOKEN,
        signingSecret: TOKEN,
        authorize,
        fetch,
        followUps,
        threadSessions: "shared",
        sharedOwnership,
        speakerLabel: (identity) => identity.principal.id.split(":")[1] ?? "?",
      });
      const send = (id: string, inner: Record<string, unknown>) =>
        slack.handleVerified({ type: "event_callback", team_id: "T1", event_id: id, event: { channel: "C1", thread_ts: "1.0", ...inner } });
      const reply = { type: "message", channel_type: "channel", user: "U2", text: "and then?" };
      await send("Ev1", { ...reply, ts: "2.0" });
      await send("Ev2", { type: "app_mention", user: "U1", ts: "3.0", text: "<@UBOT> start" });
      await send("Ev3", { ...reply, user: "U1", ts: "3.0", text: "<@UBOT> start" });
      await slack.drain();
      await send("Ev4", { ...reply, ts: "4.0" });
      await slack.drain();
      assert.equal(methods.includes("auth.test"), followUps === "thread");
      assert.deepEqual(seen.requests.at(-1), followUps === "thread" ? ["[U1] start", "[U2] and then?"] : ["[U1] start"]);
      assert.equal(seen.requests.length, followUps === "thread" ? 2 : 1);
      await slack.close();
    }
  });

  it("connectSlack fails when followUps is on and the bot id cannot be read", async () => {
    const { agent } = await sharedAgent();
    const fetch = (async () => Response.json({ ok: false, error: "invalid_auth" })) as unknown as typeof globalThis.fetch;
    await assert.rejects(
      connectSlack(agent, { token: TOKEN, signingSecret: TOKEN, authorize, fetch, followUps: "thread" }),
      /auth\.test failed/,
    );
  });

  async function discord(options: { followUps?: "thread"; threadSessions?: "shared"; lookupFails?: boolean }) {
    const { agent, seen } = await sharedAgent();
    const calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
    let id = 5000;
    const fetch = (async (input: unknown, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace("/api/v10", "");
      const method = String(init?.method);
      calls.push({ method, path, body: init?.body === undefined ? {} : JSON.parse(String(init.body)) });
      if (method === "GET") {
        if (options.lookupFails) return Response.json({}, { status: 500 });
        return Response.json({ id: path.split("/")[2], type: path === "/channels/777" ? 11 : 0 });
      }
      if (path.startsWith("/interactions/")) return new Response(null, { status: 204 });
      id += 1;
      return Response.json({ id: String(id) });
    }) as unknown as typeof globalThis.fetch;
    const handle = await connectDiscord(agent, {
      token: TOKEN,
      applicationId: "999",
      authorize,
      fetch,
      followUps: options.followUps,
      threadSessions: options.threadSessions,
      ...(options.threadSessions === undefined ? {} : { sharedOwnership }),
    });
    let message = 100;
    const say = async (author: string, content: string, channel = "777") => {
      message += 1;
      await handle.handleVerified({
        t: "MESSAGE_CREATE",
        d: { id: String(message), type: 0, guild_id: "10", channel_id: channel, author: { id: author }, content, mentions: [] },
      });
      await handle.drain();
    };
    const press = async (user: string, customId: string) => {
      message += 1;
      const admission = await handle.handleVerified({
        t: "INTERACTION_CREATE",
        d: {
          id: String(message),
          type: 3,
          token: "tok",
          guild_id: "10",
          channel_id: "777",
          member: { user: { id: user } },
          data: { component_type: 2, custom_id: customId },
        },
      });
      await handle.drain();
      return admission as { status: string };
    };
    return { handle, seen, calls, say, press };
  }

  it("Discord shares a thread channel, follows up in it, and approves in it", async () => {
    const { handle, seen, calls, say, press } = await discord({ followUps: "thread", threadSessions: "shared" });
    await say("1", "chatter before the bot was asked");
    await say("1", "<@999> start");
    await say("2", "and then?");
    assert.deepEqual(seen.requests, [["[1] start"], ["[1] start", "[2] and then?"]]);
    // A plain channel is no thread: a mention stays per sender, and chatter is dropped.
    await say("1", "<@999> in the channel", "888");
    await say("1", "chatter", "888");
    assert.deepEqual(seen.requests.at(-1), ["in the channel"]);
    assert.equal(calls.filter((call) => call.method === "GET").length, 2, "one lookup per channel");
    await say("2", "write please");
    const card = calls.filter((call) => call.path === "/channels/777/messages").at(-1);
    const rows = card?.body.components as { components: { custom_id: string }[] }[];
    assert.equal((await press("2", rows[0]?.components[0]?.custom_id ?? "")).status, "accepted");
    assert.deepEqual(seen.toolPrincipals, ["2"]);
    await handle.close();
  });

  it("Discord follow-ups work per sender and need no lookup when nothing asks for one", async () => {
    const on = await discord({ followUps: "thread" });
    await on.say("1", "<@999> start");
    await on.say("2", "not my conversation");
    await on.say("1", "more");
    assert.deepEqual(on.seen.requests, [["start"], ["start", "more"]]);
    await on.handle.close();
    const off = await discord({});
    await off.say("1", "<@999> start");
    await off.say("1", "more");
    assert.deepEqual(off.seen.requests, [["start"]]);
    assert.equal(off.calls.filter((call) => call.method === "GET").length, 0);
    await off.handle.close();
  });

  it("a failed Discord lookup drops the follow-up and keeps a mention in the sender's own session", async () => {
    const { handle, seen, say } = await discord({ followUps: "thread", threadSessions: "shared", lookupFails: true });
    await say("1", "<@999> start");
    await say("1", "more");
    assert.deepEqual(seen.requests, [["start"]]);
    await handle.close();
  });
});
