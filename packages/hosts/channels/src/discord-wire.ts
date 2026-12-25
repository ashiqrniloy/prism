// Plan 236 Task 5 (split by plan 263 Task 10): the Discord wire. Message and interaction parsing, and the
// REST client that honors Discord's per-route rate-limit buckets.

import { asRecord } from "@arnilo/prism/util";
import { apiOrigin, delay, readBody } from "./adapter-kit.js";
import type { ChannelSecretSource } from "./secret-ref.js";
import type { ChannelInboundEvent } from "./types.js";

const DEFAULT_API_ORIGIN = "https://discord.com";
const API_PATH = "/api/v10";
const SNOWFLAKE = /^\d{1,20}$/;
/** No `..` segment, so a token can never walk the callback path. */
const INTERACTION_TOKEN = /^(?!.*\.\.)[A-Za-z0-9_-][A-Za-z0-9_.-]{0,511}$/;
const MESSAGE_TYPES = new Set([0, 19]);
/** Commands the runtime understands; `!new` works where a client would open the slash-command picker. */
const BANG_COMMAND = /^!(help|status|new|cancel|approve|deny|answer)(?=\s|$)/i;
const INTERACTION_COMPONENT = 3;

export class DiscordApiError extends Error {
  readonly status?: number;
  readonly retryAfter?: number;
  readonly kind: "api" | "credential" | "network" | "response";

  constructor(shape: { kind: DiscordApiError["kind"]; status?: number; retryAfter?: number }) {
    super("Discord API request failed");
    this.name = "DiscordApiError";
    this.kind = shape.kind;
    this.status = shape.status;
    this.retryAfter = shape.retryAfter;
  }
}

export function asSnowflake(value: unknown): string | undefined {
  return typeof value === "string" && SNOWFLAKE.test(value) ? value : undefined;
}

/** `<guild>:<channel>` or `dm:<channel>`; a thread is its own channel. Only the adapter builds it. */
export function destination(conversationId: string): string | undefined {
  const [scope, channel, extra] = conversationId.split(":");
  if (extra !== undefined || (scope !== "dm" && asSnowflake(scope) === undefined)) return undefined;
  return asSnowflake(channel);
}

function conversationOf(guildId: string | undefined, channelId: string): string {
  return `${guildId ?? "dm"}:${channelId}`;
}

function commandText(text: string): string {
  const trimmed = text.replace(/^(?:\s*<@!?\d{1,20}>)+\s*/, "").trim();
  return BANG_COMMAND.test(trimmed) ? `/${trimmed.slice(1)}` : trimmed;
}

function mentions(data: Record<string, unknown>, botUserId: string): boolean {
  if (Array.isArray(data.mentions) && data.mentions.some((user) => asRecord(user)?.id === botUserId)) return true;
  return typeof data.content === "string" && (data.content.includes(`<@${botUserId}>`) || data.content.includes(`<@!${botUserId}>`));
}

/**
 * Parse one `MESSAGE_CREATE`. Guild messages are admitted only when they mention the bot; DMs always. With
 * `followUps`, an unmentioned guild message is returned as `followUp`; the adapter drops it outside a thread.
 * The bot's own messages are always ignored, and other bots and webhooks unless `allowBots`.
 */
export function parseDiscordMessage(
  connectionId: string,
  data: unknown,
  options: { readonly botUserId: string; readonly allowBots?: boolean; readonly followUps?: boolean },
): ChannelInboundEvent | undefined {
  const message = asRecord(data);
  const author = asRecord(message?.author);
  if (message === undefined || author === undefined) return undefined;
  const id = asSnowflake(message.id);
  const channelId = asSnowflake(message.channel_id);
  const authorId = asSnowflake(author.id);
  if (id === undefined || channelId === undefined || authorId === undefined || typeof message.content !== "string") return undefined;
  if (authorId === options.botUserId) return undefined;
  if ((author.bot === true || author.system === true || message.webhook_id !== undefined) && options.allowBots !== true) return undefined;
  if (typeof message.type === "number" && !MESSAGE_TYPES.has(message.type)) return undefined;
  const guildId = message.guild_id === undefined ? undefined : asSnowflake(message.guild_id);
  if (message.guild_id !== undefined && guildId === undefined) return undefined;
  const followUp = guildId !== undefined && !mentions(message, options.botUserId);
  if (followUp && options.followUps !== true) return undefined;
  const text = commandText(message.content);
  if (text.length === 0) return undefined;
  return {
    connectionId,
    externalConversationId: conversationOf(guildId, channelId),
    externalActorId: authorId,
    eventId: `m:${id}`,
    text,
    ...(followUp ? { followUp } : {}),
    receivedAt: new Date().toISOString(),
    claims: {
      platform: "discord",
      ...(guildId === undefined ? {} : { guildId }),
      channelType: guildId === undefined ? "dm" : "guild",
      eventType: "message",
    },
  };
}

