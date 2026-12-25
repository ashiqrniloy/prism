// Plan 270 Task 7: the Microsoft Teams adapter on the Bot Framework REST API, without its SDK. Teams pushes every
// activity to the host's endpoint, so there is no receiver to run: `start` only proves the app credentials.
import { pinnedFetch } from "@arnilo/prism/net";
import { asRecord, ignore } from "@arnilo/prism/util";
import { BodyReadError } from "@arnilo/prism-hosts/kit";
import {
  assertConnectionId,
  backoffDelayMs,
  chunkText,
  platformLimit,
  RetryAfterCapError,
  readBody,
  safeReport,
  sendWithRetry,
} from "../adapter-kit.js";
import { retryableAdmission } from "../admission.js";
import type { CheckpointStore } from "../checkpoint-contract.js";
import { DEFAULT_CHANNEL_LIMITS } from "../limits.js";
import { createMemoryCheckpointStore } from "../memory-stores.js";
import { deliverFiles } from "../outbound-files.js";
import { JwtRefusedError, retryAfterMs } from "../platform-http.js";
import { assertTextFormat, type ChannelTextFormat, renderPieces } from "../render.js";
import type { ChannelSecretSource } from "../secret-ref.js";
import type { ChannelAdapter, ChannelReceive, ChannelReceiverReport, ChannelReply, ChannelReplyFile, ChannelSendResult } from "../types.js";
import { GUID, parseTeamsActivity, THREAD_ID, teamsAddress, teamsTenant } from "./activity.js";
import { createTeamsAddresses, type TeamsAddress } from "./addresses.js";
import { createTeamsToken, createTeamsVerifier, TeamsCredentialError, type TeamsVoucher } from "./auth.js";
import { cardUnits, teamsCard } from "./cards.js";

const limit = platformLimit("Teams");

/** Teams takes about 100 KB per message, counted in UTF-16. */
const TEAMS_TEXT_CODE_UNITS = 28_000;
const TEAMS_CARD_CODE_UNITS = 24_000;
const DEFAULT_MAX_REQUEST_BYTES = 256 * 1024;
const MAX_SEND_ATTEMPTS = 5;
const SEND_TIMEOUT_MS = 30_000;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 20_000;
/** Statuses Microsoft asks bots to retry, and an unavailable service. */
const RETRY_STATUSES: ReadonlySet<number> = new Set([412, 429, 502, 503, 504]);
/** Pictures Teams shows from a data URL. */
const INLINE_IMAGES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif"]);

class TeamsApiError extends Error {
  constructor(
    /** Absent when no answer arrived. */
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super("Teams API request failed");
    this.name = "TeamsApiError";
  }
}

export interface TeamsAdapterOptions {
  /** Stable host-selected connection id; it is never read from Teams input. */
  readonly connectionId: string;
  /** The bot's Microsoft app (client) id, a GUID. */
  readonly appId: string;
  /** The app's client secret; it never reaches events or errors. */
  readonly appPassword: ChannelSecretSource;
  /** The Entra tenant of the single-tenant bot, a GUID. Activities of any other tenant are refused. */
  readonly tenantId: string;
  /** Keeps each conversation's address (default: in memory, so nothing can be sent after a restart until a message arrives). */
  readonly checkpoints?: CheckpointStore;
  /** See `TeamsConnectOptions.followUps`. */
  readonly followUps?: "thread";
  /** How a final reply's Markdown is sent (default `"markdown"`). Notices are always plain. */
  readonly format?: ChannelTextFormat;
  /** Largest activity read (default 256 KiB). */
  readonly maxRequestBytes?: number;
  /** Longest `Retry-After` a send waits out (default 60,000 ms, the channel `maxRetryAfterMs` limit). */
  readonly maxRetryAfterMs?: number;
  /** Replaces the DNS-pinned client for every request to Microsoft. */
  readonly fetch?: typeof globalThis.fetch;
  /** `degraded` with `ERR_PRISM_CHANNEL_AUTH` when Microsoft refuses the app credentials, `running` when it takes them again. */
  readonly onReceiverState?: ChannelReceiverReport;
  /** Sees each access token before its first use, so the host can redact it. */
  readonly onToken?: (token: string) => void;
}

export interface TeamsAdapter extends ChannelAdapter {
  /** The messaging endpoint: checks the Bot Framework token, then admits the activity. */
  handleRequest(request: Request, receive: ChannelReceive): Promise<Response>;
  /** Admits an activity the host has already verified; its `serviceUrl` is trusted. */
  receiveVerified(activity: unknown, receive: ChannelReceive): Promise<unknown>;
}

/** The outcome of a failed send; throws when the message may have landed. */
function sendFailure(error: unknown, sent: boolean): ChannelSendResult {
  if (!sent) {
    if (error instanceof RetryAfterCapError) return { delivered: false, reason: `teams_rate_limited:retry_after_${error.seconds}s` };
    if (error instanceof TeamsCredentialError) {
      return { delivered: false, reason: error.refused ? "teams_unauthorized" : "teams_token_unavailable" };
    }
    if (error instanceof TeamsApiError && error.status !== undefined && error.status < 500) {
      const reasons: Readonly<Record<number, string>> = {
        401: "teams_unauthorized",
        403: "teams_forbidden",
        413: "teams_message_too_large",
        429: "teams_rate_limited",
      };
      return { delivered: false, reason: reasons[error.status] ?? "teams_api_error" };
    }
  }
  throw new Error("Teams delivery outcome unknown");
}

