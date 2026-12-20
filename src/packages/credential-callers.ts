import type { CredentialContext, ModelProvider, ProviderEvent, ProviderRequest, Secret } from "../contracts.js";
import { CredentialRefNotWritableError, CredentialStoreUnavailableError } from "../credentials/errors.js";
import type { SlotAssignments, SlotName, SlotRegistry } from "../slots/index.js";
import type { CredentialCaller } from "./api.js";
import type { CallerIdentity } from "./loader-types.js";

/** Private: where a kernel-built provider request carries its caller token. Never exported. */
const REQUEST_CALLER = Symbol("prism.request.caller");

export interface CredentialAccessContext {
  readonly slots: SlotRegistry;
  readonly slotAssignments?: SlotAssignments;
  /** Values resolved or written. The loader shares this array with the bus, so its errors redact them too. */
  readonly secrets: string[];
}

/**
 * The credentials slot as packages reach it, and the caller tokens that carry a session and principal into a
 * resolve: a tool context bound with `markCredentialCaller`, or a provider request `generateFor` stamped.
 */
export function createCredentialAccess(ctx: CredentialAccessContext) {
  const { secrets } = ctx;
  const credentialCallers = new WeakMap<object, CallerIdentity>();

  /** The credentials slot, resolved on use. */
  const resolver = () => {
    const assigned = (ctx.slotAssignments ?? {}) as Partial<Record<SlotName, unknown>>;
    return ctx.slots.resolve("credentials", assigned.credentials as never);
  };

  const markCredentialCaller = (key: object, caller: CallerIdentity): (() => void) => {
    const { sessionId, principal, signal } = caller;
    credentialCallers.set(key, {
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(principal !== undefined ? { principal } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
    return () => void credentialCallers.delete(key);
  };

  // Providers keep their private token across request spreads. Tool contexts are keyed by identity.
  const generateFor = (provider: ModelProvider, request: ProviderRequest, caller: CallerIdentity): AsyncIterable<ProviderEvent> => {
    if (!caller.sessionId && !caller.principal) return provider.generate(request);
    return (async function* () {
      const token = Object.freeze({});
      const revoke = markCredentialCaller(token, caller);
      try {
        yield* provider.generate(Object.assign({ ...request }, { [REQUEST_CALLER]: token }));
      } finally {
        revoke();
      }
    })();
  };

  const callerContext = (caller?: CredentialCaller, owner?: string): CredentialContext => {
    const toolContext = caller && credentialCallers.get(caller);
    const token = !toolContext && caller ? (caller as { [REQUEST_CALLER]?: object })[REQUEST_CALLER] : undefined;
    const context = toolContext?.signal?.aborted ? undefined : (toolContext ?? (token && credentialCallers.get(token)));
    return { ...(owner !== undefined ? { package: owner } : {}), ...context };
  };

  /** A value the slot returns is redacted from everything this agent raises from then on. */
  const resolve = async (ref: string, context: CredentialContext = {}): Promise<Secret | undefined> => {
    const secret = await resolver().resolve(ref, context);
    if (secret?.value && !secrets.includes(secret.value)) secrets.push(secret.value);
    return secret;
  };

  /**
   * The credentials slot's write path (`credentials:write`). The `env:` refusal comes first, so it is the
   * same answer whatever the slot declares; the slot then enforces its own writable scheme. A written
   * value joins `secrets` exactly as a resolved one does.
   */
  const write = async (
    owner: string,
    op: "store" | "delete",
    ref: string,
    secret: Secret | undefined,
    caller: CredentialCaller | undefined,
  ): Promise<void> => {
    if (ref.startsWith("env:")) throw new CredentialRefNotWritableError(ref);
    const slot = resolver();
    if (op === "store") {
      if (!slot.store) throw new CredentialStoreUnavailableError(ref);
      await slot.store(ref, secret as Secret, callerContext(caller, owner));
      if (secret?.value && !secrets.includes(secret.value)) secrets.push(secret.value);
      return;
    }
    if (!slot.delete) throw new CredentialStoreUnavailableError(ref);
    await slot.delete(ref, callerContext(caller, owner));
  };

  return { resolver, markCredentialCaller, generateFor, callerContext, resolve, write };
}

export type CredentialAccess = ReturnType<typeof createCredentialAccess>;
