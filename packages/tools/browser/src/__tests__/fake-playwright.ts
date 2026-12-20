/**
 * Network-free fake Playwright surfaces for default browser package tests.
 */
import { Readable } from "node:stream";
import type {
  PlaywrightBrowser,
  PlaywrightBrowserContext,
  PlaywrightCdpSession,
  PlaywrightDialog,
  PlaywrightDownload,
  PlaywrightLocator,
  PlaywrightPage,
  PlaywrightRequest,
  PlaywrightRoute,
  PlaywrightWebSocketRoute,
} from "../types.js";

type Handler = (...args: never[]) => void;

class Emitter {
  private readonly map = new Map<string, Set<Handler>>();
  on(event: string, handler: Handler): void {
    let set = this.map.get(event);
    if (!set) {
      set = new Set();
      this.map.set(event, set);
    }
    set.add(handler);
  }
  off(event: string, handler: Handler): void {
    this.map.get(event)?.delete(handler);
  }
  emit(event: string, ...args: never[]): void {
    for (const handler of [...(this.map.get(event) ?? [])]) handler(...args);
  }
}

export interface FakeElement {
  readonly ref: string;
  readonly role: string;
  readonly name: string;
  value?: string;
  checked?: boolean;
  options?: string[];
  files?: string[];
  /** In-memory payloads the last `setInputFiles` sent (empty when it sent paths). */
  payloads?: Array<{ name: string; mimeType: string; buffer: Buffer }>;
}

export class FakeLocator implements PlaywrightLocator {
  constructor(
    private readonly page: FakePage,
    private readonly resolve: () => FakeElement[],
  ) {}
  async count(): Promise<number> {
    await this.page.countHook?.();
    return this.resolve().length;
  }
  first(): PlaywrightLocator {
    return new FakeLocator(this.page, () => {
      const all = this.resolve();
      return all.length ? [all[0]!] : [];
    });
  }
  nth(index: number): PlaywrightLocator {
    return new FakeLocator(this.page, () => {
      const el = this.resolve()[index];
      return el ? [el] : [];
    });
  }
  async click(): Promise<void> {
    const el = unique(this.resolve(), "click");
    this.page.record(`click:${el.ref}`);
    this.page.bumpGeneration();
  }
  async fill(value: string): Promise<void> {
    const el = unique(this.resolve(), "fill");
    el.value = value;
    this.page.record(`fill:${el.ref}:${value}`);
    this.page.bumpGeneration();
  }
  async type(text: string): Promise<void> {
    return this.fill((unique(this.resolve(), "type").value ?? "") + text);
  }
  async pressSequentially(text: string): Promise<void> {
    return this.type(text);
  }
  async selectOption(values: string | readonly string[]): Promise<string[]> {
    const el = unique(this.resolve(), "select");
    const list = Array.isArray(values) ? [...values] : [values];
    el.value = String(list[0] ?? "");
    this.page.record(`select:${el.ref}:${el.value}`);
    this.page.bumpGeneration();
    return list.map(String);
  }
  async check(): Promise<void> {
    const el = unique(this.resolve(), "check");
    el.checked = true;
    this.page.record(`check:${el.ref}`);
    this.page.bumpGeneration();
  }
  async uncheck(): Promise<void> {
    const el = unique(this.resolve(), "uncheck");
    el.checked = false;
    this.page.record(`uncheck:${el.ref}`);
    this.page.bumpGeneration();
  }
  async scrollIntoViewIfNeeded(): Promise<void> {
    const el = unique(this.resolve(), "scroll");
    this.page.record(`scroll:${el.ref}`);
  }
  async setInputFiles(
    files:
      | string
      | readonly string[]
      | { name: string; mimeType: string; buffer: Buffer }
      | ReadonlyArray<{ name: string; mimeType: string; buffer: Buffer }>,
  ): Promise<void> {
    const el = unique(this.resolve(), "upload");
    const list: ReadonlyArray<string | { name: string; mimeType: string; buffer: Buffer }> = Array.isArray(files)
      ? files
      : [files as string | { name: string; mimeType: string; buffer: Buffer }];
    // Copy each buffer, as Playwright serializes the payload when it is sent.
    el.payloads = list.filter((f) => typeof f !== "string").map((f) => ({ ...f, buffer: Buffer.from(f.buffer) }));
    el.files = list.map((f) => (typeof f === "string" ? `path:${f}` : `payload:${f.name}`));
    this.page.record(`upload:${el.ref}:${el.files.join(",")}`);
    this.page.bumpGeneration();
  }
}

/** Minimal 1x1 PNG. */
export const ONE_PX_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

