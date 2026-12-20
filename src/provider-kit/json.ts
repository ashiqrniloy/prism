import type { JsonObject } from "../contracts.js";

/** True for a non-null, non-array object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The value when it is a non-empty string, else `undefined`. */
export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Copies `value` without its `undefined` fields (and, with `dropEmptyArrays`, without its empty arrays). */
export function cleanObject(value: Record<string, unknown>, options: { readonly dropEmptyArrays?: boolean } = {}): JsonObject {
  return Object.fromEntries(
    Object.entries(value).filter(
      ([, item]) => item !== undefined && !(options.dropEmptyArrays === true && Array.isArray(item) && item.length === 0),
    ),
  ) as JsonObject;
}
