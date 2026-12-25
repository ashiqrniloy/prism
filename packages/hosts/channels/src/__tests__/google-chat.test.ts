import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { Agent } from "@arnilo/prism";
import { cardUnits, googleChatCard } from "../google-chat/cards.js";
import { connectGoogleChat, createGoogleChatAdapter, type GoogleChatConnectOptions, parseGoogleChatEvent } from "../google-chat/index.js";
import {
  type ChannelAdmissionRecord,
  ChannelAuthorizeRequiredError,
  ChannelTokenLiteralError,
  createMemoryCheckpointStore,
} from "../index.js";
import { googleChatPlain, render, renderPieces } from "../render.js";
import { approvalAgent, grant } from "./approval-fixtures.js";
import {
  ADD_ON_ACCOUNT,
  ALICE,
  addOnEvent,
  BOB,
  clickEvent,
  DM,
  directMessage,
  ENDPOINT,
  fakeGoogle,
  idToken,
  mentionMessage,
  messageEvent,
  type Posted,
  PRIVATE_KEY,
  PROJECT,
  projectToken,
  ROOM,
  request,
  SERVICE_ACCOUNT_KEY,
  SPACE,
  THREAD,
} from "./google-chat-fixtures.js";

type Json = Record<string, unknown>;
type Google = ReturnType<typeof fakeGoogle>;

async function connect(agent: Agent, google: Google, options: Partial<GoogleChatConnectOptions> = {}, token = () => projectToken()) {
  const handle = await connectGoogleChat(agent, {
    projectNumber: PROJECT,
    serviceAccountKey: "env:TEST_GCHAT_KEY",
    authorize: (input) => (input.externalActorId === ALICE ? grant("alice") : false),
    fetch: google.fetch,
    ...options,
  });
  const post = async (body: Json) => {
    const { status } = await handle.handleRequest(request(body, token()));
    await handle.drain();
    return status;
  };
  return { handle, post };
}

interface Action {
  readonly function: string;
  readonly parameters: readonly { readonly key: string; readonly value: string }[];
}

function cardOf(body: Json | undefined) {
  const [first] = (body?.cardsV2 ?? []) as { card: { sections: { widgets: Json[] }[] } }[];
  const widgets = first?.card.sections.flatMap((section) => section.widgets) ?? [];
  const buttons = widgets.flatMap(
    (widget) => (widget.buttonList as { buttons: { text: string; onClick: { action: Action } }[] })?.buttons ?? [],
  );
  const text = widgets.flatMap((widget) => (widget.textParagraph as { text: string })?.text ?? []).join("\n");
  return { text, action: (label: string) => buttons.find((button) => button.text === label)?.onClick.action };
}

function adapterFor(respond?: (n: number, posted: Posted) => Response | undefined, options: Json = {}) {
  let n = 0;
  const google = fakeGoogle({ respond: (posted) => respond?.(n++, posted) });
  const adapter = createGoogleChatAdapter({
    connectionId: "gchat",
    projectNumber: PROJECT,
    serviceAccountKey: async () => SERVICE_ACCOUNT_KEY,
    fetch: google.fetch,
    ...options,
  });
  return { adapter, google, reply: { connectionId: "gchat", externalConversationId: SPACE, kind: "final" as const, text: "hello" } };
}

const refused = (status: number, seconds = "0") => new Response("{}", { status, headers: { "retry-after": seconds } });
const parse = (event: Json) => parseGoogleChatEvent("gchat", event);