export class FakePage {
  private readonly emitter = new Emitter();
  private closedFlag = false;
  private currentUrl = "about:blank";
  private currentTitle = "";
  private generation = 1;
  readonly actions: string[] = [];
  /** When set, goto lands here instead of the requested URL (a server-side redirect). */
  redirectTo: string | undefined;
  /** Runs inside goto before it settles (emit request events, close the page). */
  gotoHook: ((url: string) => Promise<void> | void) | undefined;
  /** Runs before every `locator.count()`; a never-settling promise models a page that blocks it. */
  countHook: (() => Promise<void> | void) | undefined;
  screenshotBuffer: Buffer = ONE_PX_PNG;
  elements: FakeElement[] = [
    { ref: "e1", role: "banner", name: "" },
    { ref: "e2", role: "link", name: "Home" },
    { ref: "e3", role: "textbox", name: "Search", value: "" },
    { ref: "e4", role: "button", name: "Go" },
    { ref: "e5", role: "checkbox", name: "Subscribe", checked: false },
    { ref: "e6", role: "combobox", name: "Color", value: "red", options: ["red", "blue"] },
    { ref: "e7", role: "button", name: "Upload", value: "" },
  ];
  readonly mouse = {
    wheel: async (deltaX: number, deltaY: number) => {
      this.record(`wheel:${deltaX},${deltaY}`);
    },
  };

  url(): string {
    return this.currentUrl;
  }
  async title(): Promise<string> {
    return this.currentTitle;
  }
  async goto(url: string): Promise<unknown> {
    await this.gotoHook?.(url);
    if (this.closedFlag) throw new Error("page.goto: Target page, context or browser has been closed");
    this.currentUrl = this.redirectTo ?? url;
    this.currentTitle = `Title for ${url}`;
    this.bumpGeneration();
    this.record(`goto:${url}`);
    return null;
  }
  async ariaSnapshot(options?: { mode?: "ai" | "default"; depth?: number }): Promise<string> {
    if (options?.mode !== "ai") {
      return "- generic: page";
    }
    const depth = options.depth ?? 30;
    const lines = [`- generic [active] [ref=e0]:`];
    let count = 0;
    for (const el of this.elements) {
      if (count >= depth) break;
      const name = el.name ? ` "${el.name}"` : "";
      lines.push(`  - ${el.role}${name} [ref=${el.ref}]`);
      count += 1;
    }
    return lines.join("\n");
  }
  async screenshot(): Promise<Buffer> {
    this.record("screenshot");
    return this.screenshotBuffer;
  }
  locator(selector: string): PlaywrightLocator {
    if (selector.startsWith("aria-ref=")) {
      const ref = selector.slice("aria-ref=".length);
      return new FakeLocator(this, () => this.elements.filter((el) => el.ref === ref));
    }
    if (selector.startsWith("xpath=")) {
      const xpath = selector.slice("xpath=".length);
      const refMatch = /@ref=['"](e\d+)['"]/u.exec(xpath);
      if (refMatch) {
        const ref = refMatch[1]!;
        return new FakeLocator(this, () => this.elements.filter((el) => el.ref === ref));
      }
      throw new Error(`Unsupported xpath in fake: ${xpath}`);
    }
    if (selector.startsWith("#")) {
      const ref = selector.slice(1);
      return new FakeLocator(this, () => this.elements.filter((el) => el.ref === ref));
    }
    if (selector.startsWith(".")) {
      const name = selector.slice(1);
      return new FakeLocator(this, () => this.elements.filter((el) => el.name === name));
    }
    throw new Error(`Unsupported selector in fake: ${selector}`);
  }
  getByRole(role: string, options?: { name?: string | RegExp; exact?: boolean }): PlaywrightLocator {
    return new FakeLocator(this, () =>
      this.elements.filter((el) => {
        if (el.role !== role) return false;
        if (options?.name === undefined) return true;
        const name = String(options.name);
        return options.exact ? el.name === name : el.name.includes(name);
      }),
    );
  }
  getByLabel(text: string | RegExp): PlaywrightLocator {
    const needle = String(text);
    return new FakeLocator(this, () => this.elements.filter((el) => el.name.includes(needle)));
  }
  getByTestId(testId: string | RegExp): PlaywrightLocator {
    const needle = String(testId);
    return new FakeLocator(this, () => this.elements.filter((el) => el.ref === needle));
  }
  getByText(text: string | RegExp): PlaywrightLocator {
    const needle = String(text);
    return new FakeLocator(this, () => this.elements.filter((el) => el.name.includes(needle)));
  }
  async waitForTimeout(timeout: number): Promise<void> {
    await new Promise((r) => setTimeout(r, Math.min(timeout, 5)));
  }
  async waitForURL(url: string | RegExp): Promise<void> {
    const match = typeof url === "string" ? this.currentUrl === url : url.test(this.currentUrl);
    if (!match) throw new Error(`waitForURL mismatch: ${this.currentUrl}`);
  }
  async close(): Promise<void> {
    if (this.closedFlag) return;
    this.closedFlag = true;
    this.emitter.emit("close");
  }
  isClosed(): boolean {
    return this.closedFlag;
  }
  on(event: string, handler: Handler): void {
    this.emitter.on(event, handler);
  }
  off(event: string, handler: Handler): void {
    this.emitter.off(event, handler);
  }
  record(action: string): void {
    this.actions.push(action);
  }
  bumpGeneration(): void {
    this.generation += 1;
    void this.generation;
  }
  async emitDialog(dialog: FakeDialog): Promise<void> {
    this.emitter.emit("dialog", dialog as never);
  }
  /** Emit a Playwright `websocket` event (a routed socket that connected, or a worker's socket). */
  emitWebSocket(url: string): void {
    this.emitter.emit("websocket", { url: () => url } as never);
  }
}

export class FakeDialog implements PlaywrightDialog {
  accepted = false;
  dismissed = false;
  prompt?: string;
  constructor(
    private readonly kind: string,
    private readonly text: string,
  ) {}
  type(): string {
    return this.kind;
  }
  message(): string {
    return this.text;
  }
  async accept(promptText?: string): Promise<void> {
    this.accepted = true;
    this.prompt = promptText;
  }
  async dismiss(): Promise<void> {
    this.dismissed = true;
  }
}

export class FakeDownload implements PlaywrightDownload {
  cancelled = false;
  constructor(
    private readonly href: string,
    private readonly filename: string,
    private readonly body: Buffer,
  ) {}
  url(): string {
    return this.href;
  }
  suggestedFilename(): string {
    return this.filename;
  }
  async createReadStream(): Promise<NodeJS.ReadableStream> {
    return Readable.from([this.body]);
  }
  async cancel(): Promise<void> {
    this.cancelled = true;
  }
}

type RouteHandler = (route: PlaywrightRoute) => unknown;

export class FakeCdpSession implements PlaywrightCdpSession {
  readonly sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
  detached = false;
  /** Scripted responses per method; the next send of that method shifts one off. */
  private readonly responses = new Map<string, Array<Record<string, unknown>>>();
  private readonly emitter = new Emitter();

