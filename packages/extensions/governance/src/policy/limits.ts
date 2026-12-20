import { PolicyError } from "./errors.js";
import type { PolicyLimits, ResolvedPolicyLimits } from "./types.js";

/** Defaults; `resolvePolicyLimits(input)` takes the host's values, which are the cap. */
export const DEFAULT_POLICY_LIMITS: ResolvedPolicyLimits = {
  maxDecisionBytes: 8 * 1024,
  maxReasonBytes: 1024,
  maxEvidenceRefBytes: 1024,
  maxEvidenceRefs: 16,
  maxExportPageSize: 100,
  maxIdBytes: 128,
  maxPolicyIdBytes: 128,
  maxPolicyVersionBytes: 64,
  maxTargetBytes: 256,
};

export function resolvePolicyLimits(input: PolicyLimits = {}): ResolvedPolicyLimits {
  const out = {} as Record<keyof ResolvedPolicyLimits, number>;
  for (const key of Object.keys(DEFAULT_POLICY_LIMITS) as (keyof ResolvedPolicyLimits)[]) {
    const value = input[key] ?? DEFAULT_POLICY_LIMITS[key];
    // Host-set: the host's value is the cap (plan 239 Task 5).
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new PolicyError(`${key} must be a positive safe integer`, "ERR_PRISM_POLICY_LIMITS");
    }
    out[key] = value;
  }
  return out as unknown as ResolvedPolicyLimits;
}

/** UTF-8 byte length of a string, or of a non-string's JSON encoding. */
export function utf8Bytes(value: unknown): number {
  return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
}

/** The error codes a `boundedText` caller throws: one for a missing or blank value, one for an oversized one. */
export interface BoundedTextCodes {
  readonly empty: string;
  readonly size: string;
}

/** A non-blank string of at most `maxBytes` UTF-8 bytes, or a `PolicyError` carrying the caller's code. */
export function boundedText(value: unknown, label: string, maxBytes: number, codes: BoundedTextCodes): string {
  if (typeof value !== "string" || !value.trim()) throw new PolicyError(`${label} required`, codes.empty);
  if (utf8Bytes(value) > maxBytes) throw new PolicyError(`${label} exceeds ${maxBytes} bytes`, codes.size);
  return value;
}
