import type { Agent, CredentialResolver, Principal, SecretRedactor } from "@arnilo/prism";
import { createEnvRefCredentialResolver, redactSecrets } from "@arnilo/prism";

export const CHANNEL_TOKEN_LITERAL_CODE = "ERR_PRISM_CHANNEL_TOKEN_LITERAL";

export class ChannelTokenLiteralError extends Error {
  readonly code = CHANNEL_TOKEN_LITERAL_CODE;
  constructor(message = "Channel credential must be a ref (env: or keyring:), not a literal secret") {
    super(message);
    this.name = "ChannelTokenLiteralError";
  }
}

export const CHANNEL_AUTHORIZE_REQUIRED_CODE = "ERR_PRISM_CHANNEL_AUTHORIZE_REQUIRED";

/** `connectTelegram`, `connectSignal`, `connectTeams`, `connectGoogleChat` and `connectEmail` refuse to start without a host `authorize` function (plan 248 Task 1). */
export class ChannelAuthorizeRequiredError extends Error {
  readonly code = CHANNEL_AUTHORIZE_REQUIRED_CODE;
  constructor(connect: "connectTelegram" | "connectSignal" | "connectTeams" | "connectGoogleChat" | "connectEmail" | "connectTwilio") {
    super(`${connect} requires an authorize function (options.authorize); channels are closed by default`);
    this.name = "ChannelAuthorizeRequiredError";
  }
}

export const CHANNEL_SHARED_OWNERSHIP_CODE = "ERR_PRISM_CHANNEL_SHARED_OWNERSHIP";

/** `threadSessions: "shared"` needs the host to choose the shared scope (`sharedOwnership`); nothing is inferred. */
export class ChannelSharedOwnershipRequiredError extends TypeError {
  readonly code = CHANNEL_SHARED_OWNERSHIP_CODE;
  constructor() {
    super('threadSessions: "shared" requires a sharedOwnership function that chooses the thread\'s ownership scope');
    this.name = "ChannelSharedOwnershipRequiredError";
  }
}

export const CHANNEL_AUDIT_KEY_REQUIRED_CODE = "ERR_PRISM_CHANNEL_AUDIT_KEY_REQUIRED";

/** `onAdmission` needs a hash key for platform ids (`auditKey`), or the host's explicit `auditRawIds: true`. */
export class ChannelAuditKeyRequiredError extends TypeError {
  readonly code = CHANNEL_AUDIT_KEY_REQUIRED_CODE;
  constructor() {
    super("onAdmission requires auditKey (the key that hashes platform ids), or auditRawIds: true to record them as they are");
    this.name = "ChannelAuditKeyRequiredError";
  }
}

export const CHANNEL_POLICY_REQUIRED_CODE = "ERR_PRISM_CHANNEL_POLICY_REQUIRED";

/** Signal runs only on the operator's explicit acceptable-use and GPL attestation (`policy`); nothing fills it in. */
export class ChannelPolicyRequiredError extends TypeError {
  readonly code = CHANNEL_POLICY_REQUIRED_CODE;
  constructor() {
    super("Signal requires an explicit operator policy and GPL attestation");
    this.name = "ChannelPolicyRequiredError";
  }
}

/** A lazily resolved channel secret (the kit's `SecretSource` shape). `connect*` builds it from a ref. */
export type ChannelSecretSource = () => Promise<string>;

/** The package name channels give a credentials resolver. */
export const CHANNELS_PACKAGE = "@arnilo/prism-hosts/channels";

export function isChannelSecretRef(ref: unknown): ref is string {
  return typeof ref === "string" && (ref.startsWith("env:") || ref.startsWith("keyring:"));
}

export function assertChannelSecretRef(ref: unknown): asserts ref is string {
  if (!isChannelSecretRef(ref)) throw new ChannelTokenLiteralError();
}

/**
 * Resolves an `env:`/`keyring:` ref through the agent's directly assigned credentials slot, else the
 * kernel's `env:` resolver. A literal fails with {@link ChannelTokenLiteralError}; an unresolved ref fails closed.
 */
export async function resolveChannelSecretRef(
  agent: Agent | undefined,
  ref: string,
  options: { readonly resolver?: CredentialResolver; readonly principal?: Principal } = {},
): Promise<string> {
  assertChannelSecretRef(ref);
  const assigned = options.resolver ?? agent?.config?.slots?.credentials;
  const resolver: CredentialResolver = typeof assigned === "object" ? assigned : createEnvRefCredentialResolver();
  const resolved = (
    await resolver.resolve(ref, { package: CHANNELS_PACKAGE, ...(options.principal === undefined ? {} : { principal: options.principal }) })
  )?.value;
  if (!resolved || resolved.trim().length === 0) {
    throw new Error(`Failed to resolve channel credential reference: ${ref}`);
  }
  return resolved;
}

export function createChannelRedactor(secret: string | readonly string[], agentRedactor?: SecretRedactor): SecretRedactor {
  const secrets = typeof secret === "string" ? [secret] : secret;
  return {
    redact<T>(value: T): T {
      const masked = redactSecrets(value, secrets);
      return agentRedactor ? agentRedactor.redact(masked) : masked;
    },
  };
}
