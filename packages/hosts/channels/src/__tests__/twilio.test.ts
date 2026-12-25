import { afterEach, describe, it, setSystemTime } from "bun:test";
import assert from "node:assert/strict";
import { type Agent, createAgent, createMemorySessionStore, providerDone, providerTextDelta } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import {
  type ChannelAdmissionRecord,
  ChannelAuthorizeRequiredError,
  type ChannelInboundEvent,
  ChannelTokenLiteralError,
  createMemoryCheckpointStore,
} from "../index.js";
import { render } from "../render.js";
import { connectTwilio, createTwilioAdapter, parseTwilioWebhook, type TwilioConnectOptions } from "../twilio/index.js";
import { approvalAgent, grant } from "./approval-fixtures.js";
import {
  ACCOUNT,
  ALICE,
  API,
  fakeTwilio,
  MEDIA_SID,
  message,
  report,
  request,
  SMS_SENDER,
  sid,
  TOKEN,
  WA_SENDER,
  WEBHOOK,
} from "./twilio-fixtures.js";

type Fake = ReturnType<typeof fakeTwilio>;
const DAY_MS = 24 * 60 * 60_000;
const alice = { ...grant("alice"), notifications: true };

afterEach(() => {
  setSystemTime();
});

async function connect(agent: Agent, twilio: Fake, options: Partial<TwilioConnectOptions> = {}) {
  const handle = await connectTwilio(agent, {
    accountSid: ACCOUNT,
    authToken: "env:TEST_TWILIO_TOKEN",
    from: [WA_SENDER, SMS_SENDER],
    webhookUrl: WEBHOOK,
    authorize: (input) => (/^(?:whatsapp|sms):\+15551230001$/.test(input.externalActorId) ? alice : false),
    fetch: twilio.fetch,
    ...options,
  });
  const post = async (fields: Record<string, string>) => {
    const { status } = await handle.handleRequest(request(fields));
    await handle.drain();
    return status;
  };
  const notify = async (text: string, notifyId: string, externalConversationId = ALICE) => {
    const admission = await handle.runtime.notify({
      identity: alice.identity,
      connectionId: "twilio-default",
      externalConversationId,
      notifyId,
      text,
    });
    return [admission.status, admission.reason];
  };
  return { handle, post, notify };
}

const limited = (seconds: string) => new Response("{}", { status: 429, headers: { "retry-after": seconds } });

function adapterFor(twilio: Fake, options: Partial<Parameters<typeof createTwilioAdapter>[0]> = {}) {
  const adapter = createTwilioAdapter({
    connectionId: "twilio",
    accountSid: ACCOUNT,
    authToken: async () => TOKEN,
    from: [WA_SENDER, SMS_SENDER],
    webhookUrl: WEBHOOK,
    fetch: twilio.fetch,
    ...options,
  });
  const reply = { connectionId: "twilio", externalConversationId: "sms:+15551230001", kind: "final" as const, text: "hello" };
  return { adapter, reply };
}

async function answering(text: string, image = false) {
  const inputs: unknown[] = [];
  const agent = await createAgent({
    id: "answering",
    model: { provider: "mock", model: "demo", ...(image ? { capabilities: { input: ["text", "image"] } } : {}) },
    slots: { store: createMemorySessionStore() },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate(input) {
            inputs.push(input.messages.at(-1)?.content);
            yield providerTextDelta(text);
            yield providerDone();
          },
        },
      ]),
    ],
  });
  return { agent, inputs };
}

