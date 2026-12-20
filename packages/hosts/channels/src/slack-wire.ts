// Plan 236 Task 4 (split by plan 263 Task 10): the Slack wire. Payload parsing for both transports
// (Events API and Socket Mode share one parser), and the Web API client.
import { apiOrigin, readBody } from "./adapter-kit.js";
import { MAX_ATTACHMENT_META_BYTES, MAX_ATTACHMENT_REFS } from "./runtime-types.js";
import type { ChannelSecretSource } from "./secret-ref.js";
import type { ChannelAttachmentRef, ChannelInboundEvent } from "./types.js";

const DEFAULT_API_ORIGIN = "https://slack.com";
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

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function asId(value: unknown): string | undefined {
  return typeof value === "string" && ID_PATTERN.test(value) ? value : undefined;
}

export function asTs(value: unknown): string | undefined {
  return typeof value === "string" && TS_PATTERN.test(value) ? value : undefined;
}

/** Slack `mrkdwn` control characters; escaping keeps model text from forming `<!channel>` or links. */
export function escapeCodePoint(codePoint: string): string {
  return codePoint === "&" ? "&amp;" : codePoint === "<" ? "&lt;" : codePoint === ">" ? "&gt;" : codePoint;
}

/** Escape, then split on code points so no chunk exceeds `limit` and no entity or pair is split. */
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

/** Parse one `event_callback` body (HTTP or a Socket Mode `events_api` payload). */
export function parseSlackEventCallback(connectionId: string, body: unknown): ChannelInboundEvent | undefined {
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
  if (!isMention && !isDirect) return undefined;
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

export function parsePayload(connectionId: string, body: unknown): ChannelInboundEvent | undefined {
  return parseSlackEventCallback(connectionId, body) ?? parseSlackBlockActions(connectionId, body);
}

export function knownSendFailure(error: SlackApiError): string {
  if (error.status === 429 || error.error === "ratelimited") return "slack_rate_limited";
  if (error.kind === "credential" || ["invalid_auth", "not_authed", "token_revoked", "account_inactive"].includes(error.error ?? ""))
    return "slack_unauthorized";
  if (["not_in_channel", "channel_not_found", "is_archived", "restricted_action"].includes(error.error ?? "")) return "slack_forbidden";
  return "slack_api_error";
}

export interface SlackApi {
  call(method: string, body: Record<string, unknown>, signal: AbortSignal, token?: ChannelSecretSource): Promise<Record<string, unknown>>;
}

export function slackApi(options: {
  botToken: ChannelSecretSource;
  apiOrigin?: string;
  fetch?: typeof globalThis.fetch;
  maxResponseBytes: number;
}): SlackApi {
  const origin = apiOrigin(options.apiOrigin, DEFAULT_API_ORIGIN, "Slack");
  const fetcher = options.fetch ?? globalThis.fetch;
  return {
    async call(method, body, signal, token = options.botToken) {
      let secret: string;
      try {
        secret = await token();
      } catch {
        throw new SlackApiError({ kind: "credential" });
      }
      if (!secret || Buffer.byteLength(secret, "utf8") > 1024) throw new SlackApiError({ kind: "credential" });
      let response: Response;
      try {
        response = await fetcher(`${origin}/api/${method}`, {
          method: "POST",
          headers: { authorization: `Bearer ${secret}`, "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify(body),
          redirect: "error",
          signal,
        });
      } catch {
        throw new SlackApiError({ kind: "network" });
      }
      if (response.status === 429) {
        const seconds = Number(response.headers.get("retry-after"));
        await response.body?.cancel().catch(() => undefined);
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
    },
  };
}
