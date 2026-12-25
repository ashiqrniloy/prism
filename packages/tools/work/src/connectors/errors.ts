/** What a connector failure carries beyond its code. */
export interface WorkToolErrorDetails {
  /** HTTP status of the provider response, when the provider answered. */
  readonly status?: number;
  /** Delay the provider asked for (`Retry-After`, seconds or an HTTP date), in milliseconds. */
  readonly retryAfterMs?: number;
  /**
   * Whether the call may have reached the provider, when the code alone does not say: false when it failed
   * before a request or process carried it, true when the CLI had already started.
   */
  readonly sent?: boolean;
}

export class WorkToolError extends Error {
  readonly code: string;
  declare readonly status?: number;
  declare readonly retryAfterMs?: number;
  declare readonly sent?: boolean;
  constructor(code: string, message: string, details?: WorkToolErrorDetails) {
    super(message);
    this.name = "WorkToolError";
    this.code = code;
    if (details?.status !== undefined) this.status = details.status;
    if (details?.retryAfterMs !== undefined) this.retryAfterMs = details.retryAfterMs;
    if (details?.sent !== undefined) this.sent = details.sent;
  }
}
