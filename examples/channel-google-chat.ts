import { generateKeyPairSync, sign } from "node:crypto";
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
import { connectGoogleChat } from "@arnilo/prism-hosts/channels/google-chat";

const PROJECT = "123456789012";
const USER = "users/100000000000000000001";
const SPACE = "spaces/AAAAreleases";
const THREAD = `${SPACE}/threads/T1`;

/**
 * Binds one approval-gated agent to a Google Chat app, offline: a scripted `fetch` stands in for Google's
 * signing keys, token endpoint and Chat API. A mention runs a turn that posts a card; its Allow button resumes
 * the run in the same thread. In a real host, leave `fetch` out and mount
 * `Bun.serve({ fetch: (request) => chat.handleRequest(request) })` as the app's HTTP endpoint.
 */
export async function demo() {
  const account = generateKeyPairSync("rsa", { modulusLength: 2048 });
  process.env.DEMO_GOOGLE_CHAT_KEY ??= JSON.stringify({
    type: "service_account",
    client_email: "publisher@demo.iam.gserviceaccount.com",
    private_key: account.privateKey.export({ type: "pkcs8", format: "pem" }),
  });
  const executed: string[] = [];
  let turn = 0;
  const agent = await createAgent({
    id: "google-chat-publisher",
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

  // Scripted Google: Chat's published signing key, the token endpoint, and a Chat API that records every message.
  const signing = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const posted: Array<Record<string, unknown>> = [];
  const fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "www.googleapis.com") {
      return Response.json({ keys: [{ ...signing.publicKey.export({ format: "jwk" }), kid: "demo" }] });
    }
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "demo-google-access-token", expires_in: 3600 });
    posted.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({ name: `${SPACE}/messages/m${posted.length}` });
  }) as typeof globalThis.fetch;

  const chat = await connectGoogleChat(agent, {
    projectNumber: PROJECT,
    serviceAccountKey: "env:DEMO_GOOGLE_CHAT_KEY",
    // Deny by default: only this user may talk to the agent.
    authorize: (input) =>
      input.externalActorId === USER && {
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

  function request(event: Record<string, unknown>, authentic = true): Request {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: "chat@system.gserviceaccount.com", aud: PROJECT, iat: now, exp: now + 600 };
    const input = `${encode({ alg: "RS256", kid: "demo" })}.${encode(claims)}`;
    const token = `${input}.${sign("RSA-SHA256", Buffer.from(input), signing.privateKey).toString("base64url")}`;
    return new Request("https://bot.example.test/google-chat", {
      method: "POST",
      headers: { "content-type": "application/json", ...(authentic ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(event),
    });
  }

  const base = { space: { name: SPACE, spaceType: "SPACE" }, user: { name: USER, type: "HUMAN" } };
  const mention = {
    ...base,
    type: "MESSAGE",
    message: {
      name: `${SPACE}/messages/T1.T1`,
      text: "@Publisher publish the release notes",
      argumentText: " publish the release notes",
      thread: { name: THREAD },
    },
  };
  const unsignedStatus = (await chat.handleRequest(request(mention, false))).status;
  const mentionStatus = (await chat.handleRequest(request(mention))).status;
  await chat.drain();
  type Button = { text: string; onClick: { action: { parameters: Array<{ key: string; value: string }> } } };
  type Card = { card: { sections: Array<{ widgets: Array<{ buttonList?: { buttons: Button[] } }> }> } };
  const [card] = (posted[0]?.cardsV2 ?? []) as Card[];
  const buttons = card?.card.sections.flatMap((section) => section.widgets.flatMap((widget) => widget.buttonList?.buttons ?? [])) ?? [];
  const allow = buttons.find((button) => button.text === "Allow once")?.onClick.action.parameters ?? [];
  const click = {
    ...base,
    type: "CARD_CLICKED",
    message: { name: `${SPACE}/messages/m1`, thread: { name: THREAD } },
    common: { parameters: Object.fromEntries(allow.map(({ key, value }) => [key, value])) },
  };
  const clickStatus = (await chat.handleRequest(request(click))).status;
  await chat.drain();
  await chat.close();

  return {
    unsignedStatus,
    mentionStatus,
    clickStatus,
    buttons: buttons.map((button) => button.text),
    repliedInThread: posted.every((message) => (message.thread as { name?: string } | undefined)?.name === THREAD),
    finalReply: posted.at(-1)?.text,
    toolRuns: executed.length,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(await demo()));
