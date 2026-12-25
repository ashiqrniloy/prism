/**
 * Browser egress policy and Playwright context routing (defense in depth).
 * Production DNS/private egress containment remains a host firewall/proxy.
 */
import { createEgressPolicy, type EgressPolicy } from "@arnilo/prism/net";
import { ignore } from "@arnilo/prism/util";
import { BrowserError } from "./errors.js";
import type { ResolvedBrowserLimits } from "./limits.js";
import type { PlaywrightBrowserContext, PlaywrightRoute, PlaywrightWebSocketRoute } from "./types.js";

export type BrowserUrlDecision =
  | { readonly allowed: true; readonly url: URL; readonly kind: "http" | "https" | "ws" | "wss" }
  | { readonly allowed: false; readonly reason: string };

export interface BrowserNetworkPolicy {
  /**
   * When true (the default), external browsing requires `containedProxyAttestation`, or a proxy that the manager's
   * `contextOptions` gave the session. Without either every non-blank request is aborted (fail closed).
   */
  readonly requireContainedProxy?: boolean;
  /**
   * Host attestation that real egress is forced through an isolated proxy/firewall.
   * Playwright routing alone is never treated as DNS containment.
   */
  readonly containedProxyAttestation?: {
    readonly proxyEndpoint: string;
    readonly denyDirectEgress: true;
  };
  /**
   * The compiled host policy (`createEgressPolicy` from `@arnilo/prism/net`): hosts, address ranges and proxies, the
   * same object `@arnilo/prism-tools/web` takes. When set, `allowLoopback` and `allowPrivateHosts` are not read. The
   * browser resolves names itself, so the address ranges cover IP-literal URLs only.
   */
  readonly egress?: EgressPolicy;
  /** Allow loopback destinations: `localhost`, `*.localhost`, 127.0.0.0/8 and `::1` (default false). */
  readonly allowLoopback?: boolean;
  /**
   * Allow the other destinations the kernel SSRF classifier denies: private, ULA, reserved and
   * IPv4-mapped addresses and `.local` names (default false). Cloud metadata and link-local addresses
   * stay denied; they need `egress` with an `allowCidrs` entry inside the range.
   */
  readonly allowPrivateHosts?: boolean;
  /** Optional host callback consulted after the scheme and egress checks. */
  readonly validateUrl?: (url: URL) => boolean | Promise<boolean>;
}

export interface NetworkBudget {
  requestCount: number;
  webSocketCount: number;
}

export function createNetworkBudget(): NetworkBudget {
  return { requestCount: 0, webSocketCount: 0 };
}

const BLOCKED_SCHEMES = new Set([
  "file:",
  "data:",
  "blob:",
  "javascript:",
  "chrome:",
  "chrome-devtools:",
  "chrome-extension:",
  "devtools:",
  "view-source:",
]);

export function classifyBrowserUrl(raw: string, policy: BrowserNetworkPolicy = {}): BrowserUrlDecision {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { allowed: false, reason: "url is not absolute" };
  }

  if (url.protocol === "about:") {
    if (url.pathname === "blank" || url.href === "about:blank") {
      return { allowed: false, reason: "about:blank is not a navigable egress target" };
    }
    return { allowed: false, reason: `scheme ${url.protocol} is blocked` };
  }

  if (BLOCKED_SCHEMES.has(url.protocol)) {
    return { allowed: false, reason: `scheme ${url.protocol} is blocked` };
  }

  const kind =
    url.protocol === "http:"
      ? "http"
      : url.protocol === "https:"
        ? "https"
        : url.protocol === "ws:"
          ? "ws"
          : url.protocol === "wss:"
            ? "wss"
            : undefined;
  if (!kind) {
    return { allowed: false, reason: `unsupported scheme ${url.protocol}` };
  }

  if (url.username || url.password) {
    return { allowed: false, reason: "url userinfo is not allowed" };
  }

  const destination = egressOf(policy).check(url.href);
  if (!destination.allowed) return { allowed: false, reason: `destination denied: ${destination.reason}` };

  if (policy.requireContainedProxy !== false) {
    const attestation = policy.containedProxyAttestation;
    if (attestation?.denyDirectEgress !== true || !attestation.proxyEndpoint) {
      return {
        allowed: false,
        reason: "contained proxy attestation required for external browser egress",
      };
    }
    if (!isProxyServerUrl(attestation.proxyEndpoint)) {
      return { allowed: false, reason: "proxyEndpoint must be an http(s) or socks5 URL" };
    }
  }

  return { allowed: true, url, kind };
}

