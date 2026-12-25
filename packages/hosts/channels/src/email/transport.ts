/** The SMTP envelope: who gets bounces, and who gets the mail. */
export interface EmailEnvelope {
  readonly from: string;
  readonly to: readonly string[];
}

/** How replies leave the host: `smtpTransport`, or the host's own mail API. */
export interface EmailTransport {
  /**
   * Hands over one complete RFC 5322 message (ASCII, CRLF lines). Resolve once it is accepted. Throw
   * {@link EmailNotSentError} when it was certainly not; any other error counts as "may have been sent", and that
   * reply is never sent again by itself.
   */
  send(mime: string, envelope: EmailEnvelope, options: { readonly signal: AbortSignal }): Promise<unknown>;
  /** Called by each `connectEmail`: resolves the transport's secret references with that agent's credentials. */
  bind?(resolve: (ref: string) => Promise<string>): Promise<BoundEmailTransport>;
}

/** The transport of one connection. Return a new one from every `bind`, so that no two agents share a login. */
export interface BoundEmailTransport extends Pick<EmailTransport, "send"> {
  /** The resolved values, to redact. */
  readonly secrets: readonly string[];
}

const REASON = /^[a-z0-9_]{1,64}$/;

/** The mail was certainly not sent. `reason` is recorded with the reply; it must hold no address, text or secret. */
export class EmailNotSentError extends Error {
  readonly reason: string;
  /** The mail server refused the credentials: the connection reports `ERR_PRISM_CHANNEL_AUTH`. */
  readonly credentialsRefused: boolean;

  constructor(reason: string, options: { readonly credentialsRefused?: boolean } = {}) {
    const code = REASON.test(reason) ? reason : "email_not_sent";
    super(`Email was not sent: ${code}`);
    this.name = "EmailNotSentError";
    this.reason = code;
    this.credentialsRefused = options.credentialsRefused === true;
  }
}
