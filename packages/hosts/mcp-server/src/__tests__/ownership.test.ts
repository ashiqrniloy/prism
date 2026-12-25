import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type Agent,
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  definePackage,
  type OwnershipScope,
  providerDone,
  providerTextDelta,
  type Session,
  SessionNotFoundError,
  type SessionStore,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { mockProvider } from "@arnilo/prism/testing";
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { serveMcp } from "../index.js";
import type { PrismMcpAuthorization } from "../types.js";

/** Signs approval request state over HTTP (`http.requestStateKey`). */
const STATE_KEY = new Uint8Array(32).fill(7);

const open: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  while (open.length > 0) await open.pop()?.close();
});

function countHandles(agent: Agent): { open(): number; opened(): number } {
  let live = 0;
  let total = 0;
  const session = agent.session.bind(agent);
  (agent as { session: Agent["session"] }).session = async (options) => {
    const handle = await session(options);
    live += 1;
    total += 1;
    const close = handle.close.bind(handle);
    let closed = false;
    (handle as { close: Session["close"] }).close = async () => {
      if (!closed) {
        closed = true;
        live -= 1;
      }
      await close();
    };
    return handle;
  };
  return { open: () => live, opened: () => total };
}

function handlerOf(handle: { handler?: (request: Request) => Promise<Response> }): (request: Request) => Promise<Response> {
  assert.ok(handle.handler, "{ http } exposes a web-standard handler");
  return handle.handler;
}

async function httpClient(
  handler: (request: Request) => Promise<Response>,
  options: { headers?: Record<string, string>; capabilities?: Record<string, unknown> } = {},
) {
  const client = new Client({ name: "ownership-client", version: "1.0.0" }, { capabilities: options.capabilities ?? {} });
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1/mcp"), {
    requestInit: { headers: options.headers ?? {} },
    fetch: (url, init) => handler(new Request(url, init)),
  });
  await client.connect(transport);
  open.push({ close: () => client.close() });
  return { client, transport };
}

async function allEntries(store: SessionStore, sessionId: string) {
  return await store.list(sessionId);
}

