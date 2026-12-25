// Plan 270 Task 7: `connectTeams`, one agent bound to a single-tenant Microsoft Teams bot.
import type { Agent } from "@arnilo/prism";
import { connectionStores, createConnectionHandle, createConnectionHealth } from "../adapter-kit.js";
import { type ChannelConnectOptions, sharedRuntimeOptions } from "../connect-options.js";
import { resolveChannelLimits } from "../limits.js";
import { createChannelRuntime } from "../runtime.js";
import { ChannelAuthorizeRequiredError, createChannelRedactor, isChannelSecretRef, resolveChannelSecretRef } from "../secret-ref.js";
import type { ChannelConnectionHandle } from "../types.js";
import { createTeamsAdapter } from "./adapter.js";

export interface TeamsConnectOptions extends ChannelConnectOptions {
  /** The bot's Microsoft app (client) id, or a reference (`env:` or `keyring:`) to it. */
  readonly appId: string;
  /** Client secret reference (`env:` or `keyring:`). A literal fails with `ChannelTokenLiteralError`. */
  readonly appPassword: string;
  /** The bot's Entra tenant id, or a reference to it. Activities of any other tenant are refused. */
  readonly tenantId: string;
  /**
   * `"thread"` admits a message in a channel thread that already has a conversation without a mention (default off).
   * Teams sends such messages only to an app with the `ChannelMessage.Read.Group` consent.
   */
  readonly followUps?: "thread";
  /** Largest activity read (default 256 KiB). */
  readonly maxRequestBytes?: number;
  /** Replaces the DNS-pinned client for every request to Microsoft. */
  readonly fetch?: typeof globalThis.fetch;
}

/** Binds one agent to a Teams bot. Mount `handleRequest` as its messaging endpoint; `start()` checks the credentials. */
export async function connectTeams(agent: Agent, options: TeamsConnectOptions): Promise<ChannelConnectionHandle> {
  if (typeof options?.authorize !== "function") throw new ChannelAuthorizeRequiredError("connectTeams");
  const appPassword = await resolveChannelSecretRef(agent, options.appPassword);
  const idOf = async (value: string) => (isChannelSecretRef(value) ? await resolveChannelSecretRef(agent, value) : value);
  const appId = await idOf(options.appId);
  const tenantId = await idOf(options.tenantId);
  // The redactor reads this list on every call. It holds the password, the access token and the one before it.
  const secrets = [appPassword];
  const redactor = createChannelRedactor(secrets, agent.config?.redactor);
  const connectionId = options.connectionId ?? "teams-default";
  const { checkpoints, leases } = connectionStores(options);
  const health = createConnectionHealth({ redactor, onStateChange: options.onStateChange });
  const adapter = createTeamsAdapter({
    connectionId,
    appId,
    appPassword: async () => appPassword,
    tenantId,
    checkpoints,
    followUps: options.followUps,
    format: options.format,
    maxRequestBytes: options.maxRequestBytes,
    maxRetryAfterMs: resolveChannelLimits(options.limits).maxRetryAfterMs,
    fetch: options.fetch,
    onReceiverState: health.report,
    onToken: (token) => {
      secrets.splice(1, secrets.length, token, ...secrets.slice(1, 2));
    },
  });
  const runtime = createChannelRuntime(agent, {
    deliver: (reply) => adapter.send(reply),
    capabilities: adapter.capabilities,
    checkpoints,
    leases,
    redactor,
    authorize: options.authorize,
    ...(await sharedRuntimeOptions(agent, options)),
  });
  return createConnectionHandle({
    connectionId,
    runtime,
    health,
    adapter,
    ...(options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle }),
    handleRequest: (request) => adapter.handleRequest(request, runtime.admit),
    parseVerified: (activity) => adapter.receiveVerified(activity, runtime.admit),
    start: () => adapter.start(runtime.admit),
  });
}
