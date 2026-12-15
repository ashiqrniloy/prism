/**
 * `@arnilo/prism-extensions/governance` — the policy engine, OPA adapter, approvals, and audit ledger, as one
 * package over `tool.call` (and opt-in `run.input` / `model.request`).
 *
 * Deny by default (roadmap §2.9). An unreachable OPA endpoint, a timeout, a malformed decision, or a
 * required audit append failure is a deny — never an allow. A handler that throws is a deny.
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
  type HookContext,
  type JsonObject,
  type PackageAPI,
  PackageLoadError,
  type Principal,
  type ProviderRequest,
  type ToolCallDecision,
} from "@arnilo/prism";
import manifest from "../../package.json" with { type: "json" };

import { createAudit, type GovernanceAudit } from "./audit.js";
import {
  type GovernanceConfig,
  type GovernanceSecretRef,
  governanceConfigSchema,
  invalidOpaSsrfEntry,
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
import { createRuleEvaluator, sessionIdentity, toolCallDecision, toolCallRequest } from "./hooks.js";
import { type AgentIdentity, type IdentityVerifier } from "./identity/index.js";
import { createGovernanceIdentity, type GovernanceIdentityRuntime, identityServiceName } from "./identity-hooks.js";
import {
  createOpaPolicyEvaluator,
  DEFAULT_POLICY_LIMITS,
  evaluateAndAppend,
  exportPolicyDecisions,
  type PolicyActorRef,
  PolicyError,
  type PolicyEvaluateRequest,
  type PolicyEvaluateResult,
  type PolicyEvaluator,
} from "./policy/index.js";
import { unmetRequirement } from "./require.js";

export type { CreateAuditOptions, GovernanceAudit } from "./audit.js";
export { createAudit } from "./audit.js";
// Plan 159 Task 7: the moved governance-adjacent modules stay available as library exports. Field
// evidence and claim grounding are wired by the host through `tool.call` / `model.response` (their
// evidence source and tool-results supplier are host functions, which JSON config cannot carry);
// `readiness` is the `inspectHostComposition` / `assertHostCompositionReadiness` report.
export * from "./claim-grounding.js";
export type {
  GovernanceAuditConfig,
  GovernanceAuditExportConfig,
  GovernanceConfig,
  GovernanceDefault,
  GovernanceHooksConfig,
  GovernanceIdentityConfig,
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
export type { GovernanceIdentityService } from "./identity-hooks.js";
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

/** Build the one evaluator this instance uses: OPA when configured, else inline rules. */
function buildEvaluator(prism: PackageAPI<GovernanceConfig>): PolicyEvaluator {
  const opa = prism.config.opa;
  if (!opa) return createRuleEvaluator(prism.config);
  const headers = opa.headers && Object.keys(opa.headers).length > 0 ? opa.headers : undefined;
  // The adapter's default fetch is the DNS-pinned one; headers ride on it, never on the global fetch.
  const base = createOpaPolicyEvaluator({
    url: opaDecisionUrl(opa),
    policyId: opa.policyId ?? "governance.opa",
    policyVersion: opa.policyVersion ?? "1",
    ...(opa.timeoutMs !== undefined ? { timeoutMs: opa.timeoutMs } : {}),
    ...(opa.ssrf ? { ssrf: opa.ssrf } : {}),
    ...(opa.cacheMaxEntries !== undefined ? { cacheMaxEntries: opa.cacheMaxEntries } : {}),
    ...(opa.cacheMaxAgeMs !== undefined ? { cacheMaxAgeMs: opa.cacheMaxAgeMs } : {}),
    ...(headers ? { headers: () => resolveHeaders(prism, headers) } : {}),
  });
  return {
    policyId: base.policyId,
    policyVersion: base.policyVersion,
    async evaluate(request) {
      const result = await base.evaluate(request);
      const code = result.outcome === "deny" && result.reason ? opaFailureCode(result.reason) : undefined;
      return code ? { ...result, reason: `${code}: ${result.reason}` } : result;
    },
  };
}

/** The rule context of a run or model request: the session principal, never tool effects. */
function principalContext(context: HookContext): JsonObject {
  const principal = context.session?.principal;
  return {
    ...(principal?.kind !== undefined ? { principalKind: principal.kind } : {}),
    ...(principal?.id !== undefined ? { principalId: principal.id } : {}),
  };
}

function onceEvaluator(base: PolicyEvaluator, result: PolicyEvaluateResult): PolicyEvaluator {
  return { policyId: base.policyId, policyVersion: base.policyVersion, evaluate: () => result };
}

/**
 * The evidence ref that links every ledger record of one tool call. Kernel call ids are unique within a
 * session only (plan 243), so the ref is session-qualified.
 */
function toolCallRef(sessionId: string, callId: string): string {
  return `tool_call:${sessionId}/${callId}`;
}

