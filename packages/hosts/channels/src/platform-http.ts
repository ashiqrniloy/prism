// What the adapters of token-based platform APIs share: requests to one fixed host, the check of the platform's signed
// `Authorization` header, a cached access token of the bot, and `Retry-After`.
import { createPublicKey, type KeyObject, verify } from "node:crypto";
import { pinnedFetch } from "@arnilo/prism/net";
import { asRecord } from "@arnilo/prism/util";
import { readBody } from "./adapter-kit.js";

const AUTH_TIMEOUT_MS = 10_000;
const MAX_AUTH_RESPONSE_BYTES = 1024 * 1024;
const MAX_JWT_CHARS = 16 * 1024;
const CLOCK_SKEW_SECONDS = 5 * 60;
/** An unknown key id reloads the keys at most this often, so forged tokens cannot make the host hammer the platform. */
const KEY_RELOAD_INTERVAL_MS = 5 * 60_000;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;

/** The host's `fetch`, or a DNS-pinned one that reaches only `hostname`. */
export function fixedHostFetch(hostname: string, fetcher: typeof globalThis.fetch | undefined, errorPrefix: string) {
  return (url: string, init: RequestInit): Promise<Response> => {
    const bounded: RequestInit = { ...init, redirect: "error", signal: AbortSignal.timeout(AUTH_TIMEOUT_MS) };
    return fetcher === undefined
      ? pinnedFetch(new URL(url), bounded, { errorPrefix, ssrf: { allowedHostnames: [hostname] } })
      : fetcher(url, bounded);
  };
}

export async function readJson(response: Response): Promise<Record<string, unknown> | undefined> {
  return asRecord(JSON.parse((await readBody(response, MAX_AUTH_RESPONSE_BYTES)).toString("utf8")));
}

/** A `Retry-After` header, in seconds or as a date, as a wait. */
export function retryAfterMs(value: string | null): number | undefined {
  if (value === null) return undefined;
  const wait = /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(wait) ? Math.max(0, wait) : undefined;
}

/** The request carries no token the platform signed for this bot. */
export class JwtRefusedError extends Error {
  constructor() {
    super("Request is not authorized");
    this.name = "JwtRefusedError";
  }
}

export interface JwtKeySet {
  /** The `keys` of a JWKS document. */
  readonly keys: unknown;
  readonly maxAgeMs: number;
}

export interface VerifiedJwt {
  readonly claims: Readonly<Record<string, unknown>>;
  /** The published key that signed the token, with whatever else the platform says about it. */
  readonly jwk: Readonly<Record<string, unknown>>;
}

interface SigningKey {
  readonly key: KeyObject;
  readonly jwk: Record<string, unknown>;
}

function decodePart(part: string): Record<string, unknown> {
  let decoded: Record<string, unknown> | undefined;
  try {
    decoded = asRecord(JSON.parse(Buffer.from(part, "base64url").toString("utf8")));
  } catch {
    throw new JwtRefusedError();
  }
  if (decoded === undefined) throw new JwtRefusedError();
  return decoded;
}

/**
 * Verifies a bearer JWT: RS256 under a published key, issuer, audience and lifetime. Throws {@link JwtRefusedError};
 * any other error means the keys could not be read.
 */
