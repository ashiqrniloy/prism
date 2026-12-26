// Shared by the handler and the browser renderer, so it uses no `Buffer` and imports no schema library.
import { AgUiError } from "./errors.js";
import type { ResolvedAgUiLimits } from "./limits.js";

const encoder = new TextEncoder();

export function utf8Bytes(value: string): number {
  return encoder.encode(value).byteLength;
}

/** Bounded JSON check shared by untrusted input and host output projectors. Returns the value's serialized UTF-8 bytes. */
export function assertBoundedJson(
  value: unknown,
  maxBytes: number,
  limits: Pick<ResolvedAgUiLimits, "maxJsonDepth" | "maxJsonProperties" | "maxJsonArrayItems">,
  name: string,
  options: { readonly allowForbiddenKeys?: boolean } = {},
): number {
  let properties = 0;
  const visit = (current: unknown, depth: number): void => {
    if (depth > limits.maxJsonDepth) throw new AgUiError("ERR_PRISM_AG_UI_LIMIT", `${name} exceeds maxJsonDepth`);
    if (current === null || typeof current === "string" || typeof current === "boolean") return;
    if (typeof current === "number") {
      if (!Number.isFinite(current)) throw new AgUiError("ERR_PRISM_AG_UI_INPUT", `${name} must be JSON-serializable`);
      return;
    }
    if (Array.isArray(current)) {
      if (current.length > limits.maxJsonArrayItems) throw new AgUiError("ERR_PRISM_AG_UI_LIMIT", `${name} exceeds maxJsonArrayItems`);
      for (const item of current) visit(item, depth + 1);
      return;
    }
    if (
      !current ||
      typeof current !== "object" ||
      (Object.getPrototypeOf(current) !== Object.prototype && Object.getPrototypeOf(current) !== null)
    ) {
      throw new AgUiError("ERR_PRISM_AG_UI_INPUT", `${name} must be JSON-serializable`);
    }
    for (const [key, item] of Object.entries(current)) {
      if (!options.allowForbiddenKeys && (key === "__proto__" || key === "prototype" || key === "constructor")) {
        throw new AgUiError("ERR_PRISM_AG_UI_INPUT", `${name} contains a forbidden key`);
      }
      properties += 1;
      if (properties > limits.maxJsonProperties) throw new AgUiError("ERR_PRISM_AG_UI_LIMIT", `${name} exceeds maxJsonProperties`);
      visit(item, depth + 1);
    }
  };
  visit(value, 0);
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new AgUiError("ERR_PRISM_AG_UI_INPUT", `${name} must be JSON-serializable`);
  }
  if (serialized === undefined) throw new AgUiError("ERR_PRISM_AG_UI_INPUT", `${name} must be JSON-serializable`);
  const bytes = utf8Bytes(serialized);
  if (bytes > maxBytes) throw new AgUiError("ERR_PRISM_AG_UI_LIMIT", `${name} exceeds byte limit`);
  return bytes;
}
