/**
 * An HTTP `CONNECT` tunnel to an address the caller has already pinned and checked, with TLS to the target inside
 * it. The proxy is asked for the IP address, never the name, so it cannot resolve the name to something else.
 */
import { isIP, connect as netConnect, type Socket } from "node:net";
import { type ConnectionOptions, type TLSSocket, connect as tlsConnect } from "node:tls";
import { isDeniedByCidr, LOOPBACK_CIDRS, MediaContentError, type MediaHostAddress, normalizeHostname } from "../media-types.js";

/** A proxy that is ready to use: its address is resolved and checked, and its credential is resolved. */
export interface PinnedProxy {
  /** `http://host:port` or `https://host:port`. An `https:` proxy gets TLS on the hop to the proxy as well. */
  readonly url: URL;
  /** The proxy's own checked address, from `resolvePinnedProxy`. */
  readonly address: MediaHostAddress;
  /** The complete `Proxy-Authorization` value. It goes to the proxy only and never into an error. */
  readonly authorization?: string;
}

/** What a proxy may send before the blank line that ends its answer to `CONNECT`. */
const MAX_CONNECT_REPLY_BYTES = 16 * 1024;
const HEADER_END = "\r\n\r\n";

/** Opens the tunnel and completes TLS to `target` inside it. The socket belongs to the caller alone. */
export async function openConnectTunnel(
  target: URL,
  address: MediaHostAddress,
  proxy: PinnedProxy,
  signal: AbortSignal | null | undefined,
  errorPrefix: string,
): Promise<TLSSocket> {
  if (target.protocol !== "https:") throw new MediaContentError("proxy", `${errorPrefix} through a proxy must use https:`);
  // `CONNECT 127.0.0.1` would reach the proxy machine's own loopback, not this one's.
  if (isDeniedByCidr(address.address, LOOPBACK_CIDRS))
    throw new MediaContentError("ssrf_denied", `${errorPrefix} to a loopback address cannot go through a proxy`);
  const request = connectRequest(target, address, proxy);
  signal?.throwIfAborted();

  const raw = connectToProxy(proxy, errorPrefix);
  let hop: Socket = raw;
  try {
    if (proxy.url.protocol === "https:") hop = await startTls({ socket: raw, ...tlsNames(proxy.url) }, signal);
    await askForTunnel(hop, request, signal, errorPrefix);
  } catch (error) {
    hop.destroy();
    raw.destroy();
    throw proxyError(error, signal, errorPrefix);
  }
  // TLS errors of the target itself surface unchanged, as they do on a direct connection.
  return startTls({ socket: hop, ...tlsNames(target), ALPNProtocols: ["http/1.1"] }, signal);
}

function connectToProxy(proxy: PinnedProxy, errorPrefix: string): Socket {
  const port = Number(proxy.url.port || (proxy.url.protocol === "https:" ? 443 : 80));
  if (proxy.url.protocol !== "http:" && proxy.url.protocol !== "https:")
    throw new MediaContentError("proxy", `${errorPrefix} proxy must be an http: or https: URL`);
  const socket = netConnect({ host: proxy.address.address, port, family: proxy.address.family });
  ignoreLateErrors(socket);
  return socket;
}

/** Each step below has its own error listener; this one covers the time between steps, when an error would crash the process. */
function ignoreLateErrors(socket: Socket): void {
  socket.on("error", () => undefined);
}

