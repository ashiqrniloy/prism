import { randomUUID } from "node:crypto";
import { assertSsrfAllowedUrl } from "@arnilo/prism";
import { defaultResolver, isLoopbackHostname, type PinnedFetchOptions, resolvePinnedAddress } from "@arnilo/prism/net";
import { isRecord } from "@arnilo/prism/util";
import { A2AConfigError, A2AError } from "./errors.js";

/** Opt-in push notifications (`ServeA2AOptions.push`). Counts and times are in `limits`. */
export interface A2APushOptions {
  readonly enabled: true;
  /** `env:` / `keyring:` ref to the HMAC key that signs every notification. A literal throws. */
  readonly signingKey: string;
  /** Webhook hostnames callers may register, matched exactly. Default: any public host. */
  readonly allowHosts?: readonly string[];
  /** Allow a loopback webhook, including `http:` (local development, tests). */
  readonly allowLoopback?: boolean;
}

/** One registered webhook. Its credentials stay in this object: no result, log line or error holds them. */
export interface PushConfig {
  readonly id: string;
  /** Registration order within the handler. */
  readonly seq: number;
  readonly url: URL;
  readonly token?: string;
  readonly authorization?: string;
  /** Aborted when the config is deleted: its waiting and running deliveries stop. */
  readonly controller: AbortController;
}

export interface PushConfigReader {
  /** Validates a peer's `TaskPushNotificationConfig` and its address. The id is always the server's. */
  read(value: unknown): Promise<PushConfig>;
}

const MAX_URL_LENGTH = 2048;
/** Printable ASCII with no space: a header value cannot be split or folded with it. */
const HEADER_TOKEN = /^[\x21-\x7e]{1,4096}$/;
const SCHEMES: Readonly<Record<string, string>> = { bearer: "Bearer", basic: "Basic" };

function invalid(message: string): A2AError {
  return new A2AError("invalidParams", message);
}

function unset(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

function readToken(value: unknown): string | undefined {
  if (unset(value)) return undefined;
  if (typeof value !== "string" || !HEADER_TOKEN.test(value)) throw invalid("push token is invalid");
  return value;
}

function readAuthorization(value: unknown): string | undefined {
  if (unset(value)) return undefined;
  const scheme = isRecord(value) && typeof value.scheme === "string" ? value.scheme.toLowerCase() : "";
  if (!isRecord(value) || !Object.hasOwn(SCHEMES, scheme)) throw invalid("push authentication.scheme must be Bearer or Basic");
  if (typeof value.credentials !== "string" || !HEADER_TOKEN.test(value.credentials)) {
    throw invalid("push authentication.credentials is invalid");
  }
  return `${SCHEMES[scheme]} ${value.credentials}`;
}

export function createPushConfigReader(
  options: A2APushOptions,
  timeoutMs: number,
  resolver: NonNullable<PinnedFetchOptions["resolver"]> = defaultResolver,
): PushConfigReader {
  const allowLoopback = options.allowLoopback === true;
  const allowHosts = options.allowHosts?.map((host) => {
    if (typeof host !== "string" || !URL.canParse(`https://${host}/`) || new URL(`https://${host}/`).hostname !== host.toLowerCase()) {
      throw new A2AConfigError("push.allowHosts entries must be hostnames");
    }
    return host.toLowerCase();
  });
  let seq = 0;

  async function readUrl(value: unknown): Promise<URL> {
    if (typeof value !== "string" || value.length > MAX_URL_LENGTH || !URL.canParse(value)) throw invalid("push url is invalid");
    const url = new URL(value);
    if (url.username || url.password || url.hash) throw invalid("push url must not hold credentials or a fragment");
    const loopback = allowLoopback && isLoopbackHostname(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw invalid("push url must be https");
    if (allowHosts && !allowHosts.includes(url.hostname)) throw invalid("push url is not allowed");
    try {
      if (!loopback) assertSsrfAllowedUrl(url.href);
      await resolvePinnedAddress(url, resolver, AbortSignal.timeout(timeoutMs), allowLoopback, undefined, "A2A push");
    } catch {
      // One text for every cause, so a caller cannot probe the host's network through it.
      throw invalid("push url is not allowed");
    }
    return url;
  }

  return {
    async read(value) {
      if (!isRecord(value)) throw invalid("push config must be an object");
      const token = readToken(value.token);
      const authorization = readAuthorization(value.authentication);
      const url = await readUrl(value.url);
      seq += 1;
      return {
        id: randomUUID(),
        seq,
        url,
        controller: new AbortController(),
        ...(token === undefined ? {} : { token }),
        ...(authorization === undefined ? {} : { authorization }),
      };
    },
  };
}
