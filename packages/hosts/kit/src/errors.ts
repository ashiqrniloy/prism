import { randomUUID } from "node:crypto";
import { isSessionNotFound, type Logger, RunLimitError, SessionLimitError } from "@arnilo/prism";

/**
 * Error codes whose message is written for the caller and is sent as is. Every other error — a throw from
 * a store, a provider, a hook or a bug — reaches the caller as fixed text with a correlation id, and its
 * own message goes to the host's logger only.
 */
export const CALLER_ERROR_CODES: ReadonlySet<string> = new Set([
  // Request shape and protocol state.
  "invalid_frame",
  "invalid_params",
  "invalid_request",
  "method_not_found",
  "not_initialized",
  "protocol_unsupported",
  "remote_unsupported",
  "nothing_to_continue",
  // Access.
  "unauthorized",
  "forbidden",
  "forbidden_host",
  "forbidden_origin",
  "literal_secret",
  "unauthenticated_bind",
  // Missing or gone.
  "session_not_found",
  "not_found",
  "disconnected",
  // Bounds and load.
  "limit",
  "body_too_large",
  "frame_too_large",
  "busy",
  "overloaded",
]);

/** Fixed caller text for an error that is not a caller error. */
export const INTERNAL_ERROR_MESSAGE = "Internal error";

export interface HostErrorBody {
  readonly code: string;
  readonly message: string;
  /** Set when the message was replaced: the same id is in the logger record. */
  readonly correlationId?: string;
}

export interface HostErrorOptions {
  /** Receives the original message and cause of a replaced error. Pass `agent.config.host?.log`. */
  readonly logger?: Logger;
  /** The id written to the body and the log record. Default: a random UUID. */
  readonly correlationId?: string;
  /** The code sent for a replaced error. Default `internal_error`. */
  readonly code?: string;
  /** The host's typed errors: their `{ code, message }`, or `undefined` for anything else. */
  readonly expose?: (error: unknown) => { readonly code: string; readonly message: string } | undefined;
  /** Names the place in the log record, for example `remote.request`. */
  readonly context?: string;
}

/**
 * What a caller is told about a failure. A typed error (the host's `expose`, or the kernel's session and
 * limit errors) whose code is in `CALLER_ERROR_CODES` keeps its message. Anything else becomes
 * `{ code: "internal_error", message: "Internal error", correlationId }`, and the original message, its
 * `cause` and the error's own code go to `logger.error` under the same correlation id.
 */
export function hostErrorBody(error: unknown, options: HostErrorOptions = {}): HostErrorBody {
  const typed = options.expose?.(error) ?? kernelCallerError(error);
  if (typed && CALLER_ERROR_CODES.has(typed.code)) return { code: typed.code, message: typed.message };
  const correlationId = options.correlationId ?? randomUUID();
  try {
    options.logger?.error("host request failed", {
      correlationId,
      ...(options.context !== undefined ? { context: options.context } : {}),
      message: error instanceof Error ? error.message : String(error),
      ...(error instanceof Error && error.name ? { name: error.name } : {}),
      ...errorCode(error),
      ...(error instanceof Error && error.cause !== undefined ? { cause: describe(error.cause) } : {}),
    });
  } catch {
    // A failing logger must not turn an error response into a crash.
  }
  return { code: options.code ?? "internal_error", message: INTERNAL_ERROR_MESSAGE, correlationId };
}

function kernelCallerError(error: unknown): { code: string; message: string } | undefined {
  if (error instanceof RunLimitError || error instanceof SessionLimitError) return { code: "limit", message: error.message };
  if (isSessionNotFound(error)) return { code: "session_not_found", message: "session not found" };
  return undefined;
}

function errorCode(error: unknown): { errorCode?: string } {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" || typeof code === "number" ? { errorCode: String(code) } : {};
}

function describe(cause: unknown): string {
  if (cause instanceof Error) return `${cause.name}: ${cause.message}`;
  return typeof cause === "string" ? cause : Object.prototype.toString.call(cause);
}

export interface HostConfigIssue {
  /** JSON pointer of the failing field (e.g. `"/slackToken"`, `""` for root). */
  readonly path: string;
  /** Schema rule or failure reason (e.g. `"type"`, `"required"`, `"unknown_key"`, `"secret"`, `"parse"`, `"io"`). */
  readonly rule: string;
  /** Safe human-readable failure description — never includes the offending value. */
  readonly message: string;
}

/**
 * A host configuration file failed to read, parse, or validate against its schema or secret-ref rules.
 * Names the file and failing JSON pointers, never the offending value.
 */
export class HostConfigError extends Error {
  readonly code = "ERR_PRISM_HOST_CONFIG" as const;
  readonly file: string;
  readonly issues: readonly HostConfigIssue[];
  constructor(
    file: string,
    message: string,
    options?: { readonly issues?: readonly HostConfigIssue[]; readonly cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "HostConfigError";
    this.file = file;
    this.issues = options?.issues ?? [];
  }
}