  script(method: string, response: Record<string, unknown>): void {
    const list = this.responses.get(method) ?? [];
    list.push(response);
    this.responses.set(method, list);
  }

  /** Methods whose sends never settle (a promise the page never resolves). */
  readonly hang = new Set<string>();

  async send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    this.sent.push({ method, params });
    if (this.hang.has(method)) return new Promise<T>(() => undefined);
    if (method === "Runtime.evaluate" && params && typeof params.expression === "string" && !this.responses.has("Runtime.evaluate")) {
      // Default: evaluate the expression's own JSON text when no scripted response exists.
      let value: unknown;
      try {
        value = JSON.parse(params.expression);
      } catch {
        value = params.expression;
      }
      return { result: { type: typeof value, value } } as T;
    }
    const list = this.responses.get(method);
    if (list && list.length > 0) return list.shift() as T;
    return {} as T;
  }

  on(event: string, handler: (params: Record<string, unknown>) => void): void {
    this.emitter.on(event, handler as Handler);
  }

  off(event: string, handler: (params: Record<string, unknown>) => void): void {
    this.emitter.off(event, handler as Handler);
  }

  async detach(): Promise<void> {
    this.detached = true;
  }

  emit(event: string, params: Record<string, unknown>): void {
    this.emitter.emit(event, params as never);
  }
}

export class FakeContext {
  private readonly emitter = new Emitter();
  private readonly pageList: FakePage[] = [];
  private readonly routes: Array<{ pattern: string; handler: RouteHandler }> = [];
  private readonly webSocketRoutes: Array<(webSocket: PlaywrightWebSocketRoute) => unknown> = [];
  /** Set to false to model a host context without `routeWebSocket`. */
  hasRouteWebSocket = true;
  closed = false;
  defaultTimeout = 0;
  defaultNavigationTimeout = 0;
  readonly createdWith: Record<string, unknown>;
  readonly abortedUrls: string[] = [];
  readonly continuedUrls: string[] = [];
  readonly cdpSessions = new Map<FakePage, FakeCdpSession>();

  constructor(createdWith: Record<string, unknown> = {}) {
    this.createdWith = createdWith;
  }

