// Plan 236 Task 4 (split by plan 263 Task 10): the Slack wire. Payload parsing for both transports
// (Events API and Socket Mode share one parser), and the Web API client.

import { asRecord, ignore } from "@arnilo/prism/util";
import { apiOrigin, chunkText, RetryAfterCapError, readBody } from "./adapter-kit.js";
import { escapeCodePoint, escapeControls } from "./render.js";
import { MAX_ATTACHMENT_META_BYTES, MAX_ATTACHMENT_REFS } from "./runtime-types.js";
import type { ChannelSecretSource } from "./secret-ref.js";
import type { ChannelAttachmentRef, ChannelInboundEvent, ChannelReplyControl, ChannelSendResult } from "./types.js";

export const DEFAULT_API_ORIGIN = "https://slack.com";
const AUTH_TEST_TIMEOUT_MS = 10_000;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const TS_PATTERN = /^\d{1,12}\.\d{1,8}$/;
/** Commands the runtime understands; Slack intercepts a leading `/` as a slash command, so `!new` is accepted too. */
const BANG_COMMAND = /^!(help|status|new|cancel|approve|deny|answer)(?=\s|$)/i;

export class SlackApiError extends Error {
  readonly status?: number;
  readonly retryAfter?: number;
  readonly error?: string;
  readonly kind: "api" | "credential" | "network" | "response";

  constructor(shape: { kind: SlackApiError["kind"]; status?: number; retryAfter?: number; error?: string }) {
    super("Slack API request failed");
    this.name = "SlackApiError";
    this.kind = shape.kind;
    this.status = shape.status;
    this.retryAfter = shape.retryAfter;
    this.error = shape.error;
  }
}

export function asId(value: unknown): string | undefined {
  return typeof value === "string" && ID_PATTERN.test(value) ? value : undefined;
}

export function asTs(value: unknown): string | undefined {
  return typeof value === "string" && TS_PATTERN.test(value) ? value : undefined;
}

/** `<team>:<channel>` is the bound conversation; only the adapter ever builds it. */
export function destination(conversationId: string): { readonly teamId: string; readonly channel: string } | undefined {
  const [teamId, channel, extra] = conversationId.split(":");
  if (extra !== undefined || asId(teamId) === undefined || asId(channel) === undefined) return undefined;
  return { teamId: teamId as string, channel: channel as string };
}

function commandText(text: string): string {
  const trimmed = text.replace(/^(?:\s*<@[A-Z0-9]+>)+\s*/, "").trim();
  return BANG_COMMAND.test(trimmed) ? `/${trimmed.slice(1)}` : trimmed;
}

/**
 * The claims of one Slack sender. `teamId` is the installing workspace (the bound conversation's team);
 * `userTeamId` is the sender's own team, which differs for a Slack Connect guest from another organization;
 * `isExternalShared` is true in a channel shared with another organization or for such a guest.
 */
function slackClaims(input: {
  readonly teamId: string;
  readonly userTeamId: string | undefined;
  readonly enterpriseId: string | undefined;
  readonly externalShared: boolean;
  readonly extra: Readonly<Record<string, string>>;
}): { readonly actorTeamId: string; readonly claims: Readonly<Record<string, unknown>> } {
  const userTeamId = input.userTeamId ?? input.teamId;
  return {
    actorTeamId: userTeamId,
    claims: {
      platform: "slack",
      teamId: input.teamId,
      userTeamId,
      ...(input.enterpriseId === undefined ? {} : { enterpriseId: input.enterpriseId }),
      isExternalShared: input.externalShared || userTeamId !== input.teamId,
      ...input.extra,
    },
  };
}

function fileMeta(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= MAX_ATTACHMENT_META_BYTES ? value : undefined;
}

/**
 * Attachment refs for a Slack `files` array: the file id, never `url_private`. A host that wants the bytes
 * supplies `fetchAttachment` (for example through `files.info` with its bot token); without it, or for a
 * kind the agent does not accept, the runtime answers with the unsupported-media notice.
 */
