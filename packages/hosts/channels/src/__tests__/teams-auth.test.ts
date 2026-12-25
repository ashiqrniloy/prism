import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createTeamsAdapter } from "../teams/index.js";
import type { ChannelInboundEvent } from "../types.js";
import { APP_ID, activity, fakeMicrosoft, jwt, PASSWORD, request, SERVICE_URL, TENANT } from "./teams-fixtures.js";

function setup(microsoft = fakeMicrosoft()) {
  const events: ChannelInboundEvent[] = [];
  const adapter = createTeamsAdapter({
    connectionId: "teams",
    appId: APP_ID,
    appPassword: async () => PASSWORD,
    tenantId: TENANT,
    fetch: microsoft.fetch,
  });
  const receive = async (event: ChannelInboundEvent) => {
    events.push(event);
    return { status: "accepted" };
  };
  const status = async (input: Request) => (await adapter.handleRequest(input, receive)).status;
  return { adapter, events, microsoft, status };
}

const ATTACKER = "https://attacker.example.test/";

describe("Teams request authorization", () => {
  it("unsigned_activity_is_refused", async () => {
    const { adapter, events, microsoft, status } = setup();
    const forged = activity("hi", { serviceUrl: ATTACKER });
    const bare = new Request("https://bot.example.test/", { method: "POST", body: JSON.stringify(forged) });
    assert.equal(await status(bare), 401);
    assert.equal(await status(request(forged, "not.a.jwt")), 401);
    assert.equal(await status(request(forged, jwt({ serviceurl: ATTACKER }, { forged: true }))), 401);
    const [head, body] = jwt({ serviceurl: ATTACKER }).split(".");
    assert.equal(await status(request(forged, `${head}.${body}.AAAA`)), 401);
    assert.deepEqual(events, []);
    const reply = { connectionId: "teams", externalConversationId: `${TENANT}:a:personal-1`, kind: "final" as const, text: "secret" };
    assert.deepEqual(await adapter.send(reply), { delivered: false, reason: "unknown_conversation" });
    assert.ok(!microsoft.requests.some((url) => url.startsWith(ATTACKER)));
  });

  it("other algorithms and unknown keys are refused", async () => {
    const { events, status } = setup();
    for (const header of [{ alg: "none" }, { alg: "HS256" }, { kid: "key-2" }, { kid: undefined }]) {
      assert.equal(await status(request(activity("hi"), jwt({}, { header }))), 401, JSON.stringify(header));
    }
    assert.deepEqual(events, []);
  });

  it("wrong_audience_is_refused", async () => {
    const { events, status } = setup();
    assert.equal(await status(request(activity("hi"), jwt({ aud: TENANT }))), 401);
    assert.equal(await status(request(activity("hi"), jwt({ aud: [APP_ID] }))), 401);
    assert.equal(await status(request(activity("hi"), jwt({ iss: "https://sts.windows.net/x/" }))), 401);
    assert.deepEqual(events, []);
  });

  it("expired_token_is_refused", async () => {
    const { events, status } = setup();
    const now = Math.floor(Date.now() / 1000);
    assert.equal(await status(request(activity("hi"), jwt({ exp: now - 301 }))), 401);
    assert.equal(await status(request(activity("hi"), jwt({ nbf: now + 400 }))), 401);
    assert.equal(await status(request(activity("hi"), jwt({ exp: undefined }))), 401);
    assert.equal(events.length, 0);
    assert.equal(await status(request(activity("hi"), jwt({ exp: now - 200 }))), 200, "five minutes of clock skew are allowed");
    assert.equal(events.length, 1);
  });

  it("service_url_claim_mismatch_is_refused", async () => {
    const { events, status } = setup();
    assert.equal(await status(request(activity("hi", { serviceUrl: ATTACKER }))), 401);
    assert.equal(await status(request(activity("hi"), jwt({ serviceurl: undefined }))), 401);
    assert.equal(await status(request(activity("hi"), jwt({ serviceurl: undefined, serviceUrl: SERVICE_URL }))), 200);
    assert.equal(events.length, 1);
  });

  it("a key not endorsed for Teams, another channel and another tenant are refused", async () => {
    const other = setup(fakeMicrosoft({ endorsements: ["webchat"] }));
    assert.equal(await other.status(request(activity("hi"))), 401);
    const { events, status } = setup();
    assert.equal(await status(request(activity("hi", { channelId: "webchat" }))), 401);
    const conversation = { id: "a:1", conversationType: "personal", tenantId: APP_ID };
    assert.equal(await status(request(activity("hi", { conversation }))), 403);
    assert.deepEqual([...events, ...other.events], []);
  });

  it("keys are cached, and forged key ids cannot make the host reload them", async () => {
    const { microsoft, status } = setup();
    for (let n = 0; n < 5; n += 1) await status(request(activity("hi"), jwt({}, { header: { kid: `forged-${n}` } })));
    for (let n = 0; n < 5; n += 1) assert.equal(await status(request(activity("hi"))), 200);
    assert.equal(microsoft.requests.filter((url) => url.startsWith("https://login.botframework.com/")).length, 2);
    assert.equal(microsoft.tokenRequests(), 1);
  });

  it("unreadable keys answer 503, and an oversize or malformed body is refused after the token", async () => {
    const down = setup({
      ...fakeMicrosoft(),
      fetch: (async () => new Response("", { status: 500 })) as unknown as typeof globalThis.fetch,
    });
    assert.equal(await down.status(request(activity("hi"))), 503);
    const { status } = setup();
    assert.equal(await status(request(activity("x".repeat(300 * 1024)))), 413);
    const broken = new Request("https://bot.example.test/", { method: "POST", headers: { authorization: `Bearer ${jwt()}` }, body: "{" });
    assert.equal(await status(broken), 400);
    assert.equal(await status(new Request("https://bot.example.test/")), 405);
  });
});
