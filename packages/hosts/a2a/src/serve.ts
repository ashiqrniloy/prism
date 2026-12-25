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
import { type HostLifecycle, principalKeyOf } from "@arnilo/prism-hosts/kit";
import { type A2AAgentCard, buildServedCard, endpointPathOf } from "./card.js";
import { signAgentCard } from "./card-signature.js";
import {
  INTERRUPTED_STATES,
  isA2AId,
  type JsonRpcRequest,
  parseSendMessageParams,
  parseTaskIdParams,
  partsToMessage,
  readDecisions,
  TERMINAL_STATES,
} from "./codec.js";
import { A2AConfigError, A2AError, A2ALiteralSecretError } from "./errors.js";
import { type A2ALimitOptions, type ResolvedA2ALimits, resolveA2ALimits } from "./limits.js";
import { listTasks } from "./list-tasks.js";
import { createPageTokens, type PageTokens } from "./page-token.js";
import { createPushSender, type PushSender } from "./push.js";
import type { A2APushOptions } from "./push-config.js";
import { pushConfigMethod } from "./push-methods.js";
import { type Caller, createContexts, scopeKeyOf, type TaskRecord, TaskTable, WorkingCounts } from "./registry.js";
import { awaitsDecision, lookupTask, type TaskAccess, withStarter } from "./task-access.js";
import { createTaskRunner, subscribe, type TaskFollowers } from "./task-runner.js";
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
   * principal sees only its own contexts. `() => ({})` shares stored contexts; a task stays with the principal that
   * started it.
   */
  readonly ownershipFor?: (principal: Principal) => OwnershipScope;
  /** Signs the served card (ES256). `key` is an `env:` / `keyring:` ref to a PKCS#8 P-256 PEM; a literal throws. */
  readonly signing?: { readonly key: string; readonly keyId: string };
  /**
   * Push notifications: callers may register a webhook on their own tasks, and each state change is POSTed to it,
   * signed. Absent: every push config is refused with `-32003`.
   */
  readonly push?: A2APushOptions;
  /** Resolves `signing.key` and `push.signingKey`. Defaults to the agent's credentials slot, else the kernel `env:` resolver. */
  readonly credentials?: CredentialResolver;
  /** Accept `modifiedArguments` in decisions (re-gated by the kernel). Defaults to `false`. */
  readonly allowModifiedArguments?: boolean;
  readonly redactor?: SecretRedactor;
  readonly limits?: A2ALimitOptions;
  /** Optional process lifecycle: health/readiness probes, new-run refusal while draining, and tracked task drain. */
  readonly lifecycle?: HostLifecycle;
}

export interface A2AHandler {
  (request: Request): Promise<Response>;
  /** The card as served, before signing. */
  readonly card: A2AAgentCard;
  /** Aborts working tasks and closes every open session; every later request answers 503. */
  close(): Promise<void>;
}

/** The parts of one served agent that the method handlers share. */
interface Server extends TaskAccess {
  readonly agent: Agent;
  readonly options: ServeA2AOptions;
  readonly limits: ResolvedA2ALimits;
  readonly maxDecisions: number;
  readonly pageTokens: PageTokens;
  readonly push?: PushSender;
}

/**
 * Serves one `Agent` to A2A 1.0 peers over JSON-RPC: the Agent Card at `/.well-known/agent-card.json`, and
 * `SendMessage`, `SendStreamingMessage`, `GetTask`, `ListTasks`, `CancelTask` and `SubscribeToTask` at the
 * card's JSONRPC interface path. A context is one session; a task is one run plus the resumes that continue it. Every call
 * goes through `session.stream` / `session.resume`, so approvals, hooks and limits apply.
 */
