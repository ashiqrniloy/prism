// Plan 270 Task 5: the host names who decides an approval, and where. The run stays the requester's.
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemorySessionStore } from "@arnilo/prism";
import { createSqlitePersistence } from "@arnilo/prism-extensions/store-sqlite";
import type { ChannelApprovalRecord } from "../approvals.js";
import type { CheckpointStore } from "../checkpoint-contract.js";
import { allowListAuthorizer, type ChannelAdmissionRecord, connectSlack } from "../index.js";
import type { ChannelApproverTarget, ChannelAuthorizeInput, ChannelReply, ChannelRuntimeOptions } from "../types.js";
import { approvalAgent, click, grant, labels, message, runtimeFor } from "./approval-fixtures.js";

const APPROVALS = { externalConversationId: "approvals" };
const toChannel = (...ids: string[]): ChannelApproverTarget => ({
  identities: ids.map((id) => grant(id).identity),
  destination: APPROVALS,
});

async function setup(options: Partial<ChannelRuntimeOptions> = {}) {
  const store = createMemorySessionStore();
  const made = await approvalAgent([{ command: "deploy" }], { store });
  const h = runtimeFor(made.agent, { approvers: () => toChannel("boss", "deputy"), ...options });
  await h.admit(message("alice", "deploy please", { claims: { team: "T1" } }));
  const card = h.replies.find((reply) => reply.card === true);
  return { ...h, ...made, store, card };
}

async function controlRecords(checkpoints: CheckpointStore) {
  const page = await checkpoints.listCheckpoints({ category: "channel-control" });
  return page.items.map((item) => ({ item, record: item.value as ChannelApprovalRecord }));
}

const texts = (replies: readonly ChannelReply[], conversation: string) =>
  replies.filter((reply) => reply.externalConversationId === conversation).map((reply) => reply.text);

