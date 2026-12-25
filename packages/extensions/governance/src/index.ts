/**
 * `@arnilo/prism-extensions/governance` — the policy engine, OPA adapter, approvals, and audit ledger, as one
 * package over `tool.call` (and opt-in `run.input` / `model.request`).
 *
 * Deny by default (roadmap §2.9). An unreachable OPA endpoint, a timeout, a malformed decision, or a
 * required audit append failure is a deny — never an allow. A handler that throws is a deny. The one
 * exception is `mode: "observe"`, which records decisions and enforces none.
 *
 * ```ts
 * import governance from "@arnilo/prism-extensions/governance";
 *
 * packages: [
 *   mockProvider(),
 *   codingTools({ root }),
 *   governance({ default: "deny", rules: [{ tools: ["read_file"], outcome: "allow" }], audit: { store: "memory" } }),
 * ];
 * ```
 *
 * The moved `./policy` modules stay available as library exports (evaluator, OPA adapter, ledger,
 * approvals, audit export) alongside the package surface.
 */

import { randomUUID } from "node:crypto";
import {
  definePackage,
  type EventOrigin,
  type HookContext,
  type JsonObject,
  type OwnershipScope,
  type PackageAPI,
  PackageLoadError,
  type Principal,
  type ProviderRequest,
  type ToolCallDecision,
} from "@arnilo/prism";
import manifest from "../../package.json" with { type: "json" };

import {
  APPROVAL_AUTHORITY_SERVICE,
  APPROVALS_SERVICE,
  argumentsRef,
  createQuorumApprovals,
  type QuorumApprovals,
} from "./approvals-service.js";
import { createAudit, DEFAULT_LEDGER_SERVICE, type GovernanceAudit, type GovernanceAuditService } from "./audit.js";
import { createMemoryGovernanceBudgetStore, type GovernanceBudgetStore } from "./budget-store.js";
import { GOVERNANCE_BUDGETS_SERVICE, installBudgets } from "./budgets.js";
import { invalidRuleCondition } from "./conditions.js";
import {
  type GovernanceCedarConfig,
  type GovernanceConfig,
  type GovernanceSecretRef,
  governanceConfigSchema,
  invalidBudget,
  invalidInputPointer,
  invalidOpaSsrfEntry,
  invalidRuleApproval,
  invalidRuleField,
} from "./config.js";
import {
  type ApplyFieldPolicyOptions,
  type AuditFieldRedactorLike,
  type AuditFieldRedactorOptions,
  applyFieldPolicy,
  createAuditFieldRedactor,
  type FieldPolicy,
} from "./field-policy.js";
import {
  createRuleEvaluator,
  INLINE_POLICY,
  identityFromActor,
  sessionIdentity,
  shadowDecision,
  toolCallDecision,
  toolCallRef,
  toolCallRequest,
} from "./hooks.js";
import { type AgentIdentity, type IdentityVerifier } from "./identity/index.js";
import { createGovernanceIdentity, type GovernanceIdentityRuntime, identityServiceName } from "./identity-hooks.js";
import { loadCedarPolicies, parseCedarJson, readCedarFile } from "./policy/cedar.js";
import {
  type ApprovalAuthority,
  createAuditExporter,
  createOpaPolicyEvaluator,
  DEFAULT_POLICY_LIMITS,
  evaluateAndAppend,
  exportPolicyDecisions,
  type PolicyActorRef,
  type PolicyDecisionRecord,
  type PolicyDecisionStore,
  PolicyError,
  type PolicyEvaluateRequest,
  type PolicyEvaluateResult,
  type PolicyEvaluator,
  policyDecisionAuditSource,
} from "./policy/index.js";
import { unmetRequirement } from "./require.js";

