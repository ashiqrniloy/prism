import type { OwnershipScope, PersistencePage, Principal } from "@arnilo/prism";
import type { AgentIdentity } from "../identity/index.js";
import type { ApprovalRequirement } from "./approvals.js";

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
  /** The principal that passed its authority on to this one (`AgentIdentity.delegatedFrom`). Approval records only. */
  readonly delegatedFromId?: string;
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
  /** `false`: a shadow decision that changed no call. Absent means the decision was enforced. */
  readonly enforced?: boolean;
  /**
   * Place in the tenant's hash chain, from 1. The store sets this and the two digests at append; they are
   * absent on a record written before the ledger was chained, and from a store that does not chain.
   */
  readonly sequence?: number;
  /** `digest` of the tenant's previous record; 64 zeros for the first one. */
  readonly previousDigest?: string;
  /** SHA-256 of the canonical JSON of this record without `digest`. */
  readonly digest?: string;
}

/** A record with its place in the tenant's chain, as `chainRecord` and the built-in stores return it. */
export interface ChainedPolicyDecisionRecord extends PolicyDecisionRecord {
  readonly sequence: number;
  readonly previousDigest: string;
  readonly digest: string;
}

/**
 * Where a tenant's chain ends: the last record's `sequence` and `digest`. `sequence` is 0 while there is no
 * chained record; `digest` then covers the unchained records so far.
 */
export interface PolicyLedgerTail {
  readonly sequence: number;
  readonly digest: string;
}

/**
 * `digest`: the record was changed. `previous`: it does not follow the record before it. `gap`: records are
 * missing before it. `order`: it is in the wrong place, repeated, or an unchained record after a chained one.
 */
export type PolicyLedgerBreakRule = "digest" | "previous" | "gap" | "order";

export interface PolicyLedgerBreak {
  /** The sequence the check expected at this place. */
  readonly sequence: number;
  readonly rule: PolicyLedgerBreakRule;
}

export interface PolicyLedgerVerification {
  readonly ok: boolean;
  /** Records that passed, unchained ones included: all of them, or those before the first break. */
  readonly checked: number;
  /** How many of the checked records come before the first chained one and have no chain fields. */
  readonly unchained: number;
  /** The end of the checked part. Pass it as `from` to check the records that follow. */
  readonly tail: PolicyLedgerTail;
  readonly firstBreak?: PolicyLedgerBreak;
}

export interface PolicyEvaluateRequest {
  readonly identity: AgentIdentity;
  readonly action: string;
  readonly resource: PolicyTarget;
  /** Evaluator-only; never persisted on the ledger. */
  readonly context?: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
}

/** Who must approve a call, beyond the one host answer a plain `approval` outcome asks for. */
export interface PolicyApproval {
  /** Roles and how many distinct people must approve in each. */
  readonly requirements: readonly ApprovalRequirement[];
  /** Default `true`: the requester, its user, and its sponsor cannot approve. */
  readonly separateFromRequester?: boolean;
  /** How long a request stays open, in ms. Default 24 hours. */
  readonly expiresInMs?: number;
  /** Longest delegation chain an approver may act through. Default `0`, no delegation. */
  readonly delegationMaxDepth?: number;
}

export interface PolicyEvaluateResult {
  readonly outcome: PolicyDecisionOutcome;
  readonly reason?: string;
  readonly evidenceRefs?: readonly string[];
  readonly expiresAt?: string;
  /** With outcome `approval`: the quorum the call needs. One host answer is not enough when it is set. */
  readonly approval?: PolicyApproval;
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
  /** `false` marks a shadow decision; see `PolicyDecisionRecord.enforced`. */
  readonly enforced?: boolean;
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
  /**
   * `"createdAt"` (default) sorts by `createdAt`, then `id`. `"append"` is the order of the hash chain; it
   * needs `scope: "tenant"`, and `cursor` is then a place in that order.
   */
  readonly orderBy?: "createdAt" | "append";
  readonly signal?: AbortSignal;
}

export interface PolicyDecisionStore {
  append(input: AppendPolicyDecisionInput): Promise<PolicyDecisionRecord>;
  query(query: PolicyDecisionQuery): Promise<PersistencePage<PolicyDecisionRecord>>;
}

/** A store that chains every record it appends. */
export interface ChainedPolicyDecisionStore extends PolicyDecisionStore {
  append(input: AppendPolicyDecisionInput): Promise<ChainedPolicyDecisionRecord>;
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
  /**
   * `ledger_torn_tail`: an unterminated last line was moved to `<path>.torn`; `ledger_mode`: the file is
   * readable by group or other; `ledger_unchained`: the file starts with records that are not chained.
   */
  readonly code: "ledger_torn_tail" | "ledger_mode" | "ledger_unchained";
  readonly message: string;
  /** Size of the moved fragment (`ledger_torn_tail`). */
  readonly bytes?: number;
  /** How many records are not chained (`ledger_unchained`). */
  readonly records?: number;
}
