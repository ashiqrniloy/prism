import { randomUUID } from "node:crypto";
import {
  type Agent,
  type CredentialResolver,
  createEnvRefCredentialResolver,
  type OwnershipScope,
  type Principal,
  resolveCeilings,
  runStateBounds,
  type SecretRedactor,
} from "@arnilo/prism";
import { pendingFromSuspension, principalKeyOf } from "@arnilo/prism-hosts/kit";
import { type A2AAgentCard, buildServedCard, endpointPathOf, signAgentCard } from "./card.js";
import {
  decodeTaskId,
  INTERRUPTED_STATES,
  isA2AId,
  type JsonRpcRequest,
  parseSendMessageParams,
  parseTaskIdParams,
  partsToMessage,
  pendingParts,
  readDecisions,
  TERMINAL_STATES,
} from "./codec.js";
import { A2AConfigError, A2AError, A2ALiteralSecretError } from "./errors.js";
import { type A2ALimitOptions, type ResolvedA2ALimits, resolveA2ALimits } from "./limits.js";
import { type A2AContexts, createContexts, newRecord, notFound, type TaskRecord, TaskTable, WorkingCounts } from "./registry.js";
import { type Caller, createTaskRunner, subscribe, type TaskRunner } from "./task-runner.js";
import { createHttpHandler, jsonResponse, type SseStream, sseStream } from "./transport.js";

export interface A2AAuthorizeInput {
  readonly request: Request;
  /** The JSON-RPC method being called. */
  readonly method: string;
  readonly signal: AbortSignal;
}

/** Who is calling and which ownership scope their contexts live in. */
export interface A2AAuthorization {
  readonly principal: Principal;
  /**
   * Session ownership for this caller. When absent, `ownershipFor(principal)` is used, else the scope derived from
   * the principal (`{ userId: principalKey }`, no `userId` when the agent's own `ownership` sets one).
   */
  readonly ownership?: OwnershipScope;
}

export interface ServeA2AOptions {
  /** The Agent Card to serve. `capabilities` is filled from what `serveA2A` implements. */
  readonly card: A2AAgentCard;
  /**
   * Verifies whatever the card's `securitySchemes` declare (Bearer, API key, OAuth, mTLS) and returns the
   * caller, or `false`. Required: without it every call is refused.
   */
  readonly authorize: (input: A2AAuthorizeInput) => A2AAuthorization | false | Promise<A2AAuthorization | false>;
  /**
   * Ownership for a caller whose authorization carries none. Default: `{ userId: principalKey }`, so each
   * principal sees only its own contexts and tasks, stored or open. `() => ({})` turns that isolation off.
   */
  readonly ownershipFor?: (principal: Principal) => OwnershipScope;
  /** Signs the served card (ES256). `key` is an `env:` / `keyring:` ref to a PKCS#8 P-256 PEM; a literal throws. */
  readonly signing?: { readonly key: string; readonly keyId: string };
  /** Resolves `signing.key`. Defaults to the agent's credentials slot, else the kernel `env:` resolver. */
  readonly credentials?: CredentialResolver;
  /** Accept `modifiedArguments` in decisions (re-gated by the kernel). Defaults to `false`. */
  readonly allowModifiedArguments?: boolean;
  readonly redactor?: SecretRedactor;
  readonly limits?: A2ALimitOptions;
}

export interface A2AHandler {
  (request: Request): Promise<Response>;
  /** The card as served, before signing. */
  readonly card: A2AAgentCard;
  /** Aborts working tasks and closes every open session; every later request answers 503. */
  close(): Promise<void>;
}

/** The parts of one served agent that the method handlers share. */
interface Server {
  readonly agent: Agent;
  readonly options: ServeA2AOptions;
  readonly limits: ResolvedA2ALimits;
  readonly maxDecisions: number;
  readonly bounds: ReturnType<typeof runStateBounds>;
  readonly contexts: A2AContexts;
  readonly tasks: TaskTable;
  readonly runner: TaskRunner;
}

/**
 * Serves one `Agent` to A2A 1.0 peers over JSON-RPC: the Agent Card at `/.well-known/agent-card.json`, and
 * `SendMessage`, `SendStreamingMessage`, `GetTask`, `CancelTask` and `SubscribeToTask` at the card's JSONRPC
 * interface path. A context is one session; a task is one run plus the resumes that continue it. Every call
 * goes through `session.stream` / `session.resume`, so approvals, hooks and limits apply.
 */