export function serveA2A(agent: Agent, options: ServeA2AOptions): A2AHandler {
  const limits = resolveA2ALimits(options.limits);
  const ceilings = resolveCeilings(agent.config?.ceilings);
  const pushOptions = options.push?.enabled === true ? options.push : undefined;
  const card = buildServedCard(options.card, pushOptions !== undefined);
  if (options.signing !== undefined) {
    const { key, keyId } = options.signing;
    requireRef(key, "signing.key");
    if (typeof keyId !== "string" || keyId.trim().length === 0) throw new A2AConfigError("signing.keyId is required");
  }
  if (pushOptions) requireRef(pushOptions.signingKey, "push.signingKey");
  const secretOf = async (ref: string, field: string): Promise<string> => {
    const resolver = options.credentials ?? resolverOf(agent);
    const value = (await resolver.resolve(ref, { package: "@arnilo/prism-hosts/a2a" }))?.value;
    if (!value) throw new A2AConfigError(`${field} reference is unavailable`);
    return value;
  };
  let servedCard: Promise<string> | undefined;
  const cardBody = (): Promise<string> => {
    servedCard ??= (async () => {
      if (!options.signing) return JSON.stringify(card);
      const pem = await secretOf(options.signing.key, "signing.key");
      return JSON.stringify(signAgentCard(card, pem, options.signing.keyId));
    })();
    servedCard.catch(() => {
      servedCard = undefined;
    });
    return servedCard;
  };

  const contexts = createContexts(agent, limits);
  const tasks = new TaskTable(limits.maxTasks, (record) => push?.forget(record));
  const push = pushOptions
    ? createPushSender({
        options: pushOptions,
        limits,
        signingKey: () => secretOf(pushOptions.signingKey, "push.signingKey"),
        logger: () => agent.config?.host?.log,
        ...(options.lifecycle ? { lifecycle: options.lifecycle } : {}),
      })
    : undefined;
  const runner = createTaskRunner({
    limits,
    contexts,
    tasks,
    working: new WorkingCounts(),
    ...(options.redactor ? { redactor: options.redactor } : {}),
    ...(options.lifecycle ? { lifecycle: options.lifecycle } : {}),
    ...(push ? { onStateChange: (record) => push.notify(record) } : {}),
  });
  const server: Server = {
    agent,
    options,
    limits,
    maxDecisions: ceilings.pendingDecisions,
    pageTokens: createPageTokens(),
    bounds: runStateBounds(ceilings),
    contexts,
    tasks,
    runner,
    ...(push ? { push } : {}),
  };
  let closed = false;

  const httpHandler = createHttpHandler({
    endpointPath: endpointPathOf(card),
    limits,
    cardBody,
    isClosed: () => closed,
    logger: () => agent.config?.host?.log,
    onRpc: async (rpc, request) => dispatch(server, rpc, await authorizeCall(server, request, rpc.method)),
  });
  const handler = async (request: Request): Promise<Response> => {
    const probe = await options.lifecycle?.respond(request);
    if (probe) return probe;
    return httpHandler(request);
  };

  async function close(): Promise<void> {
    closed = true;
    if (options.lifecycle) await options.lifecycle.drain();
    const segments: Promise<void>[] = [];
    for (const record of tasks.values()) {
      if (record.state !== "TASK_STATE_WORKING") continue;
      record.cancelRequested = true;
      record.controller?.abort(new Error("A2A handler closed"));
      segments.push(record.segment);
    }
    await Promise.all(segments);
    await push?.close();
    await contexts.registry.closeAll();
  }

  return Object.assign(handler, { card, close });
}