export type {
  GovernanceApprovalDecideInput,
  GovernanceApprovalRevokeInput,
  GovernanceApprovalsService,
  GovernanceApproverInput,
} from "./approvals-service.js";
export type { CreateAuditOptions, GovernanceAudit, GovernanceAuditExporterOptions, GovernanceAuditService } from "./audit.js";
export { createAudit, DEFAULT_LEDGER_SERVICE } from "./audit.js";
export type { GovernanceBudgetCounters, GovernanceBudgetDelta, GovernanceBudgetStore, GovernanceBudgetWindow } from "./budget-store.js";
export { createMemoryGovernanceBudgetStore } from "./budget-store.js";
export type { GovernanceBudgetStoreFactory } from "./budget-store-conformance.js";
export { governanceBudgetStoreConformance } from "./budget-store-conformance.js";
export type { GovernanceBudgetProblem } from "./budgets.js";
export { GOVERNANCE_BUDGET_CODE, GOVERNANCE_BUDGETS_SERVICE, GovernanceBudgetError } from "./budgets.js";
// Plan 159 Task 7: the moved governance-adjacent modules stay available as library exports. Field
// evidence and claim grounding are wired by the host through `tool.call` / `model.response` (their
// evidence source and tool-results supplier are host functions, which JSON config cannot carry);
// `readiness` is the `inspectHostComposition` / `assertHostCompositionReadiness` report.
export * from "./claim-grounding.js";
export type {
  GovernanceArgCondition,
  GovernanceAuditConfig,
  GovernanceAuditExportConfig,
  GovernanceBudget,
  GovernanceBudgetPeriod,
  GovernanceCedarConfig,
  GovernanceConfig,
  GovernanceDefault,
  GovernanceHooksConfig,
  GovernanceIdentityConfig,
  GovernanceMode,
  GovernanceOpaConfig,
  GovernanceOpaSsrfConfig,
  GovernanceOutcome,
  GovernanceRule,
  GovernanceRuleKind,
  GovernanceSecretRef,
} from "./config.js";
export { governanceConfigSchema } from "./config.js";
export * from "./field-evidence.js";
export * from "./field-policy.js";
export type { GovernanceCallContext } from "./hooks.js";
export { createRuleEvaluator, requiredScopes, sessionIdentity, toolCallDecision, toolCallRequest } from "./hooks.js";
// Plan 159 Task 8: the moved kernel identity module. `Principal` stays a kernel type (re-exported here
// for callers that already depend on this package for identity work).
export * from "./identity/index.js";
export type { GovernanceGateDenial, GovernanceIdentityService } from "./identity-hooks.js";
export {
  createGovernanceIdentity,
  DEFAULT_IDENTITY_SERVICE,
  identityDenialReason,
  identityServiceName,
  identityVerificationInput,
  OIDC_IDENTITY_SERVICE,
} from "./identity-hooks.js";
export * from "./policy/index.js";
export * from "./readiness.js";
export type { GovernanceRequireConfig } from "./require.js";
export { GOVERNANCE_REQUIREMENT_CODE, GovernanceRequirementError, unmetRequirement } from "./require.js";
export { describeStorage } from "./storage-describe.js";

const PACKAGE = "@arnilo/prism-extensions/governance";

/** OPA failure reasons the moved adapter returns as denials, mapped back to their frozen codes. */
const OPA_FAILURE_CODES: Readonly<Record<string, string>> = {
  "OPA decision timed out": "ERR_PRISM_OPA_TIMEOUT",
  "OPA endpoint unavailable": "ERR_PRISM_OPA_TRANSPORT",
  "OPA response malformed": "ERR_PRISM_OPA_RESPONSE_PARSE",
  "OPA response exceeded bounds": "ERR_PRISM_OPA_RESPONSE_BOUNDS",
  "OPA policy version mismatch": "ERR_PRISM_OPA_VERSION_MISMATCH",
  "OPA decision could not be mapped": "ERR_PRISM_OPA_DECISION_MAPPING",
  "OPA endpoint host is not allowed": "ERR_PRISM_OPA_SSRF_DENIED",
  "OPA credential unavailable": "ERR_PRISM_OPA_CREDENTIAL_UNAVAILABLE",
};

/** The frozen code of an adapter deny reason: an exact reason, or one followed by `: <detail>`. */
function opaFailureCode(reason: string): string | undefined {
  const separator = reason.indexOf(": ");
  return OPA_FAILURE_CODES[reason] ?? (separator > 0 ? OPA_FAILURE_CODES[reason.slice(0, separator)] : undefined);
}

