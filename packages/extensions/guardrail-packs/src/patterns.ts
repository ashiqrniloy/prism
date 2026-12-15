/**
 * The one pattern compile path (plan 259 Task 14). `tool_call` rules and content rules both compile a
 * rule `pattern` here, under one byte bound; `global` is the content stages' copy (`redact` replaces
 * every match), and a `tool_call` rule tests once, so its copy drops `g` and `y`.
 */
import { GuardrailPackError } from "./packs/errors.js";

/** Largest pattern source a rule may carry, in UTF-8 bytes. A config-shape limit, not a runtime budget. */
export const MAX_PATTERN_BYTES = 4 * 1024;

/** Compiles a rule pattern; `where` names the rule in the `GuardrailPackError` an invalid one throws. */
export function compilePattern(where: string, pattern: string | RegExp, global: boolean): RegExp {
  const flags = (source: string) => `${source.replace(/[gy]/g, "")}${global ? "g" : ""}`;
  if (pattern instanceof RegExp) return new RegExp(pattern.source, flags(pattern.flags));
  if (typeof pattern !== "string" || !pattern) throw new GuardrailPackError(`${where} pattern must be a non-empty string or RegExp`);
  if (new TextEncoder().encode(pattern).length > MAX_PATTERN_BYTES) {
    throw new GuardrailPackError(`${where} pattern exceeds ${MAX_PATTERN_BYTES} bytes`);
  }
  try {
    return new RegExp(pattern, flags(""));
  } catch (error) {
    throw new GuardrailPackError(`${where} has an invalid pattern`, { cause: error });
  }
}
