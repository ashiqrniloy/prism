import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { Agent } from "@arnilo/prism";
import {
  type ChannelAdmissionRecord,
  ChannelAuthorizeRequiredError,
  ChannelTokenLiteralError,
  createMemoryCheckpointStore,
} from "../index.js";
import { render, renderPieces } from "../render.js";
import { cardUnits, teamsCard } from "../teams/cards.js";
import { connectTeams, createTeamsAdapter, parseTeamsActivity, type TeamsConnectOptions } from "../teams/index.js";
import { approvalAgent, grant } from "./approval-fixtures.js";
import {
  ALICE,
  APP_ID,
  activity,
  BOB,
  BOT_ID,
  CHANNEL,
  channelMessage,
  fakeMicrosoft,
  jwt,
  PASSWORD,
  request,
  SERVICE_URL,
  TENANT,
} from "./teams-fixtures.js";

type Json = Record<string, unknown>;

async function connect(agent: Agent, microsoft: ReturnType<typeof fakeMicrosoft>, options: Partial<TeamsConnectOptions> = {}) {
  const handle = await connectTeams(agent, {
    appId: APP_ID,
    appPassword: "env:TEST_TEAMS_PASSWORD",
    tenantId: TENANT,
    authorize: (input) => (input.externalActorId === `${TENANT}:${ALICE}` ? grant("alice") : false),
    fetch: microsoft.fetch,
    ...options,
  });
  const post = async (body: Json) => {
    const { status } = await handle.handleRequest(request(body));
    await handle.drain();
    return status;
  };
  return { handle, post };
}

function cardOf(body: Json | undefined) {
  const content = (body?.attachments as { content: { body: Json[] } }[] | undefined)?.[0]?.content.body ?? [];
  const actions = content.flatMap((item) => (item.actions as { title: string; data: Json }[] | undefined) ?? []);
  const text = content.flatMap((item) => ((item.inlines as { text: string }[] | undefined) ?? []).map((run) => run.text)).join("\n");
  return { text, button: (title: string) => actions.find((action) => action.title === title)?.data };
}

function adapterFor(respond?: (n: number) => Response | undefined, options: Json = {}) {
  let n = 0;
  const microsoft = fakeMicrosoft({ respond: () => respond?.(n++) });
  const adapter = createTeamsAdapter({
    connectionId: "teams",
    appId: APP_ID,
    appPassword: async () => PASSWORD,
    tenantId: TENANT,
    fetch: microsoft.fetch,
    ...options,
  });
  const reply = { connectionId: "teams", externalConversationId: `${TENANT}:a:personal-1`, kind: "final" as const, text: "hello" };
  const learn = () => adapter.receiveVerified(activity("hi"), async () => ({ status: "accepted" }));
  return { adapter, microsoft, reply, learn };
}

describe("parseTeamsActivity", () => {
  it("message_activity_becomes_an_inbound_event_keyed_by_aad_object_id", () => {
    const event = parseTeamsActivity("teams", channelMessage("!new please"));
    assert.equal(event?.externalActorId, `${TENANT}:${ALICE}`);
    assert.equal(event?.externalConversationId, `${TENANT}:${CHANNEL}`);
    assert.equal(event?.threadId, "1700");
    assert.equal(event?.text, "/new please");
    assert.deepEqual(event?.claims, { platform: "teams", tenantId: TENANT, conversationType: "channel" });
    assert.ok(!JSON.stringify(event).includes("Alice Display"));
    assert.equal(parseTeamsActivity("teams", activity("hi", { from: { id: "29:x", name: "Alice" } })), undefined);
  });

  it("keeps mentions of others, and ignores channel talk that is not for the bot", () => {
    const entities = [
      { type: "mention", text: "<at>Bot</at>", mentioned: { id: BOT_ID } },
      { type: "mention", text: "<at>Bo</at>", mentioned: { id: "29:bo" } },
    ];
    assert.equal(parseTeamsActivity("teams", channelMessage("ask <at>Bo</at>", "1", { entities }))?.text, "ask <at>Bo</at>");
    const talk = channelMessage("lunch?", "1", { entities: [] });
    assert.equal(parseTeamsActivity("teams", talk), undefined);
    assert.equal(parseTeamsActivity("teams", talk, { followUps: "thread" })?.followUp, true);
    assert.equal(parseTeamsActivity("teams", activity("x", { type: "conversationUpdate" })), undefined);
  });

  it("one message id in two conversations gives two event ids, and a redelivery the same one", () => {
    const first = channelMessage("hi", "1", { id: "1700" });
    const ids = [first, first, channelMessage("hi", "2", { id: "1700" })].map((body) => parseTeamsActivity("teams", body)?.eventId);
    assert.equal(ids[0], ids[1]);
    assert.notEqual(ids[0], ids[2]);
  });

  it("names pictures by position and skips the HTML copy of the text", () => {
    const attachments = [
      { contentType: "text/html", content: "<p>hi</p>" },
      { contentType: "image/*", contentUrl: "https://smba.example.test/secret-image" },
      { contentType: "application/vnd.microsoft.teams.file.download.info", name: "plan.pdf", content: { downloadUrl: "https://x.test/y" } },
    ];
    const event = parseTeamsActivity("teams", activity("", { id: "77", attachments }));
    assert.deepEqual(event?.attachments, [
      { kind: "image", transportFileId: "77:1" },
      { kind: "document", transportFileId: "77:2", fileName: "plan.pdf" },
    ]);
  });
});

