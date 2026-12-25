import type { JsonSchema, ToolCapabilityKind } from "@arnilo/prism";
import { APPROVAL_HARD_LIMITS, normalizeRequirements } from "./policy/approvals.js";
import { type PolicyInputOptions, pointerProblem } from "./policy/input.js";
import type { PolicyApproval } from "./policy/types.js";
import type { GovernanceRequireConfig } from "./require.js";

/**
 * Inline rule outcome. `approval` becomes `tool.call` `{ ask }` (kernel inline confirm or suspend), or
 * `{ hold }` when the rule sets `approval`.
 */
export type GovernanceOutcome = "allow" | "deny" | "approval";

/** Outcome when no rule matches and neither OPA nor Cedar is configured. Roadmap §2.9: deny by default. */
export type GovernanceDefault = "allow" | "deny";

/** `enforce` acts on decisions. `observe` records what they would have been and changes no call. */
export type GovernanceMode = "enforce" | "observe";

/** A ref-only header. A literal value fails validation (security: no inline secrets). */
export interface GovernanceSecretRef {
  readonly ref: string;
  readonly prefix?: string;
}

/** The decision point a rule applies to: `tool.call`, `run.input`, or `model.request`. */
export type GovernanceRuleKind = "tool" | "run" | "model";

/** Fields that describe a tool call; a rule with `on: "run"` or `on: "model"` may not set them. */
export const GOVERNANCE_TOOL_RULE_FIELDS = ["tools", "effects", "scopes", "when", "scopesAny", "groupsAny", "approval"] as const;

/**
 * One condition on a tool call's arguments: a JSON Pointer and exactly one matcher.
 *
 * An argument the pointer does not find fails every matcher except `exists: false`. A value that is
 * there but cannot be judged (see each matcher) never lets an `allow` rule apply, and always lets a
 * `deny` or `approval` rule apply.
 */
export interface GovernanceArgCondition {
  /** JSON Pointer (RFC 6901) into the call's arguments, such as `/path` or `/options/force`. */
  readonly arg: string;
  /** Equal to this JSON value; object key order does not matter. */
  readonly equals?: unknown;
  /** Equal to one of these JSON values (at most 64). */
  readonly in?: readonly unknown[];
  /** A string that starts with this text. A value that is not a string cannot be judged. */
  readonly prefix?: string;
  /**
   * A `/`-separated path: `*` matches inside one segment, a whole `**` segment matches any number of
   * segments, and every other character is literal. A value that is not a string, is longer than
   * 4,096 characters, or holds a `..` segment, a backslash, or a NUL cannot be judged.
   */
  readonly glob?: string;
  /**
   * A command whose first whitespace-separated tokens are these. A command with a shell operator or
   * substitution (`;`, `&`, `|`, backtick, `$`, `(`, `)`, `<`, `>`, a line break) cannot be judged.
   */
  readonly shellCommandPrefix?: string;
  /** `true`: the pointer finds a value. `false`: it does not. */
  readonly exists?: boolean;
}

/** One inline rule. All present fields must match; an omitted field matches anything. */
export interface GovernanceRule {
  /**
   * Plan 259 Task 1: the decision point this rule applies to. Default `"tool"`. A run or model request
   * is matched only by rules that name its kind, so a tool rule never admits or denies a run.
   */
  readonly on?: GovernanceRuleKind;
  /** Tool names (exact). Tool rules only. */
  readonly tools?: readonly string[];
  /** Tool effects, from the call's declared `effects`. Tool rules only. */
  readonly effects?: readonly ToolCapabilityKind[];
  /** Session principal kind (`session.principal.kind`). */
  readonly principalKinds?: readonly string[];
  /** Session principal id (`session.principal.id`). */
  readonly principalIds?: readonly string[];
  /**
   * Plan 159 Task 8: scopes the verified identity must hold for a call this rule otherwise matches.
   * A missing scope is a deny, independent of `outcome` and of whether OPA or Cedar is configured.
   */
  readonly scopes?: readonly string[];
  /** Conditions on the call's arguments; all must hold (at most 16). Tool rules only. */
  readonly when?: readonly GovernanceArgCondition[];
  /** The verified identity holds at least one of these scopes. Tool rules only; needs `identity`. */
  readonly scopesAny?: readonly string[];
  /** The verified identity is in at least one of these groups. Tool rules only; needs `identity`. */
  readonly groupsAny?: readonly string[];
  /** Model ids (exact, `request.model.model`). `on: "model"` rules only. */
  readonly models?: readonly string[];
  readonly outcome: GovernanceOutcome;
  /**
   * With `outcome: "approval"`: hold the call until these people approve it through the
   * `governance.approvals` service. No host answer releases it. Tool rules only; needs `identity`, and
   * cannot be combined with `opa` or `cedar`.
   */
  readonly approval?: PolicyApproval;
  readonly reason?: string;
  /**
   * Try this rule without enforcing it: it is skipped when the outcome is chosen, and its `scopes` are
   * not required. The first observe rule that matches is recorded beside the enforced decision, also
   * when OPA or Cedar supplies that decision.
   */
  readonly observe?: boolean;
}