/** An audit append failed while `audit.required` is set; the call is denied. */
export class GovernanceAuditUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`governance audit unavailable: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "GovernanceAuditUnavailableError";
  }
}

/**
 * The `governance.fieldPolicy` service: applies field policies with the package's resolved
 * `tokenKey` without exposing the raw secret to callers.
 */
export interface GovernanceFieldPolicyService {
  apply<T>(value: T, policy: FieldPolicy, options: ApplyFieldPolicyOptions): T;
  createAuditRedactor(policy: FieldPolicy, options?: AuditFieldRedactorOptions): AuditFieldRedactorLike;
}

async function resolveTokenKey(prism: PackageAPI<GovernanceConfig>): Promise<string | undefined> {
  const ref = prism.config.tokenKey;
  if (ref === undefined) return undefined;
  const secret = await prism.credentials.resolve(ref);
  if (secret === undefined || secret.value.length === 0) {
    throw new Error(`governance tokenKey ref ${ref} is unavailable`);
  }
  return secret.value;
}

function opaDecisionUrl(config: { readonly url: string; readonly path?: string }): string {
  if (!config.path?.trim()) return config.url;
  const base = config.url.endsWith("/") ? config.url : `${config.url}/`;
  return new URL(config.path.replace(/^\//, ""), base).toString();
}

/**
 * Plan 259 Task 2: OPA headers are resolved on every evaluation, so a rotated credential is sent on the
 * next call. An unresolvable ref throws a `PolicyError` naming the header and its ref (never a value),
 * which the adapter turns into an `ERR_PRISM_OPA_CREDENTIAL_UNAVAILABLE` deny.
 */
async function resolveHeaders(
  prism: PackageAPI<GovernanceConfig>,
  headers: Readonly<Record<string, GovernanceSecretRef>>,
): Promise<Record<string, string>> {
  const resolved: Record<string, string> = {};
  for (const [name, header] of Object.entries(headers)) {
    const secret = await prism.credentials.resolve(header.ref);
    if (secret === undefined)
      throw new PolicyError(`OPA header ${name} ref ${header.ref} is unavailable`, "ERR_PRISM_OPA_CREDENTIAL_UNAVAILABLE");
    resolved[name] = `${header.prefix ?? ""}${secret.value}`;
  }
  return resolved;
}

/** The evaluator, and whether its results may carry a quorum (`PolicyEvaluateResult.approval`). */
interface BuiltEvaluator {
  readonly evaluator: PolicyEvaluator;
  readonly quorum: boolean;
}

/** Cedar as configured. Whatever is wrong with it fails the load: with no evaluator, every call would be allowed. */
async function buildCedarEvaluator(cedar: GovernanceCedarConfig, hasIdentity: boolean): Promise<BuiltEvaluator> {
  const { schemaPath, entitiesPath, ...options } = cedar;
  try {
    const schema = schemaPath !== undefined ? await readCedarFile("schemaPath", schemaPath) : undefined;
    const entities =
      entitiesPath !== undefined
        ? (parseCedarJson("entitiesPath", await readCedarFile("entitiesPath", entitiesPath)) as readonly JsonObject[])
        : undefined;
    const { evaluator: base, hasRequirements } = await loadCedarPolicies({
      ...options,
      ...(schema !== undefined ? { schema } : {}),
      ...(entities !== undefined ? { entities } : {}),
    });
    if (hasRequirements && !hasIdentity) throw configInvalid("/cedar", "has a policy with @requirements, which needs identity");
    return {
      evaluator: {
        policyId: base.policyId,
        policyVersion: base.policyVersion,
        // Only a verified identity puts `scopes` on the context; the session fallback's own scope is not a grant.
        evaluate: (request) => base.evaluate({ ...request, context: { scopes: [], ...request.context } }),
      },
      quorum: hasRequirements,
    };
  } catch (error) {
    throw error instanceof PolicyError ? configInvalid("/cedar", error.message) : error;
  }
}

/** Build the one evaluator this instance uses: OPA or Cedar when configured, else inline rules. */
async function buildEvaluator(prism: PackageAPI<GovernanceConfig>): Promise<BuiltEvaluator> {
  if (prism.config.cedar) return buildCedarEvaluator(prism.config.cedar, prism.config.identity !== undefined);
  const opa = prism.config.opa;
  if (!opa) {
    const quorum = (prism.config.rules ?? []).some((rule) => rule.approval !== undefined && !rule.observe);
    return { evaluator: createRuleEvaluator(prism.config), quorum };
  }
  const headers = opa.headers && Object.keys(opa.headers).length > 0 ? opa.headers : undefined;
  // The adapter's default fetch is the DNS-pinned one; headers ride on it, never on the global fetch.
  const base = createOpaPolicyEvaluator({
    url: opaDecisionUrl(opa),
    policyId: opa.policyId ?? "governance.opa",
    policyVersion: opa.policyVersion ?? "1",
    ...(opa.timeoutMs !== undefined ? { timeoutMs: opa.timeoutMs } : {}),
    ...(opa.ssrf ? { ssrf: opa.ssrf } : {}),
    ...(opa.input ? { input: opa.input } : {}),
    ...(opa.cacheMaxEntries !== undefined ? { cacheMaxEntries: opa.cacheMaxEntries } : {}),
    ...(opa.cacheMaxAgeMs !== undefined ? { cacheMaxAgeMs: opa.cacheMaxAgeMs } : {}),
    ...(headers ? { headers: () => resolveHeaders(prism, headers) } : {}),
  });
  const evaluator: PolicyEvaluator = {
    policyId: base.policyId,
    policyVersion: base.policyVersion,
    async evaluate(request) {
      const result = await base.evaluate(request);
      const code = result.outcome === "deny" && result.reason ? opaFailureCode(result.reason) : undefined;
      return code ? { ...result, reason: `${code}: ${result.reason}` } : result;
    },
  };
  return { evaluator, quorum: false };
}

/** The rule context of a run or model request: the session principal and any verified scopes, never tool effects. */
function principalContext(context: HookContext, verified: AgentIdentity | undefined): JsonObject {
  const principal = context.session?.principal;
  return {
    ...(principal?.kind !== undefined ? { principalKind: principal.kind } : {}),
    ...(principal?.id !== undefined ? { principalId: principal.id } : {}),
    ...(verified !== undefined ? { scopes: [...verified.scopes] } : {}),
  };
}

type PolicyRef = Pick<PolicyEvaluator, "policyId" | "policyVersion">;

function onceEvaluator(base: PolicyRef, result: PolicyEvaluateResult): PolicyEvaluator {
  return { policyId: base.policyId, policyVersion: base.policyVersion, evaluate: () => result };
}

/** The policy that budget refusals are recorded under. */
const BUDGET_POLICY: PolicyRef = { policyId: "governance.budgets", policyVersion: "1" };

/** On the evaluation record of a call that needs a quorum: a host's answer does not resolve it. */
const QUORUM_REF = "approval_quorum:required";

/**
 * Append one decision when `audit` is set, and return the record's id. A required append failure throws,
 * which denies; a shadow record (`enforced: false`) only warns, because observing never changes a call.
 * Each evaluation is its own record with a fresh id: the kernel evaluates one call more than once by
 * design (a rewrite's second gate round, the re-gate on resume), so the call is linked by `refs`.
 */
async function recordDecision(
  prism: PackageAPI<GovernanceConfig>,
  policy: PolicyRef,
  audit: GovernanceAudit | undefined,
  request: PolicyEvaluateRequest,
  result: PolicyEvaluateResult,
  refs: readonly string[],
  enforced: boolean,
): Promise<string | undefined> {
  if (!audit) return undefined;
  const recorded = refs.length
    ? { ...result, evidenceRefs: [...refs, ...(result.evidenceRefs ?? [])].slice(0, DEFAULT_POLICY_LIMITS.maxEvidenceRefs) }
    : result;
  const id = randomUUID();
  try {
    await evaluateAndAppend(request, {
      store: audit.store,
      evaluator: onceEvaluator(policy, recorded),
      id,
      ...(enforced ? {} : { enforced }),
    });
    return id;
  } catch (error) {
    if (audit.required && enforced) throw new GovernanceAuditUnavailableError(error);
    prism.status.note("warn", `governance audit append failed: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

