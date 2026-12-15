import { randomUUID } from "node:crypto";
import {
  type Agent,
  type ApprovalOutcome,
  type Decision,
  isSessionNotFound,
  type JsonObject,
  type Message,
  type OwnershipScope,
  type PendingDecision,
  type RunResult,
  type Session,
} from "@arnilo/prism";
import { McpBridgeError } from "@arnilo/prism-extensions/mcp";
import {
  acceptedContent,
  type CallToolResult,
  CLIENT_CAPABILITIES_META_KEY,
  type ClientCapabilities,
  type ElicitRequestFormParams,
  type InputRequest,
  type InputRequiredResult,
  inputRequired,
  type McpRequestContext,
  McpServer,
  type ServerContext,
  type Transport,
} from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import manifest from "../../package.json" with { type: "json" };
import { bounded, truncateUtf8 } from "./bounds.js";
import { createPrismMcpWebHandler, servePrismMcpStdio } from "./server.js";
import { bindMcpSession, type ElicitRequest, type ElicitResult, isMcpHost, unbindMcpSession } from "./session-map.js";
import type { PrismMcpAuthorization, ServeMcpHandle, ServeMcpOptions } from "./types.js";

const DEFAULT_TOOL_NAME = "prompt";
const DEFAULT_MAX_PROMPT_BYTES = 64 * 1024;
const DEFAULT_MAX_RESULT_BYTES = 1024 * 1024;

class McpSessionScopeError extends Error {
  constructor(sessionId: string) {
    super(`MCP session scope mismatch: ${sessionId}`);
    this.name = "McpSessionScopeError";
  }
}
/** Host names `{ http }` accepts when the host sets no `allowedHosts` (any port): a DNS-rebound name is refused. */
const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);
const APPROVAL_OUTCOMES: readonly ApprovalOutcome[] = ["allow_once", "allow_for_run", "reject_once", "reject_for_run"];
const APPROVAL_SCHEMA: ElicitRequestFormParams["requestedSchema"] = {
  type: "object",
  properties: { outcome: { type: "string", enum: [...APPROVAL_OUTCOMES] } },
  required: ["outcome"],
  additionalProperties: false,
};

/**
 * Serve an existing agent over MCP. One tool (`options.toolName`, default `prompt`) runs
 * `session.run(prompt)` on the session bound to the MCP session id; the agent commands named in
 * `options.prompts` are listed as MCP prompts (none by default). `{ http }` requires `authorize`
 * and, without `allowedHosts`, accepts only a loopback Host header. Approvals suspend (`interactive: false`) and resume through the
 * tool result's `input_required` round trip when the client advertised `elicitation.form`.
 * Tool serving is `serveTools` (Phase 14): it bridges a `ToolDefinition[]` onto the run's
 * `tool.call` gate. This server runs the agent, never a bare tool.
 */
