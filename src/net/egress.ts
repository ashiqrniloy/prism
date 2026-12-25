/**
 * One host-owned egress policy: which URLs a network package may open, which addresses they may resolve to, and
 * which proxy the traffic of a tenant uses. The configuration is JSON, so two packages that take the same object
 * make the same decision.
 *
 * `createEgressPolicy` in `@arnilo/prism-tools/coding` is a different object with the same name: exact
 * host/port/protocol rules for the sandbox's own forward proxy, deny-all by default. The two are not interchangeable.
 */
import type { OwnershipScope } from "../contracts-core/persistence.js";
import {
  assertSsrfAllowedUrl,
  type CidrRange,
  hasEmptyLabel,
  isDeniedByCidr,
  LOOPBACK_CIDRS,
  METADATA_CIDRS,
  type MediaHostnameResolver,
  normalizeHostname,
  parseCidr,
  type SsrfPolicy,
} from "../media-types.js";
import type { JsonSchema } from "../packages/schema.js";
import { defaultResolver, isLoopbackHostname, resolvePinnedAddress } from "../pinned-fetch.js";
import { isRecord } from "../util/records.js";
import type { PinnedProxy } from "./connect-tunnel.js";

/** One HTTP `CONNECT` proxy. */
export interface ProxyConfig {
  /** `http://host:port` or `https://host:port`, without credentials or a path. */
  readonly url: string;
  /** Ref (`env:` or `keyring:`) of the proxy credential. Its value is `user:password`. */
  readonly auth?: string;
}

/** Which proxy each tenant uses. */
export interface EgressProxiesConfig {
  /** Used by every caller that has no entry in `byTenant`. */
  readonly default?: ProxyConfig;
  /** Keyed by the session's `ownership.tenantId`. */
  readonly byTenant?: Readonly<Record<string, ProxyConfig>>;
}

/** The JSON a host writes. Every field is optional; an empty object leaves only the SSRF rules. */
export interface EgressPolicyConfig {
  /**
   * When set, only matching URLs are permitted; an empty list permits nothing. An entry is a host (`example.com`),
   * a strict-subdomain pattern (`*.example.com`), or an exact origin (`https://example.com:8443`).
   */
  readonly allow?: readonly string[];
  /** Always refused, even when `allow` matches. Same entry forms as `allow`. */
  readonly block?: readonly string[];
  /** Private or metadata ranges that are permitted, such as `10.0.0.0/8`. */
  readonly allowCidrs?: readonly string[];
  /** Ranges that are always refused, even when `allow` or `allowCidrs` matches. */
  readonly denyCidrs?: readonly string[];
  /** Permit `localhost`, `*.localhost`, `127.0.0.0/8` and `::1`. Default false. */
  readonly allowLoopback?: boolean;
  /** Permit private networks. Loopback still needs `allowLoopback`, and cloud metadata an entry in `allowCidrs`. Default false. */
  readonly allowPrivate?: boolean;
  readonly proxies?: EgressProxiesConfig;
}

/** The answer for one URL. `reason` names the host and the rule, never the configured lists. */
export type EgressDecision = { readonly allowed: true } | { readonly allowed: false; readonly reason: string };

/** A compiled policy. It never changes after `createEgressPolicy`. */
export interface EgressPolicy {
  /** True when `allow` was set, so a tool can say that its results are limited. */
  readonly restricted: boolean;
  /** Pass this to `resolvePinnedAddress`, beside `ssrf()`. */
  readonly allowLoopback: boolean;
  /**
   * True when `proxies` names at least one proxy. Together with an undefined `proxyFor(...)` it means that this
   * caller has no proxy although others do.
   */
  readonly hasProxies: boolean;
  /**
   * Decide one URL without DNS: `http:`, `https:`, `ws:` and `wss:` only, and a WebSocket URL is matched as its HTTP
   * origin. It covers IP literals, not what a name resolves to; `ssrf()` covers that at connect time.
   */
  check(url: string): EgressDecision;
  /** The address rules, for `resolvePinnedAddress` and `pinnedFetch`. Always the same frozen object. */
  ssrf(): SsrfPolicy;
  /** The proxy for the session's tenant, else the default, else undefined. */
  proxyFor(ownership?: OwnershipScope): ProxyConfig | undefined;
}