/** Parse one component interaction whose `custom_id` is a server-issued approval or host-UI control. */
export function parseDiscordInteraction(
  connectionId: string,
  data: unknown,
): { readonly event?: ChannelInboundEvent; readonly id: string; readonly token: string } | undefined {
  const interaction = asRecord(data);
  const id = asSnowflake(interaction?.id);
  const token = typeof interaction?.token === "string" && INTERACTION_TOKEN.test(interaction.token) ? interaction.token : undefined;
  if (interaction === undefined || id === undefined || token === undefined || interaction.type !== INTERACTION_COMPONENT) return undefined;
  const ack = { id, token };
  const component = asRecord(interaction.data);
  const user = asRecord(asRecord(interaction.member)?.user) ?? asRecord(interaction.user);
  const userId = asSnowflake(user?.id);
  const channelId = asSnowflake(interaction.channel_id) ?? asSnowflake(asRecord(interaction.channel)?.id);
  const guildId = interaction.guild_id === undefined ? undefined : asSnowflake(interaction.guild_id);
  const value = component?.component_type === 2 && typeof component.custom_id === "string" ? component.custom_id : undefined;
  if (
    userId === undefined ||
    channelId === undefined ||
    value === undefined ||
    (interaction.guild_id !== undefined && guildId === undefined)
  )
    return ack;
  const uiMatch = /^q:([A-Za-z0-9_-]{43}):([0-7])$/.exec(value);
  const match = /^p:([ad]):([A-Za-z0-9_-]{32,64})$/.exec(value);
  if (uiMatch === null && match === null) return ack;
  return {
    ...ack,
    event: {
      connectionId,
      externalConversationId: conversationOf(guildId, channelId),
      externalActorId: userId,
      eventId: `i:${id}`,
      text: uiMatch ? `/answer ${uiMatch[1]} ${uiMatch[2]}` : "",
      ...(match
        ? { approval: { token: match[2] as string, outcome: match[1] === "a" ? ("allow_once" as const) : ("reject_once" as const) } }
        : {}),
      receivedAt: new Date().toISOString(),
      claims: {
        platform: "discord",
        ...(guildId === undefined ? {} : { guildId }),
        channelType: guildId === undefined ? "dm" : "guild",
        control: "approval",
      },
    },
  };
}

export function knownSendFailure(error: DiscordApiError): string {
  if (error.status === 429) return "discord_rate_limited";
  if (error.kind === "credential" || error.status === 401) return "discord_unauthorized";
  if (error.status === 403 || error.status === 404) return "discord_forbidden";
  return "discord_api_error";
}

