import type { TelemetryFieldPolicy } from "./instrumentation.js";

/** Attribute-path rules as JSON: `drop` removes an attribute, `hash` replaces its string value with a token. */
export interface ObservabilityFieldPolicyConfig {
  /** Exact attribute paths, or a prefix ending in `*` (for example `prism.*`). */
  readonly drop?: readonly string[];
  readonly hash?: readonly string[];
}

export type OtlpProtocol = "http/protobuf" | "http/json";
export type OtlpSignal = "traces" | "metrics";

export interface ObservabilityExportConfig {
  readonly otlp: {
    /** The collector's base URL; `/v1/traces` and `/v1/metrics` are appended. `https:`, or `http:` to a loopback host. */
    readonly endpoint: string;
    /** Request headers. `ref` is an `env:` or `keyring:` ref, read again for each request. */
    readonly headers?: Readonly<Record<string, { readonly ref: string; readonly prefix?: string }>>;
    /** Default `http/protobuf`. */
    readonly protocol?: OtlpProtocol;
    /** Default both. A signal left out still goes to the SDK the host registers. */
    readonly signals?: readonly OtlpSignal[];
  };
  /** How long `agent.dispose()` waits for the last export; then it closes the connections. Default 5,000. */
  readonly shutdownTimeoutMs?: number;
}

export const DEFAULT_MAX_CONTENT_EVENT_BYTES = 8_192;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;

export interface ObservabilityConfig {
  readonly serviceName?: string;
  /**
   * `none` (default) adds no model-derived attributes. `metadata` adds token counts, cost, stop reasons and what the
   * provider's response named. `redacted` also exports message text and tool arguments and results, after the agent's
   * redactor. That removes known secret values, not personal data.
   */
  readonly content?: "none" | "metadata" | "redacted";
  /** The most JSON bytes one content attribute carries. Default 8,192. Used with `content: "redacted"` only. */
  readonly maxContentEventBytes?: number;
  readonly fieldPolicy?: ObservabilityFieldPolicyConfig;
  readonly metrics?: boolean;
  /** `tenant: true` labels the `prism.cost` metric with the session's tenant id, which can be sensitive and adds one series per tenant. */
  readonly metricLabels?: { readonly tenant?: boolean };
  /** Sends spans and metrics to an OTLP collector itself, instead of through the SDK the host registers. */
  readonly export?: ObservabilityExportConfig;
  readonly enabled?: boolean;
  /**
   * `true` injects the current span as a W3C `traceparent`/`tracestate` into the outgoing provider
   * request headers, so a gateway or proxy can join its spans to this run's trace. Default `false`.
   */
  readonly propagateTraceContext?: boolean;
  /**
   * Dotted paths into `Usage.metadata` whose scalars are exported as `prism.usage.<path>` on the chat
   * span. An explicit allowlist: nothing is exported by default, and `fieldPolicy` still applies.
   */
  readonly usageMetadata?: readonly string[];
}

const pathList = { type: "array", items: { type: "string", minLength: 1, maxLength: 200 }, maxItems: 64 } as const;

const headerSchema = {
  type: "object",
  properties: { ref: { type: "string", "x-prism-secret": true }, prefix: { type: "string", maxLength: 64 } },
  required: ["ref"],
  additionalProperties: false,
} as const;

export const observabilityConfigSchema = {
  type: "object",
  properties: {
    serviceName: { type: "string", minLength: 1, maxLength: 128 },
    content: { type: "string", enum: ["none", "metadata", "redacted"], default: "none", "x-prism-authority": true },
    maxContentEventBytes: { type: "integer", minimum: 1, default: DEFAULT_MAX_CONTENT_EVENT_BYTES, "x-prism-authority": true },
    fieldPolicy: {
      type: "object",
      properties: { drop: pathList, hash: pathList },
      additionalProperties: false,
      "x-prism-authority": true,
      examples: [{ drop: ["prism.session_id"] }],
    },
    metrics: { type: "boolean" },
    metricLabels: {
      type: "object",
      properties: { tenant: { type: "boolean" } },
      additionalProperties: false,
      "x-prism-authority": true,
      examples: [{ tenant: true }],
    },
    export: {
      type: "object",
      properties: {
        otlp: {
          type: "object",
          properties: {
            endpoint: { type: "string", minLength: 1, maxLength: 2048 },
            headers: { type: "object", additionalProperties: headerSchema },
            protocol: { type: "string", enum: ["http/protobuf", "http/json"] },
            signals: { type: "array", items: { type: "string", enum: ["traces", "metrics"] }, minItems: 1, maxItems: 2 },
          },
          required: ["endpoint"],
          additionalProperties: false,
        },
        // A longer timer would overflow and fire at once.
        shutdownTimeoutMs: { type: "integer", minimum: 1, maximum: 2_147_483_647 },
      },
      required: ["otlp"],
      additionalProperties: false,
      "x-prism-authority": true,
      examples: [{ otlp: { endpoint: "https://otel.example.com" } }],
    },
    enabled: { type: "boolean" },
    propagateTraceContext: { type: "boolean" },
    usageMetadata: {
      type: "array",
      items: { type: "string", minLength: 1, maxLength: 128 },
      maxItems: 32,
      "x-prism-authority": true,
      examples: [["litellm.callId"]],
    },
  },
  additionalProperties: false,
} as const;

const matches = (rules: readonly string[] | undefined, path: string) =>
  rules?.some((rule) => (rule.endsWith("*") ? path.startsWith(rule.slice(0, -1)) : rule === path)) ?? false;

/** Maps the JSON rules onto the function-valued policy the instrumentation applies per attribute. */
export function toFieldPolicy(config: ObservabilityFieldPolicyConfig | undefined): TelemetryFieldPolicy | undefined {
  if (!config || (!config.drop?.length && !config.hash?.length)) return undefined;
  return ({ path }) => {
    if (matches(config.drop, path)) return { action: "deny", reason: "fieldPolicy.drop" };
    if (matches(config.hash, path)) return { action: "tokenize", reason: "fieldPolicy.hash" };
    return { action: "allow" };
  };
}
