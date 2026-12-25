// Plan 263 Task 10: the Telegram Bot API client, its errors and the payload readers every Telegram
// module shares. The bot token is resolved per request and never leaves this module.

import { asRecord } from "@arnilo/prism/util";
import { readBoundedBody } from "@arnilo/prism-hosts/kit";
import { apiOrigin, readBody } from "../adapter-kit.js";
import type { ChannelSecretSource } from "../secret-ref.js";

export const DEFAULT_API_ORIGIN = "https://api.telegram.org";
export const DEFAULT_MAX_REQUEST_BYTES = 128 * 1024;
/** Outbound text budget per message (Telegram's limit is 4,096; the rest is headroom). */
export const TELEGRAM_TEXT_CODE_UNITS = 3500;

interface TelegramApiErrorShape {
  readonly status?: number;
  readonly retryAfter?: number;
  readonly kind: "api" | "credential" | "network" | "response";
  /** Telegram refused the message's formatting; its own description never leaves this module. */
  readonly reason?: "parse_entities";
}

export class TelegramApiError extends Error {
  readonly status?: number;
  readonly retryAfter?: number;
  readonly kind: TelegramApiErrorShape["kind"];
  readonly reason?: TelegramApiErrorShape["reason"];

  constructor(shape: TelegramApiErrorShape) {
    super("Telegram API request failed");
    this.name = "TelegramApiError";
    this.status = shape.status;
    this.retryAfter = shape.retryAfter;
    this.kind = shape.kind;
    this.reason = shape.reason;
  }
}

export function asId(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= 128) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return undefined;
}

export function asPositiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function updateId(update: Record<string, unknown>): number | undefined {
  const value = update.update_id;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** The id of a callback query Telegram needs acknowledged, when the update is one. */
export function callbackId(update: Record<string, unknown>): string | undefined {
  const callback = asRecord(update.callback_query);
  if (callback === undefined || typeof callback.id !== "string" || callback.id.length === 0) return undefined;
  if (typeof callback.data === "string" && Buffer.byteLength(callback.data, "utf8") > 64) return undefined;
  return callback.id;
}

function retryAfter(payload: Record<string, unknown>): number | undefined {
  const parameters = asRecord(payload.parameters);
  return parameters === undefined ? undefined : asPositiveInteger(parameters.retry_after);
}

export interface TelegramApi {
  call<T>(method: string, body: Record<string, unknown>, signal: AbortSignal): Promise<T>;
  upload<T>(method: string, form: FormData, signal: AbortSignal): Promise<T>;
  /** Bounded GET of `api.telegram.org/file/bot<token>/<path>`; the token never leaves this module. */
  download(filePath: string, maxBytes: number, signal: AbortSignal): Promise<Uint8Array | undefined>;
}

export function telegramApi(options: {
  readonly botToken: ChannelSecretSource;
  readonly apiOrigin?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly maxResponseBytes: number;
}): TelegramApi {
  const origin = apiOrigin(options.apiOrigin, DEFAULT_API_ORIGIN, "Telegram");
  const fetcher = options.fetch ?? globalThis.fetch;

  async function credential(): Promise<string> {
    const token = await options.botToken();
    if (!token || Buffer.byteLength(token, "utf8") > 1024) throw new TelegramApiError({ kind: "credential" });
    return token;
  }

  async function perform(method: string, init: RequestInit, signal: AbortSignal): Promise<unknown> {
    const token = await credential();
    let response: Response;
    try {
      response = await fetcher(`${origin}/bot${token}/${method}`, { ...init, redirect: "error", signal });
    } catch {
      throw new TelegramApiError({ kind: "network" });
    }
    const payload = asRecord(await readJson(response, options.maxResponseBytes));
    if (!response.ok || payload?.ok !== true) {
      throw new TelegramApiError({
        kind: "api",
        status: typeof payload?.error_code === "number" ? payload.error_code : response.status,
        ...(payload === undefined ? {} : { retryAfter: retryAfter(payload) }),
        ...(typeof payload?.description === "string" && /can't parse entities/i.test(payload.description)
          ? { reason: "parse_entities" as const }
          : {}),
      });
    }
    return payload.result;
  }

  return {
    call<T>(method: string, body: Record<string, unknown>, signal: AbortSignal): Promise<T> {
      return perform(
        method,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
        signal,
      ) as Promise<T>;
    },
    upload<T>(method: string, form: FormData, signal: AbortSignal): Promise<T> {
      return perform(method, { method: "POST", body: form }, signal) as Promise<T>;
    },
    async download(filePath, maxBytes, signal) {
      const token = await credential();
      let response: Response;
      try {
        response = await fetcher(`${origin}/file/bot${token}/${filePath}`, { method: "GET", redirect: "error", signal });
      } catch {
        return undefined;
      }
      if (!response.ok) return undefined;
      try {
        // A declared size over the cap is refused before any byte is read.
        return await readBoundedBody(response, maxBytes);
      } catch {
        return undefined;
      }
    },
  };
}

async function readJson(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.body) return undefined;
  try {
    return JSON.parse((await readBody(response, maxBytes)).toString("utf8")) as unknown;
  } catch {
    throw new TelegramApiError({ kind: "response" });
  }
}

/** A webhook body: bounded JSON (`BodyReadError` when oversize, `SyntaxError` when malformed). */
export async function readRequestJson(request: Request, maxBytes: number): Promise<unknown> {
  return JSON.parse((await readBody(request, maxBytes)).toString("utf8")) as unknown;
}
