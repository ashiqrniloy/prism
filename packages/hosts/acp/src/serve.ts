import { Readable, Writable } from "node:stream";
import {
  type AgentContext,
  agent,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type RequestPermissionResponse,
  type SessionUpdate,
  type Stream,
} from "@agentclientprotocol/sdk";
import type { Agent, AgentEvent, AgentFinishReason, Decision, JsonObject, PendingDecision, Session } from "@arnilo/prism";
import { isSessionNotFound } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import { clipUtf8, elicitWith, type HostLifecycle, heldByLabel } from "@arnilo/prism-hosts/kit";
import manifest from "../../package.json" with { type: "json" };
import { type AcpCapabilitiesSource, resolveAcpAgentCapabilities } from "./capabilities.js";
import { AcpError } from "./errors.js";
import { type AcpLimitOptions, type ResolvedAcpLimits, resolveAcpLimits } from "./limits.js";
import { createAcpEventMapper } from "./mapper.js";
import { decisionForPermission, permissionOptions } from "./permission.js";
import { projectAcpPrompt } from "./prompt.js";
import { bindAcpSession, type ElicitRequest, type ElicitResult, isAcpHost, unbindAcpSession } from "./session-map.js";

export interface ServeAcpOptions {
  /** Serve one local stdio peer. Mutually exclusive with `stream`. */
  readonly stdio?: true;
  /** ACP `Stream` for in-process tests and embedded hosts. */
  readonly stream?: Stream;
  /** Per-connection allow/deny. Absent allows the peer. `false` is a JSON-RPC error and creates no session. */
  readonly authorize?: (input: { readonly peer: "stdio" | "stream" }) => boolean | Promise<boolean>;
  /** Event, text, replay, stream, diff and image bounds. Each defaults to `ACP_LIMITS`; the host's value is the cap. */
  readonly limits?: AcpLimitOptions;
  /** Shared host lifecycle: refuses new prompts and tracks running prompts while draining. */
  readonly lifecycle?: HostLifecycle;
}