/** The one destination evaluator: the host's compiled policy, or one built from the two library switches. */
export function egressOf(policy: BrowserNetworkPolicy): EgressPolicy {
  return (
    policy.egress ?? createEgressPolicy({ allowLoopback: policy.allowLoopback === true, allowPrivate: policy.allowPrivateHosts === true })
  );
}

const PROXY_SCHEMES = new Set(["http:", "https:", "socks5:"]);

/** A proxy URL Chromium can use for a context. */
export function isProxyServerUrl(value: string): boolean {
  return URL.canParse(value) && PROXY_SCHEMES.has(new URL(value).protocol);
}

export async function assertBrowserUrlAllowed(raw: string, policy: BrowserNetworkPolicy = {}): Promise<URL> {
  const decision = classifyBrowserUrl(raw, policy);
  if (!decision.allowed) {
    throw new BrowserError("ERR_PRISM_BROWSER_NETWORK", decision.reason);
  }
  if (policy.validateUrl) {
    const ok = await policy.validateUrl(decision.url);
    if (!ok) {
      throw new BrowserError("ERR_PRISM_BROWSER_NETWORK", "host validateUrl denied the URL");
    }
  }
  return decision.url;
}

/**
 * Full egress decision for one URL: `classifyBrowserUrl`, then the host `validateUrl`. Returns a deny
 * reason, or undefined when the URL is allowed. Never throws: a throwing `validateUrl` denies.
 */
export async function browserUrlDenyReason(raw: string, policy: BrowserNetworkPolicy): Promise<string | undefined> {
  const decision = classifyBrowserUrl(raw, policy);
  if (!decision.allowed) return decision.reason;
  if (!policy.validateUrl) return undefined;
  try {
    return (await policy.validateUrl(decision.url)) ? undefined : "host validateUrl denied the URL";
  } catch {
    return "host validateUrl failed";
  }
}

/** Hop counts per redirect chain, keyed by the CDP network id (stable across a chain). */
export interface RedirectHopLedger {
  readonly hops: Map<string, number>;
}

/** Most chains tracked at once; the oldest entry is dropped past it (a chain that ended in a network error). */
const MAX_TRACKED_CHAINS = 4_096;

export function createRedirectHopLedger(): RedirectHopLedger {
  return { hops: new Map() };
}

export interface RedirectHopInput {
  /** CDP network id of the chain (Fetch.requestPaused `networkId`, else `requestId`). */
  readonly chainId: string;
  /** URL of the request whose response is being checked. */
  readonly requestUrl: string;
  readonly status: number | undefined;
  /** The response's `location` header, if any. */
  readonly location: string | undefined;
}

/**
 * Response-stage hop check: a 3xx with a `location` is a hop. The resolved target must pass the egress
 * policy and the chain must stay within `maxRedirectsPerRequest`. Returns "fail" for a denied hop, else
 * "continue". A non-redirect response ends the chain. Never throws (an internal error fails the hop).
 */
export async function checkRedirectHop(
  input: RedirectHopInput,
  options: { readonly policy: BrowserNetworkPolicy; readonly limits: ResolvedBrowserLimits; readonly ledger: RedirectHopLedger },
): Promise<"continue" | "fail"> {
  const { ledger } = options;
  try {
    const isHop = input.status !== undefined && input.status >= 300 && input.status <= 399 && Boolean(input.location);
    if (!isHop) {
      ledger.hops.delete(input.chainId);
      return "continue";
    }
    const count = (ledger.hops.get(input.chainId) ?? 0) + 1;
    ledger.hops.delete(input.chainId);
    if (count > options.limits.maxRedirectsPerRequest) return "fail";
    let target: string;
    try {
      target = new URL(input.location!, input.requestUrl).href;
    } catch {
      return "fail";
    }
    if (await browserUrlDenyReason(target, options.policy)) return "fail";
    ledger.hops.set(input.chainId, count);
    while (ledger.hops.size > MAX_TRACKED_CHAINS) {
      const oldest = ledger.hops.keys().next().value;
      if (oldest === undefined) break;
      ledger.hops.delete(oldest);
    }
    return "continue";
  } catch {
    ledger.hops.delete(input.chainId);
    return "fail";
  }
}

/** Close reason a refused WebSocket gets (close code 1008, policy violation). */
export const WEBSOCKET_BLOCKED_REASON = "blocked by browser policy";

