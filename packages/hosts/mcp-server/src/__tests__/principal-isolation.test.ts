import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type Agent,
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  type Principal,
  providerDone,
  providerTextDelta,
  providerToolCall,
  type Session,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { principalIsolationConformance } from "@arnilo/prism/testing";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { serveMcp } from "../index.js";

/** Signs approval request state over HTTP (`http.requestStateKey`). */
const STATE_KEY = new Uint8Array(32).fill(7);

const ORIGIN = "https://mcp-isolation.example.test";
const open: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  while (open.length > 0) await open.pop()?.close();
});

const AUTH_BY_TOKEN: Readonly<Record<string, { readonly clientId: string; readonly tenantId: string; readonly userId: string }>> = {
  "Bearer token-alice": { clientId: "client-alice", tenantId: "tenant-alice", userId: "alice" },
  "Bearer token-bob": { clientId: "client-bob", tenantId: "tenant-bob", userId: "bob" },
};

describe("serveMcp two-principal isolation conformance", () => {
  it("principal_isolation_mcp_server", async () => {
    const store = createMemorySessionStore();
    const executed: string[] = [];
    let callSeq = 0;

    const agent = await createAgent({
      id: "mcp-principal-isolation",
      model: { provider: "mock", model: "mock" },
      slots: { store },
      hooks: askEveryTool("approval required"),
      packages: [
        providerPackage("test-pi-mcp", [
          {
            id: "mock",
            async *generate(request) {
              const last = request.messages.at(-1);
              if (last?.role === "tool") {
                yield providerTextDelta("approved-mcp");
                yield providerDone();
                return;
              }
              const text =
                last?.role === "user"
                  ? last.content
                      .filter((p): p is { readonly type: "text"; readonly text: string } => p.type === "text")
                      .map((p) => p.text)
                      .join(" ")
                  : "";
              if (text.startsWith("suspend:")) {
                yield providerToolCall(toolCallContent(`mcp-call-${++callSeq}`, "publish_draft", { text }));
                yield providerDone();
                return;
              }
              yield providerTextDelta(`reply:${text}`);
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
            execute: (_args, context) => {
              executed.push(context.toolCallId);
              return { toolCallId: context.toolCallId, name: "publish_draft", value: "published" };
            },
          },
        ],
      },
    });
    open.push({ close: () => agent.dispose() });

    const approvalBySession = new Map<string, string>();
    const origSession = agent.session.bind(agent);
    (agent as { session: Agent["session"] }).session = async (opts) => {
      const s = await origSession(opts);
      const origRun = s.run.bind(s);
      (s as { run: Session["run"] }).run = async (input, runOpts) => {
        const res = await origRun(input, runOpts);
        const approvalId = res.pending?.[0]?.approvalId;
        if (approvalId) approvalBySession.set(s.id, approvalId);
        return res;
      };
      return s;
    };

    let sessionSeq = 0;
    function newStatefulHandler() {
      const handle = serveMcp(agent, {
        http: {
          requestStateKey: STATE_KEY,
          allowedOrigins: [ORIGIN],
          sessionIdGenerator: () => `mcp-sess-${++sessionSeq}`,
          resolveAuthInfo: (request) => {
            const token = request.headers.get("authorization") ?? "";
            const info = AUTH_BY_TOKEN[token];
            return info
              ? { token, clientId: info.clientId, scopes: [], extra: { tenantId: info.tenantId, userId: info.userId } }
              : undefined;
          },
          resolveIdentity: (_request, authInfo) => (authInfo?.clientId ? { id: authInfo.clientId } : false),
        },
        authorize: ({ authInfo }) => {
          const extra = authInfo?.extra as { tenantId?: string; userId?: string } | undefined;
          if (!extra?.tenantId || !extra.userId) return false;
          return { allowed: true, ownership: { tenantId: extra.tenantId, userId: extra.userId } };
        },
      });
      open.push(handle);
      assert.ok(handle.handler);
      return handle.handler;
    }

    const fallbackHandler = newStatefulHandler();
    const sessionTable = new Map<
      string,
      {
        readonly handler: (request: Request) => Promise<Response>;
        readonly ownerId: string;
        readonly resumeOwner?: () => Promise<unknown>;
      }
    >();

    async function connectStateful(
      principal: Principal,
      onElicit?: () => Promise<{ readonly action: "accept"; readonly content: { readonly outcome: "allow_once" } }>,
    ) {
      const handler = newStatefulHandler();
      const client = new Client(
        { name: `mcp-${principal.id}`, version: "1.0.0" },
        { capabilities: onElicit ? { elicitation: { form: {} } } : {} },
      );
      if (onElicit) {
        client.setRequestHandler("elicitation/create", onElicit);
      }
      const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1/mcp"), {
        requestInit: { headers: { origin: ORIGIN, authorization: `Bearer token-${principal.id}` } },
        fetch: (url, init) => handler(new Request(url, init)),
      });
      await client.connect(transport);
      open.push({ close: () => client.close() });
      return { handler, client, transport };
    }

    async function rawToolCall(
      handler: (request: Request) => Promise<Response>,
      principal: Principal,
      sessionId: string,
      approvalId: string,
    ) {
      const response = await handler(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: {
            origin: ORIGIN,
            authorization: `Bearer token-${principal.id}`,
            "mcp-protocol-version": "2025-06-18",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-session-id": sessionId,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "prompt",
              arguments: { prompt: "resume" },
              inputResponses: { [approvalId]: { action: "accept", content: { outcome: "allow_once" } } },
            },
          }),
        }),
      );
      if (!response.ok) {
        throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
      }
      return await response.text();
    }

    const result = await principalIsolationConformance(
      {
        surface: "mcp-server",
        snapshot: (id) => store.list(id),
        isNotFound: (error) => (error as { status?: unknown }).status === 404,
        skipReasons: {
          list: "MCP wire exposes no session list operation",
          read: "MCP wire exposes no session transcript read operation",
          search: "MCP wire exposes no session search operation",
          fork: "MCP wire exposes no session fork operation",
          delete: "MCP wire exposes no session delete operation",
        },
        open: (principal) => ({
          async create({ marker }) {
            const { handler, client, transport } = await connectStateful(principal);
            const res = await client.callTool({ name: "prompt", arguments: { prompt: `hello ${marker}` } });
            assert.notEqual(res.isError, true);
            assert.ok(transport.sessionId);
            sessionTable.set(transport.sessionId, { handler, ownerId: principal.id });
            return transport.sessionId;
          },
          async createSuspended({ marker }) {
            const { handler, client, transport } = await connectStateful(principal, async () => ({
              action: "accept",
              content: { outcome: "allow_once" },
            }));
            assert.ok(transport.sessionId);
            const sessionId = transport.sessionId;
            // Send the initial suspending tools/call via raw HTTP POST and abort once the server
            // has persisted the pending approval (before answering elicitation), leaving it suspended.
            const abort = new AbortController();
            const pendingReady = new Promise<void>((resolve) => {
              const check = () => {
                if (approvalBySession.has(sessionId)) {
                  resolve();
                  return;
                }
                setTimeout(check, 2);
              };
              check();
            });
            const inflight = handler(
              new Request("http://127.0.0.1/mcp", {
                method: "POST",
                signal: abort.signal,
                headers: {
                  origin: ORIGIN,
                  authorization: `Bearer token-${principal.id}`,
                  "mcp-protocol-version": "2025-06-18",
                  "content-type": "application/json",
                  accept: "application/json, text/event-stream",
                  "mcp-session-id": sessionId,
                },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: 99,
                  method: "tools/call",
                  params: { name: "prompt", arguments: { prompt: `suspend:${marker}` } },
                }),
              }),
            ).catch(() => undefined);
            await pendingReady;
            // Give serveMcp one tick to store `pending.set(key, ...)` right after `session.run` resolves.
            await new Promise((r) => setTimeout(r, 10));
            abort.abort();
            await inflight;
            const approvalId = approvalBySession.get(sessionId);
            assert.ok(approvalId, "expected pending approval on suspended MCP session");
            sessionTable.set(sessionId, {
              handler,
              ownerId: principal.id,
              resumeOwner: async () => {
                const res = (await client.request({
                  method: "tools/call",
                  params: {
                    name: "prompt",
                    arguments: { prompt: "resume" },
                    inputResponses: { [approvalId]: { action: "accept", content: { outcome: "allow_once" } } },
                  },
                } as never)) as { isError?: boolean; content?: unknown };
                assert.notEqual(res.isError, true);
                assert.match(JSON.stringify(res.content), /approved-mcp/);
                return res.content;
              },
            });
            return sessionId;
          },
          async resume(id) {
            const approvalId = approvalBySession.get(id) ?? "missing-approval";
            const entry = sessionTable.get(id);
            if (entry && entry.ownerId === principal.id && entry.resumeOwner) {
              return await entry.resumeOwner();
            }
            return await rawToolCall(entry?.handler ?? fallbackHandler, principal, id, approvalId);
          },
        }),
      },
      {
        principals: [
          { kind: "user", id: "alice" },
          { kind: "user", id: "bob" },
        ],
      },
    );

    assert.equal(result.ok, true, JSON.stringify(result.failures));
    assert.deepEqual(result.failures, []);
    assert.equal(executed.length, 2);
    assert.deepEqual([...new Set(result.skipped.map((c) => c.operation))].sort(), ["delete", "fork", "list", "read", "search"]);
  });
});
