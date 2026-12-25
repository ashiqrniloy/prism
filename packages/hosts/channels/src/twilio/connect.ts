// `connectTwilio`: one agent bound to one Twilio account's WhatsApp and SMS senders.
import type { Agent } from "@arnilo/prism";
import { connectionStores, createConnectionHandle, createConnectionHealth } from "../adapter-kit.js";
import { type ChannelConnectOptions, sharedRuntimeOptions } from "../connect-options.js";
import { resolveChannelLimits } from "../limits.js";
import { createChannelRuntime } from "../runtime.js";
import { ChannelAuthorizeRequiredError, createChannelRedactor, isChannelSecretRef, resolveChannelSecretRef } from "../secret-ref.js";
import type { ChannelConnectionHandle, ChannelConnectionRuntime } from "../types.js";
import { createTwilioAdapter, type TwilioAdapter, type TwilioNotifyTemplate } from "./adapter.js";
import type { TwilioChannel } from "./webhook.js";

export interface TwilioConnectOptions extends ChannelConnectOptions {
  /** The Twilio account SID, or a reference (`env:` or `keyring:`) to it. */
  readonly accountSid: string;
  /** Auth token reference (`env:` or `keyring:`). It checks every webhook. A literal fails with `ChannelTokenLiteralError`. */
  readonly authToken: string;
  /** An API key for sending: its SID (or a reference to it) and a reference to its secret. Default: the auth token. */
  readonly apiKey?: { readonly sid: string; readonly secret: string };
  /** The Twilio sender of each channel: `whatsapp:+15551234567` for WhatsApp, a bare number for SMS. */
  readonly from: string | readonly string[];
  /** The channels to serve (default: one per `from`). Messages of any other are ignored. */
  readonly channels?: readonly TwilioChannel[];
  /** The public `https:` URL Twilio posts to, exactly as configured there. Signatures are checked against it. */
  readonly webhookUrl: string;
  /** Without it, a WhatsApp `notify` outside the 24-hour window is denied with `outside_session_window`. */
  readonly notifyTemplate?: TwilioNotifyTemplate;
  /** Most messages one reply is split into; the rest is left out (default 10). Every message is billed. */
  readonly maxMessagesPerReply?: number;
  /** Largest webhook read (default 64 KiB). */
  readonly maxRequestBytes?: number;
  /** Replaces the DNS-pinned client for every request. */
  readonly fetch?: typeof globalThis.fetch;
}

/** The parameters of a webhook the host verified: as parsed, or as a plain object. */
function paramsOf(update: object): URLSearchParams {
  if (update instanceof URLSearchParams) return update;
  const strings = Object.entries(update).filter((entry): entry is [string, string] => typeof entry[1] === "string");
  return new URLSearchParams(strings);
}

/**
 * Gives a notice refused for WhatsApp's 24-hour window its own reason. The check runs inside `authorize`, after the
 * host's grant, so a caller without one learns nothing about the window.
 */
function notifyWindow(adapter: TwilioAdapter, authorize: ChannelConnectOptions["authorize"]) {
  const refused = new Set<string>();
  const keyOf = (conversation: string, eventId: string) => JSON.stringify([conversation, eventId]);
  return {
    authorize: (async (input) => {
      const grant = await authorize(input);
      if (input.action !== "notify" || !grant || grant.notifications !== true) return grant;
      if (await adapter.canNotify(input.externalConversationId)) return grant;
      refused.add(keyOf(input.externalConversationId, input.eventId));
      return false;
    }) satisfies ChannelConnectOptions["authorize"],
    wrap(runtime: ChannelConnectionRuntime): ChannelConnectionRuntime {
      return Object.freeze({
        ...runtime,
        async notify(input) {
          const admission = await runtime.notify(input);
          const outside = refused.delete(keyOf(input?.externalConversationId, `notify-${input?.notifyId}`));
          return outside && admission.status === "denied" ? { ...admission, reason: "outside_session_window" } : admission;
        },
      } satisfies ChannelConnectionRuntime);
    },
  };
}

/** Binds one agent to WhatsApp and SMS senders at Twilio. Mount `handleRequest` at `webhookUrl`; `start()` checks the credentials. */
export async function connectTwilio(agent: Agent, options: TwilioConnectOptions): Promise<ChannelConnectionHandle> {
  if (typeof options?.authorize !== "function") throw new ChannelAuthorizeRequiredError("connectTwilio");
  const idOf = async (value: string) => (isChannelSecretRef(value) ? await resolveChannelSecretRef(agent, value) : value);
  const authToken = await resolveChannelSecretRef(agent, options.authToken);
  const accountSid = await idOf(options.accountSid);
  const apiKey =
    options.apiKey === undefined
      ? undefined
      : { sid: await idOf(options.apiKey.sid), secret: await resolveChannelSecretRef(agent, options.apiKey.secret) };
  const basic = (user: string, secret: string) => Buffer.from(`${user}:${secret}`).toString("base64");
  const secrets = [authToken, basic(accountSid, authToken)];
  if (apiKey !== undefined) secrets.push(apiKey.secret, basic(apiKey.sid, apiKey.secret));
  const redactor = createChannelRedactor(secrets, agent.config?.redactor);
  const connectionId = options.connectionId ?? "twilio-default";
  const { checkpoints, leases } = connectionStores(options);
  const limits = resolveChannelLimits(options.limits);
  const health = createConnectionHealth({ redactor, onStateChange: options.onStateChange });
  const adapter = createTwilioAdapter({
    connectionId,
    accountSid,
    authToken: async () => authToken,
    ...(apiKey === undefined ? {} : { apiKey: { sid: apiKey.sid, secret: async () => apiKey.secret } }),
    from: options.from,
    channels: options.channels,
    webhookUrl: options.webhookUrl,
    notifyTemplate: options.notifyTemplate,
    checkpoints,
    format: options.format,
    maxMessagesPerReply: options.maxMessagesPerReply,
    maxRequestBytes: options.maxRequestBytes,
    maxAttachmentBytes: limits.maxAttachmentBytes,
    maxRetryAfterMs: limits.maxRetryAfterMs,
    maxJournalRecordBytes: limits.maxJournalRecordBytes,
    fetch: options.fetch,
    onReceiverState: health.report,
  });
  const window = notifyWindow(adapter, options.authorize);
  const runtime = createChannelRuntime(agent, {
    deliver: (reply) => adapter.send(reply),
    capabilities: adapter.capabilities,
    fetchAttachment: (ref) => adapter.fetchAttachment(ref),
    checkpoints,
    leases,
    redactor,
    authorize: window.authorize,
    ...(await sharedRuntimeOptions(agent, options)),
  });
  const handle = createConnectionHandle({
    connectionId,
    runtime,
    health,
    adapter,
    ...(options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle }),
    handleRequest: (request) => adapter.handleRequest(request, runtime.admit),
    admit: (event) => adapter.receiveEvent(event, runtime.admit),
    parseVerified: (update) => adapter.receiveVerified(paramsOf(update), runtime.admit),
    start: () => adapter.start(runtime.admit),
  });
  return Object.assign(handle, { runtime: window.wrap(handle.runtime) });
}
