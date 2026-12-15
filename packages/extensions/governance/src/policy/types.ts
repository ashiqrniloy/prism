import type { OwnershipScope, PersistencePage, Principal } from "@arnilo/prism";
import type { AgentIdentity } from "../identity/index.js";

/** allow / deny / modify / approval — maps onto guardrail/permission/tool-approval outcomes. */
export type PolicyDecisionOutcome = "allow" | "deny" | "modify" | "approval";

export interface PolicyTarget {
  readonly kind: string;
  readonly id: string;
}

/** Redacted actor refs projected from verified identity — never JWTs or secrets. */
export interface PolicyActorRef {
  readonly tenantId: string;
  readonly accountId?: string;
  readonly userId?: string;
  readonly principalId: string;
  readonly principalKind: string;
  readonly sponsorId?: string;
}

/**
 * Query scope for policy ledger reads: default (`"owner"` or omitted) requires `accountId` or
 * `userId` and matches exact ownership; `"tenant"` matches every record in `tenantId` for
 * tenant-wide auditor queries. Host callers own authorization for `"tenant"` queries.
 */
export type PolicyDecisionQueryScope = "owner" | "tenant";

export interface PolicyDecisionRecord extends OwnershipScope {
  readonly id: string;
  readonly policyId: string;
  readonly policyVersion: string;
  readonly outcome: PolicyDecisionOutcome;
  readonly actor: PolicyActorRef;
  /** Kernel-set principal that resolved an approval decision, when known. */
  readonly resolvedBy?: Principal;
  readonly target: PolicyTarget;
  readonly reason?: string;
  readonly evidenceRefs: readonly string[];
  readonly createdAt: string;
  readonly expiresAt?: string;
}

export interface PolicyEvaluateRequest {
  readonly identity: AgentIdentity;
  readonly action: string;
  readonly resource: PolicyTarget;
  /** Evaluator-only; never persisted on the ledger. */
  readonly context?: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
}

export interface PolicyEvaluateResult {
  readonly outcome: PolicyDecisionOutcome;
  readonly reason?: string;
  readonly evidenceRefs?: readonly string[];
  readonly expiresAt?: string;
}

export interface PolicyEvaluator {
  readonly policyId: string;
  readonly policyVersion: string;
  evaluate(request: PolicyEvaluateRequest): PolicyEvaluateResult | Promise<PolicyEvaluateResult>;
}

export interface AppendPolicyDecisionInput extends OwnershipScope {
  readonly id: string;
  readonly policyId: string;
  readonly policyVersion: string;
  readonly outcome: PolicyDecisionOutcome;
  readonly identity: AgentIdentity;
  /** Principal that resolved an approval decision, when known. */
  readonly resolvedBy?: Principal;
  readonly target: PolicyTarget;
  readonly reason?: string;
  readonly evidenceRefs?: readonly string[];
  readonly createdAt?: string;
  readonly expiresAt?: string;
  readonly signal?: AbortSignal;
}

export interface PolicyDecisionQuery extends OwnershipScope {
  readonly scope?: PolicyDecisionQueryScope;
  readonly policyId?: string;
  readonly policyVersion?: string;
  readonly outcome?: PolicyDecisionOutcome;
  readonly cursor?: string;
  readonly limit?: number;
  readonly order?: "asc" | "desc";
  readonly signal?: AbortSignal;
}

export interface PolicyDecisionStore {
  append(input: AppendPolicyDecisionInput): Promise<PolicyDecisionRecord>;
  query(query: PolicyDecisionQuery): Promise<PersistencePage<PolicyDecisionRecord>>;
}

/** Host WORM / SIEM sink — package never embeds KMS or cloud WORM SDKs. */
export interface PolicyExportSink {
  write(records: readonly PolicyDecisionRecord[]): Promise<void>;
}

export interface PolicyExportOptions extends OwnershipScope {
  readonly scope?: PolicyDecisionQueryScope;
  readonly cursor?: string;
  readonly limit?: number;
  readonly policyId?: string;
  readonly policyVersion?: string;
  readonly sink?: PolicyExportSink;
  readonly signal?: AbortSignal;
}

export interface PolicyLimits {
  readonly maxDecisionBytes?: number;
  readonly maxReasonBytes?: number;
  readonly maxEvidenceRefBytes?: number;
  readonly maxEvidenceRefs?: number;
  readonly maxExportPageSize?: number;
  readonly maxIdBytes?: number;
  readonly maxPolicyIdBytes?: number;
  readonly maxPolicyVersionBytes?: number;
  readonly maxTargetBytes?: number;
}

export interface ResolvedPolicyLimits {
  readonly maxDecisionBytes: number;
  readonly maxReasonBytes: number;
  readonly maxEvidenceRefBytes: number;
  readonly maxEvidenceRefs: number;
  readonly maxExportPageSize: number;
  readonly maxIdBytes: number;
  readonly maxPolicyIdBytes: number;
  readonly maxPolicyVersionBytes: number;
  readonly maxTargetBytes: number;
}

/** A non-fatal file-ledger condition reported to `onWarning`. Never carries record content. */
export interface PolicyLedgerWarning {
  /** `ledger_torn_tail`: an unterminated last line was moved to `<path>.torn`; `ledger_mode`: the file is readable by group or other. */
  readonly code: "ledger_torn_tail" | "ledger_mode";
  readonly message: string;
  /** Size of the moved fragment (`ledger_torn_tail`). */
  readonly bytes?: number;
}
