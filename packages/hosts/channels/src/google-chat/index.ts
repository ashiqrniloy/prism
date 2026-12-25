// The `@arnilo/prism-hosts/channels/google-chat` entry. It is not re-exported from `./channels`, so
// only a host that uses Google Chat loads it.
export type { ChannelSecretSource } from "../secret-ref.js";
export type { ChannelConnectionHandle } from "../types.js";
export { createGoogleChatAdapter, type GoogleChatAdapter, type GoogleChatAdapterOptions } from "./adapter.js";
export type { GoogleChatAudience } from "./auth.js";
export { connectGoogleChat, type GoogleChatConnectOptions } from "./connect.js";
export { parseGoogleChatEvent } from "./events.js";
