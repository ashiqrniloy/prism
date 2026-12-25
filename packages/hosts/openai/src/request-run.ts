import {
  type Agent,
  isSessionNotFound,
  type JsonObject,
  type OwnershipScope,
  type Principal,
  type RunOptions,
  type SecretRedactor,
  type Session,
  type StructuredOutputOptions,
  type SubscribeOptions,
} from "@arnilo/prism";
import type { HostLifecycle } from "@arnilo/prism-hosts/kit";
import { RequestError } from "./errors.js";
import type { ResolvedOpenAILimits } from "./limits.js";
import type { ServedModel } from "./models.js";

export interface Caller {
  readonly principal: Principal;
  readonly ownership: OwnershipScope;
}

/** What a request sets on its run, whichever endpoint it came in through. */
export interface RunRequest {
  readonly model: ServedModel;
  readonly maxOutputTokens?: number;
  /** Set only when the host allows sampling parameters. */
  readonly sampling?: JsonObject;
  readonly structuredOutput?: StructuredOutputOptions;
}

/** Where a request's session comes from and what becomes of it when the request ends. */
export interface SessionSource {
  open(): Promise<Session>;
  /** Called once, after the run settled. */
  end(session: Session): Promise<void>;
}

/** Why the host ended a request before its run did. */
type StopReason = "client" | "timeout" | "draining" | "closed";

const STOP_CODES: Readonly<Record<StopReason, string>> = {
  client: "client_disconnected",
  timeout: "request_timeout",
  draining: "host_draining",
  closed: "host_closed",
};

/** One admitted request: its slot, its abort signal, and the session it opened. */
export interface RequestRun {
  readonly caller: Caller;
  readonly signal: AbortSignal;
  /** Opens the request's session: one of its own, deleted at the end, unless `source` says otherwise. Called at most once. */
  open(source?: SessionSource): Promise<Session>;
  stop(reason: StopReason): void;
  /** What a stopped request answers; `undefined` while nothing stopped it. */
  stopped(): RequestError | undefined;
  /** Aborts what is left, ends the session as its source says, then frees the slot. Idempotent. */
  finish(): Promise<void>;
}

export interface RequestRunsOptions {
  readonly agent: Agent;
  readonly limits: ResolvedOpenAILimits;
  readonly keepSessions: boolean;
  readonly lifecycle?: HostLifecycle;
}

/** The requests that hold a run slot. Every one of them ends in `finish()`, whatever the client does. */
export class RequestRuns {
  readonly #options: RequestRunsOptions;
  readonly #active = new Map<RequestRun, Promise<void>>();
  #closed = false;

  constructor(options: RequestRunsOptions) {
    this.#options = options;
  }

  get closed(): boolean {
    return this.#closed;
  }

  start(request: Request, caller: Caller): RequestRun {
    const { limits, lifecycle } = this.#options;
    if (this.#closed) throw closedError();
    if (lifecycle && !lifecycle.admit()) {
      throw new RequestError(503, STOP_CODES.draining, "The endpoint is shutting down", { headers: { "retry-after": "5" } });
    }
    if (this.#active.size >= limits.maxConcurrentRuns) {
      throw new RequestError(429, "overloaded", "Too many requests are running", { headers: { "retry-after": "1" } });
    }
    const controller = new AbortController();
    let reason: StopReason | undefined;
    let source: SessionSource | undefined;
    let session: Session | undefined;
    let finishing: Promise<void> | undefined;
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const stop = (next: StopReason) => {
      if (reason !== undefined || finishing) return;
      reason = next;
      controller.abort(Object.assign(new Error(STOP_CODES[next].replaceAll("_", " ")), { code: STOP_CODES[next] }));
    };
    const onClientGone = () => stop("client");
    const timer = setTimeout(() => stop("timeout"), limits.runTimeoutMs);
    const run: RequestRun = {
      caller,
      signal: controller.signal,
      open: async (from = this.#ephemeral(caller)) => {
        source = from;
        session = await from.open();
        return session;
      },
      stop,
      stopped: () => (reason === undefined ? undefined : stopError(reason)),
      finish: () => {
        finishing ??= (async () => {
          clearTimeout(timer);
          request.signal.removeEventListener("abort", onClientGone);
          controller.abort();
          try {
            if (session) await source?.end(session);
          } finally {
            this.#active.delete(run);
            settle();
          }
        })();
        return finishing;
      },
    };
    this.#active.set(run, done);
    lifecycle?.track(done, () => stop("draining"));
    if (request.signal.aborted) onClientGone();
    else request.signal.addEventListener("abort", onClientGone, { once: true });
    return run;
  }

  /** Drains through the lifecycle when there is one, then stops every request and waits for its cleanup. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.#options.lifecycle?.drain();
    for (const run of this.#active.keys()) run.stop("closed");
    await Promise.all(this.#active.values());
  }

  #ephemeral(caller: Caller): SessionSource {
    const { agent, keepSessions } = this.#options;
    return {
      // No id: the kernel generates one, so the open reads nothing from the store.
      open: () => agent.session({ ownership: caller.ownership }),
      end: (session) =>
        logFailure(agent, session.id, async () => {
          await session.close();
          if (!keepSessions) await agent.sessions.delete(session.id);
        }),
    };
  }
}

/** Runs a cleanup whose failure goes to the host's log only: no answer depends on it. */
export async function logFailure(agent: Agent, sessionId: string, cleanup: () => Promise<void>): Promise<void> {
  try {
    await cleanup();
  } catch (error) {
    // A run refused before its first entry left nothing to delete.
    if (isSessionNotFound(error)) return;
    agent.config?.host?.log?.error("openai endpoint: session cleanup failed", {
      sessionId,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

export function runOptions(run: RequestRun, request: RunRequest, redactor: SecretRedactor | undefined): RunOptions & SubscribeOptions {
  const { model, maxOutputTokens, sampling, structuredOutput } = request;
  return {
    principal: run.caller.principal,
    signal: run.signal,
    // Nobody can answer a question while the request runs, so an approval suspends the run.
    interactive: false,
    overflow: "coalesce",
    ...(redactor ? { redactor } : {}),
    ...(model.ref !== undefined ? { model: model.ref } : {}),
    ...(maxOutputTokens !== undefined ? { limits: { maxOutputTokens } } : {}),
    ...(sampling || structuredOutput
      ? { providerOptions: { ...(sampling ? { extra: sampling } : {}), ...(structuredOutput ? { structuredOutput } : {}) } }
      : {}),
  };
}

/**
 * What ends a stream early. A client that left ends it at once. A run the host stopped still has its error to send, so
 * the stream then ends by itself, or after `graceMs` when the client does not read it.
 */
export function streamSignal(run: RequestRun, graceMs: number): AbortSignal {
  const ended = new AbortController();
  const onStop = () => {
    const stopped = run.stopped();
    if (stopped?.code === STOP_CODES.client) ended.abort();
    else if (stopped) setTimeout(() => ended.abort(), graceMs).unref();
  };
  if (run.signal.aborted) onStop();
  else run.signal.addEventListener("abort", onStop, { once: true });
  return ended.signal;
}

export function closedError(): RequestError {
  return new RequestError(503, STOP_CODES.closed, "The endpoint is closed");
}

function stopError(reason: StopReason): RequestError {
  const code = STOP_CODES[reason];
  if (reason === "timeout") return new RequestError(504, code, "The request took too long", { noRetry: true });
  if (reason === "client") return new RequestError(499, code, "The client closed the request", { noRetry: true });
  return new RequestError(503, code, "The endpoint is shutting down", { noRetry: true });
}
