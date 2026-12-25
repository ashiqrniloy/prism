// Plan 270 Task 4: allow-list authorizers and admission audit records.
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { type Agent, createAgent, createMemorySessionStore, providerDone, providerTextDelta } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import {
  type AllowListGrant,
  allowListAuthorizer,
  CHANNEL_AUDIT_KEY_REQUIRED_CODE,
  type ChannelAdmissionRecord,
  ChannelAuditKeyRequiredError,
  type ChannelAuthorizeInput,
  type ChannelInboundEvent,
  type ChannelRuntimeOptions,
  ChannelTokenLiteralError,
  connectSlack,
  createChannelRuntime,
  createMemoryCheckpointStore,
  SHARED_THREAD_ACTOR,
} from "../index.js";
import { parseSlackEventCallback } from "../slack.js";

const KEY = "audit-key-0123456789abcdef";
const SECRET_TEXT = "the merger closes friday";
process.env.TEST_AUDIT_TOKEN = "audit-test-token-0123456789";
process.env.TEST_AUDIT_KEY = KEY;

const hashOf = (id: string) => createHmac("sha256", KEY).update(id).digest("hex");

function grantFor(userId: string, extra: Partial<AllowListGrant> = {}): AllowListGrant {
  return {
    identity: {
      tenantId: "acme",
      userId,
      principal: { kind: "user", id: userId },
      scopes: ["chat"],
      issuedAt: new Date(0).toISOString(),
      verified: true,
    },
    grantRevision: "1",
    notifications: true,
    ...extra,
  };
}

function input(extra: Partial<ChannelAuthorizeInput> = {}): ChannelAuthorizeInput {
  return {
    connectionId: "slack",
    externalConversationId: "T01:C42",
    externalActorId: "T01:U1",
    eventId: "e1",
    text: "hi",
    action: "message",
    receivedAt: new Date(0).toISOString(),
    claims: { teamId: "T01", userTeamId: "T01" },
    ...extra,
  };
}

function event(extra: Partial<ChannelInboundEvent> = {}): ChannelInboundEvent {
  return {
    connectionId: "conn",
    externalConversationId: "chat-1",
    externalActorId: "alice",
    eventId: "ev-1",
    text: SECRET_TEXT,
    ...extra,
  };
}

async function testAgent(errors: unknown[] = []): Promise<Agent> {
  return await createAgent({
    id: "audited",
    model: { provider: "mock", model: "demo" },
    host: { log: { debug() {}, info() {}, warn() {}, error: (message: string, fields?: unknown) => errors.push({ message, fields }) } },
    slots: { store: createMemorySessionStore() },
    packages: [
      providerPackage("mock-provider", [
        {
          id: "mock",
          async *generate() {
            yield providerTextDelta("ok");
            yield providerDone();
          },
        },
      ]),
    ],
  } as Parameters<typeof createAgent>[0]);
}

async function audited(options: Partial<ChannelRuntimeOptions> = {}, errors: unknown[] = []) {
  const records: ChannelAdmissionRecord[] = [];
  const runtime = createChannelRuntime(await testAgent(errors), {
    authorize: ({ externalActorId }) => (externalActorId === "mallory" ? false : grantFor(externalActorId)),
    deliver: () => ({ delivered: true }),
    checkpoints: createMemoryCheckpointStore(),
    onAdmission: (record) => {
      records.push(record);
    },
    auditKey: async () => KEY,
    ...options,
  });
  return { runtime, records };
}

