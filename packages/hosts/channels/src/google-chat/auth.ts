// Who may call the Google Chat endpoint, and the app's own token. Which token Chat sends depends on
// two settings of the app: whether it is built as a Workspace add-on, and its "Authentication audience".
import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import { asRecord } from "@arnilo/prism/util";
import { type AccessToken, createAccessToken, createJwtVerifier, fixedHostFetch, JwtRefusedError, readJson } from "../platform-http.js";
import type { ChannelSecretSource } from "../secret-ref.js";

const CHAT_ACCOUNT = "chat@system.gserviceaccount.com";
const ID_TOKEN_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const KEYS_HOST = "www.googleapis.com";
/** The keys of a project-number token, which Chat's own service account signs. */
const CHAT_KEYS_URL = `https://${KEYS_HOST}/service_accounts/v1/jwk/${CHAT_ACCOUNT}`;
/** The keys of Google's ID tokens. */
const ID_TOKEN_KEYS_URL = `https://${KEYS_HOST}/oauth2/v3/certs`;
const TOKEN_HOST = "oauth2.googleapis.com";
const TOKEN_URL = `https://${TOKEN_HOST}/token`;
const SCOPE = "https://www.googleapis.com/auth/chat.bot";
const DEFAULT_KEY_CACHE_MS = 60 * 60_000;
const MAX_KEY_CACHE_MS = 24 * 60 * 60_000;
const ASSERTION_SECONDS = 60 * 60;
const ERROR_PREFIX = "Google sign-in";

/** How the app is configured in the Google Cloud console; it decides which token is accepted. */
export interface GoogleChatAudience {
  /** The number (not the id) of the app's Google Cloud project. */
  readonly projectNumber: string;
  /**
   * The HTTP endpoint URL exactly as configured. Set it when the "Authentication audience" is "HTTP endpoint URL", and
   * for an add-on. Without it, the audience is the project number.
   */
  readonly endpointUrl?: string;
  /** The app is built as a Google Workspace add-on (the default for new apps). Needs `endpointUrl`. */
  readonly addOn?: boolean;
}

export function assertGoogleChatAudience(options: GoogleChatAudience): void {
  if (typeof options.projectNumber !== "string" || !/^\d{1,20}$/.test(options.projectNumber)) {
    throw new TypeError("Google Chat projectNumber must be the project's number, as a string of digits");
  }
  if (options.endpointUrl !== undefined && (!URL.canParse(options.endpointUrl) || new URL(options.endpointUrl).protocol !== "https:")) {
    throw new TypeError("Google Chat endpointUrl must be the configured https: URL");
  }
  if (options.addOn === true && options.endpointUrl === undefined) {
    throw new TypeError("Google Chat addOn requires endpointUrl: an add-on's requests carry the endpoint URL as audience");
  }
}

function maxAgeOf(cacheControl: string | null): number {
  const seconds = /(?:^|[\s,])max-age=(\d{1,9})/.exec(cacheControl ?? "")?.[1];
  return seconds === undefined ? DEFAULT_KEY_CACHE_MS : Math.min(Number(seconds) * 1000, MAX_KEY_CACHE_MS);
}

/**
 * Verifies the `Authorization` header of a Google Chat request. Throws `JwtRefusedError`; any other error means the
 * keys could not be read.
 */