function slackFileRefs(files: unknown): ChannelAttachmentRef[] {
  if (!Array.isArray(files)) return [];
  const refs: ChannelAttachmentRef[] = [];
  for (const raw of files.slice(0, MAX_ATTACHMENT_REFS)) {
    const file = asRecord(raw);
    const id = asId(file?.id);
    if (id === undefined) continue;
    const mimeType = fileMeta(file?.mimetype);
    const fileName = fileMeta(file?.name);
    const size = file?.size;
    const kind = mimeType?.startsWith("image/") ? "image" : mimeType?.startsWith("audio/") ? "voice" : "document";
    refs.push({
      kind,
      transportFileId: id,
      ...(mimeType === undefined ? {} : { mimeType }),
      ...(typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? { byteLength: size } : {}),
      ...(fileName === undefined ? {} : { fileName }),
    });
  }
  return refs;
}

/** How a parser treats channel messages; without `followUpBotUserId` only mentions and DMs become events. */
export interface SlackParseOptions {
  /** The bot's user id. When set, an unmentioned reply in a channel thread becomes a `followUp` event. */
  readonly followUpBotUserId?: string;
}

/**
 * A reply in a public or private channel's thread that does not mention the bot. Slack also sends a mention as
 * a `message`, under another event id, so that copy is skipped: its `app_mention` is the turn.
 */
function isFollowUp(event: Record<string, unknown>, botUserId: string | undefined): boolean {
  if (botUserId === undefined || event.type !== "message") return false;
  if (event.channel_type !== "channel" && event.channel_type !== "group") return false;
  if (asTs(event.thread_ts) === undefined || event.thread_ts === event.ts) return false;
  return typeof event.text !== "string" || !(event.text.includes(`<@${botUserId}>`) || event.text.includes(`<@${botUserId}|`));
}

/** Parse one `event_callback` body (HTTP or a Socket Mode `events_api` payload). */
export function parseSlackEventCallback(
  connectionId: string,
  body: unknown,
  options: SlackParseOptions = {},
): ChannelInboundEvent | undefined {
  const envelope = asRecord(body);
  const event = asRecord(envelope?.event);
  if (envelope?.type !== "event_callback" || event === undefined) return undefined;
  const eventId = asId(envelope.event_id);
  const teamId = asId(envelope.team_id) ?? asId(event.team);
  // The bot's own messages and every edit or join carry `bot_id` or a `subtype`. A `file_share` is a user
  // message with files: it becomes a turn with attachment refs (plan 263 Task 8), never a silent drop.
  const fileShare = event.subtype === "file_share";
  if (eventId === undefined || teamId === undefined || event.bot_id !== undefined) return undefined;
  if (event.subtype !== undefined && !fileShare) return undefined;
  const isMention = event.type === "app_mention";
  const isDirect = event.type === "message" && event.channel_type === "im";
  const followUp = isFollowUp(event, options.followUpBotUserId);
  if (!isMention && !isDirect && !followUp) return undefined;
  const user = asId(event.user);
  const channel = asId(event.channel);
  const ts = asTs(event.ts);
  if (user === undefined || channel === undefined || ts === undefined) return undefined;
  if (typeof event.text !== "string" && !fileShare) return undefined;
  const text = commandText(typeof event.text === "string" ? event.text : "");
  const attachments = slackFileRefs(event.files);
  if (fileShare && attachments.length === 0) return undefined;
  if (text.length === 0 && attachments.length === 0) return undefined;
  // A mention starts (or continues) a thread on the mentioning message; a DM threads only when the user did.
  const threadId = isMention ? (asTs(event.thread_ts) ?? ts) : asTs(event.thread_ts);
  const { actorTeamId, claims } = slackClaims({
    teamId,
    userTeamId: asId(event.user_team),
    enterpriseId: asId(envelope.enterprise_id),
    externalShared: envelope.is_ext_shared_channel === true || event.is_ext_shared_channel === true,
    extra: { channelType: isDirect ? "im" : "channel", eventType: String(event.type) },
  });
  return {
    connectionId,
    externalConversationId: `${teamId}:${channel}`,
    externalActorId: `${actorTeamId}:${user}`,
    eventId,
    text,
    ...(threadId === undefined ? {} : { threadId }),
    ...(followUp ? { followUp } : {}),
    ...(attachments.length === 0 ? {} : { attachments }),
    receivedAt: new Date().toISOString(),
    claims,
  };
}