describe("Teams sends", () => {
  it("reply_goes_only_to_a_vouched_service_url", async () => {
    const { agent } = await approvalAgent([]);
    const microsoft = fakeMicrosoft();
    const { handle, post } = await connect(agent, microsoft);
    const evil = "https://attacker.example.test/";
    assert.equal(await post(channelMessage("hi")), 200);
    assert.equal((await handle.handleRequest(request(channelMessage("hi", "1700", { serviceUrl: evil })))).status, 401);
    await post(channelMessage("again"));
    const target = `${SERVICE_URL}v3/conversations/${encodeURIComponent(`${CHANNEL};messageid=1700`)}/activities`;
    assert.deepEqual([...new Set(microsoft.posts.map((sent) => sent.url))], [target]);
    assert.equal(microsoft.posts[0]?.auth, "Bearer connector-token-1-0123456789");
    await handle.close();
  });

  it("an address longer than an event id, and its thread, survive a restart", async () => {
    const checkpoints = createMemoryCheckpointStore();
    const long = `19:${"x".repeat(400)}@thread.v2`;
    const conversation = { id: `${long};messageid=9`, conversationType: "channel", tenantId: TENANT };
    const { agent } = await approvalAgent([]);
    const first = await connect(agent, fakeMicrosoft(), { checkpoints });
    assert.equal(await first.post(channelMessage("hi", "9", { conversation })), 200);
    await first.handle.close();
    const externalConversationId = parseTeamsActivity("t", channelMessage("hi", "9", { conversation }))?.externalConversationId ?? "";
    assert.match(externalConversationId, /:sha256:[0-9a-f]{64}$/);
    const microsoft = fakeMicrosoft();
    const second = await connect(agent, microsoft, {
      checkpoints,
      authorize: () => ({ ...grant("alice"), notifications: true }),
    });
    const notice = { identity: grant("alice").identity, connectionId: "teams-default", externalConversationId, threadId: "9" };
    const admission = await second.handle.runtime.notify({ ...notice, notifyId: "notice-0001", text: "Build *done*" });
    await second.handle.drain();
    assert.equal(admission.status, "accepted");
    assert.ok(microsoft.posts[0]?.url.includes(encodeURIComponent(`${long};messageid=9`)));
    assert.deepEqual(microsoft.posts[0]?.body, { type: "message", text: "Build *done*", textFormat: "plain" });
    await second.handle.close();
    const empty = await connect(agent, fakeMicrosoft(), { authorize: () => ({ ...grant("alice"), notifications: true }) });
    const lost = await empty.handle.runtime.notify({ ...notice, notifyId: "notice-0002", text: "x" });
    assert.deepEqual([lost.status, lost.reason], ["denied", "rejected"]);
    await empty.handle.close();
  });

  it("a denied sender writes no address", async () => {
    const checkpoints = createMemoryCheckpointStore();
    const { agent } = await approvalAgent([]);
    const { handle, post } = await connect(agent, fakeMicrosoft(), { checkpoints });
    const from = { id: "29:bob", aadObjectId: BOB };
    assert.equal(await post(activity("hi", { from })), 200);
    const stored = async () => (await checkpoints.listCheckpoints({ namespace: "prism.channels.v1.teams-address" })).items.length;
    assert.equal(await stored(), 0);
    await post(activity("hi"));
    await post(activity("hi again"));
    assert.equal(await stored(), 1);
    await handle.close();
  });

  it("retry_after_is_capped", async () => {
    const refused = (seconds: string) => new Response("{}", { status: 429, headers: { "retry-after": seconds } });
    const capped = adapterFor(() => refused("3600"));
    await capped.learn();
    const started = Date.now();
    assert.deepEqual(await capped.adapter.send(capped.reply), { delivered: false, reason: "teams_rate_limited:retry_after_3600s" });
    assert.equal(capped.microsoft.posts.length, 1);
    const waited = adapterFor((n) =>
      n === 0 ? refused("0") : n === 1 ? new Response("", { status: 502, headers: { "retry-after": "0" } }) : undefined,
    );
    await waited.learn();
    assert.deepEqual(await waited.adapter.send(waited.reply), { delivered: true, messageId: "m3" });
    assert.ok(Date.now() - started < 1_000);
  });

  it("a refused send says why, and an uncertain one throws", async () => {
    for (const [status, reason] of [
      [401, "teams_unauthorized"],
      [403, "teams_forbidden"],
      [413, "teams_message_too_large"],
      [404, "teams_api_error"],
    ] as const) {
      const { adapter, reply, learn } = adapterFor(() => new Response("", { status }));
      await learn();
      assert.deepEqual(await adapter.send(reply), { delivered: false, reason });
    }
    const broken = adapterFor(() => new Response("", { status: 500 }));
    await broken.learn();
    await assert.rejects(broken.adapter.send(broken.reply), /outcome unknown/);
    // The first message landed, so a refused second one is not a clean failure.
    const partial = adapterFor((n) => (n === 0 ? undefined : new Response("", { status: 403 })));
    await partial.learn();
    await assert.rejects(partial.adapter.send({ ...partial.reply, text: "word ".repeat(8_000) }), /outcome unknown/);
  });

  it("a send with a refused token is repeated once with a new one", async () => {
    const { adapter, microsoft, reply, learn } = adapterFor((n) => (n === 0 ? new Response("", { status: 401 }) : undefined));
    await learn();
    assert.equal((await adapter.send(reply)).delivered, true);
    assert.equal(microsoft.posts[1]?.auth, "Bearer connector-token-2-0123456789");
  });

  it("a failed token request is repeated", async () => {
    // Every token is due for renewal at once, as after an idle hour.
    const answers = [200, 503, 200];
    const microsoft = fakeMicrosoft({
      token: () => {
        const status = answers.shift() ?? 503;
        return Response.json({ access_token: "short-connector-token", expires_in: 1 }, { status });
      },
    });
    const { adapter, reply, learn } = adapterFor(undefined, { fetch: microsoft.fetch });
    await learn();
    assert.equal((await adapter.send(reply)).delivered, true);
    assert.deepEqual([microsoft.tokenRequests(), microsoft.posts.length], [3, 1]);
    const sending = adapter.send(reply);
    while (microsoft.tokenRequests() < 4) await Bun.sleep(5);
    await adapter.stop();
    assert.deepEqual(await sending, { delivered: false, reason: "teams_token_unavailable" });
  });

  it("pictures go along as data URLs, and other files are reported", async () => {
    const { adapter, microsoft, reply, learn } = adapterFor();
    await learn();
    const file = { kind: "image" as const, bytes: Buffer.from("png"), mimeType: "image/png", fileName: "a.png" };
    const pdf = { kind: "document" as const, bytes: Buffer.from("pdf"), mimeType: "application/pdf", fileName: "a.pdf" };
    assert.deepEqual(await adapter.send({ ...reply, files: [file, pdf] }), { delivered: true, messageId: "m1", reason: "files_failed:1" });
    assert.deepEqual(microsoft.posts[1]?.body.attachments, [
      { contentType: "image/png", contentUrl: "data:image/png;base64,cG5n", name: "a.png" },
    ]);
    assert.equal(microsoft.posts[2]?.body.text, "[1 file could not be sent.]");
  });
});