/** A configuration mistake. `field` is the path of the wrong value, such as `egress.denyCidrs[0]`. */
export class EgressPolicyError extends Error {
  readonly code = "ERR_PRISM_EGRESS_CONFIG";
  readonly field: string;

  constructor(field: string, problem: string) {
    super(`${field} ${problem}`);
    this.name = "EgressPolicyError";
    this.field = field;
  }
}

const proxySchema: JsonSchema = {
  type: "object",
  properties: {
    url: { type: "string", minLength: 1, description: "http://host:port or https://host:port." },
    auth: { type: "string", "x-prism-secret": true, description: "Ref (env: or keyring:) whose value is user:password." },
  },
  required: ["url"],
};

const entryList = (description: string): JsonSchema => ({ type: "array", items: { type: "string", minLength: 1 }, description });

/**
 * The config schema of `EgressPolicyConfig`. A package puts it on a top-level key and marks that key as authority:
 * `egress: { ...egressPolicyConfigSchema, "x-prism-authority": true, examples: [{}] }`.
 */
export const egressPolicyConfigSchema: JsonSchema = {
  type: "object",
  properties: {
    allow: entryList("Only these hosts (example.com, *.example.com) or origins (https://example.com:8443). An empty list permits nothing."),
    block: entryList("Hosts or origins that are always refused."),
    allowCidrs: entryList("Private or metadata ranges that are permitted."),
    denyCidrs: entryList("Ranges that are always refused."),
    allowLoopback: { type: "boolean", description: "Permit localhost, 127.0.0.0/8 and ::1. Default false." },
    allowPrivate: { type: "boolean", description: "Permit private networks. Default false." },
    proxies: {
      type: "object",
      properties: { default: proxySchema, byTenant: { type: "object", additionalProperties: proxySchema } },
    },
  },
};

/** Validate and compile a policy once. Throws `EgressPolicyError` naming the field; an error never repeats a proxy URL or ref. */
export function createEgressPolicy(config: EgressPolicyConfig): EgressPolicy {
  assertKnownKeys(config, "egress", egressPolicyConfigSchema);
  const allow = config.allow === undefined ? undefined : compilePatterns(config.allow, "egress.allow");
  const block = compilePatterns(config.block ?? [], "egress.block");
  const allowLoopback = readBoolean(config.allowLoopback, "egress.allowLoopback");
  const ssrf = compileSsrf(config, allowLoopback);
  const defaultProxy = config.proxies?.default === undefined ? undefined : compileProxy(config.proxies.default, "egress.proxies.default");
  const tenantProxies = compileTenantProxies(config.proxies);

  const refusal = (raw: string): string | undefined => {
    const url = httpUrl(raw);
    if (typeof url === "string") return url;
    const host = normalizeHostname(url.hostname);
    if (matches(url, host, block)) return `host ${host} is blocked`;
    if (allow && !matches(url, host, allow)) return `host ${host} is not in the allow list`;
    return addressRefusal(url, host, allowLoopback, ssrf);
  };

  return Object.freeze({
    restricted: allow !== undefined,
    allowLoopback,
    hasProxies: defaultProxy !== undefined || tenantProxies.size > 0,
    check: (url: string): EgressDecision => {
      const reason = refusal(url);
      return reason === undefined ? { allowed: true } : { allowed: false, reason };
    },
    ssrf: () => ssrf,
    proxyFor: (ownership?: OwnershipScope) =>
      (ownership?.tenantId === undefined ? undefined : tenantProxies.get(ownership.tenantId)) ?? defaultProxy,
  });
}

/** A proxy login, for a client that takes the two parts separately (Playwright). */
export interface ProxyCredential {
  readonly username: string;
  readonly password: string;
}