export interface GovernanceOpaConfig {
  /** Base OPA URL, e.g. `https://opa:8181`. With `path`, the decision endpoint is `url + "/" + path`. */
  readonly url: string;
  /** Decision path, e.g. `v1/data/prism/allow`. Omitted means `url` is the full decision endpoint. */
  readonly path?: string;
  /** Ref-only request headers, resolved through `prism.credentials.resolve`. */
  readonly headers?: Readonly<Record<string, GovernanceSecretRef>>;
  readonly timeoutMs?: number;
  readonly policyId?: string;
  readonly policyVersion?: string;
  /**
   * The private endpoint the host trusts (plan 259 Task 2), passed to the adapter as its `SsrfPolicy`.
   * `allowedHostnames` is exact; a listed loopback host (a sidecar) may use plaintext `http:`. A
   * hostname that resolves to a private address also needs that address in `allowedCidrs`. Without
   * `ssrf`, a private or loopback endpoint is denied with `ERR_PRISM_OPA_SSRF_DENIED`.
   */
  readonly ssrf?: GovernanceOpaSsrfConfig;
  /**
   * Most cached decisions (plan 259 Task 4; default 1,024, `0` disables). Only a decision that carries
   * `expiresAt` is cached, keyed by the OPA input document, and each hit is still audited.
   */
  readonly cacheMaxEntries?: number;
  /** Longest a cached decision is served, in ms (default 60,000); never past the decision's `expiresAt`. */
  readonly cacheMaxAgeMs?: number;
  /**
   * Extra call facts to send to OPA. Off by default. The listed argument values leave the process to
   * the OPA endpoint; no other argument does.
   */
  readonly input?: PolicyInputOptions;
}

/** Cedar policies evaluated in process. Needs the optional peer `@cedar-policy/cedar-wasm`. */
export interface GovernanceCedarConfig {
  /** Absolute path of a Cedar policy file. Exactly one of `policiesPath` and `policies` is required. */
  readonly policiesPath?: string;
  /** Cedar policy text. */
  readonly policies?: string;
  /** Absolute path of a Cedar schema, as Cedar schema text or as JSON. */
  readonly schemaPath?: string;
  /** Absolute path of a JSON array of static Cedar entities. */
  readonly entitiesPath?: string;
  readonly policyId?: string;
  readonly policyVersion?: string;
  /** The call arguments policies may read. Effects and groups are always supplied. */
  readonly input?: Pick<PolicyInputOptions, "arguments">;
}

export interface GovernanceOpaSsrfConfig {
  /** Exact endpoint hostnames, at most 32. When set, no other host is allowed. */
  readonly allowedHostnames?: readonly string[];
  /** IP ranges (`10.0.0.0/8`, `fd00::/8`) the endpoint and its DNS answers may fall in, at most 32. */
  readonly allowedCidrs?: readonly string[];
}

export interface GovernanceAuditExportConfig {
  /** Page size for `governance.audit.export()` and `exporter()`. Default 100, which is also the most for `store: "service"`. */
  readonly pageSize?: number;
}

export interface GovernanceAuditConfig {
  /** `"service"` uses the ledger another package provides, such as a SQL store with `ledger: true`. */
  readonly store: "memory" | "file" | "service";
  /** Required for `store: "file"`. */
  readonly path?: string;
  /** The service that holds the ledger for `store: "service"`. Default `governance.ledger`. */
  readonly service?: string;
  /** Default `true` when `audit` is set: an append failure denies the call. */
  readonly required?: boolean;
  readonly export?: GovernanceAuditExportConfig;
}

