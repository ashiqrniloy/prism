// Plan 079 Task 5: the `@arnilo/prism-hosts/channels/telegram` entry. Plan 263 Task 10 split the
// adapter into `telegram/{api,media,poller,adapter,webhook,connect}.ts`; this file only re-exports.
export type { ChannelSecretSource } from "./secret-ref.js";
export { createTelegramAdapter, type TelegramAdapter, type TelegramAdapterOptions } from "./telegram/adapter.js";
export { connectTelegram, type TelegramConnectOptions } from "./telegram/connect.js";
export {
  createTelegramWebhookHandler,
  type TelegramWebhookHandler,
  type TelegramWebhookHandlerOptions,
} from "./telegram/webhook.js";
export type { ChannelConnectionHandle } from "./types.js";
