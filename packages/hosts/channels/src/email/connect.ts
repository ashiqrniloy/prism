import type { Agent } from "@arnilo/prism";
import { connectionStores, createConnectionHandle, createConnectionHealth } from "../adapter-kit.js";
import { type ChannelConnectOptions, sharedRuntimeOptions } from "../connect-options.js";
import { createChannelRuntime } from "../runtime.js";
import { ChannelAuthorizeRequiredError, createChannelRedactor, resolveChannelSecretRef } from "../secret-ref.js";
import type { ChannelConnectionHandle } from "../types.js";
import { createEmailAdapter, type VerifiedEmail } from "./adapter.js";
import type { EmailRequireAuth } from "./auth.js";
import type { EmailTransport } from "./transport.js";

export interface EmailConnectOptions extends ChannelConnectOptions {
  /** The agent's own address: the `From` of every reply. Mail from it is dropped. */
  readonly address: string;
  /** How replies are sent: `smtpTransport`, or your own `send` function over a mail API. */
  readonly transport: EmailTransport;
  /** What proves a sender (default `"dmarc"`; see `EmailAdapterOptions.requireAuth`). */
  readonly requireAuth?: EmailRequireAuth;
  /** See `EmailAdapterOptions.trustedAuthservId`. */
  readonly trustedAuthservId?: string;
  /** Largest raw mail read, attachments included (default 10 MiB). */
  readonly maxMessageBytes?: number;
  /** Mails sent to one address in any hour (default 20), counted in memory by this process. */
  readonly maxRepliesPerSenderPerHour?: number;
}

/**
 * Binds one agent to an email address. Pass each received mail to `handleVerified({ raw, authenticated })`; there is
 * nothing to poll and no HTTP entry, so `handleRequest` throws.
 */
export async function connectEmail(agent: Agent, options: EmailConnectOptions): Promise<ChannelConnectionHandle> {
  if (typeof options?.authorize !== "function") throw new ChannelAuthorizeRequiredError("connectEmail");
  const bound = await options.transport?.bind?.((ref) => resolveChannelSecretRef(agent, ref));
  const redactor = createChannelRedactor(bound?.secrets ?? [], agent.config?.redactor);
  const connectionId = options.connectionId ?? "email-default";
  const { checkpoints, leases } = connectionStores(options);
  const health = createConnectionHealth({ redactor, onStateChange: options.onStateChange });
  const adapter = createEmailAdapter({
    connectionId,
    address: options.address,
    transport: bound ?? options.transport,
    requireAuth: options.requireAuth,
    trustedAuthservId: options.trustedAuthservId,
    checkpoints,
    format: options.format,
    maxMessageBytes: options.maxMessageBytes,
    maxInputBytes: options.limits?.maxInputBytes,
    maxRepliesPerSenderPerHour: options.maxRepliesPerSenderPerHour,
    onReceiverState: health.report,
  });
  const runtime = createChannelRuntime(agent, {
    deliver: (reply) => adapter.send(reply),
    capabilities: adapter.capabilities,
    checkpoints,
    leases,
    redactor,
    authorize: options.authorize,
    fetchAttachment: (ref) => adapter.fetchAttachment(ref),
    ...(await sharedRuntimeOptions(agent, options)),
  });
  return createConnectionHandle({
    connectionId,
    runtime,
    health,
    adapter,
    ...(options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle }),
    async handleRequest() {
      throw new TypeError("Email has no HTTP entry; pass each received mail to handleVerified({ raw, authenticated })");
    },
    parseVerified: (mail) => adapter.receiveVerified(mail as VerifiedEmail, runtime.admit),
    start: () => adapter.start(runtime.admit),
  });
}