function seconds(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export interface DiscordApi {
  call(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body: Record<string, unknown> | FormData | undefined,
    signal: AbortSignal,
    options?: { readonly auth?: boolean },
  ): Promise<Record<string, unknown>>;
}

/** Route key for bucket tracking: major parameters (channel id) stay, message ids collapse. */
function routeKey(method: string, path: string): string {
  if (path.startsWith("/interactions/")) return `${method} /interactions`;
  return `${method} ${path.replace(/\/messages\/\d+/, "/messages/:id")}`;
}

/**
 * REST client that honors Discord's per-route buckets: an exhausted bucket (`X-RateLimit-Remaining: 0`)
 * blocks its route until `X-RateLimit-Reset-After`, and a 429 blocks its route (or every route when
 * `global`) for `retry_after` seconds before the caller retries. A block past `maxRetryAfterMs` is never waited out.
 */
export function discordApi(options: {
  botToken: ChannelSecretSource;
  apiOrigin?: string;
  fetch?: typeof globalThis.fetch;
  maxResponseBytes: number;
  /** A route blocked longer than this is refused at once (a 429 carrying the wait) instead of waited out. */
  maxRetryAfterMs: number;
}): DiscordApi {
  const origin = apiOrigin(options.apiOrigin, DEFAULT_API_ORIGIN, "Discord");
  const fetcher = options.fetch ?? globalThis.fetch;
  const routes = new Map<string, string>();
  const blockedUntil = new Map<string, number>();
  let globalUntil = 0;

  function block(key: string, until: number): void {
    if (blockedUntil.size >= 1024 && !blockedUntil.has(key)) blockedUntil.clear();
    blockedUntil.set(key, Math.max(until, blockedUntil.get(key) ?? 0));
  }

  return {
    async call(method, path, body, signal, callOptions = {}) {
      const route = routeKey(method, path);
      const bucketOf = () => routes.get(route) ?? route;
      const wait = Math.max(globalUntil, blockedUntil.get(bucketOf()) ?? 0) - Date.now();
      // Plan 263 Task 10: the bucket wait is capped like every other `retry_after`.
      if (wait > options.maxRetryAfterMs) throw new DiscordApiError({ kind: "api", status: 429, retryAfter: wait / 1000 });
      await delay(wait, signal);
      const headers: Record<string, string> = {};
      if (callOptions.auth !== false) {
        let secret: string;
        try {
          secret = await options.botToken();
        } catch {
          throw new DiscordApiError({ kind: "credential" });
        }
        if (!secret || Buffer.byteLength(secret, "utf8") > 1024) throw new DiscordApiError({ kind: "credential" });
        headers.authorization = `Bot ${secret}`;
      }
      // `fetch` writes a form's own multipart header, with its boundary.
      if (body !== undefined && !(body instanceof FormData)) headers["content-type"] = "application/json";
      let response: Response;
      try {
        response = await fetcher(`${origin}${API_PATH}${path}`, {
          method,
          headers,
          ...(body === undefined ? {} : { body: body instanceof FormData ? body : JSON.stringify(body) }),
          redirect: "error",
          signal,
        });
      } catch {
        throw new DiscordApiError({ kind: "network" });
      }
      const bucket = response.headers.get("x-ratelimit-bucket");
      if (bucket !== null && /^[A-Za-z0-9_-]{1,128}$/.test(bucket)) {
        if (routes.size >= 1024 && !routes.has(route)) routes.clear();
        routes.set(route, bucket);
      }
      const resetAfter = seconds(response.headers.get("x-ratelimit-reset-after"));
      if (response.headers.get("x-ratelimit-remaining") === "0" && resetAfter !== undefined)
        block(bucketOf(), Date.now() + resetAfter * 1000);
      let payload: Record<string, unknown> | undefined;
      let parsed = true;
      try {
        const raw = await readBody(response, options.maxResponseBytes);
        payload = raw.length === 0 ? {} : asRecord(JSON.parse(raw.toString("utf8")));
      } catch {
        parsed = false;
      }
      if (response.status === 429) {
        const retryAfter = seconds(payload?.retry_after) ?? seconds(response.headers.get("retry-after")) ?? 1;
        if (payload?.global === true || response.headers.get("x-ratelimit-global") === "true") globalUntil = Date.now() + retryAfter * 1000;
        else block(bucketOf(), Date.now() + retryAfter * 1000);
        throw new DiscordApiError({ kind: "api", status: 429, retryAfter });
      }
      if (!parsed || payload === undefined) throw new DiscordApiError({ kind: "response", status: response.status });
      if (!response.ok) throw new DiscordApiError({ kind: response.status >= 500 ? "response" : "api", status: response.status });
      return payload;
    },
  };
}
