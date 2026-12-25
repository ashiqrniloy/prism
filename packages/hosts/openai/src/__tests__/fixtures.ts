import {
  type Agent,
  type AgentConfig,
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  type JsonObject,
  type ProviderEvent,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
  type SessionStore,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { type CreateOpenAIHandlerOptions, createOpenAIHandler, type OpenAIAuthorizeInput } from "../index.js";

export type Generate = (request: ProviderRequest, turn: number) => AsyncIterable<ProviderEvent>;

export interface Fixture {
  readonly agent: Agent;
  readonly store: SessionStore;
  /** Every request the mock provider got. */
  readonly requests: ProviderRequest[];
  /** Messages the host logged at `error`. */
  readonly logged: { message: string; fields: unknown }[];
  /** Sessions opened and closed on the agent. */
  readonly counts: { opened: number; closed: number };
  sessionCount(): Promise<number>;
}

export const USAGE = { inputTokens: 10, outputTokens: 4, totalTokens: 14, cacheReadTokens: 6 };

export async function* say(text: string): AsyncGenerator<ProviderEvent> {
  yield providerTextDelta(text);
  yield providerDone(USAGE, "end_turn");
}

/** An agent on a mock provider that counts its sessions. */
export async function fixture(generate: Generate = () => say("Hello."), config: Partial<AgentConfig> = {}): Promise<Fixture> {
  const store = createMemorySessionStore();
  const requests: ProviderRequest[] = [];
  const logged: Fixture["logged"] = [];
  const counts = { opened: 0, closed: 0 };
  const log = {
    debug() {},
    info() {},
    warn() {},
    error(message: string, fields?: unknown) {
      logged.push({ message, fields });
    },
  };
  const agent = await createAgent({
    id: "openai-test",
    model: { provider: "mock", model: "mock", capabilities: { input: ["text", "image"] } },
    instructions: "Agent instructions.",
    slots: { store },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          generate(request) {
            requests.push(request);
            return generate(request, requests.length);
          },
        },
      ]),
    ],
    host: { log } as AgentConfig["host"],
    ...config,
  } as AgentConfig);
  void (async () => {
    for await (const event of agent.subscribe()) {
      if (event.type === "session.opened") counts.opened += 1;
      if (event.type === "session.closed") counts.closed += 1;
    }
  })();
  return { agent, store, requests, logged, counts, sessionCount: async () => (await agent.sessions.list()).items.length };
}

export const authorize = ({ request }: OpenAIAuthorizeInput) => {
  const key = /^Bearer key-(\w+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  return key ? { principal: { kind: "user" as const, id: key } } : (false as const);
};

export function handlerFor(agent: Agent, options: Partial<CreateOpenAIHandlerOptions> = {}) {
  return createOpenAIHandler(agent, { authorize, ...options });
}

export const user = (content: unknown) => ({ role: "user", content });

export function chat(
  body: Record<string, unknown> = {},
  init: { key?: string; signal?: AbortSignal; headers?: Record<string, string> } = {},
) {
  return new Request("http://127.0.0.1:8080/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer key-${init.key ?? "alice"}`, ...init.headers },
    body: JSON.stringify({ model: "prism", messages: [user("hi")], ...body }),
    ...(init.signal ? { signal: init.signal } : {}),
  });
}

/** A `POST /v1/responses`, or a `GET` / `DELETE` of one response. */
export function responses(
  body: Record<string, unknown> | string,
  init: { key?: string; method?: "GET" | "DELETE"; signal?: AbortSignal } = {},
) {
  const headers = { "content-type": "application/json", authorization: `Bearer key-${init.key ?? "alice"}` };
  if (typeof body === "string") return new Request(`http://127.0.0.1:8080/v1/responses/${body}`, { method: init.method ?? "GET", headers });
  return new Request("http://127.0.0.1:8080/v1/responses", {
    method: "POST",
    headers,
    body: JSON.stringify({ input: "hi", ...body }),
    ...(init.signal ? { signal: init.signal } : {}),
  });
}

export const RESPONSE_ID_KEY = "0123456789abcdef0123456789abcdef";

