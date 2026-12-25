/**
 * Structural Playwright surfaces used by Prism browser tools.
 * Hosts supply a real Playwright Browser; tests supply fakes.
 * No Playwright import occurs at package load time.
 */

export type BrowserActionName =
  | "navigate"
  | "back"
  | "forward"
  | "click"
  | "type"
  | "fill"
  | "select"
  | "check"
  | "uncheck"
  | "press"
  | "hover"
  | "scroll"
  | "wait"
  | "dialog"
  | "select_page"
  | "close_page"
  | "upload"
  | "screenshot"
  | "download_release"
  | "block_urls"
  | "unblock_urls"
  | "throttle"
  | "emulate";

export type BrowserTarget =
  | { readonly ref: string }
  | { readonly role: string; readonly name?: string; readonly exact?: boolean }
  | { readonly label: string; readonly exact?: boolean }
  | { readonly testId: string }
  | { readonly text: string; readonly exact?: boolean }
  | { readonly css: string }
  | { readonly xpath: string };

export interface BrowserActRequest {
  readonly action: BrowserActionName;
  readonly target?: BrowserTarget;
  readonly snapshotId?: string;
  readonly pageId?: string;
  readonly url?: string;
  readonly text?: string;
  /** `fill` only, in place of `text`: the name of a secret the host configured. The value is never in the request. */
  readonly secret?: string;
  readonly values?: readonly string[];
  readonly paths?: readonly string[];
  readonly downloadId?: string;
  /** `press`: a Playwright key name, one character, or a chord such as `Shift+Tab`. Clipboard chords are refused. */
  readonly key?: string;
  readonly fullPage?: boolean;
  readonly clip?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  /** `screenshot`: the image format; the host's default, else `"png"`. */
  readonly format?: "png" | "jpeg";
  /** `screenshot` as JPEG: 1 to 100. */
  readonly quality?: number;
  /** `screenshot`: the most pixels the image is wide. Needs CDP. */
  readonly maxWidth?: number;
  readonly direction?: "up" | "down";
  readonly amount?: number;
  readonly timeoutMs?: number;
  readonly dialogResponse?: "accept" | "dismiss";
  readonly promptText?: string;
  /** CDP: URL patterns to block (block_urls) — bounded by maxBlockedUrlPatterns. */
  readonly patterns?: readonly string[];
  /** CDP: offline flag (throttle). */
  readonly offline?: boolean;
  /** CDP: network latency in ms (throttle), capped. */
  readonly latencyMs?: number;
  /** CDP: download throughput in kbps (throttle), capped. */
  readonly downloadKbps?: number;
  /** CDP: upload throughput in kbps (throttle), capped. */
  readonly uploadKbps?: number;
  /** CDP: reset current throttle/emulation (throttle/emulate). */
  readonly reset?: boolean;
  /** CDP: viewport width px (emulate), capped. */
  readonly width?: number;
  /** CDP: viewport height px (emulate), capped. */
  readonly height?: number;
  /** CDP: mobile viewport flag (emulate). */
  readonly mobile?: boolean;
  /** CDP: device scale factor (emulate), capped. */
  readonly deviceScaleFactor?: number;
  /** CDP: user-agent override (emulate); only applied when explicitly supplied. */
  readonly userAgent?: string;
}

/** The host's defaults for `browser_act screenshot`; a call's own fields win. */
export interface BrowserScreenshotOptions {
  /** Default `"png"`. */
  readonly format?: "png" | "jpeg";
  /** JPEG only, 1 to 100; default 80. */
  readonly quality?: number;
  /** The most pixels an image is wide; the browser renders wider pages smaller. Needs CDP. Default: no limit. */
  readonly maxWidth?: number;
}

export interface SnapshotRefInfo {
  readonly ref: string;
  readonly role?: string;
  readonly name?: string;
}

export interface BrowserSnapshotResult {
  /** A page dialog open now, or auto-dismissed since the last result. Its message is page text (untrusted). */
  readonly dialog?: BrowserDialogInfo;
  readonly snapshotId: string;
  readonly pageId: string;
  readonly url: string;
  readonly title: string;
  readonly ariaSnapshot: string;
  readonly refCount: number;
  readonly truncated: boolean;
  readonly truncatedBy?: "bytes" | "refs";
}

