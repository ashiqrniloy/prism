import {
  type Agent,
  type AgentEvent,
  type Decision,
  type HostUi,
  type HostUiResponse,
  isSessionNotFound,
  type JsonObject,
  type JsonValue,
  type Message,
  type OwnershipScope,
  OwnershipScopeError,
  type Principal,
  type ResolvedRunLimits,
  type RunOptions,
  type RunResult,
  type RunStateBounds,
  resolveCeilings,
  resolveRunLimits,
  runStateBounds,
  SESSION_NOTHING_TO_CONTINUE_CODE,
  type Session,
} from "@arnilo/prism";
import {
  createSessionRegistry,
  decisionForAnswer,
  pendingFromSuspension,
  principalKeyOf,
  RegistryError,
  requestForPending,
  type SessionRegistry,
  validDecisionAnswer,
} from "@arnilo/prism-hosts/kit";
import { createDispatcher, type Dispatcher, FrameTooLargeError, type RemoteHandler } from "./dispatcher.js";
import { RemoteError } from "./errors.js";
import { bindRemoteHostUi, bindRemoteHostUiOwner } from "./host-ui.js";
import { type RemoteLimitOptions, type ResolvedRemoteLimits, resolveRemoteLimits } from "./limits.js";
import type { HostUiRequestParams, InitializeResult, RemoteCapabilities, RemoteClientMethod } from "./protocol.js";
import { type RemoteTransport, stdioTransport } from "./transport.js";

import { type Authenticate, type NetworkTransport, serveNetwork } from "./transports/network.js";
import {
  invalid,
  isObject,
  parseDecisions,
  parseInput,
  parseRunOptions,
  parseSessionListQuery,
  parseSessionParentLink,
  parseSteerOptions,
  str,
} from "./wire.js";

export type ServeTransport =
  | NetworkTransport
  | RemoteTransport
  | {
      readonly kind: "stdio";
      readonly input?: AsyncIterable<Uint8Array | string>;
      readonly output?: { write(chunk: string, cb?: (error?: Error | null) => void): unknown; end?(): unknown };
    };

/** Optional host-owned authority shared with other resume entry points. */
export interface RemoteResumeAuthority {
  resume(id: string, decisions: readonly Decision[], options?: RunOptions): AsyncIterable<AgentEvent>;
}

/** Input passed to `ServeAgentOptions.authorize` before dispatching a method, projecting `initialize` inspection, or auto-resuming pending decisions. */
export interface RemoteAuthorizeInput {
  readonly principal?: Principal;
  readonly method: RemoteClientMethod;
  readonly params: JsonObject;
  readonly sessionId?: string;
}

/** Per-method authorizer for `serveAgent`. Returning `false` or throwing fails closed. */
export type RemoteAuthorize = (input: RemoteAuthorizeInput) => boolean | Promise<boolean>;

export interface ServeAgentOptions {
  readonly resumeAuthority?: RemoteResumeAuthority;
  readonly transport: ServeTransport;
  readonly authenticate?: Authenticate;
  /**
   * Optional per-method authorizer checked before every dispatched RPC request, before `initialize` includes
   * `agent.inspection` (checked with `method: "inspect"`), and before reconnect/reopen pending-decision
   * auto-resume (checked with `method: "sessions.resume"`). Returning `false` or throwing fails closed:
   * dispatched requests answer `forbidden` (`-32016`) and run nothing, `initialize` omits `inspection`, and
   * auto-resume leaves pending decisions unresumed. Session visibility boundaries stay `session_not_found`.
   */
  readonly authorize?: RemoteAuthorize;
  /**
   * Derives the kernel `OwnershipScope` for an authenticated connection. Default: `{ userId: principalKeyOf(principal) }`
   * (no `userId` when the agent's own `ownership` sets one), so each principal sees only its own stored sessions.
   * `() => ({})` turns that isolation off and lets every principal share sessions.
   */
  readonly ownershipFor?: (principal: Principal) => OwnershipScope;
  /** Marks a principal as an operator allowed to receive agent-scoped events and host-UI requests. */
  readonly operator?: (principal: Principal) => boolean;
  /** Allows clients to send `Decision.modifiedArguments` in `sessions.resume` (re-gated by the kernel). Defaults to `false`. */
  readonly allowModifiedArguments?: boolean;
  /** The `remoteHostUi()` the agent was created with. The connected client is bound to it. */
  readonly hostUi?: HostUi;
  readonly limits?: RemoteLimitOptions;
  /** Id reported to clients as `origin.remote`. Defaults to a random id. */
  readonly endpointId?: string;
}