export function serveMcp(agent: Agent, options: ServeMcpOptions): ServeMcpHandle {
  const transports = [options.stdio === true, options.transport !== undefined, options.http !== undefined].filter(Boolean).length;
  if (transports !== 1) throw new McpBridgeError("serveMcp takes exactly one of { stdio: true }, { transport }, or { http }");
  // Over HTTP anyone who can reach the port is a peer; stdio and a host transport are owned by the host.
  if (options.http !== undefined && !options.authorize)
    throw new McpBridgeError("ERR_PRISM_MCP_AUTHORIZE_REQUIRED: serveMcp({ http }) requires authorize");
  const commands = promptCommands(agent, options.prompts);
  const toolName = options.toolName ?? DEFAULT_TOOL_NAME;
  if (!toolName) throw new McpBridgeError("toolName must be non-empty");
  const maxPromptBytes = bounded(options.maxPromptBytes, DEFAULT_MAX_PROMPT_BYTES, "maxPromptBytes");
  const maxResultBytes = bounded(options.maxResultBytes, DEFAULT_MAX_RESULT_BYTES, "maxResultBytes");
  const redactor = options.redactor ?? agent.config.redactor;
  const host = isMcpHost(agent.config.host) ? agent.config.host : undefined;
  // One open per transport session key, bound to its first authorized scope, cached while in flight.
  const sessions = new Map<string, BoundSession>();
  const pending = new Map<string, BoundPending>();
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const factory = (request: McpRequestContext): McpServer => {
    const instanceId = `mcp-${randomUUID()}`;
    const server = new McpServer(
      { name: options.serverName ?? "prism-mcp-server", version: options.serverVersion ?? manifest.version },
      { capabilities: { tools: {}, prompts: {} } },
    );
    server.registerTool(
      toolName,
      { description: "Run the Prism agent and return its final text.", inputSchema: z.object({ prompt: z.string() }) },
      (args, ctx) => releasingStateless(ctx, instanceId, () => runTool(args.prompt, ctx, server, instanceId, request.era)),
    );
    for (const command of commands) {
      server.registerPrompt(
        command.name,
        { description: command.description, argsSchema: z.record(z.string(), z.string()).default({}) },
        (args, ctx) =>
          releasingStateless(ctx, instanceId, async () => {
            const name = command.name;
            const auth = await authorize("prompt", name, jsonObject(args), ctx);
            if (!auth) throw new McpBridgeError("ERR_PRISM_MCP_FORBIDDEN: Forbidden");
            let session: Session;
            try {
              session = await sessionFor(sessionKey(ctx, instanceId), ctx, auth);
            } catch (error) {
              if (error instanceof McpSessionScopeError || isSessionNotFound(error))
                throw new McpBridgeError("ERR_PRISM_MCP_SESSION_NOT_FOUND: MCP session not found");
              throw error;
            }
            const result = await agent.commands.run(name, jsonObject(args), { session });
            return { messages: [{ role: "user" as const, content: { type: "text" as const, text: clip(stringify(result)) } }] };
          }),
      );
    }
    return server;
  };

  if (options.http) {
    let ready: Promise<Awaited<ReturnType<typeof createPrismMcpWebHandler>>> | undefined;
    const http = options.http;
    const init = () =>
      (ready ??= createPrismMcpWebHandler(factory, {
        ...http,
        onSessionEnd: async (sessionId) => {
          try {
            await http.onSessionEnd?.(sessionId);
          } finally {
            await release(sessionId);
          }
        },
      }));
    const loopbackOnly = http.allowedHosts === undefined;
    return {
      closed,
      close: async () => {
        await (await init()).close();
        await releaseAll();
        resolveClosed();
      },
      handler: (request) => (loopbackOnly && !loopbackHost(request) ? Promise.resolve(invalidHost()) : init().then((web) => web(request))),
    };
  }
  const wire = options.stdio === true ? new StdioServerTransport() : (options.transport as Transport);
  const stdio = servePrismMcpStdio(factory, { transport: wire });
  const upstream = wire.onclose;
  wire.onclose = () => {
    upstream?.();
    void releaseAll().finally(resolveClosed);
  };
  return {
    closed,
    close: async () => {
      await releaseAll();
      await stdio.close();
      resolveClosed();
    },
  };

  /**
   * A call on stateless HTTP (no MCP session id) has a key of its own, which no later request can
   * reach: its handle closes when the call returns. A suspended run's pending decisions go with it;
   * the retry already fails closed (HP-07's stateless resume is plan 262).
   */
  async function releasingStateless<T>(ctx: ServerContext, instanceId: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } finally {
      if (options.http !== undefined && !ctx.sessionId) await release(sessionKey(ctx, instanceId));
    }
  }

  async function release(key: string): Promise<void> {
    const bound = sessions.get(key);
    sessions.delete(key);
    pending.delete(key);
    const session = await bound?.opening.catch(() => undefined);
    if (!session) return;
    unbindMcpSession(host, session.id);
    await session.close().catch(() => undefined);
  }

  async function releaseAll(): Promise<void> {
    await Promise.all([...sessions.keys()].map(release));
    pending.clear();
  }

  async function runTool(
    prompt: unknown,
    ctx: ServerContext,
    server: McpServer,
    instanceId: string,
    era: "legacy" | "modern",
  ): Promise<CallToolResult | InputRequiredResult> {
    const auth = await authorize("tool", toolName, { prompt: typeof prompt === "string" ? prompt : "" }, ctx);
    if (!auth) return errorResult("Forbidden", "ERR_PRISM_MCP_FORBIDDEN");
    if (typeof prompt !== "string" || prompt.length === 0 || Buffer.byteLength(prompt, "utf8") > maxPromptBytes)
      return errorResult(`prompt must be a non-empty string <= ${maxPromptBytes} bytes`, "ERR_PRISM_MCP_INPUT");
    const key = sessionKey(ctx, instanceId);
    const scopeKey = ownershipKey(auth.ownership);
    const stored = pending.get(key);
    const responses = ctx.mcpReq.inputResponses;
    if (responses !== undefined && Object.keys(responses).length > 0) {
      // A retry without a matching pending decision (a new server instance on a
      // stateless transport) must never re-run the prompt: fail closed.
      if (!stored) return errorResult("Approval cannot be resumed on this MCP session", "ERR_PRISM_MCP_APPROVAL_REQUIRED");
      if (stored.scopeKey !== scopeKey) return errorResult("MCP session not found", "ERR_PRISM_MCP_SESSION_NOT_FOUND");
      let session: Session;
      try {
        session = await sessionFor(key, ctx, auth);
      } catch (error) {
        return sessionErrorResult(error);
      }
      if (pending.get(key) !== stored)
        return errorResult("Approval cannot be resumed on this MCP session", "ERR_PRISM_MCP_APPROVAL_REQUIRED");
      pending.delete(key);
      const decisions = decisionsFor(stored.decisions, responses);
      return settleStream(session, ctx, server, key, auth, scopeKey, decisions);
    }
    let session: Session;
    try {
      session = await sessionFor(key, ctx, auth);
    } catch (error) {
      return sessionErrorResult(error);
    }
    if (host) {
      bindMcpSession(host, session.id, {
        elicitation: era === "legacy" && elicitationAvailable(server, ctx),
        elicit: (request) => elicit(ctx, request),
      });
    }
    try {
      const result = await session.run(prompt, {
        interactive: false,
        signal: ctx.mcpReq.signal,
        ...(auth.metadata !== undefined ? { metadata: auth.metadata } : {}),
      });
      return settleResult(result, ctx, server, key, scopeKey);
    } catch (error) {
      return sessionErrorResult(error);
    } finally {
      unbindMcpSession(host, session.id);
    }
  }

  async function settleStream(
    session: Session,
    ctx: ServerContext,
    server: McpServer,
    key: string,
    auth: PrismMcpAuthorization,
    scopeKey: string,
    decisions: readonly Decision[],
  ): Promise<CallToolResult | InputRequiredResult> {
    let text = "";
    let failed: string | undefined;
    let suspended: readonly PendingDecision[] | undefined;
    try {
      for await (const event of session.resume(decisions, {
        interactive: false,
        signal: ctx.mcpReq.signal,
        ...(auth.metadata !== undefined ? { metadata: auth.metadata } : {}),
      })) {
        if (event.type === "message.completed") text = textOf(event.message);
        else if (event.type === "run.failed") failed = event.error.message;
        else if (event.type === "run.suspended") suspended = event.interruption.pendingDecisions ?? [];
      }
    } catch (error) {
      return sessionErrorResult(error);
    }
    if (failed !== undefined) return errorResult(clip(failed), "ERR_PRISM_MCP_RUN");
    if (suspended) return suspend(suspended, ctx, server, key, scopeKey);
    return textResult(clip(text));
  }

  function settleResult(
    result: RunResult,
    ctx: ServerContext,
    server: McpServer,
    key: string,
    scopeKey: string,
  ): CallToolResult | InputRequiredResult {
    if (result.status === "failed") return errorResult(clip(result.error?.message ?? "Run failed"), "ERR_PRISM_MCP_RUN");
    if (result.status === "aborted") return errorResult(clip(result.abortReason ?? "Run aborted"), "ERR_PRISM_MCP_ABORTED");
    if (result.status === "suspended") return suspend(result.pending ?? [], ctx, server, key, scopeKey);
    return textResult(clip(result.text));
  }

  function suspend(
    decisions: readonly PendingDecision[],
    ctx: ServerContext,
    server: McpServer,
    key: string,
    scopeKey: string,
  ): CallToolResult | InputRequiredResult {
    if (decisions.length === 0) return errorResult("Run suspended without a pending decision", "ERR_PRISM_MCP_APPROVAL_REQUIRED");
    if (!elicitationAvailable(server, ctx))
      return errorResult(`Approval required: ${decisions.map(approvalLabel).join(", ")}`, "ERR_PRISM_MCP_APPROVAL_REQUIRED");
    pending.set(key, { scopeKey, decisions });
    const inputRequests: Record<string, InputRequest> = {};
    for (const decision of decisions) {
      inputRequests[decision.approvalId] = inputRequired.elicit({
        message: `Approve ${approvalLabel(decision)}?`,
        requestedSchema: APPROVAL_SCHEMA,
      });
    }
    return inputRequired({ inputRequests });
  }

  async function authorize(
    kind: "tool" | "prompt",
    name: string,
    args: JsonObject,
    ctx: ServerContext,
  ): Promise<PrismMcpAuthorization | undefined> {
    if (!options.authorize) return { allowed: true };
    let decision: false | PrismMcpAuthorization;
    try {
      decision = await options.authorize({
        kind,
        name,
        arguments: args,
        authInfo: ctx.http?.authInfo,
        sessionId: ctx.sessionId,
        signal: ctx.mcpReq.signal,
      });
    } catch {
      return undefined;
    }
    if (typeof decision !== "object" || decision === null || decision.allowed !== true) return undefined;
    const ownership = cloneOwnership(decision.ownership);
    return {
      allowed: true,
      ...(ownership !== undefined ? { ownership } : {}),
      ...(decision.metadata !== undefined ? { metadata: { ...decision.metadata } } : {}),
    };
  }

  function sessionFor(key: string, ctx: ServerContext, auth: PrismMcpAuthorization): Promise<Session> {
    const scopeKey = ownershipKey(auth.ownership);
    const existing = sessions.get(key);
    if (existing) {
      if (existing.scopeKey !== scopeKey) return Promise.reject(new McpSessionScopeError(key));
      return existing.opening;
    }
    const opening = ctx.sessionId
      ? agent.session({ id: key, create: true, ...(auth.ownership ? { ownership: auth.ownership } : {}) })
      : agent.session(auth.ownership ? { ownership: auth.ownership } : undefined);
    const bound: BoundSession = { scopeKey, opening };
    sessions.set(key, bound);
    // A failed open is forgotten, so the next call opens again; the kernel already dropped the handle.
    opening.catch(() => {
      if (sessions.get(key) === bound) sessions.delete(key);
    });
    return opening;
  }

  function sessionErrorResult(error: unknown): CallToolResult {
    if (error instanceof McpSessionScopeError || isSessionNotFound(error))
      return errorResult("MCP session not found", "ERR_PRISM_MCP_SESSION_NOT_FOUND");
    return errorResult(clip(errorMessage(error)), "ERR_PRISM_MCP_RUN");
  }

  function clip(value: string): string {
    const redacted = redactor?.redact(value) ?? value;
    return truncateUtf8(redacted, maxResultBytes);
  }

  function textResult(text: string): CallToolResult {
    return { content: [{ type: "text", text }] };
  }

  function errorResult(message: string, code: string): CallToolResult {
    return { isError: true, content: [{ type: "text", text: truncateUtf8(`${code}: ${message}`, maxResultBytes) }] };
  }
}