export interface BrowserPageInfo {
  readonly pageId: string;
  readonly url: string;
  readonly title: string;
  readonly active: boolean;
  readonly kind?: "main" | "popup";
}

export interface BrowserDownloadInfo {
  readonly downloadId: string;
  readonly suggestedName: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly mimeType?: string;
  readonly released: boolean;
  readonly url: string;
  /** A released download's file, relative to the quarantine root. */
  readonly path?: string;
}

/** A download quarantined since the previous `browser_act` result in the session. */
export interface BrowserDownloadNotice {
  readonly downloadId: string;
  /** The sanitised suggested file name (page-chosen text). */
  readonly name: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly mimeType?: string;
}

/** A download the quarantine refused or failed since the previous `browser_act` result. */
export interface BrowserDownloadFailure {
  /** The sanitised suggested file name (page-chosen text). */
  readonly name: string;
  /** The package's own reason (a limit, a stream failure); never file content. */
  readonly reason: string;
}

/** Minimal Locator surface used by Prism. */
export interface PlaywrightLocator {
  click(options?: { timeout?: number }): Promise<void>;
  fill(value: string, options?: { timeout?: number }): Promise<void>;
  type?(text: string, options?: { timeout?: number; delay?: number }): Promise<void>;
  pressSequentially?(text: string, options?: { timeout?: number; delay?: number }): Promise<void>;
  selectOption(
    values: string | readonly string[] | { label?: string; value?: string } | ReadonlyArray<{ label?: string; value?: string }>,
    options?: { timeout?: number },
  ): Promise<string[]>;
  check(options?: { timeout?: number }): Promise<void>;
  uncheck(options?: { timeout?: number }): Promise<void>;
  /** Needed for the action `press` with a target. */
  press?(key: string, options?: { timeout?: number }): Promise<void>;
  /** Needed for the action `hover`. */
  hover?(options?: { timeout?: number }): Promise<void>;
  scrollIntoViewIfNeeded?(options?: { timeout?: number }): Promise<void>;
  setInputFiles?(
    files:
      | string
      | readonly string[]
      | { name: string; mimeType: string; buffer: Buffer }
      | ReadonlyArray<{ name: string; mimeType: string; buffer: Buffer }>,
    options?: { timeout?: number },
  ): Promise<void>;
  count(): Promise<number>;
  first(): PlaywrightLocator;
  nth(index: number): PlaywrightLocator;
  /** Needed to fill a vault secret: the element itself, and through it the frame that owns it. */
  elementHandle?(options?: { timeout?: number }): Promise<PlaywrightElementHandle | null>;
}

/** A frame of a page; the main frame has no parent. */
export interface PlaywrightFrame {
  url(): string;
  parentFrame?(): PlaywrightFrame | null;
}

/** One element. Calls on it fail once its frame has navigated. */
export interface PlaywrightElementHandle {
  ownerFrame(): Promise<PlaywrightFrame | null>;
  waitForElementState(state: "visible" | "editable", options?: { timeout?: number }): Promise<void>;
  /** Runs `write`, sent as source text, in the document that owns the element. The first argument is that DOM element. */
  evaluate<A, R>(write: (element: never, arg: A) => R, arg: A): Promise<R>;
  dispose?(): Promise<void>;
}

export interface PlaywrightDialog {
  type(): string;
  message(): string;
  accept(promptText?: string): Promise<void>;
  dismiss(): Promise<void>;
}

export interface PlaywrightRequest {
  url(): string;
  resourceType?(): string;
  redirectedFrom?(): PlaywrightRequest | null;
  method?(): string;
  /** The issuing frame; throws for service-worker requests in real Playwright. */
  frame?(): { page?(): PlaywrightPage; parentFrame?(): unknown } | null;
  isNavigationRequest?(): boolean;
  /** Why the request failed; null while it has not. */
  failure?(): { readonly errorText: string } | null;
}

