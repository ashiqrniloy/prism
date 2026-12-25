/**
 * The pages of a browser session (plan 264 Task 12): accepting main pages and popups under the page,
 * popup and listener limits, the per-page dialog/close/crash/websocket listeners, the page CDP
 * sessions, and closing a page that reached a denied destination.
 */

import { ignore } from "@arnilo/prism/util";
import type { BrowserSession, ManagedPage, PageCdpState } from "./actions/types.js";
import { type CdpMode, createPageCdpSession } from "./cdp.js";
import { BrowserError } from "./errors.js";
import type { ResolvedBrowserLimits } from "./limits.js";
import { browserUrlDenyReason } from "./network.js";
import { createObservationRing, installCdpObservation } from "./observe.js";
import { clipWithMarker } from "./text.js";
import type {
  BrowserDialogInfo,
  BrowserPageInfo,
  PlaywrightBrowser,
  PlaywrightDialog,
  PlaywrightPage,
  PlaywrightRequest,
  PlaywrightWebSocket,
} from "./types.js";

/** Listeners attached to every accepted page: dialog, close, crash, websocket. */
const PAGE_LISTENERS = 4;
export const UNROUTED_SOCKET_VIOLATION = "a WebSocket bypassed the browser policy route";

let pageSeq = 0;

function nextPageId(): string {
  pageSeq += 1;
  return `page_${pageSeq}`;
}

export interface PageRegistryOptions {
  readonly limits: ResolvedBrowserLimits;
  readonly cdpMode: CdpMode;
  /** The live browser; it changes after a relaunch. */
  readonly browser: () => PlaywrightBrowser;
}

export interface PageRegistry {
  /** Registers a page under the limits; a refused popup is closed quietly, a refused main page throws. */
  acceptPage(session: BrowserSession, page: PlaywrightPage, kind: "main" | "popup"): Promise<ManagedPage | undefined>;
  /** Opens a page for the manager itself; the context "page" listener skips it while newPage() is pending. */
  openOwnPage(session: BrowserSession): Promise<PlaywrightPage>;
  /** Refuses to attach `count` more listeners past `maxListeners`. */
  reserveListeners(session: BrowserSession, count: number): void;
  /** The named page, or the active one. It counts as used now. */
  resolvePage(session: BrowserSession, pageId?: string): ManagedPage;
  activePageUrl(session: BrowserSession): string | undefined;
  ensurePageCdp(session: BrowserSession, page: ManagedPage): Promise<PageCdpState>;
  /** Stops a page load after an abort (CDP Page.stopLoading, the browser's stop button). Best effort. */
  stopLoading(session: BrowserSession, page: ManagedPage): Promise<void>;
  /**
   * Final URL check: the page URL and every frame URL must pass the egress policy. A denied URL closes
   * the page (a fresh blank page replaces the last one) and fails the action; no page content returns.
   */
  assertPageWithinPolicy(session: BrowserSession, managed: ManagedPage): Promise<void>;
  /** Closes a page without its `beforeunload` prompt; the page used last before it becomes the active one. */
  closePage(session: BrowserSession, managed: ManagedPage): Promise<void>;
  /**
   * Redirect-hop fallback for browsers without a browser-level CDP session: detection, not prevention
   * (the hop's request is already sent). A hop to a denied URL, or past `maxRedirectsPerRequest`, closes
   * the page that issued it and marks the session so the running action fails.
   */
  detectDeniedHop(session: BrowserSession, request: PlaywrightRequest): Promise<void>;
}