/**
 * Evaluate once, then append the decision when `audit` is set. A required append failure denies.
 * Each evaluation is its own record with a fresh id: the kernel evaluates one call more than once by
 * design (a rewrite's second gate round, the re-gate on resume), so the call is linked by `refs`.
 */
async function evaluateWithAudit(
  prism: PackageAPI<GovernanceConfig>,
  evaluator: PolicyEvaluator,
  audit: GovernanceAudit | undefined,
  request: PolicyEvaluateRequest,
  refs: readonly string[] = [],
): Promise<PolicyEvaluateResult> {
  const result = await evaluator.evaluate(request);
  if (!audit) return result;
  const recorded = refs.length
    ? { ...result, evidenceRefs: [...refs, ...(result.evidenceRefs ?? [])].slice(0, DEFAULT_POLICY_LIMITS.maxEvidenceRefs) }
    : result;
  try {
    await evaluateAndAppend(request, { store: audit.store, evaluator: onceEvaluator(evaluator, recorded), id: randomUUID() });
  } catch (error) {
    if (audit.required) throw new GovernanceAuditUnavailableError(error);
    prism.status.note("warn", `governance audit append failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return result;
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

function identityFromActor(actor: PolicyActorRef, now = Date.now()): AgentIdentity {
  return {
    tenantId: actor.tenantId,
    ...(actor.accountId !== undefined ? { accountId: actor.accountId } : {}),
    ...(actor.userId !== undefined ? { userId: actor.userId } : {}),
    principal: { kind: actor.principalKind, id: actor.principalId },
    ...(actor.sponsorId !== undefined ? { sponsor: { kind: "user", id: actor.sponsorId } } : {}),
    scopes: ["prism.session"],
    issuedAt: new Date(now).toISOString(),
    verified: true,
  };
}

/**
 * Recover the session actor recorded when governance originally asked for approval of `ref`
 * (used after a process restart when in-memory `pendingApprovals` is empty).
 */
async function recoverPendingActor(
  prism: PackageAPI<GovernanceConfig>,
  audit: GovernanceAudit | undefined,
  identity: GovernanceIdentityRuntime | undefined,
  context: HookContext,
  ref: string,
): Promise<PolicyActorRef | undefined> {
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
      const match = page.items.find((record) => record.target.kind === "tool" && record.evidenceRefs.includes(ref));
      if (match) return match.actor;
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
  context: HookContext,
  reason: string,
  actor: AgentIdentity,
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
      evidenceRefs: [toolCallRef(context.sessionId, callId)],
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
    prism.services.provide("governance.audit", {
      store: audit.store,
      export: (options: Omit<Parameters<typeof exportPolicyDecisions>[0], "store">) =>
        exportPolicyDecisions({ ...options, store: audit.store, ...(audit.pageSize !== undefined ? { limit: audit.pageSize } : {}) }),
    });
  }

  /** Calls this package answered with `ask`, keyed by `toolCallRef` (call ids are unique per session only). */
  const pending = prism.state.agent<Record<string, string>>("pendingApprovals", {});
  /** Session actor snapshot captured when `tool.call` asked, independent of any later approver principal. */
  const pendingActors = prism.state.agent<Record<string, PolicyActorRef>>("pendingApprovalActors", {});

  /** The verified identity when `identity` is configured, else the session's ownership (or local fallback). */
  const actorFor = (context: HookContext): AgentIdentity =>
    identity?.active(context.sessionId, context.session?.principal?.id) ?? sessionIdentity(context.session);

  prism.hooks.on("tool.call", async (payload, context): Promise<ToolCallDecision | undefined> => {
    const unmet = unmetRequirement(require, context.session);
    if (unmet) return { deny: unmet };
    if (identity) {
      const denial = identity.gate(payload.name, payload.effects, context);
      if (denial) return { deny: denial };
    }
    const actor = actorFor(context);
    const request = toolCallRequest(actor, payload, context.session?.principal, context.signal);
    let result: PolicyEvaluateResult;
    try {
      result = await evaluateWithAudit(prism, evaluator, audit, request, [toolCallRef(context.sessionId, payload.callId)]);
    } catch {
      return { deny: `${payload.name} denied: policy evaluation failed` };
    }
    const decision = toolCallDecision(result, payload.name);
    if (decision !== "allow" && "ask" in decision) {
      const ref = toolCallRef(context.sessionId, payload.callId);
      pending.set({ ...pending.get(), [ref]: payload.callId });
      pendingActors.set({ ...pendingActors.get(), [ref]: actorSnapshot(actor) });
    }
    return decision === "allow" ? undefined : decision;
  });

  prism.hooks.on("decision.resolved", async (payload, context) => {
    const tracked = pending.get();
    const trackedActors = pendingActors.get();
    let changed = false;
    const nextPending = { ...tracked };
    const nextActors = { ...trackedActors };
    for (const decision of payload.decisions) {
      const ref = toolCallRef(context.sessionId, decision.toolCallId);
      let actorRef: PolicyActorRef | undefined;
      let shouldClose = false;
      if (tracked[ref] !== undefined) {
        shouldClose = true;
        actorRef = trackedActors[ref];
        delete nextPending[ref];
        delete nextActors[ref];
        changed = true;
      } else if (audit) {
        actorRef = await recoverPendingActor(prism, audit, identity, context, ref);
        shouldClose = actorRef !== undefined;
      }
      if (!shouldClose) continue;
      await closeApproval(
        prism,
        audit,
        evaluator,
        decision.toolCallId,
        decision.outcome,
        context,
        `approval resolved: ${decision.outcome}`,
        actorRef ? identityFromActor(actorRef) : actorFor(context),
        payload.principal,
      );
    }
    if (changed) {
      pending.set(nextPending);
      pendingActors.set(nextActors);
    }
  });

  prism.hooks.on("tool.completed", async (payload, context) => {
    const callId = payload.toolCallId ?? payload.result.toolCallId;
    if (callId === undefined) return;
    const key = toolCallRef(context.sessionId, callId);
    if (pending.get()[key] === undefined) return;
    // The call is done whatever its status: drop the pending entry (a resumed call's re-gate re-adds it).
    // Only a call blocked before dispatch gets a closing record; the others were closed by `decision.resolved`.
    const trackedActor = pendingActors.get()[key];
    const next = { ...pending.get() };
    delete next[key];
    pending.set(next);
    const nextActors = { ...pendingActors.get() };
    delete nextActors[key];
    pendingActors.set(nextActors);
    if (payload.status !== "blocked") return;
    await closeApproval(
      prism,
      audit,
      evaluator,
      callId,
      "deny",
      context,
      payload.reason ?? "blocked before dispatch",
      trackedActor ? identityFromActor(trackedActor) : actorFor(context),
    );
  });

  if (prism.config.hooks?.runInput) {
    prism.hooks.on("run.input", async (_messages, context) => {
      const request: PolicyEvaluateRequest = {
        identity: actorFor(context),
        action: "run.input",
        resource: { kind: "run", id: context.runId || "run" },
        context: principalContext(context),
        signal: context.signal,
      };
      const result = await evaluateWithAudit(prism, evaluator, audit, request);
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
        context: principalContext(context),
        signal: context.signal,
      };
      const result = await evaluateWithAudit(prism, evaluator, audit, evaluateRequest);
      if (result.outcome === "allow") return undefined;
      return context.reject(result.reason ?? "model request denied by policy");
    });
  }
}

function createDefinition() {
  return definePackage<GovernanceConfig>({
    name: PACKAGE,
    version: manifest.version,
    description: "Deny-by-default policy engine, OPA adapter, approvals, and audit ledger.",
    requires: { api: 3 },
    capabilities: ["credentials"],
    config: governanceConfigSchema,
    async setup(prism) {
      // Plan 259 Task 1: a rule field that cannot apply to the rule's kind is a load error, not a rule
      // that silently never matches.
      const invalidField = invalidRuleField(prism.config.rules ?? []);
      if (invalidField) {
        throw new PackageLoadError("config_invalid", `Package ${PACKAGE}: ${invalidField} does not apply to the rule's "on" kind`, {
          package: PACKAGE,
          path: invalidField,
        });
      }
      // Plan 259 Task 2: `opa.ssrf` names hosts the host trusts; a cloud metadata name is never one.
      const invalidSsrf = invalidOpaSsrfEntry(prism.config.opa);
      if (invalidSsrf) {
        throw new PackageLoadError("config_invalid", `Package ${PACKAGE}: ${invalidSsrf} names a metadata endpoint`, {
          package: PACKAGE,
          path: invalidSsrf,
        });
      }
      // Fail closed before anything else: a configured verifier that no package provides is
      // `missing_service` at `createAgent`, never a silently unverified run.
      const identityConfig = prism.config.identity;
      const identity = identityConfig
        ? createGovernanceIdentity(prism, identityConfig, prism.services.require<IdentityVerifier>(identityServiceName(identityConfig)))
        : undefined;
      const evaluator = buildEvaluator(prism);
      const tokenKey = await resolveTokenKey(prism);
      const audit = prism.config.audit
        ? createAudit(prism.config.audit, {
            onWarning: (warning) =>
              prism.log.warn(`governance audit ledger: ${warning.message}`, { code: warning.code, bytes: warning.bytes }),
          })
        : undefined;
      install(prism, evaluator, audit, identity, tokenKey);
      // The `tool-policy` marker: a tool package's unsandboxed default gate leaves the decision to this
      // package. `approval` provides the same marker; whichever is set up first holds it.
      if (prism.services.consume("tool-policy") === undefined) prism.services.provide("tool-policy", Object.freeze({ package: PACKAGE }));
    },
  });
}

/** Bare definition: schema defaults, deny by default, no audit. `governance({ … })` is an instance. */
export default createDefinition();
