import {
  type Agent,
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  providerDone,
  providerTextDelta,
  type SessionStore,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { type A2AAgentCard, type A2AAuthorization, type ServeA2AOptions, serveA2A } from "../index.js";

export const ENDPOINT = "https://agents.example.test/a2a";

export const card: A2AAgentCard = {
  name: "Reviewer",
  description: "Reviews diffs.",
  version: "1.0.0",
  supportedInterfaces: [{ url: ENDPOINT, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  skills: [{ id: "review", name: "Review", description: "Reviews a diff.", tags: ["code"] }],
};

/** `Bearer <user>` or `Bearer <user>/<tenant>`: the principal is the user, the scope the tenant when one is given. */
export function byBearer({ request }: { request: Request }): A2AAuthorization | false {
  const [user, tenantId] =
    request.headers
      .get("authorization")
      ?.replace(/^Bearer /, "")
      .split("/") ?? [];
  if (user !== "alice" && user !== "bob") return false;
  return { principal: { kind: "user", id: user }, ...(tenantId ? { ownership: { tenantId, userId: user } } : {}) };
}

let seq = 0;
export function rpc(method: string, params: unknown, user = "alice"): Request {
  return new Request(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", "a2a-version": "1.0", authorization: `Bearer ${user}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }),
  });
}

export function send(text: string, extra: { contextId?: string; taskId?: string; configuration?: Record<string, unknown> } = {}) {
  const { configuration, ...message } = extra;
  return {
    message: { messageId: `m-${++seq}`, role: "ROLE_USER", parts: [{ text }], ...message },
    ...(configuration ? { configuration } : {}),
  };
}

export interface RpcReply {
  readonly result?: any;
  readonly error?: { readonly code: number; readonly message: string };
}

export type Handle = ReturnType<typeof serveA2A>;

export async function call(handle: Handle, method: string, params: unknown, user?: string): Promise<RpcReply> {
  return (await (await handle(rpc(method, params, user))).json()) as RpcReply;
}

export function serve(agent: Agent, extra: Partial<ServeA2AOptions> = {}): Handle {
  return serveA2A(agent, { card, authorize: byBearer, ...extra });
}

/** Resolves when `open()` is called; a run's abort rejects the wait. */
export function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    open,
    wait: (signal?: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        void opened.then(resolve);
      }),
  };
}

/** Answers `texts`; `before(index)` is awaited ahead of each one. */
export function textAgent(
  options: { store?: SessionStore; texts?: readonly string[]; before?: (index: number, signal?: AbortSignal) => Promise<void> } = {},
): Promise<Agent> {
  return createAgent({
    id: "a2a-text",
    model: { provider: "mock", model: "mock" },
    slots: { store: options.store ?? createMemorySessionStore() },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate(request) {
            for (const [index, text] of (options.texts ?? ["done"]).entries()) {
              await options.before?.(index, request.signal);
              yield providerTextDelta(text);
            }
            yield providerDone();
          },
        },
      ]),
    ],
  });
}

/** Asks to call `publish_draft` on every odd model turn; `turns` is the script position across restarts. */
export function approvalAgent(store: SessionStore = createMemorySessionStore(), turns: { n: number } = { n: 0 }): Promise<Agent> {
  return createAgent({
    id: "a2a-approvals",
    model: { provider: "mock", model: "mock" },
    slots: { store },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate() {
            if (++turns.n % 2 === 1) {
              yield { type: "tool_call" as const, call: toolCallContent(`call-${turns.n}`, "publish_draft", { path: "a.txt" }) };
            } else yield providerTextDelta("published");
            yield providerDone();
          },
        },
      ]),
    ],
    hooks: askEveryTool(),
    tools: {
      add: [
        {
          name: "publish_draft",
          parameters: { type: "object" },
          execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "publish_draft", value: "published" }),
        },
      ],
    },
  });
}
