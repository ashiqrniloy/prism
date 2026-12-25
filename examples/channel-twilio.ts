import { createHmac } from "node:crypto";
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
import { connectTwilio } from "@arnilo/prism-hosts/channels/twilio";

const ACCOUNT = `AC${"0".repeat(32)}`;
const SENDER = "whatsapp:+15550001111";
const USER = "whatsapp:+15551230001";
const WEBHOOK = "https://bot.example.test/twilio";

/**
 * Binds one approval-gated agent to a WhatsApp number at Twilio, offline: a scripted `fetch` stands in for Twilio's
 * API. A signed message runs a turn that asks for approval; the `/approve <token>` reply resumes the run, and a
 * delivery report marks the answer as not delivered. In a real host, leave `fetch` out and mount
 * `Bun.serve({ fetch: (request) => twilio.handleRequest(request) })` at the `webhookUrl` set in the Twilio Console.
 */
export async function demo() {
  process.env.DEMO_TWILIO_AUTH_TOKEN ??= "demo-twilio-auth-token";
  const authToken = process.env.DEMO_TWILIO_AUTH_TOKEN;
  const executed: string[] = [];
  let turn = 0;
  const agent = await createAgent({
    id: "twilio-publisher",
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

  // Scripted Twilio: every message is taken and gets an id.
  const sent: Record<string, string>[] = [];
  const messageSid = (n: number) => `SM${String(n).padStart(32, "0")}`;
  const fetch = (async (_url: unknown, init?: RequestInit) => {
    sent.push(Object.fromEntries(new URLSearchParams(String(init?.body))));
    return Response.json({ sid: messageSid(sent.length), status: "queued" }, { status: 201 });
  }) as typeof globalThis.fetch;

  const identity = {
    tenantId: "acme",
    userId: "U1",
    principal: { kind: "user" as const, id: "U1" },
    scopes: ["chat"],
    issuedAt: new Date(0).toISOString(),
    verified: true as const,
  };
  const twilio = await connectTwilio(agent, {
    accountSid: ACCOUNT,
    authToken: "env:DEMO_TWILIO_AUTH_TOKEN",
    from: SENDER,
    webhookUrl: WEBHOOK,
    // Deny by default: only this number may talk to the agent.
    authorize: (input) => input.externalActorId === USER && { identity, grantRevision: "1" },
    fetch,
  });

  function request(fields: Record<string, string>, signed = true): Request {
    const params = new URLSearchParams({ AccountSid: ACCOUNT, ...fields });
    const names = [...params.keys()].sort();
    const data = WEBHOOK + names.map((name) => name + params.get(name)).join("");
    const signature = createHmac("sha1", authToken).update(data).digest("base64");
    return new Request(WEBHOOK, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...(signed ? { "x-twilio-signature": signature } : {}) },
      body: params.toString(),
    });
  }

  const incoming = (n: number, text: string) => ({ MessageSid: messageSid(100 + n), From: USER, To: SENDER, Body: text, NumMedia: "0" });
  const unsignedStatus = (await twilio.handleRequest(request(incoming(1, "publish the release notes"), false))).status;
  const messageStatus = (await twilio.handleRequest(request(incoming(1, "publish the release notes")))).status;
  await twilio.drain();
  const approve = /\/approve [A-Za-z0-9_-]+/.exec(sent[0]?.Body ?? "")?.[0] ?? "";
  const approveStatus = (await twilio.handleRequest(request(incoming(2, approve)))).status;
  await twilio.drain();

  const report = { MessageSid: messageSid(sent.length), MessageStatus: "undelivered", ErrorCode: "63024", From: SENDER, To: USER };
  await twilio.handleRequest(request(report));
  const unresolved = await twilio.runtime.listUnresolved({ identity });
  await twilio.close();

  return {
    unsignedStatus,
    messageStatus,
    approveStatus,
    askedForApproval: approve.length > 0,
    finalReply: sent.at(-1)?.Body,
    toolRuns: executed.length,
    reportedReplyState: unresolved.items[0]?.replyState,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(await demo()));