export function createPageRegistry(options: PageRegistryOptions): PageRegistry {
  const { limits, cdpMode } = options;

  const registry: PageRegistry = {
    acceptPage,
    openOwnPage,
    reserveListeners,
    resolvePage,
    activePageUrl,
    ensurePageCdp,
    stopLoading,
    assertPageWithinPolicy,
    closePage,
    detectDeniedHop,
  };
  return registry;

  async function openOwnPage(session: BrowserSession): Promise<PlaywrightPage> {
    session.openingOwnPages += 1;
    try {
      return await session.context.newPage();
    } finally {
      session.openingOwnPages -= 1;
    }
  }

  /** Why a new page is refused, or undefined. maxPages counts open pages; maxListeners counts attached listeners. */
  function pageRefusal(session: BrowserSession, kind: "main" | "popup"): string | undefined {
    if (session.pages.size >= limits.maxPages) return `maxPages ${limits.maxPages} exceeded`;
    if (session.listenerCount + PAGE_LISTENERS > limits.maxListeners) return `maxListeners ${limits.maxListeners} exceeded`;
    if (kind === "popup" && session.popupCount >= limits.maxPopups) return `maxPopups ${limits.maxPopups} exceeded`;
    return undefined;
  }

  async function acceptPage(session: BrowserSession, page: PlaywrightPage, kind: "main" | "popup"): Promise<ManagedPage | undefined> {
    if (session.closed) {
      await closeQuietly(page);
      return undefined;
    }
    // One page gets one entry and one set of listeners (two listeners would double-count its sockets).
    const existing = [...session.pages.values()].find((entry) => entry.page === page);
    if (existing) return existing;
    const refusal = pageRefusal(session, kind);
    if (refusal !== undefined) {
      await closeQuietly(page);
      // A refused popup is closed quietly (it was not the model's call); a refused main page fails the call.
      if (kind === "popup") {
        invalidateSnapshot(session);
        return undefined;
      }
      throw new BrowserError("ERR_PRISM_BROWSER_LIMIT", refusal);
    }
    if (kind === "popup") session.popupCount += 1;

    const managed: ManagedPage = { pageId: nextPageId(), page, kind, closed: false, usedAt: 0 };
    session.pages.set(managed.pageId, managed);
    if (!session.activePageId) session.activePageId = managed.pageId;
    attachPageListeners(session, managed);
    invalidateSnapshot(session);
    return managed;
  }

  function attachPageListeners(session: BrowserSession, managed: ManagedPage): void {
    const page = managed.page;
    const onDialog = (dialog: PlaywrightDialog) => {
      session.dialogCount += 1;
      // A dialog opened while the session closes would block the page, and with it the read of its storage state.
      if (session.closed || session.dialogCount > limits.maxDialogs) {
        void dialog.dismiss().catch(ignore("dismissing an over-limit or late dialog may race the page closing"));
        return;
      }
      // The newest dialog is the one blocking the page; the timer always tracks it.
      session.pendingDialog = dialog;
      session.dialogPageId = managed.pageId;
      session.dialogNotice = describeDialog(dialog, session.secrets.scrub);
      clearTimeout(session.dialogTimer);
      session.dialogTimer = setTimeout(() => autoDismissDialog(session, dialog), limits.dialogTimeoutMs);
      session.dialogTimer.unref?.();
    };
    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      page.off?.("dialog", onDialog as never);
      page.off?.("close", onClose as never);
      page.off?.("crash", onCrash as never);
      page.off?.("websocket", onWebSocket as never);
      session.listenerCount = Math.max(0, session.listenerCount - PAGE_LISTENERS);
    };
    // A closed page leaves the registry and gives its listeners back, so maxPages is a concurrent cap.
    const onClose = () => {
      forgetPage(session, managed);
      detach();
    };
    const onCrash = () => {
      managed.closed = true;
      session.crashed = true;
      invalidateSnapshot(session);
    };
    const onWebSocket = (webSocket: PlaywrightWebSocket) => void detectUnroutedSocket(session, managed, webSocket);
    page.on("dialog", onDialog);
    page.on("close", onClose);
    page.on("crash", onCrash);
    page.on("websocket", onWebSocket);
    session.listenerCount += PAGE_LISTENERS;
    session.cleanup.push(detach);
  }

  function reserveListeners(session: BrowserSession, count: number): void {
    if (session.listenerCount + count > limits.maxListeners) {
      throw new BrowserError("ERR_PRISM_BROWSER_LIMIT", `maxListeners ${limits.maxListeners} exceeded`);
    }
  }

  function resolvePage(session: BrowserSession, pageId?: string): ManagedPage {
    const id = pageId ?? session.activePageId;
    if (!id) throw new BrowserError("ERR_PRISM_BROWSER_STATE", "No active page");
    const page = session.pages.get(id);
    if (!page || page.closed || page.page.isClosed()) {
      throw new BrowserError("ERR_PRISM_BROWSER_STATE", `Page ${id} is closed`);
    }
    page.usedAt = 1 + Math.max(...[...session.pages.values()].map((entry) => entry.usedAt));
    return page;
  }

  function activePageUrl(session: BrowserSession): string | undefined {
    const managed = session.activePageId === undefined ? undefined : session.pages.get(session.activePageId);
    if (!managed || managed.closed) return undefined;
    try {
      return managed.page.url() || undefined;
    } catch {
      return undefined;
    }
  }

  async function ensurePageCdp(session: BrowserSession, page: ManagedPage): Promise<PageCdpState> {
    if (cdpMode === "off") {
      throw new BrowserError("ERR_PRISM_BROWSER_CDP_UNAVAILABLE", "CDP tools are disabled (cdp mode 'off')");
    }
    const existing = session.cdpPages.get(page.pageId);
    if (existing) return existing;
    const cdpSession = await createPageCdpSession(options.browser(), session.context, page.page);
    const ring = createObservationRing({
      maxConsoleEntries: limits.maxConsoleEntries,
      maxNetworkRequests: limits.maxNetworkRequests,
    });
    const unsubscribe = installCdpObservation(cdpSession, ring, session.secrets.scrub);
    const state: PageCdpState = {
      session: cdpSession,
      ring,
      unsubscribe,
      domainsEnabled: false,
      blockedPatterns: undefined,
      throttled: false,
      emulated: false,
    };
    session.cdpPages.set(page.pageId, state);
    session.cleanup.push(() => {
      try {
        state.unsubscribe();
      } catch (error) {
        ignore("cdp unsubscribe at session cleanup is best effort")(error);
      }
      void cdpSession.detach?.().catch(ignore("the page cdp session may already be detached at cleanup"));
    });
    return state;
  }

  async function stopLoading(session: BrowserSession, page: ManagedPage): Promise<void> {
    if (cdpMode === "off" || session.closed || page.closed) return;
    try {
      const state = await ensurePageCdp(session, page);
      await state.session.send("Page.stopLoading");
    } catch {
      /* no CDP on this browser, or the page went away */
    }
  }

  async function assertPageWithinPolicy(session: BrowserSession, managed: ManagedPage): Promise<void> {
    const urls = [safeUrl(managed.page)];
    try {
      for (const frame of managed.page.frames?.() ?? []) urls.push(frame.url());
    } catch {
      /* page went away mid-check; the URL above is still checked */
    }
    for (const url of urls) {
      if (isLocalDocumentUrl(url)) continue;
      if (await browserUrlDenyReason(url, session.networkPolicy)) {
        await closeDeniedPage(session, managed);
        throw new BrowserError("ERR_PRISM_BROWSER_POLICY", "navigation reached a denied destination");
      }
    }
  }

  async function closeDeniedPage(session: BrowserSession, managed: ManagedPage): Promise<void> {
    forgetPage(session, managed);
    await managed.page.close().catch(ignore("the page may already be closed"));
    await ensureOpenPage(session);
  }

  async function closePage(session: BrowserSession, managed: ManagedPage): Promise<void> {
    await managed.page.close();
    forgetPage(session, managed);
    // The others can have closed themselves meanwhile.
    await ensureOpenPage(session);
  }

  async function ensureOpenPage(session: BrowserSession): Promise<void> {
    if (session.activePageId || session.closed) return;
    // Keep the context usable: a fresh blank page replaces the last one.
    try {
      await acceptPage(session, await openOwnPage(session), "main");
    } catch {
      /* the next action fails with "No active page" */
    }
  }

  async function detectDeniedHop(session: BrowserSession, request: PlaywrightRequest): Promise<void> {
    try {
      let previous = request.redirectedFrom?.() ?? null;
      if (!previous) return;
      let hops = 0;
      while (previous) {
        hops += 1;
        previous = previous.redirectedFrom?.() ?? null;
      }
      const reason =
        hops > limits.maxRedirectsPerRequest
          ? `maxRedirectsPerRequest ${limits.maxRedirectsPerRequest} exceeded`
          : await browserUrlDenyReason(request.url(), session.networkPolicy);
      if (!reason) return;
      if (session.closed) return;
      session.policyViolation = reason;
      invalidateSnapshot(session);
      let issuer: PlaywrightPage | undefined;
      try {
        issuer = request.frame?.()?.page?.();
      } catch {
        issuer = undefined; // service-worker or detached-frame request
      }
      const managed = [...session.pages.values()].find((p) => p.page === issuer);
      if (managed) await closeForPolicy(session, managed);
    } catch {
      session.policyViolation ??= "redirect check failed";
    }
  }

  /**
   * Worker-socket detector (plan 250 Task 4): `page.on("websocket")` fires for a socket the route admitted
   * (after `connectToServer()`) and for one opened in a dedicated worker, which `routeWebSocket` never
   * sees. A socket the route did not admit closes the page and fails the running action. Detection, not
   * prevention: the handshake is already sent. Under Chromium the worker-script shim refuses fetched
   * workers first, so this catches `blob:`/`data:` workers and browsers without the browser-level session.
   */
  async function detectUnroutedSocket(session: BrowserSession, managed: ManagedPage, webSocket: PlaywrightWebSocket): Promise<void> {
    try {
      const url = webSocket.url();
      const admitted = session.admittedSockets.get(url) ?? 0;
      if (admitted > 0) {
        if (admitted === 1) session.admittedSockets.delete(url);
        else session.admittedSockets.set(url, admitted - 1);
        return;
      }
    } catch {
      /* an unreadable socket is treated as unrouted */
    }
    if (session.closed || managed.closed) return;
    session.policyViolation = UNROUTED_SOCKET_VIOLATION;
    await closeForPolicy(session, managed);
  }

  /** closeDeniedPage from a listener (outside the queue); the queue waits on it before the next action. */
  function closeForPolicy(session: BrowserSession, managed: ManagedPage): Promise<void> {
    const closing: Promise<void> = closeDeniedPage(session, managed).finally(() => {
      if (session.policyClose === closing) session.policyClose = undefined;
    });
    session.policyClose = closing;
    return closing;
  }
}

