import type { JsonObject, JsonValue } from "./contracts.js";

/**
 * The kernel's one set of JSON clone, merge, freeze and safe-key helpers (plan 256 Task 18).
 * Internal: not on a public subpath. Every clone and merge rejects `__proto__`, `prototype` and
 * `constructor` keys, the strictest rule the former copies applied.
 */

const UNSAFE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** False for `__proto__`, `prototype` and `constructor`. */
export function isSafeKey(key: string): boolean {
  return !UNSAFE_KEYS.has(key);
}

export function assertSafeKey(key: string, path: string): void {
  if (!isSafeKey(key)) throw new Error(`${path} uses forbidden JSON key: ${key}`);
}

/** An object whose prototype is `Object.prototype` or `null`: not an array, class instance or `null`. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** A deep copy of arrays and plain objects; throws on an unsafe key. Scalars are returned as is. */
export function cloneJson<T extends JsonValue>(value: T, path = "value"): T {
  if (Array.isArray(value)) return value.map((entry, index) => cloneJson(entry, `${path}[${index}]`)) as T;
  if (!isPlainObject(value)) return value;
  const result: Record<string, JsonValue> = {};
  for (const [key, entry] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    assertSafeKey(key, childPath);
    result[key] = cloneJson(entry as JsonValue, childPath);
  }
  return result as T;
}

/** Deep-merges plain objects; arrays and scalars in `override` replace. Returns a fresh value; throws on an unsafe key. */
export function mergeJson(base: JsonObject, override: JsonObject, path = "config"): JsonObject {
  const result: Record<string, JsonValue> = cloneJson(base, path);
  for (const [key, value] of Object.entries(override)) {
    const childPath = `${path}.${key}`;
    assertSafeKey(key, childPath);
    const current = result[key];
    result[key] =
      isPlainObject(current) && isPlainObject(value)
        ? mergeJson(current as JsonObject, value as JsonObject, childPath)
        : cloneJson(value, childPath);
  }
  return result;
}

/** Freezes `value` and everything reachable from it; an already-frozen object is left as is (cycle-safe). */
export function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const entry of Object.values(value)) deepFreeze(entry);
  }
  return value;
}
