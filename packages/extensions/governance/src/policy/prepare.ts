import type { OwnershipScope, Principal } from "@arnilo/prism";
import { type AgentIdentity, assertIdentityActive, assertIdentityMatchesOwnership, ownershipFromIdentity } from "../identity/index.js";
import { PolicyError } from "./errors.js";
import { boundedText, DEFAULT_POLICY_LIMITS, resolvePolicyLimits, utf8Bytes } from "./limits.js";
import type {
  AppendPolicyDecisionInput,
  PolicyActorRef,
  PolicyDecisionOutcome,
  PolicyDecisionQueryScope,
  PolicyDecisionRecord,
  PolicyLimits,
  PolicyTarget,
  ResolvedPolicyLimits,
} from "./types.js";

const OUTCOMES = new Set<PolicyDecisionOutcome>(["allow", "deny", "modify", "approval"]);
const FORBIDDEN_APPEND_KEYS = new Set([
  "payload",
  "prompt",
  "prompts",
  "messages",
  "toolArguments",
  "arguments",
  "body",
  "content",
  "raw",
  "secret",
  "token",
  "jwt",
  "credential",
  "credentials",
]);

export interface PreparePolicyDecisionOptions {
  readonly limits?: PolicyLimits;
  /** When set, appends with a different policyVersion fail closed. */
  readonly requirePolicyVersion?: string;
  readonly now?: number;
}

const PREPARE_TEXT_CODES = { empty: "ERR_PRISM_POLICY_VALIDATION", size: "ERR_PRISM_POLICY_BOUNDS" } as const;

function requireNonEmpty(value: string | undefined, label: string, maxBytes: number): string {
  return boundedText(value, label, maxBytes, PREPARE_TEXT_CODES);
}

export interface RequireOwnershipOptions {
  /** `"tenant"` permits `{ tenantId }` alone; `"owner"` (default) requires `accountId` or `userId`. */
  readonly scope?: PolicyDecisionQueryScope;
}

function requireOwnership(input: OwnershipScope, options: RequireOwnershipOptions = {}): OwnershipScope {
  if (!input.tenantId?.trim()) throw new PolicyError("tenantId required", "ERR_PRISM_POLICY_OWNERSHIP");
  const scope = options.scope ?? "owner";
  if (scope !== "owner" && scope !== "tenant") {
    throw new PolicyError('scope must be "owner" or "tenant"', "ERR_PRISM_POLICY_OWNERSHIP");
  }
  if (input.accountId !== undefined && !input.accountId.trim()) {
    throw new PolicyError("accountId must be non-empty", "ERR_PRISM_POLICY_OWNERSHIP");
  }
  if (input.userId !== undefined && !input.userId.trim()) {
    throw new PolicyError("userId must be non-empty", "ERR_PRISM_POLICY_OWNERSHIP");
  }
  if (scope !== "tenant" && !input.accountId?.trim() && !input.userId?.trim()) {
    throw new PolicyError("accountId or userId required", "ERR_PRISM_POLICY_OWNERSHIP");
  }
  return {
    tenantId: input.tenantId,
    ...(input.accountId !== undefined ? { accountId: input.accountId } : {}),
    ...(input.userId !== undefined ? { userId: input.userId } : {}),
  };
}

function sameOwnership(a: OwnershipScope, b: OwnershipScope): boolean {
  return a.tenantId === b.tenantId && a.accountId === b.accountId && a.userId === b.userId;
}

function actorFromIdentity(identity: AgentIdentity): PolicyActorRef {
  return Object.freeze({
    tenantId: identity.tenantId,
    ...(identity.accountId !== undefined ? { accountId: identity.accountId } : {}),
    ...(identity.userId !== undefined ? { userId: identity.userId } : {}),
    principalId: identity.principal.id,
    principalKind: identity.principal.kind,
    ...(identity.sponsor ? { sponsorId: identity.sponsor.id } : {}),
  });
}

function normalizeResolvedBy(principal: Principal | undefined): Principal | undefined {
  if (principal === undefined) return undefined;
  if (typeof principal !== "object" || principal === null) {
    throw new PolicyError("resolvedBy must be a Principal", "ERR_PRISM_POLICY_VALIDATION");
  }
  const kind = requireNonEmpty(principal.kind, "resolvedBy.kind", 64);
  const id = requireNonEmpty(principal.id, "resolvedBy.id", 256);
  let displayName: string | undefined;
  if (principal.displayName !== undefined) {
    if (typeof principal.displayName !== "string") {
      throw new PolicyError("resolvedBy.displayName must be a string", "ERR_PRISM_POLICY_VALIDATION");
    }
    if (utf8Bytes(principal.displayName) > 256) {
      throw new PolicyError("resolvedBy.displayName exceeds 256 bytes", "ERR_PRISM_POLICY_BOUNDS");
    }
    displayName = principal.displayName;
  }
  return Object.freeze({
    kind,
    id,
    ...(displayName !== undefined ? { displayName } : {}),
  });
}

function normalizeTarget(target: PolicyTarget, maxBytes: number): PolicyTarget {
  const kind = requireNonEmpty(target?.kind, "target.kind", maxBytes);
  const id = requireNonEmpty(target?.id, "target.id", maxBytes);
  if (utf8Bytes({ kind, id }) > maxBytes) throw new PolicyError("target exceeds byte cap", "ERR_PRISM_POLICY_BOUNDS");
  return Object.freeze({ kind, id });
}

