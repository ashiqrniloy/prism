// Shared by the Teams tests (plan 270 Task 7): a fake Microsoft with its own signing key, token endpoint and connector.
import { createSign, generateKeyPairSync } from "node:crypto";

export const APP_ID = "0a0a0a0a-1111-4222-8333-444444444444";
export const TENANT = "0b0b0b0b-1111-4222-8333-444444444444";
export const ALICE = "0c0c0c0c-1111-4222-8333-444444444444";
export const BOB = "0d0d0d0d-1111-4222-8333-444444444444";
export const PASSWORD = "teams-app-password-0123456789";
export const SERVICE_URL = "https://smba.example.test/amer/";
export const BOT_ID = `28:${APP_ID}`;
process.env.TEST_TEAMS_PASSWORD = PASSWORD;

const signing = generateKeyPairSync("rsa", { modulusLength: 2048 });
const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 });

type Json = Record<string, unknown>;

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** A Bot Framework token; `forged` signs it with a key Microsoft never published. */
export function jwt(claims: Json = {}, options: { readonly header?: Json; readonly forged?: boolean } = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const body = { iss: "https://api.botframework.com", aud: APP_ID, nbf: now - 10, exp: now + 600, serviceurl: SERVICE_URL, ...claims };
  const input = `${encode({ alg: "RS256", kid: "key-1", ...options.header })}.${encode(body)}`;
  const key = options.forged === true ? stranger.privateKey : signing.privateKey;
  return `${input}.${createSign("RSA-SHA256").update(input).sign(key).toString("base64url")}`;
}

export interface Posted {
  readonly url: string;
  readonly auth: string | null;
  readonly body: Json;
}

export function fakeMicrosoft(
  options: {
    readonly endorsements?: readonly string[];
    readonly respond?: (posted: Posted) => Response | undefined;
    readonly token?: () => Response;
  } = {},
) {
  const posts: Posted[] = [];
  const requests: string[] = [];
  let tokens = 0;
  const fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith("/.well-known/openidconfiguration")) {
      return Response.json({ jwks_uri: "https://login.botframework.com/v1/.well-known/keys" });
    }
    if (url === "https://login.botframework.com/v1/.well-known/keys") {
      const jwk = signing.publicKey.export({ format: "jwk" });
      return Response.json({ keys: [{ ...jwk, kid: "key-1", endorsements: options.endorsements ?? ["msteams"] }] });
    }
    if (url === `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`) {
      tokens += 1;
      return options.token?.() ?? Response.json({ access_token: `connector-token-${tokens}-0123456789`, expires_in: 3600 });
    }
    const posted = { url, auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) as Json };
    posts.push(posted);
    return options.respond?.(posted) ?? Response.json({ id: `m${posts.length}` }, { status: 201 });
  }) as typeof globalThis.fetch;
  return { fetch, posts, requests, tokenRequests: () => tokens };
}

let counter = 0;

/** A message in a personal chat; `channelMessage` gives one that mentions the bot in a channel thread. */
export function activity(text: string, extra: Json = {}): Json {
  counter += 1;
  return {
    type: "message",
    id: `17000000000${counter}`,
    channelId: "msteams",
    serviceUrl: SERVICE_URL,
    from: { id: "29:alice", name: "Alice Display", aadObjectId: ALICE },
    recipient: { id: BOT_ID, name: "Bot" },
    conversation: { id: "a:personal-1", conversationType: "personal", tenantId: TENANT },
    channelData: { tenant: { id: TENANT } },
    text,
    ...extra,
  };
}

export const CHANNEL = "19:general@thread.tacv2";

export function channelMessage(text: string, thread = "1700", extra: Json = {}): Json {
  return activity(`<at>Bot</at>&nbsp;${text}`, {
    conversation: { id: `${CHANNEL};messageid=${thread}`, conversationType: "channel", isGroup: true, tenantId: TENANT },
    entities: [{ type: "mention", text: "<at>Bot</at>", mentioned: { id: BOT_ID, name: "Bot" } }],
    ...extra,
  });
}

export function request(body: unknown, token: string | undefined = jwt()): Request {
  return new Request("https://bot.example.test/api/messages", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body),
  });
}