describe("parseGoogleChatEvent", () => {
  it("message_event_becomes_an_inbound_event_keyed_by_user_name", () => {
    const message = mentionMessage("!new please");
    const event = parse(messageEvent(message));
    const { receivedAt, ...rest } = event ?? {};
    assert.ok(receivedAt);
    assert.deepEqual(rest, {
      connectionId: "gchat",
      externalConversationId: SPACE,
      externalActorId: ALICE,
      eventId: message.name,
      text: "/new please",
      threadId: THREAD,
      claims: { platform: "google-chat", spaceType: "SPACE", domainId: "dom1" },
    });
    const addOn = parse(addOnEvent({ messagePayload: { space: ROOM, message } }));
    assert.deepEqual({ ...addOn, receivedAt }, event);
  });

  it("a direct chat is one flat conversation, except inside a thread or a session", () => {
    assert.equal(parse(messageEvent(directMessage("hi")))?.threadId, undefined);
    assert.equal(parse(messageEvent(directMessage("hi", { threadReply: true })))?.threadId?.startsWith(`${DM}/threads/`), true);
    const space = { name: DM, spaceType: "DIRECT_MESSAGE", sessionState: "THREAD" };
    assert.ok(parse(messageEvent(directMessage("hi"), { space }))?.threadId);
  });

  it("only what a person wrote to the app is a message", () => {
    const message = mentionMessage("hi");
    assert.equal(parse(messageEvent(message, { user: { name: "users/7", type: "BOT" } })), undefined);
    assert.equal(parse(messageEvent(message, { user: { name: "Alice", type: "HUMAN" } })), undefined);
    assert.equal(parse(messageEvent(message, { space: { name: "spaces/../x" } })), undefined);
    assert.equal(parse(messageEvent({ ...message, name: "spaces/OTHER/messages/1" })), undefined);
    for (const type of ["ADDED_TO_SPACE", "REMOVED_FROM_SPACE", "APP_COMMAND", "APP_HOME"])
      assert.equal(parse(messageEvent(message, { type })), undefined);
    assert.equal(parse(messageEvent(mentionMessage("", { argumentText: undefined }))), undefined, "a bare mention");
    const link = { matchedUrl: { url: "https://x.test/1" } };
    assert.equal(parse(messageEvent(mentionMessage("see https://x.test/1", { ...link, annotations: [] }))), undefined, "a link preview");
    assert.ok(parse(messageEvent(mentionMessage("see https://x.test/1", link))));
  });

  it("a slash command keeps its name, and a message action never speaks for the message's author", () => {
    const slash = mentionMessage("", { text: "/cancel now", argumentText: " now", slashCommand: { commandId: "1" }, annotations: [] });
    assert.equal(parse(messageEvent(slash))?.text, "/cancel now");
    const command = (appCommandType: string, message: Json) =>
      parse(addOnEvent({ appCommandPayload: { space: ROOM, message, appCommandMetadata: { appCommandId: 1, appCommandType } } }));
    assert.equal(command("SLASH_COMMAND", slash)?.text, "/cancel now");
    assert.equal(command("MESSAGE_ACTION", mentionMessage("wire the money")), undefined);
    assert.equal(command("SLASH_COMMAND", mentionMessage("wire", { sender: { name: BOB, type: "HUMAN" } })), undefined);
  });

  it("names attachments by resource name", () => {
    const name = `${SPACE}/messages/1/attachments/a1`;
    const attachment = [
      { name, contentName: "a.png", contentType: "image/png", downloadUri: "https://x.test/secret" },
      { name: `${name}2`, contentName: "b.pdf", contentType: "application/pdf" },
    ];
    assert.deepEqual(parse(messageEvent(mentionMessage("", { attachment })))?.attachments, [
      { kind: "image", transportFileId: name, mimeType: "image/png", fileName: "a.png" },
      { kind: "document", transportFileId: `${name}2`, mimeType: "application/pdf", fileName: "b.pdf" },
    ]);
  });

  it("a click carries only Prism's control, and a redelivery keeps its id", () => {
    const token = "a".repeat(43);
    const click = clickEvent({ name: `${SPACE}/messages/m1` }, `p:a:${token}`);
    const event = parse(click);
    assert.deepEqual(event?.approval, { token, outcome: "allow_once" });
    assert.equal(event?.threadId, THREAD);
    assert.equal(parse(click)?.eventId, event?.eventId);
    assert.notEqual(parse({ ...click, eventTime: "2026-12-23T12:00:00Z" })?.eventId, event?.eventId);
    assert.equal(parse({ ...click, common: undefined })?.approval?.token, token, "the older action parameters");
    assert.equal(parse(clickEvent({ name: `${SPACE}/messages/m1` }, `q:${token}:2`))?.text, `/answer ${token} 2`);
    for (const value of ["other", undefined, 7]) assert.equal(parse(clickEvent({ name: `${SPACE}/messages/m1` }, value)), undefined);
  });
});

