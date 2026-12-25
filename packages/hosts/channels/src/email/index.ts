// The `@arnilo/prism-hosts/channels/email` entry. It is not re-exported from `./channels`, so only a host that uses
// email loads it and its MIME parser.
export type { ChannelConnectionHandle } from "../types.js";
export { createEmailAdapter, type EmailAdapter, type EmailAdapterOptions, type VerifiedEmail } from "./adapter.js";
export type { EmailAuthentication, EmailAuthenticationResult, EmailRequireAuth } from "./auth.js";
export { connectEmail, type EmailConnectOptions } from "./connect.js";
export { type ParsedEmail, type ParsedEmailAttachment, parseEmail, type RawEmail } from "./parse.js";
export { type SmtpTransportOptions, smtpTransport } from "./smtp.js";
export type { EmailThread } from "./threads.js";
export { type BoundEmailTransport, type EmailEnvelope, EmailNotSentError, type EmailTransport } from "./transport.js";