export function createGoogleChatVerifier(
  options: GoogleChatAudience & { readonly fetch?: typeof globalThis.fetch },
): (authorization: string | null) => Promise<void> {
  const { projectNumber, endpointUrl } = options;
  const get = fixedHostFetch(KEYS_HOST, options.fetch, ERROR_PREFIX);
  const loadKeys = async (url: string) => {
    const response = await get(url, { method: "GET" });
    const body = response.ok ? await readJson(response) : undefined;
    if (body === undefined) throw new Error("Google signing keys are not available");
    return { keys: body.keys, maxAgeMs: maxAgeOf(response.headers.get("cache-control")) };
  };
  if (endpointUrl === undefined) {
    const verify = createJwtVerifier({
      issuers: [CHAT_ACCOUNT],
      audience: (audience) => audience === projectNumber,
      loadKeys: () => loadKeys(CHAT_KEYS_URL),
    });
    return async (authorization) => void (await verify(authorization));
  }
  const verify = createJwtVerifier({
    issuers: ID_TOKEN_ISSUERS,
    audience: (audience) => audience === endpointUrl,
    loadKeys: () => loadKeys(ID_TOKEN_KEYS_URL),
  });
  // Anyone can get a Google ID token for any audience, so the account that asked for it is what counts.
  const account = options.addOn === true ? `service-${projectNumber}@gcp-sa-gsuiteaddons.iam.gserviceaccount.com` : CHAT_ACCOUNT;
  return async (authorization) => {
    const { claims } = await verify(authorization);
    if (claims.email !== account || claims.email_verified !== true) throw new JwtRefusedError();
  };
}

/** Google refused the service account, its key is unusable, or the token endpoint did not answer. */
export class GoogleChatCredentialError extends Error {
  constructor(readonly refused: boolean) {
    super(refused ? "Google Chat service account was refused" : "Google Chat token request failed");
    this.name = "GoogleChatCredentialError";
  }
}

export interface ServiceAccountKey {
  readonly email: string;
  readonly keyId?: string;
  readonly privateKey: KeyObject;
  /** The key as it can turn up in text: PEM, and PEM inside JSON. */
  readonly secrets: readonly string[];
}

/** Reads a service account's JSON key file. The error never quotes it. */
export function parseServiceAccountKey(json: string): ServiceAccountKey {
  try {
    const file = asRecord(JSON.parse(json));
    const { client_email: email, private_key: pem, private_key_id: keyId } = file ?? {};
    if (typeof email !== "string" || email.length === 0 || typeof pem !== "string") throw new TypeError("incomplete key file");
    const privateKey = createPrivateKey(pem);
    if (privateKey.asymmetricKeyType !== "rsa") throw new TypeError("not an RSA key");
    return {
      email,
      ...(typeof keyId === "string" ? { keyId } : {}),
      privateKey,
      secrets: [pem, pem.trim(), JSON.stringify(pem.trim()).slice(1, -1)],
    };
  } catch {
    // The cause is dropped: a JSON error can quote the text it failed on.
    throw new TypeError("Google Chat serviceAccountKey must be a service account's JSON key file");
  }
}

function assertion(key: ServiceAccountKey): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT", ...(key.keyId === undefined ? {} : { kid: key.keyId }) };
  // The audience is fixed: a `token_uri` in the key file could send the assertion elsewhere.
  const claims = { iss: key.email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + ASSERTION_SECONDS };
  const input = `${encode(header)}.${encode(claims)}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), key.privateKey).toString("base64url")}`;
}

export function createGoogleChatToken(options: {
  readonly serviceAccountKey: ChannelSecretSource;
  readonly fetch?: typeof globalThis.fetch;
  /** Sees every new token before its first use. */
  readonly onToken?: (token: string) => void;
}): AccessToken {
  const post = fixedHostFetch(TOKEN_HOST, options.fetch, ERROR_PREFIX);
  return createAccessToken({
    onToken: options.onToken,
    fail: (status) => new GoogleChatCredentialError(status === 400 || status === 401 || status === 403),
    async request() {
      const source = await options.serviceAccountKey();
      let key: ServiceAccountKey;
      try {
        key = parseServiceAccountKey(source);
      } catch {
        throw new GoogleChatCredentialError(true);
      }
      const body = new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: assertion(key) });
      try {
        return await post(TOKEN_URL, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: body.toString(),
        });
      } catch {
        throw new GoogleChatCredentialError(false);
      }
    },
  });
}