export interface ServeAcpHandle {
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

const STOP: Readonly<Record<AgentFinishReason, "max_turn_requests" | "max_tokens" | "refusal" | "end_turn">> = {
  turn_limit: "max_turn_requests",
  token_limit: "max_tokens",
  refusal: "refusal",
  hook_stop: "end_turn",
  hook_limit: "end_turn",
  denied: "refusal",
  tool_end_run: "end_turn",
};

/**
 * Serve an existing agent over ACP v1. Approvals suspend (`interactive: false`) and
 * resume through one `session/request_permission` per pending decision.
 */
/** Whether the model declined, as of `event`: only the run's own turns count, not a child's. */
function refusedAfter(event: AgentEvent, before: boolean): boolean {
  return event.type === "turn.completed" && (event.origin?.depth ?? 0) === 0 ? event.metadata.stopReason === "refusal" : before;
}

function stopOf(event: Extract<AgentEvent, { type: "run.completed" }>, refused: boolean) {
  if (event.status !== "completed" && event.stopReason) return STOP[event.stopReason];
  return refused ? "refusal" : "end_turn";
}

export function serveAcp(prism: Agent, options: ServeAcpOptions): ServeAcpHandle {
  if (options.stdio === true && options.stream) throw new AcpError("ERR_PRISM_ACP_INPUT", "serveAcp takes stdio or stream, not both");
  if (options.stdio !== true && !options.stream)
    throw new AcpError("ERR_PRISM_ACP_INPUT", "serveAcp requires { stdio: true } or { stream }");
  const stream = options.stream ?? stdioStream();
  const limits = resolveAcpLimits(options.limits);
  const host = isAcpHost(prism.config.host) ? prism.config.host : undefined;
  const sessions = new Map<string, Session>();
  const cancelled = new Set<string>();
  const cancelWaiters = new Map<string, Array<() => void>>();
  let elicitation = false;
  let authorized = false;
  let opened = false;

  // What this server serves, as capability seams: `session/load` opens a stored id. `session/close` is
  // always served. The advertisement is built from these, so it cannot claim a method with no handler.
  const served = {
    sessions: {
      load: async ({ sessionId }: { readonly sessionId?: string }) => {
        if (sessionId === undefined) throw RequestError.invalidParams(undefined, "sessionId is required");
        return { session: await openStored(prism, sessionId) };
      },
    },
  } satisfies AcpCapabilitiesSource;
  const agentCapabilities = resolveAcpAgentCapabilities(served);

  const app = agent({ name: "prism" });
  app.onRequest(methods.agent.initialize, async (ctx) => {
    opened = true;
    const allowed = options.authorize ? await options.authorize({ peer: options.stdio === true ? "stdio" : "stream" }) : true;
    authorized = allowed === true;
    if (!authorized) throw RequestError.invalidRequest(undefined, "connection denied");
    elicitation = ctx.params.clientCapabilities?.elicitation != null;
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities,
      agentInfo: { name: "prism", version: manifest.version },
    };
  });
  app.onRequest(methods.agent.session.new, async (ctx) => {
    assertAuthorized(authorized, opened);
    rejectMcpServers(ctx.params.mcpServers);
    const session = await prism.session();
    await remember(session, ctx.client);
    await publishCommands(ctx.client, session);
    return { sessionId: session.id };
  });
  app.onRequest(methods.agent.session.load, async (ctx) => {
    assertAuthorized(authorized, opened);
    rejectMcpServers(ctx.params.mcpServers);
    const { session } = await served.sessions.load({ sessionId: ctx.params.sessionId });
    await remember(session, ctx.client);
    await replay(ctx.client, session);
    await publishCommands(ctx.client, session);
    return {};
  });
  app.onRequest(methods.agent.session.prompt, async (ctx) => {
    assertAuthorized(authorized, opened);
    if (options.lifecycle !== undefined && !options.lifecycle.admit()) throw busyError();
    const session = sessions.get(ctx.params.sessionId);
    if (!session) throw RequestError.invalidParams(undefined, "unknown session");
    cancelled.delete(session.id);
    const text = await promptText(ctx.params.prompt, limits);
    const command = commandOf(text, prism);
    if (command) {
      const work = prism.commands.run(command.name, command.args, { session }).then(() => "end_turn" as const);
      options.lifecycle?.track(work, () => session.abort(hostDrainingError()));
      return { stopReason: await work };
    }
    const work = runPrompt(session, text, ctx.client, ctx.signal);
    options.lifecycle?.track(work, () => session.abort(hostDrainingError()));
    const stopReason = await work;
    return { stopReason };
  });
  app.onRequest(methods.agent.session.close, async (ctx) => {
    assertAuthorized(authorized, opened);
    const session = sessions.get(ctx.params.sessionId);
    if (!session) throw RequestError.invalidParams(undefined, "unknown session");
    sessions.delete(session.id);
    cancelled.delete(session.id);
    for (const wake of cancelWaiters.get(session.id) ?? []) wake();
    cancelWaiters.delete(session.id);
    unbindAcpSession(host, session.id);
    session.abort();
    await session.close().catch(ignore("the aborted handle close failure has no caller to report to"));
    return {};
  });
  app.onNotification(methods.agent.session.cancel, (ctx) => {
    const session = sessions.get(ctx.params.sessionId);
    if (!session) return;
    cancelled.add(session.id);
    session.abort();
    for (const wake of cancelWaiters.get(session.id) ?? []) wake();
    cancelWaiters.delete(session.id);
  });

  const connection = app.connect(stream);
  // The connection owns its handles: when it ends, by either side, every handle is aborted and closed.
  const released = connection.closed
    .catch(ignore("a clean or failed connection end releases every handle; closed carries the error"))
    .then(releaseAll);
  return {
    closed: connection.closed,
    close: async () => {
      if (options.lifecycle !== undefined) await options.lifecycle.drain();
      connection.close();
      await released;
    },
  };

  async function releaseAll(): Promise<void> {
    const handles = [...sessions.values()];
    sessions.clear();
    await Promise.all(
      handles.map(async (session) => {
        unbindAcpSession(host, session.id);
        session.abort();
        await session.close().catch(ignore("releasing an aborted handle must not stop releasing the rest"));
      }),
    );
  }