describe("plan 270 Task 4: allow-list authorizer", () => {
  it("allow_list_admits_listed_team_and_channel", async () => {
    const asked: string[] = [];
    const authorize = allowListAuthorizer({
      teams: ["T01"],
      channels: ["T01:C42"],
      identityFor: (seen) => {
        asked.push(seen.externalActorId);
        return grantFor("u1");
      },
    });
    const grant = await authorize(input());
    assert.equal(grant ? grant.identity.principal.id : undefined, "u1");
    assert.equal(await authorize(input({ externalConversationId: "T01:C43" })), false);
    // A Slack Connect guest writes in the listed channel of the installing workspace, from their own team.
    assert.equal(await authorize(input({ externalActorId: "T09:U1", claims: { teamId: "T01", userTeamId: "T09" } })), false);
    assert.equal(await authorize(input({ claims: undefined })), false, "no team claim is no match");
    assert.deepEqual(asked, ["T01:U1"], "identityFor runs only for a sender that passed the lists");
  });

  it("reads_the_claims_the_slack_adapter_sends", async () => {
    const parsed = parseSlackEventCallback("slack", {
      type: "event_callback",
      team_id: "T01",
      event_id: "Ev1",
      event: { type: "app_mention", user: "U1", user_team: "T09", text: "<@UBOT> hi", ts: "1700000000.000100", channel: "C42" },
    });
    assert.ok(parsed);
    const seen = input({ externalActorId: parsed.externalActorId, claims: parsed.claims });
    assert.equal(await allowListAuthorizer({ teams: ["T01"], identityFor: () => grantFor("u1") })(seen), false);
    assert.ok(await allowListAuthorizer({ teams: ["T09"], identityFor: () => grantFor("u1") })(seen));
  });

  it("empty_list_denies", async () => {
    const identityFor = () => grantFor("u1", { roles: ["ops"] });
    for (const list of ["users", "teams", "channels", "roles"] as const) {
      assert.equal(await allowListAuthorizer({ [list]: [], identityFor })(input()), false, list);
    }
    assert.throws(() => allowListAuthorizer({ identityFor }), /at least one/);
    assert.throws(() => allowListAuthorizer({ users: "T01:U1" as never, identityFor }), /array/);
    assert.throws(() => allowListAuthorizer({ users: ["T01:U1"] } as never), /identityFor/);
  });

  it("roles_come_from_the_host", async () => {
    const withRoles = (roles?: readonly string[]) =>
      allowListAuthorizer({ roles: ["ops", "admin"], identityFor: () => grantFor("u1", { roles }) })(input());
    const grant = await withRoles(["dev", "ops"]);
    assert.ok(grant);
    assert.equal("roles" in grant, false);
    assert.equal(await withRoles(["dev"]), false);
    assert.equal(await withRoles(undefined), false);
    assert.equal(await allowListAuthorizer({ users: ["T01:U1"], identityFor: () => undefined })(input()), false);
  });

  it("notify_is_checked_without_claims", async () => {
    const authorize = allowListAuthorizer({ teams: ["T01"], channels: ["T01:C42"], identityFor: () => grantFor("u1") });
    const notify = (externalActorId: string, externalConversationId = "T01:C42") =>
      authorize(input({ action: "notify", claims: undefined, externalActorId, externalConversationId }));
    assert.ok(await notify("T01:U1"));
    assert.equal(await notify("T09:U1"), false);
    assert.ok(await notify(SHARED_THREAD_ACTOR));
    assert.equal(await notify(SHARED_THREAD_ACTOR, "T01:C43"), false);
  });
});

