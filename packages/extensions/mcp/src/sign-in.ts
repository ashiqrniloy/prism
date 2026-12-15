import type { HostUi, PackageAPI } from "@arnilo/prism";
import { isLoopbackHostname } from "@arnilo/prism/net";
import type { Transport } from "@modelcontextprotocol/client";
import type { McpClientAuth, McpOAuthRegistrationStrategy } from "./auth.js";
import { McpOAuthError } from "./auth.js";
import type { McpHttpServerConfig, McpOAuthConfig, McpPackageConfig, McpServerConfig } from "./config.js";
import {
  callbackParamsFromUrl,
  loopbackRedirectPort,
  loopbackRedirectUri,
  MCP_OAUTH_SIGN_IN_TIMEOUT_MS,
  type McpOAuthCallbackListener,
  openMcpOAuthCallbackListener,
  reserveLoopbackPort,
} from "./oauth-callback.js";
import { loadMcpOAuthSessionState, type McpOAuthCredentialSlot, type McpOAuthSessionState } from "./oauth-state.js";
import { createMcpOAuthTransport } from "./transport.js";
import type { McpStreamableHttpTransport } from "./types.js";

/** A server that needs a person to sign in; reported as `failed` with `reason: "auth_required"`. */
export class McpAuthRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpAuthRequiredError";
  }
}

/** One OAuth connect attempt: a fresh transport over the stored record, and the URL the flow asked to open. */
export interface OAuthAttempt {
  readonly transport: Transport;
  readonly auth: McpClientAuth;
  readonly session: McpOAuthSessionState;
  readonly strategy: McpOAuthRegistrationStrategy;
  readonly pending: { url?: URL };
  redirectUri(): string;
  setRedirectUri(next: string): void;
}

/** Sign-in is needed and runs in the background (setup): the connect attempt that asked for it travels along. */
export class McpSignInDeferred extends Error {
  constructor(readonly attempt: OAuthAttempt) {
    super("sign-in started; waiting for the person to finish it");
    this.name = "McpSignInDeferred";
  }
}

export function oauthOf(server: McpServerConfig): McpOAuthConfig | undefined {
  return server.transport === "http" || server.transport === "streamable-http" || server.transport === "sse" ? server.auth : undefined;
}

/** `clientId` as an https URL is a CIMD client; any other value is static; none registers dynamically. */
function mcpOAuthStrategy(auth: McpOAuthConfig, redirectUri: () => string): McpOAuthRegistrationStrategy {
  if (auth.clientId?.startsWith("https://")) return { kind: "cimd", clientMetadataUrl: auth.clientId };
  if (auth.clientId !== undefined) return { kind: "static", clientId: auth.clientId };
  return {
    kind: "dcr",
    // A getter, so a registration after a port change carries the new redirect URI.
    get clientMetadata() {
      return {
        client_name: "prism-mcp",
        redirect_uris: [redirectUri()],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        ...(auth.scopes?.length ? { scope: auth.scopes.join(" ") } : {}),
      };
    },
  };
}

/** The authorization URL is opened by the host, so it must be https (or loopback when the server is). */
function assertOpenableAuthorizationUrl(url: URL, allowLoopback: boolean): void {
  if (url.protocol === "https:" && !url.username && !url.password) return;
  if (url.protocol === "http:" && allowLoopback && isLoopbackHostname(url.hostname)) return;
  throw new McpOAuthError("ERR_PRISM_MCP_OAUTH_SSRF", "authorization URL must use https");
}

