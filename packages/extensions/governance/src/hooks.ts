/**
 * Decision glue: build the policy evaluator from inline rules, project a session principal onto the
 * identity the evaluator requires, and map a policy outcome onto a `tool.call` decision.
 *
 * The inline matcher is the only new policy logic; the evaluator, OPA adapter, ledger, and bounds are
 * the moved `./policy` modules.
 */
import type { OwnershipScope } from "@arnilo/prism";
import type { GovernanceConfig, GovernanceRule, GovernanceRuleKind } from "./config.js";
import type { AgentIdentity } from "./identity/index.js";
import { createPolicyEvaluator, type PolicyEvaluateRequest, type PolicyEvaluateResult, type PolicyEvaluator } from "./policy/index.js";

/**
 * Per-request facts a rule matches on. Never persisted: `PolicyEvaluateRequest.context` is
 * evaluator-only. `effects` is present on tool requests only; run and model requests carry the principal.
 */
export interface GovernanceCallContext {
  readonly effects?: readonly string[];
  readonly principalKind?: string;
  readonly principalId?: string;
}

/** Plan 259 Task 1: a rule applies only to the decision point it names (`on`, default `"tool"`). */
function ruleApplies(rule: GovernanceRule, kind: GovernanceRuleKind): boolean {
  return (rule.on ?? "tool") === kind;
}

/** The rule kind of a policy request: `run` and `model` resources are their own kinds, all else is a tool call. */
function requestKind(resourceKind: string): GovernanceRuleKind {
  return resourceKind === "run" || resourceKind === "model" ? resourceKind : "tool";
}

/** `subject` is the tool name for a tool rule and the model id for a model rule; a run rule has none. */
function matchesFields(rule: GovernanceRule, subject: string, context: GovernanceCallContext): boolean {
  if (rule.tools && !rule.tools.includes(subject)) return false;
  if (rule.models && !rule.models.includes(subject)) return false;
  if (rule.effects && !rule.effects.some((effect) => context.effects?.includes(effect) === true)) return false;
  if (rule.principalKinds && (context.principalKind === undefined || !rule.principalKinds.includes(context.principalKind))) {
    return false;
  }
  if (rule.principalIds && (context.principalId === undefined || !rule.principalIds.includes(context.principalId))) {
    return false;
  }
  return true;
}

/**
 * Scopes the verified identity must hold for a call: the first rule whose fields match the call and
 * that declares `scopes`. Empty when no matching rule requires any. Enforced separately from
 * `outcome` (and therefore also when OPA supplies the outcome), so a missing scope is always a deny.
 */
export function requiredScopes(rules: readonly GovernanceRule[], toolName: string, context: GovernanceCallContext): readonly string[] {
  for (const rule of rules) {
    if (!rule.scopes || rule.scopes.length === 0 || !ruleApplies(rule, "tool")) continue;
    if (matchesFields(rule, toolName, context)) return rule.scopes;
  }
  return [];
}

/**
 * Inline-rule evaluator: the first rule that applies to the request's kind and matches wins, else
 * `config.default` (roadmap §2.9 deny by default), applied per kind.
 */
export function createRuleEvaluator(config: GovernanceConfig): PolicyEvaluator {
  const rules = config.rules ?? [];
  const fallback = config.default ?? "deny";
  return createPolicyEvaluator({
    policyId: "governance.inline",
    policyVersion: "1",
    evaluate: (request) => {
      const context = (request.context ?? {}) as unknown as GovernanceCallContext;
      const kind = requestKind(request.resource.kind);
      for (const rule of rules) {
        if (ruleApplies(rule, kind) && matchesFields(rule, request.resource.id, context)) {
          return { outcome: rule.outcome, ...(rule.reason !== undefined ? { reason: rule.reason } : {}) };
        }
      }
      return { outcome: fallback };
    },
  });
}

/**
 * The identity a policy request is evaluated against when no `identity` verifier is configured.
 *
 * Uses the kernel-set `session.ownership` when present, falling back to `local/<principal or session id>`
 * only for unscoped agents. With `identity` configured, `identity-hooks.ts` supplies the verified
 * identity instead. The kernel itself never synthesizes an identity (roadmap Phase 3).
 */
export function sessionIdentity(
  session:
    | {
        readonly id: string;
        readonly principal?: { readonly kind: string; readonly id: string };
        readonly ownership?: OwnershipScope;
      }
    | undefined,
  now = Date.now(),
): AgentIdentity {
  const principal = session?.principal;
  const id = principal?.id ?? session?.id ?? "session";
  const kind = principal?.kind ?? "agent";
  const ownership = session?.ownership;
  const tenantId = ownership?.tenantId?.trim() ? ownership.tenantId : undefined;
  const accountId = ownership?.accountId?.trim() ? ownership.accountId : undefined;
  const userId = ownership?.userId?.trim() ? ownership.userId : undefined;
  if (tenantId !== undefined || accountId !== undefined || userId !== undefined) {
    return {
      tenantId: tenantId ?? "local",
      ...(accountId !== undefined ? { accountId } : {}),
      ...(userId !== undefined ? { userId } : {}),
      principal: { kind, id },
      scopes: ["prism.session"],
      issuedAt: new Date(now).toISOString(),
      verified: true,
    };
  }
  return {
    tenantId: "local",
    userId: id,
    principal: { kind, id },
    scopes: ["prism.session"],
    issuedAt: new Date(now).toISOString(),
    verified: true,
  };
}

export function toolCallRequest(
  identity: AgentIdentity,
  payload: { readonly name: string; readonly effects: readonly string[]; readonly callId: string },
  principal: { readonly kind: string; readonly id: string } | undefined,
  signal?: AbortSignal,
): PolicyEvaluateRequest {
  return {
    identity,
    action: payload.name,
    resource: { kind: "tool", id: payload.name },
    context: { effects: payload.effects, principalKind: principal?.kind, principalId: principal?.id },
    signal,
  };
}

/** `allow` → nothing; `deny` → `{ deny }`; `approval` → `{ ask }`; `modify` is unsupported and fails closed. */
export function toolCallDecision(
  result: PolicyEvaluateResult,
  toolName: string,
): "allow" | { readonly deny: string } | { readonly ask: string } {
  if (result.outcome === "allow") return "allow";
  if (result.outcome === "approval") return { ask: result.reason ?? `${toolName} requires approval` };
  if (result.outcome === "deny") return { deny: result.reason ?? `${toolName} denied by policy` };
  return { deny: `${toolName} denied: policy outcome "modify" is not supported` };
}
