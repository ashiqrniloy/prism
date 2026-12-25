// Plan 079 Task 5 (split by plan 263 Task 10): `connectTelegram`, one agent bound to a Telegram bot
// over long polling, the signed webhook, or both, through one inbound media pipeline.
import type { Agent, OwnershipScope } from "@arnilo/prism";
import { connectionStores, createConnectionHandle, createConnectionHealth, platformLimit } from "../adapter-kit.js";
import { type ChannelConnectOptions, sharedRuntimeOptions } from "../connect-options.js";
import { DEFAULT_CHANNEL_LIMITS, resolveChannelLimits } from "../limits.js";
import { createChannelRuntime } from "../runtime.js";
import { ChannelAuthorizeRequiredError, type ChannelSecretSource, createChannelRedactor, resolveChannelSecretRef } from "../secret-ref.js";
import type { ChannelConnectionHandle } from "../types.js";
import { buildTelegramAdapter } from "./adapter.js";
import { DEFAULT_MAX_REQUEST_BYTES, telegramApi } from "./api.js";
import { createInboundMedia } from "./media.js";
import { buildTelegramWebhookHandler } from "./webhook.js";

const limit = platformLimit("Telegram");

export interface TelegramConnectOptions extends ChannelConnectOptions {
  /** Telegram bot token reference (env: or keyring:). Literal tokens fail with ChannelTokenLiteralError. */
  readonly token: string;
  /** Service ownership for the poll cursor and receiver lease, separate from user bindings. */
  readonly cursorOwnership?: OwnershipScope;
  readonly allowGroups?: boolean;
  readonly sendDrafts?: boolean;
  readonly maxAttachmentBytes?: number;
  readonly transcribe?: (audio: Uint8Array, format: string | undefined, signal?: AbortSignal) => Promise<string>;
  readonly synthesize?: (text: string, signal?: AbortSignal) => Promise<{ readonly audio: Uint8Array; readonly format: string }>;
  readonly extractDocumentText?: (bytes: Uint8Array, mimeType: string | undefined, signal?: AbortSignal) => Promise<string>;
  readonly apiOrigin?: string;
  readonly fetch?: typeof globalThis.fetch;
  /**
   * Webhook secret reference (env: or keyring:). Literal string throws ChannelTokenLiteralError.
   * Required for `handleRequest(request)`: without it every webhook request is answered `401` unread.
   */
  readonly webhookSecret?: string;
}

export async function connectTelegram(agent: Agent, options: TelegramConnectOptions): Promise<ChannelConnectionHandle> {
  if (typeof options?.authorize !== "function") throw new ChannelAuthorizeRequiredError("connectTelegram");
  const resolvedToken = await resolveChannelSecretRef(agent, options.token);
  const resolvedWebhookSecret =
    options.webhookSecret === undefined ? undefined : await resolveChannelSecretRef(agent, options.webhookSecret);
  const secretRedactor = createChannelRedactor(
    resolvedWebhookSecret === undefined ? resolvedToken : [resolvedToken, resolvedWebhookSecret],
    agent.config?.redactor,
  );
  const botToken: ChannelSecretSource = async () => resolvedToken;
  const connectionId = options.connectionId ?? "telegram-default";
  const { checkpoints, leases, cursorOwnership } = connectionStores(options);

  const limits = resolveChannelLimits(options.limits);
  const health = createConnectionHealth({ redactor: secretRedactor, onStateChange: options.onStateChange });
  const api = telegramApi({
    botToken,
    apiOrigin: options.apiOrigin,
    fetch: options.fetch,
    maxResponseBytes: DEFAULT_MAX_REQUEST_BYTES,
  });
  let closed = false;
  // One inbound pipeline for polling, the signed webhook and `handleVerified(update)`.
  const media = createInboundMedia({
    connectionId,
    allowGroups: options.allowGroups === true,
    api,
    maxAttachmentBytes: limit(options.maxAttachmentBytes, DEFAULT_CHANNEL_LIMITS.maxAttachmentBytes, 1, "maxAttachmentBytes"),
    ...(options.transcribe === undefined ? {} : { transcribe: options.transcribe }),
    ...(options.extractDocumentText === undefined ? {} : { extractDocumentText: options.extractDocumentText }),
    isStopped: () => closed,
  });

  const adapter = buildTelegramAdapter(
    {
      connectionId,
      botToken,
      checkpoints,
      leases,
      cursorOwnership,
      allowGroups: options.allowGroups,
      format: options.format,
      sendDrafts: options.sendDrafts,
      maxAttachmentBytes: options.maxAttachmentBytes,
      transcribe: options.transcribe,
      synthesize: options.synthesize,
      extractDocumentText: options.extractDocumentText,
      maxConcurrentAdmissions: limits.maxActiveSessions,
      maxRetryAfterMs: limits.maxRetryAfterMs,
      apiOrigin: options.apiOrigin,
      fetch: options.fetch,
      onReceiverState: health.report,
      ...(options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle }),
    },
    media,
  );

  const runtime = createChannelRuntime(agent, {
    deliver: (reply) => adapter.send(reply),
    capabilities: adapter.capabilities,
    checkpoints,
    leases,
    redactor: secretRedactor,
    authorize: options.authorize,
    onAssistantDelta: options.sendDrafts ? (delta) => adapter.sendDraft(delta) : undefined,
    fetchAttachment: (ref) => adapter.fetchAttachment(ref),
    ...(await sharedRuntimeOptions(agent, options)),
  });

  const webhookHandler =
    resolvedWebhookSecret !== undefined
      ? buildTelegramWebhookHandler(
          {
            connectionId,
            botToken,
            webhookSecret: async () => resolvedWebhookSecret,
            admit: (event, admitOptions) => runtime.admit(event, admitOptions),
            allowGroups: options.allowGroups,
            apiOrigin: options.apiOrigin,
            fetch: options.fetch,
          },
          media,
        )
      : undefined;

  return createConnectionHandle({
    connectionId,
    runtime,
    health,
    adapter,
    ...(options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle }),
    async handleRequest(request) {
      // Unsigned webhooks could forge any sender id; refuse them without reading the body.
      if (!webhookHandler) return new Response(null, { status: 401 });
      return await webhookHandler(request);
    },
    async parseVerified(update) {
      const event = media.parseUpdate(update as Record<string, unknown>);
      return event === undefined ? undefined : await runtime.admit(event, media.admitOptions(event, new AbortController().signal));
    },
    start: () => adapter.start((event, admitOptions) => runtime.admit(event, admitOptions)),
    onClose: () => {
      closed = true;
    },
  });
}
