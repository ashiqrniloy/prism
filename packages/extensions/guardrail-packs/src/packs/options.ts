/** Option readers shared by the content packs (plan 237 Task 2). Unknown keys and bad values fail closed. */

import type { ContentAction, ContentStage } from "../content.js";
import type { GuardrailRuleAction } from "../contracts.js";
import { GuardrailPackError } from "./errors.js";

/** The coding package's file-mutating tools that name their files in arguments; `apply_patch` names them in its diff. */
export const MUTATING_TOOLS = ["write", "edit", "delete", "move", "notebook_edit", "rename_symbol"] as const;

export function assertKnownOptions(pack: string, options: Readonly<Record<string, unknown>>, known: readonly string[]): void {
  for (const key of Object.keys(options)) {
    if (!known.includes(key)) throw new GuardrailPackError(`${pack} has unknown option "${key}"; known options: ${known.join(", ")}`);
  }
}

export function readSubset<T extends string>(
  pack: string,
  key: string,
  value: unknown,
  allowed: readonly T[],
  fallback: readonly T[],
): readonly T[] {
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || value.length === 0 || value.length > allowed.length) {
    throw new GuardrailPackError(`${pack} options.${key} must be a non-empty array of: ${allowed.join(", ")}`);
  }
  const out: T[] = [];
  for (const item of value) {
    if (!allowed.includes(item as T))
      throw new GuardrailPackError(`${pack} options.${key} has unknown value "${String(item)}"; allowed: ${allowed.join(", ")}`);
    if (!out.includes(item as T)) out.push(item as T);
  }
  return out;
}

export function readContentAction(pack: string, value: unknown, fallback: ContentAction): ContentAction & GuardrailRuleAction {
  if (value === undefined) return fallback;
  if (value !== "deny" && value !== "redact" && value !== "flag") {
    throw new GuardrailPackError(`${pack} options.action must be "deny", "redact", or "flag"`);
  }
  return value;
}

/**
 * The `entropy` option of the secret packs, as the detectors its rule names: the known shapes always,
 * the entropy detectors on request. The cued detector comes first, so a token both match reads as cued.
 */
export function readSecretDetectors(pack: string, value: unknown): readonly string[] {
  if (value === undefined || value === "off") return ["secret"];
  if (value === "cued") return ["secret", "secret-entropy-cued"];
  if (value === "all") return ["secret", "secret-entropy-cued", "secret-entropy"];
  throw new GuardrailPackError(`${pack} options.entropy must be "off", "cued", or "all"`);
}

export const CONTENT_STAGES: readonly ContentStage[] = ["input", "output", "tool_result"];