describe("serveMcp ownership and metadata", () => {
  it("authorized_ownership_scopes_the_session", async () => {
    const store = createMemorySessionStore();
    const observedOwnership: Array<OwnershipScope | undefined> = [];
    const observer = definePackage({
      name: "ownership-observer",
      version: "1.0.0",
      requires: { api: 2 },
      setup(prism) {
        prism.hooks.on("turn.before", (_input, ctx) => {
          observedOwnership.push(ctx.session?.ownership);
          return undefined;
        });
      },
    });
    const agent = await createAgent({
      id: "mcp-ownership-agent",
      model: { provider: "mock", model: "mock" },
      slots: { store },
      packages: [observer(), mockProvider([[providerTextDelta("scoped reply"), providerDone()]])],
    });
    open.push({ close: () => agent.dispose() });

    const handle = serveMcp(agent, {
      http: {
        requestStateKey: STATE_KEY,
        allowedOrigins: ["https://example.test"],
        sessionIdGenerator: () => "stateful-a",
        resolveAuthInfo: (request) => {
          const token = request.headers.get("authorization") ?? "";
          return token === "Bearer token-a"
            ? { token, clientId: "client-a", scopes: [], extra: { tenantId: "tenant-a", userId: "user-a" } }
            : undefined;
        },
        resolveIdentity: (_request, authInfo) => (authInfo?.clientId === "client-a" ? { id: "principal-a" } : false),
      },
      authorize: ({ authInfo }) => {
        const extra = authInfo?.extra as { tenantId?: string; userId?: string } | undefined;
        if (!extra?.tenantId || !extra.userId) return false;
        return { allowed: true, ownership: { tenantId: extra.tenantId, userId: extra.userId } };
      },
    });
    open.push(handle);

    const { client, transport } = await httpClient(handlerOf(handle), {
      headers: { origin: "https://example.test", authorization: "Bearer token-a" },
    });
    const result = await client.callTool({ name: "prompt", arguments: { prompt: "hello" } });
    assert.notEqual(result.isError, true);
    assert.match(JSON.stringify(result.content), /scoped reply/);
    assert.deepEqual(observedOwnership, [{ tenantId: "tenant-a", userId: "user-a" }]);

    const entries = await allEntries(store, "stateful-a");
    assert.ok(entries.length > 0, "stored session has persisted entries");
    for (const entry of entries) {
      assert.equal(entry.metadata?.tenantId, "tenant-a");
      assert.equal(entry.metadata?.userId, "user-a");
    }

    await assert.rejects(agent.session({ id: "stateful-a", ownership: { tenantId: "tenant-b" } }), SessionNotFoundError);
    const sameScope = await agent.session({ id: "stateful-a", ownership: { tenantId: "tenant-a", userId: "user-a" } });
    await sameScope.close();
    await transport.terminateSession();
  });

  it("stateless_http_open_scopes_the_session_and_closes_handle", async () => {
    const store = createMemorySessionStore();
    const seenSessionIds: string[] = [];
    const commandOwnership: Array<OwnershipScope | undefined> = [];
    const seenMetadata: Array<Readonly<Record<string, unknown>> | undefined> = [];
    let turn = 0;
    const inspector = definePackage({
      name: "stateless-inspector",
      version: "1.0.0",
      requires: { api: 2 },
      setup(prism) {
        prism.hooks.on("turn.before", (_input, ctx) => {
          if (!seenSessionIds.includes(ctx.sessionId)) seenSessionIds.push(ctx.sessionId);
          return undefined;
        });
        prism.tools.register({
          name: "echo_meta",
          parameters: { type: "object" },
          execute: (_args, context) => {
            seenMetadata.push(context.metadata);
            return { toolCallId: context.toolCallId, name: "echo_meta", value: "ok" };
          },
        });
        prism.commands.register({
          name: "whoami",
          description: "Report session ownership",
          run: (_args, context) => {
            commandOwnership.push(context.session?.ownership);
            return { ownership: context.session?.ownership ?? null };
          },
        });
      },
    });
    const agent = await createAgent({
      id: "mcp-stateless-ownership-agent",
      model: { provider: "mock", model: "mock" },
      slots: { store },
      packages: [
        inspector(),
        providerPackage("test-provider", [
          {
            id: "mock",
            async *generate() {
              turn += 1;
              if (turn % 2 === 1) {
                yield { type: "tool_call" as const, call: toolCallContent(`call-${turn}`, "echo_meta", {}) };
                yield providerDone();
                return;
              }
              yield providerTextDelta("ok");
              yield providerDone();
            },
          },
        ]),
      ],
    });
    open.push({ close: () => agent.dispose() });
    const handles = countHandles(agent);

    const handle = serveMcp(agent, {
      http: {
        requestStateKey: STATE_KEY,
        resolveAuthInfo: (request) => {
          const token = request.headers.get("authorization") ?? "";
          if (token === "Bearer a") return { token, clientId: "c-a", scopes: [], extra: { tenantId: "t-a", userId: "u-a" } };
          if (token === "Bearer b") return { token, clientId: "c-b", scopes: [], extra: { tenantId: "t-b", userId: "u-b" } };
          return undefined;
        },
      },
      authorize: ({ authInfo }) => {
        const extra = authInfo?.extra as { tenantId?: string; userId?: string } | undefined;
        if (!extra?.tenantId) return false;
        return {
          allowed: true,
          ownership: { tenantId: extra.tenantId, userId: extra.userId },
          metadata: { clientId: authInfo?.clientId },
        };
      },
      prompts: ["whoami"],
    });
    open.push(handle);

    const clientA = await httpClient(handlerOf(handle), { headers: { authorization: "Bearer a" } });
    const clientB = await httpClient(handlerOf(handle), { headers: { authorization: "Bearer b" } });

    const resA = await clientA.client.callTool({ name: "prompt", arguments: { prompt: "from a" } });
    assert.notEqual(resA.isError, true);
    assert.equal(handles.open(), 0);

    const resB = await clientB.client.callTool({ name: "prompt", arguments: { prompt: "from b" } });
    assert.notEqual(resB.isError, true);
    assert.equal(handles.open(), 0);

    assert.equal(seenSessionIds.length, 2);
    assert.notEqual(seenSessionIds[0], seenSessionIds[1]);
    const [sessionA = "", sessionB = ""] = seenSessionIds;
    const entriesA = await allEntries(store, sessionA);
    const entriesB = await allEntries(store, sessionB);
    assert.ok(entriesA.length > 0 && entriesA.every((e) => e.metadata?.tenantId === "t-a" && e.metadata?.userId === "u-a"));
    assert.ok(entriesB.length > 0 && entriesB.every((e) => e.metadata?.tenantId === "t-b" && e.metadata?.userId === "u-b"));
    assert.equal(seenMetadata[0]?.clientId, "c-a");
    assert.equal(seenMetadata[1]?.clientId, "c-b");

    const promptA = await clientA.client.getPrompt({ name: "whoami", arguments: {} });
    const textA = (promptA.messages[0]?.content as { text?: string } | undefined)?.text ?? "";
    assert.deepEqual(JSON.parse(textA), { ownership: { tenantId: "t-a", userId: "u-a" } });
    assert.deepEqual(commandOwnership, [{ tenantId: "t-a", userId: "u-a" }]);
    assert.equal(handles.open(), 0);
  });

  it("metadata_reaches_run_and_resume", async () => {
    const runMetadata: Array<Readonly<Record<string, unknown>> | undefined> = [];
    const resumeMetadata: Array<Readonly<Record<string, unknown>> | undefined> = [];
    let turn = 0;
    const agent = await createAgent({
      id: "mcp-metadata-agent",
      model: { provider: "mock", model: "mock" },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackage("test-provider", [
          {
            id: "mock",
            async *generate() {
              turn += 1;
              if (turn === 1) {
                yield { type: "tool_call" as const, call: toolCallContent("call-read", "read_info", {}) };
                yield providerDone();
                return;
              }
              if (turn === 2) {
                yield { type: "tool_call" as const, call: toolCallContent("call-pub", "publish_draft", { path: "a.txt" }) };
                yield providerDone();
                return;
              }
              yield providerTextDelta("published");
              yield providerDone();
            },
          },
        ]),
      ],
      hooks: (hooks) => {
        hooks.on("tool.call", (input) => (input.name === "publish_draft" ? { ask: "confirm publish" } : undefined));
      },
      tools: {
        add: [
          {
            name: "read_info",
            parameters: { type: "object" },
            execute: (_args, context) => {
              runMetadata.push(context.metadata);
              return { toolCallId: context.toolCallId, name: "read_info", value: "info" };
            },
          },
          {
            name: "publish_draft",
            parameters: { type: "object" },
            execute: (_args, context) => {
              resumeMetadata.push(context.metadata);
              return { toolCallId: context.toolCallId, name: "publish_draft", value: "published" };
            },
          },
        ],
      },
    });
    open.push({ close: () => agent.dispose() });

    let authCall = 0;
    const client = new Client({ name: "meta-client", version: "1.0.0" }, { capabilities: { elicitation: { form: {} } } });
    client.setRequestHandler("elicitation/create", () => ({ action: "accept", content: { outcome: "allow_once" } }) as never);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const handle = serveMcp(agent, {
      transport: serverTransport,
      authorize: () => {
        authCall += 1;
        return {
          allowed: true,
          ownership: { tenantId: "tenant-meta" },
          metadata: { phase: authCall === 1 ? "initial" : "resume", call: authCall },
        };
      },
    });
    open.push(handle);
    open.push({ close: () => client.close() });
    await client.connect(clientTransport);

    const result = await client.callTool({ name: "prompt", arguments: { prompt: "publish it" } });
    assert.notEqual(result.isError, true);
    assert.match(JSON.stringify(result.content), /published/);
    assert.equal(authCall, 2);
    assert.equal(runMetadata.length, 1);
    assert.equal(runMetadata[0]?.phase, "initial");
    assert.equal(runMetadata[0]?.call, 1);
    assert.equal(resumeMetadata.length, 1);
    assert.equal(resumeMetadata[0]?.phase, "resume");
    assert.equal(resumeMetadata[0]?.call, 2);
  });

  it("cross_identity_stateful_http_is_404_and_release_stays_aligned", async () => {
    const store = createMemorySessionStore();
    const agent = await createAgent({
      id: "mcp-cross-identity-agent",
      model: { provider: "mock", model: "mock" },
      slots: { store },
      packages: [mockProvider([[providerTextDelta("a-reply"), providerDone()]])],
    });
    open.push({ close: () => agent.dispose() });
    const handles = countHandles(agent);

    let nextId = 0;
    const authCalls: string[] = [];
    const handle = serveMcp(agent, {
      http: {
        requestStateKey: STATE_KEY,
        allowedOrigins: ["https://example.test"],
        sessionIdGenerator: () => `sid-${++nextId}`,
        resolveAuthInfo: (request) => {
          const token = request.headers.get("authorization") ?? "";
          if (token === "Bearer a") return { token, clientId: "a", scopes: [], extra: { tenantId: "tenant-a" } };
          if (token === "Bearer b") return { token, clientId: "b", scopes: [], extra: { tenantId: "tenant-b" } };
          return undefined;
        },
        resolveIdentity: (_request, authInfo) =>
          authInfo?.clientId === "a" ? { id: "principal-a" } : authInfo?.clientId === "b" ? { id: "principal-b" } : false,
      },
      authorize: ({ authInfo }) => {
        const tenantId = (authInfo?.extra as { tenantId?: string } | undefined)?.tenantId;
        if (!tenantId) return false;
        authCalls.push(tenantId);
        return { allowed: true, ownership: { tenantId } };
      },
    });
    open.push(handle);
    const handler = handlerOf(handle);

    const { client: clientA, transport: transportA } = await httpClient(handler, {
      headers: { origin: "https://example.test", authorization: "Bearer a" },
    });
    const okA = await clientA.callTool({ name: "prompt", arguments: { prompt: "secret for a" } });
    assert.notEqual(okA.isError, true);
    assert.equal(handles.open(), 1);
    const sessionIdA = transportA.sessionId;
    assert.equal(sessionIdA, "sid-1");

    // Principal B replays Principal A's session id over HTTP: wire rejects with 404 before authorize or session access.
    const stolen = await handler(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: {
          origin: "https://example.test",
          authorization: "Bearer b",
          "mcp-session-id": sessionIdA,
          "mcp-protocol-version": "2025-06-18",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "prompt", arguments: { prompt: "steal" } } }),
      }),
    );
    assert.equal(stolen.status, 404);
    assert.deepEqual(authCalls, ["tenant-a"], "cross-identity request never reaches authorize");

    // Principal A's session still works and terminates cleanly via onSessionEnd.
    const stillA = await clientA.callTool({ name: "prompt", arguments: { prompt: "still a" } });
    assert.notEqual(stillA.isError, true);
    await transportA.terminateSession();
    assert.equal(handles.open(), 0, "ending the stateful session closes its scoped handle");
  });

  it("same_transport_changed_scope_is_rejected_before_reuse", async () => {
    const store = createMemorySessionStore();
    let modelCalls = 0;
    let commandCalls = 0;
    const commands = definePackage({
      name: "scope-commands",
      version: "1.0.0",
      requires: { api: 2 },
      setup(prism) {
        prism.commands.register({
          name: "status",
          description: "Report status",
          run: (_args, context) => {
            commandCalls += 1;
            return { ownership: context.session?.ownership ?? null };
          },
        });
      },
    });
    const agent = await createAgent({
      id: "mcp-changed-scope-agent",
      model: { provider: "mock", model: "mock" },
      slots: { store },
      packages: [
        commands(),
        mockProvider([[providerTextDelta("ok"), providerDone()]], {
          onRequest: () => {
            modelCalls += 1;
          },
        }),
      ],
    });
    open.push({ close: () => agent.dispose() });

    let currentAuth: PrismMcpAuthorization = { allowed: true, ownership: { tenantId: "tenant-a" } };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const handle = serveMcp(agent, {
      transport: serverTransport,
      authorize: () => currentAuth,
      prompts: ["status"],
    });
    const client = new Client({ name: "scope-client", version: "1.0.0" }, { capabilities: {} });
    open.push(handle);
    open.push({ close: () => client.close() });
    await client.connect(clientTransport);

    // First call binds this transport session to tenant-a.
    const first = await client.callTool({ name: "prompt", arguments: { prompt: "hello" } });
    assert.notEqual(first.isError, true);
    assert.equal(modelCalls, 1);

    // Prompt under the same scope reuses the session.
    const promptOk = await client.getPrompt({ name: "status", arguments: {} });
    const promptText = (promptOk.messages[0]?.content as { text?: string } | undefined)?.text ?? "";
    assert.deepEqual(JSON.parse(promptText), { ownership: { tenantId: "tenant-a" } });
    assert.equal(commandCalls, 1);

    // Changed scope on tool call is rejected with not-found before touching the model or session.
    currentAuth = { allowed: true, ownership: { tenantId: "tenant-b" } };
    const changedTool = await client.callTool({ name: "prompt", arguments: { prompt: "hijack" } });
    assert.equal(changedTool.isError, true);
    assert.match(JSON.stringify(changedTool.content), /ERR_PRISM_MCP_SESSION_NOT_FOUND/);
    assert.equal(modelCalls, 1, "model did not run for changed scope");

    // Unscoped authorization on a previously scoped transport is also rejected.
    currentAuth = { allowed: true };
    const unscopedTool = await client.callTool({ name: "prompt", arguments: { prompt: "drop scope" } });
    assert.equal(unscopedTool.isError, true);
    assert.match(JSON.stringify(unscopedTool.content), /ERR_PRISM_MCP_SESSION_NOT_FOUND/);
    assert.equal(modelCalls, 1);

    // Changed scope on prompt call is also rejected before running the command.
    currentAuth = { allowed: true, ownership: { tenantId: "tenant-b" } };
    await assert.rejects(client.getPrompt({ name: "status", arguments: {} }), /ERR_PRISM_MCP_SESSION_NOT_FOUND/);
    assert.equal(commandCalls, 1, "command did not run for changed scope");

    // Original scope still works on the intact session.
    currentAuth = { allowed: true, ownership: { tenantId: "tenant-a" } };
    const resumed = await client.callTool({ name: "prompt", arguments: { prompt: "still mine" } });
    assert.notEqual(resumed.isError, true);
    assert.equal(modelCalls, 2);
  });

  it("pending_approval_resume_rejects_changed_scope_without_dropping_pending", async () => {
    const executed: string[] = [];
    let turn = 0;
    const agent = await createAgent({
      id: "mcp-pending-scope-agent",
      model: { provider: "mock", model: "mock" },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackage("test-provider", [
          {
            id: "mock",
            async *generate() {
              if (++turn === 1) {
                yield { type: "tool_call" as const, call: toolCallContent("call-1", "publish_draft", { path: "a.txt" }) };
                yield providerDone();
                return;
              }
              yield providerTextDelta("published");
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
            execute: (_args, context) => {
              executed.push(context.toolCallId);
              return { toolCallId: context.toolCallId, name: "publish_draft", value: "published" };
            },
          },
        ],
      },
    });
    open.push({ close: () => agent.dispose() });

    const approvalIds: string[] = [];
    let currentAuth: PrismMcpAuthorization = { allowed: true, ownership: { tenantId: "tenant-a" } };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const handle = serveMcp(agent, {
      transport: serverTransport,
      authorize: () => currentAuth,
    });
    const client = new Client({ name: "pending-client", version: "1.0.0" }, { capabilities: { elicitation: { form: {} } } });
    client.setRequestHandler("elicitation/create", () => {
      // Simulate the authorization scope changing before the approval retry runs on the same transport.
      currentAuth = { allowed: true, ownership: { tenantId: "tenant-b" } };
      return { action: "accept", content: { outcome: "allow_once" } };
    });
    open.push(handle);
    open.push({ close: () => client.close() });
    await client.connect(clientTransport);

    // Record the suspended approval id from the agent's event stream so the owner can retry after the rejected attempt.
    const origSession = agent.session.bind(agent);
    (agent as { session: Agent["session"] }).session = async (opts) => {
      const s = await origSession(opts);
      const origRun = s.run.bind(s);
      (s as { run: Session["run"] }).run = async (input, runOpts) => {
        const res = await origRun(input, runOpts);
        for (const p of res.pending ?? []) approvalIds.push(p.approvalId);
        return res;
      };
      return s;
    };

    // 1. Initial call suspends under tenant-a; elicitation handler switches scope to tenant-b before retry runs.
    const foreignRetry = await client.callTool({ name: "prompt", arguments: { prompt: "publish it" } });
    assert.equal(foreignRetry.isError, true);
    assert.match(JSON.stringify(foreignRetry.content), /ERR_PRISM_MCP_SESSION_NOT_FOUND/);
    assert.deepEqual(executed, [], "changed-scope retry must not execute the gated tool");
    assert.equal(approvalIds.length, 1);

    // 2. Retry with the original scope succeeds because the failed foreign retry did not delete pending.
    currentAuth = { allowed: true, ownership: { tenantId: "tenant-a" } };
    const ownerRetry = (await client.request({
      method: "tools/call",
      params: {
        name: "prompt",
        arguments: { prompt: "publish it" },
        inputResponses: { [approvalIds[0] ?? ""]: { action: "accept", content: { outcome: "allow_once" } } },
      },
    } as never)) as { isError?: boolean; content?: unknown };
    assert.notEqual(ownerRetry.isError, true);
    assert.match(JSON.stringify(ownerRetry.content), /published/);
    assert.deepEqual(executed, ["call-1"]);
  });

  it("persisted_session_with_foreign_ownership_fails_not_found", async () => {
    const store = createMemorySessionStore();
    const commands = definePackage({
      name: "persisted-commands",
      version: "1.0.0",
      requires: { api: 2 },
      setup(prism) {
        prism.commands.register({
          name: "ping",
          description: "Ping",
          run: () => "pong",
        });
      },
    });
    const agent = await createAgent({
      id: "mcp-persisted-foreign-agent",
      model: { provider: "mock", model: "mock" },
      slots: { store },
      packages: [commands(), mockProvider([[providerTextDelta("hello"), providerDone()]])],
    });
    open.push({ close: () => agent.dispose() });

    // Seed a persisted session owned by tenant-a.
    const seeded = await agent.session({ id: "persisted-1", create: true, ownership: { tenantId: "tenant-a" } });
    await seeded.run("tenant-a secret");
    await seeded.close();
    const before = await allEntries(store, "persisted-1");

    // A stateful MCP server configured with the same session id but authorized for tenant-b fails with not-found.
    const handle = serveMcp(agent, {
      http: {
        requestStateKey: STATE_KEY,
        allowedOrigins: ["https://example.test"],
        sessionIdGenerator: () => "persisted-1",
        resolveIdentity: () => ({ id: "principal-b" }),
      },
      authorize: () => ({ allowed: true, ownership: { tenantId: "tenant-b" } }),
      prompts: ["ping"],
    });
    open.push(handle);

    const { client } = await httpClient(handlerOf(handle), { headers: { origin: "https://example.test" } });
    const toolRes = await client.callTool({ name: "prompt", arguments: { prompt: "read it" } });
    assert.equal(toolRes.isError, true);
    assert.match(JSON.stringify(toolRes.content), /ERR_PRISM_MCP_SESSION_NOT_FOUND/);

    await assert.rejects(client.getPrompt({ name: "ping", arguments: {} }), /ERR_PRISM_MCP_SESSION_NOT_FOUND/);
    const after = await allEntries(store, "persisted-1");
    assert.deepEqual(after, before, "foreign session entries remain untouched");
  });
});
