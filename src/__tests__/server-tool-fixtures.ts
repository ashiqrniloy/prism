/** Recorded-shape Messages and Responses streams for vendor-run tools, citations and refusals, and an agent over them. */
import {
  type AgentConfig,
  type AgentEvent,
  type ContentBlock,
  createAgent,
  createMemorySessionStore,
  type Message,
  type ModelProvider,
  type ProviderEvent,
  type ProviderRequest,
  type RunOptions,
} from "../index.js";
import {
  anthropicMessagesBody,
  anthropicMessagesEvents,
  openAIChatBody,
  openAIResponsesBody,
  openAIResponsesEvents,
  providerPackage,
} from "../provider-kit/index.js";

export type Wire = Record<string, any>;

export function sse(events: readonly Wire[]): ReadableStream<Uint8Array> {
  const text = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(text).body!;
}

/** A Messages stream of whole content blocks: text, `tool_use` and server calls are streamed as deltas, the rest arrives at once. */
export function messagesStream(blocks: readonly Wire[], stop: string | Wire = "end_turn"): Wire[] {
  const events: Wire[] = [{ type: "message_start", message: { model: "m", usage: { input_tokens: 3, output_tokens: 1 } } }];
  blocks.forEach((block, index) => {
    if (block.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
      for (const citation of block.citations ?? []) {
        events.push({ type: "content_block_delta", index, delta: { type: "citations_delta", citation } });
      }
    } else if (block.input !== undefined) {
      const { input, ...start } = block;
      events.push({ type: "content_block_start", index, content_block: { ...start, input: {} } });
      const json = JSON.stringify(input);
      for (const part of [json.slice(0, 5), json.slice(5)]) {
        events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: part } });
      }
    } else {
      events.push({ type: "content_block_start", index, content_block: block });
    }
    events.push({ type: "content_block_stop", index });
  });
  const delta = typeof stop === "string" ? { stop_reason: stop } : stop;
  events.push({ type: "message_delta", delta, usage: { output_tokens: 5 } }, { type: "message_stop" });
  return events;
}

export const SEARCH_CALL = { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "claude shannon" } };
export const SEARCH_RESULT = {
  type: "web_search_tool_result",
  tool_use_id: "srvtoolu_1",
  content: [
    { type: "web_search_result", url: "https://example.com/shannon", title: "Shannon", encrypted_content: "ENC==", page_age: null },
  ],
};
export const SEARCH_CITATION = {
  type: "web_search_result_location",
  url: "https://example.com/shannon",
  title: "Shannon",
  encrypted_index: "IDX==",
  cited_text: "born April 30, 1916",
};
export const NOTE = "[web_search result omitted: it cannot be sent to this provider]";

export type WireName = "messages" | "responses" | "chat";

export async function encode(wire: WireName, request: ProviderRequest): Promise<Wire> {
  if (wire === "messages") return anthropicMessagesBody(request);
  return wire === "responses" ? openAIResponsesBody(request) : openAIChatBody(request);
}

/** A provider that encodes with one wire's codec and answers with the next recorded stream. */
export function wireProvider(id: string, wire: "messages" | "responses", streams: readonly (readonly Wire[])[]) {
  const bodies: Wire[] = [];
  const provider: ModelProvider = {
    id,
    async *generate(request) {
      bodies.push(await encode(wire, request));
      const stream = sse(streams[Math.min(bodies.length, streams.length) - 1]!);
      yield* wire === "messages" ? anthropicMessagesEvents(stream) : openAIResponsesEvents(stream, { provider: id });
    },
  };
  return { provider, bodies };
}

export async function decode(events: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

export const contentOf = (events: readonly ProviderEvent[]): ContentBlock[] =>
  events.flatMap((event) => (event.type === "content_delta" ? [event.content] : []));

export async function runAgent(
  provider: ModelProvider,
  config: Partial<AgentConfig> = {},
  prompts: readonly string[] = ["go"],
  options: RunOptions = {},
) {
  const agent = await createAgent({
    model: { provider: provider.id, model: "m" },
    slots: { store: createMemorySessionStore() },
    ...config,
    packages: [providerPackage(`${provider.id}-provider`, [provider])],
  });
  const session = await agent.session({ id: "s", create: true });
  const events: AgentEvent[] = [];
  let result: Awaited<ReturnType<typeof session.run>> | undefined;
  for (const prompt of prompts) {
    const reading = (async () => {
      for await (const event of session.subscribe()) events.push(event);
    })();
    result = await session.run(prompt, options);
    await reading;
  }
  const messages = await session.messages();
  await agent.dispose();
  return { events, result: result!, messages };
}

export const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });
export const assistant = (...content: ContentBlock[]): Message => ({ role: "assistant", content });
export const requestOf = (messages: readonly Message[], provider = "alpha"): ProviderRequest => ({
  model: { provider, model: "m" },
  messages,
});
