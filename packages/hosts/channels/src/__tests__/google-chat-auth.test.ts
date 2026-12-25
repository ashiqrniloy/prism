import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createGoogleChatAdapter, type GoogleChatAdapterOptions } from "../google-chat/index.js";
import type { ChannelInboundEvent } from "../types.js";
import {
  ADD_ON_ACCOUNT,
  addOnEvent,
  CHAT_ACCOUNT,
  directMessage,
  ENDPOINT,
  fakeGoogle,
  idToken,
  mentionMessage,
  messageEvent,
  PROJECT,
  projectToken,
  request,
  SERVICE_ACCOUNT_KEY,
} from "./google-chat-fixtures.js";

function setup(options: Partial<GoogleChatAdapterOptions> = {}, google = fakeGoogle()) {
  const events: ChannelInboundEvent[] = [];
  const adapter = createGoogleChatAdapter({
    connectionId: "gchat",
    projectNumber: PROJECT,
    serviceAccountKey: async () => SERVICE_ACCOUNT_KEY,
    fetch: google.fetch,
    ...options,
  });
  const receive = async (event: ChannelInboundEvent) => {
    events.push(event);
    return { status: "accepted" };
  };
  const status = async (input: Request) => (await adapter.handleRequest(input, receive)).status;
  return { adapter, events, google, status, receive };
}

const event = () => messageEvent(mentionMessage("hi"));

