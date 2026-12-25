// `connectGoogleChat`, one agent bound to one Google Chat app.
import type { Agent } from "@arnilo/prism";
import { connectionStores, createConnectionHandle, createConnectionHealth } from "../adapter-kit.js";
import { type ChannelConnectOptions, sharedRuntimeOptions } from "../connect-options.js";
import { resolveChannelLimits } from "../limits.js";
import { createChannelRuntime } from "../runtime.js";
import { ChannelAuthorizeRequiredError, createChannelRedactor, isChannelSecretRef, resolveChannelSecretRef } from "../secret-ref.js";
import type { ChannelConnectionHandle } from "../types.js";
import { createGoogleChatAdapter } from "./adapter.js";
import { type GoogleChatAudience, parseServiceAccountKey } from "./auth.js";

export interface GoogleChatConnectOptions extends ChannelConnectOptions, GoogleChatAudience {
  /** The number of the app's Google Cloud project, or a reference (`env:` or `keyring:`) to it. */
  readonly projectNumber: string;
  /** Reference (`env:` or `keyring:`) to the service account's JSON key file. A literal fails with `ChannelTokenLiteralError`. */
  readonly serviceAccountKey: string;
  /** Largest event read (default 256 KiB). */
  readonly maxRequestBytes?: number;
  /** Replaces the DNS-pinned client for every request to Google. */
  readonly fetch?: typeof globalThis.fetch;
}

/** Binds one agent to a Google Chat app. Mount `handleRequest` as its HTTP endpoint; `start()` checks the service account. */
export async function connectGoogleChat(agent: Agent, options: GoogleChatConnectOptions): Promise<ChannelConnectionHandle> {
  if (typeof options?.authorize !== "function") throw new ChannelAuthorizeRequiredError("connectGoogleChat");
  const serviceAccountKey = await resolveChannelSecretRef(agent, options.serviceAccountKey);
  const { projectNumber } = options;
  const keySecrets = [serviceAccountKey, ...parseServiceAccountKey(serviceAccountKey).secrets];
  // The redactor reads this list on every call. It holds the key, the access token and the one before it.
  const secrets = [...keySecrets];
  const redactor = createChannelRedactor(secrets, agent.config?.redactor);
  const connectionId = options.connectionId ?? "google-chat-default";
  const { checkpoints, leases } = connectionStores(options);
  const health = createConnectionHealth({ redactor, onStateChange: options.onStateChange });
  const adapter = createGoogleChatAdapter({
    connectionId,
    projectNumber: isChannelSecretRef(projectNumber) ? await resolveChannelSecretRef(agent, projectNumber) : projectNumber,
    endpointUrl: options.endpointUrl,
    addOn: options.addOn,
    serviceAccountKey: async () => serviceAccountKey,
    format: options.format,
    maxRequestBytes: options.maxRequestBytes,
    maxRetryAfterMs: resolveChannelLimits(options.limits).maxRetryAfterMs,
    fetch: options.fetch,
    onReceiverState: health.report,
    onToken: (token) => {
      const at = keySecrets.length;
      secrets.splice(at, secrets.length, token, ...secrets.slice(at, at + 1));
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
    parseVerified: (event) => adapter.receiveVerified(event, runtime.admit),
    start: () => adapter.start(runtime.admit),
  });
}
