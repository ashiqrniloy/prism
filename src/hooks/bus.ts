import type { AgentEvent, JsonObject, JsonValue } from "../contracts.js";
import { runAbortError } from "../provider-kit/abort-race.js";
import { errorToErrorInfo, redactSecrets } from "../redaction.js";
import type { SessionContext } from "../session-context.js";
import { errorMessage } from "../util/errors.js";
import { type DecideCombination, HOOK_CATALOG, HOOK_COMBINATION } from "./catalog.js";
import { packageEventFor, RAW_EMIT } from "./emit.js";
import { HOOK_TIMEOUT, HookError, HookRejectedError, UnknownHookError } from "./errors.js";
import { jsonEqual } from "./json.js";
import type {
  AroundHook,
  AroundHookName,
  DecideHook,
  DecideHookName,
  HeldToolCall,
  HookBus,
  HookBusOptions,
  HookContext,
  HookDecision,
  HookDispatchIdentity,
  HookKind,
  HookName,
  HookOptions,
  HookPayload,
  HookRegistrar,
  HookRegistrationInfo,
  HookRejection,
  HookResult,
  HookRunBounds,
  HookTransformResult,
  ObserveHook,
  ObserveHookName,
  TransformHook,
  TransformHookName,
} from "./types.js";

/** Bounded registration id suffix, mirroring the deterministic-turn id alphabet. */
const REGISTRATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

interface Registration {
  readonly name: HookName;
  readonly owner: string;
  readonly id: string;
  readonly priority: number;
  readonly onError: "ignore" | undefined;
  readonly timeoutMs: number | undefined;
  readonly seq: number;
  readonly handler: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isRejection(value: unknown): value is HookRejection {
  return isRecord(value) && typeof value.__prismHookRejection === "string";
}

/** The value after one transform handler: its result, the old value when it returned nothing, or a throw for a rejection. */
function transformed(result: unknown, current: unknown, owner: string, name: TransformHookName): unknown {
  if (isRejection(result)) throw new HookRejectedError(result.__prismHookRejection, owner, name);
  return result === undefined ? current : result;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { readonly then?: unknown } | null | undefined)?.then === "function";
}

function isTimeout(error: unknown): error is HookError {
  return error instanceof HookError && error.code === HOOK_TIMEOUT;
}

/** A longer `setTimeout` delay fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

/** The time limit of one call of `registration` in `run`; outside a run nothing is limited. */
function limitFor(registration: Registration, run: HookRunBounds | undefined): number | undefined {
  if (!run) return undefined;
  const limit = Math.min(registration.timeoutMs ?? Number.POSITIVE_INFINITY, run.maxHookTimeMs ?? Number.POSITIVE_INFINITY);
  return limit === Number.POSITIVE_INFINITY ? undefined : limit;
}

/** What an `around` handler's `next()` shares with its race: the paused clock, and why the race ended early. */
interface HandlerGate {
  ended?: Error;
  enterNext(): void;
  leaveNext(): void;
}

/**
 * Calls one handler and settles with its result, or rejects when `signal` aborts or the handler used up `limitMs`.
 * The handler itself is not cancelled; its late result is dropped. A handler that returns a plain value always wins.
 */
function raceHandler(
  registration: Registration,
  bounds: { readonly signal?: AbortSignal; readonly limitMs?: number; readonly unref?: boolean },
  invoke: (gate: HandlerGate) => unknown,
): unknown {
  const { signal, limitMs } = bounds;
  if (signal?.aborted) throw runAbortError(signal);
  let remaining = limitMs ?? 0;
  let since = performance.now();
  let inNext = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Set while the race is on. */
  let expire: (() => void) | undefined;
  const pause = () => {
    clearTimeout(timer);
    remaining -= performance.now() - since;
  };
  const resume = () => {
    since = performance.now();
    if (limitMs === undefined || inNext || !expire) return;
    timer = setTimeout(expire, Math.min(Math.max(0, remaining), MAX_TIMER_MS));
    if (bounds.unref) timer.unref?.();
  };
  const gate: HandlerGate = {
    enterNext() {
      pause();
      inNext = true;
    },
    leaveNext() {
      inNext = false;
      resume();
    },
  };
  const result = invoke(gate);
  if (!isThenable(result) || (signal === undefined && limitMs === undefined)) return result;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      expire = undefined;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      settle();
    };
    const cut = (error: Error) =>
      finish(() => {
        gate.ended = error;
        reject(error);
      });
    const onAbort = () => {
      if (signal) cut(runAbortError(signal));
    };
    result.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
    // The handler aborted the run before it returned its promise.
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    expire = () =>
      cut(
        new HookError(`Hook ${registration.owner}:${registration.name} timed out after ${limitMs} ms`, {
          owner: registration.owner,
          hook: registration.name,
          code: HOOK_TIMEOUT,
        }),
      );
    if (!inNext) {
      pause();
      resume();
    }
  });
}