/** Opt in to the non-tool decision points (roadmap §2.4). Both default to off. */
export interface GovernanceHooksConfig {
  readonly runInput?: boolean;
  readonly modelRequest?: boolean;
}

/**
 * Identity verification (plan 159 Task 8, roadmap §2.9).
 *
 * Governance never builds a verifier: the host installs one as a service, and `verifier` names which
 * one. Verification failure, expiry, revocation, or a tenant mismatch rejects the run in `run.input`;
 * a missing service fails `createAgent` with `missing_service`.
 */
export interface GovernanceIdentityConfig {
  /** `oidc`: a host-built OIDC/JWKS verifier. `service`: any `IdentityVerifier`. */
  readonly verifier: "oidc" | "service";
  /** Service name to consume. Defaults to `identity.verifier.oidc` for `oidc`, else `identity.verifier`. */
  readonly service?: string;
}

/** `hour`, `day` and `month` are UTC calendar windows. `ms` is a fixed length, counted from the epoch. */
export type GovernanceBudgetPeriod = "hour" | "day" | "month" | { readonly ms: number };

/** One spend or run cap per tenant, account or user. At least one of `maxCost`, `maxTotalTokens` and `maxRuns` is required. */
export interface GovernanceBudget {
  /** Unique in the list. Part of the stored key and of the refusal text. */
  readonly id: string;
  /** Who shares one counter. An account or user is counted inside its tenant. */
  readonly scope: "tenant" | "account" | "user";
  readonly window: GovernanceBudgetPeriod;
  readonly maxCost?: { readonly amount: number; readonly currency: string };
  readonly maxTotalTokens?: number;
  /** New runs. A steer, a resume, or a child run charged to its running parent (`RunOptions.chargeTo`) does not count. */
  readonly maxRuns?: number;
  /**
   * With `maxCost`, after a model call without a price in its currency. `"fail"` (default) denies further
   * requests until the window ends. `"warn"` counts its tokens only and writes a status note.
   */
  readonly unpriced?: "fail" | "warn";
  /** Limits the budget to these tenant ids and to these models, each written `provider/model`. */
  readonly appliesTo?: { readonly tenants?: readonly string[]; readonly models?: readonly string[] };
}

export interface GovernanceConfig {
  /** Default `"enforce"`. `identity` and `require` failures still refuse under `"observe"`. */
  readonly mode?: GovernanceMode;
  readonly default?: GovernanceDefault;
  readonly rules?: readonly GovernanceRule[];
  /** Cannot be combined with `cedar`. */
  readonly opa?: GovernanceOpaConfig;
  /** Plan 271 Task 4: Cedar policies in place of inline rules. Cannot be combined with `opa`. */
  readonly cedar?: GovernanceCedarConfig;
  readonly audit?: GovernanceAuditConfig;
  readonly hooks?: GovernanceHooksConfig;
  /** Plan 159 Task 7: the `createSecureAgent` guarantees, re-expressed as config. */
  readonly require?: GovernanceRequireConfig;
  /** Plan 159 Task 8: verify the session principal before each run. Off when absent. */
  readonly identity?: GovernanceIdentityConfig;
  /** Ref-only HMAC-SHA256 key (`env:` or `keyring:`) used by `governance.fieldPolicy` when a policy selects `tokenize`. */
  readonly tokenKey?: string;
  /** Spend and run caps per tenant, account or user. Apply whatever `hooks` says. */
  readonly budgets?: readonly GovernanceBudget[];
  /**
   * Where budgets count. `"service"` needs the `governance.budgets` service. Omitted, that service is used
   * when a package listed before governance provides it, else this agent's memory.
   */
  readonly budgetStore?: "memory" | "service";
}

const SECRET_REF_PATTERN = "^(env|keyring):[A-Za-z0-9_.\\-/]+$";

const secretRefSchema: JsonSchema = {
  type: "object",
  properties: {
    ref: { type: "string", pattern: SECRET_REF_PATTERN },
    prefix: { type: "string", maxLength: 64 },
  },
  required: ["ref"],
  additionalProperties: false,
};

const requireSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    principal: { type: "boolean" },
    ownership: { type: "boolean" },
  },
};

/** One JSON Pointer; its syntax is checked in `setup`. */
const pointerSchema: JsonSchema = { type: "string", minLength: 1, maxLength: 256 };

const conditionSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["arg"],
  properties: {
    arg: pointerSchema,
    equals: { description: "Any JSON value." },
    in: { type: "array", items: { description: "Any JSON value." }, minItems: 1, maxItems: 64 },
    prefix: { type: "string", minLength: 1, maxLength: 1024 },
    glob: { type: "string", minLength: 1, maxLength: 1024 },
    shellCommandPrefix: { type: "string", minLength: 1, maxLength: 1024 },
    exists: { type: "boolean" },
  },
};

const inputArgumentsSchema: JsonSchema = { type: "array", items: pointerSchema, maxItems: 32 };

const policyInputSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    effects: { type: "boolean" },
    arguments: inputArgumentsSchema,
    groups: { type: "boolean" },
  },
};

/** 100 years: the expiry stays a four-digit year, which is how timestamps are compared. */
const MAX_APPROVAL_EXPIRY_MS = 3_153_600_000_000;

const approvalSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["requirements"],
  properties: {
    requirements: {
      type: "array",
      minItems: 1,
      maxItems: APPROVAL_HARD_LIMITS.maxRequirements,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["role", "quorum"],
        properties: {
          role: { type: "string", minLength: 1, maxLength: APPROVAL_HARD_LIMITS.maxRoleBytes },
          quorum: { type: "integer", minimum: 1, maximum: APPROVAL_HARD_LIMITS.maxQuorum },
        },
      },
    },
    separateFromRequester: { type: "boolean" },
    expiresInMs: { type: "integer", minimum: 1, maximum: MAX_APPROVAL_EXPIRY_MS },
    delegationMaxDepth: { type: "integer", minimum: 0, maximum: APPROVAL_HARD_LIMITS.maxDelegationDepth },
  },
};

const ruleSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["outcome"],
  properties: {
    on: { type: "string", enum: ["tool", "run", "model"] },
    tools: { type: "array", items: { type: "string", minLength: 1, maxLength: 256 }, maxItems: 256 },
    effects: {
      type: "array",
      items: { type: "string", enum: ["read", "write", "execute", "network", "external"] },
      maxItems: 5,
    },
    principalKinds: { type: "array", items: { type: "string", minLength: 1, maxLength: 64 }, maxItems: 32 },
    principalIds: { type: "array", items: { type: "string", minLength: 1, maxLength: 256 }, maxItems: 64 },
    scopes: { type: "array", items: { type: "string", minLength: 1, maxLength: 512 }, maxItems: 64 },
    when: { type: "array", items: conditionSchema, minItems: 1, maxItems: 16 },
    scopesAny: { type: "array", items: { type: "string", minLength: 1, maxLength: 128 }, minItems: 1, maxItems: 64 },
    groupsAny: { type: "array", items: { type: "string", minLength: 1, maxLength: 128 }, minItems: 1, maxItems: 64 },
    models: { type: "array", items: { type: "string", minLength: 1, maxLength: 256 }, maxItems: 256 },
    outcome: { type: "string", enum: ["allow", "deny", "approval"] },
    approval: approvalSchema,
    reason: { type: "string", minLength: 1, maxLength: 512 },
    observe: { type: "boolean" },
  },
};

/**
 * The first rule field that cannot apply to the rule's kind, as a config path (`/rules/<i>/<field>`):
 * a tool field on a run or model rule, or `models` on a rule that is not a model rule. The schema cannot
 * express this cross-field check, so `setup` runs it and fails the load with `config_invalid`.
 */
export function invalidRuleField(rules: readonly GovernanceRule[]): string | undefined {
  for (const [index, rule] of rules.entries()) {
    const kind = rule.on ?? "tool";
    if (kind !== "tool") {
      const field = GOVERNANCE_TOOL_RULE_FIELDS.find((name) => rule[name] !== undefined);
      if (field) return `/rules/${index}/${field}`;
    }
    if (kind !== "model" && rule.models !== undefined) return `/rules/${index}/models`;
  }
  return undefined;
}