/** Takes a closed page out of the session, with its dialog, its CDP state and the snapshot. */
function forgetPage(session: BrowserSession, managed: ManagedPage): void {
  managed.closed = true;
  session.pages.delete(managed.pageId);
  session.cdpPages.delete(managed.pageId);
  if (session.pendingDialog !== undefined && session.dialogPageId === managed.pageId) {
    session.pendingDialog = undefined;
    session.dialogNotice = undefined;
    clearTimeout(session.dialogTimer);
    session.dialogTimer = undefined;
  }
  if (session.activePageId === managed.pageId) session.activePageId = lastUsedPage(session)?.pageId;
  invalidateSnapshot(session);
}

/** The open page used last; of pages not used yet, the newest. */
function lastUsedPage(session: BrowserSession): ManagedPage | undefined {
  let last: ManagedPage | undefined;
  for (const page of session.pages.values()) {
    if (!page.closed && (last === undefined || page.usedAt >= last.usedAt)) last = page;
  }
  return last;
}

async function closeQuietly(page: PlaywrightPage): Promise<void> {
  try {
    await page.close();
  } catch (error) {
    ignore("closeQuietly: the page may already be closed")(error);
  }
}

function autoDismissDialog(session: BrowserSession, dialog: PlaywrightDialog): void {
  if (session.pendingDialog !== dialog) return;
  session.pendingDialog = undefined;
  session.dialogTimer = undefined;
  if (session.dialogNotice) session.dialogNotice = { ...session.dialogNotice, autoDismissed: true };
  invalidateSnapshot(session);
  void dialog.dismiss().catch(ignore("auto-dismiss may race the dialog closing on its own"));
}