export function serveA2A(agent: Agent, options: ServeA2AOptions): A2AHandler {
  const limits = resolveA2ALimits(options.limits);
  const ceilings = resolveCeilings(agent.config?.ceilings);
  const card = buildServedCard(options.card);
  if (options.signing !== undefined) {
    const { key, keyId } = options.signing;
    if (typeof key !== "string" || !(key.startsWith("env:") || key.startsWith("keyring:"))) throw new A2ALiteralSecretError("signing.key");
    if (typeof keyId !== "string" || keyId.trim().length === 0) throw new A2AConfigError("signing.keyId is required");
  }
  let servedCard: Promise<string> | undefined;
  const cardBody = (): Promise<string> => {
    servedCard ??= (async () => {
      if (!options.signing) return JSON.stringify(card);
      const resolver = options.credentials ?? resolverOf(agent);
      const pem = (await resolver.resolve(options.signing.key, { package: "@arnilo/prism-hosts/a2a" }))?.value;
      if (!pem) throw new A2AConfigError("signing.key reference is unavailable");
      return JSON.stringify(signAgentCard(card, pem, options.signing.keyId));
    })();
    servedCard.catch(() => {
      servedCard = undefined;
    });
    return servedCard;
  };

  const contexts = createContexts(agent, limits);
  const tasks = new TaskTable(limits.maxTasks);
  const runner = createTaskRunner({
    limits,
    contexts,
    tasks,
    working: new WorkingCounts(),
    ...(options.redactor ? { redactor: options.redactor } : {}),
  });
  const server: Server = {
    agent,
    options,
    limits,
    maxDecisions: ceilings.pendingDecisions,
    bounds: runStateBounds(ceilings),
    contexts,
    tasks,
    runner,
  };
  let closed = false;

  const handler = createHttpHandler({
    endpointPath: endpointPathOf(card),
    limits,
    cardBody,
    isClosed: () => closed,
    logger: () => agent.config?.host?.log,
    onRpc: async (rpc, request) => dispatch(server, rpc, await authorizeCall(server, request, rpc.method)),
  });

  async function close(): Promise<void> {
    closed = true;
    const segments: Promise<void>[] = [];
    for (const record of tasks.values()) {
      if (record.state !== "TASK_STATE_WORKING") continue;
      record.cancelRequested = true;
      record.controller?.abort(new Error("A2A handler closed"));
      segments.push(record.segment);
    }
    await Promise.all(segments);
    await contexts.registry.closeAll();
  }

  return Object.assign(handler, { card, close });
}

/** A task the caller owns: from the registry, else recovered from its session when it is still suspended. */
async function lookup(server: Server, taskId: string, caller: Caller): Promise<TaskRecord> {
  const known = server.tasks.get(taskId);
  if (known) {
    if (known.principalKey !== caller.principalKey) throw notFound();
    return known;
  }
  const decoded = decodeTaskId(taskId);
  if (!decoded) throw notFound();
  const context = await server.contexts.contextFor(decoded.contextId, caller.principalKey, caller.ownership, false);
  const suspension = pendingFromSuspension(await context.session.entries(), server.bounds);
  if (!suspension || suspension.runId !== decoded.runId) throw notFound();
  const record = newRecord(decoded.contextId, decoded.runId, caller.principalKey, "TASK_STATE_INPUT_REQUIRED");
  record.pending = suspension.pending;
  record.statusMessage = server.runner.statusMessage(record, pendingParts(suspension.pending));
  server.tasks.register(record);
  return record;
}

async function sendMessage(server: Server, rpc: JsonRpcRequest, caller: Caller, stream: SseStream | undefined): Promise<Response> {
  const { contexts, limits, runner } = server;
  const params = parseSendMessageParams(rpc.params, limits.maxParts);
  const decisions = readDecisions(params.message, server.options.allowModifiedArguments === true, server.maxDecisions);
  let record: TaskRecord;
  if (params.message.taskId !== undefined) {
    record = await lookup(server, params.message.taskId, caller);
    if (params.message.contextId !== undefined && params.message.contextId !== record.contextId) {
      throw new A2AError("invalidParams", "message.contextId does not match the task");
    }
    if (TERMINAL_STATES.has(record.state)) throw new A2AError("unsupportedOperation", "The task is in a terminal state");
    if (record.state !== "TASK_STATE_INPUT_REQUIRED") throw new A2AError("invalidParams", "The task is still working");
    if (!decisions) throw new A2AError("invalidParams", "The task is waiting for decisions");
    const context = await contexts.contextFor(record.contextId, caller.principalKey, caller.ownership, false);
    await runner.resumeTask(record, context, caller, decisions, stream);
  } else {
    if (decisions) throw new A2AError("invalidParams", "Decisions need the taskId they answer");
    const input = partsToMessage(params.message.parts, server.agent.config?.model?.capabilities?.input);
    const contextId = params.message.contextId ?? randomUUID();
    if (!isA2AId(contextId)) throw new A2AError("invalidParams", "message.contextId is invalid");
    const context = await contexts.contextFor(contextId, caller.principalKey, caller.ownership, true);
    if (!contexts.registry.isHeld(context.key) && pendingFromSuspension(await context.session.entries(), server.bounds)) {
      throw new A2AError("invalidParams", "The context has a task waiting for decisions");
    }
    record = await runner.startTask(context, caller, input, stream);
  }
  if (stream) {
    if (record.state !== "TASK_STATE_WORKING") stream.end();
    return stream.response(rpc.id);
  }
  if (!params.returnImmediately) await record.segment;
  return jsonResponse(rpc.id, { task: runner.snapshot(record, await runner.history(record, params.historyLength)) }, limits);
}