export function createJwtVerifier(options: {
  readonly loadKeys: () => Promise<JwtKeySet>;
  readonly issuers: readonly string[];
  readonly audience: (audience: string) => boolean;
  /** The platform always sends `nbf`: refuse a token without it. Otherwise `nbf`, or else `iat`, is checked when present. */
  readonly requireNotBefore?: boolean;
}): (authorization: string | null) => Promise<VerifiedJwt> {
  let keys: ReadonlyMap<string, SigningKey> = new Map();
  let loadedAt = Number.NEGATIVE_INFINITY;
  let maxAgeMs = 0;
  let loading: Promise<void> | undefined;

  async function load(): Promise<void> {
    const listed = await options.loadKeys();
    const next = new Map<string, SigningKey>();
    for (const raw of Array.isArray(listed.keys) ? listed.keys : []) {
      const jwk = asRecord(raw);
      if (jwk?.kty !== "RSA" || typeof jwk.kid !== "string" || typeof jwk.n !== "string" || typeof jwk.e !== "string") continue;
      next.set(jwk.kid, { key: createPublicKey({ key: { kty: "RSA", n: jwk.n, e: jwk.e }, format: "jwk" }), jwk });
    }
    if (next.size === 0) throw new Error("The platform's signing keys are not available");
    keys = next;
    maxAgeMs = listed.maxAgeMs;
    loadedAt = Date.now();
  }

  async function signingKey(kid: string): Promise<SigningKey> {
    const age = Date.now() - loadedAt;
    if (age > maxAgeMs || (!keys.has(kid) && age > KEY_RELOAD_INTERVAL_MS)) {
      loading ??= load().finally(() => {
        loading = undefined;
      });
      await loading;
    }
    const key = keys.get(kid);
    if (key === undefined) throw new JwtRefusedError();
    return key;
  }

  function assertClaims(claims: Record<string, unknown>): void {
    const now = Date.now() / 1000;
    const start = claims.nbf ?? (options.requireNotBefore === true ? undefined : claims.iat);
    if (typeof claims.iss !== "string" || !options.issuers.includes(claims.iss)) throw new JwtRefusedError();
    if (typeof claims.aud !== "string" || !options.audience(claims.aud)) throw new JwtRefusedError();
    if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_SECONDS <= now) throw new JwtRefusedError();
    if (start === undefined && options.requireNotBefore !== true) return;
    if (typeof start !== "number" || start - CLOCK_SKEW_SECONDS > now) throw new JwtRefusedError();
  }

  return async (authorization) => {
    const token = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(authorization ?? "")?.[1];
    if (token === undefined || token.length > MAX_JWT_CHARS) throw new JwtRefusedError();
    const [head, body, signature] = token.split(".") as [string, string, string];
    const header = decodePart(head);
    const claims = decodePart(body);
    // Cheap checks first: they need no key, and none of them grants anything before the signature holds.
    if (header.alg !== "RS256" || typeof header.kid !== "string") throw new JwtRefusedError();
    assertClaims(claims);
    const { key, jwk } = await signingKey(header.kid);
    if (!verify("RSA-SHA256", Buffer.from(`${head}.${body}`), key, Buffer.from(signature, "base64url"))) throw new JwtRefusedError();
    return { claims, jwk };
  };
}

export interface AccessToken {
  /** The bot's access token, requested again five minutes before it expires. */
  get(): Promise<string>;
  /** Forgets a token the API refused. */
  drop(token: string): void;
}

export function createAccessToken(options: {
  /** Asks for a new token. `fail` makes the error of an answer that holds none; `status` is absent when none came. */
  readonly request: () => Promise<Response>;
  readonly fail: (status: number | undefined) => Error;
  /** Sees every new token before its first use. */
  readonly onToken?: (token: string) => void;
}): AccessToken {
  let current: { readonly value: string; readonly renewAt: number } | undefined;
  let pending: Promise<string> | undefined;

  async function renew(): Promise<string> {
    const response = await options.request();
    let answer: Record<string, unknown> | undefined;
    try {
      answer = await readJson(response);
    } catch {
      throw options.fail(undefined);
    }
    const value = answer?.access_token;
    const lifetime = Number(answer?.expires_in);
    if (response.status !== 200 || typeof value !== "string" || value.length === 0 || !Number.isFinite(lifetime)) {
      throw options.fail(response.status);
    }
    options.onToken?.(value);
    current = { value, renewAt: Date.now() + lifetime * 1000 - TOKEN_REFRESH_MARGIN_MS };
    return value;
  }

  return {
    async get() {
      if (current !== undefined && Date.now() < current.renewAt) return current.value;
      pending ??= renew().finally(() => {
        pending = undefined;
      });
      return await pending;
    },
    drop(token) {
      if (current?.value === token) current = undefined;
    },
  };
}
