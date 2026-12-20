// Explicit, externally supervised signal-cli composition.
// `options.authorize` is required: connectSignal throws ChannelAuthorizeRequiredError without it.
// `options.policy` (the operator's acceptable-use and GPL attestation) is required: ChannelPolicyRequiredError otherwise.
import type { Agent } from "@arnilo/prism";
import { type ChannelConnectionHandle, connectSignal, type SignalConnectOptions } from "@arnilo/prism-hosts/channels/signal";

export async function startSignalChannel(agent: Agent, options: SignalConnectOptions): Promise<ChannelConnectionHandle> {
  const handle = await connectSignal(agent, options);
  await handle.start();
  return handle;
}
