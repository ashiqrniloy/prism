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
import { connectEmail } from "@arnilo/prism-hosts/channels/email";

/**
 * Binds one approval-gated agent to an email address, offline: a recording transport stands in for the mail server.
 * A mail from an authenticated sender runs a turn that answers with an approval card; replying with the card's
 * `/approve` line resumes the run in the same thread. In a real host, call `handleVerified` from your inbound mail
 * hook and use `smtpTransport({ host, user, password: "env:SMTP_PASSWORD" })` as the transport.
 */
export async function demo() {
  const executed: string[] = [];
  let turn = 0;
  const agent = await createAgent({
    id: "mail-publisher",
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

  const sent: string[] = [];
  const mail = await connectEmail(agent, {
    address: "agent@example.com",
    transport: { send: async (mime) => void sent.push(mime) },
    // Deny by default: only this address may talk to the agent.
    authorize: (input) =>
      input.externalActorId === "alice@example.org" && {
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
  });

  const message = (id: string, headers: readonly string[], body: string) =>
    ["From: Alice <alice@example.org>", "To: agent@example.com", `Message-ID: <${id}@example.org>`, ...headers, "", body, ""].join("\r\n");
  const request = message("1", ["Subject: Release notes"], "Please publish the release notes.");

  const forged = await mail.handleVerified({ raw: request, authenticated: { dmarc: "fail" } });
  const first = await mail.handleVerified({ raw: request, authenticated: { dmarc: "pass" } });
  await mail.drain();
  const command = /^\/approve \S+/m.exec(sent[0] ?? "")?.[0] ?? "";
  const answer = message("2", ["Subject: Re: Release notes", "References: <1@example.org>"], `${command}\r\n\r\nThanks, Alice`);
  const decision = await mail.handleVerified({ raw: answer, authenticated: { dmarc: "pass" } });
  await mail.drain();
  await mail.close();

  const statusOf = (admission: unknown) => (admission as { status?: string; reason?: string } | undefined) ?? {};
  return {
    forged: statusOf(forged).reason,
    firstMail: statusOf(first).status,
    decision: statusOf(decision).status,
    repliedInThread: sent.every((mime) => mime.includes("References: <1@example.org>")),
    finalReply: /^Published .*$/m.exec(sent.at(-1) ?? "")?.[0]?.trim(),
    toolRuns: executed.length,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(await demo()));