/** Split a resolved `auth` value at its first `:`. The error never contains the value. */
export function parseProxyCredential(value: string): ProxyCredential {
  const separator = value.indexOf(":");
  if (separator < 1) throw new EgressPolicyError("egress.proxies auth", "must resolve to user:password");
  if (/\p{Cc}/u.test(value)) throw new EgressPolicyError("egress.proxies auth", "must not contain control characters");
  return { username: value.slice(0, separator), password: value.slice(separator + 1) };
}

export interface ResolvePinnedProxyOptions {
  /** The resolved value of `proxy.auth`, as `user:password`. Required when the proxy has `auth`. */
  readonly credential?: string;
  readonly signal?: AbortSignal | null;
  /** Defaults to `defaultResolver`. */
  readonly resolver?: MediaHostnameResolver;
}

/**
 * Turn a configured proxy into the `proxy` option of `requestPinned`. Naming a proxy is the host's own trust decision,
 * so a private or loopback address is fine; a proxy that resolves to a cloud metadata or link-local address is refused.
 */
export async function resolvePinnedProxy(proxy: ProxyConfig, options: ResolvePinnedProxyOptions = {}): Promise<PinnedProxy> {
  if (proxy.auth !== undefined && options.credential === undefined)
    throw new EgressPolicyError("egress.proxies auth", "is configured but was not resolved");
  const url = proxyUrl(proxy.url, "egress.proxies url");
  const address = await resolvePinnedAddress(url, options.resolver ?? defaultResolver, options.signal, false, PROXY_ADDRESS_RULES, "Proxy");
  if (options.credential === undefined) return { url, address };
  const { username, password } = parseProxyCredential(options.credential);
  return { url, address, authorization: `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}` };
}

const PROXY_ADDRESS_RULES: SsrfPolicy = Object.freeze({ denyPrivateHosts: false, deniedCidrs: METADATA_CIDRS });

/** Names that cloud images resolve to the metadata service. They are refused by name, whatever the address rules say. */
const METADATA_HOSTS = new Set(["metadata", "metadata.google.internal", "instance-data"]);

function addressRefusal(url: URL, host: string, allowLoopback: boolean, ssrf: SsrfPolicy): string | undefined {
  if (isLoopbackHostname(host)) {
    if (!allowLoopback) return `loopback host ${host} is not allowed`;
    return isDeniedByCidr(host, ssrf.deniedCidrs) ? `host ${host} is in a denied range` : undefined;
  }
  if (METADATA_HOSTS.has(host)) return `metadata host ${host} is not allowed`;
  try {
    assertSsrfAllowedUrl(url.href, ssrf);
    return undefined;
  } catch {
    // Every throw of the classifier is a refusal; its text speaks of media URLs, so it is not repeated.
    return isDeniedByCidr(host, ssrf.deniedCidrs) ? `host ${host} is in a denied range` : `host ${host} is a private or non-public address`;
  }
}

/** The URL with `ws:`/`wss:` read as `http:`/`https:`, or the reason why it cannot be one. */
function httpUrl(raw: string): URL | string {
  if (!URL.canParse(raw)) return "the URL is not absolute";
  let url = new URL(raw);
  if (url.protocol === "ws:" || url.protocol === "wss:") url = new URL(`http${url.href.slice(2)}`);
  if (url.protocol !== "http:" && url.protocol !== "https:") return `scheme ${url.protocol} is not allowed`;
  if (url.username || url.password) return "the URL must not contain credentials";
  if (hasEmptyLabel(url.hostname)) return "the hostname has an empty label";
  return url;
}

function compileSsrf(config: EgressPolicyConfig, allowLoopback: boolean): SsrfPolicy {
  const allowed = compileCidrs(config.allowCidrs, "egress.allowCidrs");
  const denied = compileCidrs(config.denyCidrs, "egress.denyCidrs");
  const allowPrivate = readBoolean(config.allowPrivate, "egress.allowPrivate");
  const metadata = METADATA_CIDRS.flatMap((entry) => excludeListed(entry, allowed));
  return Object.freeze({
    ...(allowPrivate ? { denyPrivateHosts: false } : {}),
    ...(allowed.length > 0 ? { allowedCidrs: Object.freeze([...allowed]) } : {}),
    deniedCidrs: Object.freeze([...denied, ...metadata, ...(allowLoopback ? [] : LOOPBACK_CIDRS)]),
  });
}

