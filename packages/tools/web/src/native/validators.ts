/**
 * `ETag` and `Last-Modified`, from an answer and back to the server that sent them (RFC 9110, section 13).
 *
 * Both values are written by a server and later sent as request headers, so one that is long or holds anything but printable
 * ASCII is dropped, on the way in and on the way out. A weak `ETag` is kept as it was sent.
 */
import type { WebValidators } from "../types.js";

const MAX_VALIDATOR_CHARS = 256;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/u;

/** The validators of the answer that `url` gave, or `undefined` when it has none that can be used. */
export function validatorsOf(url: URL, headers: Headers): WebValidators | undefined {
  const etag = usable(headers.get("etag"));
  const lastModified = usable(headers.get("last-modified"));
  if (etag === undefined && lastModified === undefined) return undefined;
  return { url: url.toString(), ...(etag === undefined ? {} : { etag }), ...(lastModified === undefined ? {} : { lastModified }) };
}

/** The conditional headers for a request to `url`. Empty for any URL but the one that sent the validators. */
export function conditionalHeaders(url: URL, validators: WebValidators | undefined): Record<string, string> {
  if (validators === undefined || validators.url !== url.toString()) return {};
  const etag = usable(validators.etag);
  const lastModified = usable(validators.lastModified);
  return {
    ...(etag === undefined ? {} : { "if-none-match": etag }),
    ...(lastModified === undefined ? {} : { "if-modified-since": lastModified }),
  };
}

function usable(value: string | null | undefined): string | undefined {
  return typeof value === "string" && value.length <= MAX_VALIDATOR_CHARS && PRINTABLE_ASCII.test(value) ? value : undefined;
}