/** `owners[i]` registered the handler that returned `values[i]`. */
function combine(name: DecideHookName, values: readonly unknown[], owners: readonly string[], payload: unknown): unknown {
  const rule: DecideCombination = HOOK_COMBINATION[name];
  switch (rule) {
    case "any-stop":
      return values.find((value) => isRecord(value) && typeof value.stop === "string");
    case "first-continue":
      // A malformed `continue` (missing or empty reason) is treated as no continuation, so a
      // broken handler ends the run cleanly instead of queueing an undeliverable steer.
      return values.find(
        (value) =>
          isRecord(value) && isRecord(value.continue) && typeof value.continue.reason === "string" && value.continue.reason.length > 0,
      );
    case "any-compact": {
      // Tri-state vote: any `true` wins, else any `false` vetoes, else everyone abstained.
      let veto = false;
      for (const value of values) {
        if (!isRecord(value)) continue;
        if (value.compact === true) return { compact: true };
        if (value.compact === false) veto = true;
      }
      return veto ? { compact: false } : undefined;
    }
    case "tool-call": {
      let ask: string | undefined;
      let hold: string | undefined;
      const heldBy = new Set<string>();
      let respond: unknown;
      let rewrite: Record<string, JsonValue> | undefined;
      for (const [index, value] of values.entries()) {
        if (!isRecord(value)) continue;
        if (typeof value.deny === "string") return { deny: value.deny };
        if (typeof value.ask === "string" && ask === undefined) ask = value.ask;
        if (typeof value.hold === "string") {
          hold ??= value.hold;
          heldBy.add(owners[index]!);
        }
        if (isRecord(value.rewrite)) {
          rewrite ??= {};
          for (const [key, next] of Object.entries(value.rewrite)) {
            // Two rewrites that set one key to different values are unauditable by load order: fail closed.
            if (Object.hasOwn(rewrite, key) && !jsonEqual(rewrite[key] as JsonValue, next as JsonValue)) {
              return { deny: `rewrite_conflict: ${key}` };
            }
            // Defined, not assigned: assigning `__proto__` would set the prototype and lose the argument.
            Object.defineProperty(rewrite, key, { value: next, enumerable: true, configurable: true, writable: true });
          }
        }
        if (isRecord(value.respond) && respond === undefined) respond = value.respond;
      }
      // A rewrite equal to this round's input changes nothing: drop it, so the round's `ask`/`respond`
      // is not hidden by the rewriter's own no-op on the already-rewritten arguments (plan 177 Task 2).
      const input = isRecord(payload) && isRecord(payload.args) ? (payload.args as JsonObject) : undefined;
      if (rewrite !== undefined && input !== undefined && jsonEqual(rewrite, input)) rewrite = undefined;
      if (rewrite !== undefined) return { rewrite };
      // New objects, never the handler's own: a handler cannot add a `heldBy` of its choice (plan 271 Task 6).
      // An `ask` next to a hold is dropped: it is asked once the call is free, so a recheck never answers it.
      if (hold !== undefined) return { hold, heldBy: [...heldBy] } satisfies HeldToolCall;
      if (ask !== undefined) return { ask };
      if (respond !== undefined) return { respond };
      return undefined;
    }
  }
}

/**
 * Kernel-internal hook bus. Registrations go through `registrar(owner)`: the owner is a property of
 * the registrar the kernel hands out, never of a registration option, so a package cannot claim
 * another owner's name (plan 146 Task 3).
 */
