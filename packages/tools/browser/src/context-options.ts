/**
 * What a host adds to one session's new browser context: the proxy of the session's tenant, a storage state, and a
 * HAR file. The manager asks once per context, and the answer decides whether that session may browse at all.
 */
import type { ToolExecutionContext } from "@arnilo/prism";
import type { BrowserOwner } from "./actions/types.js";
import { withDeadline } from "./deadline.js";
import { BrowserError } from "./errors.js";
import { type BrowserNetworkPolicy, egressOf, isProxyServerUrl } from "./network.js";
import type { BrowserStorageState, PlaywrightBrowser } from "./types.js";

type NewContextOptions = NonNullable<Parameters<PlaywrightBrowser["newContext"]>[0]>;

/** The options a host may set per context. Every other `newContext` option belongs to the manager. */
export interface BrowserContextOptions {
  /** All traffic of the context goes through this proxy. There is no bypass list: a bypass would be direct egress. */
  readonly proxy?: { readonly server: string; readonly username?: string; readonly password?: string };
  readonly storageState?: NewContextOptions["storageState"];
  /** The file is written when the context closes. It can hold cookies, form bodies and proxy credentials. */
  readonly recordHar?: { readonly path: string; readonly content?: "omit" | "embed" };
  /**
   * Runs once before the context closes, and may read its storage state. Not called after a crash or a failed open.
   * The close waits for it up to `closeGraceMs`; its failure is ignored, so report one yourself.
   */
  readonly beforeClose?: (closing: BrowserContextClosing) => void | Promise<void>;
  /**
   * Refuse the context to a run of another user or principal of the session (`ERR_PRISM_BROWSER_STATE`), as it is
   * always refused to another tenant. Default: true with a `storageState` or a vault, else false.
   */
  readonly perUser?: boolean;
}

/** A context that is about to close. */
export interface BrowserContextClosing {
  /** `evict`: the idle timer closes it. `close`: the session, the model or the manager does. */
  readonly reason: "close" | "evict";
  /** Aborted when `closeGraceMs` ends; the context closes then, whatever is still running. */
  readonly signal: AbortSignal;
  /** Cookies and localStorage of the context. It holds login sessions. */
  storageState(): Promise<BrowserStorageState>;
}

/** The tool call behind an `open()`. */
export interface BrowserContextCall {
  /** The live tool context itself, not a copy: `prism.credentials.resolve(ref, caller)` knows it by identity. */
  readonly caller?: ToolExecutionContext;
  readonly signal?: AbortSignal;
}

/** One question to the host: which options does the context of `owner` get? */
export interface BrowserContextRequest extends BrowserContextCall {
  readonly owner: BrowserOwner;
  /** Aborts when the call is aborted, or when the session or the manager closes while the context opens. */
  readonly signal: AbortSignal;
}

export type BrowserContextOptionsProvider = (
  request: BrowserContextRequest,
) => BrowserContextOptions | undefined | Promise<BrowserContextOptions | undefined>;

/**
 * Asks the host, bounded by `timeoutMs` and the request's signal. A `BrowserError` passes unchanged; any other failure
 * becomes one fixed line, because its text may hold a credential and would reach the model.
 */
export async function requestContextOptions(
  provider: BrowserContextOptionsProvider,
  request: BrowserContextRequest,
  timeoutMs: number,
): Promise<BrowserContextOptions> {
  try {
    const { proxy, storageState, recordHar, beforeClose, perUser } =
      (await withDeadline(
        (async () => provider(request))(),
        timeoutMs,
        request.signal,
        (reason) =>
          new BrowserError(
            reason === "abort" ? "ERR_PRISM_BROWSER" : "ERR_PRISM_BROWSER_TIMEOUT",
            reason === "abort" ? "opening the browser context was aborted" : `contextOptions did not settle within ${timeoutMs} ms`,
          ),
      )) ?? {};
    // Picked one by one: nothing else a callback returns may reach newContext (a proxy bypass, serviceWorkers).
    return {
      ...(proxy ? { proxy: pickProxy(proxy) } : {}),
      ...(storageState !== undefined ? { storageState } : {}),
      ...(recordHar ? { recordHar } : {}),
      ...(beforeClose ? { beforeClose } : {}),
      ...(perUser !== undefined ? { perUser } : {}),
    };
  } catch (error) {
    if (error instanceof BrowserError) throw error;
    throw new BrowserError("ERR_PRISM_BROWSER", "the host's contextOptions failed; no browser context was opened");
  }
}

function pickProxy({ server, username, password }: NonNullable<BrowserContextOptions["proxy"]>): BrowserContextOptions["proxy"] {
  // Chromium ignores user info in the server URL, and an error that quotes the URL would show it.
  if (!isProxyServerUrl(server) || new URL(server).username !== "" || new URL(server).password !== "") {
    throw new BrowserError("ERR_PRISM_BROWSER_INPUT", "the contextOptions proxy server must be an http(s) or socks5 URL without user info");
  }
  return { server, ...(username !== undefined ? { username } : {}), ...(password !== undefined ? { password } : {}) };
}

/**
 * The manager's policy for one session. A session with its own proxy needs no attestation. One without is refused
 * when the host configured proxies: it would otherwise leave directly, or fail with a reason about something else.
 */
export function sessionNetworkPolicy(policy: BrowserNetworkPolicy, proxy: BrowserContextOptions["proxy"]): BrowserNetworkPolicy {
  if (proxy === undefined) {
    if (!egressOf(policy).hasProxies) return policy;
    throw new BrowserError("ERR_PRISM_BROWSER_NETWORK", "browser egress denied: no proxy is configured for the tenant of this session");
  }
  if (policy.containedProxyAttestation) {
    throw new BrowserError("ERR_PRISM_BROWSER_INPUT", "contextOptions cannot set a proxy beside containedProxyAttestation");
  }
  return { ...policy, requireContainedProxy: false };
}

/** True when a Playwright error about these options could quote a credential or a cookie. */
export function hasPrivateContextValues(options: BrowserContextOptions): boolean {
  return options.storageState !== undefined || options.proxy?.password !== undefined;
}