describe("designated approvers", () => {
  it("designated_approver_can_approve_and_requester_cannot", async () => {
    const { runtime, replies, runs, card, admit } = await setup();
    assert.equal(card?.externalConversationId, "approvals");
    assert.deepEqual(labels(card), ["Allow once", "Deny"]);
    assert.deepEqual(texts(replies, "room"), ["This request needs approval. An approver has been asked; send /cancel to drop it."]);
    // Not the requester, from either place, and not somebody the host did not name.
    assert.deepEqual(await admit(click(card, "alice", "Allow once")), { status: "denied", reason: "rejected" });
    assert.deepEqual(await admit(click(card, "alice", "Allow once", { externalConversationId: "room" })), {
      status: "denied",
      reason: "rejected",
    });
    assert.deepEqual(await admit(click(card, "mallory", "Deny")), { status: "denied", reason: "rejected" });
    assert.equal(runs.length, 0);
    assert.equal((await admit(click(card, "boss", "Allow once"))).status, "accepted");
    assert.equal(runs.length, 1);
    assert.deepEqual(texts(replies, "room").slice(1), ["Approved by boss.", "done"]);
    assert.deepEqual(texts(replies, "approvals").slice(1), ["Approved by boss."]);
    assert.deepEqual(await admit(click(card, "deputy", "Deny")), { status: "denied", reason: "rejected" });
    assert.equal(runtime.diagnostics().storageFailures, 0);
    await runtime.stop();
  });

  it("approved_run_keeps_the_requester_principal, and approval_record_names_the_approver", async () => {
    const audit: ChannelAdmissionRecord[] = [];
    const { runtime, runs, card, checkpoints, admit } = await setup({
      onAdmission: (record) => void audit.push(record),
      auditRawIds: true,
    });
    await admit(click(card, "deputy", "Allow once"));
    assert.deepEqual(
      runs.map((run) => run.principal),
      ["alice"],
    );
    const [stored] = await controlRecords(checkpoints);
    assert.deepEqual(stored?.record.decidedBy, { tenantId: "acme", kind: "user", id: "deputy" });
    assert.equal(stored?.record.decision, "allow_once");
    assert.equal(stored?.record.principalId, "alice");
    assert.deepEqual(
      audit.map((record) => [record.action, record.status, record.principal?.id]),
      [
        ["message", "accepted", "alice"],
        ["approval", "accepted", "deputy"],
      ],
    );
    await runtime.stop();
  });

  it("approval_from_the_wrong_destination_is_rejected", async () => {
    const { runtime, runs, card, admit } = await setup();
    for (const extra of [{ externalConversationId: "room" }, { threadId: "t9" }, { connectionId: "c2" }]) {
      assert.deepEqual(await admit(click(card, "boss", "Allow once", extra)), { status: "denied", reason: "rejected" });
    }
    assert.equal(runs.length, 0);
    assert.equal((await admit(click(card, "boss", "Allow once"))).status, "accepted");
    await runtime.stop();
  });

  it("the same principal id in another tenant is nobody", async () => {
    const { runtime, runs, card, admit } = await setup({
      authorize: (input: ChannelAuthorizeInput) => grant(input.externalActorId, input.externalActorId === "boss" ? "other" : "acme"),
    });
    assert.deepEqual(await admit(click(card, "boss", "Allow once")), { status: "denied", reason: "rejected" });
    assert.equal(runs.length, 0);
    await runtime.stop();
  });

  it("a denial names the approver, and a card in the thread is answered there", async () => {
    const { runtime, replies, runs, card, admit } = await setup({
      approvers: () => ({ identities: [grant("boss").identity], destination: "thread" }),
      speakerLabel: (identity) => `Team ${identity.principal.id}`,
    });
    assert.equal(replies.length, 1, "no extra notice when the card is in the requester's conversation");
    assert.equal(card?.externalConversationId, "room");
    assert.deepEqual(await admit(click(card, "alice", "Allow once")), { status: "denied", reason: "rejected" });
    await admit(click(card, "boss", "Deny"));
    assert.equal(runs.length, 0);
    assert.deepEqual(texts(replies, "room").slice(1), ["Denied by Team boss.", "done"]);
    await runtime.stop();
  });

  it("two approvers at once: one decision", async () => {
    const { runtime, runs, replies, card } = await setup();
    const outcomes = await Promise.all([runtime.admit(click(card, "boss", "Allow once")), runtime.admit(click(card, "deputy", "Deny"))]);
    await runtime.drain();
    assert.deepEqual(outcomes.map((outcome) => outcome.status).sort(), ["accepted", "denied"]);
    const approved = outcomes[0]?.status === "accepted";
    assert.equal(runs.length, approved ? 1 : 0);
    assert.equal(texts(replies, "room").filter((text) => / by /.test(text)).length, 1);
    await runtime.stop();
  });

  it("a requester who lost access stops the run; a failing authorizer leaves the card usable", async () => {
    let mode: "ok" | "down" | "gone" = "ok";
    const seen: ChannelAuthorizeInput[] = [];
    const { runtime, runs, replies, card, admit } = await setup({
      authorize: (input) => {
        seen.push(input);
        if (input.externalActorId === "alice" && mode === "down") throw new Error("directory down");
        return input.externalActorId === "alice" && mode === "gone" ? false : grant(input.externalActorId);
      },
    });
    mode = "down";
    assert.deepEqual(await admit(click(card, "boss", "Allow once")), { status: "denied", reason: "authorization_failed" });
    assert.deepEqual(seen.at(-1)?.claims, { team: "T1" }, "the requester is checked with the claims of the first message");
    assert.equal(seen.at(-1)?.action, "message");
    mode = "gone";
    assert.equal((await admit(click(card, "boss", "Allow once"))).status, "accepted");
    assert.equal(runs.length, 0);
    assert.equal(texts(replies, "approvals").at(-1), "The person who asked no longer has access. The request will not continue.");
    assert.equal(texts(replies, "room").length, 1);
    mode = "ok";
    await admit(message("alice", "/status"));
    assert.match(texts(replies, "room").at(-1) ?? "", /state: idle/);
    await runtime.stop();
  });

  it("without a usable approver nobody can decide in chat, and /cancel still works", async () => {
    const revoked = { ...grant("boss").identity, revokedAt: new Date(0).toISOString() };
    const cases: Array<NonNullable<ChannelRuntimeOptions["approvers"]>> = [
      () => toChannel(),
      () => ({ identities: [revoked], destination: "thread" }),
      () => ({ identities: [grant("boss").identity], destination: { externalConversationId: "" } }),
      () => {
        throw new Error("directory down");
      },
    ];
    for (const approvers of cases) {
      const { runtime, runs, replies, admit } = await setup({ approvers });
      assert.deepEqual(
        replies.map((reply) => [reply.text, labels(reply).length]),
        [["This request requires an authenticated host decision.", 0]],
      );
      await admit(message("alice", "/cancel"));
      assert.equal(replies.at(-1)?.text, "Approval denied. The request will not continue.");
      assert.equal(runs.length, 0);
      await runtime.stop();
    }
  });

  it("the requester hears when the approvers' conversation did not take the card", async () => {
    const replies: ChannelReply[] = [];
    const { runtime } = await setup({
      deliver: (reply) => {
        replies.push(reply);
        return { delivered: reply.externalConversationId !== "approvals" };
      },
    });
    assert.match(texts(replies, "room")[0] ?? "", /may not have been reached\. Send \/cancel/);
    await runtime.stop();
  });

  it("an expired card is sent again to the approvers only", async () => {
    const { runtime, replies, runs, card, admit } = await setup({ limits: { approvalTtlMs: 40 } });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const inRoom = texts(replies, "room").length;
    assert.deepEqual(await admit(click(card, "alice", "Allow once")), { status: "denied", reason: "rejected" });
    const late = runtime.admit(click(card, "boss", "Allow once"));
    assert.equal((await late).status, "accepted");
    await runtime.drain();
    const again = replies.at(-1);
    assert.equal(again?.externalConversationId, "approvals");
    assert.match(again?.text ?? "", /^That approval expired; here it is again\.\n\nApproval required[\s\S]*"deploy"/);
    assert.deepEqual(labels(again), ["Allow once", "Deny"]);
    assert.equal(texts(replies, "room").length, inRoom);
    assert.equal(runs.length, 0);
    await runtime.stop();
  });

  it("a card made for the requester is not theirs to answer once approvers are named", async () => {
    const before = await setup({ approvers: undefined });
    await before.runtime.stop();
    const { runtime, admit } = runtimeFor(before.agent, { checkpoints: before.checkpoints, approvers: () => toChannel("boss") });
    assert.deepEqual(await admit(click(before.card, "alice", "Allow once")), { status: "denied", reason: "rejected" });
    assert.equal(before.runs.length, 0);
    await runtime.stop();
  });

  it("survives a restart on a durable store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-approvers-"));
    try {
      const open = async () =>
        (await createSqlitePersistence({ filename: join(dir, "channels.sqlite") })) as unknown as { checkpoints: CheckpointStore };
      const before = await setup({ checkpoints: (await open()).checkpoints });
      await before.runtime.stop();
      const after = runtimeFor(before.agent, { checkpoints: (await open()).checkpoints, approvers: () => toChannel("boss") });
      assert.equal((await after.admit(click(before.card, "boss", "Allow once"))).status, "accepted");
      assert.deepEqual(
        before.runs.map((run) => run.principal),
        ["alice"],
      );
      assert.deepEqual(texts(after.replies, "room"), ["Approved by boss.", "done"]);
      assert.equal(after.runtime.diagnostics().storageFailures, 0);
      await after.runtime.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("slack: a card in an approvals channel, with a team allow-list", async () => {
    process.env.TEST_APPROVER_SLACK_BOT = "xoxb-approver-0123456789";
    process.env.TEST_APPROVER_SLACK_SIGNING = "approver-signing-0123456789";
    const posts: Array<{ channel: string; text: string; thread_ts?: string; blocks?: Array<{ elements?: Array<{ value: string }> }> }> = [];
    const { agent, runs } = await approvalAgent([{ command: "deploy" }]);
    const handle = await connectSlack(agent, {
      token: "env:TEST_APPROVER_SLACK_BOT",
      signingSecret: "env:TEST_APPROVER_SLACK_SIGNING",
      authorize: allowListAuthorizer({ teams: ["T1"], identityFor: (input) => grant(input.externalActorId) }),
      approvers: () => ({ identities: [grant("T1:UBOSS").identity], destination: { externalConversationId: "T1:CAPPROVE" } }),
      fetch: (async (_input: unknown, init?: RequestInit) => {
        posts.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true, ts: `1700000900.00010${posts.length}` });
      }) as unknown as typeof globalThis.fetch,
    });
    const post = async (body: string, type: string) => {
      const time = Math.floor(Date.now() / 1000);
      const signature = `v0=${createHmac("sha256", "approver-signing-0123456789").update(`v0:${time}:${body}`).digest("hex")}`;
      const headers = { "content-type": type, "x-slack-request-timestamp": String(time), "x-slack-signature": signature };
      assert.equal((await handle.handleRequest(new Request("https://host/slack", { method: "POST", body, headers }))).status, 200);
      await handle.drain();
    };
    const event = { type: "app_mention", user: "U1", channel: "C1", ts: "1700000100.000100", text: "<@UBOT> deploy" };
    await post(JSON.stringify({ type: "event_callback", team_id: "T1", event_id: "Ev1", event }), "application/json");
    const card = posts.find((entry) => entry.channel === "CAPPROVE");
    assert.equal(card?.thread_ts, undefined);
    const value = card?.blocks?.[1]?.elements?.[0]?.value;
    const action = {
      type: "block_actions",
      team: { id: "T1" },
      user: { id: "UBOSS", team_id: "T1" },
      channel: { id: "CAPPROVE" },
      container: { type: "message", message_ts: "1700000900.000101", channel_id: "CAPPROVE" },
      message: { ts: "1700000900.000101" },
      actions: [{ action_id: "prism_0", type: "button", value, action_ts: "1700000950.000100" }],
    };
    await post(`payload=${encodeURIComponent(JSON.stringify(action))}`, "application/x-www-form-urlencoded");
    assert.deepEqual(
      runs.map((run) => run.principal),
      ["T1:U1"],
    );
    const answer = posts.at(-1);
    assert.deepEqual([answer?.channel, answer?.text, answer?.thread_ts], ["C1", "done", "1700000100.000100"]);
    await handle.close();
  });

  it("a held call is checked again, not approved, until its holder lets go", async () => {
    let held = true;
    const { agent, runs } = await approvalAgent([{ command: "deploy" }], {
      hooks: (hooks) => hooks.on("tool.call", () => (held ? { hold: "needs two leads" } : undefined)),
    });
    const { runtime, replies, admit } = runtimeFor(agent, {
      approvers: () => ({ identities: [grant("boss").identity], destination: { externalConversationId: "approvals" } }),
    });
    await admit(message("alice", "deploy please"));
    const cards = () => replies.filter((reply) => reply.card === true);
    assert.deepEqual(labels(cards()[0]), ["Check again", "Deny"]);
    assert.match(cards()[0]?.text ?? "", /^Waiting: tool shell is held by host\. No answer here releases it\. needs two leads\n```/);
    assert.equal((await admit(click(cards()[0], "boss", "Check again"))).status, "accepted");
    assert.deepEqual(runs, []);
    assert.ok(replies.some((reply) => /^Checked again by /.test(reply.text)));
    assert.equal(
      replies.some((reply) => /Approved by/.test(reply.text)),
      false,
    );
    assert.equal(cards().length, 2, "a new card replaces the used one");
    held = false;
    assert.equal((await admit(click(cards()[1], "boss", "Check again"))).status, "accepted");
    assert.equal(runs.length, 1);
    await runtime.stop();
  });
});
