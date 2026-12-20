import type { JsonSchema, ToolCapabilityKind } from "@arnilo/prism";
import type { GovernanceRequireConfig } from "./require.js";

/** Inline rule outcome. `approval` becomes `tool.call` `{ ask }` (kernel inline confirm or suspend). */
export type GovernanceOutcome = "allow" | "deny" | "approval";

/** Outcome when no rule matches and OPA is not configured. Roadmap §2.9: deny by default. */
export type GovernanceDefault = "allow" | "deny";

/** A ref-only header. A literal value fails validation (security: no inline secrets). */
export interface GovernanceSecretRef {
  readonly ref: string;
  readonly prefix?: string;
}

/** The decision point a rule applies to: `tool.call`, `run.input`, or `model.request`. */
export type GovernanceRuleKind = "tool" | "run" | "model";

/** Fields that describe a tool call; a rule with `on: "run"` or `on: "model"` may not set them. */
export const GOVERNANCE_TOOL_RULE_FIELDS = ["tools", "effects", "scopes"] as const;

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
   * A missing scope is a deny, independent of `outcome` and of whether OPA is configured.
   */
  readonly scopes?: readonly string[];
  /** Model ids (exact, `request.model.model`). `on: "model"` rules only. */
  readonly models?: readonly string[];
  readonly outcome: GovernanceOutcome;
  readonly reason?: string;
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
}

export interface GovernanceOpaSsrfConfig {
  /** Exact endpoint hostnames, at most 32. When set, no other host is allowed. */
  readonly allowedHostnames?: readonly string[];
  /** IP ranges (`10.0.0.0/8`, `fd00::/8`) the endpoint and its DNS answers may fall in, at most 32. */
  readonly allowedCidrs?: readonly string[];
}

export interface GovernanceAuditExportConfig {
  /** Page size for `governance.audit.export()`. Defaults to the frozen policy limit. */
  readonly pageSize?: number;
}

export interface GovernanceAuditConfig {
  readonly store: "memory" | "file";
  /** Required for `store: "file"`. */
  readonly path?: string;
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

export interface GovernanceConfig {
  readonly default?: GovernanceDefault;
  readonly rules?: readonly GovernanceRule[];
  readonly opa?: GovernanceOpaConfig;
  readonly audit?: GovernanceAuditConfig;
  readonly hooks?: GovernanceHooksConfig;
  /** Plan 159 Task 7: the `createSecureAgent` guarantees, re-expressed as config. */
  readonly require?: GovernanceRequireConfig;
  /** Plan 159 Task 8: verify the session principal before each run. Off when absent. */
  readonly identity?: GovernanceIdentityConfig;
  /** Ref-only HMAC-SHA256 key (`env:` or `keyring:`) used by `governance.fieldPolicy` when a policy selects `tokenize`. */
  readonly tokenKey?: string;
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
    models: { type: "array", items: { type: "string", minLength: 1, maxLength: 256 }, maxItems: 256 },
    outcome: { type: "string", enum: ["allow", "deny", "approval"] },
    reason: { type: "string", minLength: 1, maxLength: 512 },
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
      },
    },
    audit: {
      "x-prism-authority": true,
      examples: [{ store: "memory" }],
      type: "object",
      additionalProperties: false,
      required: ["store"],
      properties: {
        store: { type: "string", enum: ["memory", "file"] },
        path: { type: "string", minLength: 1, maxLength: 4096 },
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
  },
};