export interface PlaywrightResponse {
  status(): number;
  /** Header names are lower-case. */
  headers?(): Readonly<Record<string, string>>;
  request(): PlaywrightRequest;
}

/** Cookies, and the localStorage of each origin, as `BrowserContext.storageState()` returns them. */
export interface BrowserStorageState {
  readonly cookies?: readonly unknown[];
  readonly origins?: readonly unknown[];
}

export interface PlaywrightRoute {
  request(): PlaywrightRequest;
  continue(options?: { url?: string; headers?: Record<string, string> }): Promise<void>;
  abort(errorCode?: string): Promise<void>;
  fulfill?(options?: { status?: number; body?: string | Buffer; contentType?: string }): Promise<void>;
}

/** A WebSocket the page opened, seen at `BrowserContext.routeWebSocket` (playwright-core WebSocketRoute). */
export interface PlaywrightWebSocketRoute {
  url(): string;
  /** Closes the page's socket; the server is never contacted. */
  close(options?: { code?: number; reason?: string }): Promise<void>;
  /** Connects the page's socket to the real server, through the context's proxy. */
  connectToServer(): unknown;
}

/** A WebSocket a page or its dedicated worker opened (playwright-core WebSocket, from `page.on("websocket")`). */
export interface PlaywrightWebSocket {
  url(): string;
}

export interface PlaywrightDownload {
  url(): string;
  suggestedFilename(): string;
  createReadStream?(): Promise<NodeJS.ReadableStream | null>;
  saveAs?(path: string): Promise<void>;
  cancel?(): Promise<void>;
  failure?(): Promise<string | null>;
}

