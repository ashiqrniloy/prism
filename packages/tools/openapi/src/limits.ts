import { OpenApiToolError } from "./errors.js";

export interface OpenApiLimits {
  readonly maxDocumentBytes?: number;
  readonly maxOperations?: number;
  readonly maxSchemaDepth?: number;
  readonly maxRefs?: number;
  /** Serialized bytes of one operation's compiled argument schema. */
  readonly maxSchemaBytes?: number;
  readonly maxBodyBytes?: number;
  readonly maxResponseBytes?: number;
  readonly maxPages?: number;
  readonly maxPaginationItems?: number;
  readonly maxRetries?: number;
  /** Longest wait before a retry, in ms. A response whose `Retry-After` asks for more is returned at once. Default 30,000. */
  readonly maxRetryAfterMs?: number;
}

export interface ResolvedOpenApiLimits {
  readonly maxDocumentBytes: number;
  readonly maxOperations: number;
  readonly maxSchemaDepth: number;
  readonly maxRefs: number;
  readonly maxSchemaBytes: number;
  readonly maxBodyBytes: number;
  readonly maxResponseBytes: number;
  readonly maxPages: number;
  readonly maxPaginationItems: number;
  readonly maxRetries: number;
  readonly maxRetryAfterMs: number;
}

export const DEFAULT_OPENAPI_LIMITS: ResolvedOpenApiLimits = {
  maxDocumentBytes: 2 * 1024 * 1024,
  maxOperations: 256,
  maxSchemaDepth: 32,
  maxRefs: 1024,
  maxBodyBytes: 1024 * 1024,
  maxResponseBytes: 1024 * 1024,
  maxPages: 20,
  maxPaginationItems: 1000,
  maxRetries: 0,
  maxSchemaBytes: 256 * 1024,
  maxRetryAfterMs: 30_000,
};

export function resolveOpenApiLimits(input: OpenApiLimits = {}): ResolvedOpenApiLimits {
  const resolved = { ...DEFAULT_OPENAPI_LIMITS, ...input };
  for (const [key, value] of Object.entries(resolved)) {
    const min = key === "maxRetries" ? 0 : 1;
    if (!Number.isSafeInteger(value) || value < min) {
      throw new OpenApiToolError("ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS", `openapi limit ${key} must be a safe integer >= ${min}`);
    }
  }
  return resolved;
}