function compileCidrs(entries: readonly string[] | undefined, field: string): readonly string[] {
  if (entries === undefined) return [];
  assertStrings(entries, field);
  for (const [index, entry] of entries.entries())
    if (!parseCidr(entry)) throw new EgressPolicyError(`${field}[${index}]`, "is not an address/prefix range such as 10.0.0.0/8");
  return entries;
}

/**
 * The parts of a metadata range that stay denied. Only an `allowCidrs` entry that lies inside the range opens it: a
 * broad entry such as `0.0.0.0/0` is not a statement about the metadata service.
 */
function excludeListed(range: string, allowed: readonly string[]): readonly string[] {
  return allowed.reduce<readonly string[]>((rest, entry) => rest.flatMap((part) => subtractCidr(part, entry)), [range]);
}

/** `range` without `hole`, as ranges. `range` comes back whole when `hole` is not inside it. */
function subtractCidr(range: string, hole: string): readonly string[] {
  const outer = parseCidr(range);
  const inner = parseCidr(hole);
  if (!outer || !inner || !contains(outer, inner)) return [range];
  const rest: string[] = [];
  for (let prefix = outer.prefix + 1; prefix <= inner.prefix; prefix += 1) {
    const shift = BigInt(outer.bits - prefix);
    rest.push(formatCidr(((inner.base >> shift) ^ 1n) << shift, prefix, outer.bits));
  }
  return rest;
}

function contains(outer: CidrRange, inner: CidrRange): boolean {
  const shift = BigInt(outer.bits - outer.prefix);
  return outer.bits === inner.bits && inner.prefix >= outer.prefix && outer.base >> shift === inner.base >> shift;
}

function formatCidr(base: bigint, prefix: number, bits: number): string {
  const [groupBits, radix, separator] = bits === 32 ? ([8, 10, "."] as const) : ([16, 16, ":"] as const);
  const mask = (1n << BigInt(groupBits)) - 1n;
  const groups = Array.from({ length: bits / groupBits }, (_, index) => (base >> BigInt(bits - groupBits * (index + 1))) & mask);
  return `${groups.map((group) => group.toString(radix)).join(separator)}/${prefix}`;
}

interface Patterns {
  readonly hosts: ReadonlySet<string>;
  /** Parents of `*.` entries. */
  readonly parents: ReadonlySet<string>;
  readonly origins: ReadonlySet<string>;
}

function compilePatterns(entries: readonly string[], field: string): Patterns {
  assertStrings(entries, field);
  const hosts = new Set<string>();
  const parents = new Set<string>();
  const origins = new Set<string>();
  for (const [index, raw] of entries.entries()) {
    const entry = raw.trim();
    const at = `${field}[${index}]`;
    if (entry.includes("://")) origins.add(originOf(entry, at));
    else if (entry.startsWith("*.")) parents.add(bareHost(entry.slice(2), at));
    else hosts.add(bareHost(entry, at));
  }
  return { hosts, parents, origins };
}

function originOf(entry: string, field: string): string {
  if (entry.includes("*")) throw new EgressPolicyError(field, 'is an origin, which cannot contain "*"');
  const url = URL.canParse(entry) ? new URL(entry) : undefined;
  if (url?.protocol !== "http:" && url?.protocol !== "https:")
    throw new EgressPolicyError(field, "must be an http: or https: origin (it also covers the ws: or wss: URLs of that origin)");
  if (!isBareOrigin(url)) throw new EgressPolicyError(field, "must be an origin only, without credentials, path, query or fragment");
  return originKey(url, hostKey(url, field));
}

function isBareOrigin(url: URL): boolean {
  return url.pathname === "/" && url.username === "" && url.password === "" && url.search === "" && url.hash === "";
}

