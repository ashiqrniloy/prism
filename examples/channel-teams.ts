import { createSign, generateKeyPairSync } from "node:crypto";
import {
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  type JsonObject,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { connectTeams } from "@arnilo/prism-hosts/channels/teams";

const TENANT = "11111111-1111-4111-8111-111111111111";
const APP = "22222222-2222-4222-8222-222222222222";
const USER = "33333333-3333-4333-8333-333333333333";
const SERVICE_URL = "https://smba.example.test/emea/";

/**
 * Binds one approval-gated agent to a Microsoft Teams bot, offline: a scripted `fetch` stands in for
 * Microsoft's signing keys, token endpoint and connector. A mention runs a turn that posts an Adaptive
 * Card; its Allow button resumes the run in the same thread. In a real host, leave `fetch` out and mount
 * `Bun.serve({ fetch: (request) => teams.handleRequest(request) })` as the bot's messaging endpoint.
 */
export async function demo() {
  process.env.DEMO_TEAMS_APP_PASSWORD ??= "demo-teams-app-password";
  const executed: string[] = [];
  let turn = 0;
  const agent = await createAgent({
    id: "teams-publisher",
    model: { provider: "mock", model: "mock" },
    slots: { store: createMemorySessionStore() },
    hooks: askEveryTool(),
    packages: [
      providerPackage("demo-provider", [
        {
          id: "mock",
          async *generate() {
            turn += 1;
            if (turn === 1) {
              yield { type: "tool_call" as const, call: toolCallContent("call-1", "publish_draft", { title: "Release notes" }) };
              yield providerDone();
              return;
            }
            yield providerTextDelta("Published the **release notes**.");
            yield providerDone();
          },
        },
      ]),
    ],
    tools: {
      add: [
        {
          name: "publish_draft",
          parameters: { type: "object" },
          execute: (args: JsonObject, context: { toolCallId: string }) => {
            executed.push(JSON.stringify(args));
            return { toolCallId: context.toolCallId, name: "publish_draft", value: "published" };
          },
        },
      ],
    },
  });

  // Scripted Microsoft: published signing keys, the token endpoint, and a connector that records every message.
  const signing = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const posted: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/openidconfiguration")) return Response.json({ jwks_uri: "https://login.botframework.com/v1/.well-known/keys" });
    if (url.endsWith("/.well-known/keys")) {
      return Response.json({ keys: [{ ...signing.publicKey.export({ format: "jwk" }), kid: "demo", endorsements: ["msteams"] }] });
    }
    if (url.endsWith("/oauth2/v2.0/token")) return Response.json({ access_token: "demo-teams-access-token", expires_in: 3600 });
    posted.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return Response.json({ id: `m${posted.length}` }, { status: 201 });
  }) as typeof globalThis.fetch;

  const teams = await connectTeams(agent, {
    appId: APP,
    appPassword: "env:DEMO_TEAMS_APP_PASSWORD",
    tenantId: TENANT,
    // Deny by default: only this member of the tenant may talk to the agent.
    authorize: (input) =>
      input.externalActorId === `${TENANT}:${USER}` && {
        identity: {
          tenantId: "acme",
          userId: "U1",
          principal: { kind: "user", id: "U1" },
          scopes: ["chat"],
          issuedAt: new Date(0).toISOString(),
          verified: true,
        },
        grantRevision: "1",
      },
    fetch,
  });

  function request(activity: Record<string, unknown>, signed = true): Request {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: "https://api.botframework.com", aud: APP, nbf: now, exp: now + 600, serviceurl: SERVICE_URL };
    const input = `${encode({ alg: "RS256", kid: "demo" })}.${encode(claims)}`;
    const token = `${input}.${createSign("RSA-SHA256").update(input).sign(signing.privateKey).toString("base64url")}`;
    return new Request("https://bot.example.test/api/messages", {
      method: "POST",
      headers: { "content-type": "application/json", ...(signed ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(activity),
    });
  }

  const conversation = { id: "19:general@thread.tacv2;messageid=1700", conversationType: "channel", tenantId: TENANT };
  const base = {
    type: "message",
    channelId: "msteams",
    serviceUrl: SERVICE_URL,
    from: { id: "29:user", aadObjectId: USER },
    recipient: { id: `28:${APP}`, name: "Publisher" },
    conversation,
  };
  const mention = {
    ...base,
    id: "1700",
    text: "<at>Publisher</at> publish the release notes",
    entities: [{ type: "mention", text: "<at>Publisher</at>", mentioned: { id: `28:${APP}` } }],
  };
  const unsignedStatus = (await teams.handleRequest(request(mention, false))).status;
  const mentionStatus = (await teams.handleRequest(request(mention))).status;
  await teams.drain();
  type Card = { content: { body: Array<{ actions?: Array<{ title: string; data: unknown }> }> } };
  const [card] = (posted[0]?.body.attachments ?? []) as Card[];
  const buttons = card?.content.body.flatMap((item) => item.actions ?? []) ?? [];
  const click = { ...base, id: "f:1", replyToId: "m1", value: buttons.find((button) => button.title === "Allow once")?.data };
  const clickStatus = (await teams.handleRequest(request(click))).status;
  await teams.drain();
  await teams.close();

  return {
    unsignedStatus,
    mentionStatus,
    clickStatus,
    buttons: buttons.map((button) => button.title),
    repliedInThread: posted.every((message) => message.url.includes(encodeURIComponent(conversation.id))),
    finalReply: posted.at(-1)?.body.text,
    toolRuns: executed.length,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(await demo()));
