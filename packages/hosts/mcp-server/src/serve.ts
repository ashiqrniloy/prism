import { createHmac, randomBytes, randomUUID } from "node:crypto";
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
  resolveCeilings,
  runStateBounds,
  type Session,
  SessionNotFoundError,
} from "@arnilo/prism";
import { McpBridgeError } from "@arnilo/prism-extensions/mcp";
import { elicitWith, hostErrorBody, hostOriginGate, pendingFromSuspension, resolveTokenRef, TokenRefError } from "@arnilo/prism-hosts/kit";
import {
  acceptedContent,
  type CallToolResult,
  CLIENT_CAPABILITIES_META_KEY,
  type ClientCapabilities,
  createRequestStateCodec,
  type ElicitRequestFormParams,
  type InputRequest,
  type InputRequiredResult,
  inputRequired,
  type McpRequestContext,
  McpServer,
  type RequestStateCodec,
  type ServerContext,
  type Transport,
} from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import manifest from "../../package.json" with { type: "json" };
import { bounded, truncateUtf8 } from "./bounds.js";
import { createPrismMcpWebHandler, servePrismMcpStdio } from "./server.js";
import { bindMcpSession, isMcpHost, unbindMcpSession } from "./session-map.js";
import type { PrismMcpAuthorization, ServeMcpHandle, ServeMcpOptions } from "./types.js";