describe("parseTwilioWebhook", () => {
  it("whatsapp_message_becomes_an_inbound_event", () => {
    const fields = message("hello", { WaId: "15551230001", ProfileName: "Alice Display" });
    const { receivedAt, ...event } = parseTwilioWebhook("twilio", new URLSearchParams(fields)) as ChannelInboundEvent;
    assert.ok(receivedAt);
    assert.deepEqual(event, {
      connectionId: "twilio",
      externalConversationId: "whatsapp:+15551230001",
      externalActorId: "whatsapp:+15551230001",
      eventId: fields.MessageSid ?? "",
      text: "hello",
      claims: { platform: "twilio", channel: "whatsapp", waId: "15551230001" },
    });
    const sms = parseTwilioWebhook("twilio", new URLSearchParams(message("hello", { From: "+15551230001", To: SMS_SENDER })));
    assert.equal(sms?.externalConversationId, "sms:+15551230001");
    assert.deepEqual(sms?.claims, { platform: "twilio", channel: "sms" });
  });

  it("takes a WhatsApp user id when the number is hidden, and names the id beside a number", () => {
    const hidden = message("hi", { From: "whatsapp:BR.1A2B3C4D", ExternalUserId: "whatsapp:BR.1A2B3C4D" });
    const event = parseTwilioWebhook("twilio", new URLSearchParams(hidden));
    assert.equal(event?.externalActorId, "whatsapp:BR.1A2B3C4D");
    const shown = parseTwilioWebhook("twilio", new URLSearchParams(message("hi", { ExternalUserId: "whatsapp:BR.1A2B3C4D" })));
    assert.equal(shown?.externalActorId, ALICE);
    assert.equal(shown?.claims?.externalUserId, "BR.1A2B3C4D");
  });

  it("ignores delivery reports, alphanumeric senders and empty messages, and keeps only this account's media", () => {
    const parse = (fields: Record<string, string>) => parseTwilioWebhook("twilio", new URLSearchParams(fields));
    assert.equal(parse(report(sid(1), "failed")), undefined);
    assert.equal(parse(message("hi", { From: "ACME" })), undefined);
    assert.equal(parse(message("")), undefined);
    const media = message("", {
      NumMedia: "3",
      MediaUrl0: `${API}/Messages/${sid(7)}/Media/${MEDIA_SID}`,
      MediaContentType0: "audio/ogg; codecs=opus",
      MediaUrl1: `https://evil.example.test/2010-04-01/Accounts/${ACCOUNT}/Messages/${sid(7)}/Media/${MEDIA_SID}`,
      MediaUrl2: `https://api.twilio.com/2010-04-01/Accounts/AC${"9".repeat(32)}/Messages/${sid(7)}/Media/${MEDIA_SID}`,
    });
    assert.deepEqual(parse(media)?.attachments, [{ kind: "voice", transportFileId: `${sid(7)}/${MEDIA_SID}`, mimeType: "audio/ogg" }]);
  });
});