export function listPages(session: BrowserSession): BrowserPageInfo[] {
  const out: BrowserPageInfo[] = [];
  for (const page of session.pages.values()) {
    if (page.closed) continue;
    out.push({
      pageId: page.pageId,
      url: safeUrl(page.page, session.secrets.scrub),
      title: "",
      active: page.pageId === session.activePageId,
      kind: page.kind,
    });
  }
  return out;
}

export function invalidateSnapshot(session: BrowserSession): void {
  session.snapshot = undefined;
}

/** The page's URL cut to 2,048 characters. A result passes the session's `scrub`, because a GET form puts its fields there. */
export function safeUrl(page: PlaywrightPage, scrub: (text: string) => string = (text) => text): string {
  try {
    return scrub(page.url()).slice(0, 2_048);
  } catch {
    return "";
  }
}

/** Documents that never leave the browser: blank, srcdoc, inline data/blob and Chromium's error page. */
export function isLocalDocumentUrl(url: string): boolean {
  return (
    url === "" ||
    url === "about:blank" ||
    url === "about:srcdoc" ||
    url.startsWith("data:") ||
    url.startsWith("blob:") ||
    url.startsWith("chrome-error:")
  );
}

const DIALOG_TYPES = new Set<BrowserDialogInfo["type"]>(["alert", "confirm", "prompt", "beforeunload"]);
const MAX_DIALOG_MESSAGE_BYTES = 512;

/** The dialog's type (a fixed word) and its message bounded to 512 bytes; the message is page text. */
function describeDialog(dialog: PlaywrightDialog, scrub: (text: string) => string): BrowserDialogInfo {
  let type: BrowserDialogInfo["type"] = "unknown";
  let message = "";
  try {
    const raw = dialog.type();
    if (DIALOG_TYPES.has(raw as BrowserDialogInfo["type"])) type = raw as BrowserDialogInfo["type"];
    message = String(dialog.message());
  } catch {
    /* a detached dialog still reports as open */
  }
  return { type, message: clipWithMarker(scrub(message), MAX_DIALOG_MESSAGE_BYTES) };
}