/** Parse one `block_actions` payload whose value is a server-issued approval or host-UI control. */
export function parseSlackBlockActions(connectionId: string, body: unknown): ChannelInboundEvent | undefined {
  const payload = asRecord(body);
  if (payload?.type !== "block_actions") return undefined;
  const user = asRecord(payload.user);
  const container = asRecord(payload.container);
  const message = asRecord(payload.message);
  const action = Array.isArray(payload.actions) && payload.actions.length === 1 ? asRecord(payload.actions[0]) : undefined;
  const userId = asId(user?.id);
  const teamId = asId(asRecord(payload.team)?.id) ?? asId(user?.team_id);
  const channel = asId(asRecord(payload.channel)?.id) ?? asId(container?.channel_id);
  const messageTs = asTs(container?.message_ts);
  const actionTs = asTs(action?.action_ts);
  const value = typeof action?.value === "string" ? action.value : undefined;
  if (
    userId === undefined ||
    teamId === undefined ||
    channel === undefined ||
    messageTs === undefined ||
    actionTs === undefined ||
    value === undefined
  ) {
    return undefined;
  }
  const uiMatch = /^q:([A-Za-z0-9_-]{43}):([0-7])$/.exec(value);
  const match = /^p:([ad]):([A-Za-z0-9_-]{32,64})$/.exec(value);
  if (uiMatch === null && match === null) return undefined;
  const parent = asTs(container?.thread_ts) ?? asTs(message?.thread_ts);
  // A thread parent reports its own ts as `thread_ts`; only a reply belongs to a thread.
  const threadId = parent !== undefined && parent !== messageTs ? parent : undefined;
  const { actorTeamId, claims } = slackClaims({
    teamId,
    userTeamId: asId(user?.team_id),
    enterpriseId: asId(asRecord(payload.enterprise)?.id),
    externalShared: payload.is_ext_shared_channel === true,
    extra: { control: "approval" },
  });
  return {
    connectionId,
    externalConversationId: `${teamId}:${channel}`,
    externalActorId: `${actorTeamId}:${userId}`,
    eventId: `${messageTs}:${actionTs}:${userId}`,
    text: uiMatch ? `/answer ${uiMatch[1]} ${uiMatch[2]}` : "",
    ...(match
      ? { approval: { token: match[2] as string, outcome: match[1] === "a" ? ("allow_once" as const) : ("reject_once" as const) } }
      : {}),
    ...(threadId === undefined ? {} : { threadId }),
    receivedAt: new Date().toISOString(),
    claims,
  };
}

export function parsePayload(connectionId: string, body: unknown, options?: SlackParseOptions): ChannelInboundEvent | undefined {
  return parseSlackEventCallback(connectionId, body, options) ?? parseSlackBlockActions(connectionId, body);
}

/**
 * Splits at paragraph, line and word boundaries (never inside a fenced code block that fits a chunk),
 * then escapes each chunk. `limit` counts the escaped text, so no chunk exceeds it and no entity is split.
 */
export function chunkSlackText(text: string, limit: number): readonly string[] {
  return chunkText(text, { maxChars: limit, unitLength: (codePoint) => escapeCodePoint(codePoint).length }).map(escapeControls);
}

/** The controls as Block Kit buttons: `undefined` for none, `null` when they do not fit. */
export function actionsBlock(controls: readonly ChannelReplyControl[] | undefined): Record<string, unknown> | null | undefined {
  if (controls === undefined) return undefined;
  if (controls.length === 0 || controls.length > 8) return null;
  const elements: Record<string, unknown>[] = [];
  for (const [index, control] of controls.entries()) {
    if (
      typeof control?.label !== "string" ||
      typeof control.value !== "string" ||
      control.label.length === 0 ||
      control.label.length > 75 ||
      control.value.length > 2000
    ) {
      return null;
    }
    elements.push({
      type: "button",
      action_id: `prism_${index}`,
      text: { type: "plain_text", text: control.label, emoji: false },
      value: control.value,
    });
  }
  return { type: "actions", elements };
}

export function knownSendFailure(error: SlackApiError): string {
  if (error.status === 429 || error.error === "ratelimited") return "slack_rate_limited";
  if (error.kind === "credential" || ["invalid_auth", "not_authed", "token_revoked", "account_inactive"].includes(error.error ?? ""))
    return "slack_unauthorized";
  if (["not_in_channel", "channel_not_found", "is_archived", "restricted_action"].includes(error.error ?? "")) return "slack_forbidden";
  return "slack_api_error";
}

