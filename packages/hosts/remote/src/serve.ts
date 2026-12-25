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
import { messageWithoutWire } from "@arnilo/prism/provider-kit";
import { ignore } from "@arnilo/prism/util";
import {
  createSessionRegistry,
  decisionForAnswer,
  type HostLifecycle,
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
import type { HostUiRequestParams, InitializeResult, RemoteCapabilities, RemoteClientMethod, RemoteRunSummary } from "./protocol.js";
import { type RemoteTransport, stdioTransport } from "./transport.js";

import { type Authenticate, type ConnectionCredential, type NetworkTransport, serveNetwork } from "./transports/network.js";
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

/** Decides whether an authenticated principal may make an admin call. Only `true` allows; returning `false` or throwing refuses. */
export type RemoteAuthorizeAdmin = (principal: Principal, method: "admin.runs.list" | "admin.runs.abort") => boolean | Promise<boolean>;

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
   * Turns on `admin.runs.list` and `admin.runs.abort`, which see and abort every principal's runs. Asked on each
   * admin call, after `authorize`. Without it, and on a connection without `authenticate`, they answer `method_not_found`.
   */
  readonly authorizeAdmin?: RemoteAuthorizeAdmin;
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
  readonly authorizeAdmin?: RemoteAuthorizeAdmin;
  /** Runs admitted and not yet ended, across every connection. */
  readonly runs: Set<ActiveRun>;
  /** How many of `runs` each principal key has, bounded by `limits.maxActiveRunsPerPrincipal`. */
  readonly runsByPrincipal: Map<string, number>;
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

/** One run, resume or continue from admission until its event stream ends. */
export interface ActiveRun {
  readonly sessionId: string;
  readonly principal?: Principal;
  /** ISO time of admission. */
  readonly startedAt: string;
  /** Passed to the run as `RunOptions.signal`, so it also reaches a `resumeAuthority` that runs its own session handle. */
  readonly signal: AbortSignal;
  /** From the run's first event; a run without one is not listed yet. */
  runId?: string;
  traceId?: string;
  aborting: boolean;
  abort(reason: Error): void;
  /** Releases the session hold and the principal's slot. Safe to call twice. */
  end(): void;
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
    | "hostUi"
    | "limits"
    | "endpointId"
    | "resumeAuthority"
    | "authorize"
    | "authorizeAdmin"
    | "ownershipFor"
    | "operator"
    | "allowModifiedArguments"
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
    ...(full.authorizeAdmin ? { authorizeAdmin: full.authorizeAdmin } : {}),
    runs: new Set(),
    runsByPrincipal: new Map(),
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
  // A refusal without text adds no message, and an earlier one is not the answer (as in the local `RunResult`).
  let refused = false;
  for (const event of events) {
    if (event.type === "turn.completed") refused = event.metadata.stopReason === "refusal";
    else if (event.type === "message.completed" && event.message.role === "assistant") refused = false;
  }
  const final = refused ? undefined : [...messages].reverse().find((message) => message.role === "assistant");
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

function trackRun(lifecycle: HostLifecycle | undefined, run: ActiveRun): (() => void) | undefined {
  if (!lifecycle) return undefined;
  let resolve!: () => void;
  const work = new Promise<void>((done) => {
    resolve = done;
  });
  lifecycle.track(work, () => run.abort(abortReason("host draining", "host_draining", "HostDrainingError")));
  let settled = false;
  return () => {
    if (settled) return;
    settled = true;
    resolve();
  };
}

const abortReason = (message: string, code: string, name: string): Error => Object.assign(new Error(message), { code, name });

const TERMINAL = new Set(["run.completed", "run.failed", "run.suspended"]);

/** True for the events `projectResult` reads; `forward` keeps only these, so run memory does not grow with deltas and tool events. */
export const retainedForProjection = (event: AgentEvent): boolean =>
  event.type === "message.completed" || event.type === "turn.completed" || TERMINAL.has(event.type);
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
  /** Network host lifecycle: refuses new runs while draining and tracks each run for drain. */
  readonly lifecycle?: HostLifecycle;
  /** The network credential's expiry and how `auth.refresh` renews it. Absent: it never expires and cannot be refreshed. */
  readonly credential?: ConnectionCredential;
}

/** `setTimeout`'s largest delay; a later deadline is reached in steps. */
const MAX_TIMER_MS = 2 ** 31 - 1;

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
      } catch (error) {
        ignore("the event pump ends when the agent subscription ends")(error);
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
  const { lifecycle, credential } = options;
  // `auth.refresh` replaces these, never with another principal: `principalKey` is the connection's for life.
  let principal = options.principal;
  const principalKey = principalKeyOf(principal);
  const operatorOf = (who: Principal | undefined) => (who === undefined ? true : state.operator?.(who) === true);
  let isOperator = operatorOf(principal);
  let ownership = principal ? state.ownershipFor(principal) : undefined;
  let detach: (() => void) | undefined;
  let canHostUi = false;
  let canSecret = false;
  let canAgentEvents = false;
  let closed = false;
  let expiresAt = credential?.expiresAt;
  let expired = false;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Runs this connection is delivering: an expired connection closes when the last one settles. */
  let delivered = 0;
  let onExpired!: () => void;
  const expiry = new Promise<void>((resolve) => {
    onExpired = resolve;
  });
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

  /** True from the credential's expiry on, whether or not its timer has fired yet. */
  const isExpired = (): boolean => expired || (expiresAt !== undefined && Date.now() >= expiresAt);

  // After the frames already queued (the last `run.settled`, a refused refresh's error reply) have been sent.
  const closeSoon = (reason: string) => {
    setTimeout(() => void dispatcher.close(reason).catch(ignore("closing a connection that is already gone")), 0);
  };

  /** Holds `target` and one of the principal's run slots for a run, resume or continue; refused `busy`, with `message` for the session. */
  const admitRun = (target: Session, message: string): ActiveRun => {
    if (lifecycle && !lifecycle.admit()) throw new RemoteError("busy", "Server is draining");
    const active = state.runsByPrincipal.get(principalKey) ?? 0;
    if (active >= limits.maxActiveRunsPerPrincipal)
      throw new RemoteError("busy", `maxActiveRunsPerPrincipal (${limits.maxActiveRunsPerPrincipal}) reached`);
    try {
      if (state.sessions.hold(target.id, principalKey) === undefined) throw new RemoteError("session_not_found", "session is not open");
    } catch (error) {
      if (error instanceof RegistryError) throw new RemoteError("busy", message);
      throw error;
    }
    const controller = new AbortController();
    let ended = false;
    const run: ActiveRun = {
      sessionId: target.id,
      ...(principal ? { principal } : {}),
      startedAt: new Date().toISOString(),
      signal: controller.signal,
      aborting: false,
      abort(reason) {
        run.aborting = true;
        controller.abort(reason);
        target.abort(reason);
      },
      end() {
        if (ended) return;
        ended = true;
        state.sessions.release(target.id, target);
        state.runs.delete(run);
        const left = (state.runsByPrincipal.get(principalKey) ?? 1) - 1;
        if (left > 0) state.runsByPrincipal.set(principalKey, left);
        else state.runsByPrincipal.delete(principalKey);
        delivered -= 1;
        if (expired && delivered === 0) closeSoon("credential_expired");
      },
    };
    state.runs.add(run);
    state.runsByPrincipal.set(principalKey, active + 1);
    delivered += 1;
    return run;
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
    run: ActiveRun,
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
        if (event.type === "run.started") run.traceId = event.traceId;
        if ("runId" in event && typeof event.runId === "string" && runId === "") {
          runId = event.runId;
          run.runId = runId;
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
      run.end();
    }
  };

  /** Starts `events`, resolves with the run id once the run announced itself. Events keep streaming afterwards. */
  const startRun = (target: Session, run: ActiveRun, events: AsyncIterable<AgentEvent>): Promise<JsonObject> => {
    const done = trackRun(lifecycle, run);
    return new Promise((resolve, reject) => {
      void forward(target, run, events, (runId) => resolve({ runId }), reject).then(
        () => done?.(),
        () => done?.(),
      );
    });
  };

  const resume = async (target: Session, decisions: readonly Decision[], runOptions: RunOptions): Promise<JsonObject> => {
    const run = admitRun(target, "session already has a run or resume in progress");
    try {
      const options = { ...runOptions, signal: run.signal, maxQueuedEvents: limits.maxQueuedEvents };
      const events = state.resumeAuthority
        ? state.resumeAuthority.resume(target.id, decisions, options)
        : target.resume(decisions, options);
      return await startRun(target, run, events);
    } catch (error) {
      run.end();
      throw mapOwnershipError(error);
    }
  };

  /** A `hostUi.request` to this client, `unavailable` from the credential's expiry on: an expired client decides nothing. */
  const askClient = async (params: HostUiRequestParams): Promise<unknown> => {
    const unavailable = { status: "unavailable" } as const;
    if (isExpired()) return unavailable;
    const answer = await Promise.race([
      dispatcher.request("hostUi.request", params as unknown as JsonObject),
      expiry.then(() => unavailable),
    ]);
    return isExpired() ? unavailable : answer;
  };

  async function deliverPending(target: Session): Promise<void> {
    if (isExpired() || (lifecycle && !lifecycle.admit())) return;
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
        const answer = await askClient(params);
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

  /** Subscribes this connection to host-UI requests and agent events, replacing what it had. */
  const bindChannels = () => {
    detach?.();
    detach = undefined;
    stopAgentEvents?.();
    stopAgentEvents = undefined;
    if (canHostUi && state.hostUi) {
      bindRemoteHostUiOwner(state.hostUi, (sessionId) => state.sessions.principalOf(sessionId));
      detach = bindRemoteHostUi(state.hostUi, {
        canSecret,
        principalKey,
        operator: isOperator,
        ask: async (params) => (await askClient(params)) as HostUiResponse,
      });
    }
    if (canAgentEvents) {
      stopAgentEvents = subscribeAgentEvents(state, principalKey, isOperator, async (event) => {
        if (isExpired()) return;
        await dispatcher
          .notify("agent.event", { event: event as unknown as JsonValue })
          .catch(ignore("agent events to a closed connection have no reader"));
      });
    }
  };

  const expire = () => {
    expired = true;
    detach?.();
    detach = undefined;
    stopAgentEvents?.();
    stopAgentEvents = undefined;
    onExpired();
    if (delivered === 0) closeSoon("credential_expired");
  };

  const at = (deadline: number, then: () => void) => {
    const wait = deadline - Date.now();
    expiryTimer = setTimeout(() => (wait > MAX_TIMER_MS ? at(deadline, then) : then()), Math.min(wait, MAX_TIMER_MS));
  };

  /** One timer: `reauth_required` shortly before the expiry, then the expiry itself. */
  const arm = () => {
    clearTimeout(expiryTimer);
    const deadline = expiresAt;
    if (deadline === undefined || closed) return;
    const lead = Math.min(limits.reauthNoticeMs, Math.max(0, (deadline - Date.now()) / 2));
    at(deadline - lead, () => {
      void dispatcher
        .notify("reauth_required", { expiresAt: new Date(deadline).toISOString() })
        .catch(ignore("a closed connection has nobody to re-authenticate"));
      at(deadline, expire);
    });
  };

  const rawRequests: Record<
    Exclude<RemoteClientMethod, "initialize" | "auth.refresh" | "admin.runs.list" | "admin.runs.abort">,
    RemoteHandler
  > = {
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
          await opened.close().catch(ignore("the refused open handle close failure is secondary to the registry error"));
          if (!(error instanceof RegistryError)) throw error;
          if (error.reason === "closed") throw new RemoteError("disconnected", "server is closed");
          if (error.reason === "full") throw new RemoteError("overloaded", "too many open sessions for this principal");
          throw new RemoteError("session_not_found", "session not found");
        }
        if (current !== opened) await opened.close().catch(ignore("the losing duplicate open handle close failure has no caller"));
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
      // The raw vendor blocks are for the next model request only; they would also fill the frame.
      const messages = await session(str(params, "sessionId")).messages();
      return { messages: messages.map(messageWithoutWire) as unknown as JsonValue[] };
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
      const run = admitRun(target, "session already has a run in progress");
      try {
        const events = target.continueStream({ ...runOptions, signal: run.signal, maxQueuedEvents: limits.maxQueuedEvents });
        return await startRun(target, run, events);
      } catch (error) {
        run.end();
        throw mapOwnershipError(error);
      }
    },
    async run(params) {
      const target = session(str(params, "sessionId"));
      const input = parseInput(params.input);
      const runOptions = parseRunOptions(params.options, principal, ownership, state.agentLimits);
      const run = admitRun(target, "session already has a run in progress");
      try {
        const events = target.stream(input, { ...runOptions, signal: run.signal, maxQueuedEvents: limits.maxQueuedEvents });
        return await startRun(target, run, events);
      } catch (error) {
        run.end();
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

  const optional: Partial<Record<RemoteClientMethod, RemoteHandler>> = {};

  if (credential) {
    optional["auth.refresh"] = async (params) => {
      const next = await credential.refresh(str(params, "token"));
      if (!next || next.principal.id !== principal?.id || next.principal.kind !== principal.kind) {
        closeSoon("unauthorized");
        throw new RemoteError("unauthorized", "refresh refused");
      }
      // Expired while `authenticate` ran: too late, the connection is already closing.
      if (isExpired()) throw new RemoteError("unauthorized", "credential expired");
      principal = next.principal;
      ownership = state.ownershipFor(principal);
      const operator = operatorOf(principal);
      if (operator !== isOperator) {
        isOperator = operator;
        bindChannels();
      }
      expiresAt = next.expiresAt;
      arm();
      const renewed: JsonObject = expiresAt === undefined ? {} : { expiresAt: new Date(expiresAt).toISOString() };
      return renewed;
    };
  }

  const authorizeAdmin = principal ? state.authorizeAdmin : undefined;
  if (authorizeAdmin) {
    const requireAdmin = async (method: "admin.runs.list" | "admin.runs.abort") => {
      let allowed = false;
      try {
        allowed = principal !== undefined && (await authorizeAdmin(principal, method)) === true;
      } catch {
        allowed = false;
      }
      if (!allowed) throw new RemoteError("forbidden", "forbidden");
    };
    optional["admin.runs.list"] = async (params) => {
      await requireAdmin("admin.runs.list");
      const wanted = {
        principal: params.principal === undefined ? undefined : str(params, "principal"),
        sessionId: params.sessionId === undefined ? undefined : str(params, "sessionId"),
        status: params.status,
      };
      if (wanted.status !== undefined && wanted.status !== "running" && wanted.status !== "aborting")
        throw invalid('status must be "running" or "aborting"');
      const runs: RemoteRunSummary[] = [];
      for (const run of state.runs) {
        const status = run.aborting ? "aborting" : "running";
        if (run.runId === undefined) continue;
        if (wanted.principal !== undefined && run.principal?.id !== wanted.principal) continue;
        if (wanted.sessionId !== undefined && run.sessionId !== wanted.sessionId) continue;
        if (wanted.status !== undefined && status !== wanted.status) continue;
        runs.push({
          runId: run.runId,
          sessionId: run.sessionId,
          ...(run.principal ? { principalId: run.principal.id, principalKind: run.principal.kind } : {}),
          status,
          startedAt: run.startedAt,
          ...(run.traceId !== undefined ? { traceId: run.traceId } : {}),
        });
      }
      return { runs: runs as unknown as JsonValue[] };
    };
    optional["admin.runs.abort"] = async (params) => {
      await requireAdmin("admin.runs.abort");
      const runId = str(params, "runId");
      const run = [...state.runs].find((candidate) => candidate.runId === runId);
      if (!run) throw new RemoteError("not_found", "run is not active");
      run.abort(abortReason("run aborted by an administrator", "admin_abort", "AdminAbortError"));
      return null;
    };
  }

  const requests: Record<string, RemoteHandler> = {};
  for (const [method, handler] of Object.entries({ ...rawRequests, ...optional }) as [RemoteClientMethod, RemoteHandler][]) {
    requests[method] = async (params, context) => {
      // An expired credential authorises nothing, `auth.refresh` included.
      if (isExpired()) throw new RemoteError("unauthorized", "credential expired");
      // The new bearer token is for `authenticate` only: `authorize` never sees it.
      const seen = method === "auth.refresh" ? {} : params;
      if (!(await authorizeMethod(method, seen, sessionIdFromParams(method, seen)))) {
        throw new RemoteError("forbidden", "forbidden");
      }
      return await handler(params, context);
    };
  }

  const offered: RemoteCapabilities = {
    hostUi: true,
    "hostUi.secret": true,
    agentEvents: true,
    "settled.compact": true,
    ...(credential ? { "auth.refresh": true } : {}),
    ...(authorizeAdmin ? { admin: true } : {}),
  };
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
      if (!closed && !isExpired()) {
        canHostUi = negotiated.hostUi === true;
        canSecret = negotiated["hostUi.secret"] === true;
        canAgentEvents = negotiated.agentEvents === true;
        bindChannels();
        if (detach) for (const open of state.sessions.valuesOf(principalKey)) void deliverPending(open);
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
    clearTimeout(expiryTimer);
    detach?.();
    stopAgentEvents?.();
  });
  arm();
  return dispatcher;
}