describe("connectTwilio", () => {
  it("answers on the sender's channel, and ignores other numbers and channels", async () => {
    const { agent } = await answering("**Hi** there");
    const twilio = fakeTwilio();
    const { handle, post } = await connect(agent, twilio);
    assert.equal(await post(message("hello")), 200);
    assert.equal(await post(message("hello", { From: "+15551230001", To: SMS_SENDER })), 200);
    assert.deepEqual(twilio.sends, [
      { From: WA_SENDER, To: ALICE, Body: "*Hi* there", StatusCallback: WEBHOOK },
      { From: SMS_SENDER, To: "+15551230001", Body: "Hi there", StatusCallback: WEBHOOK },
    ]);
    const { auth, url } = twilio.calls[0] ?? {};
    assert.equal(url, `${API}/Messages.json`);
    assert.equal(auth, `Basic ${Buffer.from(`${ACCOUNT}:${TOKEN}`).toString("base64")}`);
    const again = message("hello");
    assert.equal(await post(again), 200);
    assert.equal(await post(again), 200, "a repeated webhook is one message");
    assert.equal(await post(message("hello", { To: "whatsapp:+15550009999" })), 200);
    assert.equal(await post(message("hello", { From: "whatsapp:+15558887777" })), 200, "denied quietly");
    assert.equal(twilio.sends.length, 3);
    await handle.close();
    assert.equal(await post(message("hello")), 503);

    const smsOnly = fakeTwilio();
    const second = await connect(agent, smsOnly, { channels: ["sms"] });
    await second.post(message("hello"));
    assert.equal(smsOnly.sends.length, 0);
    await second.handle.close();
  });

  it("media_is_fetched_only_after_authorization_and_only_from_twilio", async () => {
    const { agent, inputs } = await answering("nice", true);
    const storage = "https://mms.twiliocdn.com/file?Signature=abc";
    let location = storage;
    const twilio = fakeTwilio(({ url }) => {
      if (url.includes("/Media/")) return new Response(null, { status: 307, headers: { location } });
      return url.startsWith("https://api.twilio.com") ? undefined : new Response("png-bytes");
    });
    const { handle, post } = await connect(agent, twilio);
    const mediaUrl = `${API}/Messages/${sid(7)}/Media/${MEDIA_SID}`;
    const picture = (from = ALICE, to = WA_SENDER) =>
      message("look", { From: from, To: to, NumMedia: "1", MediaUrl0: mediaUrl, MediaContentType0: "image/png" });
    await post(picture("whatsapp:+15558887777"));
    assert.equal(twilio.calls.length, 0, "a denied sender's picture is never requested");

    await post(picture());
    const fetched = twilio.calls.filter((call) => !call.url.endsWith("/Messages.json"));
    assert.deepEqual(
      fetched.map((call) => [call.url, call.auth !== null, call.redirect]),
      [
        [mediaUrl, true, "manual"],
        [storage, false, "manual"],
      ],
      "the credentials stay at api.twilio.com",
    );
    assert.deepEqual(inputs.at(-1), [
      { type: "text", text: "look" },
      { type: "image", mimeType: "image/png", data: Buffer.from("png-bytes").toString("base64") },
    ]);

    const runs = inputs.length;
    for (const elsewhere of [
      "https://evil.example.test/x",
      "http://mms.twiliocdn.com/x",
      "https://twiliocdn.com.evil.test/x",
      "https://s3-external-1.amazonaws.com/another-bucket/x",
    ]) {
      location = elsewhere;
      await post(picture());
      assert.ok(!twilio.calls.some((call) => call.url === elsewhere), elsewhere);
    }
    assert.equal(inputs.length, runs, "a picture that cannot be read starts no turn");
    await handle.close();
  });

  it("whatsapp_notify_outside_the_window_needs_a_template", async () => {
    const { agent } = await answering("ok");
    const checkpoints = createMemoryCheckpointStore();
    const twilio = fakeTwilio();
    const audit: ChannelAdmissionRecord[] = [];
    const first = await connect(agent, twilio, { checkpoints, auditRawIds: true, onAdmission: (record) => void audit.push(record) });
    await first.post(message("hello"));
    await first.post(message("hello", { From: "+15551230001", To: SMS_SENDER }));
    assert.deepEqual(await first.notify("Build done", "notice-01"), ["accepted", undefined]);
    assert.equal(twilio.sends.at(-1)?.Body, "Build done");
    await first.handle.close();

    // The time of the last message survives a restart.
    const second = await connect(agent, twilio, { checkpoints, auditRawIds: true, onAdmission: (record) => void audit.push(record) });
    assert.deepEqual(await second.notify("Still open", "notice-02"), ["accepted", undefined]);
    setSystemTime(new Date(Date.now() + DAY_MS + 1_000));
    const sent = twilio.sends.length;
    assert.deepEqual(await second.notify("Too late", "notice-03"), ["denied", "outside_session_window"]);
    assert.equal(twilio.sends.length, sent);
    assert.deepEqual(await second.notify("SMS has no window", "notice-04", "sms:+15551230001"), ["accepted", undefined]);
    await second.handle.close();
    assert.deepEqual([audit.at(-2)?.action, audit.at(-2)?.status], ["notify", "denied"]);

    const contentSid = `HX${"1".repeat(32)}`;
    const third = await connect(agent, twilio, { checkpoints, notifyTemplate: { contentSid, variables: (text) => ({ "1": text }) } });
    assert.deepEqual(await third.notify("By template", "notice-05"), ["accepted", undefined]);
    assert.deepEqual(twilio.sends.at(-1), {
      From: WA_SENDER,
      To: ALICE,
      ContentSid: contentSid,
      ContentVariables: '{"1":"By template"}',
      StatusCallback: WEBHOOK,
    });
    await third.post(message("hello again"));
    assert.deepEqual(await third.notify("Free-form again", "notice-06"), ["accepted", undefined]);
    assert.equal(twilio.sends.at(-1)?.Body, "Free-form again");
    await third.handle.close();
  });

  it("a caller without a grant for notices learns nothing about the window", async () => {
    const { agent } = await answering("ok");
    const { handle, post, notify } = await connect(agent, fakeTwilio(), { authorize: () => grant("alice") });
    await post(message("hello"));
    setSystemTime(new Date(Date.now() + DAY_MS + 1_000));
    assert.deepEqual(await notify("x", "notice-01"), ["denied", "rejected"]);
    await handle.close();
  });

  it("a denied sender writes no window", async () => {
    const { agent } = await answering("ok");
    const checkpoints = createMemoryCheckpointStore();
    const { handle, post } = await connect(agent, fakeTwilio(), { checkpoints });
    const stored = async () => (await checkpoints.listCheckpoints({ namespace: "prism.channels.v1.twilio-window" })).items;
    await post(message("hi", { From: "whatsapp:+15558887777" }));
    assert.equal((await stored()).length, 0);
    await post(message("hi"));
    await post(message("hi"));
    assert.deepEqual(
      (await stored()).map((item) => item.version),
      [1],
      "a lively chat does not write on every message",
    );
    await handle.close();
  });

  it("command_controls_resolve_an_approval", async () => {
    const { agent, runs } = await approvalAgent([{ command: "deploy" }]);
    const twilio = fakeTwilio();
    const { handle, post } = await connect(agent, twilio);
    await post(message("deploy it"));
    const card = twilio.sends[0]?.Body ?? "";
    assert.match(card, /Approval required for tool shell/);
    assert.match(card, /```\n\{\n {2}"command": "deploy"\n\}\n```/);
    assert.ok(card.length <= 1_600);
    const [, token] = /\/approve ([A-Za-z0-9_-]{32,64})/.exec(card) ?? [];
    assert.match(card, /\/deny [A-Za-z0-9_-]{32,64}/);
    await post(message(`/approve ${token}`, { From: "whatsapp:+15558887777" }));
    assert.equal(runs.length, 0, "another number's command decides nothing");
    await post(message(`/approve ${token}`));
    assert.deepEqual(
      runs.map((run) => run.args),
      [{ command: "deploy" }],
    );
    assert.equal(twilio.sends.at(-1)?.Body, "done");
    await post(message(`/approve ${token}`));
    assert.equal(runs.length, 1, "a token works once");
    await handle.close();
  });

  it("failed_status_callback_marks_delivery_failed", async () => {
    const { agent } = await answering(`first ${"word ".repeat(500)}last`);
    const checkpoints = createMemoryCheckpointStore();
    const twilio = fakeTwilio();
    const { handle, post } = await connect(agent, twilio, { checkpoints });
    await post(message("hello"));
    assert.equal(twilio.sends.length, 2);
    const page = () => handle.runtime.listUnresolved({ identity: alice.identity });
    await post(report(sid(1), "delivered"));
    assert.equal((await page()).items.length, 0);
    // A report about any message of the reply counts, and only a signed one.
    const forged = await handle.handleRequest(request(report(sid(1), "undelivered"), { signature: "forged" }));
    assert.equal(forged.status, 403);
    assert.equal((await page()).items.length, 0);
    assert.equal(await post(report(sid(1), "undelivered", { ErrorCode: "63016" })), 200);
    const [item] = (await page()).items;
    assert.equal(item?.replyState, "delivery_failed");
    const [stored] = (await checkpoints.listCheckpoints({ namespace: "prism.channels.v1.reply" })).items;
    assert.equal((stored?.value as { reason?: string } | undefined)?.reason, "twilio_undelivered:63016");
    const again = await handle.runtime.reconcile({
      identity: alice.identity,
      connectionId: "twilio-default",
      operationId: item?.operationId ?? "",
      expectedVersion: item?.version ?? 0,
    });
    assert.equal(again.outcome, "reply_delivered");
    assert.equal(twilio.sends.length, 4);
    await handle.close();
  });

  it("a report that comes before the reply is journaled still counts", async () => {
    const { agent } = await answering("hi");
    let early: Promise<Response> | undefined;
    const twilio = fakeTwilio((_, sends) => {
      early ??= handleRequest(request(report(sid(sends), "failed")));
      return undefined;
    });
    const { handle, post } = await connect(agent, twilio);
    const { handleRequest } = handle;
    await post(message("hello"));
    assert.equal((await early)?.status, 200);
    const { items } = await handle.runtime.listUnresolved({ identity: alice.identity });
    assert.equal(items[0]?.replyState, "delivery_failed");
    await handle.close();
  });

  it("a report during a slow send is written when the reply is journaled", async () => {
    const { agent } = await answering("word ".repeat(500));
    const checkpoints = createMemoryCheckpointStore();
    let early: number | undefined;
    const twilio = fakeTwilio((_, sends) => (sends === 2 ? limited("1") : undefined));
    const { fetch } = twilio;
    twilio.fetch = (async (url: string, init?: RequestInit) => {
      const response = await fetch(url, init);
      if (twilio.sends.length === 2) early = (await handleRequest(request(report(sid(1), "failed")))).status;
      return response;
    }) as typeof globalThis.fetch;
    const { handle, post } = await connect(agent, twilio, { checkpoints });
    const { handleRequest } = handle;
    await post(message("hello"));
    assert.equal(early, 200, "the report does not wait for the rest of the reply");
    assert.equal(twilio.sends.length, 3);
    const stateNow = async () => (await handle.runtime.listUnresolved({ identity: alice.identity })).items[0]?.replyState;
    for (let tries = 0; tries < 100 && (await stateNow()) === undefined; tries += 1) await Bun.sleep(20);
    assert.equal(await stateNow(), "delivery_failed");
    await handle.close();
  });

  it("a report that no reply matches answers 503, so that Twilio can send it again", async () => {
    const { agent } = await answering("ok");
    const { handle, post } = await connect(agent, fakeTwilio());
    const waiting = post(report(sid(99), "failed"));
    await handle.close(); // cuts the waits short
    assert.equal(await waiting, 503);
  });

  it("a late report about an earlier attempt leaves an unknown outcome unknown", async () => {
    const { agent } = await answering("word ".repeat(500));
    let broken = false;
    const twilio = fakeTwilio(() => {
      if (broken) throw new Error("socket closed");
      return undefined;
    });
    const { handle, post } = await connect(agent, twilio);
    await post(message("hello"));
    await post(report(sid(1), "failed"));
    const reconcile = async () => {
      const [item] = (await handle.runtime.listUnresolved({ identity: alice.identity })).items;
      return await handle.runtime.reconcile({
        identity: alice.identity,
        connectionId: "twilio-default",
        operationId: item?.operationId ?? "",
        expectedVersion: item?.version ?? 0,
      });
    };
    broken = true;
    assert.equal((await reconcile()).outcome, "reply_unknown");
    broken = false;
    assert.equal(await post(report(sid(2), "undelivered")), 200);
    assert.equal((await reconcile()).detail, "duplicate_risk");
    assert.equal(twilio.sends.length, 3);
    await handle.close();
  });

  it("auth_token_never_appears_in_events_or_errors", async () => {
    const seen: string[] = [];
    const basic = Buffer.from(`${ACCOUNT}:${TOKEN}`).toString("base64");
    const { agent, inputs } = await answering(`the token is ${TOKEN} or ${basic}`);
    let healthy = false;
    const twilio = fakeTwilio(() => (healthy ? undefined : Response.json({ code: 20003, message: `bad ${TOKEN}` }, { status: 401 })));
    const checkpoints = createMemoryCheckpointStore();
    const { handle, post } = await connect(agent, twilio, { checkpoints, onStateChange: (health) => seen.push(JSON.stringify(health)) });
    await assert.rejects(handle.start(), (error: Error) => {
      seen.push(String(error.stack));
      return /refused the credentials/.test(error.message);
    });
    assert.equal(handle.health().lastError?.code, "ERR_PRISM_CHANNEL_RECEIVER_FAILED");
    await post(message("hello"));
    assert.equal(handle.health().state, "degraded");
    assert.equal(handle.health().lastError?.code, "ERR_PRISM_CHANNEL_AUTH");
    healthy = true;
    await post(message("hello"));
    assert.equal(handle.health().state, "running");
    for (const namespace of ["reply", "operation", "binding", "twilio-window"]) {
      seen.push(JSON.stringify((await checkpoints.listCheckpoints({ namespace: `prism.channels.v1.${namespace}` })).items));
    }
    seen.push(JSON.stringify(twilio.sends), JSON.stringify(inputs), JSON.stringify(handle.runtime.diagnostics()));
    assert.ok(seen.join().includes("the token is"));
    assert.ok(!seen.join().includes(TOKEN));
    assert.ok(!seen.join().includes(basic));
    await handle.close();
    await assert.rejects(connect(agent, twilio, { authToken: TOKEN }), (error: Error) => {
      return error instanceof ChannelTokenLiteralError && !error.message.includes(TOKEN);
    });
  });

  it("an API key signs in to the API while the auth token checks webhooks", async () => {
    process.env.TEST_TWILIO_KEY_SECRET = "twilio-api-key-secret-0123456789";
    const { agent } = await answering("say twilio-api-key-secret-0123456789");
    const twilio = fakeTwilio();
    const key = `SK${"3".repeat(32)}`;
    const { handle, post } = await connect(agent, twilio, { apiKey: { sid: key, secret: "env:TEST_TWILIO_KEY_SECRET" } });
    assert.equal(await post(message("hello")), 200);
    assert.equal(twilio.calls[0]?.auth, `Basic ${Buffer.from(`${key}:twilio-api-key-secret-0123456789`).toString("base64")}`);
    assert.ok(!twilio.sends[0]?.Body?.includes("twilio-api-key-secret"));
    await handle.close();
  });

  it("requires authorize, a sender for every channel and an https webhook URL", async () => {
    const { agent } = await answering("ok");
    const twilio = fakeTwilio();
    await assert.rejects(connect(agent, twilio, { authorize: undefined }), ChannelAuthorizeRequiredError);
    const wrong: Partial<TwilioConnectOptions>[] = [
      { from: WA_SENDER, channels: ["sms"] },
      { from: [SMS_SENDER, "+15550003333"] },
      { from: "ACME" },
      { from: "whatsapp:15550001111" },
      { from: "whatsapp:BR.1A2B3C4D" },
      { from: "15550002222" },
      { from: [] },
      { webhookUrl: "http://bot.example.test/twilio" },
      { accountSid: "AC/../x" },
      { maxMessagesPerReply: 0 },
      { notifyTemplate: { contentSid: "hello", variables: () => ({}) } },
    ];
    for (const options of wrong) await assert.rejects(connect(agent, twilio, options), TypeError, JSON.stringify(options));
    const shortCode = await connect(agent, twilio, { from: "12345" });
    await shortCode.post(message("hello", { From: "+15551230001", To: "12345" }));
    assert.equal(twilio.sends.at(-1)?.From, "12345");
    await shortCode.handle.close();
  });

  it("handleVerified with an event of parseTwilioWebhook opens the 24-hour window", async () => {
    const { agent } = await answering("ok");
    const checkpoints = createMemoryCheckpointStore();
    const twilio = fakeTwilio();
    const { handle } = await connect(agent, twilio, { checkpoints });
    const event = parseTwilioWebhook("twilio-default", new URLSearchParams(message("hi")));
    assert.equal(((await handle.handleVerified(event)) as { status?: string }).status, "accepted");
    await handle.drain();
    assert.deepEqual(
      twilio.sends.map((sent) => sent.Body),
      ["ok"],
    );
    await handle.close();
    const restarted = await connect(agent, twilio, { checkpoints });
    assert.deepEqual(await restarted.notify("Build done", "notice-01"), ["accepted", undefined]);
    await restarted.handle.close();
  });

  it("start fails on every refused credential check", async () => {
    const { agent } = await answering("ok");
    for (const status of [400, 401, 403, 404, 429, 500]) {
      const reports: string[] = [];
      const twilio = fakeTwilio(() => Response.json({ message: `bad ${TOKEN}` }, { status }));
      const { handle } = await connect(agent, twilio, { onStateChange: (health) => reports.push(health.lastError?.code ?? health.state) });
      const isAuth = status === 401 || status === 403;
      await assert.rejects(handle.start(), (error: Error) => {
        assert.match(error.message, isAuth ? /refused the credentials/ : new RegExp(`HTTP ${status}$`));
        return true;
      });
      assert.equal(handle.health().state, "stopped");
      assert.equal(reports.includes("ERR_PRISM_CHANNEL_AUTH"), isAuth);
      await handle.close();
    }
  });

  it("handleVerified takes a parsed webhook, and start checks the credentials", async () => {
    const { agent } = await answering("ok");
    const twilio = fakeTwilio();
    const { handle } = await connect(agent, twilio);
    await handle.start();
    assert.equal(handle.health().state, "running");
    assert.equal(twilio.calls[0]?.url, `${API}/Messages.json?PageSize=1`);
    assert.equal(((await handle.handleVerified(message("hi"))) as { status?: string }).status, "accepted");
    await handle.drain();
    assert.equal(twilio.sends.length, 1);
    await handle.close();
  });
});