export interface PlaywrightPage {
  readonly url: () => string;
  title(): Promise<string>;
  goto(url: string, options?: { timeout?: number; waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit" }): Promise<unknown>;
  /** Null when there is no entry, and also when the page moved without a request. */
  goBack?(options?: { timeout?: number; waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit" }): Promise<unknown>;
  goForward?(options?: { timeout?: number; waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit" }): Promise<unknown>;
  ariaSnapshot(options?: { mode?: "ai" | "default"; depth?: number; boxes?: boolean; timeout?: number }): Promise<string>;
  screenshot?(options?: {
    type?: "png" | "jpeg";
    quality?: number;
    /** `"css"`: one image pixel per CSS pixel, whatever the device scale factor. */
    scale?: "css" | "device";
    fullPage?: boolean;
    clip?: { x: number; y: number; width: number; height: number };
    timeout?: number;
  }): Promise<Buffer>;
  locator(selector: string): PlaywrightLocator;
  getByRole(role: string, options?: { name?: string | RegExp; exact?: boolean }): PlaywrightLocator;
  getByLabel(text: string | RegExp, options?: { exact?: boolean }): PlaywrightLocator;
  getByTestId(testId: string | RegExp): PlaywrightLocator;
  getByText(text: string | RegExp, options?: { exact?: boolean }): PlaywrightLocator;
  waitForTimeout?(timeout: number): Promise<void>;
  /** Needed for the actions `back` and `forward`. */
  waitForFunction?(expression: string, arg?: unknown, options?: { timeout?: number; polling?: number }): Promise<unknown>;
  waitForURL?(url: string | RegExp, options?: { timeout?: number }): Promise<void>;
  waitForSelector?(selector: string, options?: { timeout?: number }): Promise<unknown>;
  close(): Promise<void>;
  isClosed(): boolean;
  on(event: "dialog", handler: (dialog: PlaywrightDialog) => void): void;
  on(event: "popup" | "close" | "crash" | "download", handler: (page?: PlaywrightPage | PlaywrightDownload) => void): void;
  /** Every WebSocket the page or its dedicated workers open (the worker-socket detector). */
  on(event: "websocket", handler: (webSocket: PlaywrightWebSocket) => void): void;
  off?(event: string, handler: (...args: never[]) => void): void;
  once?(event: string, handler: (...args: never[]) => void): void;
  keyboard?: {
    press(key: string): Promise<void>;
    /** Needed for a chord with a modifier: releases it when the chord fails. */
    up?(key: string): Promise<void>;
  };
  mouse?: {
    wheel(deltaX: number, deltaY: number): Promise<void>;
  };
  /** Every frame of the page, the main frame first (final URL check). */
  frames?(): ReadonlyArray<{ url(): string }>;
  evaluate?<T = unknown>(pageFunction: string | ((arg: unknown) => T | Promise<T>), arg?: unknown): Promise<T>;
}

export interface PlaywrightBrowserContext {
  newPage(): Promise<PlaywrightPage>;
  pages(): PlaywrightPage[];
  close(): Promise<void>;
  on(event: "page" | "download", handler: (pageOrDownload: PlaywrightPage | PlaywrightDownload) => void): void;
  /** Request observation: the redirect-hop fallback on browsers without a browser-level CDP session. */
  on(event: "request", handler: (request: PlaywrightRequest) => void): void;
  /** Navigation records for the audit trail. */
  on(event: "response", handler: (response: PlaywrightResponse) => void): void;
  on(event: "requestfailed", handler: (request: PlaywrightRequest) => void): void;
  off?(event: string, handler: (...args: never[]) => void): void;
  route?(url: string | RegExp, handler: (route: PlaywrightRoute) => unknown): Promise<void>;
  unroute?(url: string | RegExp, handler?: (route: PlaywrightRoute) => unknown): Promise<void>;
  /** WebSocket routing: required for network policy enforcement (a context without it fails closed). */
  routeWebSocket?(url: string | RegExp, handler: (webSocket: PlaywrightWebSocketRoute) => unknown): Promise<void>;
  /** Runs a script in every document before the document's own scripts. */
  addInitScript?(script: { readonly content: string }): Promise<unknown>;
  /** The context's cookies and localStorage. */
  storageState?(): Promise<BrowserStorageState>;
  setDefaultTimeout?(timeout: number): void;
  setDefaultNavigationTimeout?(timeout: number): void;
  /** CDP (Chromium only): Chrome DevTools Protocol session of a page, or of a frame that has its own process. */
  newCDPSession?(target: PlaywrightPage | PlaywrightFrame): Promise<PlaywrightCdpSession>;
}

export interface PlaywrightBrowser {
  newContext(options?: {
    serviceWorkers?: "allow" | "block";
    acceptDownloads?: boolean;
    javaScriptEnabled?: boolean;
    userAgent?: string;
    viewport?: { width: number; height: number } | null;
    /** Seeds the context. It never appears in a tool result. */
    storageState?: string | BrowserStorageState;
    proxy?: { server: string; bypass?: string; username?: string; password?: string };
    /** Playwright writes the file when the context closes. */
    recordHar?: { path: string; content?: "omit" | "embed" };
  }): Promise<PlaywrightBrowserContext>;
  isConnected?(): boolean;
  version?(): string;
  close?(): Promise<void>;
  /** Fires when the browser closes or crashes; the manager then marks its sessions crashed. */
  on?(event: "disconnected", listener: () => void): unknown;
  off?(event: "disconnected", listener: () => void): unknown;
  /** CDP (Chromium only): browser-level Chrome DevTools Protocol session. */
  newBrowserCDPSession?(): Promise<PlaywrightCdpSession>;
}

/**
 * Structural Chrome DevTools Protocol session surface (playwright-core CDPSession).
 * Hosts that want CDP tools must supply a Chromium-based Playwright Browser whose
 * contexts expose newCDPSession(page); fakes in tests supply the same surface.
 * No playwright import occurs at package load time.
 */
export interface PlaywrightCdpSession {
  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  on(event: string, handler: (params: Record<string, unknown>) => void): void;
  off?(event: string, handler: (params: Record<string, unknown>) => void): void;
  detach?(): Promise<void>;
}

/** CDP capability gating for browser tools. Default: "auto" (enabled on Chromium hosts). */
export interface BrowserCdpOptions {
  /** "auto": use CDP when the host browser exposes page CDP sessions (Chromium); "on": require it; "off": disable CDP tools. */
  readonly mode?: "auto" | "on" | "off";
}

/** A JS dialog (alert/confirm/prompt/beforeunload) a page raised. */
export interface BrowserDialogInfo {
  readonly type: "alert" | "confirm" | "prompt" | "beforeunload" | "unknown";
  /** The dialog text, bounded to 512 bytes. Page text: reported only inside untrusted results. */
  readonly message: string;
  /** The dialog was not answered within `dialogTimeoutMs` and was dismissed. */
  readonly autoDismissed?: true;
}

export interface BrowserOpenResult {
  /** A page dialog open now, or auto-dismissed since the last result. Its message is page text (untrusted). */
  readonly dialog?: BrowserDialogInfo;
  readonly sessionId: string;
  readonly pageId: string;
  readonly url: string;
  readonly title: string;
  readonly pages: readonly BrowserPageInfo[];
}

export interface BrowserActResult {
  /** A page dialog open now, or auto-dismissed since the last result. Its message is page text (untrusted). */
  readonly dialog?: BrowserDialogInfo;
  readonly action: BrowserActionName;
  readonly pageId: string;
  readonly url: string;
  readonly title: string;
  readonly dialogHandled?: boolean;
  /** `back` or `forward` found no entry to go to; the page is as it was. */
  readonly noHistoryEntry?: true;
  /** The page `close_page` closed; `pageId` is the page that is active now. */
  readonly closedPageId?: string;
  /** The name of the vault secret a `fill` typed; never its value. */
  readonly filledSecret?: string;
  readonly pages?: readonly BrowserPageInfo[];
  readonly download?: BrowserDownloadInfo;
  /** Downloads quarantined since the previous `browser_act` result in this session. */
  readonly downloads?: readonly BrowserDownloadNotice[];
  /** Quarantine failures since the previous `browser_act` result in this session. */
  readonly downloadErrors?: readonly BrowserDownloadFailure[];
  readonly uploads?: ReadonlyArray<{ path: string; bytes: number; sha256: string }>;
  readonly screenshotBytes?: number;
  /** Present for screenshot actions; bounded ImageContent (no storage/cookies). */
  readonly image?: import("@arnilo/prism").ImageContent;
}

export interface BrowserEvaluateRequest {
  readonly pageId?: string;
  /** JavaScript expression evaluated in the page context (bounded by maxActionInputBytes). */
  readonly expression: string;
  /** Await promise resolution before returning (Runtime.evaluate awaitPromise). */
  readonly awaitPromise?: boolean;
  /** Per-action timeout, clamped to actionTimeoutMs. */
  readonly timeoutMs?: number;
}

export interface BrowserEvaluateResult {
  /** A page dialog open now, or auto-dismissed since the last result. Its message is page text (untrusted). */
  readonly dialog?: BrowserDialogInfo;
  readonly pageId: string;
  readonly url: string;
  /** JSON-serializable evaluated value (bounded by maxEvaluateResultBytes). */
  readonly value?: unknown;
  /** Bounded exception description when evaluation threw (page or serialization error). */
  readonly exception?: string;
  /** Result was truncated to the evaluate-result byte cap. */
  readonly truncated?: boolean;
}

/** Bounded console observation entry (Runtime.consoleAPICalled / exceptionThrown). */
export interface CdpConsoleEntry {
  readonly seq: number;
  readonly type: "log" | "error" | "warning" | "info" | "debug" | "exception" | "assert" | "other";
  /** Bounded argument previews; never raw object graphs. */
  readonly args: readonly string[];
  readonly text?: string;
}

/** Bounded network observation entry (Network.requestWillBeSent / responseReceived / loadingFailed). */
export interface CdpNetworkEntry {
  readonly seq: number;
  readonly phase: "request" | "response" | "failed";
  readonly requestId: string;
  readonly url: string;
  readonly method?: string;
  readonly status?: number;
  readonly errorText?: string;
}

export interface BrowserObserveResult {
  /** A page dialog open now, or auto-dismissed since the last result. Its message is page text (untrusted). */
  readonly dialog?: BrowserDialogInfo;
  readonly pageId: string;
  readonly url: string;
  /** Entries since the previous observe call for this page (drain semantics). */
  readonly console: readonly CdpConsoleEntry[];
  readonly network: readonly CdpNetworkEntry[];
  readonly truncated: boolean;
}