/** The agent commands served as MCP prompts: only the names the host listed, each one checked at construction. */
function promptCommands(agent: Agent, names: readonly string[] | undefined) {
  const known = new Map(agent.commands.list().map((command) => [command.name, command]));
  return (names ?? []).map((name) => {
    const command = known.get(name);
    if (!command) throw new McpBridgeError(`ERR_PRISM_MCP_UNKNOWN_PROMPT: ${name} is not an agent command`);
    return command;
  });
}

/**
 * The Host header (or, when a web-standard request carries none, the URL's host, which servers
 * build from it) names a loopback host on any port. Anything unparsable is refused.
 */
function loopbackHost(request: Request): boolean {
  let host = request.headers.get("host");
  try {
    host ??= new URL(request.url).host;
    return LOOPBACK_HOSTNAMES.has(new URL(`http://${host}`).hostname);
  } catch {
    return false;
  }
}

function invalidHost(): Response {
  return Response.json({ error: { message: "Invalid Host header" } }, { status: 403 });
}

interface BoundSession {
  readonly scopeKey: string;
  readonly opening: Promise<Session>;
}

interface BoundPending {
  readonly scopeKey: string;
  readonly decisions: readonly PendingDecision[];
}

function cloneOwnership(ownership: OwnershipScope | undefined): OwnershipScope | undefined {
  if (!ownership) return undefined;
  const copy: { tenantId?: string; accountId?: string; userId?: string } = {};
  if (ownership.tenantId !== undefined) copy.tenantId = ownership.tenantId;
  if (ownership.accountId !== undefined) copy.accountId = ownership.accountId;
  if (ownership.userId !== undefined) copy.userId = ownership.userId;
  return Object.keys(copy).length > 0 ? Object.freeze(copy) : undefined;
}

