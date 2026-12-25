/**
 * `@arnilo/prism/net`: the kernel's SSRF-safe outbound network plumbing.
 *
 * `pinnedFetch` is the only supported SSRF-safe fetch: one DNS resolve per request, every
 * candidate address checked against `assertSsrfAllowedUrl` before the connect, the socket pinned
 * to that address (no re-resolve, so no DNS rebinding), 3xx rejected, and the body byte-bounded.
 * `requestPinned`/`resolvePinnedAddress`/`defaultResolver` are its building blocks for callers that
 * must follow redirects themselves (re-checking every hop). `assertSsrfAllowedUrl`, `SsrfPolicy`
 * and `MediaContentError` stay on the root entry. Importing this subpath loads `node:http`/`node:https`.
 *
 * `createEgressPolicy` turns one JSON object (hosts, CIDRs, loopback, private networks, proxies) into the decision
 * that web, browser and other network packages share. `requestPinned` can go through an HTTP `CONNECT` proxy.
 */

export {
  boundResponse,
  defaultResolver,
  isLoopbackAddress,
  isLoopbackHostname,
  normalizeHostname,
  type PinnedFetchOptions,
  pinnedFetch,
  type RequestPinnedOptions,
  raceAbort,
  requestPinned,
  resolvePinnedAddress,
} from "../pinned-fetch.js";
export type { PinnedProxy } from "./connect-tunnel.js";
export {
  createEgressPolicy,
  type EgressDecision,
  type EgressPolicy,
  type EgressPolicyConfig,
  EgressPolicyError,
  type EgressProxiesConfig,
  egressPolicyConfigSchema,
  type ProxyConfig,
  type ProxyCredential,
  parseProxyCredential,
  type ResolvePinnedProxyOptions,
  resolvePinnedProxy,
} from "./egress.js";
