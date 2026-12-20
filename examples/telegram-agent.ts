// Explicit host composition for Phase 10 Channels. Calling this function (not importing it)
// verifies the Bot API token, acquires the poller's receiver lease and begins long polling.
// Private DMs are always parsed; set `options.allowGroups` to also parse group/topic text.
// `options.authorize` is required (connectTelegram throws ChannelAuthorizeRequiredError without it)
// and decides per chat, topic and sender. `handleRequest(request)` answers 401 unless `webhookSecret` is set.
import type { Agent } from "@arnilo/prism";
import type { ChannelRuntime } from "@arnilo/prism-hosts/channels";
import {
  type ChannelConnectionHandle,
  connectTelegram,
  createTelegramWebhookHandler,
  type TelegramConnectOptions,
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
  readonly runtime: ChannelRuntime;
}): TelegramWebhookHandler {
  return createTelegramWebhookHandler({
    ...options.webhook,
    // Forward `prepare` too: the runtime calls it only after `authorize` admits the sender.
    admit: (event, admitOptions) => options.runtime.admit(event, admitOptions),
  });
}