function ownershipKey(ownership: OwnershipScope | undefined): string {
  return JSON.stringify([ownership?.tenantId ?? null, ownership?.accountId ?? null, ownership?.userId ?? null]);
}

function sessionKey(ctx: ServerContext, instanceId: string): string {
  return ctx.sessionId ?? instanceId;
}

function elicitationAvailable(server: McpServer, ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = (envelope?.[CLIENT_CAPABILITIES_META_KEY] ?? server.server.getClientCapabilities()) as
    | ClientCapabilities
    | undefined;
  return capabilities?.elicitation?.form !== undefined;
}

async function elicit(ctx: ServerContext, request: ElicitRequest): Promise<ElicitResult> {
  const requestedSchema: ElicitRequestFormParams["requestedSchema"] =
    request.kind === "confirm"
      ? { type: "object", properties: { approved: { type: "boolean" } }, required: ["approved"] }
      : request.kind === "select"
        ? {
            type: "object",
            properties: { value: { type: "string", enum: (request.options ?? []).map((option) => option.value) } },
            required: ["value"],
          }
        : { type: "object", properties: { value: { type: "string" } }, required: ["value"] };
  try {
    const response = await ctx.mcpReq.elicitInput({
      message: request.detail ? `${request.title}\n${request.detail}` : request.title,
      requestedSchema,
    });
    if (response.action !== "accept") return { status: "dismissed" };
    const content = response.content;
    if (request.kind === "confirm") {
      const approved = content && typeof content === "object" && "approved" in content ? content.approved === true : false;
      return approved ? { status: "answered", value: true } : { status: "dismissed" };
    }
    const value = content && typeof content === "object" && "value" in content ? content.value : undefined;
    return typeof value === "string" ? { status: "answered", value } : { status: "dismissed" };
  } catch {
    return { status: "unavailable" };
  }
}

function decisionsFor(stored: readonly PendingDecision[], responses: Record<string, unknown>): Decision[] {
  return stored.map((decision) => {
    const content = acceptedContent<{ outcome?: unknown }>(responses, decision.approvalId);
    const outcome = content?.outcome;
    return { approvalId: decision.approvalId, outcome: isApprovalOutcome(outcome) ? outcome : "reject_once" };
  });
}

function isApprovalOutcome(value: unknown): value is ApprovalOutcome {
  return typeof value === "string" && (APPROVAL_OUTCOMES as readonly string[]).includes(value);
}

function approvalLabel(decision: PendingDecision): string {
  return decision.scope.toolName ?? decision.kind;
}

function textOf(message: Message): string {
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
}

function jsonObject(value: unknown): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as JsonObject;
}

function stringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return "[unserializable result]";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