const DEFAULT_TOOL_NAME = "prompt";
const DEFAULT_MAX_PROMPT_BYTES = 64 * 1024;
const DEFAULT_MAX_RESULT_BYTES = 1024 * 1024;
/** How long an approval's `requestState` stays valid (the SDK codec's own default). */
const REQUEST_STATE_TTL_SECONDS = 600;
/** The SDK codec refuses a shorter HMAC key. */
const MIN_REQUEST_STATE_KEY_BYTES = 32;
/** `{ http }` without `allowedHosts`: a Host naming localhost, 127.0.0.1 or [::1] on any port; a DNS-rebound name is refused. */
const LOOPBACK_GATE = hostOriginGate({ loopback: "any-port", hostFromUrl: true });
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
 * and, without `allowedHosts`, accepts only a loopback Host header. Approvals suspend (`interactive: false`)
 * and resume through the tool result's `input_required` round trip when the client advertised
 * `elicitation.form`: the result carries a signed `requestState` naming the suspended session and its
 * pending decisions, and the follow-up call resumes from the session's stored suspension, on any request or
 * server instance. `{ http }` signs with `http.requestStateKey` (required unless `approvals: "deny"`).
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
  const logger = options.http?.logger ?? agent.config.host?.log;
  const host = isMcpHost(agent.config.host) ? agent.config.host : undefined;
  const bounds = runStateBounds(resolveCeilings(agent.config.ceilings));
  // One open per transport session key, bound to its first authorized scope, cached while in flight.
  const sessions = new Map<string, BoundSession>();
  // The approval codec: absent with `approvals: "deny"`; over HTTP it is set once the key resolves.
  const stateKey = approvalKey(options);
  let approvals: ApprovalCodec | undefined = stateKey instanceof Uint8Array ? approvalCodec(stateKey) : undefined;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const factory = (request: McpRequestContext): McpServer => {
    const instanceId = `mcp-${randomUUID()}`;
    const codec = approvals?.codec;
    const server = new McpServer(
      { name: options.serverName ?? "prism-mcp-server", version: options.serverVersion ?? manifest.version },
      { capabilities: { tools: {}, prompts: {} }, ...(codec ? { requestState: { verify: codec.verify } } : {}) },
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
              if (isSessionNotFound(error)) throw new McpBridgeError("ERR_PRISM_MCP_SESSION_NOT_FOUND: MCP session not found");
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
    const logger = http.logger ?? agent.config.host?.log;
    const { requestStateKey: _key, ...web } = http;
    const init = () =>
      (ready ??= Promise.resolve(stateKey).then((key) => {
        if (key && !approvals) approvals = approvalCodec(key);
        return createPrismMcpWebHandler(factory, {
          ...web,
          ...(logger ? { logger } : {}),
          onSessionEnd: async (sessionId) => {
            try {
              await http.onSessionEnd?.(sessionId);
            } finally {
              await release(sessionId);
            }
          },
        });
      }));
    const loopbackOnly = http.allowedHosts === undefined;
    return {
      closed,
      close: async () => {
        await (await init()).close();
        await releaseAll();
        resolveClosed();
      },
      handler: (request) => (loopbackOnly && LOOPBACK_GATE(request) ? Promise.resolve(invalidHost()) : init().then((web) => web(request))),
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
   * reach: its handle closes when the call returns. A suspended run stays in the store; the follow-up
   * call reopens it from the signed `requestState`.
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
    const session = await bound?.opening.catch(() => undefined);
    if (!session) return;
    unbindMcpSession(host, session.id);
    await session.close().catch(() => undefined);
  }

  async function releaseAll(): Promise<void> {
    await Promise.all([...sessions.keys()].map(release));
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
    const state = approvals ? approvalStateOf(ctx) : undefined;
    const responses = ctx.mcpReq.inputResponses ?? {};
    // A follow-up (signed state or input responses) never runs the prompt again: it resumes or fails closed.
    if (state !== undefined || Object.keys(responses).length > 0) return resumeTool(ctx, server, key, auth, responses, state);
    let session: Session;
    try {
      session = await sessionFor(key, ctx, auth);
    } catch (error) {
      return sessionErrorResult(error);
    }
    if (host) {
      bindMcpSession(host, session.id, {
        elicitation: era === "legacy" && elicitationAvailable(server, ctx),
        elicit: (request) => elicitClient(ctx, request),
      });
    }
    try {
      const result = await session.run(prompt, {
        interactive: false,
        signal: ctx.mcpReq.signal,
        ...(auth.metadata !== undefined ? { metadata: auth.metadata } : {}),
      });
      return await settleResult(result, ctx, server, session, auth);
    } catch (error) {
      return sessionErrorResult(error);
    } finally {
      unbindMcpSession(host, session.id);
    }
  }

  /**
   * Resume a suspended run from its stored suspension. With a signed `state` (any transport), the state names
   * the session and the decisions it was minted for; without one, only the session already bound to this
   * transport key (a 2025-era session or a stdio connection) can be resumed. Anything else fails closed.
   */
  async function resumeTool(
    ctx: ServerContext,
    server: McpServer,
    key: string,
    auth: PrismMcpAuthorization,
    responses: Record<string, unknown>,
    state: ApprovalState | undefined,
  ): Promise<CallToolResult | InputRequiredResult> {
    const cannotResume = () => errorResult("Approval cannot be resumed on this MCP session", "ERR_PRISM_MCP_APPROVAL_REQUIRED");
    if (!approvals) return cannotResume();
    // The state was minted for one ownership scope; another scope's caller is told the session does not exist.
    if (state && state.scope !== approvals.scopeTag(auth.ownership))
      return errorResult("MCP session not found", "ERR_PRISM_MCP_SESSION_NOT_FOUND");
    if (!state && !sessions.has(key)) return cannotResume();
    let session: Session;
    try {
      session = await sessionFor(key, ctx, auth, state?.sessionId);
    } catch (error) {
      return sessionErrorResult(error);
    }
    if (state && session.id !== state.sessionId) return cannotResume();
    const suspension = pendingFromSuspension(await session.entries(), bounds);
    // Already resumed (a replay), resumed elsewhere, or suspended again since: the state no longer matches.
    if (!suspension || (state && !sameIds(suspension.pending, state.decisionIds))) return cannotResume();
    return settleStream(session, ctx, server, auth, decisionsFor(suspension.pending, responses));
  }

  async function settleStream(
    session: Session,
    ctx: ServerContext,
    server: McpServer,
    auth: PrismMcpAuthorization,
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
    if (suspended) return suspend(suspended, ctx, server, session, auth);
    return textResult(clip(text));
  }

  async function settleResult(
    result: RunResult,
    ctx: ServerContext,
    server: McpServer,
    session: Session,
    auth: PrismMcpAuthorization,
  ): Promise<CallToolResult | InputRequiredResult> {
    if (result.status === "failed") return errorResult(clip(result.error?.message ?? "Run failed"), "ERR_PRISM_MCP_RUN");
    if (result.status === "aborted") return errorResult(clip(result.abortReason ?? "Run aborted"), "ERR_PRISM_MCP_ABORTED");
    if (result.status === "suspended") return suspend(result.pending ?? [], ctx, server, session, auth);
    return textResult(clip(result.text));
  }

  async function suspend(
    decisions: readonly PendingDecision[],
    ctx: ServerContext,
    server: McpServer,
    session: Session,
    auth: PrismMcpAuthorization,
  ): Promise<CallToolResult | InputRequiredResult> {
    if (decisions.length === 0) return errorResult("Run suspended without a pending decision", "ERR_PRISM_MCP_APPROVAL_REQUIRED");
    if (!approvals || !elicitationAvailable(server, ctx))
      return errorResult(`Approval required: ${decisions.map(approvalLabel).join(", ")}`, "ERR_PRISM_MCP_APPROVAL_REQUIRED");
    // One seal per round trip; the run's pending decisions stay in the store, not in this process.
    const requestState = await approvals.codec.mint(
      { sessionId: session.id, decisionIds: decisions.map((decision) => decision.approvalId), scope: approvals.scopeTag(auth.ownership) },
      ctx,
    );
    const inputRequests: Record<string, InputRequest> = {};
    for (const decision of decisions) {
      inputRequests[decision.approvalId] = inputRequired.elicit({
        message: `Approve ${approvalLabel(decision)}?`,
        requestedSchema: APPROVAL_SCHEMA,
      });
    }
    return inputRequired({ inputRequests, requestState });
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
    if (!decision || decision.allowed !== true) return undefined;
    const ownership = cloneOwnership(decision.ownership);
    return {
      allowed: true,
      ...(ownership !== undefined ? { ownership } : {}),
      ...(decision.metadata !== undefined ? { metadata: { ...decision.metadata } } : {}),
    };
  }

  /** The session bound to `key`; `id` reopens a stored session (a stateless approval follow-up) instead of creating one. */
  function sessionFor(key: string, ctx: ServerContext, auth: PrismMcpAuthorization, id?: string): Promise<Session> {
    const scopeKey = ownershipKey(auth.ownership);
    const existing = sessions.get(key);
    if (existing) {
      if (existing.scopeKey !== scopeKey) return Promise.reject(new SessionNotFoundError(key));
      return existing.opening;
    }
    const scope = auth.ownership ? { ownership: auth.ownership } : {};
    const opening =
      id !== undefined
        ? agent.session({ id, ...scope })
        : ctx.sessionId
          ? agent.session({ id: key, create: true, ...scope })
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
    if (isSessionNotFound(error)) return errorResult("MCP session not found", "ERR_PRISM_MCP_SESSION_NOT_FOUND");
    // A throw is not the run's outcome: its text (a store, a provider, a bug) goes to the host's log only (HP-S6).
    const body = hostErrorBody(error, { ...(logger ? { logger } : {}), context: "mcp.tool" });
    const text = body.correlationId ? `${body.message} (correlation id ${body.correlationId})` : body.message;
    return errorResult(clip(text), "ERR_PRISM_MCP_RUN");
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

  function elicitClient(ctx: ServerContext, request: Parameters<typeof elicitWith>[0]) {
    return elicitWith(
      request,
      (form) =>
        ctx.mcpReq.elicitInput({
          message: form.message,
          requestedSchema: form.requestedSchema as ElicitRequestFormParams["requestedSchema"],
        }),
      { clip },
    );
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

function invalidHost(): Response {
  return Response.json({ error: { message: "Invalid Host header" } }, { status: 403 });
}

interface BoundSession {
  readonly scopeKey: string;
  readonly opening: Promise<Session>;
}

/** What an approval's `requestState` carries. Signed, not encrypted: the client can read it, so it holds no secret. */
interface ApprovalState {
  readonly sessionId: string;
  readonly decisionIds: readonly string[];
  /** An HMAC tag of the ownership scope the run was suspended under, never the scope itself. */
  readonly scope: string;
}

interface ApprovalCodec {
  readonly codec: RequestStateCodec<ApprovalState>;
  scopeTag(ownership: OwnershipScope | undefined): string;
}

/**
 * The approval-state key. Stdio and a host transport keep one connection in one process, so a per-process random
 * key is enough. `{ http }` follow-ups may reach another request, instance or process, so the host supplies the
 * key (`http.requestStateKey`, a token ref or 32+ bytes) unless it turns approvals off.
 */
function approvalKey(options: ServeMcpOptions): Uint8Array | Promise<Uint8Array> | undefined {
  if (options.approvals === "deny") return undefined;
  if (!options.http) return randomBytes(MIN_REQUEST_STATE_KEY_BYTES);
  const key = options.http.requestStateKey;
  if (key === undefined)
    throw new McpBridgeError(
      'ERR_PRISM_MCP_CONFIG: serveMcp({ http }) requires http.requestStateKey to sign approval requestState (or approvals: "deny")',
    );
  if (key instanceof Uint8Array) return checkedKey(key);
  let resolved: string | Promise<string>;
  try {
    resolved = resolveTokenRef(key);
  } catch (error) {
    throw keyError(error);
  }
  if (typeof resolved === "string") return checkedKey(Buffer.from(resolved, "utf8"));
  const pending = resolved.then(
    (secret) => checkedKey(Buffer.from(secret, "utf8")),
    (error: unknown) => Promise.reject(keyError(error)),
  );
  // Surfaced by the first request (the handler awaits it); never an unhandled rejection.
  pending.catch(() => undefined);
  return pending;
}

function checkedKey(key: Uint8Array): Uint8Array {
  if (key.byteLength < MIN_REQUEST_STATE_KEY_BYTES)
    throw new McpBridgeError(`ERR_PRISM_MCP_CONFIG: http.requestStateKey must be at least ${MIN_REQUEST_STATE_KEY_BYTES} bytes`);
  return Uint8Array.from(key);
}

function keyError(error: unknown): McpBridgeError {
  // The reason only (literal, unset, unsupported): never the ref's value.
  const reason = error instanceof TokenRefError ? error.reason : "unresolved";
  return new McpBridgeError(`ERR_PRISM_MCP_CONFIG: http.requestStateKey must be an env: or keyring: ref (${reason})`);
}

/**
 * The SDK's HMAC-SHA256 codec, bound to the method and the caller's `authInfo.clientId`, so a state minted for one
 * client fails verification (`-32602` "Invalid or expired requestState") for another. The ownership scope rides in
 * the payload as a keyed tag and is checked against the `authorize` result in the handler.
 */
function approvalCodec(key: Uint8Array): ApprovalCodec {
  return {
    codec: createRequestStateCodec<ApprovalState>({
      key,
      ttlSeconds: REQUEST_STATE_TTL_SECONDS,
      bind: (ctx) => `${ctx.mcpReq.method}\0${ctx.http?.authInfo?.clientId ?? ""}`,
    }),
    scopeTag: (ownership) =>
      createHmac("sha256", key)
        .update(`prism.mcp.scope\0${ownershipKey(ownership)}`)
        .digest("base64url")
        .slice(0, 22),
  };
}

/** The verified approval state of this request, or `undefined` (none sent, or not one this server minted). */
function approvalStateOf(ctx: ServerContext): ApprovalState | undefined {
  const value = ctx.mcpReq.requestState<unknown>();
  if (!value || typeof value !== "object") return undefined;
  const state = value as Partial<ApprovalState>;
  if (typeof state.sessionId !== "string" || typeof state.scope !== "string" || !Array.isArray(state.decisionIds)) return undefined;
  if (!state.decisionIds.every((id) => typeof id === "string")) return undefined;
  return state as ApprovalState;
}

function sameIds(pending: readonly PendingDecision[], ids: readonly string[]): boolean {
  if (pending.length !== ids.length) return false;
  const expected = new Set(ids);
  return pending.every((decision) => expected.has(decision.approvalId));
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
