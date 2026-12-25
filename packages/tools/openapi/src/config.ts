import type { JsonSchema } from "@arnilo/prism";

import type { OpenApiLimits } from "./limits.js";

/** One OpenAPI 3.0.x or 3.1.x document the package compiles into tools. */
export interface ToolsOpenapiSpecConfig {
  /** Tool-name prefix: every operation compiles as `<id>_<operationId>`. */
  readonly id: string;
  /** Path to a local JSON document, or an `https:` URL fetched once at setup through pinned fetch. */
  readonly source: string;
  /** Allow an `http:` `source` on a loopback host (a local dev server). Default false: `http:` is refused. */
  readonly allowHttp?: boolean;
  /** Pinned base URL. Required with `headers` or `security`. Otherwise falls back to the document's first absolute server URL. */
  readonly baseUrl?: string;
  /** Header name → `env:NAME` or `keyring:NAME`. Resolved per request; a literal fails config validation. */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * `components.securitySchemes` name → `env:NAME` or `keyring:NAME`. The document says where each
   * credential goes; an operation whose requirements are not covered fails its call before any request.
   */
  readonly security?: Readonly<Record<string, string>>;
  /** Send the core Idempotency-Key on mutating requests when available. Default false. */
  readonly idempotencyKeyHeader?: boolean;
  /** Allow-listed operationIds. Omit to compile every operation the document declares. */
  readonly include?: readonly string[];
  /** operationIds to skip; applied after `include`. */
  readonly exclude?: readonly string[];
}

/** Validated `packageConfig` for `@arnilo/prism-tools/openapi`. */
export interface ToolsOpenapiConfig {
  /** Required; an empty list registers nothing and notes why. */
  readonly specs?: readonly ToolsOpenapiSpecConfig[];
  /** Byte, retry, pagination, and body bounds shared by every spec. */
  readonly limits?: OpenApiLimits;
}

const secretString: JsonSchema = {
  type: "string",
  minLength: 1,
  maxLength: 4096,
  pattern: "^(env|keyring):",
  "x-prism-secret": true,
};

const limitProperties: Readonly<Record<string, JsonSchema>> = {
  maxDocumentBytes: { type: "number", minimum: 1 },
  maxOperations: { type: "number", minimum: 1 },
  maxSchemaDepth: { type: "number", minimum: 1 },
  maxRefs: { type: "number", minimum: 1 },
  maxSchemaBytes: { type: "number", minimum: 1 },
  maxBodyBytes: { type: "number", minimum: 1 },
  maxResponseBytes: { type: "number", minimum: 1 },
  maxPages: { type: "number", minimum: 1 },
  maxPaginationItems: { type: "number", minimum: 1 },
  maxRetries: { type: "number", minimum: 0 },
  maxRetryAfterMs: { type: "number", minimum: 1 },
};

/**
 * The config schema. `specs` is deliberately not declared `required`: a required field with no
 * default would fail package conformance, so `setup` checks it and names the field instead.
 * `headers` and `security` values are ref-only secret fields; a literal fails validation.
 */
export const toolsOpenapiConfigSchema: JsonSchema = {
  type: "object",
  properties: {
    specs: {
      "x-prism-authority": true,
      examples: [[]],
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$" },
          source: { type: "string", minLength: 1, maxLength: 4096 },
          allowHttp: { type: "boolean" },
          baseUrl: { type: "string", minLength: 1, maxLength: 4096 },
          headers: { type: "object", additionalProperties: secretString },
          security: { type: "object", additionalProperties: secretString },
          idempotencyKeyHeader: { type: "boolean" },
          include: { type: "array", items: { type: "string", minLength: 1 } },
          exclude: { type: "array", items: { type: "string", minLength: 1 } },
        },
      },
    },
    limits: { type: "object", properties: limitProperties },
  },
};