function answer(status: number, text?: string): Response {
  return new Response(text ?? null, { status });
}

/** Creates the Teams adapter. The host mounts `handleRequest` as the bot's messaging endpoint. */
export function createTeamsAdapter(options: TeamsAdapterOptions): TeamsAdapter {
  const { connectionId } = options;
  assertConnectionId(connectionId, "Teams");
  if (!GUID.test(options.appId)) throw new TypeError("Teams appId must be the app's GUID");
  if (!GUID.test(options.tenantId)) throw new TypeError("Teams tenantId must be the tenant's GUID");
  if (typeof options.appPassword !== "function") throw new TypeError("Teams appPassword must be a secret source, not a literal");
  assertTextFormat(options.format, "Teams");
  const tenantId = options.tenantId.toLowerCase();
  const maxRequestBytes = limit(options.maxRequestBytes, DEFAULT_MAX_REQUEST_BYTES, 1024, "maxRequestBytes");
  const maxRetryAfterMs = limit(options.maxRetryAfterMs, DEFAULT_CHANNEL_LIMITS.maxRetryAfterMs, 1, "maxRetryAfterMs");
  const report = safeReport(options.onReceiverState);
  const verify = createTeamsVerifier({ appId: options.appId, fetch: options.fetch });
  const tokens = createTeamsToken({ ...options, tenantId });
  const addresses = createTeamsAddresses(connectionId, options.checkpoints ?? createMemoryCheckpointStore());
  const controller = new AbortController();
  let refused = false;

  async function accessToken(): Promise<string> {
    try {
      const token = await tokens.get();
      if (refused) report("running");
      refused = false;
      return token;
    } catch (error) {
      if (error instanceof TeamsCredentialError && error.refused) {
        refused = true;
        report("degraded", { code: "ERR_PRISM_CHANNEL_AUTH", message: error.message });
      }
      throw error;
    }
  }

  async function post(url: URL, body: string): Promise<string | undefined> {
    const token = await accessToken();
    const init: RequestInit = {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${token}` },
      body,
      redirect: "error",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(SEND_TIMEOUT_MS)]),
    };
    let response: Response;
    try {
      response = await (options.fetch === undefined ? pinnedFetch(url, init, { errorPrefix: "Teams send" }) : options.fetch(url, init));
    } catch {
      throw new TeamsApiError();
    }
    if (!response.ok) {
      await response.body?.cancel().catch(ignore("the refused response body is discarded; its status is the error"));
      if (response.status === 401) tokens.drop(token);
      throw new TeamsApiError(response.status, retryAfterMs(response.headers.get("retry-after")));
    }
    try {
      const id = asRecord(JSON.parse((await readBody(response, maxRequestBytes)).toString("utf8")))?.id;
      return typeof id === "string" ? id : undefined;
    } catch (error) {
      ignore("the message was accepted; only its id is missing")(error);
      return undefined;
    }
  }

  function sendActivity(
    address: TeamsAddress,
    threadId: string | undefined,
    activity: Record<string, unknown>,
  ): Promise<string | undefined> {
    const conversation = threadId === undefined ? address.conversationId : `${address.conversationId};messageid=${threadId}`;
    const url = new URL(`${address.serviceUrl.replace(/\/+$/, "")}/v3/conversations/${encodeURIComponent(conversation)}/activities`);
    const body = JSON.stringify({ type: "message", ...activity });
    let attempt = 0;
    let renewed = false;
    return sendWithRetry(() => post(url, body), {
      maxAttempts: MAX_SEND_ATTEMPTS,
      maxRetryAfterMs,
      signal: controller.signal,
      retryAfterMs(error) {
        const api = error instanceof TeamsApiError ? error : undefined;
        if (api?.status === 401 && !renewed) {
          renewed = true;
          return 0;
        }
        // Nothing was sent without a token, so a failed token request is safe to repeat.
        const tokenFailed = error instanceof TeamsCredentialError && !error.refused;
        if (!tokenFailed && (api?.status === undefined || !RETRY_STATUSES.has(api.status))) return undefined;
        attempt += 1;
        return api?.retryAfterMs ?? backoffDelayMs(attempt, RETRY_BASE_MS, RETRY_MAX_MS);
      },
    });
  }

  /** The messages of a reply: text, and for a reply with buttons a card last. `undefined` when the buttons do not fit. */
  function messages(reply: ChannelReply): Record<string, unknown>[] | undefined {
    const plain = (text: string) => ({ text, textFormat: "plain" });
    if (reply.card === true || reply.controls !== undefined) {
      const chunks = reply.card === true ? [reply.text] : chunkText(reply.text, { maxChars: TEAMS_CARD_CODE_UNITS / 4 });
      const card = teamsCard(chunks.pop() ?? "", reply.controls ?? [], reply.threadId);
      return card === undefined ? undefined : [...chunks.map(plain), { attachments: [card] }];
    }
    const pieces = options.format === "plain" || reply.kind !== "final" ? [] : renderPieces("teams", reply.text, TEAMS_TEXT_CODE_UNITS);
    if (pieces.length > 0) return pieces.map((piece) => ({ text: piece.text, textFormat: "extendedmarkdown" }));
    return chunkText(reply.text, { maxChars: TEAMS_TEXT_CODE_UNITS }).map(plain);
  }

  function fileActivity(file: ChannelReplyFile): Record<string, unknown> {
    if (!INLINE_IMAGES.has(file.mimeType)) throw new Error("Teams bots can send only PNG, JPEG and GIF files without a consent card");
    const contentUrl = `data:${file.mimeType};base64,${Buffer.from(file.bytes).toString("base64")}`;
    return { attachments: [{ contentType: file.mimeType, contentUrl, name: file.fileName }] };
  }

  async function receiveVerified(activity: unknown, receive: ChannelReceive): Promise<unknown> {
    const event = parseTeamsActivity(connectionId, activity, options);
    const address = teamsAddress(activity);
    if (
      event === undefined ||
      address?.externalConversationId !== event.externalConversationId ||
      !event.externalActorId.startsWith(`${tenantId}:`)
    ) {
      return undefined;
    }
    addresses.remember(address.externalConversationId, { serviceUrl: address.serviceUrl, conversationId: address.conversationId });
    // Known to the redactor before the run starts: the reply is redacted and journaled before it is sent.
    await accessToken();
    const admission = await receive(event);
    // Only a sender the host admitted makes it write.
    if (asRecord(admission)?.status === "accepted") await addresses.save(address.externalConversationId);
    return admission;
  }

  return {
    connectionId,
    capabilities: {
      acknowledgement: "deadline",
      controls: "callback",
      maxTextCodeUnits: TEAMS_TEXT_CODE_UNITS,
      maxCardCodeUnits: TEAMS_CARD_CODE_UNITS,
      cardCodeUnits: cardUnits,
    },
    async start() {
      if (controller.signal.aborted) throw new Error("Teams adapter is stopped");
      await accessToken();
    },
    async send(reply) {
      if (reply.connectionId !== connectionId) return { delivered: false, reason: "invalid_destination" };
      if (reply.threadId !== undefined && !THREAD_ID.test(reply.threadId)) return { delivered: false, reason: "invalid_destination" };
      const address = await addresses.find(reply.externalConversationId).catch(ignore("an unreadable address is an unknown one"));
      if (!address) return { delivered: false, reason: "unknown_conversation" };
      const activities = messages(reply);
      if (activities === undefined) return { delivered: false, reason: "invalid_controls" };
      if (activities.length === 0 && !reply.files?.length) return { delivered: false, reason: "empty_reply" };
      let messageId: string | undefined;
      let sent = false;
      try {
        for (const activity of activities) {
          messageId = (await sendActivity(address, reply.threadId, activity)) ?? messageId;
          sent = true;
        }
      } catch (error) {
        return sendFailure(error, sent);
      }
      return await deliverFiles(
        reply.files,
        sent ? { messageId } : undefined,
        async (file) => await sendActivity(address, reply.threadId, fileActivity(file)),
        (text) => sendActivity(address, reply.threadId, { text, textFormat: "plain" }),
      );
    },
    async stop() {
      controller.abort(new Error("Teams adapter stopped"));
    },
    receiveVerified,
    async handleRequest(request, receive) {
      if (request.method !== "POST") return answer(405, "Method not allowed");
      let voucher: TeamsVoucher;
      try {
        voucher = await verify(request.headers.get("authorization"));
      } catch (error) {
        return error instanceof JwtRefusedError ? answer(401, "Unauthorized") : answer(503, "Unavailable");
      }
      let activity: Record<string, unknown> | undefined;
      try {
        activity = asRecord(JSON.parse((await readBody(request, maxRequestBytes)).toString("utf8")));
      } catch (error) {
        const tooLarge = error instanceof BodyReadError && error.reason === "too_large";
        return tooLarge ? answer(413, "Payload too large") : answer(400, "Malformed request");
      }
      if (activity === undefined) return answer(400, "Malformed request");
      // The token vouches for one service URL, and its key for the channels it may speak for.
      if (activity.channelId !== "msteams" || !voucher.endorsements.includes("msteams")) return answer(401, "Unauthorized");
      if (activity.serviceUrl !== voucher.serviceUrl) return answer(401, "Unauthorized");
      // An invoke wants a result this adapter has none for; its own cards send messages.
      if (activity.type === "invoke") return answer(501, "Not implemented");
      if (activity.type !== "message") return answer(200);
      if (teamsTenant(activity) !== tenantId) return answer(403, "Forbidden");
      try {
        return retryableAdmission(await receiveVerified(activity, receive)) ? answer(503, "Unavailable") : answer(200);
      } catch {
        return answer(503, "Unavailable");
      }
    },
  };
}
