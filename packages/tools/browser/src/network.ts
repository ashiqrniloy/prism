/**
 * Browser egress policy and Playwright context routing (defense in depth).
 * Production DNS/private egress containment remains a host firewall/proxy.
 */
import { assertSsrfAllowedUrl, MediaContentError } from "@arnilo/prism";
import { isLoopbackHostname, normalizeHostname } from "@arnilo/prism/net";
import { BrowserError } from "./errors.js";
import type { ResolvedBrowserLimits } from "./limits.js";
import type { PlaywrightBrowserContext, PlaywrightRoute, PlaywrightWebSocketRoute } from "./types.js";

export type BrowserUrlDecision =
  | { readonly allowed: true; readonly url: URL; readonly kind: "http" | "https" | "ws" | "wss" }
  | { readonly allowed: false; readonly reason: string };

export interface BrowserNetworkPolicy {
  /**
   * When true, external browsing requires `containedProxyAttestation`.
   * Without attestation every non-blank request is aborted (fail closed).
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
  /** Allow loopback destinations: `localhost`, `*.localhost`, 127.0.0.0/8 and `::1` (default false). */
  readonly allowLoopback?: boolean;
  /**
   * Allow every other destination the kernel SSRF classifier (`assertSsrfAllowedUrl`) denies:
   * private, link-local (including cloud metadata), ULA, reserved and IPv4-mapped addresses, and the
   * `.local`/`metadata` names (default false).
   */
  readonly allowPrivateHosts?: boolean;
  /** Optional host callback consulted after scheme/host checks. */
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

  const hostDecision = classifyDestination(url, kind, policy);
  if (hostDecision) return { allowed: false, reason: hostDecision };

  if (policy.requireContainedProxy !== false) {
    const attestation = policy.containedProxyAttestation;
    if (attestation?.denyDirectEgress !== true || !attestation.proxyEndpoint) {
      return {
        allowed: false,
        reason: "contained proxy attestation required for external browser egress",
      };
    }
    try {
      const proxy = new URL(attestation.proxyEndpoint);
      if (proxy.protocol !== "http:" && proxy.protocol !== "https:" && proxy.protocol !== "socks5:") {
        return { allowed: false, reason: "proxyEndpoint must be http(s) or socks5" };
      }
    } catch {
      return { allowed: false, reason: "proxyEndpoint is not a valid URL" };
    }
  }

  return { allowed: true, url, kind };
}

/**
 * Host check through the kernel's SSRF classifier (one table for kernel and browser). Returns a
 * deny reason, or undefined when the destination is allowed. Fails closed on any kernel throw.
 */
function classifyDestination(url: URL, kind: "http" | "https" | "ws" | "wss", policy: BrowserNetworkPolicy): string | undefined {
  const host = normalizeHostname(url.hostname);
  if (!host) return "destination host is empty";
  if (isLoopbackHostname(host)) {
    return policy.allowLoopback ? undefined : "loopback destinations are denied by default";
  }
  if (policy.allowPrivateHosts) return undefined;
  const httpUrl = kind === "ws" || kind === "wss" ? `http${url.href.slice(2)}` : url.href;
  try {
    assertSsrfAllowedUrl(httpUrl);
    return undefined;
  } catch (error) {
    const detail = error instanceof MediaContentError ? error.message : "classifier failed";
    return `destination ${host} is not allowed (${detail})`;
  }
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
      } catch {
        /* ignore */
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
    } catch {
      /* closed below */
    }
    try {
      await ws.close({ code: 1008, reason: WEBSOCKET_BLOCKED_REASON });
    } catch {
      /* the page went away */
    }
  };

  await context.route("**/*", handler);
  await context.routeWebSocket(/.*/u, webSocketHandler);
  return () => {
    void context.unroute?.("**/*", handler).catch?.(() => undefined);
  };
}
