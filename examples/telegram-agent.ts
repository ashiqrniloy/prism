// Explicit host composition for Phase 10 Channels. Calling this function (not importing it)
// verifies the Bot API token, acquires the receiver lease and begins long polling.
// Private DMs are always parsed; set `options.allowGroups` to also parse group/topic text.
// `options.authorize` is required (connectTelegram throws ChannelAuthorizeRequiredError without it)
// and decides per chat, topic and sender. `handle(Request)` answers 401 unless `webhookSecret` is set.
import type { Agent } from "@arnilo/prism";
import {
  connectTelegram,
  type ChannelConnectionHandle,
  type TelegramConnectOptions,
  createTelegramWebhookHandler,
  type TelegramWebhookHandler,
  type TelegramWebhookHandlerOptions,
} from "@arnilo/prism-hosts/channels/telegram";

export async function startTelegramChannel(agent: Agent, options: TelegramConnectOptions): Promise<ChannelConnectionHandle> {
  const handle = await connectTelegram(agent, options);
  await handle.start();
  return handle;
}

/** Host-mounted webhook ingress. Prism does not create a listener or call setWebhook. */
export function mountTelegramWebhook(options: {
  readonly webhook: Omit<TelegramWebhookHandlerOptions, "admit">;
  readonly handle: ChannelConnectionHandle;
}): TelegramWebhookHandler {
  return createTelegramWebhookHandler({
    ...options.webhook,
    admit: (event) => options.handle.handle(event) as any,
  });
}
