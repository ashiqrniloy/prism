/**
 * Decision glue: build the policy evaluator from inline rules, project a session principal onto the
 * identity the evaluator requires, and map a policy outcome onto a `tool.call` decision.
 *
 * The inline matcher is the only new policy logic; the evaluator, OPA adapter, ledger, and bounds are
 * the moved `./policy` modules.
 */
import type { JsonObject, OwnershipScope } from "@arnilo/prism";
import { type ConditionMatch, compileConditions, matchConditions } from "./conditions.js";
import type { GovernanceConfig, GovernanceRule, GovernanceRuleKind } from "./config.js";
import type { AgentIdentity } from "./identity/index.js";
import {
  createPolicyEvaluator,
  type PolicyActorRef,
  type PolicyEvaluateRequest,
  type PolicyEvaluateResult,
  type PolicyEvaluator,
} from "./policy/index.js";

/**
 * Per-request facts a rule matches on. Never persisted: `PolicyEvaluateRequest.context` is
 * evaluator-only. `effects`, `args`, `scopes`, and `groups` are present on tool requests only; run and
 * model requests carry the principal.
 */
export interface GovernanceCallContext {
  readonly effects?: readonly string[];
  readonly principalKind?: string;
  readonly principalId?: string;
  /** The call's arguments, for `when` conditions. */
  readonly args?: JsonObject;
  /** Scopes of the verified identity. Absent without one, so a synthesized session identity never matches `scopesAny`. */
  readonly scopes?: readonly string[];
  /** Groups of the verified identity. Absent without one. */
  readonly groups?: readonly string[];
}

/** Plan 259 Task 1: a rule applies only to the decision point it names (`on`, default `"tool"`). */
function ruleApplies(rule: GovernanceRule, kind: GovernanceRuleKind): boolean {
  return (rule.on ?? "tool") === kind;
}

/** The rule kind of a policy request: `run` and `model` resources are their own kinds, all else is a tool call. */
function requestKind(resourceKind: string): GovernanceRuleKind {
  return resourceKind === "run" || resourceKind === "model" ? resourceKind : "tool";
}

/**
 * `subject` is the tool name for a tool rule and the model id for a model rule; a run rule has none.
 * `unsure` comes only from an argument condition whose value cannot be judged (`conditions.ts`).
 */
function matchRule(rule: GovernanceRule, subject: string, context: GovernanceCallContext): ConditionMatch {
  if (rule.tools && !rule.tools.includes(subject)) return "no";
  if (rule.models && !rule.models.includes(subject)) return "no";
  if (rule.effects && !rule.effects.some((effect) => context.effects?.includes(effect) === true)) return "no";
  if (rule.principalKinds && (context.principalKind === undefined || !rule.principalKinds.includes(context.principalKind))) {
    return "no";
  }
  if (rule.principalIds && (context.principalId === undefined || !rule.principalIds.includes(context.principalId))) {
    return "no";
  }
  if (rule.scopesAny && !rule.scopesAny.some((scope) => context.scopes?.includes(scope) === true)) return "no";
  if (rule.groupsAny && !rule.groupsAny.some((group) => context.groups?.includes(group) === true)) return "no";
  return matchConditions(rule, context.args);
}

/**
 * Scopes the verified identity must hold for a call: the first rule whose fields match the call and
 * that declares `scopes`. Empty when no matching rule requires any. Enforced separately from
 * `outcome` (and therefore also when OPA supplies the outcome), so a missing scope is always a deny.
 *
 * A rule whose argument condition cannot be judged (a chained shell command) adds its scopes and the
 * search goes on, so chaining a command onto an exempt one never escapes a requirement. An observe rule
 * requires nothing.
 */
export function requiredScopes(rules: readonly GovernanceRule[], toolName: string, context: GovernanceCallContext): readonly string[] {
  const required = new Set<string>();
  for (const rule of rules) {
    if (rule.observe || !rule.scopes || rule.scopes.length === 0 || !ruleApplies(rule, "tool")) continue;
    const match = matchRule(rule, toolName, context);
    if (match === "no") continue;
    for (const scope of rule.scopes) required.add(scope);
    if (match === "yes") break;
  }
  return [...required];
}

/** The rule applies to this kind of request and gives its outcome. A value that cannot be judged never allows. */
function decides(rule: GovernanceRule, kind: GovernanceRuleKind, subject: string, context: GovernanceCallContext): boolean {
  if (!ruleApplies(rule, kind)) return false;
  const match = matchRule(rule, subject, context);
  return match === "yes" || (match === "unsure" && rule.outcome !== "allow");
}

/** How inline rules are named in the ledger. */
export const INLINE_POLICY = Object.freeze({ policyId: "governance.inline", policyVersion: "1" });