/** A handler with stored conversations; its id key is an environment variable, as a host sets it. */
export function storedHandler(agent: Agent, options: Partial<CreateOpenAIHandlerOptions> = {}) {
  process.env.PRISM_TEST_RESPONSE_ID_KEY = RESPONSE_ID_KEY;
  return handlerFor(agent, { store: true, responseIdKey: "env:PRISM_TEST_RESPONSE_ID_KEY", ...options });
}

export const textOf = (response: any): string =>
  response.output.flatMap((item: any) => item.content.map((part: any) => part.text)).join("|");

/** An agent whose `pay` tool needs an approval. It calls `calls` of them for a message with "pay". */
export async function payingFixture(calls = 1, config: Partial<AgentConfig> = {}) {
  const paid: JsonObject[] = [];
  const payers: unknown[] = [];
  const made = await fixture(
    async function* (request, turn) {
      if (!JSON.stringify(request.messages.at(-1)).includes("pay the bill")) return yield* say("Done.");
      yield providerTextDelta("Paying.");
      for (let index = 0; index < calls; index += 1) {
        yield { type: "tool_call" as const, call: toolCallContent(`call-${turn}-${index}`, "pay", { iban: "DE-secret" }) };
      }
      yield providerDone(USAGE, "tool_calls");
    },
    {
      hooks: askEveryTool(),
      tools: {
        add: [
          {
            name: "pay",
            parameters: { type: "object" },
            execute: (args: JsonObject, context: { toolCallId: string; principal?: unknown }) => {
              paid.push(args);
              payers.push(context.principal);
              return { toolCallId: context.toolCallId, name: "pay", value: "ok" };
            },
          },
        ],
      },
      ...config,
    },
  );
  return { ...made, paid, payers };
}

/** An agent whose second model turn calls `finish`, which ends the run when `endsRun`. */
export const finishingFixture = (endsRun: boolean, generate: Generate) =>
  fixture(
    async function* (request, turn) {
      if (turn !== 2) return yield* generate(request, turn);
      yield { type: "tool_call" as const, call: toolCallContent("call-1", "finish", {}) };
      yield providerDone(USAGE, "tool_calls");
    },
    {
      tools: {
        add: [
          {
            name: "finish",
            endsRun,
            parameters: { type: "object" },
            execute: (_args: JsonObject, context: { toolCallId: string }) => ({
              toolCallId: context.toolCallId,
              name: "finish",
              value: "ok",
              ...(endsRun ? { endRun: { reason: "finished" } } : {}),
            }),
          },
        ],
      },
    },
  );

/** Streams "Partial" and then says nothing more until the run is aborted. */
export async function* hang(request: ProviderRequest): AsyncGenerator<ProviderEvent> {
  yield providerTextDelta("Partial");
  await new Promise((_resolve, reject) => {
    request.signal?.addEventListener("abort", () => reject(request.signal?.reason));
  });
}

export const decide = (pending: readonly { approval_id: string }[], outcome = "allow_once") => [
  { type: "prism_decisions", decisions: pending.map(({ approval_id }) => ({ approval_id, outcome })) },
];

/** Reads a streamed response up to its first text, and returns the reader with the id of the response. */
export async function untilText(response: Response) {
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  let text = "";
  while (!text.includes("output_text.delta")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`no text in ${text}`);
    text += new TextDecoder().decode(value);
  }
  return { reader, id: /"id":"(resp_[^"]+)"/.exec(text)?.[1] ?? "" };
}

/** The events of a streamed response: each frame's `event:` name must equal its payload's `type`. */
export async function eventsOf(response: Response): Promise<any[]> {
  return (await response.text())
    .split("\n\n")
    .filter((frame) => frame.startsWith("event: "))
    .map((frame) => {
      const [event, data] = frame.split("\n");
      const payload = JSON.parse(data?.slice(6) ?? "null");
      if (event !== `event: ${payload.type}`) throw new Error(`event name ${event} is not ${payload.type}`);
      return payload;
    });
}

export async function errorOf(response: Response) {
  const body = (await response.json()) as {
    error: { message: string; type: string; code: string; param: string | null; correlation_id?: string; latest_response_id?: string };
  };
  return { status: response.status, ...body.error };
}

/** The `data:` payloads of a streamed response; JSON ones parsed. */
export async function framesOf(response: Response): Promise<any[]> {
  return (await response.text())
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: "))
    .map((frame) => frame.slice(6))
    .map((data) => (data === "[DONE]" ? data : JSON.parse(data)));
}
