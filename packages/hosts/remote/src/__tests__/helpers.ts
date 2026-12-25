import {
  type Agent,
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  type HostUi,
  type JsonObject,
  type JsonValue,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import {
  type Authenticate,
  type ConnectAgentOptions,
  connectAgent,
  createDispatcher,
  createMemoryTransportPair,
  type Dispatcher,
  type NetworkEndpoint,
  RemoteError,
  remoteHostUi,
  serveAgent,
} from "../index.js";
import type { HostUiRequestParams } from "../protocol.js";
import { connectNetwork } from "../transports/client.js";

export const MODEL = { provider: "mock", model: "demo" } as const;
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function until(check: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await sleep(5);
  }
}

/** A model that calls `write` once (when gated), then answers. */
export function gatedAgent(
  options: { store?: ReturnType<typeof createMemorySessionStore>; ui?: HostUi; gate?: boolean; text?: string; resumed?: boolean } = {},
) {
  const executed: JsonObject[] = [];
  let turn = options.resumed ? 1 : 0;
  const store = options.store ?? createMemorySessionStore();
  const gate = options.gate ?? true;
  const build = () =>
    createAgent({
      id: "served",
      name: "served-agent",
      model: MODEL,
      slots: { store },
      ...(gate ? { hooks: askEveryTool() } : {}),
      ...(options.ui ? { host: { ui: options.ui } } : {}),
      packages: [
        providerPackage("test-provider", [
          {
            id: "mock",
            async *generate() {
              turn += 1;
              if (gate && turn % 2 === 1) {
                yield { type: "tool_call" as const, call: toolCallContent(`call-${turn}`, "write", { value: "ok" }) };
                yield providerDone();
                return;
              }
              yield providerTextDelta(options.text ?? "finished");
              yield providerDone();
            },
          },
        ]),
      ],
      tools: {
        add: [
          {
            name: "write",
            parameters: { type: "object", properties: { value: { type: "string" } } },
            execute: (args, context) => {
              executed.push(args);
              return { toolCallId: context.toolCallId, name: "write", value: "done" };
            },
          },
        ],
      },
    });
  return { build, store, executed };
}

export interface TestClient {
  readonly dispatcher: Dispatcher;
  readonly events: Array<{ sessionId: string; runId: string; event: { type: string } & JsonObject }>;
  readonly settled: Array<{ sessionId: string; runId: string; result: JsonObject }>;
  readonly asked: HostUiRequestParams[];
  readonly frames: string[];
  call(method: string, params?: JsonObject): Promise<JsonValue>;
}

/** Serves `agent` over a memory pair and returns a scripted client. */
export async function connectTestClient(
  agent: Agent,
  ui: HostUi | undefined,
  answer?: (params: HostUiRequestParams) => Promise<JsonValue> | JsonValue,
  capabilities: { hostUi?: boolean; "hostUi.secret"?: boolean; agentEvents?: boolean } = { hostUi: true },
) {
  const [a, b] = createMemoryTransportPair();
  const frames: string[] = [];
  const sendB = b.send.bind(b);
  b.send = async (frame) => {
    frames.push(JSON.stringify(frame));
    await sendB(frame);
  };
  const framesB = b.frames.bind(b);
  b.frames = () => {
    const source = framesB();
    return (async function* () {
      for await (const item of source) {
        if (typeof item === "string") frames.push(item);
        yield item;
      }
    })();
  };
  const served = serveAgent(agent, { transport: a, ...(ui ? { hostUi: ui } : {}), endpointId: "ep-test" });
  const events: TestClient["events"] = [];
  const settled: TestClient["settled"] = [];
  const asked: HostUiRequestParams[] = [];
  const dispatcher = createDispatcher({
    transport: b,
    role: "client",
    capabilities,
    requests: {
      "hostUi.request": async (params) => {
        asked.push(params as unknown as HostUiRequestParams);
        return (await (answer?.(params as unknown as HostUiRequestParams) ?? { status: "unavailable" })) as JsonValue;
      },
    },
    notifications: {
      "run.event": (p) => events.push(p as never),
      "run.settled": (p) => settled.push(p as never),
    },
  });
  const initialized = await dispatcher.initialize();
  const client: TestClient = { dispatcher, events, settled, asked, frames, call: (method, params) => dispatcher.request(method, params) };
  return { client, served, initialized };
}

