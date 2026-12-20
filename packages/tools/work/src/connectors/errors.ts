/** What a connector failure carries beyond its code: the HTTP status and a `Retry-After` delay. */
export interface WorkToolErrorDetails {
  /** HTTP status of the provider response, when the provider answered. */
  readonly status?: number;
  /** Delay the provider asked for (`Retry-After`, seconds or an HTTP date), in milliseconds. */
  readonly retryAfterMs?: number;
}

export class WorkToolError extends Error {
  readonly code: string;
  declare readonly status?: number;
  declare readonly retryAfterMs?: number;
  constructor(code: string, message: string, details?: WorkToolErrorDetails) {
    super(message);
    this.name = "WorkToolError";
    this.code = code;
    if (details?.status !== undefined) this.status = details.status;
    if (details?.retryAfterMs !== undefined) this.retryAfterMs = details.retryAfterMs;
  }
}