/** What the first matching observe rule would have decided. */
export interface ShadowDecision {
  /** The rule's config path, `/rules/<index>`. */
  readonly rule: string;
  readonly result: PolicyEvaluateResult;
}

/**
 * The first `observe: true` rule that matches the request, wherever it stands among the enforced rules
 * (plan 271 Task 5). A scope the verified identity lacks makes the would-be outcome a deny, as it would
 * for an enforced rule.
 */
export function shadowDecision(rules: readonly GovernanceRule[], request: PolicyEvaluateRequest): ShadowDecision | undefined {
  const context = (request.context ?? {}) as unknown as GovernanceCallContext;
  const kind = requestKind(request.resource.kind);
  const index = rules.findIndex((rule) => rule.observe && decides(rule, kind, request.resource.id, context));
  const rule = rules[index];
  if (!rule) return undefined;
  const missing = context.scopes && rule.scopes?.find((scope) => !context.scopes?.includes(scope));
  return {
    rule: `/rules/${index}`,
    result: missing
      ? { outcome: "deny", reason: `identity lacks scope ${missing}` }
      : { outcome: rule.outcome, ...(rule.reason !== undefined ? { reason: rule.reason } : {}) },
  };
}

/**
 * Inline-rule evaluator: the first rule that applies to the request's kind and matches wins, else
 * `config.default` (roadmap §2.9 deny by default), applied per kind. A rule whose argument condition
 * cannot be judged is skipped when it allows and applies when it denies or asks. An observe rule is
 * skipped. Throws on a malformed `when` condition.
 */
export function createRuleEvaluator(config: GovernanceConfig): PolicyEvaluator {
  const rules = config.rules ?? [];
  const fallback = config.default ?? "deny";
  for (const rule of rules) compileConditions(rule);
  return createPolicyEvaluator({
    ...INLINE_POLICY,
    evaluate: (request) => {
      const context = (request.context ?? {}) as unknown as GovernanceCallContext;
      const kind = requestKind(request.resource.kind);
      for (const rule of rules) {
        if (!rule.observe && decides(rule, kind, request.resource.id, context)) {
          return {
            outcome: rule.outcome,
            ...(rule.reason !== undefined ? { reason: rule.reason } : {}),
            ...(rule.approval !== undefined ? { approval: rule.approval } : {}),
          };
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

/** The identity behind a recorded actor ref, to write about that actor later or after a restart. */
export function identityFromActor(actor: PolicyActorRef, now = Date.now()): AgentIdentity {
  return {
    tenantId: actor.tenantId,
    ...(actor.accountId !== undefined ? { accountId: actor.accountId } : {}),
    ...(actor.userId !== undefined ? { userId: actor.userId } : {}),
    principal: { kind: actor.principalKind, id: actor.principalId },
    ...(actor.sponsorId !== undefined ? { sponsor: { kind: "user", id: actor.sponsorId } } : {}),
    ...(actor.delegatedFromId !== undefined ? { delegatedFrom: { kind: "user", id: actor.delegatedFromId } } : {}),
    scopes: ["prism.session"],
    issuedAt: new Date(now).toISOString(),
    verified: true,
  };
}

/**
 * The evidence ref that links every ledger record of one tool call. Kernel call ids are unique within a
 * session only (plan 243), so the ref is session-qualified.
 */
export function toolCallRef(sessionId: string, callId: string): string {
  return `tool_call:${sessionId}/${callId}`;
}

/** The parts of a tool call and its verified identity that rules match on. */
export function toolCallContext(
  payload: { readonly effects: readonly string[]; readonly args?: JsonObject },
  principal: { readonly kind: string; readonly id: string } | undefined,
  verified: Pick<AgentIdentity, "scopes" | "groups"> | undefined,
): GovernanceCallContext {
  return {
    effects: payload.effects,
    ...(principal !== undefined ? { principalKind: principal.kind, principalId: principal.id } : {}),
    ...(payload.args !== undefined ? { args: payload.args } : {}),
    ...(verified !== undefined ? { scopes: verified.scopes, groups: verified.groups ?? [] } : {}),
  };
}

/**
 * The policy request of one tool call. `identity` is the audit actor; `verified` is the identity a host
 * verifier returned, when there is one, and is the only source of `scopesAny` and `groupsAny` matches.
 */
export function toolCallRequest(
  identity: AgentIdentity,
  payload: { readonly name: string; readonly effects: readonly string[]; readonly callId: string; readonly args?: JsonObject },
  principal: { readonly kind: string; readonly id: string } | undefined,
  signal?: AbortSignal,
  verified?: Pick<AgentIdentity, "scopes" | "groups">,
): PolicyEvaluateRequest {
  return {
    identity,
    action: payload.name,
    resource: { kind: "tool", id: payload.name },
    context: { ...toolCallContext(payload, principal, verified) },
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