function connectRequest(target: URL, address: MediaHostAddress, proxy: PinnedProxy): string {
  const port = target.port || "443";
  const authority = address.family === 6 ? `[${address.address}]:${port}` : `${address.address}:${port}`;
  const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${target.hostname}:${port}`];
  if (proxy.authorization !== undefined) {
    if (/[^\x20-\x7e]/.test(proxy.authorization))
      throw new MediaContentError("proxy", "Proxy authorization contains characters that a header cannot carry");
    lines.push(`Proxy-Authorization: ${proxy.authorization}`);
  }
  return `${lines.join("\r\n")}${HEADER_END}`;
}

/** SNI and the certificate check use the URL's host. An IP literal has no SNI, and the certificate is checked against the IP. */
function tlsNames(url: URL): { readonly host: string; readonly servername?: string } {
  const host = normalizeHostname(url.hostname);
  return isIP(host) ? { host } : { host, servername: host };
}

/** Sends `CONNECT` and resolves once the proxy has answered 2xx, with nothing after the blank line. */
function askForTunnel(socket: Socket, request: string, signal: AbortSignal | null | undefined, errorPrefix: string): Promise<void> {
  let received = Buffer.alloc(0);
  return socketStep<void>(socket, signal, (resolve, reject) => {
    const onClosed = () => reject(new MediaContentError("proxy", `${errorPrefix} proxy closed the connection before it answered CONNECT`));
    const onData = (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      try {
        if (!isTunnelOpen(received, errorPrefix)) return;
      } catch (error) {
        reject(error);
        return;
      }
      socket.pause();
      resolve();
    };
    socket.on("data", onData);
    socket.once("end", onClosed);
    socket.once("close", onClosed);
    socket.write(request);
    return () => {
      socket.off("data", onData);
      socket.off("end", onClosed);
      socket.off("close", onClosed);
    };
  });
}

/** False while the answer is incomplete; throws for anything but a clean 2xx. The error names the status only. */
function isTunnelOpen(received: Buffer, errorPrefix: string): boolean {
  const end = received.indexOf(HEADER_END);
  if ((end < 0 ? received.length : end) > MAX_CONNECT_REPLY_BYTES)
    throw new MediaContentError("proxy", `${errorPrefix} proxy answer to CONNECT is too large`);
  if (end < 0) return false;
  const statusLine = /^HTTP\/1\.[01] (\d{3})(?: |\r|$)/.exec(received.subarray(0, end).toString("latin1"));
  const status = Number(statusLine?.[1] ?? 0);
  if (status < 200 || status > 299)
    throw new MediaContentError("proxy", `${errorPrefix} proxy refused CONNECT (status ${status || "invalid"})`);
  if (received.length !== end + HEADER_END.length)
    throw new MediaContentError("proxy", `${errorPrefix} proxy sent data before the tunnel was in use`);
  return true;
}

function startTls(
  options: Omit<ConnectionOptions, "socket"> & { readonly socket: Socket },
  signal: AbortSignal | null | undefined,
): Promise<TLSSocket> {
  const secure = tlsConnect(options);
  ignoreLateErrors(secure);
  const step = socketStep<TLSSocket>(secure, signal, (resolve, reject) => {
    const onSecure = () => resolve(secure);
    const onClosed = () => reject(new Error("connection closed during the TLS handshake"));
    secure.once("secureConnect", onSecure);
    options.socket.once("error", reject);
    options.socket.once("close", onClosed);
    return () => {
      secure.off("secureConnect", onSecure);
      options.socket.off("error", reject);
      options.socket.off("close", onClosed);
    };
  });
  return step.catch((error: unknown) => {
    options.socket.destroy();
    throw error;
  });
}

/** One wait on a socket: it settles once, on the step's own events, a socket error or the signal, and destroys the socket on failure. */
function socketStep<T>(
  socket: Socket,
  signal: AbortSignal | null | undefined,
  start: (resolve: (value: T) => void, reject: (error: unknown) => void) => () => void,
): Promise<T> {
  let cleanup: () => void = () => undefined;
  const step = new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("error", reject);
    const stop = start(resolve, reject);
    cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      socket.off("error", reject);
      stop();
    };
    if (signal?.aborted) onAbort();
  });
  return step.then(
    (value) => {
      cleanup();
      return value;
    },
    (error: unknown) => {
      cleanup();
      socket.destroy();
      throw error;
    },
  );
}

/** Network failures on the way to the proxy get the `proxy` code. An abort keeps the caller's reason. */
function proxyError(error: unknown, signal: AbortSignal | null | undefined, errorPrefix: string): unknown {
  if (signal?.aborted || error instanceof MediaContentError) return error;
  const code = error instanceof Error && "code" in error ? ` (${String(error.code)})` : "";
  return new MediaContentError("proxy", `${errorPrefix} could not connect to the proxy${code}`, { cause: error });
}