export { remoteHostUi };

/** Serves `agent` over a memory pair and returns the `connectAgent` proxy. */
export async function connectProxy(agent: Agent, ui: HostUi | undefined, options: ConnectAgentOptions = {}) {
  const [a, b] = createMemoryTransportPair();
  const served = serveAgent(agent, { transport: a, ...(ui ? { hostUi: ui } : {}), endpointId: "ep-proxy" });
  const proxy = await connectAgent({ kind: "memory", transport: b }, options);
  return { proxy, served, server: b };
}

/** An agent whose model says "working" and then waits for `release()` or the run's abort. With `gate`, its first turn asks to run `write`. */
export async function holdingAgent(options: { gate?: boolean } = {}) {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let turn = 0;
  const agent = await createAgent({
    id: "held",
    model: MODEL,
    slots: { store: createMemorySessionStore() },
    ...(options.gate ? { hooks: askEveryTool() } : {}),
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate(request) {
            turn += 1;
            if (options.gate && turn === 1) {
              yield { type: "tool_call" as const, call: toolCallContent("call-1", "write", {}) };
              yield providerDone();
              return;
            }
            yield providerTextDelta("working");
            await new Promise<void>((resolve, reject) => {
              const signal = request.signal;
              signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
              if (signal?.aborted) reject(signal.reason);
              void hold.then(resolve);
            });
            yield providerDone();
          },
        },
      ]),
    ],
    tools: {
      add: [
        {
          name: "write",
          parameters: { type: "object" },
          execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "write", value: "done" }),
        },
      ],
    },
  });
  return { agent, release };
}

/** Bearer values the test's `authenticate` accepts: each names a principal and, optionally, when it expires (epoch ms). */
export type Tokens = Record<string, { id: string; expiresAt?: number }>;

export const tokenAuth =
  (tokens: Tokens): Authenticate =>
  (request) => {
    const found = tokens[request.headers.get("authorization")?.slice("Bearer ".length) ?? ""];
    if (!found) return undefined;
    return {
      principal: { kind: "user", id: found.id },
      ...(found.expiresAt !== undefined ? { expiresAt: new Date(found.expiresAt).toISOString() } : {}),
    };
  };

/** A raw `prism.remote/1` client over a network transport, recording what the server pushes. */
export async function networkClient(url: string, kind: NetworkEndpoint["kind"], token: string) {
  const transport = await connectNetwork({ kind, url, token });
  const notices: Array<{ expiresAt: string; at: number }> = [];
  const settled: Array<{ runId: string; result: JsonObject }> = [];
  const dispatcher = createDispatcher({
    transport,
    role: "client",
    capabilities: { "auth.refresh": true, admin: true },
    notifications: {
      reauth_required: (params) => notices.push({ expiresAt: String(params.expiresAt), at: Date.now() }),
      "run.settled": (params) => settled.push(params as never),
    },
  });
  const initialized = await dispatcher.initialize();
  let closed = false;
  void dispatcher.closed.then(() => {
    closed = true;
  });
  const call = (method: string, params?: JsonObject) => dispatcher.request(method, params);
  /** Opens a new session and starts one run in it. */
  const run = async () => {
    const { sessionId } = (await call("sessions.open")) as { sessionId: string };
    const { runId } = (await call("run", { sessionId, input: "go" })) as { runId: string };
    return { sessionId, runId };
  };
  return { dispatcher, initialized, call, run, notices, settled, isClosed: () => closed, close: () => dispatcher.close() };
}

/** The `code` a call is refused with, or `undefined` when it succeeds. */
export const refusalOf = (call: Promise<unknown>): Promise<string | undefined> =>
  call.then(
    () => undefined,
    (error: unknown) => (error instanceof RemoteError ? error.code : String(error)),
  );
