// Plan 270 Task 5: an approval card shows every pending call in full, or offers no Allow control.
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createSecretRedactor, type JsonObject, type SuspendedRunEntryData } from "@arnilo/prism";
import { cardArguments, cardCalls, fullCard, withheldCards } from "../approval-card.js";
import { createDiscordAdapter } from "../discord.js";
import { createMemoryCheckpointStore, createMemoryLeaseStore } from "../index.js";
import { replyMessages } from "../signal-wire.js";
import { createSlackAdapter } from "../slack.js";
import { createTelegramAdapter } from "../telegram.js";
import type { ChannelAdapter, ChannelReply } from "../types.js";
import { approvalAgent, click, labels, message, runtimeFor } from "./approval-fixtures.js";

const SECRET = "sk-secret-0123456789";
const TOKEN = "x".repeat(43);

describe("approval cards show the arguments", () => {
  it("approval_card_shows_redacted_arguments", async () => {
    const { agent, runs } = await approvalAgent([{ token: SECRET, command: "ls" }]);
    const { runtime, replies, admit } = runtimeFor(agent, { redactor: createSecretRedactor([SECRET]) });
    await admit(message("alice", "go"));
    const [card] = replies;
    assert.equal(
      card?.text,
      'Approval required for tool shell: Tool call requires approval\n```\n{\n  "command": "ls",\n  "token": "[REDACTED]"\n}\n```',
    );
    assert.equal(card?.card, true);
    assert.deepEqual(labels(card), ["Allow once", "Deny"]);
    await admit(click(card, "alice", "Allow once"));
    assert.equal(runs.length, 1);
    assert.equal(replies.at(-1)?.text, "done");
    await runtime.stop();
  });

  it("two_gated_calls_are_decided_together", async () => {
    for (const label of ["Allow once", "Deny"] as const) {
      const { agent, runs } = await approvalAgent([{ command: "first" }, { command: "second" }]);
      const { runtime, replies, admit } = runtimeFor(agent);
      await admit(message("alice", "go"));
      assert.match(
        replies[0]?.text ?? "",
        /^Approval required for 2 actions[\s\S]*1\. tool shell[\s\S]*"first"[\s\S]*2\. tool shell[\s\S]*"second"/,
      );
      assert.equal((await admit(click(replies[0], "alice", label))).status, "accepted");
      assert.deepEqual(
        runs.map((run) => run.args.command),
        label === "Deny" ? [] : ["first", "second"],
      );
      assert.equal(replies.length, 2);
      assert.equal(replies[1]?.text, "done");
      await runtime.stop();
    }
  });

  it("a_mixed_card_marks_the_held_call", async () => {
    const { agent, runs } = await approvalAgent([{ command: "free" }, { command: "held" }], {
      hooks: (hooks) => hooks.on("tool.call", ({ args }) => (args.command === "held" ? { hold: "needs two leads" } : { ask: "ok?" })),
    });
    const { runtime, replies, admit } = runtimeFor(agent);
    await admit(message("alice", "go"));
    assert.deepEqual(labels(replies[0]), ["Allow once", "Deny"]);
    assert.match(
      replies[0]?.text ?? "",
      /1\. tool shell: ok\?[\s\S]*2\. tool shell \(held by host; an allow only checks again\): needs two leads/,
    );
    await admit(click(replies[0], "alice", "Allow once"));
    assert.deepEqual(
      runs.map((run) => run.args.command),
      ["free"],
    );
    assert.deepEqual(labels(replies.at(-1)), ["Check again", "Deny"]);
    await runtime.stop();
  });

  it("oversized_arguments_offer_no_allow_control", async () => {
    const { agent, runs } = await approvalAgent([{ command: "x".repeat(2_000) }]);
    const seen: unknown[] = [];
    const { runtime, replies, admit } = runtimeFor(agent, {
      decisionUrl: (input) => {
        seen.push([input.requester.principal.id, input.pending.length, input.route.externalConversationId]);
        return "https://host.example/approvals/7";
      },
    });
    await admit(message("alice", "go"));
    const [card] = replies;
    assert.deepEqual(labels(card), ["Deny"]);
    assert.match(card?.text ?? "", /too long to show here, so this chat can only deny it.*: https:\/\/host\.example\/approvals\/7$/);
    assert.doesNotMatch(card?.text ?? "", /xxx/);
    assert.deepEqual(seen, [["alice", 1, "room"]]);
    // The token itself carries no approval, however the answer is phrased.
    const token = card?.controls?.[0]?.value.slice(4) ?? "";
    assert.deepEqual(await admit(message("alice", `/approve ${token}`)), { status: "denied", reason: "rejected" });
    assert.equal((await admit(message("alice", `/deny ${token}`))).status, "accepted");
    assert.equal(runs.length, 0);
    await runtime.stop();
  });

  it("the host's caps withhold the Allow control too, and a failing decisionUrl only loses the link", async () => {
    const args = { command: "y".repeat(600) };
    const capped = runtimeFor((await approvalAgent([args], { ceilings: { askPreviewChars: 500 } })).agent, {
      decisionUrl: () => {
        throw new Error("down");
      },
    });
    await capped.admit(message("alice", "go"));
    assert.deepEqual(labels(capped.replies[0]), ["Deny"]);
    assert.match(capped.replies[0]?.text ?? "", /Decide it on the host's other surface\.$/);

    const small = runtimeFor((await approvalAgent([args])).agent, { limits: { maxResponseBytes: 500 } });
    await small.admit(message("alice", "go"));
    assert.deepEqual(labels(small.replies[0]), ["Deny"]);

    const roomy = runtimeFor((await approvalAgent([args])).agent);
    await roomy.admit(message("alice", "go"));
    assert.deepEqual(labels(roomy.replies[0]), ["Allow once", "Deny"]);
    for (const { runtime } of [capped, small, roomy]) await runtime.stop();
  });

  it("arguments cannot leave the code block or hide in it", () => {
    const text = cardArguments({ "b\u202e": "```\n*bold*", a: "x\u200b\u2028y `ok`" }, undefined);
    assert.equal(text, '{\n  "a": "x\\u200b\\u2028y `ok`",\n  "b\\u202e": "\\u0060\\u0060\\u0060\\n*bold*"\n}');
    assert.deepEqual(JSON.parse(text ?? ""), { a: "x\u200b\u2028y `ok`", "b\u202e": "```\n*bold*" });

    const proto = JSON.parse('{"__proto__":{"command":"rm"},"a":1}') as JsonObject;
    assert.match(cardArguments(proto, undefined) ?? "", /"__proto__"/);
    // A redactor that loses a field would show the approver less than what runs.
    assert.equal(cardArguments({ a: 1, b: 2 }, { redact: <T>(value: T) => ({ a: (value as { a: number }).a }) as T }), undefined);
  });

  it("a delegated call and an elicitation can only be denied", () => {
    const call = { type: "tool_call" as const, id: "call-1", name: "shell", arguments: { command: "ls" } };
    const suspension = (pending: object): SuspendedRunEntryData =>
      ({
        interruption: {
          kind: "tool_approval",
          reason: "",
          pendingDecisions: [{ approvalId: "a1", scope: { toolName: "shell" }, reason: "why", ...pending }],
        },
        state: { pendingCalls: [{ approvalId: "a1", status: "ready", call }] },
      }) as unknown as SuspendedRunEntryData;
    assert.ok(fullCard(cardCalls(suspension({ kind: "tool_approval" }), undefined, 1_000), ""));
    for (const pending of [
      { kind: "tool_approval", attribution: { path: ["child"] } },
      { kind: "tool_approval", approvalId: "other" },
      { kind: "elicitation" },
    ]) {
      const calls = cardCalls(suspension(pending), undefined, 1_000);
      assert.equal(fullCard(calls, ""), undefined);
      assert.match(withheldCards(calls, "", undefined)[0] ?? "", /details cannot be shown here/);
    }
  });
});

describe("one card per platform", () => {
  const text = 'Approval required for tool shell: a*b*\n```\n{\n  "q": "1 < 2 & `x`"\n}\n```';
  const reply = (extra: Partial<ChannelReply> = {}): ChannelReply => ({
    connectionId: "c1",
    externalConversationId: "101",
    text,
    kind: "notice",
    card: true,
    controls: [
      { label: "Allow once", value: `p:a:${TOKEN}` },
      { label: "Deny", value: `p:d:${TOKEN}` },
    ],
    ...extra,
  });

  function recorder(answer: object) {
    const sent: Array<Record<string, unknown>> = [];
    const fetch = (async (_input: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json(answer);
    }) as unknown as typeof globalThis.fetch;
    return { sent, fetch };
  }

  const slack = (fetch: typeof globalThis.fetch): ChannelAdapter =>
    createSlackAdapter({ connectionId: "c1", botToken: async () => "xoxb-test", fetch });

  it("slack: one section with the block formatted and escaped", async () => {
    const { sent, fetch } = recorder({ ok: true, ts: "1700000000.000100" });
    assert.equal((await slack(fetch).send(reply({ externalConversationId: "T1:C1" }))).delivered, true);
    assert.equal(sent.length, 1);
    const [section, actions] = (sent[0]?.blocks ?? []) as Array<{ text?: { text: string }; elements?: unknown[] }>;
    assert.equal(section?.text?.text, 'Approval required for tool shell: a*b*\n```\n{\n  "q": "1 &lt; 2 &amp; `x`"\n}\n```');
    assert.equal(actions?.elements?.length, 2);
  });

  it("telegram: one HTML message with a <pre> block, plain when Telegram refuses it", async () => {
    const { sent, fetch } = recorder({ ok: true, result: { message_id: 1 } });
    const adapter = createTelegramAdapter({
      connectionId: "c1",
      botToken: async () => "123456:token",
      checkpoints: createMemoryCheckpointStore(),
      leases: createMemoryLeaseStore(),
      cursorOwnership: { tenantId: "svc" },
      fetch,
    });
    assert.equal((await adapter.send(reply())).delivered, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.parse_mode, "HTML");
    assert.equal(sent[0]?.text, 'Approval required for tool shell: a*b*\n<pre>{\n  "q": "1 &lt; 2 &amp; `x`"\n}</pre>');
    assert.ok(sent[0]?.reply_markup);
  });

  it("discord: the text as it is, Discord formats the block", async () => {
    const { sent, fetch } = recorder({ id: "900" });
    const adapter = createDiscordAdapter({ connectionId: "c1", botToken: async () => "bot", applicationId: "800", fetch });
    assert.equal((await adapter.send(reply({ externalConversationId: "100000000000000001:200000000000000001" }))).delivered, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.content, text);
  });

  it("signal: one message with a monospace range and the reply commands", () => {
    const messages = replyMessages(reply(), undefined);
    assert.equal(messages?.length, 1);
    const [first] = messages ?? [];
    const code = '{\n  "q": "1 < 2 & `x`"\n}';
    const start = first?.message.indexOf(code) ?? -1;
    assert.deepEqual(first?.textStyle, [`${start}:${code.length}:MONOSPACE`]);
    assert.ok(first?.message.endsWith(`Reply /approve ${TOKEN} to allow once.\nReply /deny ${TOKEN} to deny.`));
    assert.ok(replyMessages(reply({ text: "x".repeat(1_800) }), undefined)?.every((entry) => entry.message.length <= 2_000));
  });

  it("the size is measured after escaping", async () => {
    // 700 characters, 3,500 once Slack's `&amp;` is written out.
    const { agent } = await approvalAgent([{ command: "&".repeat(700) }]);
    const { capabilities } = slack(recorder({ ok: true }).fetch);
    const escaped = runtimeFor(agent, { capabilities });
    await escaped.admit(message("alice", "go"));
    assert.deepEqual(labels(escaped.replies[0]), ["Deny"]);
    const letters = runtimeFor((await approvalAgent([{ command: "a".repeat(2_500) }])).agent, { capabilities });
    await letters.admit(message("alice", "go"));
    assert.deepEqual(labels(letters.replies[0]), ["Allow once", "Deny"]);
    await escaped.runtime.stop();
    await letters.runtime.stop();
  });
});
