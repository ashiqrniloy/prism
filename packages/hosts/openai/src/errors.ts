export type OpenAIHostConfigErrorCode =
  /** `options.authorize` is missing. */
  | "ERR_PRISM_OPENAI_AUTHORIZE_REQUIRED"
  /** The agent's store cannot delete a session, and `keepSessions` is not set or `allowDelete` is. */
  | "ERR_PRISM_OPENAI_SESSION_DELETE"
  /** Any other invalid option. */
  | "ERR_PRISM_OPENAI_CONFIG";

/** Invalid `createOpenAIHandler` options, thrown at construction. */
export class OpenAIHostConfigError extends Error {
  readonly code: OpenAIHostConfigErrorCode;
  constructor(code: OpenAIHostConfigErrorCode, message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "OpenAIHostConfigError";
    this.code = code;
  }
}

export interface RequestErrorOptions {
  /** The request field the error is about. */
  readonly param?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** Extra fields of the error object: ids the caller already owns, never text from the model or a provider. */
  readonly details?: Readonly<Record<string, string>>;
  /** The run started, so a repeat could run the agent's tools twice: tells the OpenAI SDKs not to retry. */
  readonly noRetry?: boolean;
}

/** A refusal answered in the OpenAI error shape. The message is fixed text, never caller, model or provider text. */
export class RequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly param: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly details: Readonly<Record<string, string>>;
  constructor(status: number, code: string, message: string, options: RequestErrorOptions = {}) {
    super(message);
    this.name = "RequestError";
    this.status = status;
    this.code = code;
    this.param = options.param;
    this.details = options.details ?? {};
    this.headers = { ...options.headers, ...(options.noRetry ? { "x-should-retry": "false" } : {}) };
  }
}

/** A run on a stored conversation failed, but its turn stands: `latestId` is what the client goes on from. */
export class ReplacedResponseError extends Error {
  readonly latestId: string;
  constructor(cause: unknown, latestId: string) {
    super("the run failed after its turn was stored", { cause });
    this.name = "ReplacedResponseError";
    this.latestId = latestId;
  }
}

export function invalid(message: string, param: string): RequestError {
  return new RequestError(400, "invalid_request", message, { param });
}

export function unsupported(message: string, param: string): RequestError {
  return new RequestError(400, "unsupported_parameter", message, { param });
}

/** The answer for an id that is unknown, tampered with, deleted, or another caller's: they look the same. */
export function responseNotFound(): RequestError {
  return new RequestError(404, "not_found", "The response does not exist", { noRetry: true });
}

export function systemRefused(param: string): RequestError {
  return new RequestError(400, "unsupported_role", "System messages are not accepted by this endpoint", { param });
}