describe("Twilio sends", () => {
  it("retries 429 and 5xx, and not past the cap", async () => {
    const twilio = fakeTwilio((_, sends) => {
      if (sends === 1) return limited("0");
      return sends === 2 ? new Response("", { status: 503, headers: { "retry-after": "0" } }) : undefined;
    });
    const { adapter, reply } = adapterFor(twilio);
    assert.deepEqual(await adapter.send(reply), { delivered: true, messageId: sid(3) });
    const capped = fakeTwilio(() => limited("3600"));
    const over = adapterFor(capped);
    assert.deepEqual(await over.adapter.send(over.reply), { delivered: false, reason: "twilio_rate_limited:retry_after_3600s" });
    assert.equal(capped.sends.length, 1);
  });

  it("a refused send says why, and an uncertain one throws", async () => {
    const refusal = (status: number, code?: number) => () => Response.json({ code, message: "to +15551230001" }, { status });
    for (const [respond, reason] of [
      [refusal(401, 20003), "twilio_unauthorized"],
      [refusal(400, 21610), "twilio_api_error:21610"],
      [refusal(400, 63016), "outside_session_window"],
      [refusal(404), "twilio_api_error"],
    ] as const) {
      const { adapter, reply } = adapterFor(fakeTwilio(respond));
      assert.deepEqual(await adapter.send(reply), { delivered: false, reason });
    }
    const partial = adapterFor(fakeTwilio((_, sends) => (sends === 1 ? undefined : new Response("{}", { status: 400 }))));
    await assert.rejects(partial.adapter.send({ ...partial.reply, text: "word ".repeat(500) }), /outcome unknown/);
    const broken = adapterFor({
      ...fakeTwilio(),
      fetch: (async () => {
        throw new Error("socket closed");
      }) as unknown as typeof fetch,
    });
    await assert.rejects(broken.adapter.send(broken.reply), /outcome unknown/);
  });

  it("a long reply stops at the message limit and says so", async () => {
    const twilio = fakeTwilio();
    const { adapter, reply } = adapterFor(twilio);
    const result = await adapter.send({ ...reply, text: "some words here ".repeat(3_000) });
    assert.equal(twilio.sends.length, 10);
    assert.equal(result.messageId?.split(",").length, 10);
    assert.ok(twilio.sends.every((sent) => (sent.Body?.length ?? 0) <= 1_600));
    assert.ok(twilio.sends.at(-1)?.Body?.endsWith("…[truncated]"));
    const more = fakeTwilio();
    const raised = adapterFor(more, { maxMessagesPerReply: 40 });
    await raised.adapter.send({ ...raised.reply, text: "some words here ".repeat(3_000) });
    assert.ok(more.sends.length > 10 && !more.sends.at(-1)?.Body?.includes("[truncated]"));
  });

  it("reply commands survive a cut, and files are reported as not sent", async () => {
    const twilio = fakeTwilio();
    const { adapter, reply } = adapterFor(twilio, { maxMessagesPerReply: 2 });
    const token = "t".repeat(43);
    const controls = [{ label: "Yes", value: `q:${token}:0` }];
    await adapter.send({ ...reply, kind: "notice", text: "word ".repeat(2_000), controls });
    assert.equal(twilio.sends.length, 2);
    assert.equal(twilio.sends[1]?.Body, `Reply /answer ${token} 0 (Yes)`);
    const single = fakeTwilio();
    const one = adapterFor(single, { maxMessagesPerReply: 1 });
    for (const text of ["word ".repeat(2_000), "word ".repeat(318), "short"])
      await one.adapter.send({ ...reply, kind: "notice", text, controls });
    assert.equal(single.sends.length, 3, "one message each, also with commands");
    assert.ok(single.sends.every(({ Body = "" }) => Body.length <= 1_600 && Body.endsWith(`\n\nReply /answer ${token} 0 (Yes)`)));
    assert.deepEqual(
      single.sends.map(({ Body }) => Body?.includes("…[truncated]")),
      [true, true, false],
    );
    assert.deepEqual(await adapter.send({ ...reply, controls: [{ label: "x", value: "nonsense" }] }), {
      delivered: false,
      reason: "invalid_controls",
    });
    const file = { kind: "image" as const, bytes: Buffer.from("png"), mimeType: "image/png", fileName: "a.png" };
    assert.equal((await adapter.send({ ...reply, files: [file] })).reason, "files_failed:1");
    assert.equal(twilio.sends.at(-1)?.Body, "[1 file could not be sent.]");
  });

  it("writes Markdown for WhatsApp", () => {
    assert.equal(render("whatsapp", "# Plan\n\nUse **bold**, _italic_ and `a<b`."), "*Plan*\n\nUse *bold*, _italic_ and `a<b`.");
    assert.equal(render("whatsapp", "```ts\na < b\n```"), "```\na < b\n```");
    assert.equal(render("whatsapp", "> quoted\n\n[docs](https://x.test/?a=1&b=2)"), "> quoted\n\ndocs (https://x.test/?a=1&b=2)");
  });
});
