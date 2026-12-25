import { createAgent, type AgentEvent, type ToolDefinition } from "@arnilo/prism";
import { initialAgentView, reduceAgentEvent } from "@arnilo/prism-hosts/reducer";
import { mockProvider, providerDone, providerTextDelta, providerToolCall, providerUsage, toolCallContent } from "@arnilo/prism/testing";

/**
 * Fold a mock-provider run (one tool call, then a streamed answer) into an `AgentView` with
 * `@arnilo/prism-hosts/reducer`. The reducer is a browser-safe pure function; this example runs
 * offline with no credentials.
 * Run: bun examples/event-reducer.ts
 */

function lookup(query: string): ToolDefinition {
  return {
    name: "lookup",
    description: "Return the answer for a query.",
    effects: ["read"],
    execute: (_args, context) => ({
      toolCallId: context.toolCallId,
      name: "lookup",
      content: [{ type: "text", text: `answer for ${query}: 42` }],
    }),
  };
}

export async function demo(): Promise<Record<string, unknown>> {
  const agent = await createAgent({
    id: "event-reducer-demo",
    model: { provider: "mock", model: "demo" },
    packages: [
      mockProvider([
        [providerToolCall(toolCallContent("call-lookup", "lookup", { query: "everything" })), providerDone()],
        [
          providerTextDelta("The answer "),
          providerTextDelta("is 42."),
          providerUsage({ inputTokens: 8, outputTokens: 4, totalTokens: 12 }),
          providerDone(),
        ],
      ]),
    ],
    tools: { add: [lookup("everything")] },
  });

  try {
    const session = await agent.session();
    let view = initialAgentView();
    for await (const event of session.stream("Find the answer") as AsyncIterable<AgentEvent>) {
      view = reduceAgentEvent(view, event);
    }
    const sessionView = view.sessions[session.id]!;
    return {
      messages: sessionView.messages.map(({ role, text, streaming }) => ({ role, text, streaming })),
      toolCalls: Object.values(sessionView.toolCalls).map(({ name, status, summary, durationMs }) => ({
        name,
        status,
        summary,
        timed: typeof durationMs === "number",
      })),
      usage: sessionView.usage,
      runs: Object.values(sessionView.runs).map(({ status, traceId }) => ({
        status,
        traced: typeof traceId === "string" && traceId.length > 0,
      })),
      gaps: sessionView.gaps,
      other: view.other.length,
    };
  } finally {
    await agent.dispose();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(await demo()));