function bareHost(host: string, field: string): string {
  if (host === "") throw new EgressPolicyError(field, "is an empty hostname");
  if (host.includes("*")) throw new EgressPolicyError(field, 'may only use a leading "*."');
  const withoutIpv6 = host.replace(/^\[[0-9a-f:.]+\]$/iu, "");
  if (/[\s:/\\?#@]/u.test(withoutIpv6) || !URL.canParse(`https://${host}`))
    throw new EgressPolicyError(field, "must be a bare hostname, or an origin such as https://example.com:8443");
  return hostKey(new URL(`https://${host}`), field);
}

/** An entry with an empty label would never match, because `check` refuses such a host: a mistake the host should see. */
function hostKey(url: URL, field: string): string {
  if (hasEmptyLabel(url.hostname)) throw new EgressPolicyError(field, "has an empty label in its hostname");
  return normalizeHostname(url.hostname);
}

function originKey(url: URL, host: string): string {
  return `${url.protocol}//${host}|${url.port}`;
}

/** Exact host or origin, or a strict subdomain of a `*.` entry (the parent itself does not match). */
function matches(url: URL, host: string, patterns: Patterns): boolean {
  if (patterns.hosts.has(host) || patterns.origins.has(originKey(url, host))) return true;
  for (let dot = host.indexOf("."); dot !== -1; dot = host.indexOf(".", dot + 1)) {
    if (patterns.parents.has(host.slice(dot + 1))) return true;
  }
  return false;
}

/** A Map, so that a tenant called `constructor` or `__proto__` cannot find something on the object prototype. */
function compileTenantProxies(proxies: EgressProxiesConfig | undefined): ReadonlyMap<string, ProxyConfig> {
  if (proxies === undefined) return new Map();
  assertKnownKeys(proxies, "egress.proxies", egressPolicyConfigSchema.properties?.proxies);
  const byTenant = proxies.byTenant ?? {};
  if (!isRecord(byTenant)) throw new EgressPolicyError("egress.proxies.byTenant", "must be an object");
  return new Map(
    Object.entries(byTenant).map(([tenant, proxy]) => [tenant, compileProxy(proxy, `egress.proxies.byTenant[${JSON.stringify(tenant)}]`)]),
  );
}

function compileProxy(proxy: ProxyConfig, field: string): ProxyConfig {
  assertKnownKeys(proxy, field, proxySchema);
  proxyUrl(proxy.url, `${field}.url`);
  if (proxy.auth !== undefined && (typeof proxy.auth !== "string" || !/^(?:env|keyring):./u.test(proxy.auth)))
    throw new EgressPolicyError(`${field}.auth`, "must be an env: or keyring: ref");
  return Object.freeze({ url: proxy.url, ...(proxy.auth === undefined ? {} : { auth: proxy.auth }) });
}

/** The error leaves the URL out: a mistaken one may contain a password. */
function proxyUrl(value: unknown, field: string): URL {
  const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : undefined;
  if ((url?.protocol !== "http:" && url?.protocol !== "https:") || !isBareOrigin(url))
    throw new EgressPolicyError(
      field,
      "must be http://host:port or https://host:port, without credentials or a path (put a login in auth)",
    );
  return url;
}

function assertStrings(value: unknown, field: string): void {
  if (!Array.isArray(value)) throw new EgressPolicyError(field, "must be a list of strings");
  const wrong = value.findIndex((entry) => typeof entry !== "string");
  if (wrong !== -1) throw new EgressPolicyError(`${field}[${wrong}]`, "must be a string");
}

function readBoolean(value: unknown, field: string): boolean {
  if (value !== undefined && typeof value !== "boolean") throw new EgressPolicyError(field, "must be true or false");
  return value === true;
}

/** A misspelled `denyCidrs` must not leave a range open without a word, also when a host calls this without the schema. */
function assertKnownKeys(value: unknown, field: string, schema: JsonSchema | undefined): void {
  if (!isRecord(value)) throw new EgressPolicyError(field, "must be an object");
  const unknown = Object.keys(value).find((key) => !Object.hasOwn(schema?.properties ?? {}, key));
  if (unknown !== undefined) throw new EgressPolicyError(`${field}.${unknown}`, "is not a known field");
}
