// Plan 079 Task 5 (split by plan 263 Task 10): `connectTelegram`, one agent bound to a Telegram bot
// over long polling, the signed webhook, or both, through one inbound media pipeline.
import type { Agent, OwnershipScope } from "@arnilo/prism";
import { connectionStores, createConnectionHandle, createConnectionHealth, platformLimit } from "../adapter-kit.js";
import type { CheckpointStore, LeaseStore } from "../checkpoint-contract.js";
import { DEFAULT_CHANNEL_LIMITS, resolveChannelLimits } from "../limits.js";
import { createChannelRuntime } from "../runtime.js";
import { ChannelAuthorizeRequiredError, type ChannelSecretSource, createChannelRedactor, resolveChannelSecretRef } from "../secret-ref.js";
import type {
  ChannelAuthorization,
  ChannelAuthorizeInput,
  ChannelConnectionHandle,
  ChannelConnectionHealth,
  ChannelLimits,
} from "../types.js";
import { buildTelegramAdapter } from "./adapter.js";
import { DEFAULT_MAX_REQUEST_BYTES, telegramApi } from "./api.js";
import { createInboundMedia } from "./media.js";
import { buildTelegramWebhookHandler } from "./webhook.js";

const limit = platformLimit("Telegram");

export interface TelegramConnectOptions {
  readonly limits?: ChannelLimits;
  /** Telegram bot token reference (env: or keyring:). Literal tokens fail with ChannelTokenLiteralError. */
  readonly token: string;
  readonly connectionId?: string;
  /**
   * Durable channel state: bindings, the operation and delivery journals, approvals and HostUi pairings all
   * live here (an in-memory store when omitted). Pass a durable store for approvals that survive a restart.
   */
  readonly checkpoints?: CheckpointStore;
  readonly leases?: LeaseStore;
  /** Service ownership for the poll cursor and receiver lease, separate from user bindings. */
  readonly cursorOwnership?: OwnershipScope;
  /** Required: maps a sender to a verified grant, or `false`. Missing → {@link ChannelAuthorizeRequiredError}. */
  readonly authorize: (
    input: ChannelAuthorizeInput,
  ) => ChannelAuthorization | false | undefined | Promise<ChannelAuthorization | false | undefined>;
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
  /** Every receiver state change (see `ChannelConnectionHandle.health()`); a throwing listener is ignored. */
  readonly onStateChange?: (health: ChannelConnectionHealth) => void;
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
    },
    media,
  );

  const runtime = createChannelRuntime(agent, {
    deliver: (reply) => adapter.send(reply),
    checkpoints,
    leases,
    redactor: secretRedactor,
    authorize: options.authorize,
    limits: options.limits,
    onAssistantDelta: options.sendDrafts ? (delta) => adapter.sendDraft(delta) : undefined,
    fetchAttachment: (ref) => adapter.fetchAttachment(ref),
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