/** The first rule whose `approval` cannot work, as a config path and its problem. */
export function invalidRuleApproval(config: GovernanceConfig): { readonly path: string; readonly problem: string } | undefined {
  for (const [index, rule] of (config.rules ?? []).entries()) {
    if (rule.approval === undefined) continue;
    const path = `/rules/${index}/approval`;
    if (rule.outcome !== "approval") return { path, problem: 'needs "outcome": "approval"' };
    if (config.opa || config.cedar) return { path, problem: "has no effect when opa or cedar decides" };
    // Without a verified requester, nobody could be told apart from the person who asked.
    if (!config.identity) return { path, problem: "needs identity" };
    try {
      normalizeRequirements(rule.approval.requirements);
    } catch (error) {
      return { path, problem: `is invalid: ${(error as Error).message}` };
    }
  }
  return undefined;
}

/** 100 years: the window's end stays a four-digit year, as refusals write it. */
const MAX_BUDGET_WINDOW_MS = 3_153_600_000_000;

const budgetSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "scope", "window"],
  properties: {
    id: { type: "string", minLength: 1, maxLength: 128 },
    scope: { type: "string", enum: ["tenant", "account", "user"] },
    window: {
      oneOf: [
        { type: "string", enum: ["hour", "day", "month"] },
        {
          type: "object",
          additionalProperties: false,
          required: ["ms"],
          properties: { ms: { type: "integer", minimum: 1, maximum: MAX_BUDGET_WINDOW_MS } },
        },
      ],
    },
    maxCost: {
      type: "object",
      additionalProperties: false,
      required: ["amount", "currency"],
      properties: { amount: { type: "number", minimum: 0 }, currency: { type: "string", minLength: 1, maxLength: 16 } },
    },
    maxTotalTokens: { type: "integer", minimum: 0 },
    maxRuns: { type: "integer", minimum: 0 },
    unpriced: { type: "string", enum: ["fail", "warn"] },
    appliesTo: {
      type: "object",
      additionalProperties: false,
      properties: {
        tenants: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1 },
        models: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1 },
      },
    },
  },
};

/** The first budget that cannot work as written, as a config path and its problem. */
export function invalidBudget(budgets: readonly GovernanceBudget[]): { readonly path: string; readonly problem: string } | undefined {
  const ids = new Set<string>();
  for (const [index, budget] of budgets.entries()) {
    const path = `/budgets/${index}`;
    if (ids.has(budget.id)) return { path: `${path}/id`, problem: "is used by an earlier budget" };
    ids.add(budget.id);
    if (budget.maxCost === undefined && budget.maxTotalTokens === undefined && budget.maxRuns === undefined) {
      return { path, problem: "needs maxCost, maxTotalTokens or maxRuns" };
    }
    if (budget.unpriced !== undefined && budget.maxCost === undefined) return { path: `${path}/unpriced`, problem: "needs maxCost" };
    const models = budget.appliesTo?.models;
    if (models && budget.maxRuns !== undefined) {
      return { path: `${path}/appliesTo/models`, problem: "cannot be combined with maxRuns: a run is not tied to a model" };
    }
    const malformed = models?.findIndex((model) => !/^[^/]+\/./.test(model)) ?? -1;
    if (malformed >= 0) return { path: `${path}/appliesTo/models/${malformed}`, problem: 'must be written "provider/model"' };
  }
  return undefined;
}

/** The first malformed pointer in a policy input's `arguments`, as an index and its problem. */
export function invalidInputPointer(
  input: PolicyInputOptions | undefined,
): { readonly index: number; readonly problem: string } | undefined {
  for (const [index, pointer] of (input?.arguments ?? []).entries()) {
    const problem = pointerProblem(pointer);
    if (problem) return { index, problem };
  }
  return undefined;
}

/** Cloud metadata endpoints, which `opa.ssrf.allowedHostnames` may never name. */
const METADATA_HOSTS: ReadonlySet<string> = new Set([
  "metadata",
  "metadata.google.internal",
  "instance-data",
  "169.254.169.254",
  "fd00:ec2::254",
]);