describe("Teams rendering", () => {
  it("writes Markdown for Teams", () => {
    assert.equal(render("teams", "# Plan\n\nUse **bold**, _italic_ and `a<b`."), "**Plan**  \n  \nUse **bold**, *italic* and `a<b`.");
    assert.equal(render("teams", "```ts\nif (a < b) {\n  go();\n}\n```\ndone"), "```ts\nif (a < b) {\n  go();\n}\n```  \ndone");
    assert.equal(render("teams", "> quoted\nafter"), ">quoted  \n\nafter");
    assert.equal(render("teams", "[docs](https://x.test/a_b?c=1&copy=2)"), "[docs](https://x.test/a%5Fb?c=1&amp;copy=2)");
  });

  it("model text cannot form HTML, images, mentions or math", () => {
    const out = render(
      "teams",
      'a <img src="https://evil.test/x"> ![p](https://evil.test/y) <at>Bob</at> costs $5 and $6, snake_case \\*x\\*',
    );
    assert.ok(!/<|!\[|\$|\*/.test(out), out);
    assert.ok(out.includes("snake_case"));
    assert.ok(out.includes("&lt;at&gt;Bob&lt;/at&gt;"));
    // A fence inside code would end it, so such code is text.
    assert.ok(!render("teams", '````\n```\n<img src="https://evil.test/x">\n````').includes("<img"));
  });

  it("every message fits its limit", () => {
    const text = `${"**bold** <tag> _x_ $1 ".repeat(200)}\n\`\`\`js\n${"const a = `x` < 1;\n".repeat(200)}\`\`\`\n${"[l](https://x.test/(a)) ".repeat(100)}`;
    const pieces = renderPieces("teams", text, 1_000);
    assert.ok(pieces.length > 5);
    for (const piece of pieces) assert.ok(piece.text.length <= 1_000, String(piece.text.length));
  });

  it("a card shows its arguments as written, spaces included", () => {
    const text = 'Approval required.\n```\n{\n  "command": "**rm**  -rf [x](https://a.test)"\n}\n```';
    const card = cardOf({ attachments: [teamsCard(text, [{ label: "Deny", value: "p:d:x" }])] });
    assert.equal(card.text.replaceAll("\u00a0", " "), 'Approval required.\n{\n  "command": "**rm**  -rf [x](https://a.test)"\n}');
    assert.ok(card.text.includes("**rm**\u00a0 -rf"));
    assert.ok(cardUnits(text) > text.length);
    assert.ok(!JSON.stringify(teamsCard(text, [])).includes('"TextBlock"'), "a TextBlock would format the arguments");
  });
});

describe("connectTeams", () => {
  it("adaptive_card_submit_resolves_an_approval", async () => {
    const { agent, runs } = await approvalAgent([{ command: "deploy" }]);
    const microsoft = fakeMicrosoft();
    const audit: ChannelAdmissionRecord[] = [];
    const { handle, post } = await connect(agent, microsoft, { onAdmission: (record) => void audit.push(record), auditRawIds: true });
    assert.equal(await post(channelMessage("deploy it")), 200);
    const card = cardOf(microsoft.posts[0]?.body);
    assert.match(card.text, /Approval required for tool shell/);
    assert.match(card.text, /"command": "deploy"/);
    const value = card.button("Allow once");
    assert.ok(value);
    const click = channelMessage("", "1700", { text: undefined, entities: undefined, value, replyToId: "m1" });
    assert.equal(await post({ ...click, id: "f:0", from: { id: "29:bob", aadObjectId: BOB } }), 200);
    assert.equal(runs.length, 0, "another member's click decides nothing");
    assert.equal(await post(click), 200);
    assert.deepEqual(
      runs.map((run) => run.args),
      [{ command: "deploy" }],
    );
    assert.equal(microsoft.posts.at(-1)?.body.text, "done");
    assert.equal(microsoft.posts.at(-1)?.body.textFormat, "extendedmarkdown");
    assert.deepEqual(
      audit.map((record) => `${record.action}:${record.status}`),
      ["message:accepted", "approval:denied", "approval:accepted"],
    );
    await handle.close();
  });

  it("a named approver answers a card that started a thread of its own", async () => {
    const { agent, runs } = await approvalAgent([{ command: "deploy" }]);
    const microsoft = fakeMicrosoft();
    const approvals = "19:approvals@thread.tacv2";
    const inApprovals = (text: string, thread: string, user: string, extra: Json = {}) =>
      channelMessage(text, thread, {
        id: `f:${thread}`,
        from: { id: "29:x", aadObjectId: user },
        conversation: { id: `${approvals};messageid=${thread}`, conversationType: "channel", isGroup: true, tenantId: TENANT },
        ...extra,
      });
    const { handle, post } = await connect(agent, microsoft, {
      authorize: ({ externalActorId }) => grant(externalActorId.endsWith(BOB) ? "boss" : "alice"),
      approvers: () => ({ identities: [grant("boss").identity], destination: { externalConversationId: `${TENANT}:${approvals}` } }),
    });
    // The bot learns the channel's address from a message in it.
    await post(inApprovals("/help", "800", BOB));
    await post(channelMessage("deploy it"));
    const card = microsoft.posts.map((sent) => sent.body).find((body) => JSON.stringify(body).includes("prismControl"));
    const value = cardOf(card).button("Allow once");
    assert.ok(value);
    const click = { text: undefined, entities: undefined, value };
    await post(inApprovals("", "900", ALICE, click));
    assert.equal(runs.length, 0, "the requester was not named");
    await post(inApprovals("", "901", BOB, click));
    assert.equal(runs.length, 1);
    await handle.close();
  });

  it("the arguments decide whether a card can allow: a long one is counted as Teams counts it", async () => {
    const { agent } = await approvalAgent([Object.fromEntries(Array.from({ length: 200 }, (_, n) => [`k${n}`, "v"]))]);
    const microsoft = fakeMicrosoft();
    const { handle, post } = await connect(agent, microsoft);
    await post(activity("go"));
    const card = cardOf(microsoft.posts[0]?.body);
    assert.equal(card.button("Allow once"), undefined);
    assert.ok(card.button("Deny"));
    await handle.close();
  });

  it("app_password_never_appears_in_events_or_errors", async () => {
    const seen: string[] = [];
    const { agent } = await approvalAgent([]);
    const refusal = () => Response.json({ error: "invalid_client", error_description: `bad secret ${PASSWORD}` }, { status: 401 });
    let healthy = false;
    const microsoft = fakeMicrosoft({
      token: () => (healthy ? Response.json({ access_token: "late-connector-token-0123456789", expires_in: 3600 }) : refusal()),
    });
    const { handle, post } = await connect(agent, microsoft, { onStateChange: (health) => seen.push(JSON.stringify(health)) });
    await assert.rejects(handle.start(), (error: Error) => !String(error.stack).includes(PASSWORD));
    assert.equal(handle.health().state, "stopped");
    assert.equal(await post(activity("hi")), 503, "nothing runs while no reply could be sent");
    assert.equal(handle.health().lastError?.code, "ERR_PRISM_CHANNEL_AUTH");
    healthy = true;
    assert.equal(await post(activity("hi")), 200);
    assert.equal(handle.health().state, "running");
    assert.ok(seen.length >= 3);
    assert.ok(!seen.join().includes(PASSWORD));
    assert.ok(!JSON.stringify(microsoft.posts.map((sent) => sent.body)).includes(PASSWORD));
    await handle.close();
    await assert.rejects(connect(agent, microsoft, { appPassword: PASSWORD }), (error: Error) => {
      assert.ok(error instanceof ChannelTokenLiteralError);
      return !error.message.includes(PASSWORD);
    });
  });

  it("a reply that repeats the access token is journaled without it", async () => {
    const checkpoints = createMemoryCheckpointStore();
    const { agent } = await approvalAgent([{ note: "connector-token-1-0123456789" }]);
    const microsoft = fakeMicrosoft();
    const { handle, post } = await connect(agent, microsoft, { checkpoints });
    await post(activity("go"));
    assert.equal(microsoft.posts.length, 1);
    assert.ok(!JSON.stringify(microsoft.posts[0]?.body).includes("connector-token-1"));
    assert.ok(
      !JSON.stringify((await checkpoints.listCheckpoints({ namespace: "prism.channels.v1.reply" })).items).includes("connector-token-1"),
    );
    await handle.close();
  });

  it("requires authorize and GUID ids, answers invokes with 501, and refuses events after close", async () => {
    const { agent } = await approvalAgent([]);
    const microsoft = fakeMicrosoft();
    await assert.rejects(connect(agent, microsoft, { authorize: undefined }), ChannelAuthorizeRequiredError);
    await assert.rejects(connect(agent, microsoft, { tenantId: "common/../x" }), TypeError);
    const { handle } = await connect(agent, microsoft);
    assert.equal((await handle.handleRequest(request(activity("", { type: "invoke", name: "x" }), jwt()))).status, 501);
    await handle.start();
    assert.equal(handle.health().state, "running");
    await handle.close();
    assert.equal((await handle.handleRequest(request(activity("hi")))).status, 503);
  });
});