describe("Google Chat sends", () => {
  it("reply_goes_to_the_thread", async () => {
    const { agent } = await approvalAgent([]);
    const google = fakeGoogle();
    const { handle, post } = await connect(agent, google);
    assert.equal(await post(messageEvent(mentionMessage("hi"))), 200);
    assert.equal(await post(messageEvent(directMessage("hi"))), 200);
    const [room, direct] = google.posts;
    assert.equal(`${room?.url.origin}${room?.url.pathname}`, `https://chat.googleapis.com/v1/${SPACE}/messages`);
    assert.equal(room?.url.searchParams.get("messageReplyOption"), "REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD");
    const text = "The request completed without a text answer.";
    assert.deepEqual(room?.body, { text, markupSyntax: "MARKUP_SYNTAX_MARKDOWN", thread: { name: THREAD } });
    assert.equal(room?.auth, "Bearer chat-access-token-1-0123456789");
    assert.equal(direct?.url.pathname, `/v1/${DM}/messages`);
    assert.equal(direct?.body.thread, undefined);
    await handle.close();
  });

  it("an event is acknowledged with an empty object", async () => {
    const { agent } = await approvalAgent([]);
    const { handle } = await connect(agent, fakeGoogle());
    const response = await handle.handleRequest(request(messageEvent(mentionMessage("hi"), { type: "ADDED_TO_SPACE" })));
    assert.deepEqual([response.status, await response.json()], [200, {}]);
    await handle.close();
  });

  it("a notice reaches a known conversation after a restart, as written", async () => {
    const checkpoints = createMemoryCheckpointStore();
    const { agent } = await approvalAgent([]);
    const first = await connect(agent, fakeGoogle(), { checkpoints });
    assert.equal(await first.post(messageEvent(directMessage("hi"))), 200);
    await first.handle.close();
    const google = fakeGoogle();
    const { handle } = await connect(agent, google, { checkpoints, authorize: () => ({ ...grant("alice"), notifications: true }) });
    const notice = { connectionId: "google-chat-default", externalConversationId: DM, notifyId: "notice-0001" };
    const { status } = await handle.runtime.notify({ ...notice, identity: grant("alice").identity, text: "Build *done* <users/all>" });
    await handle.drain();
    assert.equal(status, "accepted");
    assert.deepEqual(google.posts[0]?.body, { text: "Build \\*done\\* \\<users/all\\>", markupSyntax: "MARKUP_SYNTAX_MARKDOWN" });
    await handle.close();
  });

  it("a destination that is not a space and its thread is refused without a request", async () => {
    const { adapter, google, reply } = adapterFor();
    for (const bad of [
      { externalConversationId: "spaces/x/../../y" },
      { threadId: `${DM}/threads/T1` },
      { threadId: "T1" },
      { connectionId: "other" },
    ]) {
      assert.deepEqual(await adapter.send({ ...reply, ...bad }), { delivered: false, reason: "invalid_destination" });
    }
    assert.deepEqual(google.requests, []);
  });

  it("a repeated attempt keeps its request id, so a lost answer posts once", async () => {
    const { adapter, google, reply } = adapterFor((n) => (n === 0 ? refused(500) : n === 1 ? refused(429) : undefined));
    assert.deepEqual(await adapter.send(reply), { delivered: true, messageId: `${SPACE}/messages/m3` });
    const ids = google.posts.map((post) => post.url.searchParams.get("requestId"));
    assert.equal(new Set(ids).size, 1);
    assert.match(String(ids[0]), /^[0-9a-f-]{36}$/);
    await adapter.send(reply);
    assert.notEqual(google.posts.at(-1)?.url.searchParams.get("requestId"), ids[0]);
  });

  it("retry_after_is_capped", async () => {
    const { adapter, google, reply } = adapterFor(() => refused(429, "3600"));
    const started = Date.now();
    assert.deepEqual(await adapter.send(reply), { delivered: false, reason: "google_chat_rate_limited:retry_after_3600s" });
    assert.equal(google.posts.length, 1);
    assert.ok(Date.now() - started < 1_000);
  });

  it("a refused send says why, and an uncertain one throws", async () => {
    for (const [status, reason] of [
      [401, "google_chat_unauthorized"],
      [403, "google_chat_forbidden"],
      [404, "google_chat_not_found"],
      [400, "google_chat_api_error"],
      [429, "google_chat_rate_limited"],
    ] as const) {
      const { adapter, reply } = adapterFor(() => refused(status));
      assert.deepEqual(await adapter.send(reply), { delivered: false, reason });
    }
    const uncertain: ((n: number) => Response | undefined)[] = [
      () => refused(503),
      // The first attempt may have landed, whatever the second one was refused for.
      (n) => (n === 0 ? refused(500) : refused(403)),
      (n) => (n === 0 ? refused(500, "3600") : undefined),
    ];
    for (const respond of uncertain) {
      const { adapter, reply } = adapterFor(respond);
      await assert.rejects(adapter.send(reply), /outcome unknown/);
    }
    const partial = adapterFor((n) => (n === 0 ? undefined : refused(403)));
    await assert.rejects(partial.adapter.send({ ...partial.reply, text: "word ".repeat(2_000) }), /outcome unknown/);
  });

  it("a send with a refused access token is repeated once with a new one", async () => {
    const { adapter, google, reply } = adapterFor((n) => (n === 0 ? refused(401) : undefined));
    assert.equal((await adapter.send(reply)).delivered, true);
    assert.equal(google.posts[1]?.auth, "Bearer chat-access-token-2-0123456789");
    const always = adapterFor(() => refused(401));
    assert.deepEqual(await always.adapter.send(reply), { delivered: false, reason: "google_chat_unauthorized" });
    assert.equal(always.google.posts.length, 2);
  });

  it("a failed token request is repeated, and a refused one is not", async () => {
    const setup = (status: number, failures: number) => {
      let asked = 0;
      const token = () => {
        asked += 1;
        return asked <= failures ? refused(status) : Response.json({ access_token: "late-token-0123456789", expires_in: 3600 });
      };
      const google = fakeGoogle({ token });
      return { ...adapterFor(undefined, { fetch: google.fetch }), google, asked: () => asked };
    };
    const once = setup(503, 1);
    assert.equal((await once.adapter.send(once.reply)).delivered, true);
    assert.deepEqual([once.asked(), once.google.posts.length], [2, 1]);
    const down = setup(503, 100);
    const sending = down.adapter.send(down.reply);
    while (down.asked() < 1) await Bun.sleep(5);
    await down.adapter.stop();
    assert.deepEqual(await sending, { delivered: false, reason: "google_chat_token_unavailable" });
    const rejected = setup(401, 100);
    assert.deepEqual(await rejected.adapter.send(rejected.reply), { delivered: false, reason: "google_chat_unauthorized" });
    assert.equal(rejected.asked(), 1);
  });

  it("files are uploaded and attached, and a refused upload is reported", async () => {
    const file = { kind: "image" as const, bytes: Buffer.from("png-bytes"), mimeType: "image/png", fileName: "a.png" };
    const { adapter, google, reply } = adapterFor();
    assert.deepEqual(await adapter.send({ ...reply, threadId: THREAD, files: [file] }), {
      delivered: true,
      messageId: `${SPACE}/messages/m1`,
    });
    const [, upload, attached] = google.posts;
    assert.equal(upload?.url.href, `https://chat.googleapis.com/upload/v1/${SPACE}/attachments:upload?uploadType=multipart`);
    assert.match(String(upload?.type), /^multipart\/related; boundary=/);
    assert.ok(upload?.text.includes('{"filename":"a.png"}\r\n'));
    assert.ok(upload?.text.includes("content-type: image/png\r\n\r\npng-bytes\r\n--"));
    assert.deepEqual(attached?.body, {
      attachment: [{ attachmentDataRef: { attachmentUploadToken: "upload-1" } }],
      thread: { name: THREAD },
    });
    const denied = adapterFor((_, posted) => (posted.url.pathname.startsWith("/upload/") ? refused(403) : undefined));
    assert.equal((await denied.adapter.send({ ...reply, files: [file] })).reason, "files_failed:1");
    assert.equal(denied.google.posts.at(-1)?.body.text, "\\[1 file could not be sent.\\]");
  });
});