/** The first `opa.ssrf.allowedHostnames` entry that names a metadata endpoint, as a config path. */
export function invalidOpaSsrfEntry(opa: GovernanceOpaConfig | undefined): string | undefined {
  const hosts = opa?.ssrf?.allowedHostnames ?? [];
  const index = hosts.findIndex((host) =>
    METADATA_HOSTS.has(
      host
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/g, "")
        .replace(/\.$/, ""),
    ),
  );
  return index < 0 ? undefined : `/opa/ssrf/allowedHostnames/${index}`;
}

const identitySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["verifier"],
  properties: {
    verifier: { type: "string", enum: ["oidc", "service"] },
    service: { type: "string", minLength: 1, maxLength: 128 },
  },
};

export const governanceConfigSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    mode: { "x-prism-authority": true, type: "string", enum: ["enforce", "observe"], default: "enforce" },
    default: { "x-prism-authority": true, type: "string", enum: ["allow", "deny"], default: "deny" },
    rules: { "x-prism-authority": true, type: "array", items: ruleSchema, maxItems: 500, default: [] },
    opa: {
      "x-prism-authority": true,
      examples: [{ url: "https://opa.internal:8181" }],
      type: "object",
      additionalProperties: false,
      required: ["url"],
      properties: {
        url: { type: "string", minLength: 1, maxLength: 2048 },
        path: { type: "string", minLength: 1, maxLength: 1024 },
        headers: {
          type: "object",
          additionalProperties: secretRefSchema,
        },
        timeoutMs: { type: "integer", minimum: 1, maximum: 30_000 },
        policyId: { type: "string", minLength: 1, maxLength: 512 },
        policyVersion: { type: "string", minLength: 1, maxLength: 256 },
        ssrf: {
          type: "object",
          additionalProperties: false,
          properties: {
            allowedHostnames: { type: "array", items: { type: "string", minLength: 1, maxLength: 253 }, maxItems: 32 },
            allowedCidrs: { type: "array", items: { type: "string", minLength: 1, maxLength: 64 }, maxItems: 32 },
          },
        },
        cacheMaxEntries: { type: "integer", minimum: 0 },
        cacheMaxAgeMs: { type: "integer", minimum: 0 },
        input: policyInputSchema,
      },
    },
    cedar: {
      "x-prism-authority": true,
      examples: [{ policiesPath: "/etc/prism/policy.cedar" }],
      type: "object",
      additionalProperties: false,
      properties: {
        policiesPath: { type: "string", minLength: 1, maxLength: 4096 },
        policies: { type: "string", minLength: 1, maxLength: 1_048_576 },
        schemaPath: { type: "string", minLength: 1, maxLength: 4096 },
        entitiesPath: { type: "string", minLength: 1, maxLength: 4096 },
        policyId: { type: "string", minLength: 1, maxLength: 128 },
        policyVersion: { type: "string", minLength: 1, maxLength: 64 },
        input: { type: "object", additionalProperties: false, properties: { arguments: inputArgumentsSchema } },
      },
    },
    audit: {
      "x-prism-authority": true,
      examples: [{ store: "memory" }],
      type: "object",
      additionalProperties: false,
      required: ["store"],
      properties: {
        store: { type: "string", enum: ["memory", "file", "service"] },
        path: { type: "string", minLength: 1, maxLength: 4096 },
        service: { type: "string", minLength: 1, maxLength: 256 },
        required: { type: "boolean" },
        export: {
          type: "object",
          additionalProperties: false,
          properties: { pageSize: { type: "integer", minimum: 1, maximum: 500 } },
        },
      },
    },
    hooks: {
      "x-prism-authority": true,
      examples: [{}],
      type: "object",
      additionalProperties: false,
      properties: {
        runInput: { type: "boolean" },
        modelRequest: { type: "boolean" },
      },
    },
    require: { ...requireSchema, "x-prism-authority": true, examples: [{}] },
    identity: { ...identitySchema, "x-prism-authority": true, examples: [{ verifier: "oidc" }] },
    tokenKey: {
      "x-prism-authority": true,
      "x-prism-secret": true,
      type: "string",
      examples: ["keyring:governance-token-key"],
    },
    budgets: { "x-prism-authority": true, type: "array", items: budgetSchema, default: [] },
    budgetStore: { "x-prism-authority": true, type: "string", enum: ["memory", "service"], examples: ["memory"] },
  },
};
