// The `@arnilo/prism-hosts/channels/twilio` entry. It is not re-exported from `./channels`, so only a host that uses
// Twilio loads it.
export type { ChannelSecretSource } from "../secret-ref.js";
export type { ChannelConnectionHandle } from "../types.js";
export { createTwilioAdapter, type TwilioAdapter, type TwilioAdapterOptions, type TwilioNotifyTemplate } from "./adapter.js";
export { connectTwilio, type TwilioConnectOptions } from "./connect.js";
export { parseTwilioWebhook, type TwilioChannel } from "./webhook.js";
