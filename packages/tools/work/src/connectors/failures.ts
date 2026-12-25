import { WorkToolError, type WorkToolErrorDetails } from "./errors.js";
import { oneLine } from "./one-line.js";

/**
 * Failure classes, by what is known to have reached the provider. Codes for failures before any
 * request or process left (input, policy, limits, changed content, argv, spawn, version, capability)
 * are terminal; a missing credential and a full CLI queue (`ERR_PRISM_WORK_BUSY`, nothing spawned)
 * are retryable. An HTTP status is retryable for 401/408/429 and terminal for any other 4xx.
 * Everything else (5xx, a network error or timeout after the request was sent, a CLI non-zero exit)
 * is unknown. An error's own `sent` goes before its code: a CLI answer over a limit is unknown, and a
 * failed upload copy, version probe or queue wait is a failure before the send.
 */
const RETRYABLE_CODES: ReadonlySet<string> = new Set(["ERR_PRISM_WORK_CREDENTIAL", "ERR_PRISM_WORK_BUSY"]);
const TERMINAL_CODES: ReadonlySet<string> = new Set([
  "ERR_PRISM_WORK_INPUT",
  "ERR_PRISM_WORK_POLICY",
  "ERR_PRISM_WORK_LIMIT",
  "ERR_PRISM_WORK_DRAFT_DIGEST",
  "ERR_PRISM_WORK_ARGV",
  "ERR_PRISM_WORK_FORBIDDEN",
  "ERR_PRISM_WORK_SPAWN",
  "ERR_PRISM_WORK_VERSION",
  "ERR_PRISM_WORK_CAPABILITY",
]);
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([401, 408, 429]);

export type FailureClass = "failed_retryable" | "failed_terminal";

/** The class of a failed run, or undefined when it is not known whether the provider acted. */
export function failureClass(error: unknown): FailureClass | undefined {
  if (!(error instanceof WorkToolError)) return undefined;
  if (error.status !== undefined) {
    if (RETRYABLE_STATUSES.has(error.status)) return "failed_retryable";
    return error.status >= 400 && error.status < 500 ? "failed_terminal" : undefined;
  }
  if (error.sent === true) return undefined;
  if (RETRYABLE_CODES.has(error.code)) return "failed_retryable";
  if (TERMINAL_CODES.has(error.code)) return "failed_terminal";
  return error.sent === false ? unlistedBeforeSend(error) : undefined;
}

/** Codes of a read that failed before the write was sent: the provider's answer, a CLI run or an abort. */
const FAILED_READ_CODES: ReadonlySet<string> = new Set([
  "ERR_PRISM_WORK_HTTP",
  "ERR_PRISM_WORK_CLI",
  "ERR_PRISM_WORK_JSON",
  "ERR_PRISM_WORK_ABORTED",
]);

/**
 * The class of an error raised before the write was sent, which is never an unknown outcome. A failed read,
 * such as a `503`, can be tried again, and so can an error of a service or an abort; a refusal with a code
 * of its own cannot.
 */
export function failureBeforeSend(error: unknown): FailureClass {
  return failureClass(error) ?? unlistedBeforeSend(error);
}

function unlistedBeforeSend(error: unknown): FailureClass {
  return !(error instanceof WorkToolError) || FAILED_READ_CODES.has(error.code) ? "failed_retryable" : "failed_terminal";
}

/** The thrown error with its class named in the message; its code and details are kept. Another class of error stays as it is. */
export function classifiedError(error: unknown, status: FailureClass): unknown {
  if (!(error instanceof WorkToolError)) return error;
  const suffix = status === "failed_retryable" ? "; retry later" : "; the draft was not sent";
  return copyError(error, { message: `${error.message}${suffix}` });
}

function copyError(error: WorkToolError, { message = error.message, ...changed }: WorkToolErrorDetails & { message?: string }) {
  const { status, retryAfterMs, sent } = error;
  return new WorkToolError(error.code, message, { status, retryAfterMs, sent, ...changed });
}

/** Characters of a host service's own error text that a call reports. */
const MAX_REASON_CHARS = 200;

/** Run a step of `runOp` that comes before the request or process of the call: its error says nothing was sent. */
export async function beforeSend<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (error instanceof WorkToolError) throw copyError(error, { sent: false });
    const reason = oneLine(error instanceof Error ? error.message : String(error), MAX_REASON_CHARS);
    throw new WorkToolError("ERR_PRISM_WORK_ABORTED", `Connector call stopped before it was sent: ${reason}`, { sent: false });
  }
}

/** The error of a CLI that had started. Over a limit is then its answer, not the call's input. */
export function afterStart(error: unknown): unknown {
  const overLimit = error instanceof WorkToolError && error.code === "ERR_PRISM_WORK_LIMIT" && error.sent === undefined;
  return overLimit ? copyError(error, { sent: true }) : error;
}

/** The error's own string `code` (a store or the kernel may throw its own class), else the generic draft code. */
export function errorCode(error: unknown): string {
  const code = error instanceof Error ? (error as Error & { readonly code?: unknown }).code : undefined;
  return typeof code === "string" && code ? code : "ERR_PRISM_WORK_DRAFT";
}