export function createHookBus(options: HookBusOptions = {}): HookBus {
  const secrets = options.secrets ?? [];
  const byName = new Map<HookName, Registration[]>();
  const sortedCache = new Map<HookName, readonly Registration[]>();
  let seq = 0;

  const optionError = (owner: string, name: string, message: string) =>
    new HookError(message, { owner, hook: name, code: "ERR_PRISM_HOOK_OPTION" });

  const messageOf = (error: unknown): string => redactSecrets(errorMessage(error), secrets);

  const emitError = (
    onEvent: ((event: AgentEvent) => void) | undefined,
    name: HookName,
    throwingOwner: string,
    error: unknown,
    context: HookContext,
  ): void => {
    onEvent?.({
      type: "hook.error",
      sessionId: context.sessionId,
      runId: context.runId,
      hook: name,
      owner: throwingOwner,
      error: errorToErrorInfo(error, secrets),
    });
  };

  const contextFor = (payload: unknown, identity?: HookDispatchIdentity): HookContext => {
    const source = isRecord(payload) ? payload : {};
    return {
      sessionId: typeof source.sessionId === "string" ? source.sessionId : (identity?.sessionId ?? ""),
      runId: typeof source.runId === "string" ? source.runId : (identity?.runId ?? ""),
      ...(identity?.signal === undefined ? {} : { signal: identity.signal }),
      // Replaced per registration by `viewOf`, which knows the owner; a bare context emits nothing.
      emit: () => undefined,
      reject: (reason: string): HookRejection => ({ __prismHookRejection: redactSecrets(reason, secrets) }),
    };
  };

  const sorted = (name: HookName): readonly Registration[] => {
    const cached = sortedCache.get(name);
    if (cached) return cached;
    const list = [...(byName.get(name) ?? [])].sort((a, b) => b.priority - a.priority || a.seq - b.seq);
    sortedCache.set(name, list);
    return list;
  };

  const entry = (name: string): { kind: HookKind } | undefined => (HOOK_CATALOG as Record<string, { kind: HookKind } | undefined>)[name];

  const register = (owner: string, name: HookName, handler: unknown, hookOptions: HookOptions | undefined): void => {
    const catalogEntry = entry(name);
    if (!catalogEntry) throw new UnknownHookError(name);
    if (typeof handler !== "function") throw optionError(owner, name, "hook handler must be a function");
    const priority = hookOptions?.priority;
    if (priority !== undefined && (typeof priority !== "number" || !Number.isFinite(priority))) {
      throw optionError(owner, name, "hook priority must be a finite number");
    }
    if (hookOptions?.onError !== undefined && (catalogEntry.kind !== "transform" || hookOptions.onError !== "ignore")) {
      throw optionError(owner, name, 'onError: "ignore" is only valid on transform hooks');
    }
    const suffix = hookOptions?.id;
    if (suffix !== undefined && (typeof suffix !== "string" || !REGISTRATION_ID.test(suffix))) {
      throw optionError(owner, name, "hook id must be a bounded id (1-64 chars: letters, digits, . _ : -)");
    }
    const timeoutMs = hookOptions?.timeoutMs;
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)) {
      throw optionError(owner, name, "hook timeoutMs must be a positive safe integer");
    }
    const id = `${owner}:${name}${suffix ? `#${suffix}` : ""}`;
    const list = byName.get(name) ?? [];
    // Unnamed registrations may repeat (a package can add several handlers). An explicit id is unique
    // per owner and hook; the id embeds the owner, so two owners may share a suffix.
    if (suffix !== undefined && list.some((registration) => registration.id === id)) {
      throw new HookError(`Duplicate hook registration id: ${id}`, {
        owner,
        hook: name,
        code: "ERR_PRISM_HOOK_DUPLICATE_ID",
      });
    }
    list.push({ name, owner, id, priority: priority ?? 0, onError: hookOptions?.onError, timeoutMs, seq: seq++, handler });
    byName.set(name, list);
    sortedCache.delete(name);
  };

  const registrars = new Map<string, HookRegistrar>();
  const registrar = (owner: string): HookRegistrar => {
    if (typeof owner !== "string" || owner.length === 0) {
      throw new HookError("hook owner must be a non-empty string", { owner: String(owner), hook: "", code: "ERR_PRISM_HOOK_OPTION" });
    }
    let bound = registrars.get(owner);
    if (!bound) {
      bound = { on: (name, handler, hookOptions) => register(owner, name, handler, hookOptions) };
      registrars.set(owner, bound);
    }
    return bound;
  };

  const remove = (id: string): boolean => {
    let removed = false;
    for (const [name, list] of byName) {
      const kept = list.filter((registration) => registration.id !== id);
      if (kept.length === list.length) continue;
      removed = true;
      if (kept.length === 0) byName.delete(name);
      else byName.set(name, kept);
      sortedCache.delete(name);
    }
    return removed;
  };

  /** Per-dispatch, per-owner context views. */
  type Views = Map<string, HookContext>;

  const dispatchers = (
    sessionFor: ((owner: string) => SessionContext) | undefined,
    onEvent: ((event: AgentEvent) => void) | undefined,
    runFor?: (runId: string) => HookRunBounds | undefined,
  ) => {
    /** The context of an awaited dispatch, with what bounds its handlers: the dispatch's own signal, else its run's. */
    const boundsFor = (payload: unknown, identity: HookDispatchIdentity | undefined) => {
      const bare = contextFor(payload, identity);
      const run = bare.runId === "" ? undefined : runFor?.(bare.runId);
      const signal = identity?.signal ?? run?.signal;
      const context: HookContext = signal === undefined || bare.signal === signal ? bare : { ...bare, signal };
      return { context, run, signal };
    };
    const viewsFor = (): Views => new Map();
    /** Each registration gets a context whose `emit` is a `package.event` owned by that registration. */
    const viewOf = (views: Views, base: HookContext, owner: string): HookContext => {
      let view = views.get(owner);
      if (!view) {
        view = {
          ...base,
          emit: (name, data) => onEvent?.(packageEventFor(owner, base.sessionId, base.runId, name, data)),
          ...(sessionFor ? { session: sessionFor(owner) } : {}),
        };
        Object.defineProperty(view, RAW_EMIT, { value: (event: AgentEvent) => onEvent?.(event) });
        views.set(owner, view);
      }
      return view;
    };

    const observe = <N extends ObserveHookName>(name: N, payload: HookPayload<N>): void => {
      if (!entry(name)) throw new UnknownHookError(name);
      const list = sorted(name);
      if (list.length === 0) return;
      const context = contextFor(payload);
      // No signal: an event is often about a run that already aborted, and nothing waits for an observer.
      const run = context.runId === "" ? undefined : runFor?.(context.runId);
      const views = viewsFor();
      // A `hook.error` observer's own failure is dropped on both paths: reporting it would dispatch
      // `hook.error` again, and a handler that always fails would loop forever (kernel-run K2).
      const report = name === "hook.error" ? undefined : onEvent;
      for (const registration of list) {
        try {
          const result = raceHandler(registration, { limitMs: limitFor(registration, run), unref: true }, () =>
            (registration.handler as ObserveHook<unknown>)(payload, viewOf(views, context, registration.owner)),
          );
          if (isThenable(result)) {
            result.then(undefined, (error) => emitError(report, name, registration.owner, error, context));
          }
        } catch (error) {
          emitError(report, name, registration.owner, error, context);
        }
      }
    };

    const transform = async <N extends TransformHookName>(
      name: N,
      value: HookPayload<N>,
      identity?: HookDispatchIdentity,
    ): Promise<HookTransformResult<N>> => {
      if (!entry(name)) throw new UnknownHookError(name);
      const list = sorted(name);
      if (list.length === 0) return value as HookTransformResult<N>;
      const { context, run, signal } = boundsFor(value, identity);
      const views = viewsFor();
      let current: unknown = value;
      for (const registration of list) {
        try {
          const result = await raceHandler(registration, { signal, limitMs: limitFor(registration, run) }, () =>
            (registration.handler as TransformHook<unknown, unknown>)(current, viewOf(views, context, registration.owner)),
          );
          current = transformed(result, current, registration.owner, name);
        } catch (error) {
          // Before every error policy: an abort ends the run, whatever the handler was allowed to do with a throw.
          if (signal?.aborted) throw runAbortError(signal);
          if (error instanceof HookRejectedError) throw error;
          if (registration.onError === "ignore") {
            emitError(onEvent, name, registration.owner, error, context);
            continue;
          }
          if (isTimeout(error)) throw error;
          throw new HookError(messageOf(error), { owner: registration.owner, hook: name });
        }
      }
      return current as HookTransformResult<N>;
    };

    const decide = async <N extends DecideHookName>(
      name: N,
      payload: HookPayload<N>,
      identity?: HookDispatchIdentity,
    ): Promise<HookDecision<N> | undefined> => {
      if (!entry(name)) throw new UnknownHookError(name);
      const list = sorted(name);
      if (list.length === 0) return undefined;
      const { context, run, signal } = boundsFor(payload, identity);
      const views = viewsFor();
      const values: unknown[] = [];
      const owners: string[] = [];
      for (const registration of list) {
        try {
          const result = await raceHandler(registration, { signal, limitMs: limitFor(registration, run) }, () =>
            (registration.handler as DecideHook<unknown, unknown>)(payload, viewOf(views, context, registration.owner)),
          );
          if (result !== undefined) {
            values.push(result);
            owners.push(registration.owner);
          }
        } catch (error) {
          if (signal?.aborted) throw runAbortError(signal);
          if (name === "tool.call") {
            // Fail closed with a fixed reason: the error text (hostnames, SQL, stacks) reaches observers
            // through `hook.error`, never the model, the transcript, or the ledger.
            emitError(onEvent, name, registration.owner, error, context);
            const outcome = isTimeout(error) ? "timed out" : "failed";
            return { deny: `${registration.owner}:tool.call ${outcome}` } as unknown as HookDecision<N>;
          }
          if (isTimeout(error)) throw error;
          throw new HookError(messageOf(error), { owner: registration.owner, hook: name });
        }
      }
      return combine(name, values, owners, payload) as HookDecision<N> | undefined;
    };

    const around = async <N extends AroundHookName>(
      name: N,
      payload: HookPayload<N>,
      terminal: (value: HookPayload<N>) => Promise<HookResult<N>>,
      identity?: HookDispatchIdentity,
      call?: HookContext["call"],
    ): Promise<HookResult<N>> => {
      if (!entry(name)) throw new UnknownHookError(name);
      const { context: bare, run, signal } = boundsFor(payload, identity);
      const context = call ? { ...bare, call } : bare;
      const views = viewsFor();
      const registrations = sorted(name);
      const dispatch = async (index: number, value: unknown): Promise<unknown> => {
        const registration = registrations[index];
        if (!registration) return terminal(value as HookPayload<N>);
        let calledNext = false;
        const next = async (gate: HandlerGate, nextValue: unknown): Promise<unknown> => {
          // The dispatch moved on without this handler: what it would have wrapped must not start now.
          if (gate.ended) throw gate.ended;
          if (calledNext) {
            throw new HookError(`Hook ${registration.owner}:${name} called next() more than once`, {
              owner: registration.owner,
              hook: name,
              code: "ERR_PRISM_HOOK_NEXT_REENTRY",
            });
          }
          calledNext = true;
          gate.enterNext();
          try {
            return await dispatch(index + 1, nextValue);
          } finally {
            gate.leaveNext();
          }
        };
        try {
          return await raceHandler(registration, { signal, limitMs: limitFor(registration, run) }, (gate) =>
            (registration.handler as AroundHook<unknown, unknown>)(
              value,
              (nextValue) => next(gate, nextValue),
              viewOf(views, context, registration.owner),
            ),
          );
        } catch (error) {
          if (signal?.aborted) throw runAbortError(signal);
          if (error instanceof HookError || error instanceof HookRejectedError) throw error;
          throw new HookError(messageOf(error), { owner: registration.owner, hook: name });
        }
      };
      return (await dispatch(0, payload)) as HookResult<N>;
    };

    return { observe, transform, decide, around };
  };

  const registrations = (): readonly HookRegistrationInfo[] =>
    [...byName.keys()]
      .flatMap((name) => sorted(name))
      .map((registration) => ({
        name: registration.name,
        kind: entry(registration.name)?.kind ?? "observe",
        owner: registration.owner,
        id: registration.id,
        priority: registration.priority,
      }));

  const has = (name: HookName): boolean => (byName.get(name)?.length ?? 0) > 0;

  const removeOwner = (owner: string): number => {
    let removed = 0;
    for (const [name, list] of byName) {
      const kept = list.filter((registration) => registration.owner !== owner);
      if (kept.length === list.length) continue;
      removed += list.length - kept.length;
      if (kept.length === 0) byName.delete(name);
      else byName.set(name, kept);
      sortedCache.delete(name);
    }
    return removed;
  };

  const shared = { registrar, remove, removeOwner, registrations, has };
  const unbound = {
    ...shared,
    ...dispatchers(undefined, options.onEvent),
    bound: (
      sessionFor: (owner: string) => SessionContext,
      onEvent: (event: AgentEvent) => void,
      runFor?: (runId: string) => HookRunBounds | undefined,
    ): HookBus => ({
      ...shared,
      ...dispatchers(sessionFor, onEvent, runFor),
      bound: unbound.bound,
    }),
  };
  return unbound;
}