describe("Google Chat request authorization", () => {
  it("unsigned_google_chat_event_is_refused", async () => {
    const { events, google, status } = setup();
    assert.equal(await status(new Request(ENDPOINT, { method: "POST", body: JSON.stringify(event()) })), 401);
    assert.equal(await status(request(event(), "not.a.jwt")), 401);
    assert.equal(await status(request(event(), projectToken({}, { forged: true }))), 401);
    const [head, body] = projectToken().split(".");
    assert.equal(await status(request(event(), `${head}.${body}.AAAA`)), 401);
    for (const header of [{ alg: "none" }, { alg: "HS256" }, { kid: "chat-2" }, { kid: undefined }]) {
      assert.equal(await status(request(event(), projectToken({}, { header }))), 401, JSON.stringify(header));
    }
    assert.deepEqual(events, []);
    assert.equal(google.assertions.length, 0, "a forged request costs no token");
  });

  it("wrong_audience_is_refused", async () => {
    const { events, status } = setup();
    for (const claims of [{ aud: "9999999999" }, { aud: [PROJECT] }, { aud: Number(PROJECT) }, { iss: "https://accounts.google.com" }]) {
      assert.equal(await status(request(event(), projectToken(claims))), 401, JSON.stringify(claims));
    }
    // An ID token for the endpoint is another configuration.
    assert.equal(await status(request(event(), idToken(CHAT_ACCOUNT))), 401);
    assert.deepEqual(events, []);
  });

  it("expired_token_is_refused", async () => {
    const { events, status } = setup();
    const now = Math.floor(Date.now() / 1000);
    for (const claims of [{ exp: now - 301 }, { exp: undefined }, { iat: now + 400 }, { nbf: now + 400 }]) {
      assert.equal(await status(request(event(), projectToken(claims))), 401, JSON.stringify(claims));
    }
    assert.equal(events.length, 0);
    assert.equal(await status(request(event(), projectToken({ exp: now - 200 }))), 200, "five minutes of clock skew are allowed");
    assert.equal(events.length, 1);
  });

  it("an endpoint URL audience needs an ID token of Chat's own account", async () => {
    const { events, status } = setup({ endpointUrl: ENDPOINT });
    assert.equal(await status(request(event(), idToken("someone@attacker.iam.gserviceaccount.com"))), 401);
    assert.equal(await status(request(event(), idToken(ADD_ON_ACCOUNT))), 401);
    assert.equal(await status(request(event(), idToken(CHAT_ACCOUNT, { email_verified: false }))), 401);
    assert.equal(await status(request(event(), idToken(CHAT_ACCOUNT, { aud: "https://bot.example.test/chat" }))), 401);
    assert.equal(await status(request(event())), 401, "a project-number token");
    assert.deepEqual(events, []);
    assert.equal(await status(request(event(), idToken(CHAT_ACCOUNT))), 200);
    assert.equal(events.length, 1);
  });

  it("an add-on needs the account of its own project, and its own event shape", async () => {
    const { events, status } = setup({ endpointUrl: ENDPOINT, addOn: true });
    const own = idToken(ADD_ON_ACCOUNT);
    const message = addOnEvent({
      messagePayload: { space: { name: "spaces/BBBBdm", spaceType: "DIRECT_MESSAGE" }, message: directMessage("hi") },
    });
    assert.equal(await status(request(message, idToken(CHAT_ACCOUNT))), 401);
    assert.equal(await status(request(message, idToken(ADD_ON_ACCOUNT.replace(PROJECT, "999")))), 401);
    assert.equal(await status(request(event(), own)), 400);
    assert.deepEqual(events, []);
    assert.equal(await status(request(message, own)), 200);
    assert.equal(events.length, 1);
    assert.equal(await setup().status(request(message)), 400, "an add-on event without addOn");
  });

  it("keys are cached for their max-age, and forged key ids cannot make the host reload them", async () => {
    const keyLoads = (google: ReturnType<typeof fakeGoogle>) => google.requests.filter((url) => url.includes("/jwk/")).length;
    const { google, status } = setup();
    for (let n = 0; n < 5; n += 1) await status(request(event(), projectToken({}, { header: { kid: `forged-${n}` } })));
    for (let n = 0; n < 5; n += 1) assert.equal(await status(request(event())), 200);
    assert.equal(keyLoads(google), 1);
    assert.equal(google.assertions.length, 1);
    const stale = setup({}, fakeGoogle({ cacheControl: "public, max-age=0" }));
    await stale.status(request(event()));
    await Bun.sleep(2);
    await stale.status(request(event()));
    assert.equal(keyLoads(stale.google), 2);
  });

  it("unreadable keys answer 503, and an oversize or malformed body is refused after the token", async () => {
    const down = setup({ fetch: (async () => new Response("", { status: 500 })) as unknown as typeof globalThis.fetch });
    assert.equal(await down.status(request(event())), 503);
    const { status } = setup();
    assert.equal(await status(request(messageEvent(mentionMessage("x".repeat(300 * 1024))))), 413);
    const headers = { authorization: `Bearer ${projectToken()}` };
    assert.equal(await status(new Request(ENDPOINT, { method: "POST", headers, body: "{" })), 400);
    assert.equal(await status(new Request(ENDPOINT)), 405);
  });

  it("the service account signs its token request, always to Google's own endpoint", async () => {
    const { adapter, google, receive } = setup();
    await adapter.start(receive);
    const [assertion] = google.assertions;
    assert.equal(assertion?.valid, true);
    assert.deepEqual(assertion?.header, { alg: "RS256", typ: "JWT", kid: "sa-key-1" });
    const { iat, exp, ...claims } = assertion?.claims ?? {};
    assert.deepEqual(claims, {
      iss: "bot@demo.iam.gserviceaccount.com",
      scope: "https://www.googleapis.com/auth/chat.bot",
      aud: "https://oauth2.googleapis.com/token",
    });
    assert.equal(Number(exp) - Number(iat), 3600);
    assert.deepEqual(google.requests, ["https://oauth2.googleapis.com/token"]);
  });

  it("a contradictory or malformed configuration throws", () => {
    assert.throws(() => setup({ projectNumber: "my-project-id" }), /projectNumber/);
    assert.throws(() => setup({ addOn: true }), /requires endpointUrl/);
    assert.throws(() => setup({ endpointUrl: "http://bot.example.test/" }), /https/);
    assert.throws(
      () => setup({ serviceAccountKey: SERVICE_ACCOUNT_KEY as never }),
      (error: Error) => !error.message.includes("PRIVATE"),
    );
  });
});
