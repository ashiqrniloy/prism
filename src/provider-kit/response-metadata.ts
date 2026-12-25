import type { JsonObject, ProviderEvent } from "../contracts.js";
import { redactSecrets } from "../redaction.js";
import { ignore } from "../util/ignore.js";
import { isRecord } from "../util/records.js";
import { utf8ByteLength } from "../util/text.js";
import { cleanObject } from "./json.js";

const MAX_RESPONSE_METADATA_BYTES = 4_096;
const MAX_RESPONSE_METADATA_KEYS = 64;
/** Longer ids are dropped, not cut: a cut id points at nothing. */
const MAX_RESPONSE_VALUE_CHARS = 256;

/** Headers that can hold a credential or a session; an `onResponse` callback never sees them. */
const DENIED_HEADERS = [
  "authorization",
  "proxy-authorization",
  "www-authenticate",
  "proxy-authenticate",
  "authentication-info",
  "proxy-authentication-info",
  "cookie",
  "set-cookie",
  "set-cookie2",
  "x-api-key",
  "api-key",
  "x-amz-security-token",
] as const;

/**
 * Reads the request id and rate-limit headers most providers send. Reset values stay as the provider wrote them (a
 * duration such as `6m0s`, or a timestamp). A malformed number or an oversized value is left out; `undefined` when
 * nothing was found.
 */
export function standardResponseMetadata(headers: Headers): JsonObject | undefined {
  const rateLimit = cleanObject({
    remainingRequests: readCount(headers, "x-ratelimit-remaining-requests", "anthropic-ratelimit-requests-remaining"),
    remainingTokens: readCount(headers, "x-ratelimit-remaining-tokens", "anthropic-ratelimit-tokens-remaining"),
    resetRequests: readText(headers, "x-ratelimit-reset-requests", "anthropic-ratelimit-requests-reset"),
    resetTokens: readText(headers, "x-ratelimit-reset-tokens", "anthropic-ratelimit-tokens-reset"),
  });
  const metadata = cleanObject({
    requestId: readText(headers, "x-request-id", "request-id"),
    rateLimit: Object.keys(rateLimit).length > 0 ? rateLimit : undefined,
  });
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

/**
 * Runs an `onResponse` callback on a filtered copy of the headers. This is telemetry, so it never fails the turn: a
 * throw, a non-object, an empty object or a result over the bounds gives `undefined`.
 */
export function readResponseMetadata(
  read: (response: { readonly status: number; readonly headers: Headers }) => JsonObject | undefined,
  response: Response,
  secrets: readonly (string | undefined)[],
): JsonObject | undefined {
  const headers = new Headers(response.headers);
  for (const name of DENIED_HEADERS) headers.delete(name);
  try {
    const text = JSON.stringify(read({ status: response.status, headers }));
    if (text === undefined) return undefined;
    const metadata = redactSecrets<unknown>(JSON.parse(text), secrets);
    if (!isRecord(metadata)) return undefined;
    const keys = Object.keys(metadata).length;
    if (keys === 0 || keys > MAX_RESPONSE_METADATA_KEYS) return undefined;
    return utf8ByteLength(JSON.stringify(metadata)) <= MAX_RESPONSE_METADATA_BYTES ? (metadata as JsonObject) : undefined;
  } catch (error) {
    return ignore("response metadata is telemetry; a broken extractor must not fail the turn")(error);
  }
}

/** Puts the response metadata on a terminal event; every other event, and every event without metadata, is unchanged. */
export function withResponseMetadata(event: ProviderEvent, response: JsonObject | undefined): ProviderEvent {
  if (response === undefined) return event;
  if (event.type === "done") return { ...event, response };
  if (event.type === "error") return { ...event, error: { ...event.error, details: { response } } };
  return event;
}

/** The model id a response body names, or `undefined` when it names none or an unusable one. */
export function readResponseModel(value: unknown, secrets: readonly (string | undefined)[]): string | undefined {
  if (typeof value !== "string" || !value || value.length > MAX_RESPONSE_VALUE_CHARS) return undefined;
  return redactSecrets(value, secrets);
}

function readText(headers: Headers, ...names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = headers.get(name)?.trim();
    if (value && value.length <= MAX_RESPONSE_VALUE_CHARS) return value;
  }
  return undefined;
}

function readCount(headers: Headers, ...names: readonly string[]): number | undefined {
  const text = readText(headers, ...names);
  const value = text === undefined ? Number.NaN : Number(text);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}
