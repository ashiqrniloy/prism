/**
 * HTTP-plane helpers shared by the provider retry classifiers (plan 070 Task 11).
 *
 * Providers keep their own decisions — status tables, which body fields they honor,
 * `retry_strategy` preservation, everything wire-specific — and share only the mechanical
 * reading plus the redacting error builder, so provider error text meets `redactSecrets`
 * in exactly one place. Classification is O(1) and makes no extra provider calls.
 */
import type { ProviderFailureClass } from "../contracts.js";
import { redactSecrets } from "../redaction.js";
import { classifyProviderFailure, parseRetryAfterMs } from "./transport.js";

/** Upstream statuses every classifier retries: 429 rate limits and 5xx upstream failures. */
export const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([429, 500, 502, 503]);

/** Decision fields the redacting error builder reads (every provider decision satisfies this). */
interface RetryDecisionFields {
  readonly status: number;
  readonly code: number;
  readonly errorCode?: string;
  readonly retryAfterMs?: number;
  /**
   * The package's own class, used instead of the classifier's answer (kilo's 413 is a byte-limit
   * refusal even when the body reads like context overflow). The property is set once, read-only.
   */
  readonly failureClass?: ProviderFailureClass;
}

/** `error` object of a provider error envelope, or `undefined` for any other body shape. */
export function parseErrorBody(body: unknown): { error?: Record<string, unknown> } | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const error = (body as { error?: unknown }).error;
  return error && typeof error === "object" && !Array.isArray(error) ? { error: error as Record<string, unknown> } : undefined;
}

/**
 * Build a redacted `Error` for a failed provider response. `code` carries the numeric HTTP
 * status so the Prism default retry policy (`transientCodes`) can classify it without
 * provider-specific core branches; the message includes the status, a safe error code, and
 * a retry-after hint, with the response body passed through `redactSecrets`. A finite
 * `retryAfterMs >= 0` is also set as a property, so `errorToErrorInfo` copies it and the default
 * retry policy paces the retry by it, as `httpStatusError` does on the default path.
 */
export function providerHttpError(
  providerName: string,
  decision: RetryDecisionFields,
  bodyText: string,
  secrets: readonly (string | undefined)[],
): Error {
  const parts = [`${providerName} request failed: ${decision.status}`];
  if (decision.errorCode) parts.push(`code=${decision.errorCode}`);
  if (decision.retryAfterMs !== undefined) parts.push(`retry_after_ms=${decision.retryAfterMs}`);
  const suffix = bodyText ? ` ${redactSecrets(bodyText, secrets)}` : "";
  const error = new Error(`${parts.join(" ")}${suffix}`);
  Object.defineProperty(error, "code", { value: decision.code, enumerable: true, writable: false, configurable: false });
  // The classifier reads a structured quota code from here (plan 245 Task 3); not enumerable, so
  // serialized errors keep their shape (the code is also in the message as `code=`).
  if (decision.errorCode)
    Object.defineProperty(error, "errorCode", { value: decision.errorCode, enumerable: false, writable: false, configurable: false });
  const retryAfterMs = decision.retryAfterMs;
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    Object.defineProperty(error, "retryAfterMs", { value: retryAfterMs, enumerable: true, writable: false, configurable: false });
  }
  Object.defineProperty(error, "failureClass", {
    value: decision.failureClass ?? classifyProviderFailure(error),
    enumerable: true,
    writable: false,
    configurable: false,
  });
  return error;
}

/** A status hint: fixed text, or text chosen from the raw response body (`""` adds nothing). */
export type ProviderHttpHint = string | ((bodyText: string) => string);

/** Hints by HTTP status; `default` answers any status without its own entry. */
export interface ProviderHttpHints {
  readonly [status: number]: ProviderHttpHint;
  readonly default?: ProviderHttpHint;
}

/** The `mapHttpError` shape `createRoutedProvider` and `createOpenAICompatibleProvider` take. */
export type ProviderHttpErrorMapping = (response: Response, bodyText: string, secrets: readonly (string | undefined)[]) => Error;

export interface ProviderHttpErrorMapperSpec {
  /** Provider name at the head of the message (`<name> request failed: <status>`). */
  readonly name: string;
  /** Remediation put in front of the body; hints read the raw body. */
  readonly hints?: ProviderHttpHints;
  /** Rewrites the body text after the hint is chosen (strip a link, normalize a phrase). */
  readonly body?: (bodyText: string, status: number) => string;
  /**
   * Decision fields the package sets itself: a parsed `errorCode`, a `retryAfterMs` it overrides
   * (`undefined` drops the header's), or its own `failureClass`.
   */
  readonly decide?: (
    response: Response,
    bodyText: string,
  ) => Partial<Pick<RetryDecisionFields, "errorCode" | "retryAfterMs" | "failureClass">>;
}

/**
 * Builds a provider's `mapHttpError` from a hints table (plan 257 Task 7): the status hint (or
 * `default`) goes in front of the body, `Retry-After` is read from the headers, and the result is
 * built by `providerHttpError`, so the body still meets `redactSecrets` in one place.
 */
export function providerHttpErrorMapper(spec: ProviderHttpErrorMapperSpec): ProviderHttpErrorMapping {
  return (response, bodyText, secrets) => {
    const status = response.status;
    const entry = spec.hints?.[status] ?? spec.hints?.default;
    const hint = entry === undefined ? "" : typeof entry === "string" ? entry : entry(bodyText);
    const body = spec.body ? spec.body(bodyText, status) : bodyText;
    return providerHttpError(
      spec.name,
      { status, code: status, retryAfterMs: parseRetryAfterMs(response.headers), ...spec.decide?.(response, bodyText) },
      hint + body,
      secrets,
    );
  };
}