  async function remember(session: Session, client: AgentContext): Promise<void> {
    const replaced = sessions.get(session.id);
    sessions.set(session.id, session);
    if (host) {
      bindAcpSession(host, session.id, {
        elicitation,
        notify: async (text) => {
          await send(client, session.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: clip(text) } });
        },
        elicit: (request) => elicitClient(client, session.id, request),
        cancelPermission: () => cancelled.add(session.id),
      });
    }
    // A reload of an open id replaces its handle: the old one could no longer be cancelled, so it is closed.
    if (replaced && replaced !== session) {
      replaced.abort();
      await replaced.close().catch(ignore("the replaced handle close failure has no caller to report to"));
    }
  }

  async function runPrompt(
    session: Session,
    input: string,
    client: AgentContext,
    signal: AbortSignal,
  ): Promise<"end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled"> {
    const mapper = createAcpEventMapper({ redactor: prism.config.redactor });
    let pending: readonly PendingDecision[] | undefined;
    let stop: "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" = "end_turn";
    let failed: string | undefined;
    let sent = 0;
    let truncated = false;
    let refused = false;
    const consume = async (events: AsyncIterable<AgentEvent>): Promise<void> => {
      for await (const event of events) {
        if (cancelled.has(session.id) || signal.aborted) {
          stop = "cancelled";
          return;
        }
        if (event.type === "run.suspended") {
          pending = event.interruption.pendingDecisions ?? [];
          continue;
        }
        if (event.type === "run.failed") {
          failed = event.error.message;
          return;
        }
        refused = refusedAfter(event, refused);
        if (event.type === "run.completed") stop = stopOf(event, refused);
        if (truncated) continue;
        for (const update of await mapper.map(event)) {
          if (sent >= limits.maxStreamEvents) {
            // One notice, then drop: the client sees that its output is incomplete, not a silent stop.
            truncated = true;
            const text = `output truncated at ${limits.maxStreamEvents} events`;
            await send(client, session.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
            break;
          }
          await send(client, session.id, update);
          sent += 1;
        }
      }
    };
    await consume(session.stream(input, { interactive: false, signal }));
    let heldChecks = 0;
    while (pending && pending.length > 0 && !cancelled.has(session.id) && !signal.aborted && !failed) {
      const held = pending.filter((item) => item.heldBy !== undefined);
      if (held.length > 0 && heldChecks++ >= limits.maxHeldChecks) {
        // A client that answers by itself would check forever: end the turn and leave the call pending.
        const waiting = held.map((item) => `${item.scope.toolName ?? "a tool call"} (held by ${heldByLabel(item)})`).join(", ");
        const text = `Still waiting: ${waiting}. The call has not run.`;
        await send(client, session.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: clip(text) } });
        break;
      }
      const decisions = await requestPermissions(client, session.id, pending);
      if (cancelled.has(session.id) || signal.aborted) return "cancelled";
      pending = undefined;
      await consume(session.resume(decisions, { interactive: false, signal }));
    }
    if (failed) throw RequestError.internalError(undefined, clip(failed));
    return cancelled.has(session.id) || signal.aborted ? "cancelled" : stop;
  }

  async function requestPermissions(client: AgentContext, sessionId: string, pending: readonly PendingDecision[]): Promise<Decision[]> {
    const decisions: Decision[] = [];
    for (const item of pending) {
      if (cancelled.has(sessionId)) {
        decisions.push({ approvalId: item.approvalId, outcome: "reject_once" });
        continue;
      }
      const heldBy = heldByLabel(item);
      const toolName = item.scope.toolName ?? "tool";
      let response: RequestPermissionResponse;
      try {
        const cancelledResponse: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
        response = await Promise.race<RequestPermissionResponse>([
          client.request(methods.client.session.requestPermission, {
            sessionId,
            toolCall: {
              toolCallId: clip(item.toolCallId ?? item.approvalId),
              title: clip(heldBy === undefined ? toolName : `${toolName} (held by ${heldBy})`),
              kind: "other",
              status: "pending",
            },
            options: [...permissionOptions(item)],
          }),
          whenCancelled(sessionId).then(() => cancelledResponse),
        ]);
      } catch {
        response = { outcome: { outcome: "cancelled" as const } };
      }
      if (cancelled.has(sessionId)) {
        decisions.push({ approvalId: item.approvalId, outcome: "reject_once" });
        continue;
      }
      decisions.push(decisionForPermission(item, response));
    }
    return decisions;
  }

  async function publishCommands(client: AgentContext, session: Session): Promise<void> {
    const availableCommands = prism.commands
      .list()
      .slice(0, limits.acpCommandsPerUpdate)
      .map((command) => ({
        name: clip(command.name),
        description: clip(command.description),
      }));
    if (availableCommands.length === 0) return;
    await send(client, session.id, { sessionUpdate: "available_commands_update", availableCommands });
  }

  async function replay(client: AgentContext, session: Session): Promise<void> {
    const messages = await session.messages();
    let sent = 0;
    for (const message of messages) {
      if (message.role !== "user" && message.role !== "assistant") continue;
      for (const block of message.content) {
        if (block.type !== "text" || sent >= limits.maxReplayEvents) continue;
        const text = clip(prism.config.redactor?.redact(block.text) ?? block.text);
        await send(client, session.id, {
          sessionUpdate: message.role === "user" ? "user_message_chunk" : "agent_message_chunk",
          messageId: message.id,
          content: { type: "text", text },
        });
        sent += 1;
      }
    }
  }

  function whenCancelled(sessionId: string): Promise<void> {
    if (cancelled.has(sessionId)) return Promise.resolve();
    return new Promise((resolve) => {
      const list = cancelWaiters.get(sessionId) ?? [];
      list.push(resolve);
      cancelWaiters.set(sessionId, list);
    });
  }

  function clip(value: string): string {
    return clipUtf8(prism.config.redactor?.redact(value) ?? value, limits.maxTextBytes);
  }

  async function send(client: AgentContext, sessionId: string, update: SessionUpdate): Promise<void> {
    await client.notify(methods.client.session.update, { sessionId, update });
  }

  function elicitClient(client: AgentContext, sessionId: string, request: ElicitRequest): Promise<ElicitResult> {
    return elicitWith(
      request,
      (form) =>
        client.request(methods.client.elicitation.create, {
          mode: "form",
          message: form.message,
          requestedSchema: form.requestedSchema as never,
          sessionId,
        }),
      { clip },
    );
  }
}