function normalizeEvidenceRefs(refs: readonly string[] | undefined, limits: ResolvedPolicyLimits): readonly string[] {
  if (!refs?.length) return Object.freeze([]);
  if (refs.length > limits.maxEvidenceRefs) {
    throw new PolicyError(`evidenceRefs exceeds ${limits.maxEvidenceRefs}`, "ERR_PRISM_POLICY_BOUNDS");
  }
  return Object.freeze(
    refs.map((ref, i) => {
      if (typeof ref !== "string" || !ref.trim()) throw new PolicyError(`evidenceRefs[${i}] required`, "ERR_PRISM_POLICY_VALIDATION");
      if (utf8Bytes(ref) > limits.maxEvidenceRefBytes) {
        throw new PolicyError(`evidenceRefs[${i}] exceeds ${limits.maxEvidenceRefBytes} bytes`, "ERR_PRISM_POLICY_BOUNDS");
      }
      return ref;
    }),
  );
}

/** Reject unrestricted payload keys on append input (ledger stores refs only). */
export function assertNoUnrestrictedPayload(input: object): void {
  for (const key of Object.keys(input)) {
    if (FORBIDDEN_APPEND_KEYS.has(key)) {
      throw new PolicyError(`unrestricted payload field rejected: ${key}`, "ERR_PRISM_POLICY_PAYLOAD");
    }
  }
}

/** Validate, ownership-check, bound, and freeze one policy decision record. */
export function preparePolicyDecision(input: AppendPolicyDecisionInput, options: PreparePolicyDecisionOptions = {}): PolicyDecisionRecord {
  input.signal?.throwIfAborted();
  assertNoUnrestrictedPayload(input);
  const limits = resolvePolicyLimits(options.limits);
  assertIdentityActive(input.identity, { now: options.now });
  const fromIdentity = ownershipFromIdentity(input.identity);
  // Writes already carry a validated `AgentIdentity` (with tenantId + principal), so tenant-only
  // sessions may record decisions; query-time widening stays gated by `scope: "tenant"`.
  const ownership = requireOwnership(
    {
      tenantId: input.tenantId ?? fromIdentity.tenantId,
      accountId: input.accountId ?? fromIdentity.accountId,
      userId: input.userId ?? fromIdentity.userId,
    },
    { scope: "tenant" },
  );
  assertIdentityMatchesOwnership(input.identity, ownership);
  if (options.requirePolicyVersion !== undefined && input.policyVersion !== options.requirePolicyVersion) {
    throw new PolicyError("policy version mismatch", "ERR_PRISM_POLICY_VERSION");
  }
  if (!OUTCOMES.has(input.outcome)) {
    throw new PolicyError("outcome must be allow|deny|modify|approval", "ERR_PRISM_POLICY_VALIDATION");
  }
  const id = requireNonEmpty(input.id, "id", limits.maxIdBytes);
  const policyId = requireNonEmpty(input.policyId, "policyId", limits.maxPolicyIdBytes);
  const policyVersion = requireNonEmpty(input.policyVersion, "policyVersion", limits.maxPolicyVersionBytes);
  const reason = input.reason === undefined ? undefined : requireNonEmpty(input.reason, "reason", limits.maxReasonBytes);
  const evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs, limits);
  const target = normalizeTarget(input.target, limits.maxTargetBytes);
  const resolvedBy = normalizeResolvedBy(input.resolvedBy);
  const createdAt = input.createdAt ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(createdAt))) throw new PolicyError("createdAt must be ISO timestamp", "ERR_PRISM_POLICY_VALIDATION");
  if (input.expiresAt !== undefined && !Number.isFinite(Date.parse(input.expiresAt))) {
    throw new PolicyError("expiresAt must be ISO timestamp", "ERR_PRISM_POLICY_VALIDATION");
  }
  const record: PolicyDecisionRecord = Object.freeze({
    id,
    policyId,
    policyVersion,
    outcome: input.outcome,
    actor: actorFromIdentity(input.identity),
    ...(resolvedBy !== undefined ? { resolvedBy } : {}),
    target,
    ...(reason !== undefined ? { reason } : {}),
    evidenceRefs,
    createdAt,
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    ...(input.enforced === false ? { enforced: false } : {}),
    ...ownership,
  });
  if (utf8Bytes(record) > limits.maxDecisionBytes) {
    throw new PolicyError(`decision exceeds ${limits.maxDecisionBytes} bytes`, "ERR_PRISM_POLICY_BOUNDS");
  }
  return record;
}

export function ownershipMatches(query: OwnershipScope & { readonly scope?: PolicyDecisionQueryScope }, record: OwnershipScope): boolean {
  const ownership = requireOwnership(query, { scope: query.scope });
  if (query.scope === "tenant") {
    if (record.tenantId !== ownership.tenantId) return false;
    if (ownership.accountId !== undefined && record.accountId !== ownership.accountId) return false;
    if (ownership.userId !== undefined && record.userId !== ownership.userId) return false;
    return true;
  }
  return sameOwnership(ownership, record);
}

export { DEFAULT_POLICY_LIMITS, requireOwnership, sameOwnership };