describe("plan 270 Task 4: admission audit", () => {
  it("admission_record_per_outcome_without_text", async () => {
    const { runtime, records } = await audited();
    const notice = { identity: grantFor("alice").identity, connectionId: "conn", externalConversationId: "chat-1", text: SECRET_TEXT };
    const accepted = await runtime.admit(event());
    await runtime.drain();
    await runtime.admit(event());
    await runtime.admit(event({ eventId: "ev-2", externalActorId: "mallory" }));
    await runtime.admit(event({ eventId: "ev-3", text: "/status" }));
    await runtime.admit(event({ eventId: "ev-4", approval: { token: "x".repeat(43), outcome: "allow_once" } }));
    await runtime.admit(event({ eventId: "ev-5", text: `/answer ${"y".repeat(43)} 0` }));
    await runtime.admit(event({ eventId: 7 as never }));
    await runtime.admit(event({ eventId: "ev-6", text: "z".repeat(2_000_000) }));
    await runtime.notify({ ...notice, notifyId: "n-1" });
    await runtime.notify({ ...notice, externalConversationId: "elsewhere", notifyId: "n-2" });
    await runtime.stop();
    await runtime.admit(event({ eventId: "ev-7" }));
    await runtime.drain();

    assert.deepEqual(
      records.map(({ action, status, reason, principal }) => [action, status, reason, principal?.id]),
      [
        ["message", "accepted", undefined, "alice"],
        ["message", "duplicate", undefined, "alice"],
        ["message", "denied", "rejected", undefined],
        ["command", "accepted", undefined, "alice"],
        ["approval", "denied", "rejected", "alice"],
        ["approval", "denied", "rejected", "alice"],
        [undefined, "denied", "malformed", undefined],
        [undefined, "denied", "oversized", undefined],
        ["notify", "accepted", undefined, "alice"],
        ["notify", "denied", "rejected", "alice"],
        [undefined, "denied", "stopped", undefined],
      ],
    );
    assert.equal(records[0]?.operationId, accepted.operationId);
    assert.ok(records.every((record) => record.connectionId === "conn" && !Number.isNaN(Date.parse(record.at))));
    assert.equal(JSON.stringify(records).includes(SECRET_TEXT), false);
    assert.equal(JSON.stringify(records).includes("zzz"), false);
  });

  it("audit_ids_are_keyed_hashes_by_default", async () => {
    // A Slack button's event id holds the sender's raw user id, so the event id is hashed too.
    const slackLike = event({ threadId: "thread-9", eventId: "1700000000.000100:1700000001.000200:U777", externalActorId: "T01:U777" });
    const { runtime, records } = await audited();
    await runtime.admit(slackLike);
    await runtime.stop();
    const [record] = records;
    assert.equal(record?.conversationHash, hashOf("chat-1"));
    assert.equal(record?.threadHash, hashOf("thread-9"));
    assert.equal(record?.actorHash, hashOf("T01:U777"));
    assert.equal(record?.eventHash, hashOf(slackLike.eventId));
    const { principal, ...rest } = record as ChannelAdmissionRecord;
    assert.deepEqual(principal, { kind: "user", id: "T01:U777" }, "the host's own principal id is not a platform id");
    for (const id of ["U777", "chat-1", "thread-9"]) assert.equal(JSON.stringify(rest).includes(id), false, id);

    const rawIds = await audited({ auditKey: undefined, auditRawIds: true });
    await rawIds.runtime.admit(slackLike);
    await rawIds.runtime.stop();
    assert.equal(rawIds.records[0]?.externalConversationId, "chat-1");
    assert.equal(rawIds.records[0]?.externalActorId, "T01:U777");
    assert.equal(rawIds.records[0]?.conversationHash, undefined);
  });

  it("audit_without_a_key_fails_construction", async () => {
    const agent = await testAgent();
    const base = { deliver: () => ({ delivered: true }), onAdmission: () => {} };
    assert.throws(
      () => createChannelRuntime(agent, base),
      (error: unknown) => error instanceof ChannelAuditKeyRequiredError && error.code === CHANNEL_AUDIT_KEY_REQUIRED_CODE,
    );
    createChannelRuntime(agent, { ...base, auditRawIds: true });
  });

  it("throwing_audit_callback_does_not_change_admission", async () => {
    const failures: Partial<ChannelRuntimeOptions>[] = [
      {
        onAdmission: () => {
          throw new Error("audit down");
        },
      },
      { onAdmission: () => Promise.reject(new Error("audit down")) },
      { auditKey: () => Promise.reject(new Error("audit down")) },
      { auditKey: async () => "" },
    ];
    for (const failure of failures) {
      const errors: { message: string; fields: { connectionId: string } }[] = [];
      const { runtime, records } = await audited(failure, errors);
      assert.equal((await runtime.admit(event())).status, "accepted");
      assert.deepEqual(await runtime.admit(event({ eventId: "ev-2", externalActorId: "mallory" })), {
        status: "denied",
        reason: "rejected",
      });
      const drained = await runtime.drain();
      assert.equal(drained.completed, 1);
      assert.equal(records.length, 0);
      assert.deepEqual(
        errors.map(({ message, fields }) => [message, fields.connectionId]),
        [
          ["channel admission audit failed", "conn"],
          ["channel admission audit failed", "conn"],
        ],
      );
      await runtime.stop();
    }
  });

  it("a_slow_audit_does_not_hold_the_admission_and_a_failed_key_is_read_again", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = await audited({ onAdmission: () => gate });
    assert.equal((await slow.runtime.admit(event())).status, "accepted");
    release();
    await slow.runtime.stop();

    let reads = 0;
    const { runtime, records } = await audited({
      auditKey: async () => {
        reads += 1;
        if (reads === 1) throw new Error("keyring locked");
        return KEY;
      },
    });
    for (const eventId of ["ev-1", "ev-2", "ev-3"]) {
      await runtime.admit(event({ eventId, text: "/help" }));
      await runtime.drain();
    }
    assert.equal(reads, 2);
    assert.deepEqual(
      records.map((record) => record.eventHash),
      [hashOf("ev-2"), hashOf("ev-3")],
    );
    await runtime.stop();
  });

  it("connect_resolves_the_audit_key_from_a_ref", async () => {
    const records: ChannelAdmissionRecord[] = [];
    const options = {
      token: "env:TEST_AUDIT_TOKEN",
      signingSecret: "env:TEST_AUDIT_TOKEN",
      authorize: () => false as const,
      onAdmission: (record: ChannelAdmissionRecord) => {
        records.push(record);
      },
    };
    const agent = await testAgent();
    await assert.rejects(connectSlack(agent, { ...options, auditKey: KEY }), ChannelTokenLiteralError);
    await assert.rejects(connectSlack(agent, { ...options, auditKey: "env:TEST_AUDIT_MISSING" }), /Failed to resolve/);
    await assert.rejects(connectSlack(agent, options), ChannelAuditKeyRequiredError);
    const handle = await connectSlack(agent, { ...options, auditKey: "env:TEST_AUDIT_KEY" });
    await handle.handleVerified(event({ connectionId: "slack-default" }));
    await handle.close();
    assert.equal(records[0]?.reason, "rejected");
    assert.equal(records[0]?.conversationHash, hashOf("chat-1"));
  });
});
