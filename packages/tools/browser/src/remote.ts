/**
 * The connection to a remote browser over CDP (`remote` in the package config).
 *
 * The endpoint can carry a token anywhere in its URL, and Playwright repeats URLs, header names and response bodies in
 * its errors. So every failure becomes one fixed line here, and the foreign error is dropped, also as a `cause`.
 *
 * An `http(s):` endpoint is resolved here and not by Playwright: Playwright follows redirects with every header, and
 * then connects to whatever `webSocketDebuggerUrl` says. Here the socket stays on the endpoint's own host and TLS.
 */
import http from "node:http";
import https from "node:https";
import { PackageLoadError } from "@arnilo/prism";
import { isLoopbackHostname } from "@arnilo/prism/net";
import { isRecord } from "@arnilo/prism/util";
import type { ToolsBrowserConfig, ToolsBrowserRemoteConfig } from "./config.js";
import { BrowserError } from "./errors.js";
import type { PlaywrightBrowser } from "./types.js";

/** The part of Playwright's `chromium` this module needs. */
export interface RemoteChromium {
  connectOverCDP(
    endpoint: string,
    options: { readonly headers?: Readonly<Record<string, string>>; readonly timeout: number },
  ): Promise<PlaywrightBrowser>;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
/** A `/json/version` answer has well under 1 KiB. */
const MAX_VERSION_BYTES = 65_536;
const PACKAGE = "@arnilo/prism-tools/browser";
const REF = /^(?:env|keyring):/u;
/** Keys that describe a browser this package launches. */
const LAUNCH_KEYS = ["headless", "executablePath", "channel"] as const;

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]+$/u;
/** The handshake sets these itself. */
const HANDSHAKE_HEADER = /^(?:host|connection|upgrade|content-length|transfer-encoding|sec-websocket-.*)$/iu;

/** True for an `env:` or `keyring:` ref, which stands for the whole endpoint URL. */
export function isEndpointRef(endpoint: string): boolean {
  return REF.test(endpoint);
}

/** The endpoint rule of `validateObscuraEndpoint` in the web subpath, and no fragment. Errors never repeat the URL. */
export function validateRemoteEndpoint(raw: string, allowRemote: boolean): URL {
  const url = URL.parse(raw);
  if (!url) throw refused("the endpoint must be an absolute URL");
  if (!["ws:", "wss:", "http:", "https:"].includes(url.protocol)) throw refused("the endpoint scheme must be ws(s) or http(s)");
  if (url.username || url.password) throw refused("the endpoint must not carry a user name or password; use remote.headers");
  if (url.hash) throw refused("the endpoint must not have a fragment");
  if (isLoopbackHostname(url.hostname)) return url;
  if (!allowRemote) throw refused("the endpoint is not a loopback address, which needs remote.allowRemote");
  if (url.protocol === "ws:" || url.protocol === "http:")
    throw refused("the endpoint is not a loopback address, which needs wss: or https:");
  return url;
}

/** Checks everything the config alone can tell, before a browser is contacted. Fails `config_invalid` naming the key. */
export function assertRemoteConfig(config: ToolsBrowserConfig): void {
  const { remote } = config;
  if (remote === undefined) return;
  const invalid = (path: string, problem: string) =>
    new PackageLoadError("config_invalid", `Package ${PACKAGE}: ${path}: ${problem}`, { package: PACKAGE, path });
  for (const key of LAUNCH_KEYS) {
    if (config[key] !== undefined)
      throw invalid(`/${key}`, "it is for a browser the package launches and cannot be set together with remote");
  }
  try {
    assertHeaderNames(Object.keys(remote.headers ?? {}));
  } catch (error) {
    throw invalid("/remote/headers", reasonOf(error));
  }
  if (isEndpointRef(remote.endpoint)) return;
  try {
    const url = validateRemoteEndpoint(remote.endpoint, remote.allowRemote === true);
    // `agent.inspect()` shows the config, and masks only what came from a ref.
    if (url.search)
      throw refused("the endpoint must not have a query string, which may hold a token; put the whole URL behind an env: or keyring: ref");
    assertDownloadsReachable(url, config.quarantine);
  } catch (error) {
    throw invalid("/remote/endpoint", reasonOf(error));
  }
}