async function getTask(server: Server, rpc: JsonRpcRequest, caller: Caller): Promise<Response> {
  const params = parseTaskIdParams(rpc.params);
  const record = await lookup(server, params.id, caller);
  if (params.historyLength) await server.contexts.contextFor(record.contextId, caller.principalKey, caller.ownership, false);
  return jsonResponse(rpc.id, server.runner.snapshot(record, await server.runner.history(record, params.historyLength)), server.limits);
}

async function cancelTask(server: Server, rpc: JsonRpcRequest, caller: Caller): Promise<Response> {
  const params = parseTaskIdParams(rpc.params);
  const record = await lookup(server, params.id, caller);
  if (record.state !== "TASK_STATE_WORKING") throw new A2AError("taskNotCancelable", "The task cannot be canceled in its current state");
  record.cancelRequested = true;
  server.contexts.registry.get(server.contexts.keyOf(record.principalKey, record.contextId))?.session.abort("A2A CancelTask");
  record.controller?.abort(new Error("A2A CancelTask"));
  await record.segment;
  return jsonResponse(rpc.id, server.runner.snapshot(record), server.limits);
}

async function subscribeToTask(server: Server, rpc: JsonRpcRequest, caller: Caller, stream: SseStream): Promise<Response> {
  const params = parseTaskIdParams(rpc.params);
  const record = await lookup(server, params.id, caller);
  if (TERMINAL_STATES.has(record.state)) throw new A2AError("unsupportedOperation", "The task is in a terminal state");
  subscribe(record, stream, INTERRUPTED_STATES.has(record.state));
  return stream.response(rpc.id);
}

/** Runs a streaming method; a refusal before the response discards its stream. */
async function streaming(server: Server, run: (stream: SseStream) => Promise<Response>): Promise<Response> {
  const stream = sseStream(server.limits);
  try {
    return await run(stream);
  } catch (error) {
    stream.discard();
    throw error;
  }
}

async function dispatch(server: Server, rpc: JsonRpcRequest, caller: Caller): Promise<Response> {
  switch (rpc.method) {
    case "SendMessage":
      return sendMessage(server, rpc, caller, undefined);
    case "SendStreamingMessage":
      return streaming(server, (stream) => sendMessage(server, rpc, caller, stream));
    case "GetTask":
      return getTask(server, rpc, caller);
    case "CancelTask":
      return cancelTask(server, rpc, caller);
    case "SubscribeToTask":
      return streaming(server, (stream) => subscribeToTask(server, rpc, caller, stream));
    case "ListTasks":
      throw new A2AError("unsupportedOperation", "ListTasks is not supported");
    case "CreateTaskPushNotificationConfig":
    case "GetTaskPushNotificationConfig":
    case "ListTaskPushNotificationConfig":
    case "ListTaskPushNotificationConfigs":
    case "DeleteTaskPushNotificationConfig":
      throw new A2AError("pushNotificationNotSupported", "Push notifications are not supported");
    case "GetExtendedAgentCard":
      throw new A2AError("extendedAgentCardNotConfigured", "No extended Agent Card is configured");
    default:
      throw new A2AError("methodNotFound", "Method not found");
  }
}

async function authorizeCall(server: Server, request: Request, method: string): Promise<Caller> {
  const { options, agent } = server;
  if (typeof options.authorize !== "function") throw new A2AError("invalidRequest", "Unauthorized", 401);
  let result: A2AAuthorization | false;
  try {
    result = await options.authorize({ request, method, signal: request.signal });
  } catch {
    throw new A2AError("invalidRequest", "Unauthorized", 401);
  }
  const principal = result ? result.principal : undefined;
  if (!result || !principal || typeof principal.kind !== "string" || typeof principal.id !== "string" || principal.id.length === 0) {
    throw new A2AError("invalidRequest", "Unauthorized", 401);
  }
  const principalKey = principalKeyOf(principal);
  const ownership = result.ownership ?? options.ownershipFor?.(principal) ?? principalOwnership(agent, principalKey);
  return { principal, ownership, principalKey };
}

/** The default scope: `userId` is the principal's key, unless the agent's own `ownership` sets `userId`. */
function principalOwnership(agent: Agent, principalKey: string): OwnershipScope {
  return agent.config?.ownership?.userId !== undefined ? {} : { userId: principalKey };
}

function resolverOf(agent: Agent): CredentialResolver {
  const assigned = agent.config?.slots?.credentials;
  return typeof assigned === "object" ? assigned : createEnvRefCredentialResolver();
}