function actorSnapshot(identity: AgentIdentity): PolicyActorRef {
  return Object.freeze({
    tenantId: identity.tenantId,
    ...(identity.accountId !== undefined ? { accountId: identity.accountId } : {}),
    ...(identity.userId !== undefined ? { userId: identity.userId } : {}),
    principalId: identity.principal.id,
    principalKind: identity.principal.kind,
    ...(identity.sponsor ? { sponsorId: identity.sponsor.id } : {}),
  });
}

/**
 * Recover the record governance wrote when it originally asked for approval of `ref`, for its actor and
 * its arguments digest (used after a process restart when in-memory `pendingApprovals` is empty).
 */
async function recoverPendingApproval(
  prism: PackageAPI<GovernanceConfig>,
  audit: GovernanceAudit | undefined,
  identity: GovernanceIdentityRuntime | undefined,
  context: HookContext,
  ref: string,
): Promise<PolicyDecisionRecord | undefined> {
  if (!audit) return undefined;
  const sessionTenant = context.session?.ownership?.tenantId?.trim() ? context.session.ownership.tenantId : undefined;
  const tenantId = sessionTenant ?? identity?.active(context.sessionId, context.session?.principal?.id)?.tenantId ?? "local";
  try {
    let cursor: string | undefined;
    for (let pages = 0; pages < 100; pages += 1) {
      const page = await audit.store.query({
        tenantId,
        scope: "tenant",
        outcome: "approval",
        order: "desc",
        ...(cursor !== undefined ? { cursor } : {}),
        ...(audit.pageSize !== undefined ? { limit: audit.pageSize } : {}),
      });
      // A shadow `approval` never asked anyone, so it is not a pending approval.
      const match = page.items.find(
        (record) => record.enforced !== false && record.target.kind === "tool" && record.evidenceRefs.includes(ref),
      );
      if (match) return match;
      if (!page.nextCursor) return undefined;
      cursor = page.nextCursor;
    }
    return undefined;
  } catch (error) {
    if (audit.required) throw new GovernanceAuditUnavailableError(error);
    prism.status.note("warn", `governance audit recovery failed: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

async function closeApproval(
  prism: PackageAPI<GovernanceConfig>,
  audit: GovernanceAudit | undefined,
  evaluator: PolicyEvaluator,
  callId: string,
  outcome: "allow" | "deny",
  reason: string,
  actor: AgentIdentity,
  evidenceRefs: readonly string[],
  resolvedBy?: Principal,
): Promise<void> {
  if (!audit) return;
  try {
    await audit.store.append({
      id: randomUUID(),
      policyId: evaluator.policyId,
      policyVersion: evaluator.policyVersion,
      outcome,
      identity: actor,
      ...(resolvedBy !== undefined ? { resolvedBy } : {}),
      target: { kind: "tool_approval", id: callId },
      reason,
      evidenceRefs,
    });
  } catch (error) {
    if (audit.required) throw new GovernanceAuditUnavailableError(error);
    prism.status.note("warn", `governance audit close failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function install(
  prism: PackageAPI<GovernanceConfig>,
  evaluator: PolicyEvaluator,
  audit: GovernanceAudit | undefined,
  identity: GovernanceIdentityRuntime | undefined,
  tokenKey: string | undefined,
  /** Set when a policy can ask for a quorum: who verifies approvers, and who holds which role. */
  approvers: { readonly verifier: IdentityVerifier; readonly authority: ApprovalAuthority } | undefined,
  /** Set when `budgets` is not empty. */
  budgetStore: GovernanceBudgetStore | undefined,
): void {
  prism.services.provide("governance.policy", evaluator);
  const fieldPolicyService: GovernanceFieldPolicyService = {
    apply: (value, policy, options) => {
      const effectiveKey = options.tokenKey !== undefined ? options.tokenKey : tokenKey;
      return applyFieldPolicy(value, policy, effectiveKey !== undefined ? { ...options, tokenKey: effectiveKey } : options);
    },
    createAuditRedactor: (policy, options = {}) => {
      const effectiveKey = options.tokenKey !== undefined ? options.tokenKey : tokenKey;
      return createAuditFieldRedactor(policy, effectiveKey !== undefined ? { ...options, tokenKey: effectiveKey } : options);
    },
  };
  prism.services.provide("governance.fieldPolicy", fieldPolicyService);

  // Plan 159 Task 8: verify the session principal before each run. Registered first, so an unverified
  // principal is rejected long before the provider round.
  if (identity) {
    prism.services.provide("governance.identity", identity.service);
    prism.hooks.on("run.input", async (_messages, context) => identity.verify(context));
  }

  // Plan 159 Task 7: `require` replaces `createSecureAgent`'s build-time guarantees. A package cannot
  // read `AgentConfig`, so the check runs at the run boundary and fails closed.
  const require = prism.config.require;
  if (require) {
    prism.hooks.on("run.input", (_messages, context) => {
      const unmet = unmetRequirement(require, context.session);
      return unmet ? context.reject(unmet) : undefined;
    });
  }
  if (audit) {
    const service: GovernanceAuditService = {
      store: audit.store,
      export: (options) =>
        exportPolicyDecisions({ ...options, store: audit.store, ...(audit.pageSize !== undefined ? { limit: audit.pageSize } : {}) }),
      exporter: ({ isHeld, ...options }) =>
        createAuditExporter({
          ...options,
          source: policyDecisionAuditSource(audit.store, {
            ...(audit.pageSize !== undefined ? { pageSize: audit.pageSize } : {}),
            ...(isHeld ? { isHeld } : {}),
          }),
        }),
    };
    prism.services.provide("governance.audit", service);
  }

  /** Calls this package answered with `ask`, keyed by `toolCallRef` (call ids are unique per session only). */
  const pending = prism.state.agent<Record<string, string>>("pendingApprovals", {});
  /** Session actor and arguments digest captured when `tool.call` asked, independent of any later approver principal. */
  const pendingDetails = prism.state.agent<Record<string, { readonly actor: PolicyActorRef; readonly argumentsRef: string }>>(
    "pendingApprovalDetails",
    {},
  );

  /** The verified identity, when `identity` is configured. `run.input` has no `context.sessionId`, only the session view. */
  const verifiedFor = (context: HookContext): AgentIdentity | undefined =>
    identity?.active(context.session?.id ?? context.sessionId, context.session?.principal?.id);
  /** The verified identity, else the session's ownership (or local fallback). */
  const actorFor = (context: HookContext): AgentIdentity => verifiedFor(context) ?? sessionIdentity(context.session);

  const observing = prism.config.mode === "observe";
  const rules = prism.config.rules ?? [];

  const quorum: QuorumApprovals | undefined =
    approvers &&
    createQuorumApprovals({
      prism,
      ...approvers,
      verifiedFor,
      close: (callId, outcome, reason, actor, refs, resolvedBy) =>
        closeApproval(prism, audit, evaluator, callId, outcome, reason, actor, refs, resolvedBy),
    });
  /** Who rejected a call, by call ref, until its `tool.completed` closes it. */
  const rejectedBy = new Map<string, Principal>();

  /** Without a ledger, a shadow decision is a package event. */
  const emitShadow = (request: PolicyEvaluateRequest, context: HookContext, wouldBe: string, enforced: string, rule?: string): void => {
    if (audit) return;
    context.emit("governance.shadow", {
      [request.resource.kind]: request.resource.id,
      enforced,
      wouldBe,
      ...(rule !== undefined ? { rule } : {}),
    });
  };

  /**
   * The outcome to act on: evaluated and recorded, then the first matching observe rule recorded beside
   * it. In observe mode that is always `allow`; what policy would have decided is only recorded, and no
   * failure on the way changes the call. `refused` is a denial found before the evaluation. A tool call's
   * approval record names the digest of `args`, the arguments someone is asked about.
   */
  const decide = async (
    request: PolicyEvaluateRequest,
    context: HookContext,
    refs: readonly string[] = [],
    refused?: string,
    args?: JsonObject,
  ): Promise<PolicyEvaluateResult> => {
    let result: PolicyEvaluateResult;
    try {
      result = refused !== undefined ? { outcome: "deny", reason: refused } : await evaluator.evaluate(request);
    } catch (error) {
      if (!observing) throw error;
      if (request.signal?.aborted) return { outcome: "allow" };
      result = { outcome: "deny", reason: "policy evaluation failed" };
    }
    const approvalRefs =
      args && !observing && result.outcome === "approval" ? [argumentsRef(args), ...(result.approval ? [QUORUM_REF] : [])] : [];
    const recordId = await recordDecision(prism, evaluator, audit, request, result, [...refs, ...approvalRefs], !observing);
    const enforced: PolicyEvaluateResult = observing ? { outcome: "allow" } : result;
    try {
      if (observing) emitShadow(request, context, result.outcome, enforced.outcome);
      const shadow = shadowDecision(rules, request);
      if (shadow) {
        const shadowRefs = [...refs, ...(recordId !== undefined ? [`shadow_of:${recordId}`] : []), `shadow_rule:${shadow.rule}`];
        await recordDecision(prism, INLINE_POLICY, audit, request, shadow.result, shadowRefs, false);
        emitShadow(request, context, shadow.result.outcome, enforced.outcome, shadow.rule);
      }
    } catch (error) {
      prism.status.note("warn", `governance shadow decision failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return enforced;
  };

  prism.hooks.on("tool.call", async (payload, context): Promise<ToolCallDecision | undefined> => {
    const unmet = unmetRequirement(require, context.session);
    if (unmet) return { deny: unmet };
    const denial = identity?.gate(payload, context);
    if (denial && (denial.precondition || !observing)) return { deny: denial.reason };
    // Only a verified identity's scopes and groups can match a rule; the session fallback has none.
    const verified = verifiedFor(context);
    if (identity && !verified) return { deny: `${payload.name} denied: identity is no longer active` };
    const actor = verified ?? sessionIdentity(context.session);
    const request = toolCallRequest(actor, payload, context.session?.principal, context.signal, verified);
    let result: PolicyEvaluateResult;
    try {
      result = await decide(request, context, [toolCallRef(context.sessionId, payload.callId)], denial?.reason, payload.args);
    } catch {
      return { deny: `${payload.name} denied: policy evaluation failed` };
    }
    if (result.outcome === "approval" && result.approval) {
      if (!quorum || !verified) return { deny: `${payload.name} denied: approval by a quorum is not available` };
      return quorum.gate(payload, result.approval, result.reason ?? `${payload.name} requires approval`, verified, context);
    }
    const decision = toolCallDecision(result, payload.name);
    if (decision !== "allow" && "ask" in decision) {
      const ref = toolCallRef(context.sessionId, payload.callId);
      pending.set({ ...pending.get(), [ref]: payload.callId });
      pendingDetails.set({
        ...pendingDetails.get(),
        [ref]: { actor: actorSnapshot(actor), argumentsRef: argumentsRef(payload.args) },
      });
    }
    return decision === "allow" ? undefined : decision;
  });

  // Registered only when a policy can ask for a quorum: hook ids are part of what a suspended run resumes under.
  if (quorum) {
    prism.services.provide(APPROVALS_SERVICE, quorum.service);
    prism.hooks.on("tool.execute", quorum.execute);
  }

  prism.hooks.on("decision.resolved", async (payload, context) => {
    // Before the first await: the rejected call's `tool.completed` may follow at once.
    for (const { toolCallId, outcome } of payload.decisions) {
      if (quorum && outcome === "deny" && payload.principal) rejectedBy.set(toolCallRef(context.sessionId, toolCallId), payload.principal);
    }
    const tracked = pending.get();
    const trackedDetails = pendingDetails.get();
    let changed = false;
    const nextPending = { ...tracked };
    const nextDetails = { ...trackedDetails };
    for (const decision of payload.decisions) {
      const ref = toolCallRef(context.sessionId, decision.toolCallId);
      let asked = trackedDetails[ref];
      if (tracked[ref] !== undefined) {
        delete nextPending[ref];
        delete nextDetails[ref];
        changed = true;
      } else if (audit) {
        const record = await recoverPendingApproval(prism, audit, identity, context, ref);
        // A host's answer does not settle a quorum: the call is still held, or `tool.completed` closes it.
        if (!record || record.evidenceRefs.includes(QUORUM_REF)) continue;
        asked = { actor: record.actor, argumentsRef: record.evidenceRefs.find((entry) => entry.startsWith("args_sha256:")) ?? "" };
      } else continue;
      const approver = decision.outcome === "allow" ? payload.principal : undefined;
      await closeApproval(
        prism,
        audit,
        evaluator,
        decision.toolCallId,
        decision.outcome,
        `approval resolved: ${decision.outcome}`,
        asked ? identityFromActor(asked.actor) : actorFor(context),
        [ref, ...(asked?.argumentsRef ? [asked.argumentsRef] : []), ...(approver ? [`approver:${approver.kind}:${approver.id}`] : [])],
        payload.principal,
      );
    }
    if (changed) {
      pending.set(nextPending);
      pendingDetails.set(nextDetails);
    }
  });

  prism.hooks.on("tool.completed", async (payload, context) => {
    const callId = payload.toolCallId ?? payload.result.toolCallId;
    if (callId === undefined) return;
    const key = toolCallRef(context.sessionId, callId);
    const rejector = rejectedBy.get(key);
    rejectedBy.delete(key);
    if (pending.get()[key] === undefined) {
      // An external agent reports its own refused calls as blocked, also one that is only waiting.
      const external = (payload as { readonly origin?: EventOrigin }).origin?.kind === "external";
      if (quorum && payload.status === "blocked" && !external) {
        await quorum.settleBlocked(context, payload.runId, callId, payload.reason ?? "blocked before dispatch", rejector);
      } else if (quorum && (payload.status === "finished" || !external)) {
        // It may also report a waiting call as failed, so only a finished one certainly ran.
        await quorum.withdraw(context, payload.runId, callId);
      }
      return;
    }
    // The call is done whatever its status: drop the pending entry (a resumed call's re-gate re-adds it).
    // Only a call blocked before dispatch gets a closing record; the others were closed by `decision.resolved`.
    const asked = pendingDetails.get()[key];
    const next = { ...pending.get() };
    delete next[key];
    pending.set(next);
    const nextDetails = { ...pendingDetails.get() };
    delete nextDetails[key];
    pendingDetails.set(nextDetails);
    if (payload.status !== "blocked") return;
    await closeApproval(
      prism,
      audit,
      evaluator,
      callId,
      "deny",
      payload.reason ?? "blocked before dispatch",
      asked ? identityFromActor(asked.actor) : actorFor(context),
      [key, ...(asked ? [asked.argumentsRef] : [])],
    );
  });

  if (prism.config.hooks?.runInput) {
    prism.hooks.on("run.input", async (_messages, context) => {
      const request: PolicyEvaluateRequest = {
        identity: actorFor(context),
        action: "run.input",
        resource: { kind: "run", id: context.runId || "run" },
        context: principalContext(context, verifiedFor(context)),
        signal: context.signal,
      };
      const result = await decide(request, context);
      if (result.outcome === "allow") return undefined;
      return context.reject(result.reason ?? "run input denied by policy");
    });
  }

  if (prism.config.hooks?.modelRequest) {
    prism.hooks.on("model.request", async (request: ProviderRequest, context) => {
      const evaluateRequest: PolicyEvaluateRequest = {
        identity: actorFor(context),
        action: "model.request",
        resource: { kind: "model", id: request.model.model || "model" },
        context: principalContext(context, verifiedFor(context)),
        signal: context.signal,
      };
      const result = await decide(evaluateRequest, context);
      if (result.outcome === "allow") return undefined;
      return context.reject(result.reason ?? "model request denied by policy");
    });
  }

  if (budgetStore) {
    installBudgets(prism, {
      budgets: prism.config.budgets ?? [],
      store: budgetStore,
      observing,
      scopeFor: (context) => {
        const verified = identity?.lastVerified(context.session?.id ?? context.sessionId, context.session?.principal?.id);
        return budgetOwner(context.session?.ownership, verified);
      },
      recordRefusal: async (target, context, budget) => {
        const request: PolicyEvaluateRequest = {
          identity: actorFor(context),
          action: target.kind === "run" ? "run.input" : "model.request",
          resource: target,
        };
        await recordDecision(prism, BUDGET_POLICY, audit, request, { outcome: "deny", reason: `budget:${budget.id}` }, [], !observing);
        if (observing) emitShadow(request, context, "deny", "allow", `/budgets/${budget.index}`);
      },
    });
  }
}

/** The session's owner ids, completed from the verified identity unless the two name different owners. */
function budgetOwner(own: OwnershipScope | undefined, verified: AgentIdentity | undefined): OwnershipScope | undefined {
  if (!own || !verified) return own ?? verified;
  const ids = ["tenantId", "accountId", "userId"] as const;
  if (ids.some((id) => own[id] !== undefined && verified[id] !== undefined && own[id] !== verified[id])) return own;
  return Object.fromEntries(ids.map((id) => [id, own[id] ?? verified[id]]));
}

/** Where `budgets` count. A store named in config must exist, or a shared cap would silently become one per agent. */
function resolveBudgetStore(prism: PackageAPI<GovernanceConfig>): GovernanceBudgetStore | undefined {
  if (!prism.config.budgets?.length) return undefined;
  if (prism.config.budgetStore === "service") return prism.services.require<GovernanceBudgetStore>(GOVERNANCE_BUDGETS_SERVICE);
  const provided =
    prism.config.budgetStore === undefined ? prism.services.consume<GovernanceBudgetStore>(GOVERNANCE_BUDGETS_SERVICE) : undefined;
  if (provided) return provided;
  prism.status.note(
    "warn",
    `governance budgets are counted in this agent's memory: a reload or restart starts them at zero, and other agents and processes count apart. Provide the ${GOVERNANCE_BUDGETS_SERVICE} service, listed before governance, to share them`,
  );
  return createMemoryGovernanceBudgetStore();
}

/** A config the schema accepts but that cannot mean what it says: `<path> <problem>`. */
function configInvalid(path: string, problem: string): PackageLoadError {
  return new PackageLoadError("config_invalid", `Package ${PACKAGE}: ${path} ${problem}`, { package: PACKAGE, path });
}

function assertBudgets(budgets: GovernanceConfig["budgets"]): void {
  const invalid = invalidBudget(budgets ?? []);
  if (invalid) throw configInvalid(invalid.path, invalid.problem);
}

function createDefinition() {
  return definePackage<GovernanceConfig>({
    name: PACKAGE,
    version: manifest.version,
    description: "Deny-by-default policy engine, OPA and Cedar adapters, approvals, and audit ledger.",
    requires: { api: 2 },
    capabilities: ["credentials"],
    config: governanceConfigSchema,
    async setup(prism) {
      // Plan 259 Task 1: a rule field that cannot apply to the rule's kind is a load error, not a rule
      // that silently never matches.
      const invalidField = invalidRuleField(prism.config.rules ?? []);
      if (invalidField) throw configInvalid(invalidField, 'does not apply to the rule\'s "on" kind');
      // Compiled at load, so a condition that can never match is not found out at the first call.
      const invalidCondition = invalidRuleCondition(prism.config);
      if (invalidCondition) throw configInvalid(invalidCondition.path, invalidCondition.problem);
      if (prism.config.opa && prism.config.cedar) throw configInvalid("/cedar", "cannot be combined with /opa");
      const invalidApproval = invalidRuleApproval(prism.config);
      if (invalidApproval) throw configInvalid(invalidApproval.path, invalidApproval.problem);
      assertBudgets(prism.config.budgets);
      for (const engine of ["opa", "cedar"] as const) {
        const invalidPointer = invalidInputPointer(prism.config[engine]?.input);
        if (invalidPointer) throw configInvalid(`/${engine}/input/arguments/${invalidPointer.index}`, invalidPointer.problem);
      }
      // Plan 259 Task 2: `opa.ssrf` names hosts the host trusts; a cloud metadata name is never one.
      const invalidSsrf = invalidOpaSsrfEntry(prism.config.opa);
      if (invalidSsrf) throw configInvalid(invalidSsrf, "names a metadata endpoint");
      // Fail closed before anything else: a configured verifier that no package provides is
      // `missing_service` at `createAgent`, never a silently unverified run.
      const identityConfig = prism.config.identity;
      const verifier = identityConfig && prism.services.require<IdentityVerifier>(identityServiceName(identityConfig));
      const identity = identityConfig && verifier ? createGovernanceIdentity(prism, identityConfig, verifier) : undefined;
      const auditConfig = prism.config.audit;
      // The same for a ledger service: never a run whose decisions are kept in memory instead.
      const ledgerStore =
        auditConfig?.store === "service"
          ? prism.services.require<PolicyDecisionStore>(auditConfig.service ?? DEFAULT_LEDGER_SERVICE)
          : undefined;
      const budgetStore = resolveBudgetStore(prism);
      const { evaluator, quorum } = await buildEvaluator(prism);
      const observing = prism.config.mode === "observe";
      // Observing holds nothing, so it needs nobody who could approve.
      const approvers =
        quorum && verifier && !observing
          ? { verifier, authority: prism.services.require<ApprovalAuthority>(APPROVAL_AUTHORITY_SERVICE) }
          : undefined;
      const tokenKey = await resolveTokenKey(prism);
      const ledger = auditConfig
        ? createAudit(auditConfig, {
            ...(ledgerStore ? { store: ledgerStore } : {}),
            onWarning: (warning) =>
              prism.log.warn(`governance audit ledger: ${warning.message}`, {
                code: warning.code,
                bytes: warning.bytes,
                records: warning.records,
              }),
          })
        : undefined;
      // Observing changes no call, so no append may be required for one either.
      install(prism, evaluator, ledger && observing ? { ...ledger, required: false } : ledger, identity, tokenKey, approvers, budgetStore);
      // The `tool-policy` marker: a tool package's unsandboxed default gate leaves the decision to this
      // package. `approval` provides the same marker; whichever is set up first holds it. An observing
      // instance decides nothing, so it must not make that gate stand down.
      if (observing) {
        prism.status.note("warn", 'governance runs in mode "observe": decisions are recorded, and no call is denied or held for approval');
        return;
      }
      if (prism.services.consume("tool-policy") === undefined) prism.services.provide("tool-policy", Object.freeze({ package: PACKAGE }));
    },
  });
}

/** Bare definition: schema defaults, deny by default, no audit. `governance({ … })` is an instance. */
export default createDefinition();
