import { randomBytes } from "node:crypto";
import {
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  type JsonObject,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { createOpenAIHandler } from "@arnilo/prism-hosts/openai";

interface StoredResponse {
  id: string;
  status: string;
  output: { content: { text: string }[] }[];
  prism?: { pending: { approval_id: string; tool_name: string }[] };
  deleted?: boolean;
}

/**
 * Serves one agent to clients of the OpenAI API, offline: a request without a key is refused, a chat completion
 * answers, a streamed one ends in `[DONE]`, and a run that needs an approval ends in `approval_required`.
 * Through the Responses API a stored conversation goes on by id, and the same approval is answered and runs.
 * In a real host: `Bun.serve({ port: 8080, hostname: "127.0.0.1", fetch: handler })`.
 */
export async function demo() {
  const refunds: JsonObject[] = [];
  const agent = await createAgent({
    id: "support",
    model: { provider: "mock", model: "mock" },
    instructions: "Answer questions about orders.",
    slots: { store: createMemorySessionStore() },
    packages: [
      providerPackage("demo-provider", [
        {
          id: "mock",
          async *generate(request: ProviderRequest) {
            const last = request.messages.at(-1);
            if (last?.role === "tool") {
              yield providerTextDelta("Order 7 is refunded.");
              yield providerDone();
              return;
            }
            if (JSON.stringify(last).includes("refund")) {
              yield { type: "tool_call" as const, call: toolCallContent("call-1", "refund", { order: 7 }) };
              yield providerDone();
              return;
            }
            yield providerTextDelta("Order 7 ");
            yield providerTextDelta("has shipped.");
            yield providerDone({ inputTokens: 20, outputTokens: 5, totalTokens: 25 });
          },
        },
      ]),
    ],
    hooks: askEveryTool(),
    tools: {
      add: [
        {
          name: "refund",
          parameters: { type: "object" },
          execute: (args: JsonObject, context: { toolCallId: string }) => {
            refunds.push(args);
            return { toolCallId: context.toolCallId, name: "refund", value: "refunded" };
          },
        },
      ],
    },
  });

  // A real host sets this in its environment; the example makes one so that it runs alone.
  process.env.PRISM_EXAMPLE_RESPONSE_ID_KEY ??= randomBytes(32).toString("hex");
  const handler = createOpenAIHandler(agent, {
    // A real host looks the key up. Without `authorize`, construction throws.
    authorize: ({ request }) =>
      request.headers.get("authorization") === "Bearer demo-client" ? { principal: { kind: "user", id: "demo-client" } } : false,
    models: { support: { provider: "mock", model: "mock" } },
    store: true,
    responseIdKey: "env:PRISM_EXAMPLE_RESPONSE_ID_KEY",
    allowDelete: true,
  });

  const chat = (content: string, extra: JsonObject = {}, key = "demo-client") =>
    handler(
      new Request("http://127.0.0.1:8080/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: "support", messages: [{ role: "user", content }], ...extra }),
      }),
    );

  const refused = await chat("Where is order 7?", {}, "wrong");
  const answer = (await (await chat("Where is order 7?")).json()) as {
    choices: { message: { content: string }; finish_reason: string }[];
    usage: { total_tokens: number };
  };
  const stream = await (await chat("Where is order 7?", { stream: true })).text();
  const gated = await chat("Please refund order 7.");
  const gatedBody = (await gated.json()) as { error: { code: string } };

  const refundsFromChat = refunds.length;

  const respond = async (body: JsonObject, method = "POST", id = "") => {
    const response = await handler(
      new Request(`http://127.0.0.1:8080/v1/responses${id && `/${id}`}`, {
        method,
        headers: { "content-type": "application/json", authorization: "Bearer demo-client" },
        ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
      }),
    );
    return (await response.json()) as StoredResponse;
  };
  const first = await respond({ input: "Where is order 7?", store: true });
  const waiting = await respond({ input: "Please refund it.", previous_response_id: first.id });
  const decisions = (waiting.prism?.pending ?? []).map(({ approval_id }) => ({ approval_id, outcome: "allow_once" }));
  const resumed = await respond({ input: [{ type: "prism_decisions", decisions }], previous_response_id: waiting.id });
  const deleted = await respond({}, "DELETE", resumed.id);

  await handler.close();
  return {
    refusedStatus: refused.status,
    answer: answer.choices[0]?.message.content,
    finishReason: answer.choices[0]?.finish_reason,
    totalTokens: answer.usage.total_tokens,
    streamDone: stream.endsWith("data: [DONE]\n\n"),
    gatedStatus: gated.status,
    gatedCode: gatedBody.error.code,
    refunds: refundsFromChat,
    waitingFor: waiting.prism?.pending.map((entry) => entry.tool_name),
    resumedStatus: resumed.status,
    resumedText: resumed.output.at(-1)?.content[0]?.text,
    refundsAfterApproval: refunds.length,
    deleted: deleted.deleted,
    sessionsLeft: (await agent.sessions.list()).items.length,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(await demo()));
