// Shared by the Google Chat tests: a fake Google with its own signing keys, token endpoint and Chat API.
import { generateKeyPairSync, type KeyObject, sign, verify } from "node:crypto";

export const PROJECT = "1234567890";
export const ENDPOINT = "https://bot.example.test/chat/";
export const ALICE = "users/100000000000000000001";
export const BOB = "users/100000000000000000002";
export const SPACE = "spaces/AAAAroom";
export const THREAD = `${SPACE}/threads/T1`;
export const DM = "spaces/BBBBdm";
export const CHAT_ACCOUNT = "chat@system.gserviceaccount.com";
export const ADD_ON_ACCOUNT = `service-${PROJECT}@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`;

const chatKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const idTokenKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 });
const account = generateKeyPairSync("rsa", { modulusLength: 2048 });

export const PRIVATE_KEY = account.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
export const SERVICE_ACCOUNT_KEY = JSON.stringify({
  type: "service_account",
  project_id: "demo",
  private_key_id: "sa-key-1",
  private_key: PRIVATE_KEY,
  client_email: "bot@demo.iam.gserviceaccount.com",
  token_uri: "https://attacker.example.test/token",
});
process.env.TEST_GCHAT_KEY = SERVICE_ACCOUNT_KEY;

type Json = Record<string, unknown>;

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function signed(claims: Json, header: Json, key: KeyObject): string {
  const input = `${encode({ alg: "RS256", typ: "JWT", ...header })}.${encode(claims)}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), key).toString("base64url")}`;
}

interface TokenOptions {
  readonly header?: Json;
  /** Signed with a key Google never published. */
  readonly forged?: boolean;
}

/** What Chat sends an app whose audience is the project number. */
export function projectToken(claims: Json = {}, options: TokenOptions = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const body = { iss: CHAT_ACCOUNT, aud: PROJECT, iat: now - 10, exp: now + 600, ...claims };
  return signed(body, { kid: "chat-1", ...options.header }, options.forged === true ? stranger.privateKey : chatKey.privateKey);
}

/** What Chat sends an app whose audience is the endpoint URL. */
export function idToken(email: string, claims: Json = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const body = { iss: "https://accounts.google.com", aud: ENDPOINT, email, email_verified: true, iat: now - 10, exp: now + 600, ...claims };
  return signed(body, { kid: "id-1" }, idTokenKey.privateKey);
}

export interface Posted {
  readonly url: URL;
  readonly auth: string | null;
  readonly type: string | null;
  readonly text: string;
  readonly body: Json;
}

export function fakeGoogle(
  options: {
    readonly respond?: (posted: Posted) => Response | undefined;
    readonly token?: () => Response;
    readonly cacheControl?: string;
  } = {},
) {
  const posts: Posted[] = [];
  const requests: string[] = [];
  const assertions: { readonly header: Json; readonly claims: Json; readonly valid: boolean }[] = [];
  const keysOf = (kid: string, key: KeyObject) =>
    Response.json(
      { keys: [{ ...key.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }] },
      { headers: { "cache-control": options.cacheControl ?? "public, max-age=19577, must-revalidate" } },
    );
  const fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push(url.href);
    if (url.href === `https://www.googleapis.com/service_accounts/v1/jwk/${CHAT_ACCOUNT}`) return keysOf("chat-1", chatKey.publicKey);
    if (url.href === "https://www.googleapis.com/oauth2/v3/certs") return keysOf("id-1", idTokenKey.publicKey);
    if (url.href === "https://oauth2.googleapis.com/token") {
      const [head = "", claims = "", signature = ""] = (new URLSearchParams(String(init?.body)).get("assertion") ?? "").split(".");
      const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Json;
      const valid = verify("RSA-SHA256", Buffer.from(`${head}.${claims}`), account.publicKey, Buffer.from(signature, "base64url"));
      assertions.push({ header: decode(head), claims: decode(claims), valid });
      return options.token?.() ?? Response.json({ access_token: `chat-access-token-${assertions.length}-0123456789`, expires_in: 3600 });
    }
    const headers = new Headers(init?.headers);
    const text = typeof init?.body === "string" ? init.body : Buffer.from(init?.body as Uint8Array).toString("utf8");
    const body = text.startsWith("{") ? (JSON.parse(text) as Json) : {};
    const posted = { url, auth: headers.get("authorization"), type: headers.get("content-type"), text, body };
    posts.push(posted);
    const upload = { attachmentDataRef: { attachmentUploadToken: "upload-1" } };
    const created = { name: `${SPACE}/messages/m${posts.length}` };
    return options.respond?.(posted) ?? Response.json(url.pathname.startsWith("/upload/") ? upload : created);
  }) as typeof globalThis.fetch;
  return { fetch, posts, requests, assertions };
}

let counter = 0;
const human = (name: string): Json => ({ name, displayName: "Alice Display", type: "HUMAN", domainId: "dom1" });
const mention = [
  { type: "USER_MENTION", startIndex: 0, length: 4, userMention: { user: { name: "users/bot", type: "BOT" }, type: "MENTION" } },
];

/** A mention of the app in a named space. */
export function mentionMessage(text: string, extra: Json = {}): Json {
  counter += 1;
  return {
    name: `${SPACE}/messages/T1.${counter}`,
    sender: human(ALICE),
    text: `@Bot ${text}`,
    argumentText: ` ${text}`,
    annotations: mention,
    thread: { name: THREAD },
    space: { name: SPACE, spaceType: "SPACE" },
    ...extra,
  };
}

/** The same message in a direct chat. */
export function directMessage(text: string, extra: Json = {}): Json {
  counter += 1;
  return {
    name: `${DM}/messages/m.${counter}`,
    sender: human(ALICE),
    text,
    argumentText: text,
    thread: { name: `${DM}/threads/${counter}` },
    ...extra,
  };
}

export const ROOM: Json = { name: SPACE, type: "ROOM", spaceType: "SPACE" };
export const DIRECT: Json = { name: DM, type: "DM", spaceType: "DIRECT_MESSAGE", singleUserBotDm: true };

/** The event of a plain Chat app. */
export function messageEvent(message: Json, extra: Json = {}): Json {
  const space = String(message.name).startsWith(DM) ? DIRECT : ROOM;
  return { type: "MESSAGE", eventTime: "2026-12-23T10:00:00Z", space, user: human(ALICE), message, ...extra };
}

/** A click on `card`, a message the app posted, by `user`. */
export function clickEvent(card: Json, value: unknown, user = ALICE, extra: Json = {}): Json {
  counter += 1;
  return {
    type: "CARD_CLICKED",
    eventTime: `2026-12-23T10:00:${String(counter % 60).padStart(2, "0")}Z`,
    space: ROOM,
    user: human(user),
    message: { sender: { name: "users/bot", type: "BOT" }, thread: { name: THREAD }, ...card },
    action: { actionMethodName: "prism", parameters: [{ key: "prismControl", value }] },
    common: { parameters: { prismControl: value }, invokedFunction: "prism" },
    ...extra,
  };
}

/** The event object of an app built as a Workspace add-on. */
export function addOnEvent(payload: Json, parameters: Json = {}, user = ALICE): Json {
  counter += 1;
  return {
    commonEventObject: { hostApp: "CHAT", platform: "WEB", parameters },
    chat: { user: human(user), space: ROOM, eventTime: `2026-12-23T11:00:00.${counter}Z`, ...payload },
  };
}

export function request(body: unknown, token: string | undefined = projectToken()): Request {
  return new Request(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body),
  });
}
