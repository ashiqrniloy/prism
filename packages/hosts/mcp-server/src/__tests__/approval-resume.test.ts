import { afterEach, describe, it, setSystemTime } from "bun:test";
import assert from "node:assert/strict";
import {
  type Agent,
  type AgentConfig,
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  providerDone,
  providerTextDelta,
  type SessionStore,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { serveMcp } from "../index.js";
import type { PrismMcpAuthorization, ServeMcpOptions } from "../types.js";

// Plan 262 Task 6 (HP-07): an approval suspended over stateless HTTP resumes on a later request, on another
// server instance, from the signed `requestState` and the session's stored suspension.

const STATE_KEY = new Uint8Array(32).fill(7);
const open: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  setSystemTime();
  while (open.length > 0) await open.pop()?.close();
});

/**
 * An approval-gated agent over `store`: a turn after a tool result answers `published`, any other turn asks
 * for `publish_draft`. Stateless across instances, so a second agent on the same store can resume the run.
 */
async function approvalAgent(store: SessionStore, executed: string[], hooks: AgentConfig["hooks"] = askEveryTool()): Promise<Agent> {
  const agent = await createAgent({
    id: "mcp-resume-agent",
    model: { provider: "mock", model: "mock" },
    slots: { store },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate(request) {
            if (request.messages.some((message) => message.role === "tool")) {
              yield providerTextDelta("published");
              yield providerDone();
              return;
            }
            yield { type: "tool_call" as const, call: toolCallContent("call-1", "publish_draft", { path: "a.txt" }) };
            yield providerDone();
          },
        },
      ]),
    ],
    hooks,
    tools: {
      add: [
        {
          name: "publish_draft",
          parameters: { type: "object" },
          execute: (_args, context) => {
            executed.push(context.toolCallId);
            return { toolCallId: context.toolCallId, name: "publish_draft", value: "published" };
          },
        },
      ],
    },
  });
  open.push({ close: () => agent.dispose() });
  return agent;
}

/** Bearer `alice` / `bob` → an auth client id; `x-tenant` → the ownership scope `authorize` returns. */
function httpServer(agent: Agent, extra: Partial<ServeMcpOptions> = {}) {
  const handle = serveMcp(agent, {
    http: {
      requestStateKey: STATE_KEY,
      resolveAuthInfo: (request) => {
        const token = request.headers.get("authorization")?.replace(/^Bearer /, "");
        return token ? { token, clientId: `client-${token}`, scopes: [] } : undefined;
      },
    },
    authorize: ({ authInfo, sessionId }): PrismMcpAuthorization | false => {
      assert.equal(sessionId, undefined, "modern-era stateless requests carry no MCP session id");
      return authInfo ? { allowed: true, ownership: { tenantId: "tenant-a", userId: authInfo.clientId } } : false;
    },
    ...extra,
  });
  open.push(handle);
  assert.ok(handle.handler);
  return handle.handler;
}

interface Sent {
  readonly url: string;
  readonly init: RequestInit;
  readonly body: string;
}

/**
 * A modern-era client with form elicitation that answers every approval `allow_once`. `route` picks the handler
 * (and may rewrite headers) per `tools/call` attempt: 0 is the first call, 1 the follow-up the client sends with
 * `inputResponses` and the echoed `requestState`.
 */
async function modernClient(options: {
  readonly route: (attempt: number) => { handler: (request: Request) => Promise<Response>; headers?: Record<string, string> };
  readonly onElicit?: (params: unknown) => void;
}) {
  const sent: Sent[] = [];
  let attempt = 0;
  const client = new Client(
    { name: "resume-client", version: "1.0.0" },
    { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  client.setRequestHandler("elicitation/create", async (request) => {
    options.onElicit?.(request.params);
    return { action: "accept", content: { outcome: "allow_once" } };
  });
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1/mcp"), {
    requestInit: { headers: { authorization: "Bearer alice" } },
    fetch: async (url, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      const isCall = body.includes('"tools/call"');
      const target = options.route(isCall ? attempt : 0);
      if (isCall) attempt += 1;
      const headers = new Headers(init?.headers);
      for (const [name, value] of Object.entries(target.headers ?? {})) headers.set(name, value);
      const next: RequestInit = { ...init, headers };
      if (isCall) sent.push({ url: String(url), init: next, body });
      return target.handler(new Request(url, next));
    },
  });
  await client.connect(transport);
  open.push({ close: () => client.close() });
  return { client, sent, call: () => client.callTool({ name: "prompt", arguments: { prompt: "publish it" } }) };
}

function replay(handler: (request: Request) => Promise<Response>, sent: Sent): Promise<Response> {
  return handler(new Request(sent.url, { ...sent.init, body: sent.body }));
}