/**
 * One egress admission for the HTTP route and the WebSocket route: the budget for the kind, then the URL
 * policy. An admitted URL is charged to the budget before the policy runs (so concurrent requests cannot
 * all pass the count) and refunded when the policy denies it. Returns a deny reason, or undefined when
 * admitted. Never throws.
 */
export async function admitEgress(
  url: string,
  kind: "request" | "websocket",
  options: { readonly policy: BrowserNetworkPolicy; readonly limits: ResolvedBrowserLimits; readonly budget: NetworkBudget },
): Promise<string | undefined> {
  const { budget, limits } = options;
  if (kind === "websocket") {
    if (budget.webSocketCount >= limits.maxWebSockets) return `maxWebSockets ${limits.maxWebSockets} exceeded`;
    budget.webSocketCount += 1;
  } else {
    if (budget.requestCount >= limits.maxNetworkRequests) return `maxNetworkRequests ${limits.maxNetworkRequests} exceeded`;
    budget.requestCount += 1;
  }
  const reason = await browserUrlDenyReason(url, options.policy);
  if (reason !== undefined) {
    if (kind === "websocket") budget.webSocketCount -= 1;
    else budget.requestCount -= 1;
  }
  return reason;
}

/**
 * Runs first in every document: the page finds no WebRTC and no WebTransport. Workers get the same from the worker
 * shim, which leaves out `blob:` workers.
 */
export const PAGE_TRANSPORT_SHIM =
  'for(const n of["RTCPeerConnection","webkitRTCPeerConnection","WebTransport","WebSocketStream"])' +
  "try{Object.defineProperty(globalThis,n,{value:undefined,writable:false,configurable:false})}catch{}";

export interface InstallNetworkRoutingOptions {
  readonly context: PlaywrightBrowserContext;
  readonly policy: BrowserNetworkPolicy;
  readonly limits: ResolvedBrowserLimits;
  readonly budget: NetworkBudget;
  /** Called with the URL of each WebSocket the route admits, just before it connects. */
  readonly onWebSocketConnect?: (url: string) => void;
}

/**
 * Install context-wide request and WebSocket routing. Defense in depth only — not a DNS firewall.
 * Requires `serviceWorkers: "block"` on the context so routes observe requests. WebSockets opened in a
 * worker never reach `routeWebSocket`; the manager covers those (worker-script shim and detector).
 */
export async function installNetworkRouting(options: InstallNetworkRoutingOptions): Promise<() => void> {
  const { context, budget, onWebSocketConnect } = options;
  if (typeof context.route !== "function") {
    throw new BrowserError("ERR_PRISM_BROWSER", "BrowserContext.route is required for network policy enforcement");
  }
  if (typeof context.routeWebSocket !== "function") {
    throw new BrowserError("ERR_PRISM_BROWSER", "BrowserContext.routeWebSocket is required for network policy enforcement");
  }
  const admission = { policy: options.policy, limits: options.limits, budget };

  const handler = async (route: PlaywrightRoute): Promise<void> => {
    try {
      const url = route.request().url();
      // about:blank is the initial empty document — allow without charging egress budget.
      if (url === "about:blank") {
        await route.continue();
        return;
      }
      if ((await admitEgress(url, "request", admission)) !== undefined) {
        await route.abort("blockedbyclient");
        return;
      }
      await route.continue();
    } catch {
      try {
        await route.abort("failed");
      } catch (error) {
        ignore("aborting a route that failed to continue may race the page closing")(error);
      }
    }
  };

  // Every path ends in connectToServer() or close(): a handler that does neither hands the page a mocked
  // open socket (plan 250 Task 1 (c)).
  const webSocketHandler = async (ws: PlaywrightWebSocketRoute): Promise<void> => {
    try {
      const url = ws.url();
      if ((await admitEgress(url, "websocket", admission)) === undefined) {
        onWebSocketConnect?.(url);
        ws.connectToServer();
        return;
      }
    } catch (error) {
      ignore("an egress check failure falls through to closing the websocket below")(error);
    }
    try {
      await ws.close({ code: 1008, reason: WEBSOCKET_BLOCKED_REASON });
    } catch {
      /* the page went away */
    }
  };

  // WebRTC and WebTransport open connections that no route sees, straight to any address when there is no proxy.
  await context.addInitScript?.({ content: PAGE_TRANSPORT_SHIM });
  await context.route("**/*", handler);
  await context.routeWebSocket(/.*/u, webSocketHandler);
  return () => {
    void context.unroute?.("**/*", handler).catch?.(() => undefined);
  };
}
