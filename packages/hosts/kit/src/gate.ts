/** Why the Host/Origin gate refused a request. Each host renders its own refusal body for it. */
export type HostOriginRefusal = "forbidden_host" | "forbidden_origin";

export interface HostOriginGateOptions {
  /**
   * Exact `Host` header values (port included), compared case-insensitively. An empty list refuses every
   * request. Omitted: the `loopback` default applies, or no Host check when there is none.
   */
  readonly allowedHosts?: readonly string[];
  /**
   * Exact `Origin` values, compared case-insensitively. An empty list refuses every request. Omitted: the
   * `loopback` default applies, or no Origin check when there is none.
   */
  readonly allowedOrigins?: readonly string[];
  /**
   * The default for an omitted list. `{ port }`: the loopback names on that exact port (`127.0.0.1`,
   * `localhost`, `[::1]`), for Host and for Origin (`http://` on the same names). `"any-port"`: a Host
   * naming one of those on any port; it sets no Origin default, so Origin is checked only by `allowedOrigins`.
   */
  readonly loopback?: { readonly port: number } | "any-port";
  /** Refuse a request that carries no `Origin` header (a browser-only endpoint). Default: allowed. */
  readonly requireOrigin?: boolean;
  /**
   * With no `Host` header, check the request URL's host instead of refusing. For handlers that also take
   * web-standard requests built in-process; a server builds that URL from the Host header. Default `false`.
   */
  readonly hostFromUrl?: boolean;
}

export type HostOriginGate = (request: Request) => HostOriginRefusal | undefined;

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * The Host/Origin check that protects a host from DNS rebinding and cross-site calls. It runs before
 * auth and body parsing. Whenever it checks `Host`, a request with no `Host` header is refused; a request
 * with no `Origin` passes unless `requireOrigin` is set, because non-browser clients send none.
 */
export function hostOriginGate(options: HostOriginGateOptions = {}): HostOriginGate {
  const host = hostMatcher(options);
  const origin = originMatcher(options);
  return (request) => {
    if (host) {
      const value = request.headers.get("host") ?? (options.hostFromUrl ? urlHost(request.url) : null);
      if (!value || !host(value.toLowerCase())) return "forbidden_host";
    }
    const value = request.headers.get("origin");
    if (value === null) {
      if (options.requireOrigin || options.allowedOrigins?.length === 0) return "forbidden_origin";
      return undefined;
    }
    if ((origin || options.requireOrigin) && !origin?.(value.toLowerCase())) return "forbidden_origin";
    return undefined;
  };
}

function hostMatcher(options: HostOriginGateOptions): ((host: string) => boolean) | undefined {
  if (options.allowedHosts) return exact(options.allowedHosts);
  const loopback = options.loopback;
  if (loopback === undefined) return undefined;
  if (loopback === "any-port") return (host) => loopbackHostname(`http://${host}`);
  return exact([...LOOPBACK_HOSTNAMES].map((name) => `${name}:${loopback.port}`));
}

function originMatcher(options: HostOriginGateOptions): ((origin: string) => boolean) | undefined {
  if (options.allowedOrigins) return exact(options.allowedOrigins);
  const loopback = options.loopback;
  if (loopback === undefined || loopback === "any-port") return undefined;
  return exact([...LOOPBACK_HOSTNAMES].map((name) => `http://${name}:${loopback.port}`));
}

function exact(list: readonly string[]): (value: string) => boolean {
  const allowed = new Set(list.map((entry) => entry.toLowerCase()));
  return (value) => allowed.has(value);
}

function urlHost(url: string): string | null {
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

function loopbackHostname(url: string): boolean {
  try {
    const parsed = new URL(url);
    return !parsed.username && !parsed.password && LOOPBACK_HOSTNAMES.has(parsed.hostname);
  } catch {
    return false;
  }
}