/**
 * Connects once. Refs are resolved at each call, so a reconnect uses a rotated token. Every failure is an
 * `ERR_PRISM_BROWSER` "remote browser unavailable" with a fixed reason.
 */
export async function connectRemoteBrowser(
  chromium: RemoteChromium,
  config: ToolsBrowserConfig & { readonly remote: ToolsBrowserRemoteConfig },
  resolveRef: (ref: string) => Promise<string | undefined>,
): Promise<PlaywrightBrowser> {
  const { remote, quarantine } = config;
  const endpoint = await resolveEndpoint(remote, quarantine, resolveRef);
  const headers = await resolveHeaders(remote.headers, resolveRef);
  const timeoutMs = remote.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  try {
    const socket = endpoint.protocol.startsWith("ws") ? endpoint.href : await socketEndpoint(endpoint, headers, timeoutMs);
    return await chromium.connectOverCDP(socket, {
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      // Never 0, which means no timeout.
      timeout: Math.max(1, deadline - Date.now()),
    });
  } catch (error) {
    throw error instanceof BrowserError ? error : unavailable(failureReason(error, timeoutMs));
  }
}

function refused(problem: string): BrowserError {
  return new BrowserError("ERR_PRISM_BROWSER_INPUT", problem);
}

function unavailable(reason: string): BrowserError {
  return new BrowserError("ERR_PRISM_BROWSER", `remote browser unavailable: ${reason}`);
}

/** The text of this module's own errors; anything else is not repeated. */
function reasonOf(error: unknown): string {
  return error instanceof BrowserError ? error.message : "it is invalid";
}

/** A browser on another machine writes its downloads there, so the quarantine could never fill. */
function assertDownloadsReachable(url: URL, quarantine: string | undefined): void {
  if (quarantine === undefined || isLoopbackHostname(url.hostname)) return;
  throw refused("the endpoint is on another machine, whose downloads cannot be read here; remove quarantine");
}

function assertHeaderNames(names: readonly string[]): void {
  const seen = new Set<string>();
  for (const name of names) {
    const shown = JSON.stringify(name.slice(0, 64));
    if (!HEADER_NAME.test(name)) throw refused(`header ${shown} is not a valid header name`);
    if (HANDSHAKE_HEADER.test(name)) throw refused(`header ${shown} is set by the connection itself`);
    if (seen.has(name.toLowerCase())) throw refused(`header ${shown} is listed twice`);
    seen.add(name.toLowerCase());
  }
}

/** A resolver's own error may name more than the ref, so it is not repeated. */
async function resolveOrUndefined(ref: string, resolveRef: (ref: string) => Promise<string | undefined>): Promise<string | undefined> {
  try {
    return (await resolveRef(ref)) || undefined;
  } catch {
    return undefined;
  }
}

async function resolveEndpoint(
  { endpoint, allowRemote }: ToolsBrowserRemoteConfig,
  quarantine: string | undefined,
  resolveRef: (ref: string) => Promise<string | undefined>,
): Promise<URL> {
  const raw = isEndpointRef(endpoint) ? await resolveOrUndefined(endpoint, resolveRef) : endpoint;
  if (raw === undefined) throw unavailable("the ref of remote.endpoint did not resolve");
  try {
    const url = validateRemoteEndpoint(raw, allowRemote === true);
    assertDownloadsReachable(url, quarantine);
    return url;
  } catch (error) {
    throw unavailable(reasonOf(error));
  }
}

