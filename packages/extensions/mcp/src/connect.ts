import type { PackageAPI } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import { connectMcpTools } from "./bridge.js";
import { connectMcpCapabilities } from "./capabilities.js";
import { type McpHttpServerConfig, type McpOAuthConfig, type McpPackageConfig, type McpServerConfig, resourceListsOf } from "./config.js";
import { DEFAULT_CALL_TIMEOUT_MS, DEFAULT_MAX_CALL_TIME_MS } from "./constants.js";
import type { McpPromptCommands } from "./prompt-commands.js";
import { McpAuthRequiredError, type McpSignIn, McpSignInDeferred, type OAuthAttempt, oauthOf } from "./sign-in.js";
import { currentServerTools, type InternalServerEntry, noteChangedPins, redactMcpError, toServerStatus } from "./status.js";
import type { McpTrustResolution } from "./trust-resolution.js";
import type {
  ConnectMcpCapabilitiesOptions,
  ConnectMcpToolsOptions,
  McpStreamableHttpTransport,
  McpToolBridge,
  McpTransportConfig,
} from "./types.js";

const DEFAULT_CONNECT_TIMEOUT_MS = 15000;

/** The one mapping from package config (server value, then plane value) to bridge time limits. */
export function mcpServerTimeouts(
  config: Pick<McpPackageConfig, "connectTimeoutMs" | "callTimeoutMs" | "maxCallTimeMs">,
  server: Pick<McpServerConfig, "connectTimeoutMs" | "callTimeoutMs" | "maxCallTimeMs">,
): { readonly connectTimeoutMs: number; readonly callTimeoutMs: number; readonly maxCallTimeMs: number } {
  const callTimeoutMs = server.callTimeoutMs ?? config.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  return {
    connectTimeoutMs: server.connectTimeoutMs ?? config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
    callTimeoutMs,
    maxCallTimeMs: server.maxCallTimeMs ?? config.maxCallTimeMs ?? Math.max(DEFAULT_MAX_CALL_TIME_MS, callTimeoutMs),
  };
}

export interface McpConnectOptions {
  readonly reconnect?: boolean;
  readonly signIn?: boolean;
  /**
   * `"background"` (setup): a server that needs sign-in is reported `auth_required` at once and the sign-in
   * continues in a tracked task, so `createAgent` does not wait for the person. Its tools reach the next run
   * through the server's tool source. `"inline"` (the commands) waits for the sign-in. `"never"` (automatic
   * reconnect): a server that asks for sign-in is `auth_required`; nothing is opened.
   */
  readonly interactive?: "inline" | "background" | "never";
  /** Ends the connect attempt early (dispose, or a command taking over a reconnect). */
  readonly signal?: AbortSignal;
  /** Another reconnect attempt follows a plain connect failure. */
  readonly retrying?: boolean;
}

export interface McpConnector {
  connect(entry: InternalServerEntry, options?: McpConnectOptions): Promise<void>;
  /** Cancels a sign-in started during setup and waits for it to settle, so two flows never share a server. */
  cancelBackgroundSignIn(entry: InternalServerEntry): Promise<void>;
  /** Settles when every background sign-in has (dispose). */
  settled(): Promise<void>;
}

/** Resources and prompts need the capability bridge; a server without them keeps the tools-only one. */
const needsCapabilities = (server: McpServerConfig): boolean => resourceListsOf(server) !== undefined || server.prompts === true;

/** The package's limits on resources and prompts: the host's own when set, else the bridge's defaults. */
function capabilityLimits(
  limits: McpPackageConfig["limits"],
): Pick<ConnectMcpCapabilitiesOptions, "maxCapabilityBytes" | "maxCapabilityPages" | "maxCapabilityItems"> {
  return {
    ...(limits?.maxResultBytes === undefined ? {} : { maxCapabilityBytes: limits.maxResultBytes }),
    ...(limits?.maxListPages === undefined ? {} : { maxCapabilityPages: limits.maxListPages }),
    ...(limits?.maxCapabilityItems === undefined ? {} : { maxCapabilityItems: limits.maxCapabilityItems }),
  };
}

