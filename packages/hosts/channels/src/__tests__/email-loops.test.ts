import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createEmailAdapter } from "../email/index.js";
import { approvalAgent, grant } from "./approval-fixtures.js";
import { AGENT, connect, mail, PASS, recordingTransport } from "./email-fixtures.js";

describe("mail loops", () => {
  it("auto_submitted_and_bulk_mail_is_dropped", async () => {
    const { agent } = await approvalAgent([]);
    let asked = 0;
    const { handle, deliver, sent } = await connect(agent, {
      authorize: () => {
        asked += 1;
        return grant("alice");
      },
    });
    const automatic: Record<string, string>[] = [
      { "Auto-Submitted": "auto-replied" },
      { "auto-submitted": "Auto-Generated (vacation); x=y" },
      { Precedence: "bulk" },
      { Precedence: "List" },
      { Precedence: "junk" },
      { "List-Id": "<team.lists.example.com>" },
      { "Return-Path": "<>" },
      { From: `Me <${AGENT.toUpperCase()}>` },
    ];
    for (const headers of automatic) assert.equal(await deliver(mail("Out of office", headers)), undefined, JSON.stringify(headers));
    assert.deepEqual([asked, sent.length], [0, 0]);
    assert.equal((await deliver(mail("hi", { "Auto-Submitted": "no", Precedence: "first-class" })))?.status, "accepted");
    assert.equal(sent.length, 1);
    await handle.close();
  });

  it("a mail the agent sent is dropped when it comes back", async () => {
    const { agent } = await approvalAgent([]);
    const { handle, deliver, sent } = await connect(agent);
    await deliver(mail("hi"));
    assert.equal(await deliver((sent[0]?.mime ?? "").replace(`From: ${AGENT}`, "From: alice@example.com")), undefined);
    assert.equal(sent.length, 1);
    await handle.close();
  });

  it("reply_rate_per_sender_is_bounded", async () => {
    const { agent } = await approvalAgent([]);
    const { handle, deliver, sent } = await connect(agent, {
      maxRepliesPerSenderPerHour: 2,
      authorize: (input) => grant(input.externalActorId),
    });
    // A new thread each time: the bound is on the address.
    for (let index = 0; index < 4; index += 1) await deliver(mail(`ping ${index}`));
    assert.equal(sent.length, 2);
    await deliver(mail("hi", { From: "bob@example.com" }));
    assert.equal(sent.length, 3);
    await handle.close();
  });

  it("the default bound is 20 replies an hour", async () => {
    const { sent, transport } = recordingTransport();
    const adapter = createEmailAdapter({ connectionId: "mail", address: AGENT, transport });
    let externalConversationId = "";
    await adapter.receiveVerified({ raw: mail("hi"), authenticated: PASS }, async (event) => {
      externalConversationId = event.externalConversationId;
    });
    const reply = { connectionId: "mail", externalConversationId, kind: "final" as const, text: "hello" };
    for (let index = 0; index < 20; index += 1) assert.equal((await adapter.send(reply)).delivered, true);
    assert.deepEqual(await adapter.send(reply), { delivered: false, reason: "email_reply_rate_limited" });
    assert.equal(sent.length, 20);
  });
});