async function resolveHeaders(
  headers: ToolsBrowserRemoteConfig["headers"],
  resolveRef: (ref: string) => Promise<string | undefined>,
): Promise<Record<string, string>> {
  const resolved: Record<string, string> = {};
  for (const [name, { ref, prefix = "" }] of Object.entries(headers ?? {})) {
    const secret = await resolveOrUndefined(ref, resolveRef);
    if (secret === undefined) throw unavailable(`the ref of remote header ${name} did not resolve`);
    const value = `${prefix}${secret}`;
    if (!HEADER_VALUE.test(value)) throw unavailable(`the value of remote header ${name} has characters a header cannot hold`);
    resolved[name] = value;
  }
  return resolved;
}

/** Asks an `http(s):` endpoint for its browser socket, as Playwright does, and keeps it on the endpoint's own host. */
async function socketEndpoint(endpoint: URL, headers: Readonly<Record<string, string>>, timeoutMs: number): Promise<string> {
  const version = new URL(endpoint);
  version.pathname = `${version.pathname.replace(/\/$/u, "")}/json/version/`;
  return browserSocketUrl(endpoint, await getText(version, headers, timeoutMs));
}

/** The socket URL out of a `/json/version` answer, on the scheme, host and port of `endpoint`. Exported for tests. */
export function browserSocketUrl(endpoint: URL, version: string): string {
  const answer = parseJson(version);
  const raw = isRecord(answer) ? answer.webSocketDebuggerUrl : undefined;
  const named = typeof raw === "string" ? URL.parse(raw) : null;
  if (!named || (named.protocol !== "ws:" && named.protocol !== "wss:")) throw unavailable("the endpoint is not a DevTools server");
  const sameHost =
    named.host === endpoint.host ||
    (named.port === endpoint.port && isLoopbackHostname(named.hostname) && isLoopbackHostname(endpoint.hostname));
  if (!sameHost) throw unavailable("the endpoint names a browser socket on another host; set that ws(s) URL as the endpoint");
  // Chromium behind a TLS proxy says ws:, because it does not know about the TLS. Only the path and query are taken.
  const socket = new URL(endpoint);
  socket.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
  socket.pathname = named.pathname;
  socket.search = named.search;
  return socket.href;
}

/** `node:http`, because `fetch` would send a loopback request and its headers to the proxy in `HTTP_PROXY`. */
async function getText(url: URL, headers: Readonly<Record<string, string>>, timeoutMs: number): Promise<string> {
  const { get } = url.protocol === "https:" ? https : http;
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      get(url, { headers: { ...headers }, agent: false, signal }, resolve).on("error", reject);
    });
    const status = response.statusCode ?? 0;
    if (status !== 200) {
      response.destroy();
      throw unavailable(status >= 300 && status < 400 ? "the endpoint redirects, which is not followed" : `HTTP status ${status}`);
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += (chunk as Buffer).byteLength;
      if (bytes > MAX_VERSION_BYTES) throw unavailable("the endpoint is not a DevTools server");
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch (error) {
    if (signal.aborted) throw unavailable(`no answer within ${timeoutMs} ms`);
    throw error;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const NETWORK_CODE = /\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)\b/u;

/** One fixed reason. Of the error's own text only a status number or a known code is kept. */
function failureReason(error: unknown, timeoutMs: number): string {
  const text = error instanceof Error ? error.message : "";
  if (error instanceof Error && error.name === "TimeoutError") return `no answer within ${timeoutMs} ms`;
  const status = /WebSocket error: \S+ (\d{3})\b/u.exec(text)?.[1];
  if (status !== undefined) return `HTTP status ${status}`;
  // Bun has the code on the error, and Playwright only in the text.
  const code = NETWORK_CODE.exec(`${text} ${(error as { code?: unknown } | undefined)?.code ?? ""}`)?.[0];
  if (code !== undefined) return code;
  return /\bSSL\b|certificate/iu.test(text.replace(/\S+:\/\/\S+/gu, "")) ? "the TLS handshake failed" : "the connection failed";
}
