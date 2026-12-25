/**
 * Chrome DevTools Protocol session layer (0.1.4, plan 016 Task 4).
 * Rides playwright-core's existing CDP transport (context.newCDPSession(page)) —
 * zero new dependencies, host-installed Chromium only; Prism never
 * downloads a browser. Domain allowlist: Runtime, Network, Emulation, and Page for
 * screenshots and the navigation history.
 * No cookies/tracing/IndexedDB/worker-attach domains in 0.1.4.
 */
import { Buffer } from "node:buffer";
import { ignore } from "@arnilo/prism/util";
import { BrowserError, foreignErrorText } from "./errors.js";
import type { RedirectHopInput } from "./network.js";
import type { BrowserCdpOptions, PlaywrightBrowser, PlaywrightBrowserContext, PlaywrightCdpSession, PlaywrightPage } from "./types.js";

export type CdpMode = "auto" | "on" | "off";

export function resolveCdpMode(options?: BrowserCdpOptions): CdpMode {
  return options?.mode ?? "auto";
}

/**
 * Chromium-only capability signal. Playwright exposes page-level CDP sessions
 * only for Chromium; belt-and-braces: version() strings prefixed firefox-/webkit-
 * are treated as non-CDP even if a host layered newCDPSession on them.
 */
export function cdpAvailable(browser: PlaywrightBrowser, context: PlaywrightBrowserContext): boolean {
  if (typeof context.newCDPSession !== "function") return false;
  const version = browser.version?.() ?? "";
  if (/^(firefox|webkit)-/u.test(version)) return false;
  return true;
}

/** Create a page-level CDP session or throw ERR_PRISM_BROWSER_CDP_UNAVAILABLE. */
export async function createPageCdpSession(
  browser: PlaywrightBrowser,
  context: PlaywrightBrowserContext,
  page: PlaywrightPage,
): Promise<PlaywrightCdpSession> {
  if (!cdpAvailable(browser, context)) {
    throw new BrowserError(
      "ERR_PRISM_BROWSER_CDP_UNAVAILABLE",
      "CDP requires a Chromium-based host browser whose contexts expose newCDPSession(page)",
    );
  }
  try {
    const session = await context.newCDPSession!(page);
    if (!session || typeof session.send !== "function") {
      throw new BrowserError("ERR_PRISM_BROWSER_CDP_UNAVAILABLE", "Host newCDPSession did not return a usable CDP session");
    }
    return session;
  } catch (error) {
    if (error instanceof BrowserError) throw error;
    throw new BrowserError("ERR_PRISM_BROWSER_CDP_UNAVAILABLE", "CDP session creation failed", foreignErrorText(error));
  }
}

/**
 * Opens the manager's browser-level CDP session for the redirect-hop check, or returns undefined when
 * the browser has none (Firefox/WebKit, or a host browser without `newBrowserCDPSession`). The check is a
 * security check, not a CDP tool: it does not depend on the `cdp` tool mode. A browser-level session
 * covers every context of the browser, out-of-process iframes and workers included (plan 250 Task 1 (b)).
 */