describe("serveMcp approvals over stateless HTTP", () => {
  it("stateless_approval_resumes_on_a_new_request", async () => {
    const store = createMemorySessionStore();
    const executed: string[] = [];
    // Two agents and two handlers over one store: the follow-up reaches a server that never saw the first call.
    const first = httpServer(await approvalAgent(store, executed));
    const second = httpServer(await approvalAgent(store, executed));
    const { call, sent } = await modernClient({ route: (attempt) => ({ handler: attempt === 0 ? first : second }) });

    const result = await call();
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    assert.match(JSON.stringify(result.content), /published/);
    assert.deepEqual(executed, ["call-1"]);
    assert.equal(sent.length, 2, "one suspended call, one follow-up");
    assert.match(sent[1]?.body ?? "", /"requestState"/);
    assert.match(sent[1]?.body ?? "", /"inputResponses"/);

    // A replay of the follow-up finds the suspension consumed: it fails closed and runs nothing.
    const replayed = await (await replay(second, sent[1] as Sent)).text();
    assert.match(replayed, /ERR_PRISM_MCP_APPROVAL_REQUIRED/);
    assert.deepEqual(executed, ["call-1"]);
  });

  it("held_call_is_offered_as_a_recheck_until_its_holder_lets_go", async () => {
    const store = createMemorySessionStore();
    const executed: string[] = [];
    const asked: { message?: string; requestedSchema?: { properties?: { outcome?: { enum?: string[] } } } }[] = [];
    let looks = 0;
    const hold: AgentConfig["hooks"] = (hooks) => hooks.on("tool.call", () => (++looks > 2 ? undefined : { hold: "needs two leads" }));
    const handler = httpServer(await approvalAgent(store, executed, hold));
    const { call } = await modernClient({
      route: () => ({ handler }),
      onElicit: (params) => {
        asked.push(params as (typeof asked)[number]);
        assert.deepEqual(executed, [], "allow_once released nothing");
      },
    });
    const result = await call();
    assert.match(JSON.stringify(result.content), /published/);
    assert.deepEqual(executed, ["call-1"], "it ran only after the holder let go");
    assert.equal(asked.length, 2);
    assert.equal(asked[0]?.message, "Check publish_draft (held by host) again? allow_once checks again and does not release the call.");
    assert.deepEqual(asked[0]?.requestedSchema?.properties?.outcome?.enum, ["allow_once", "reject_once", "reject_for_run"]);
  });

  it("request_state_from_another_principal_is_refused", async () => {
    const store = createMemorySessionStore();
    const executed: string[] = [];
    const handler = httpServer(await approvalAgent(store, executed));

    // Another client (bob) echoing alice's state: the SDK codec's bind check refuses it.
    const stolen = await modernClient({
      route: (attempt) => ({ handler, ...(attempt === 1 ? { headers: { authorization: "Bearer bob" } } : {}) }),
    });
    await assert.rejects(stolen.call(), /Invalid or expired requestState/);
    assert.deepEqual(executed, []);

    // The same follow-up under alice's token still resumes: the refusal consumed nothing.
    const ownerFollowUp = { ...(stolen.sent[1] as Sent) };
    const headers = new Headers(ownerFollowUp.init.headers);
    headers.set("authorization", "Bearer alice");
    const resumed = await (await replay(handler, { ...ownerFollowUp, init: { ...ownerFollowUp.init, headers } })).text();
    assert.match(resumed, /published/);
    assert.deepEqual(executed, ["call-1"]);
  });

  it("request_state_under_another_ownership_scope_is_not_found", async () => {
    const store = createMemorySessionStore();
    const executed: string[] = [];
    let tenant = "tenant-a";
    const handler = httpServer(await approvalAgent(store, executed), {
      authorize: ({ authInfo }) => (authInfo ? { allowed: true, ownership: { tenantId: tenant } } : false),
    });
    // Same client id, but `authorize` now scopes the caller to another tenant before the follow-up.
    const { call } = await modernClient({
      route: () => ({ handler }),
      onElicit: () => {
        tenant = "tenant-b";
      },
    });
    const result = await call();
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /ERR_PRISM_MCP_SESSION_NOT_FOUND/);
    assert.deepEqual(executed, []);
  });

  it("expired_request_state_is_refused", async () => {
    const store = createMemorySessionStore();
    const executed: string[] = [];
    const handler = httpServer(await approvalAgent(store, executed));
    const { call } = await modernClient({
      route: () => ({ handler }),
      // The client answers after the state's ten-minute lifetime.
      onElicit: () => setSystemTime(new Date(Date.now() + 601_000)),
    });
    await assert.rejects(call(), /Invalid or expired requestState/);
    assert.deepEqual(executed, []);
  });

  it("http_with_approvals_and_no_state_key_refuses_to_start", async () => {
    const agent = await approvalAgent(createMemorySessionStore(), []);
    const authorize = () => ({ allowed: true as const });
    assert.throws(() => serveMcp(agent, { http: {}, authorize }), /ERR_PRISM_MCP_CONFIG: .*http\.requestStateKey/);
    assert.throws(
      () => serveMcp(agent, { http: { requestStateKey: "a-literal-secret-that-is-long-enough!!" }, authorize }),
      /ERR_PRISM_MCP_CONFIG: http\.requestStateKey must be an env: or keyring: ref \(literal\)/,
    );
    assert.throws(
      () => serveMcp(agent, { http: { requestStateKey: new Uint8Array(16) }, authorize }),
      /ERR_PRISM_MCP_CONFIG: http\.requestStateKey must be at least 32 bytes/,
    );
    process.env.PRISM_TEST_MCP_STATE_KEY = "s".repeat(32);
    try {
      open.push(serveMcp(agent, { http: { requestStateKey: "env:PRISM_TEST_MCP_STATE_KEY" }, authorize }));
    } finally {
      delete process.env.PRISM_TEST_MCP_STATE_KEY;
    }
    // Approvals off: no key needed, and a suspended run answers approval-required instead of input_required.
    const executed: string[] = [];
    const denying = serveMcp(await approvalAgent(createMemorySessionStore(), executed), {
      http: { resolveAuthInfo: () => ({ token: "t", clientId: "c", scopes: [] }) },
      authorize,
      approvals: "deny",
    });
    open.push(denying);
    assert.ok(denying.handler);
    const { call } = await modernClient({ route: () => ({ handler: denying.handler as (request: Request) => Promise<Response> }) });
    const result = await call();
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /ERR_PRISM_MCP_APPROVAL_REQUIRED: Approval required: publish_draft/);
    assert.deepEqual(executed, []);
  });
});