function stdioStream(): Stream {
  return ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>,
  );
}

function busyError(): RequestError {
  return new RequestError(-32001, "Agent is busy: host is draining", { reason: "draining" });
}

function hostDrainingError(): Error {
  return Object.assign(new Error("host draining"), { code: "host_draining", name: "HostDrainingError" });
}

function assertAuthorized(authorized: boolean, opened: boolean): void {
  if (!opened || !authorized) throw RequestError.invalidRequest(undefined, "connection denied");
}

function rejectMcpServers(servers: readonly unknown[]): void {
  if (servers.length > 0) throw RequestError.invalidParams(undefined, "mcpServers is not supported");
}

async function openStored(prism: Agent, id: string): Promise<Session> {
  try {
    return await prism.session({ id });
  } catch (error) {
    if (isSessionNotFound(error)) throw RequestError.invalidParams(undefined, "unknown session");
    throw error;
  }
}

async function promptText(prompt: readonly { readonly type: string }[], limits: ResolvedAcpLimits): Promise<string> {
  const projected = await projectAcpPrompt(prompt, {
    maxBlocks: 32,
    maxTextBytes: limits.maxTextBytes,
    maxMediaParts: 0,
    maxMediaBytes: limits.maxEventBytes,
    capabilities: { image: false, audio: false, embeddedContext: false },
  });
  return projected.text;
}

function commandOf(text: string, prism: Agent): { readonly name: string; readonly args: JsonObject } | undefined {
  if (!text.startsWith("/")) return undefined;
  const body = text.slice(1).trim();
  const space = body.indexOf(" ");
  const name = space === -1 ? body : body.slice(0, space);
  if (!prism.commands.list().some((command) => command.name === name)) return undefined;
  const rest = space === -1 ? "" : body.slice(space + 1).trim();
  return { name, args: rest.length > 0 ? { text: rest } : {} };
}