async function sendMessage(server: Server, rpc: JsonRpcRequest, caller: Caller, stream: SseStream | undefined): Promise<Response> {
  if (server.options.lifecycle && !server.options.lifecycle.admit()) {
    throw new A2AError("overloaded", "The A2A server is draining", 503);
  }
  const { contexts, limits, runner } = server;
  const params = parseSendMessageParams(rpc.params, limits.maxParts, server.push !== undefined);
  const decisions = readDecisions(params.message, server.options.allowModifiedArguments === true, server.maxDecisions);
  const push = params.pushConfig === undefined ? undefined : await server.push?.prepare(params.pushConfig);
  const followers: TaskFollowers = { ...(stream ? { stream } : {}), ...(push ? { push } : {}) };
  let record: TaskRecord;
  if (params.message.taskId !== undefined) {
    record = await lookupTask(server, params.message.taskId, caller);
    if (params.message.contextId !== undefined && params.message.contextId !== record.contextId) {
      throw new A2AError("invalidParams", "message.contextId does not match the task");
    }
    if (TERMINAL_STATES.has(record.state)) throw new A2AError("unsupportedOperation", "The task is in a terminal state");
    if (record.state !== "TASK_STATE_INPUT_REQUIRED") throw new A2AError("invalidParams", "The task is still working");
    if (!decisions) throw new A2AError("invalidParams", "The task is waiting for decisions");
    const context = await contexts.contextFor(record.contextId, caller, false);
    if (push) server.push?.requireRoom(record);
    await runner.resumeTask(record, context, caller, decisions, followers);
  } else {
    if (decisions) throw new A2AError("invalidParams", "Decisions need the taskId they answer");
    const input = partsToMessage(params.message.parts, server.agent.config?.model?.capabilities?.input);
    const contextId = params.message.contextId ?? randomUUID();
    if (!isA2AId(contextId)) throw new A2AError("invalidParams", "message.contextId is invalid");
    const context = await contexts.contextFor(contextId, caller, true);
    if (!contexts.registry.isHeld(context.key) && awaitsDecision(server, contextId, await context.session.entries(), caller)) {
      throw new A2AError("invalidParams", "The context has a task waiting for decisions");
    }
    record = await runner.startTask(context, caller, withStarter(input, caller), followers);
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
  const record = await lookupTask(server, params.id, caller);
  if (params.historyLength) await server.contexts.contextFor(record.contextId, caller, false);
  return jsonResponse(rpc.id, server.runner.snapshot(record, await server.runner.history(record, params.historyLength)), server.limits);
}

async function cancelTask(server: Server, rpc: JsonRpcRequest, caller: Caller): Promise<Response> {
  const params = parseTaskIdParams(rpc.params);
  const record = await lookupTask(server, params.id, caller);
  if (record.state !== "TASK_STATE_WORKING") throw new A2AError("taskNotCancelable", "The task cannot be canceled in its current state");
  record.cancelRequested = true;
  server.contexts.registry.get(server.contexts.keyOf(record.principalKey, record.contextId))?.session.abort("A2A CancelTask");
  record.controller?.abort(new Error("A2A CancelTask"));
  await record.segment;
  return jsonResponse(rpc.id, server.runner.snapshot(record), server.limits);
}

async function subscribeToTask(server: Server, rpc: JsonRpcRequest, caller: Caller, stream: SseStream): Promise<Response> {
  const params = parseTaskIdParams(rpc.params);
  const record = await lookupTask(server, params.id, caller);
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
      return jsonResponse(rpc.id, await listTasks(server, server.limits, server.pageTokens, rpc.params, caller), server.limits);
    case "CreateTaskPushNotificationConfig":
    case "GetTaskPushNotificationConfig":
    // The 0.3 name of the next one.
    case "ListTaskPushNotificationConfig":
    case "ListTaskPushNotificationConfigs":
    case "DeleteTaskPushNotificationConfig":
      if (!server.push) throw new A2AError("pushNotificationNotSupported", "Push notifications are not supported");
      return jsonResponse(rpc.id, await pushConfigMethod(server, server.push, server.pageTokens, rpc, caller), server.limits);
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
  return { principal, ownership, principalKey, scopeKey: scopeKeyOf(ownership) };
}

/** The default scope: `userId` is the principal's key, unless the agent's own `ownership` sets `userId`. */
function principalOwnership(agent: Agent, principalKey: string): OwnershipScope {
  return agent.config?.ownership?.userId !== undefined ? {} : { userId: principalKey };
}

function requireRef(ref: unknown, field: string): void {
  if (typeof ref !== "string" || !/^(?:env|keyring):.+$/.test(ref)) throw new A2ALiteralSecretError(field);
}

function resolverOf(agent: Agent): CredentialResolver {
  const assigned = agent.config?.slots?.credentials;
  return typeof assigned === "object" ? assigned : createEnvRefCredentialResolver();
}