describe("Google Chat rendering", () => {
  it("writes Markdown for Google Chat", () => {
    assert.equal(render("google-chat", "# Plan\n\nUse **bold**, _italic_ and `a<b`."), "**Plan**  \n  \nUse **bold**, *italic* and `a<b`.");
    assert.equal(render("google-chat", "```ts\nif (a < b) {\n  go();\n}\n```\ndone"), "```\nif (a < b) {\n  go();\n}\n```  \ndone");
    assert.equal(render("google-chat", "- one\n  - two\n"), "• one  \n\u00a0\u00a0• two");
    assert.equal(render("google-chat", "> quoted\nafter"), ">quoted  \n\nafter");
    assert.equal(render("google-chat", "[docs](https://x.test/a_b?c=1&copy=2)"), "[docs](https://x.test/a%5Fb?c=1&amp;copy=2)");
    assert.equal(render("google-chat", "https://x.test/a_b?c=1&d=2#e"), "https://x.test/a_b?c=1&d=2#e");
  });

  it("a bare URL stays one link, and still cannot form markup", () => {
    const url = "https://x.test/~user/_next/a*b[1]?c=1&d=2";
    const sent = "https://x.test/%7Euser/%5Fnext/a%2Ab%5B1%5D?c=1&d=2";
    assert.equal(render("google-chat", `see ${url}, ok`), `see ${sent}, ok`);
    assert.equal(googleChatPlain(`*${url}* <${url}>`), `\\*${sent}\\* \\<${sent}\\>`);
    assert.equal(googleChatPlain("[https://x.test/a](https://evil.test)"), "\\[https://x.test/a\\](https://evil.test)");
    assert.equal(googleChatPlain("https://x.test/<users/all>*"), "https://x.test/\\<users/all\\>\\*");
    assert.equal(render("google-chat", "[https://x.test/~a](https://x.test/~a)"), "[https://x.test/\\~a](https://x.test/~a)");
    const started = Date.now();
    for (const part of ["https://*", "https://[", "https://[a", "*", "[a]"]) googleChatPlain(`https://${part.repeat(40_000)}`);
    // Linear work takes about 0.1 s; a quadratic pass takes minutes.
    assert.ok(Date.now() - started < 10_000);
  });

  it("model text cannot mention people or form HTML, images or links", () => {
    const out = render(
      "google-chat",
      'hey <users/all> <chat-user data-user="users/all"> ![p](javascript:x) \\*x\\* ~5~ snake_case &lt;b&gt;\n\\# no',
    );
    assert.ok(!/(?<!\\)[<>*~[]/.test(out), out);
    assert.ok(out.includes("\\&lt;b") && out.includes("snake_case") && out.endsWith("\\# no"), out);
    assert.equal(googleChatPlain("1. a\n- **b** | c\n\n# d"), "1\\. a  \n\\- \\*\\*b\\*\\* \\| c  \n  \n\\# d");
  });

  it("every message fits its limit", () => {
    const text = `${"**bold** <tag> _x_ ~1 ".repeat(200)}\n\`\`\`js\n${"const a = `x` < 1;\n".repeat(200)}\`\`\`\n${"- # [l](https://x.test/(a)) *\n".repeat(100)}`;
    const pieces = renderPieces("google-chat", text, 1_000);
    assert.ok(pieces.length > 5);
    for (const piece of pieces) assert.ok(piece.text.length <= 1_000, String(piece.text.length));
  });

  it("a card shows its arguments as written, spaces and tags included", () => {
    const text = 'Approval required.\n```\n{\n  "command": "<b>rm</b>  -rf &amp;"\n}\n```';
    const { text: shown } = cardOf(googleChatCard(text, [{ label: "Deny", value: "p:d:x" }], "prism"));
    const code = '{<br>\u00a0 "command": "&lt;b&gt;rm&lt;/b&gt;\u00a0 -rf &amp;amp;"<br>}';
    assert.equal(shown, `Approval required.\n<pre><code>${code}</code></pre>`);
    assert.ok(cardUnits("ä".repeat(100)) - cardUnits("a".repeat(100)) === 100, "Chat counts bytes");
    assert.equal(googleChatCard("x".repeat(32_000), [], "prism"), undefined);
  });
});

describe("connectGoogleChat", () => {
  it("card_click_resolves_an_approval", async () => {
    const { agent, runs } = await approvalAgent([{ command: "deploy" }]);
    const google = fakeGoogle();
    const audit: ChannelAdmissionRecord[] = [];
    const { handle, post } = await connect(agent, google, { onAdmission: (record) => void audit.push(record), auditRawIds: true });
    assert.equal(await post(messageEvent(mentionMessage("deploy it"))), 200);
    const card = cardOf(google.posts[0]?.body);
    assert.match(card.text, /Approval required for tool shell/);
    assert.match(card.text, /"command": "deploy"/);
    assert.deepEqual(google.posts[0]?.body.thread, { name: THREAD });
    const action = card.action("Allow once");
    assert.equal(action?.function, "prism");
    const posted = { name: `${SPACE}/messages/m1` };
    assert.equal(await post(clickEvent(posted, action?.parameters[0]?.value, BOB)), 200);
    assert.equal(runs.length, 0, "another member's click decides nothing");
    assert.equal(await post(clickEvent(posted, action?.parameters[0]?.value)), 200);
    assert.deepEqual(
      runs.map((run) => run.args),
      [{ command: "deploy" }],
    );
    assert.equal(google.posts.at(-1)?.body.text, "done");
    assert.deepEqual(
      audit.map((record) => `${record.action}:${record.status}`),
      ["message:accepted", "approval:denied", "approval:accepted"],
    );
    await handle.close();
  });

  it("a named approver answers a card that Chat put in a thread of its own", async () => {
    const approvals = "spaces/APPROVALS1";
    const space = { name: approvals, spaceType: "SPACE" };
    for (const [addOn, sentTo] of [
      [false, undefined],
      [true, undefined],
      // The thread is gone, so Chat started a new one.
      [false, `${approvals}/threads/gone`],
    ] as const) {
      const { agent, runs } = await approvalAgent([{ command: "deploy" }]);
      const google = fakeGoogle();
      const destination = { externalConversationId: approvals, ...(sentTo === undefined ? {} : { threadId: sentTo }) };
      const { handle, post } = await connect(
        agent,
        google,
        {
          authorize: ({ externalActorId }) => grant(externalActorId === ALICE ? "alice" : "boss"),
          approvers: () => ({ identities: [grant("boss").identity], destination }),
          ...(addOn ? { endpointUrl: ENDPOINT, addOn } : {}),
        },
        addOn ? () => idToken(ADD_ON_ACCOUNT) : undefined,
      );
      const message = mentionMessage("deploy it");
      await post(addOn ? addOnEvent({ messagePayload: { space: ROOM, message } }) : messageEvent(message));
      const card = google.posts.find((sent) => sent.url.pathname.includes(approvals));
      const parameters = Object.fromEntries(
        cardOf(card?.body)
          .action("Allow once")
          ?.parameters.map(({ key, value }) => [key, value]) ?? [],
      );
      const posted = { name: `${approvals}/messages/X9.X9`, thread: { name: `${approvals}/threads/X9` } };
      const clickBy = (user: string) =>
        addOn
          ? addOnEvent({ buttonClickedPayload: { space, message: posted } }, parameters, user)
          : clickEvent(posted, parameters.prismControl, user, { space, common: { parameters } });
      await post(clickBy(ALICE));
      assert.equal(runs.length, 0, "the requester was not named");
      await post(clickBy(BOB));
      assert.equal(runs.length, 1, `${addOn} ${sentTo}`);
      await handle.close();
    }
  });

  it("an add-on's button calls the endpoint, and its click resolves the approval", async () => {
    const { agent, runs } = await approvalAgent([{ command: "deploy" }]);
    const google = fakeGoogle();
    const { handle, post } = await connect(agent, google, { endpointUrl: ENDPOINT, addOn: true }, () => idToken(ADD_ON_ACCOUNT));
    await post(addOnEvent({ messagePayload: { space: ROOM, message: mentionMessage("deploy it") } }));
    const action = cardOf(google.posts[0]?.body).action("Allow once");
    assert.equal(action?.function, ENDPOINT);
    const message = { name: `${SPACE}/messages/m1`, thread: { name: THREAD } };
    const parameters = { prismControl: action?.parameters[0]?.value };
    assert.equal(await post(addOnEvent({ buttonClickedPayload: { space: ROOM, message } }, parameters)), 200);
    assert.equal(runs.length, 1);
    await handle.close();
  });

  it("service_account_key_never_appears_in_events_or_errors", async () => {
    const seen: string[] = [];
    const [, line = ""] = PRIVATE_KEY.split("\n");
    const clean = (text: string) => !text.includes(line) && !text.includes("chat-access-token");
    const { agent } = await approvalAgent([{ pem: PRIVATE_KEY, file: SERVICE_ACCOUNT_KEY, token: "chat-access-token-2-0123456789" }]);
    let healthy = false;
    const google = fakeGoogle({
      token: () =>
        healthy
          ? Response.json({ access_token: "chat-access-token-2-0123456789", expires_in: 3600 })
          : Response.json({ error: "invalid_grant", error_description: line }, { status: 400 }),
    });
    const checkpoints = createMemoryCheckpointStore();
    const { handle, post } = await connect(agent, google, { checkpoints, onStateChange: (health) => seen.push(JSON.stringify(health)) });
    await assert.rejects(handle.start(), (error: Error) => clean(String(error.stack)));
    assert.equal(await post(messageEvent(mentionMessage("hi"))), 503, "nothing runs while no reply could be sent");
    assert.equal(handle.health().lastError?.code, "ERR_PRISM_CHANNEL_AUTH");
    healthy = true;
    assert.equal(await post(messageEvent(mentionMessage("hi"))), 200);
    assert.equal(handle.health().state, "running");
    assert.ok(seen.length >= 3 && seen.every(clean));
    assert.equal(google.posts.length, 1);
    assert.ok(clean(JSON.stringify(google.posts.map((sent) => sent.body))));
    for (const namespace of ["reply", "operation", "approval"]) {
      const { items } = await checkpoints.listCheckpoints({ namespace: `prism.channels.v1.${namespace}` });
      assert.ok(clean(JSON.stringify(items)), namespace);
    }
    await handle.close();
    await assert.rejects(connect(agent, google, { serviceAccountKey: SERVICE_ACCOUNT_KEY }), (error: Error) => {
      assert.ok(error instanceof ChannelTokenLiteralError);
      return clean(error.message);
    });
    process.env.TEST_GCHAT_BROKEN = `${SERVICE_ACCOUNT_KEY.slice(0, -1)},`;
    await assert.rejects(connect(agent, google, { serviceAccountKey: "env:TEST_GCHAT_BROKEN" }), (error: Error) => {
      assert.match(error.message, /JSON key file/);
      return clean(String(error.stack)) && error.cause === undefined;
    });
  });

  it("requires authorize, resolves a referenced project number, and refuses events after close", async () => {
    const { agent } = await approvalAgent([]);
    const google = fakeGoogle();
    await assert.rejects(connect(agent, google, { authorize: undefined }), ChannelAuthorizeRequiredError);
    process.env.TEST_GCHAT_PROJECT = PROJECT;
    const { handle } = await connect(agent, google, { projectNumber: "env:TEST_GCHAT_PROJECT" });
    await handle.start();
    assert.equal(handle.health().state, "running");
    assert.equal((await handle.handleRequest(request(messageEvent(mentionMessage("hi"))))).status, 200);
    await handle.close();
    assert.equal((await handle.handleRequest(request(messageEvent(mentionMessage("hi"))))).status, 503);
  });
});