/** Bounds the wait for the person (`signInTimeoutMs`, default 5 minutes); `signal` (dispose, or `mcp:login` replacing it) ends it sooner. */
function withSignInTimeout<T>(promise: Promise<T>, signal?: AbortSignal, timeoutMs: number = MCP_OAUTH_SIGN_IN_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new McpAuthRequiredError(`sign-in timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
    onAbort = () => reject(new McpAuthRequiredError("sign-in was cancelled"));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  });
}

export interface McpSignIn {
  /** The credentials slot with write access; throws when `credentials:write` is not granted. */
  credentialSlot(): McpOAuthCredentialSlot;
  /** Builds a transport over the stored record. The record is read again on every attempt. */
  prepareOAuth(serverId: string, auth: McpOAuthConfig, base: McpStreamableHttpTransport): Promise<OAuthAttempt>;
  /**
   * Runs the interactive part of the flow: open the authorization URL through `host.ui`, wait for the
   * loopback callback or a pasted callback URL, and redeem the code. Runs outside the connect timer.
   */
  signIn(server: McpHttpServerConfig, auth: McpOAuthConfig, attempt: OAuthAttempt, signal?: AbortSignal): Promise<void>;
  /** Closes every open loopback listener (dispose). */
  closeListeners(): void;
}

export function createSignIn(prism: PackageAPI<McpPackageConfig>): McpSignIn {
  const config = prism.config;
  const activeListeners = new Set<McpOAuthCallbackListener>();

  const credentialSlot = (): McpOAuthCredentialSlot => {
    const { store, delete: remove } = prism.credentials;
    if (!store || !remove) throw new McpOAuthError("ERR_PRISM_MCP_OAUTH_TOKEN_STORE", "credentials:write is not granted");
    return { resolve: (ref) => prism.credentials.resolve(ref), store, delete: remove };
  };

  const prepareOAuth = async (serverId: string, auth: McpOAuthConfig, base: McpStreamableHttpTransport): Promise<OAuthAttempt> => {
    // The slot's error is not echoed: a store's message is not ours to vouch for.
    const session = await loadMcpOAuthSessionState(auth.tokens, credentialSlot(), () =>
      prism.status.note("warn", `MCP server "${serverId}": ERR_PRISM_MCP_OAUTH_TOKEN_STORE: the OAuth record could not be written`),
    );
    let redirectUri =
      loopbackRedirectPort(session.savedRedirectUri) !== undefined
        ? (session.savedRedirectUri as string)
        : loopbackRedirectUri(await reserveLoopbackPort());
    session.setRedirectUri(redirectUri);
    const pending: { url?: URL } = {};
    const strategy = mcpOAuthStrategy(auth, () => redirectUri);
    const { transport, auth: handle } = createMcpOAuthTransport({
      ...base,
      auth: {
        state: session.state,
        strategy,
        ...(auth.scopes?.length ? { scopes: auth.scopes } : {}),
        // A getter, so the flow uses the redirect URI of the listener actually bound.
        get redirectUri() {
          return redirectUri;
        },
        onRedirectRequired: (url) => {
          pending.url = url;
        },
      },
    });
    return {
      transport,
      auth: handle,
      session,
      strategy,
      pending,
      redirectUri: () => redirectUri,
      setRedirectUri(next) {
        redirectUri = next;
        session.setRedirectUri(next);
      },
    };
  };

  const signIn = async (server: McpHttpServerConfig, auth: McpOAuthConfig, attempt: OAuthAttempt, signal?: AbortSignal): Promise<void> => {
    const ui: HostUi | undefined = prism.host.ui;
    if (!ui) throw new McpAuthRequiredError("sign-in needs host.ui");
    const allowLoopback = isLoopbackHostname(new URL(server.url).hostname);
    let listener: McpOAuthCallbackListener | undefined;
    try {
      let url = attempt.pending.url;
      if ((auth.callback ?? "listen") === "listen") {
        listener = await openMcpOAuthCallbackListener(loopbackRedirectPort(attempt.redirectUri()));
        activeListeners.add(listener);
        if (listener.redirectUri !== attempt.redirectUri()) {
          // The saved port is busy: a registered client holds the old redirect URI, so register again.
          attempt.setRedirectUri(listener.redirectUri);
          if (attempt.strategy.kind === "dcr") await attempt.session.state.clear("client");
          attempt.pending.url = undefined;
          if ((await attempt.auth.ensureAuthorized()) === "AUTHORIZED") return;
          url = attempt.pending.url;
        }
      }
      if (!url) throw new McpOAuthError("ERR_PRISM_MCP_OAUTH_STATE", "the server did not start an authorization");
      assertOpenableAuthorizationUrl(url, allowLoopback);
      const state = url.searchParams.get("state");
      if (!state) throw new McpOAuthError("ERR_PRISM_MCP_OAUTH_STATE", "the authorization URL carries no state");
      listener?.expect(state);
      if (signal?.aborted) throw new McpAuthRequiredError("sign-in was cancelled");
      // The open-url answer is bounded too, so a host that never answers cannot hold dispose or `mcp:login`.
      const opened = await withSignInTimeout(
        ui.request({ kind: "open-url", title: `Sign in to MCP server "${server.id}"`, url: url.href }),
        signal,
        config.signInTimeoutMs,
      );
      if (opened.status !== "answered") throw new McpAuthRequiredError(`sign-in was ${opened.status}`);
      const redirectUri = attempt.redirectUri();
      const callback = listener
        ? listener.result
        : ui
            .request({
              kind: "input",
              title: `Paste the callback URL for MCP server "${server.id}"`,
              detail: "After signing in, the browser ends at a page that will not load. Copy its full address and paste it here.",
              placeholder: redirectUri,
            })
            .then((answer) => {
              if (answer.status !== "answered") throw new McpAuthRequiredError(`sign-in was ${answer.status}`);
              return callbackParamsFromUrl(answer.value, redirectUri, state);
            });
      await attempt.auth.finishAuth(await withSignInTimeout(callback, signal, config.signInTimeoutMs));
    } finally {
      if (listener) {
        listener.close();
        activeListeners.delete(listener);
      }
    }
  };

  const closeListeners = (): void => {
    for (const listener of activeListeners) listener.close();
    activeListeners.clear();
  };

  return { credentialSlot, prepareOAuth, signIn, closeListeners };
}