export async function createBrowserHopSession(browser: PlaywrightBrowser): Promise<PlaywrightCdpSession | undefined> {
  if (typeof browser.newBrowserCDPSession !== "function") return undefined;
  if (/^(firefox|webkit)-/u.test(browser.version?.() ?? "")) return undefined;
  try {
    const session = await browser.newBrowserCDPSession();
    return session && typeof session.send === "function" && typeof session.on === "function" ? session : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Pauses every response at the response stage on the browser-level session and asks `decide` whether a
 * paused response may continue. "fail" answers `Fetch.failRequest(BlockedByClient)`, so a refused hop's
 * next request is never sent. A worker script that may continue is fulfilled with
 * `WORKER_WEBSOCKET_SHIM` first (plan 250 Task 4). The paused handler never throws. Returns the uninstaller.
 */
export async function installFetchHopGuard(
  session: PlaywrightCdpSession,
  decide: (input: RedirectHopInput) => Promise<"continue" | "fail">,
): Promise<() => void> {
  const onPaused = (params: Record<string, unknown>) => {
    void handlePaused(session, params, decide);
  };
  session.on("Fetch.requestPaused", onPaused);
  try {
    await session.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Response" }] });
  } catch (error) {
    session.off?.("Fetch.requestPaused", onPaused);
    throw cdpSendError(error);
  }
  return () => {
    session.off?.("Fetch.requestPaused", onPaused);
    void session.send("Fetch.disable").catch(ignore("fetch interception teardown: the cdp session may already be detached"));
  };
}

async function handlePaused(
  session: PlaywrightCdpSession,
  params: Record<string, unknown>,
  decide: (input: RedirectHopInput) => Promise<"continue" | "fail">,
): Promise<void> {
  const requestId = typeof params.requestId === "string" ? params.requestId : undefined;
  if (!requestId) return;
  try {
    const status = typeof params.responseStatusCode === "number" ? params.responseStatusCode : undefined;
    const request = (params.request ?? {}) as { url?: unknown };
    const verdict = await decide({
      chainId: typeof params.networkId === "string" && params.networkId ? params.networkId : requestId,
      requestUrl: typeof request.url === "string" ? request.url : "",
      status,
      location: headerValue(params.responseHeaders, "location"),
    });
    if (verdict === "fail") {
      await session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
    } else if (isWorkerScriptCandidate(params, status)) {
      await fulfillWithWorkerShim(session, requestId, params, status!);
    } else if (status === undefined) {
      // A response-stage pause with no status is a network error; let it fail as it would have.
      await session.send("Fetch.continueRequest", { requestId });
    } else {
      await session.send("Fetch.continueResponse", { requestId });
    }
  } catch {
    try {
      await session.send("Fetch.failRequest", { requestId, errorReason: "Failed" });
    } catch {
      /* the request is gone (page closed); nothing to release */
    }
  }
}

/**
 * Prepended to every worker script (dedicated, module and shared workers, and their static imports):
 * `routeWebSocket` never sees a socket a worker opens (plan 250 Task 1 (c)), so workers get no WebSocket,
 * and no WebTransport either, which no route sees at all.
 * One line, so the script's own line numbers are unchanged.
 */
export const WORKER_WEBSOCKET_SHIM =
  '(()=>{const b=function WebSocket(){throw new DOMException("WebSocket is blocked in workers by browser policy","SecurityError")};' +
  'for(const n of["WebSocket","WebSocketStream","WebTransport"])try{Object.defineProperty(self,n,{value:b,writable:false,configurable:false})}catch{}})();';

/** Largest worker script the shim rewrites; a larger candidate is refused (it is read whole over CDP). */
const MAX_SHIMMED_SCRIPT_BYTES = 32 * 1024 * 1024;

/** JavaScript MIME type essences (WHATWG MIME Sniffing). */
const JAVASCRIPT_MIME =
  /^(?:(?:text|application)\/(?:x-)?(?:javascript|ecmascript)|text\/javascript1\.[0-5]|text\/(?:jscript|livescript))$/u;

/**
 * Chromium tags worker scripts (and the static imports of module workers) `Other`; page scripts are
 * `Script`. `<link rel=preload as=fetch>` is `Other` too, so only a 2xx with a JavaScript MIME type is
 * rewritten: a JSON or text preload stays intact. Shared and module workers must be served as
 * JavaScript, so they are always covered; a classic dedicated worker served under another type runs
 * unshimmed and is left to the manager's detector (plan 250 Task 4).
 */
function isWorkerScriptCandidate(params: Record<string, unknown>, status: number | undefined): boolean {
  if (params.resourceType !== "Other" || status === undefined || status < 200 || status > 299) return false;
  const essence = (headerValue(params.responseHeaders, "content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  return JAVASCRIPT_MIME.test(essence);
}

async function fulfillWithWorkerShim(
  session: PlaywrightCdpSession,
  requestId: string,
  params: Record<string, unknown>,
  status: number,
): Promise<void> {
  const declared = Number(headerValue(params.responseHeaders, "content-length"));
  if (Number.isFinite(declared) && declared > MAX_SHIMMED_SCRIPT_BYTES) {
    await session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
    return;
  }
  const response = await session.send<{ body?: unknown; base64Encoded?: unknown }>("Fetch.getResponseBody", { requestId });
  if (typeof response?.body !== "string") throw new Error("worker script body unavailable");
  const raw = Buffer.from(response.body, response.base64Encoded === true ? "base64" : "utf8");
  if (raw.length > MAX_SHIMMED_SCRIPT_BYTES) {
    await session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
    return;
  }
  const headers = Array.isArray(params.responseHeaders)
    ? params.responseHeaders.filter(
        (entry) => !(entry && typeof entry.name === "string" && /^(content-length|content-encoding)$/iu.test(entry.name)),
      )
    : [];
  const phrase = typeof params.responseStatusText === "string" && params.responseStatusText ? params.responseStatusText : undefined;
  await session.send("Fetch.fulfillRequest", {
    requestId,
    responseCode: status,
    responseHeaders: headers,
    body: withWorkerShim(raw).toString("base64"),
    ...(phrase ? { responsePhrase: phrase } : {}),
  });
}

/** Puts the shim first, after a byte-order mark if there is one, in the BOM's encoding. */
export function withWorkerShim(raw: Uint8Array): Buffer {
  const bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return Buffer.concat([bytes.subarray(0, 3), Buffer.from(WORKER_WEBSOCKET_SHIM, "utf8"), bytes.subarray(3)]);
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return Buffer.concat([bytes.subarray(0, 2), Buffer.from(WORKER_WEBSOCKET_SHIM, "utf16le"), bytes.subarray(2)]);
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return Buffer.concat([bytes.subarray(0, 2), Buffer.from(WORKER_WEBSOCKET_SHIM, "utf16le").swap16(), bytes.subarray(2)]);
  }
  return Buffer.concat([Buffer.from(WORKER_WEBSOCKET_SHIM, "utf8"), bytes]);
}

function headerValue(headers: unknown, name: string): string | undefined {
  if (!Array.isArray(headers)) return undefined;
  for (const entry of headers) {
    if (entry && typeof entry === "object" && typeof entry.name === "string" && entry.name.toLowerCase() === name) {
      return typeof entry.value === "string" ? entry.value : undefined;
    }
  }
  return undefined;
}

/** Bounded JSON-serializable value carried by a CDP RemoteObject. */
export interface CdpRemoteObject {
  readonly type?: string;
  readonly subtype?: string;
  readonly value?: unknown;
  readonly description?: string;
}

export interface CdpExceptionDetails {
  readonly text?: string;
  readonly url?: string;
  readonly lineNumber?: number;
  readonly columnNumber?: number;
  readonly exception?: CdpRemoteObject;
}

export interface CdpRuntimeEvaluateResponse {
  readonly result?: CdpRemoteObject;
  readonly exceptionDetails?: CdpExceptionDetails;
}

export async function cdpRuntimeEvaluate(
  session: PlaywrightCdpSession,
  params: {
    expression: string;
    awaitPromise?: boolean;
    returnByValue?: boolean;
    userGesture?: boolean;
    timeout?: number;
  },
): Promise<CdpRuntimeEvaluateResponse> {
  try {
    return await session.send<CdpRuntimeEvaluateResponse>("Runtime.evaluate", {
      expression: params.expression,
      awaitPromise: params.awaitPromise === true,
      returnByValue: params.returnByValue === true,
      userGesture: params.userGesture === true,
      ...(params.timeout !== undefined ? { timeout: params.timeout } : {}),
    });
  } catch (error) {
    throw cdpSendError(error);
  }
}

export async function cdpRuntimeEnable(session: PlaywrightCdpSession): Promise<void> {
  try {
    await session.send("Runtime.enable");
  } catch (error) {
    throw cdpSendError(error);
  }
}

export async function cdpNetworkEnable(session: PlaywrightCdpSession): Promise<void> {
  try {
    await session.send("Network.enable");
  } catch (error) {
    throw cdpSendError(error);
  }
}

export async function cdpNetworkSetBlockedUrls(session: PlaywrightCdpSession, urls: readonly string[]): Promise<void> {
  try {
    await session.send("Network.setBlockedURLs", { urls: [...urls] });
  } catch (error) {
    throw cdpSendError(error);
  }
}

export async function cdpNetworkEmulateConditions(
  session: PlaywrightCdpSession,
  params: { offline: boolean; latencyMs: number; downloadThroughputBps: number; uploadThroughputBps: number },
): Promise<void> {
  try {
    await session.send("Network.emulateNetworkConditions", {
      offline: params.offline,
      latency: params.latencyMs,
      downloadThroughput: params.downloadThroughputBps,
      uploadThroughput: params.uploadThroughputBps,
    });
  } catch (error) {
    throw cdpSendError(error);
  }
}

export async function cdpEmulationSetDeviceMetrics(
  session: PlaywrightCdpSession,
  params: { width: number; height: number; mobile: boolean; deviceScaleFactor: number },
): Promise<void> {
  try {
    await session.send("Emulation.setDeviceMetricsOverride", {
      width: params.width,
      height: params.height,
      mobile: params.mobile,
      deviceScaleFactor: params.deviceScaleFactor,
    });
  } catch (error) {
    throw cdpSendError(error);
  }
}

export async function cdpEmulationSetUserAgent(session: PlaywrightCdpSession, userAgent: string): Promise<void> {
  try {
    await session.send("Emulation.setUserAgentOverride", { userAgent });
  } catch (error) {
    throw cdpSendError(error);
  }
}

export async function cdpEmulationClearDeviceMetrics(session: PlaywrightCdpSession): Promise<void> {
  try {
    await session.send("Emulation.clearDeviceMetricsOverride");
  } catch (error) {
    throw cdpSendError(error);
  }
}

function cdpSendError(error: unknown): BrowserError {
  if (error instanceof BrowserError) return error;
  return new BrowserError("ERR_PRISM_BROWSER_CDP", "CDP send failed", foreignErrorText(error));
}
