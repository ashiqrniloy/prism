import type { JsonObject } from "@arnilo/prism";
import { WorkToolError } from "./errors.js";

/**
 * Connector argument readers, one definition for every adapter and tool. A required string is a
 * non-empty string. An optional string that is `undefined` or `""` is absent (models send `""` for
 * an optional field they mean to leave out); any other non-string is `ERR_PRISM_WORK_INPUT`.
 */
export function reqString(args: JsonObject, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || !value) throw new WorkToolError("ERR_PRISM_WORK_INPUT", `${key} must be a non-empty string`);
  return value;
}

export function optString(args: JsonObject, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string") throw new WorkToolError("ERR_PRISM_WORK_INPUT", `${key} must be a string`);
  return value;
}

/** An optional integer given as a decimal string, from 1 to `maximum` (no upper bound when undefined). */
export function optInteger(args: JsonObject, key: string, maximum?: number): number | undefined {
  const value = optString(args, key);
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || (maximum !== undefined && number > maximum)) {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", `${key} must be an integer from 1 to ${maximum ?? Number.MAX_SAFE_INTEGER}`);
  }
  return number;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