class SlackDeliveryUnknownError extends Error {
  constructor() {
    super("Slack delivery outcome unknown");
    this.name = "SlackDeliveryUnknownError";
  }
}

/** The outcome of a failed text send; throws when the text may have landed. */
export function textFailure(error: unknown, sent: boolean): ChannelSendResult {
  if (!sent && error instanceof RetryAfterCapError) {
    return { delivered: false, reason: `slack_rate_limited:retry_after_${error.seconds}s` };
  }
  // A network error, or any failure after a chunk landed, cannot prove non-delivery.
  if (sent || !(error instanceof SlackApiError) || error.kind === "network" || error.kind === "response")
    throw new SlackDeliveryUnknownError();
  return { delivered: false, reason: knownSendFailure(error) };
}

export interface SlackApi {
  call(method: string, body: Record<string, unknown>, signal: AbortSignal, token?: ChannelSecretSource): Promise<Record<string, unknown>>;
  /** A form-encoded call, for the methods that ignore a JSON body (`files.getUploadURLExternal`). */
  form(method: string, body: Readonly<Record<string, string>>, signal: AbortSignal): Promise<Record<string, unknown>>;
}

export function slackApi(options: {
  /** Absent only for `oauth.v2.access`, which carries the app's own credentials in its body. */
  botToken?: ChannelSecretSource;
  apiOrigin?: string;
  fetch?: typeof globalThis.fetch;
  maxResponseBytes: number;
}): SlackApi {
  const origin = apiOrigin(options.apiOrigin, DEFAULT_API_ORIGIN, "Slack");
  const fetcher = options.fetch ?? globalThis.fetch;

  async function post(
    method: string,
    contentType: string,
    body: string,
    signal: AbortSignal,
    token: ChannelSecretSource | undefined,
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = { "content-type": contentType };
    if (token !== undefined) {
      let secret: string;
      try {
        secret = await token();
      } catch {
        throw new SlackApiError({ kind: "credential" });
      }
      if (!secret || Buffer.byteLength(secret, "utf8") > 1024) throw new SlackApiError({ kind: "credential" });
      headers.authorization = `Bearer ${secret}`;
    }
    let response: Response;
    try {
      response = await fetcher(`${origin}/api/${method}`, {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal,
      });
    } catch {
      throw new SlackApiError({ kind: "network" });
    }
    if (response.status === 429) {
      const seconds = Number(response.headers.get("retry-after"));
      await response.body?.cancel().catch(ignore("the throttled response body is discarded; the 429 is the error"));
      throw new SlackApiError({
        kind: "api",
        status: 429,
        retryAfter: Number.isFinite(seconds) && seconds >= 0 ? seconds : 1,
      });
    }
    let payload: Record<string, unknown> | undefined;
    try {
      payload = asRecord(JSON.parse((await readBody(response, options.maxResponseBytes)).toString("utf8")));
    } catch {
      throw new SlackApiError({ kind: "response", status: response.status });
    }
    if (!response.ok || payload?.ok !== true) {
      const error = typeof payload?.error === "string" && /^[a-z_]{1,64}$/.test(payload.error) ? payload.error : undefined;
      throw new SlackApiError({ kind: "api", status: response.status, ...(error === undefined ? {} : { error }) });
    }
    return payload;
  }

  return {
    call: (method, body, signal, token = options.botToken) =>
      post(method, "application/json; charset=utf-8", JSON.stringify(body), signal, token),
    form: (method, body, signal) =>
      post(method, "application/x-www-form-urlencoded", new URLSearchParams(body).toString(), signal, options.botToken),
  };
}

/** The bot's own user id (`auth.test`). Follow-ups need it, so a failure stops the connection. */
export async function slackBotUserId(api: SlackApi): Promise<string> {
  const result = await api.call("auth.test", {}, AbortSignal.timeout(AUTH_TEST_TIMEOUT_MS)).catch((error: unknown) => {
    throw new Error("Slack followUps needs the bot's user id, and auth.test failed", { cause: error });
  });
  const id = asId(result.user_id);
  if (id === undefined) throw new Error("Slack followUps needs the bot's user id, and auth.test returned none");
  return id;
}