export interface ServedAgent {
  readonly endpointId: string;
  readonly url?: string;
  readonly token?: string;
  /** Await before using a keyring-backed token. */
  readonly ready?: Promise<void>;
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

/**
 * The ownership scope used when `authenticate` is set and the host gives no `ownershipFor`: `userId` is the
 * principal's key, so stored, evicted and restarted sessions stay with their principal. A `userId` the agent's
 * own `ownership` already sets is left to the agent (the kernel refuses to change it).
 */
function principalOwnership(agent: Agent, principal: Principal): OwnershipScope {
  return agent.config?.ownership?.userId !== undefined ? {} : { userId: principalKeyOf(principal) };
}

/** State shared by every connection to one served agent: the open sessions and the one-resume-at-a-time guard. */
export interface ServerState {
  readonly agent: Agent;
  readonly endpointId: string;
  /**
   * Open sessions keyed by `sessionId`, owned by `principalKeyOf(principal)` (constant-time routing and isolation
   * checks). A run or resume holds its session exclusively; `limits.idleSessionMs` and `limits.maxSessionsPerPrincipal`
   * bound the rest (the kit registry, plan 262 Task 3).
   */
  readonly sessions: SessionRegistry<string, Session>;
  /** The host's `ownershipFor`, else the principal-derived scope. Applied only to authenticated connections. */
  readonly ownershipFor: (principal: Principal) => OwnershipScope;
  readonly authorize?: RemoteAuthorize;
  readonly operator?: (principal: Principal) => boolean;
  readonly allowModifiedArguments?: boolean;
  readonly resumeAuthority?: RemoteResumeAuthority;
  readonly limits: ResolvedRemoteLimits;
  /** The agent's own resolved run limits; a client's `limits` may only narrow them. */
  readonly agentLimits: Readonly<ResolvedRunLimits>;
  /** The agent's `ceilings.pendingDecisions`: most decisions one resume carries. */
  readonly maxDecisions: number;
  /** The agent's run-state bounds, so a raised `ceilings.runStateBytes` still lists its pending decisions. */
  readonly runStateBounds: RunStateBounds;
  readonly hostUi?: HostUi;
}

interface EventRouter {
  readonly pendingOpens: Set<Promise<void>>;
  readonly byPrincipal: Map<string, Set<(event: AgentEvent) => Promise<void>>>;
  readonly operators: Set<(event: AgentEvent) => Promise<void>>;
  subscriberCount: number;
  stopPump?: () => void;
}

const eventRouters = new WeakMap<ServerState, EventRouter>();

function routerOf(state: ServerState): EventRouter {
  let router = eventRouters.get(state);
  if (!router) {
    router = {
      pendingOpens: new Set(),
      byPrincipal: new Map(),
      operators: new Set(),
      subscriberCount: 0,
    };
    eventRouters.set(state, router);
  }
  return router;
}

export function createServerState(
  agent: Agent,
  options: Pick<
    ServeAgentOptions,
    "hostUi" | "limits" | "endpointId" | "resumeAuthority" | "authorize" | "ownershipFor" | "operator" | "allowModifiedArguments"
  >,
): ServerState {
  const full = options as Partial<ServeAgentOptions>;
  const limits = resolveRemoteLimits(options.limits);
  const state: ServerState = {
    agent,
    resumeAuthority: options.resumeAuthority,
    endpointId: options.endpointId ?? `remote-${crypto.randomUUID()}`,
    sessions: createSessionRegistry<string, Session>({
      idleMs: limits.idleSessionMs,
      maxPerPrincipal: limits.maxSessionsPerPrincipal,
      close: async (session, { held }) => {
        if (held) session.abort("session closed");
        await session.close();
      },
    }),
    ownershipFor: full.ownershipFor ?? ((principal) => principalOwnership(agent, principal)),
    ...(full.authorize ? { authorize: full.authorize } : {}),
    ...(full.operator ? { operator: full.operator } : {}),
    ...(full.allowModifiedArguments !== undefined ? { allowModifiedArguments: full.allowModifiedArguments } : {}),
    limits,
    agentLimits: resolveRunLimits(agent.config?.limits, undefined, resolveCeilings(agent.config?.ceilings)),
    maxDecisions: resolveCeilings(agent.config?.ceilings).pendingDecisions,
    runStateBounds: runStateBounds(resolveCeilings(agent.config?.ceilings)),
    ...(options.hostUi ? { hostUi: options.hostUi } : {}),
  };
  if (options.hostUi) {
    try {
      bindRemoteHostUiOwner(options.hostUi, (sessionId) => state.sessions.principalOf(sessionId));
    } catch {
      // Validated when a connection negotiates hostUi.
    }
  }
  return state;
}

/** Serves an `Agent` to one client over `prism.remote/1`. */
export function serveAgent(agent: Agent, options: ServeAgentOptions): ServedAgent {
  const state = createServerState(agent, options);
  if ("kind" in options.transport && options.transport.kind !== "stdio")
    return serveNetwork(state, options.transport, options.authenticate);
  const transport = "kind" in options.transport ? stdioTransport({ ...options.transport, limits: options.limits }) : options.transport;
  const connection = serveConnection(state, transport, {});
  return {
    endpointId: state.endpointId,
    closed: connection.closed,
    async close() {
      await connection.close();
      await closeServerSessions(state);
    },
  };
}

/** Closes every handle the server holds (served agent `close()`); a disconnect alone keeps them for a reconnecting client. */
export async function closeServerSessions(state: ServerState): Promise<void> {
  await state.sessions.closeAll();
}

const textOf = (message: Message | undefined): string =>
  message
    ? (message.content as readonly { type: string; text?: string }[])
        .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
        .join("")
    : "";

/** `run.settled` result, projected from the events of one run or resume. */
function projectResult(session: Session, runId: string, events: readonly AgentEvent[]): RunResult {
  const messages = events.flatMap((event) => (event.type === "message.completed" ? [event.message] : []));
  const final = [...messages].reverse().find((message) => message.role === "assistant");
  let status: RunResult["status"] = "failed";
  let extra: Partial<Mutable<RunResult>> = {};
  for (const event of events) {
    if (event.type === "run.completed") {
      status = event.status;
      extra = {
        ...(event.usage ? { usage: event.usage } : {}),
        ...(event.stopReason ? { stopReason: event.stopReason } : {}),
        ...(event.stopDetail ? { stopDetail: event.stopDetail } : {}),
      };
    } else if (event.type === "run.failed") {
      status = /abort/i.test(`${event.error.code ?? ""} ${event.error.name ?? ""}`) ? "aborted" : "failed";
      extra = { error: event.error, ...(event.limit ? { limit: event.limit } : {}) };
    } else if (event.type === "run.suspended") {
      status = "suspended";
      extra = { pending: event.interruption.pendingDecisions ?? [] };
    }
  }
  return {
    sessionId: session.id,
    runId,
    status,
    ...(session.leafId !== undefined ? { leafId: session.leafId } : {}),
    text: textOf(final),
    content: final?.content ?? [],
    ...(final ? { message: final } : {}),
    messages,
    ...extra,
  } as RunResult;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const TERMINAL = new Set(["run.completed", "run.failed", "run.suspended"]);

/** True for the events `projectResult` reads; `forward` keeps only these, so run memory does not grow with deltas and tool events. */
export const retainedForProjection = (event: AgentEvent): boolean => event.type === "message.completed" || TERMINAL.has(event.type);
const SESSION_PARAM_METHODS: ReadonlySet<RemoteClientMethod> = new Set([
  "sessions.close",
  "sessions.messages",
  "sessions.resume",
  "sessions.continue",
  "run",
  "steer",
  "abort",
  "commands.run",
]);

function sessionIdFromParams(method: RemoteClientMethod, params: JsonObject): string | undefined {
  if (method === "sessions.open") return typeof params.id === "string" && params.id !== "" ? params.id : undefined;
  if (SESSION_PARAM_METHODS.has(method))
    return typeof params.sessionId === "string" && params.sessionId !== "" ? params.sessionId : undefined;
  return undefined;
}

export interface ConnectionOptions {
  /** The principal `authenticate` returned for this connection (Task 5). Carried on every run and resume. */
  readonly principal?: Principal;
}

function mapOwnershipError(error: unknown): unknown {
  if (isSessionNotFound(error) || error instanceof OwnershipScopeError) {
    return new RemoteError("session_not_found", "session not found");
  }
  if (error instanceof Error && (error as { code?: unknown }).code === SESSION_NOTHING_TO_CONTINUE_CODE) {
    return new RemoteError("nothing_to_continue", "session has nothing to continue");
  }
  return error;
}

function subscribeAgentEvents(
  state: ServerState,
  principalKey: string,
  isOperator: boolean,
  send: (event: AgentEvent) => Promise<void>,
): () => void {
  const router = routerOf(state);
  let bucket = router.byPrincipal.get(principalKey);
  if (!bucket) {
    bucket = new Set();
    router.byPrincipal.set(principalKey, bucket);
  }
  bucket.add(send);
  if (isOperator) router.operators.add(send);
  router.subscriberCount += 1;
  if (router.subscriberCount === 1) {
    const events = state.agent
      .subscribe({ maxQueuedEvents: state.limits.maxQueuedEvents, overflow: "drop_oldest" })
      [Symbol.asyncIterator]();
    router.stopPump = () => void events.return?.();
    void (async () => {
      try {
        for (let next = await events.next(); !next.done; next = await events.next()) {
          const event = next.value;
          const sessionId = "sessionId" in event && typeof event.sessionId === "string" ? event.sessionId : "";
          if (sessionId !== "") {
            let ownerKey = state.sessions.principalOf(sessionId);
            while (ownerKey === undefined && router.pendingOpens.size > 0) {
              await Promise.all([...router.pendingOpens]);
              ownerKey = state.sessions.principalOf(sessionId);
            }
            const targets = ownerKey !== undefined ? router.byPrincipal.get(ownerKey) : router.operators;
            if (targets) {
              for (const fn of targets) await fn(event);
            }
          } else {
            for (const fn of router.operators) await fn(event);
          }
        }
      } catch {
        // Subscription ended.
      }
    })();
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    const currentBucket = router.byPrincipal.get(principalKey);
    if (currentBucket) {
      currentBucket.delete(send);
      if (currentBucket.size === 0) router.byPrincipal.delete(principalKey);
    }
    if (isOperator) router.operators.delete(send);
    router.subscriberCount -= 1;
    if (router.subscriberCount <= 0) {
      router.subscriberCount = 0;
      router.stopPump?.();
      router.stopPump = undefined;
    }
  };
}

/** One client connection to a served agent. */
export function serveConnection(state: ServerState, transport: RemoteTransport, options: ConnectionOptions): Dispatcher {
  const { agent, limits } = state;
  const principal = options.principal;
  const principalKey = principalKeyOf(principal);
  const isOperator = principal === undefined ? true : state.operator?.(principal) === true;
  const ownership = principal ? state.ownershipFor(principal) : undefined;
  let detach: (() => void) | undefined;
  let canHostUi = false;
  let closed = false;
  const delivering = new Set<string>();
  let dispatcher!: Dispatcher;
  let stopAgentEvents: (() => void) | undefined;

  const authorizeMethod = async (method: RemoteClientMethod, params: JsonObject, sessionId?: string): Promise<boolean> => {
    if (!state.authorize) return true;
    try {
      const input: RemoteAuthorizeInput = {
        ...(principal !== undefined ? { principal } : {}),
        method,
        params,
        ...(sessionId !== undefined ? { sessionId } : {}),
      };
      return (await state.authorize(input)) === true;
    } catch {
      return false;
    }
  };

  const session = (id: string): Session => {
    const found = state.sessions.get(id, principalKey);
    if (!found) throw new RemoteError("session_not_found", "session is not open");
    return found;
  };

  /** Holds `target` for one run or resume; a second one is refused `busy` with `message`. */
  const holdRun = (target: Session, message: string): void => {
    try {
      if (state.sessions.hold(target.id, principalKey) === undefined) throw new RemoteError("session_not_found", "session is not open");
    } catch (error) {
      if (error instanceof RegistryError) throw new RemoteError("busy", message);
      throw error;
    }
  };

  /** Sends one `run.event`; one over the frame bound becomes a `run.event.omitted` notice. False once the client is gone. */
  const notifyEvent = async (sessionId: string, runId: string, event: AgentEvent): Promise<boolean> => {
    let bytes: number;
    try {
      await dispatcher.notify("run.event", { sessionId, runId, event: event as unknown as JsonValue });
      return true;
    } catch (error) {
      if (!(error instanceof FrameTooLargeError)) return false;
      bytes = error.bytes;
    }
    try {
      await dispatcher.notify("run.event.omitted", { sessionId, runId, type: event.type, bytes });
      return true;
    } catch (error) {
      return error instanceof FrameTooLargeError;
    }
  };

  /** Sends the terminal frame, smaller each time it does not fit: full (unless `settled.compact`), compact, then without `message`. */
  const notifySettled = async (sessionId: string, result: RunResult): Promise<void> => {
    const { text: _text, content: _content, messages: _messages, ...compact } = result;
    const { message: _message, ...bare } = compact;
    const forms = [
      ...(dispatcher.capabilities["settled.compact"] ? [] : [result]),
      compact,
      { ...bare, truncated: true },
      {
        sessionId,
        runId: result.runId,
        status: result.status,
        ...(result.leafId !== undefined ? { leafId: result.leafId } : {}),
        truncated: true,
      },
    ];
    for (const form of forms) {
      try {
        await dispatcher.notify("run.settled", { sessionId, runId: result.runId, result: form as unknown as JsonValue });
        return;
      } catch (error) {
        if (!(error instanceof FrameTooLargeError)) return;
      }
    }
  };

  const forward = async (
    target: Session,
    events: AsyncIterable<AgentEvent>,
    started: (runId: string) => void,
    failed: (error: unknown) => void,
  ) => {
    const retained: AgentEvent[] = [];
    let runId = "";
    let terminal = false;
    let gone = false;
    try {
      for await (const event of events) {
        if ("runId" in event && typeof event.runId === "string" && runId === "") {
          runId = event.runId;
          started(runId);
        }
        if (TERMINAL.has(event.type)) terminal = true;
        if (retainedForProjection(event)) retained.push(event);
        // A gone client must not abort the run: keep draining so it can suspend at its next ask.
        if (!gone) gone = !(await notifyEvent(target.id, runId, event));
      }
      if (gone) return;
      if (runId === "") throw new RemoteError("internal_error", "run produced no events");
      if (!terminal) {
        // The kernel closed this subscriber: the client could not keep up.
        await dispatcher.close("slow_consumer");
        return;
      }
      await notifySettled(target.id, projectResult(target, runId, retained));
    } catch (error) {
      if (runId === "") failed(mapOwnershipError(error));
    } finally {
      state.sessions.release(target.id, target);
    }
  };

  /** Starts `events`, resolves with the run id once the run announced itself. Events keep streaming afterwards. */
  const startRun = (target: Session, events: AsyncIterable<AgentEvent>): Promise<JsonObject> =>
    new Promise((resolve, reject) => {
      void forward(target, events, (runId) => resolve({ runId }), reject);
    });

  const resume = async (target: Session, decisions: readonly Decision[], runOptions: RunOptions): Promise<JsonObject> => {
    holdRun(target, "session already has a run or resume in progress");
    try {
      const options = { ...runOptions, maxQueuedEvents: limits.maxQueuedEvents };
      const events = state.resumeAuthority
        ? state.resumeAuthority.resume(target.id, decisions, options)
        : target.resume(decisions, options);
      return await startRun(target, events);
    } catch (error) {
      state.sessions.release(target.id, target);
      throw mapOwnershipError(error);
    }
  };

  async function deliverPending(target: Session): Promise<void> {
    if (!canHostUi || delivering.has(target.id)) return;
    if (state.sessions.isHeld(target.id)) return;
    delivering.add(target.id);
    try {
      const pending = pendingFromSuspension(await target.entries(), state.runStateBounds)?.pending ?? [];
      if (pending.length === 0) return;
      if (!(await authorizeMethod("sessions.resume", { sessionId: target.id }, target.id))) return;
      const decisions: Decision[] = [];
      for (const item of pending) {
        const params: HostUiRequestParams = {
          sessionId: target.id,
          approvalId: item.approvalId,
          request: requestForPending(target.id, item).request,
        };
        const answer: unknown = await dispatcher.request("hostUi.request", params as unknown as JsonObject);
        const decision = validDecisionAnswer(params.request, answer) ? decisionForAnswer(item, answer) : undefined;
        if (!decision) return;
        decisions.push(decision);
      }
      if (!(await authorizeMethod("sessions.resume", { sessionId: target.id, decisions: decisions as unknown as JsonValue }, target.id))) {
        return;
      }
      await resume(target, decisions, {
        ...(principal ? { principal } : {}),
        ...(ownership ? { ownership } : {}),
      });
    } catch {
      // A disconnect or a lost resume race leaves the suspension pending for the next client.
    } finally {
      delivering.delete(target.id);
    }
  }

  const rawRequests: Record<Exclude<RemoteClientMethod, "initialize">, RemoteHandler> = {
    async "sessions.open"(params) {
      if (params.id !== undefined && typeof params.id !== "string") throw invalid("id must be a string");
      if (params.create !== undefined && typeof params.create !== "boolean") throw invalid("create must be a boolean");
      const parent = parseSessionParentLink(params.parent);
      if (params.id !== undefined) {
        const existingOwner = state.sessions.principalOf(params.id);
        if (existingOwner !== undefined && existingOwner !== principalKey) {
          throw new RemoteError("session_not_found", "session not found");
        }
        // The principal already holds this id: hand back that handle without another open (no branch re-read).
        const held = state.sessions.get(params.id, principalKey);
        if (held) {
          void deliverPending(held);
          return { sessionId: held.id, ...(held.leafId !== undefined ? { leafId: held.leafId } : {}) };
        }
      }
      if (state.sessions.closed) throw new RemoteError("disconnected", "server is closed");
      if (!state.sessions.makeRoom(principalKey)) throw new RemoteError("overloaded", "too many open sessions for this principal");
      const router = routerOf(state);
      let finishOpen!: () => void;
      const openGate = new Promise<void>((resolve) => {
        finishOpen = resolve;
      });
      router.pendingOpens.add(openGate);
      let current: Session;
      try {
        let opened: Session;
        try {
          opened = await agent.session({
            ...(params.id !== undefined ? { id: params.id as string } : {}),
            ...(params.create !== undefined ? { create: params.create as boolean } : {}),
            ...(parent ? { parent } : {}),
            ...(ownership ? { ownership } : {}),
          });
        } catch (error) {
          throw mapOwnershipError(error);
        }
        try {
          // A concurrent open of the same id that won keeps its handle; this one is closed below.
          current = await state.sessions.acquire(opened.id, principalKey, () => opened, { hold: false });
        } catch (error) {
          await opened.close().catch(() => undefined);
          if (!(error instanceof RegistryError)) throw error;
          if (error.reason === "closed") throw new RemoteError("disconnected", "server is closed");
          if (error.reason === "full") throw new RemoteError("overloaded", "too many open sessions for this principal");
          throw new RemoteError("session_not_found", "session not found");
        }
        if (current !== opened) await opened.close().catch(() => undefined);
      } finally {
        router.pendingOpens.delete(openGate);
        finishOpen();
      }
      void deliverPending(current);
      return { sessionId: current.id, ...(current.leafId !== undefined ? { leafId: current.leafId } : {}) };
    },
    async "sessions.close"(params) {
      const id = str(params, "sessionId");
      session(id);
      await state.sessions.close(id, principalKey);
      return null;
    },
    async "sessions.list"(params) {
      const listQuery = parseSessionListQuery(params.query, ownership);
      try {
        return (await agent.sessions.list(listQuery)) as unknown as JsonValue;
      } catch (error) {
        // The store bounds the page by its own `queryLimits.maxListLimit` and refuses a larger one with a TypeError.
        if (error instanceof TypeError && /limit/.test(error.message)) throw new RemoteError("invalid_params", error.message);
        throw error;
      }
    },
    async "sessions.messages"(params) {
      return { messages: (await session(str(params, "sessionId")).messages()) as unknown as JsonValue[] };
    },
    async "sessions.resume"(params) {
      const target = session(str(params, "sessionId"));
      const pending =
        typeof target.entries === "function" ? (pendingFromSuspension(await target.entries(), state.runStateBounds)?.pending ?? []) : [];
      return resume(
        target,
        parseDecisions(params.decisions, {
          allowModifiedArguments: state.allowModifiedArguments === true,
          pending,
          maxDecisions: state.maxDecisions,
        }),
        parseRunOptions(params.options, principal, ownership, state.agentLimits),
      );
    },
    async "sessions.continue"(params) {
      const target = session(str(params, "sessionId"));
      const runOptions = parseRunOptions(params.options, principal, ownership, state.agentLimits);
      holdRun(target, "session already has a run in progress");
      try {
        return await startRun(target, target.continueStream({ ...runOptions, maxQueuedEvents: limits.maxQueuedEvents }));
      } catch (error) {
        state.sessions.release(target.id, target);
        throw mapOwnershipError(error);
      }
    },
    async run(params) {
      const target = session(str(params, "sessionId"));
      const input = parseInput(params.input);
      const runOptions = parseRunOptions(params.options, principal, ownership, state.agentLimits);
      holdRun(target, "session already has a run in progress");
      try {
        return await startRun(target, target.stream(input, { ...runOptions, maxQueuedEvents: limits.maxQueuedEvents }));
      } catch (error) {
        state.sessions.release(target.id, target);
        throw mapOwnershipError(error);
      }
    },
    steer(params) {
      session(str(params, "sessionId")).steer(parseInput(params.input), parseSteerOptions(params.options));
      return null;
    },
    abort(params) {
      session(str(params, "sessionId")).abort(typeof params.reason === "string" ? params.reason : undefined);
      return null;
    },
    "commands.list": () => agent.commands.list() as unknown as JsonValue,
    async "commands.run"(params) {
      if (params.args !== undefined && !isObject(params.args)) throw invalid("args must be an object");
      const target = typeof params.sessionId === "string" ? session(params.sessionId) : undefined;
      const result = await agent.commands.run(
        str(params, "name"),
        params.args as JsonObject | undefined,
        target ? { session: target } : undefined,
      );
      return (result === undefined ? null : result) as JsonValue;
    },
    inspect: () => agent.inspect() as unknown as JsonValue,
    async "models.list"() {
      return (await agent.models.list()) as unknown as JsonValue;
    },
  };

  const requests: Record<string, RemoteHandler> = {};
  for (const [method, handler] of Object.entries(rawRequests) as [Exclude<RemoteClientMethod, "initialize">, RemoteHandler][]) {
    requests[method] = async (params, context) => {
      if (!(await authorizeMethod(method, params, sessionIdFromParams(method, params)))) {
        throw new RemoteError("forbidden", "forbidden");
      }
      return await handler(params, context);
    };
  }

  const offered: RemoteCapabilities = { hostUi: true, "hostUi.secret": true, agentEvents: true, "settled.compact": true };
  const logger = state.agent.config?.host?.log;
  dispatcher = createDispatcher({
    transport,
    role: "server",
    capabilities: offered,
    limits,
    ...(logger ? { logger } : {}),
    requests,
    onInitialize: async (_params, negotiated): Promise<Omit<InitializeResult, "protocol" | "capabilities">> => {
      const canInspect = await authorizeMethod("inspect", {});
      if (!closed) {
        canHostUi = negotiated.hostUi === true;
        if (negotiated.hostUi && state.hostUi) {
          bindRemoteHostUiOwner(state.hostUi, (sessionId) => state.sessions.principalOf(sessionId));
          detach = bindRemoteHostUi(state.hostUi, {
            canSecret: negotiated["hostUi.secret"] === true,
            principalKey,
            operator: isOperator,
            ask: async (params) =>
              (await dispatcher.request("hostUi.request", params as unknown as JsonObject)) as unknown as HostUiResponse,
          });
          for (const open of state.sessions.valuesOf(principalKey)) void deliverPending(open);
        }
        if (negotiated.agentEvents) {
          stopAgentEvents = subscribeAgentEvents(state, principalKey, isOperator, async (event) => {
            await dispatcher.notify("agent.event", { event: event as unknown as JsonValue }).catch(() => undefined);
          });
        }
      }
      return {
        endpointId: state.endpointId,
        agent: {
          id: agent.id,
          name: agent.config.name ?? agent.id,
          tools: agent.tools as unknown as JsonObject[],
          skills: agent.skills as unknown as JsonObject[],
          ...(canInspect ? { inspection: agent.inspect() } : {}),
        },
      };
    },
  });
  void dispatcher.closed.then(() => {
    closed = true;
    detach?.();
    stopAgentEvents?.();
  });
  return dispatcher;
}
