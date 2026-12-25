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
import { clipUtf8, ignore } from "@arnilo/prism/util";
import { McpBridgeError } from "@arnilo/prism-extensions/mcp";
import {
  elicitWith,
  type HostLifecycle,
  heldByLabel,
  hostErrorBody,
  hostOriginGate,
  pendingFromSuspension,
  resolveTokenRef,
  TokenRefError,
} from "@arnilo/prism-hosts/kit";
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
  inputResponse,
  type McpRequestContext,
  McpServer,
  type RequestStateCodec,
  type ServerContext,
  type Transport,
} from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import manifest from "../../package.json" with { type: "json" };
import { bounded } from "./bounds.js";
import { createParkedRuns, type ParkableRun } from "./parked.js";
import { createPrismMcpWebHandler, servePrismMcpStdio } from "./server.js";
import { type BoundMcpSession, bindMcpSession, boundMcpSession, isMcpHost, unbindMcpSession, withMcpSession } from "./session-map.js";
import type { PrismMcpAuthorization, ServeMcpHandle, ServeMcpOptions } from "./types.js";

const DEFAULT_TOOL_NAME = "prompt";
const DEFAULT_MAX_PROMPT_BYTES = 64 * 1024;
const DEFAULT_MAX_RESULT_BYTES = 1024 * 1024;
const DEFAULT_MAX_PARKED_RUNS = 16;
const DEFAULT_PARKED_TTL_MS = 300_000;
/** How long a `requestState` stays valid (the SDK codec's own default); a longer `parkedTtlMs` extends it. */
const REQUEST_STATE_TTL_SECONDS = 600;
/** The SDK codec refuses a shorter HMAC key. */
const MIN_REQUEST_STATE_KEY_BYTES = 32;
/** `{ http }` without `allowedHosts`: a Host naming localhost, 127.0.0.1 or [::1] on any port; a DNS-rebound name is refused. */
const LOOPBACK_GATE = hostOriginGate({ loopback: "any-port", hostFromUrl: true });
const APPROVAL_OUTCOMES: readonly ApprovalOutcome[] = ["allow_once", "allow_for_run", "reject_once", "reject_for_run"];
const approvalSchema = (outcomes: readonly ApprovalOutcome[]): ElicitRequestFormParams["requestedSchema"] => ({
  type: "object",
  properties: { outcome: { type: "string", enum: [...outcomes] } },
  required: ["outcome"],
  additionalProperties: false,
});
const APPROVAL_SCHEMA = approvalSchema(APPROVAL_OUTCOMES);
/** A call that a package holds: `allow_once` only checks again, so no allow for the run is offered. */
const HELD_SCHEMA = approvalSchema(APPROVAL_OUTCOMES.filter((outcome) => outcome !== "allow_for_run"));

