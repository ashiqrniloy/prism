import { type JsonObject, mergeConfigLayers, type SecretRedactor } from "@arnilo/prism";
import { MemoryAbortError, MemoryLimitError, MemoryScopeError, MemoryValidationError } from "./errors.js";
import type { MemoryScope, ScopeMarkKey } from "./types.js";

export function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new MemoryAbortError();
}

export function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new MemoryValidationError(`${label} must be a non-empty string`);
  }
  return value;
}

/** The largest JSON value one scope mark holds (plan 221 Task 2). */
export const HARD_SCOPE_MARK_BYTES = 4_096;

/** A validated scope-mark key: tenant, resource and a 1-128 character name. */
export function scopeMarkArgs(key: ScopeMarkKey): [string, string, string] {
  const name = requireNonEmptyString(key.name, "mark name");
  if (name.length > 128) throw new MemoryValidationError("mark name must be at most 128 characters");
  return [requireNonEmptyString(key.tenantId, "tenantId"), requireNonEmptyString(key.resourceId, "resourceId"), name];
}

/** A scope mark's value as JSON text, refused past {@link HARD_SCOPE_MARK_BYTES}. */
export function encodeScopeMark(value: unknown): string {
  const text = JSON.stringify(value);
  if (text === undefined) throw new MemoryValidationError("mark value must be JSON");
  if (new TextEncoder().encode(text).byteLength > HARD_SCOPE_MARK_BYTES) {
    throw new MemoryLimitError(`mark value exceeds ${HARD_SCOPE_MARK_BYTES} bytes`);
  }
  return text;
}

export function requireScope(scope: MemoryScope, requireThread = false): Required<MemoryScope> | MemoryScope {
  const tenantId = requireNonEmptyString(scope.tenantId, "tenantId");
  const resourceId = requireNonEmptyString(scope.resourceId, "resourceId");
  if (requireThread) {
    const threadId = requireNonEmptyString(scope.threadId, "threadId");
    return { tenantId, resourceId, threadId };
  }
  if (scope.threadId !== undefined) {
    return { tenantId, resourceId, threadId: requireNonEmptyString(scope.threadId, "threadId") };
  }
  return { tenantId, resourceId };
}

export function scopeKey(scope: MemoryScope): string {
  const base = `${scope.tenantId}\0${scope.resourceId}`;
  return scope.threadId === undefined ? `${base}\0` : `${base}\0${scope.threadId}`;
}

export function assertSameScope(expected: MemoryScope, actual: MemoryScope, label: string): void {
  if (expected.tenantId !== actual.tenantId || expected.resourceId !== actual.resourceId) {
    throw new MemoryScopeError(`${label} crossed tenant/resource boundary`);
  }
  if (expected.threadId !== undefined && expected.threadId !== actual.threadId) {
    throw new MemoryScopeError(`${label} crossed thread boundary`);
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function assertSafeJsonKey(key: string): void {
  if (key === "__proto__" || key === "prototype" || key === "constructor") {
    throw new MemoryValidationError(`Forbidden JSON key: ${key}`);
  }
}

export function cloneJsonObject(value: JsonObject): JsonObject {
  return structuredClone(value);
}

/**
 * Deep-merge `patch` over `base`. Delegates to the core config merger (plan 070 Task 11)
 * so JSON-only traversal, unsafe-key rejection (`__proto__`/`prototype`/`constructor`,
 * path-qualified at every depth) and cloning live in one implementation: patch values are
 * cloned, so the result never aliases the caller's patch. Failures are re-wrapped as
 * `MemoryValidationError` to keep this module's error taxonomy (`code: "validation"`).
 */
export function mergeJsonObjects(base: JsonObject, patch: JsonObject): JsonObject {
  try {
    return mergeConfigLayers([
      { name: "memory value", config: base },
      { name: "memory patch", config: patch },
    ]);
  } catch (error) {
    throw new MemoryValidationError(error instanceof Error ? error.message : "Invalid memory value");
  }
}

export function byteLengthOfJson(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export function assertByteLimit(value: unknown, maxBytes: number, label: string): void {
  const size = byteLengthOfJson(value);
  if (size > maxBytes) throw new MemoryLimitError(`${label} exceeds ${maxBytes} bytes (${size})`);
}

export function assertTextLimit(text: string, maxChars: number, label: string): void {
  if (text.length > maxChars) throw new MemoryLimitError(`${label} exceeds ${maxChars} characters`);
}

export function redactJson<T>(value: T, redactor?: SecretRedactor): T {
  return redactor ? redactor.redact(value) : value;
}

export function assertFiniteVector(value: unknown, label: string, expectedLength?: number): asserts value is readonly number[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new MemoryValidationError(`${label} must be a non-empty finite number array`);
  }
  if (expectedLength !== undefined && value.length !== expectedLength) {
    throw new MemoryValidationError(`${label} length ${value.length}, expected ${expectedLength}`);
  }
  for (const entry of value) {
    if (typeof entry !== "number" || !Number.isFinite(entry)) {
      throw new MemoryValidationError(`${label} must contain only finite numbers`);
    }
  }
}

/**
 * A stored record's embedding: finite (and `expectedLength` wide when given), or empty for a
 * lexical-only record, which must then carry no `embedderId`.
 */
export function assertRecordEmbedding(
  record: { readonly embedding: unknown; readonly embedderId?: string },
  expectedLength?: number,
): void {
  if (Array.isArray(record.embedding) && record.embedding.length === 0) {
    if (record.embedderId !== undefined) throw new MemoryValidationError("embedding is empty but embedderId is set");
    return;
  }
  assertFiniteVector(record.embedding, "embedding", expectedLength);
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return Number.NEGATIVE_INFINITY;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) return Number.NEGATIVE_INFINITY;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function chunkArray<T>(items: readonly T[], size: number): T[][] {
  if (size <= 0) throw new MemoryValidationError("chunk size must be positive");
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export function latestUserText(messages: readonly { readonly role: string; readonly content: readonly unknown[] }[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.role !== "user") continue;
    const text = contentToText(message.content);
    if (text.trim()) return text;
  }
  return undefined;
}

export function contentToText(content: readonly unknown[]): string {
  const parts: string[] = [];
  for (const block of content) {
    if (!isPlainObject(block)) continue;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}