export function createConnector(deps: {
  readonly prism: PackageAPI<McpPackageConfig>;
  readonly trust: McpTrustResolution;
  readonly signIn: McpSignIn;
  readonly prompts: McpPromptCommands;
  /** Aborted on dispose: ends every background sign-in. */
  readonly disposal: AbortSignal;
  /** A bridge this entry holds reported a drop. */
  readonly onConnectionLost: (entry: InternalServerEntry, error: unknown) => void;
}): McpConnector {
  const { prism, trust, signIn, prompts, disposal, onConnectionLost } = deps;
  const config = prism.config;
  /** Sign-ins started during setup, per server; aborted by dispose or by `mcp:login`. */
  const backgroundSignIns = new Map<InternalServerEntry, { readonly abort: AbortController; readonly done: Promise<void> }>();

  /** A connected bridge: count what a reconnect added (the tools reach the next run through the source). */
  const markConnected = (entry: InternalServerEntry, bridge: McpToolBridge, isReconnect: boolean): void => {
    entry.bridge = bridge;
    entry.state = "connected";
    entry.mapped = undefined;
    const names = currentServerTools(entry).map((tool) => tool.name);
    if (isReconnect) {
      const previous = new Set(entry.connectedNames ?? []);
      entry.added = names.filter((name) => !previous.has(name)).length;
    }
    entry.connectedNames = names;
    entry.error = undefined;
    entry.reason = undefined;
    noteChangedPins(entry, (message) => prism.status.note("warn", message));
    prism.events.emit("mcp.status", toServerStatus(entry));
  };

  /** The server's prompts, listed within one connect timeout of their own. */
  const registerPrompts = (entry: InternalServerEntry, outer?: AbortSignal): Promise<void> => {
    const timeout = AbortSignal.timeout(mcpServerTimeouts(config, entry.config).connectTimeoutMs);
    return prompts.register(entry, AbortSignal.any([timeout, disposal, ...(outer ? [outer] : [])]));
  };

  /** `retrying`: a reconnect attempt failed and another follows, so a plain connect error is not reported yet. */
  const markFailed = (entry: InternalServerEntry, error: unknown, retrying = false): void => {
    entry.state = "failed";
    entry.error = redactMcpError(entry.config, error);
    const authRequired = error instanceof McpAuthRequiredError || error instanceof McpSignInDeferred;
    if (retrying && !authRequired) {
      entry.reason = undefined;
      return;
    }
    if (authRequired) {
      entry.reason = "auth_required";
      if (!(error instanceof McpSignInDeferred)) {
        prism.status.note("warn", `MCP server "${entry.config.id}" needs sign-in (${entry.error}); run mcp:login`);
      }
    } else {
      entry.reason = undefined;
      prism.status.note("warn", `MCP server "${entry.config.id}" failed: ${entry.error}`);
      if (oauthOf(entry.config) === undefined && /\b401\b|unauthori[sz]ed|www-authenticate/i.test(entry.error)) {
        prism.status.note(
          "warn",
          `MCP server "${entry.config.id}" requires OAuth; configure auth: { kind: "oauth", tokens: "keyring:<name>" }`,
        );
      }
    }
    prism.events.emit("mcp.status", toServerStatus(entry));
  };

  /** One connect under its own connect timer. */
  const connectOnce = async (entry: InternalServerEntry, transport: McpTransportConfig, outer?: AbortSignal): Promise<McpToolBridge> => {
    const timeouts = mcpServerTimeouts(config, entry.config);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeouts.connectTimeoutMs);
    const signal = outer ? AbortSignal.any([controller.signal, outer]) : controller.signal;
    let bridge: McpToolBridge | undefined;
    try {
      const options: ConnectMcpToolsOptions = {
        serverId: entry.config.id,
        transport,
        namePrefix: entry.config.namePrefix,
        signal,
        ...timeouts,
        ...config.limits,
        // Only the bridge this entry holds may start a reconnect; a stale one is ignored.
        onConnectionLost: (error) => {
          if (bridge !== undefined && entry.bridge === bridge) onConnectionLost(entry, error);
        },
        onToolsChanged: (names) => {
          prism.status.note(
            "warn",
            `MCP server "${entry.config.id}" changed tool definitions after listing: ${names.join(", ")}; calls through the old definitions are refused`,
          );
          noteChangedPins(entry, (message) => prism.status.note("warn", message));
        },
      };
      bridge = needsCapabilities(entry.config)
        ? await connectMcpCapabilities({ ...options, ...capabilityLimits(config.limits) })
        : await connectMcpTools(options);
    } finally {
      clearTimeout(timer);
    }
    if (bridge.isClosed) throw new Error(`MCP server "${entry.config.id}" closed the connection during connect`);
    return bridge;
  };

  /** Sign in (outside the connect timer), then connect again on a fresh transport that re-reads the record. */
  const finishSignIn = async (
    entry: InternalServerEntry,
    auth: McpOAuthConfig,
    base: McpStreamableHttpTransport,
    attempt: OAuthAttempt,
    connectSignal: AbortSignal | undefined,
    signInSignal?: AbortSignal,
  ): Promise<McpToolBridge> => {
    const server = entry.config as McpHttpServerConfig;
    await signIn.signIn(server, auth, attempt, signInSignal);
    const next = await signIn.prepareOAuth(server.id, auth, base);
    return connectOnce(entry, { type: "raw", transport: next.transport }, connectSignal);
  };

  /** Connect with the stored tokens; sign in when the server asks for it. */
  const connectWithOAuth = async (
    entry: InternalServerEntry,
    auth: McpOAuthConfig,
    base: McpStreamableHttpTransport,
    options: McpConnectOptions,
  ): Promise<McpToolBridge> => {
    const first = await signIn.prepareOAuth(entry.config.id, auth, base);
    if (options.signIn === true) await first.session.state.clear("tokens");
    try {
      return await connectOnce(entry, { type: "raw", transport: first.transport }, options.signal);
    } catch (error) {
      if (!first.pending.url) throw error;
    }
    if (options.interactive === "never") throw new McpAuthRequiredError("the server asks for sign-in; run mcp:login");
    if (options.interactive === "background") throw new McpSignInDeferred(first);
    return finishSignIn(entry, auth, base, first, options.signal);
  };

  /** Reports `auth_required` now; the sign-in continues in a tracked task. */
  const startBackgroundSignIn = (
    entry: InternalServerEntry,
    auth: McpOAuthConfig,
    base: McpStreamableHttpTransport,
    deferred: McpSignInDeferred,
    options: McpConnectOptions,
  ): void => {
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, disposal]);
    entry.signingIn = true;
    markFailed(entry, deferred);
    const done = (async () => {
      try {
        const bridge = await finishSignIn(entry, auth, base, deferred.attempt, options.signal, signal);
        if (signal.aborted) {
          await bridge.close().catch(ignore("the sign-in was aborted; the unused bridge may already be closed"));
          return;
        }
        entry.signingIn = false;
        markConnected(entry, bridge, options.reconnect === true);
        await registerPrompts(entry, signal);
      } catch (failure) {
        entry.signingIn = false;
        if (!disposal.aborted) markFailed(entry, failure);
      } finally {
        entry.signingIn = false;
        backgroundSignIns.delete(entry);
      }
    })();
    backgroundSignIns.set(entry, { abort, done });
  };

  const connect = async (entry: InternalServerEntry, options: McpConnectOptions = {}): Promise<void> => {
    const transportConfig = await trust.resolve(entry);
    if (transportConfig === undefined) return;
    const oauth = oauthOf(entry.config);
    const isOAuth = oauth !== undefined && transportConfig.type === "streamable-http";
    try {
      const bridge = isOAuth
        ? await connectWithOAuth(entry, oauth, transportConfig, options)
        : await connectOnce(entry, transportConfig, options.signal);
      markConnected(entry, bridge, options.reconnect === true);
      await registerPrompts(entry, options.signal);
    } catch (error) {
      if (!(error instanceof McpSignInDeferred) || !isOAuth) {
        markFailed(entry, error, options.retrying === true);
        return;
      }
      startBackgroundSignIn(entry, oauth, transportConfig, error, options);
    }
  };

  const cancelBackgroundSignIn = async (entry: InternalServerEntry): Promise<void> => {
    const pending = backgroundSignIns.get(entry);
    if (!pending) return;
    pending.abort.abort();
    await pending.done;
  };

  const settled = async (): Promise<void> => {
    await Promise.all([...backgroundSignIns.values()].map((pending) => pending.done));
  };

  return { connect, cancelBackgroundSignIn, settled };
}