/**
 * Serve an existing agent over MCP. One tool (`options.toolName`, default `prompt`) runs
 * `session.run(prompt)` on the session bound to the MCP session id; the agent commands named in
 * `options.prompts` are listed as MCP prompts (none by default). `{ http }` requires `authorize`
 * and, without `allowedHosts`, accepts only a loopback Host header. Approvals suspend (`interactive: false`)
 * and resume through the tool result's `input_required` round trip when the client advertised
 * `elicitation.form`: the result carries a signed `requestState` naming the suspended session and its
 * pending decisions, and the follow-up call resumes from the session's stored suspension, on any request or
 * server instance. A package's mid-run `host.ui` question (with `mcpHost()`) uses the same round trip on the 2026
 * era: the run stays alive in this process, parked, until the follow-up answers or `limits.parkedTtlMs` ends it.
 * `{ http }` signs with `http.requestStateKey` (required unless `approvals: "deny"`).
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
  const hostLifecycle = options.http?.lifecycle;
  const webLifecycle = hostLifecycle ? runScopedLifecycle(hostLifecycle) : undefined;
  const bounds = runStateBounds(resolveCeilings(agent.config.ceilings));
  // One open per transport session key, bound to its first authorized scope, cached while in flight.
  const sessions = new Map<string, BoundSession>();
  const maxParked = bounded(options.limits?.maxParkedRuns, DEFAULT_MAX_PARKED_RUNS, "limits.maxParkedRuns");
  const parkedTtlMs = bounded(options.limits?.parkedTtlMs, DEFAULT_PARKED_TTL_MS, "limits.parkedTtlMs");
  const parked = createParkedRuns<RunOutcome>({
    maxParked,
    ttlMs: parkedTtlMs,
    onExpire: (key) => (options.http !== undefined ? release(key) : Promise.resolve()),
  });
  const approvalsOn = options.approvals !== "deny";
  const stateTtlSeconds = Math.max(REQUEST_STATE_TTL_SECONDS, Math.ceil(parkedTtlMs / 1000));
  // The request-state codec; over HTTP it is set once the key resolves, before any request is served.
  const stateKey = requestStateKey(options);
  let states: StateCodec | undefined = stateKey instanceof Uint8Array ? stateCodec(stateKey, stateTtlSeconds) : undefined;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const factory = (request: McpRequestContext): McpServer => {
    const instanceId = `mcp-${randomUUID()}`;
    const codec = states?.codec;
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
            const work = agent.commands.run(name, jsonObject(args), { session });
            hostLifecycle?.track(work, () => session.abort(hostDrainingError()));
            const result = await work;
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
    const { requestStateKey: _key, lifecycle: _lifecycle, ...web } = http;
    const init = () =>
      (ready ??= Promise.resolve(stateKey).then((key) => {
        states ??= stateCodec(key, stateTtlSeconds);
        return createPrismMcpWebHandler(factory, {
          ...web,
          ...(webLifecycle ? { lifecycle: webLifecycle } : {}),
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
        // A draining server refuses the follow-up a parked run waits for.
        parked.abortAll(hostDrainingError());
        await (await init()).close();
        await releaseAll();
        resolveClosed();
      },
      handler: async (request) => {
        const probe = await http.lifecycle?.respond(request);
        if (probe) return probe;
        if (loopbackOnly && LOOPBACK_GATE(request)) return invalidHost();
        return (await init())(request);
      },
    };
  }
  const wire = options.stdio === true ? new StdioServerTransport() : (options.transport as Transport);
  const stdio = servePrismMcpStdio(factory, { transport: wire });
  const upstream = wire.onclose;
  wire.onclose = () => {
    upstream?.();
    parked.abortAll(hostDrainingError());
    void releaseAll().finally(resolveClosed);
  };
  return {
    closed,
    close: async () => {
      parked.abortAll(hostDrainingError());
      await releaseAll();
      await stdio.close();
      resolveClosed();
    },
  };

  /**
   * A call on stateless HTTP (no MCP session id) has a key of its own, which no later request can
   * reach: its handle closes when the call returns. A suspended run stays in the store; the follow-up
   * call reopens it from the signed `requestState`. A parked run keeps its handle until it ends.
   */
  async function releasingStateless<T>(ctx: ServerContext, instanceId: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } finally {
      const key = sessionKey(ctx, instanceId);
      if (options.http !== undefined && !ctx.sessionId && !parked.holds(key)) await release(key);
    }
  }

  async function release(key: string): Promise<void> {
    const bound = sessions.get(key);
    sessions.delete(key);
    const session = await bound?.opening.catch(ignore("a failed open was already reported to its opener; nothing to release"));
    if (!session) return;
    unbindMcpSession(host, session.id);
    await session.close().catch(ignore("a released session close failure has no caller to report to"));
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
    const state = requestStateOf(ctx);
    const responses = ctx.mcpReq.inputResponses ?? {};
    // A follow-up (signed state or input responses) never runs the prompt again: it resumes or fails closed.
    if (state && "parkedId" in state) return answerParked(ctx, server, auth, responses, state);
    if (state !== undefined || Object.keys(responses).length > 0) return resumeTool(ctx, server, key, auth, responses, state, era);
    let session: Session;
    try {
      session = await sessionFor(key, ctx, auth);
    } catch (error) {
      return sessionErrorResult(error);
    }
    return attend(
      startRun(session, key, questionChannel(ctx, server, era), async (signal) =>
        outcomeOf(session, await session.run(prompt, runOptions(auth, signal))),
      ),
      ctx,
      server,
      auth,
    );
  }

  function questionChannel(ctx: ServerContext, server: McpServer, era: "legacy" | "modern"): BoundMcpSession | "park" | undefined {
    if (!elicitationAvailable(server, ctx)) return undefined;
    return era === "modern" ? "park" : { elicitation: true, elicit: elicitThrough(ctx) };
  }

  function runOptions(auth: PrismMcpAuthorization, signal: AbortSignal) {
    return { interactive: false, signal, ...(auth.metadata !== undefined ? { metadata: auth.metadata } : {}) };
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
    era: "legacy" | "modern",
  ): Promise<CallToolResult | InputRequiredResult> {
    const cannotResume = () => errorResult("Approval cannot be resumed on this MCP session", "ERR_PRISM_MCP_APPROVAL_REQUIRED");
    if (!approvalsOn || !states) return cannotResume();
    // The state was minted for one ownership scope; another scope's caller is told the session does not exist.
    if (state && state.scope !== states.scopeTag(auth.ownership))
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
    const decisions = decisionsFor(suspension.pending, responses);
    return attend(
      startRun(session, key, questionChannel(ctx, server, era), (signal) => resumed(session, decisions, auth, signal)),
      ctx,
      server,
      auth,
    );
  }

  /** Answer a parked run's questions and wait for its outcome or its next questions. */
  async function answerParked(
    ctx: ServerContext,
    server: McpServer,
    auth: PrismMcpAuthorization,
    responses: Record<string, unknown>,
    state: ParkedState,
  ): Promise<CallToolResult | InputRequiredResult> {
    // Checked before the run is taken: a refused caller consumes nothing.
    if (state.scope !== states?.scopeTag(auth.ownership)) return errorResult("MCP session not found", "ERR_PRISM_MCP_SESSION_NOT_FOUND");
    const run = parked.take(state.parkedId, (questionId) => {
      const response = inputResponse(responses, questionId);
      return response.kind === "elicit" ? response : { action: "cancel" };
    });
    if (!run)
      return errorResult(
        `Parked request ${state.parkedId} is unavailable on this server instance (answered, expired, or held by another instance)`,
        "ERR_PRISM_MCP_PARKED_UNAVAILABLE",
      );
    try {
      return await attend(run, ctx, server, auth);
    } finally {
      // The run's handle belongs to the first call's key, which no request carries any more.
      if (options.http !== undefined && !ctx.sessionId && !parked.holds(run.key)) await release(run.key);
    }
  }

  /**
   * Start one run on `session`. `ui` is where a package's `host.ui` questions go while it runs: a 2025-era channel,
   * `"park"` (the 2026-era round trip), or nowhere.
   */
  function startRun(
    session: Session,
    key: string,
    ui: BoundMcpSession | "park" | undefined,
    work: (signal: AbortSignal) => Promise<RunOutcome>,
  ): ParkableRun<RunOutcome> {
    const run = parked.start(key, async (signal, self) => {
      const binding: BoundMcpSession | undefined =
        ui === "park"
          ? {
              elicitation: true,
              elicit: (request) =>
                elicitWith(
                  request,
                  // While draining, the follow-up would be refused: the question is unavailable, not parked.
                  (form) => (hostLifecycle?.draining ? Promise.reject(hostDrainingError()) : self.ask(form)),
                  { clip },
                ),
            }
          : ui;
      // A run already live on this session keeps its binding; the kernel refuses this one.
      const bind = host !== undefined && binding !== undefined && boundMcpSession(host, session.id) === undefined;
      if (bind) bindMcpSession(host, session.id, binding);
      try {
        return await (host && binding ? withMcpSession(host, binding, () => work(signal)) : work(signal));
      } finally {
        if (bind) unbindMcpSession(host, session.id);
      }
    });
    hostLifecycle?.track(run.end, () => run.abort(hostDrainingError()));
    return run;
  }

  /** Wait for `run` on behalf of one call: its outcome answers the call, or its questions park it. */
  async function attend(
    run: ParkableRun<RunOutcome>,
    ctx: ServerContext,
    server: McpServer,
    auth: PrismMcpAuthorization,
  ): Promise<CallToolResult | InputRequiredResult> {
    // The caller's cancel and timeout abort the run only while a call waits for it.
    const detach = run.attach(ctx.mcpReq.signal);
    try {
      const end = await run.next();
      if (!end) return await park(run, ctx, auth);
      if ("error" in end) return sessionErrorResult(end.error);
      const outcome = end.value;
      if (outcome.status === "failed") return errorResult(clip(outcome.text), "ERR_PRISM_MCP_RUN");
      if (outcome.status === "aborted") return errorResult(clip(outcome.text), "ERR_PRISM_MCP_ABORTED");
      if (outcome.status === "suspended") return await suspend(outcome.pending, ctx, server, outcome.sessionId, auth);
      return textResult(clip(outcome.text));
    } finally {
      detach();
    }
  }

  async function park(run: ParkableRun<RunOutcome>, ctx: ServerContext, auth: PrismMcpAuthorization): Promise<InputRequiredResult> {
    // `ask` is reachable only after the codec verified or minted for this server, so `states` is set.
    const codec = states as StateCodec;
    const { id, questions } = parked.park(run);
    const requestState = await codec.codec.mint({ parkedId: id, scope: codec.scopeTag(auth.ownership) }, ctx);
    const inputRequests: Record<string, InputRequest> = {};
    for (const [questionId, form] of questions) {
      inputRequests[questionId] = inputRequired.elicit({
        message: form.message,
        requestedSchema: form.requestedSchema as ElicitRequestFormParams["requestedSchema"],
      });
    }
    return inputRequired({ inputRequests, requestState });
  }

  async function resumed(
    session: Session,
    decisions: readonly Decision[],
    auth: PrismMcpAuthorization,
    signal: AbortSignal,
  ): Promise<RunOutcome> {
    let text = "";
    let failed: string | undefined;
    let suspended: readonly PendingDecision[] | undefined;
    for await (const event of session.resume(decisions, runOptions(auth, signal))) {
      if (event.type === "message.completed") text = textOf(event.message);
      else if (event.type === "run.failed") failed = event.error.message;
      else if (event.type === "run.suspended") suspended = event.interruption.pendingDecisions ?? [];
    }
    if (failed !== undefined) return { status: "failed", text: failed };
    if (suspended) return { status: "suspended", pending: suspended, sessionId: session.id };
    return { status: "completed", text };
  }

  async function suspend(
    decisions: readonly PendingDecision[],
    ctx: ServerContext,
    server: McpServer,
    sessionId: string,
    auth: PrismMcpAuthorization,
  ): Promise<CallToolResult | InputRequiredResult> {
    if (decisions.length === 0) return errorResult("Run suspended without a pending decision", "ERR_PRISM_MCP_APPROVAL_REQUIRED");
    if (!approvalsOn || !states || !elicitationAvailable(server, ctx))
      return errorResult(`Approval required: ${decisions.map(approvalLabel).join(", ")}`, "ERR_PRISM_MCP_APPROVAL_REQUIRED");
    // One seal per round trip; the run's pending decisions stay in the store, not in this process.
    const requestState = await states.codec.mint(
      { sessionId, decisionIds: decisions.map((decision) => decision.approvalId), scope: states.scopeTag(auth.ownership) },
      ctx,
    );
    const inputRequests: Record<string, InputRequest> = {};
    for (const decision of decisions) {
      inputRequests[decision.approvalId] = inputRequired.elicit({
        message:
          decision.heldBy === undefined
            ? `Approve ${approvalLabel(decision)}?`
            : `Check ${approvalLabel(decision)} again? allow_once checks again and does not release the call.`,
        requestedSchema: decision.heldBy === undefined ? APPROVAL_SCHEMA : HELD_SCHEMA,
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
    if (decision === false || decision?.allowed !== true) return undefined;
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
    return clipUtf8(redacted, maxResultBytes);
  }

  function textResult(text: string): CallToolResult {
    return { content: [{ type: "text", text }] };
  }

  function errorResult(message: string, code: string): CallToolResult {
    return { isError: true, content: [{ type: "text", text: clipUtf8(`${code}: ${message}`, maxResultBytes) }] };
  }

  function elicitThrough(ctx: ServerContext): BoundMcpSession["elicit"] {
    return (request) =>
      elicitWith(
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

/** A host lifecycle facade for the web handler: it admits and responds, while `serveMcp` tracks each agent run once. */
function runScopedLifecycle(lifecycle: HostLifecycle): HostLifecycle {
  return {
    track() {},
    admit: () => lifecycle.admit(),
    get draining() {
      return lifecycle.draining;
    },
    drain: () => lifecycle.drain(),
    respond: (request) => lifecycle.respond(request),
  };
}

function hostDrainingError(): Error & { code: string } {
  return Object.assign(new Error("host draining"), { code: "host_draining", name: "HostDrainingError" });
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

/** What a parked run's `requestState` carries: the single-use id of the round, and the caller's scope tag. */
interface ParkedState {
  readonly parkedId: string;
  readonly scope: string;
}

/** How a run ended, as the call that waits for it reports it. */
type RunOutcome =
  | { readonly status: "completed" | "failed" | "aborted"; readonly text: string }
  | { readonly status: "suspended"; readonly pending: readonly PendingDecision[]; readonly sessionId: string };

function outcomeOf(session: Session, result: RunResult): RunOutcome {
  if (result.status === "failed") return { status: "failed", text: result.error?.message ?? "Run failed" };
  if (result.status === "aborted") return { status: "aborted", text: result.abortReason ?? "Run aborted" };
  if (result.status === "suspended") return { status: "suspended", pending: result.pending ?? [], sessionId: session.id };
  return { status: "completed", text: result.text };
}

interface StateCodec {
  readonly codec: RequestStateCodec<ApprovalState | ParkedState>;
  scopeTag(ownership: OwnershipScope | undefined): string;
}

/**
 * The request-state key. Stdio and a host transport keep one connection in one process, so a per-process random
 * key is enough. `{ http }` approval follow-ups may reach another request, instance or process, so the host supplies
 * the key (`http.requestStateKey`, a token ref or 32+ bytes). With approvals off only parked runs use it, and those
 * live in this process, so a random key does without one.
 */
function requestStateKey(options: ServeMcpOptions): Uint8Array | Promise<Uint8Array> {
  const key = options.http?.requestStateKey;
  if (!options.http || (key === undefined && options.approvals === "deny")) return randomBytes(MIN_REQUEST_STATE_KEY_BYTES);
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
  pending.catch(ignore("unhandled-rejection guard: the first request handler awaits and surfaces it"));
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
function stateCodec(key: Uint8Array, ttlSeconds: number): StateCodec {
  return {
    codec: createRequestStateCodec<ApprovalState | ParkedState>({
      key,
      ttlSeconds,
      bind: (ctx) => `${ctx.mcpReq.method}\0${ctx.http?.authInfo?.clientId ?? ""}`,
    }),
    scopeTag: (ownership) =>
      createHmac("sha256", key)
        .update(`prism.mcp.scope\0${ownershipKey(ownership)}`)
        .digest("base64url")
        .slice(0, 22),
  };
}

/** The verified state of this request, or `undefined` (none sent, or not one this server minted). */
function requestStateOf(ctx: ServerContext): ApprovalState | ParkedState | undefined {
  const value = ctx.mcpReq.requestState<unknown>();
  if (!value || typeof value !== "object") return undefined;
  const state = value as Partial<ApprovalState & ParkedState>;
  if (typeof state.parkedId === "string" && typeof state.scope === "string") return { parkedId: state.parkedId, scope: state.scope };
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
  const name = decision.scope.toolName ?? decision.kind;
  const heldBy = heldByLabel(decision);
  return heldBy === undefined ? name : `${name} (held by ${heldBy})`;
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