  async newPage(): Promise<PlaywrightPage> {
    const page = new FakePage();
    this.pageList.push(page);
    return page as unknown as PlaywrightPage;
  }
  async newCDPSession(page: PlaywrightPage): Promise<PlaywrightCdpSession> {
    const session = new FakeCdpSession();
    this.cdpSessions.set(page as unknown as FakePage, session);
    return session;
  }
  pages(): PlaywrightPage[] {
    return this.pageList as unknown as PlaywrightPage[];
  }
  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(this.pageList.map((p) => p.close()));
  }
  on(event: string, handler: Handler): void {
    this.emitter.on(event, handler);
  }
  off(event: string, handler: Handler): void {
    this.emitter.off(event, handler);
  }
  setDefaultTimeout(timeout: number): void {
    this.defaultTimeout = timeout;
  }
  setDefaultNavigationTimeout(timeout: number): void {
    this.defaultNavigationTimeout = timeout;
  }
  async route(url: string, handler: RouteHandler): Promise<void> {
    this.routes.push({ pattern: url, handler });
  }
  get routeWebSocket(): ((url: string | RegExp, handler: (webSocket: PlaywrightWebSocketRoute) => unknown) => Promise<void>) | undefined {
    if (!this.hasRouteWebSocket) return undefined;
    return async (_url, handler) => {
      this.webSocketRoutes.push(handler);
    };
  }
  /** Simulate a page WebSocket through the installed WebSocket route. */
  async simulateWebSocket(
    url: string,
  ): Promise<{ readonly outcome: "connected" | "closed" | "unsettled"; readonly code?: number; readonly reason?: string }> {
    let settled: { outcome: "connected" | "closed"; code?: number; reason?: string } | undefined;
    const webSocket: PlaywrightWebSocketRoute = {
      url: () => url,
      close: async (options) => {
        settled = { outcome: "closed", code: options?.code, reason: options?.reason };
      },
      connectToServer: () => {
        settled = { outcome: "connected" };
        return webSocket;
      },
    };
    for (const handler of this.webSocketRoutes) {
      await handler(webSocket);
      if (settled) return settled;
    }
    return settled ?? { outcome: "unsettled" };
  }
  async unroute(url: string, handler?: RouteHandler): Promise<void> {
    for (let i = this.routes.length - 1; i >= 0; i -= 1) {
      const entry = this.routes[i]!;
      if (entry.pattern === url && (!handler || entry.handler === handler)) {
        this.routes.splice(i, 1);
      }
    }
  }
  async openPopup(): Promise<FakePage> {
    const page = new FakePage();
    this.pageList.push(page);
    this.emitter.emit("page", page as never);
    return page;
  }
  /** Emit a Playwright `request` event (the redirect-hop fallback listens for these). */
  emitRequest(request: PlaywrightRequest): void {
    this.emitter.emit("request", request as never);
  }
  async emitDownload(download: FakeDownload): Promise<void> {
    this.emitter.emit("download", download as never);
  }
  /** Simulate a network request through installed routes. */
  async simulateRequest(url: string, resourceType = "document"): Promise<"continued" | "aborted"> {
    const request: PlaywrightRequest = {
      url: () => url,
      resourceType: () => resourceType,
      redirectedFrom: () => null,
    };
    let settled: "continued" | "aborted" | undefined;
    const route: PlaywrightRoute = {
      request: () => request,
      continue: async () => {
        settled = "continued";
        this.continuedUrls.push(url);
      },
      abort: async () => {
        settled = "aborted";
        this.abortedUrls.push(url);
      },
    };
    for (const entry of this.routes) {
      await entry.handler(route);
      if (settled) return settled;
    }
    return settled ?? "continued";
  }
}

export class FakeBrowser implements PlaywrightBrowser {
  private readonly emitter = new Emitter();
  readonly contexts: FakeContext[] = [];
  connected = true;
  closeCount = 0;
  readonly cdpSessions: FakeCdpSession[] = [];
  async newContext(options?: Record<string, unknown>): Promise<PlaywrightBrowserContext> {
    const ctx = new FakeContext({ ...(options ?? {}) });
    this.contexts.push(ctx);
    return ctx as unknown as PlaywrightBrowserContext;
  }
  isConnected(): boolean {
    return this.connected;
  }
  version(): string {
    return "1.61.0-fake";
  }
  async close(): Promise<void> {
    this.closeCount += 1;
    if (!this.connected) return;
    this.connected = false;
    this.emitter.emit("disconnected");
  }
  on(event: "disconnected", listener: () => void): void {
    this.emitter.on(event, listener);
  }
  off(event: "disconnected", listener: () => void): void {
    this.emitter.off(event, listener);
  }
  /** Models a browser process crash: the connection drops and "disconnected" fires. */
  crash(): void {
    if (!this.connected) return;
    this.connected = false;
    this.emitter.emit("disconnected");
  }
  async newBrowserCDPSession(): Promise<PlaywrightCdpSession> {
    const session = new FakeCdpSession();
    this.cdpSessions.push(session);
    return session;
  }
}

function unique(elements: FakeElement[], op: string): FakeElement {
  if (elements.length === 0) throw new Error(`No element for ${op}`);
  if (elements.length > 1) throw new Error(`Ambiguous ${op}: ${elements.length}`);
  return elements[0]!;
}
