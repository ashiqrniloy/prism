// Plan 270 Task 7: who may call the Teams endpoint, and the bot's own token. An inbound activity counts only with a
// JWT signed by the Bot Framework for this app; outbound calls carry a client-credentials token of the bot's tenant.
import { type AccessToken, createAccessToken, createJwtVerifier, fixedHostFetch, JwtRefusedError, readJson } from "../platform-http.js";
import type { ChannelSecretSource } from "../secret-ref.js";

const METADATA_URL = "https://login.botframework.com/v1/.well-known/openidconfiguration";
const KEYS_HOST = "login.botframework.com";
const LOGIN_HOST = "login.microsoftonline.com";
const ISSUER = "https://api.botframework.com";
const SCOPE = "https://api.botframework.com/.default";
const KEY_CACHE_MS = 24 * 60 * 60_000;
const ERROR_PREFIX = "Teams sign-in";

/** Microsoft refused the app id, password or tenant, or the token endpoint did not answer. */
export class TeamsCredentialError extends Error {
  constructor(readonly refused: boolean) {
    super(refused ? "Teams app credentials were refused" : "Teams token request failed");
    this.name = "TeamsCredentialError";
  }
}

/** What a verified token vouches for. */
export interface TeamsVoucher {
  readonly serviceUrl: string;
  /** Channel ids the signing key may speak for. */
  readonly endorsements: readonly string[];
}

/**
 * Verifies the `Authorization` header of a Bot Framework request. Throws `JwtRefusedError`; any other error means the
 * keys could not be read.
 */
export function createTeamsVerifier(options: {
  readonly appId: string;
  readonly fetch?: typeof globalThis.fetch;
}): (authorization: string | null) => Promise<TeamsVoucher> {
  const get = fixedHostFetch(KEYS_HOST, options.fetch, ERROR_PREFIX);
  const appId = options.appId.toLowerCase();

  async function document(url: string): Promise<Record<string, unknown>> {
    const response = await get(url, { method: "GET" });
    const body = response.ok ? await readJson(response) : undefined;
    if (body === undefined) throw new Error("Teams signing keys are not available");
    return body;
  }

  const verify = createJwtVerifier({
    issuers: [ISSUER],
    audience: (audience) => audience.toLowerCase() === appId,
    requireNotBefore: true,
    async loadKeys() {
      const uri = (await document(METADATA_URL)).jwks_uri;
      if (typeof uri !== "string" || !uri.startsWith(`https://${KEYS_HOST}/`)) throw new Error("Teams signing keys are not available");
      return { keys: (await document(uri)).keys, maxAgeMs: KEY_CACHE_MS };
    },
  });

  return async (authorization) => {
    const { claims, jwk } = await verify(authorization);
    // Microsoft's page writes `serviceUrl`; the tokens carry `serviceurl`.
    const serviceUrl = claims.serviceurl ?? claims.serviceUrl;
    if (typeof serviceUrl !== "string") throw new JwtRefusedError();
    const endorsements = Array.isArray(jwk.endorsements) ? jwk.endorsements.filter((id): id is string => typeof id === "string") : [];
    return { serviceUrl, endorsements };
  };
}

export function createTeamsToken(options: {
  readonly appId: string;
  readonly appPassword: ChannelSecretSource;
  readonly tenantId: string;
  readonly fetch?: typeof globalThis.fetch;
  /** Sees every new token before its first use. */
  readonly onToken?: (token: string) => void;
}): AccessToken {
  const post = fixedHostFetch(LOGIN_HOST, options.fetch, ERROR_PREFIX);
  return createAccessToken({
    onToken: options.onToken,
    fail: (status) => new TeamsCredentialError(status === 400 || status === 401),
    async request() {
      const body = new URLSearchParams({
        grant_type: "client_credentials",
        client_id: options.appId,
        client_secret: await options.appPassword(),
        scope: SCOPE,
      });
      try {
        return await post(`https://${LOGIN_HOST}/${options.tenantId}/oauth2/v2.0/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: body.toString(),
        });
      } catch {
        throw new TeamsCredentialError(false);
      }
    },
  });
}
