/**
 * The sessions of a browser manager (plan 264 Task 12): one context per session, created single-flight
 * and cancelled by an overlapping close (Task 1), the per-run budgets, the idle reaper, the live browser
 * and its relaunch after a disconnect (Task 4), the browser-level redirect-hop guard (plan 250 Task 3),
 * the context's routing and download listeners, and disposal bounded by `closeGraceMs`.
 */
import type { BrowserOwner, BrowserSession } from "./actions/types.js";
import { createBrowserHopSession, installFetchHopGuard } from "./cdp.js";
import {
  type BrowserDownloadOptions,
  cleanupDownloads,
  createDownloadBudget,
  quarantineDownload,
  sanitizeDownloadName,
} from "./downloads.js";
import { BrowserError, foreignErrorText } from "./errors.js";
import type { ResolvedBrowserLimits } from "./limits.js";
import {
  type BrowserNetworkPolicy,
  checkRedirectHop,
  createNetworkBudget,
  createRedirectHopLedger,
  installNetworkRouting,
} from "./network.js";
import { invalidateSnapshot, type PageRegistry } from "./page-registry.js";
import { createScreenshotBudget } from "./screenshot.js";
import type { PlaywrightBrowser, PlaywrightBrowserContext, PlaywrightDownload, PlaywrightPage, PlaywrightRequest } from "./types.js";
import { createUploadBudget } from "./uploads.js";

export interface SessionRegistryOptions {
  readonly browser: PlaywrightBrowser;
  readonly relaunch?: () => Promise<PlaywrightBrowser>;
  readonly downloads?: BrowserDownloadOptions;
  readonly limits: ResolvedBrowserLimits;
  readonly networkPolicy: BrowserNetworkPolicy;
  readonly pages: PageRegistry;
}

export interface SessionRegistry {
  /** The live browser; it changes after a relaunch. */
  browser(): PlaywrightBrowser;
  /** Throws ERR_PRISM_BROWSER_CLOSED after close(). */
  assertOpen(): void;
  /** Throws ERR_PRISM_BROWSER_CLOSED for a closed or crashed session. */
  assertUsable(session: BrowserSession): void;
  /** The owner's usable session, or a new one (single-flight per session id). */
  ensure(owner: BrowserOwner): Promise<BrowserSession>;
  /** The owner's open context, with its per-run budgets reset when the call comes from a new run. */
  existing(owner: BrowserOwner): BrowserSession;
  /**
   * Starts a new run's budgets on the session's context. Mutates the budget objects in place: the
   * network route captured `networkBudget` at context creation. Quarantined downloads (files on disk)
   * and their aggregate bytes stay with the session until it closes.
   */
  beginRun(session: BrowserSession, runId: string): void;
  get(sessionId: string): BrowserSession | undefined;
  has(sessionId: string): boolean;
  closeSession(sessionId: string): Promise<void>;
  close(): Promise<void>;
}

/** A session creation in flight; `cancelled` is set by a close that overlaps it. */
interface PendingCreation {
  promise: Promise<BrowserSession>;
  cancelled: boolean;
}

/** Quarantine failures kept for the next result; a page that spams refused downloads cannot grow the list. */
const MAX_REPORTED_DOWNLOAD_FAILURES = 32;

const noop = (): void => undefined;

export function createSessionRegistry(options: SessionRegistryOptions): SessionRegistry {
  const { limits, networkPolicy, pages } = options;
  const sessions = new Map<string, BrowserSession>();
  // The live browser. After a "disconnected" event every session is marked crashed and the next open()
  // relaunches through options.relaunch (single-flight); sessions that lost their browser are tracked
  // so their errors say what happened.
  let browser: PlaywrightBrowser = options.browser;
  let browserLost = false;
  let relaunching: Promise<PlaywrightBrowser> | undefined;
  let unwatchBrowser: (() => void) | undefined;
  const lostWithBrowser = new WeakSet<BrowserSession>();
  // In-flight creations. close()/closeSession() mark an entry cancelled; createSession re-checks the
  // mark after each await and disposes the context it made instead of registering it.
  const creating = new Map<string, PendingCreation>();
  let closed = false;
  // Redirect-hop check (plan 250 Task 3): one browser-level CDP session per manager, opened before the
  // first context. undefined = not tried yet; resolves to true when the CDP guard is live, false when the
  // browser has no browser-level session and every context uses the observation fallback instead.
  const hopLedger = createRedirectHopLedger();
  let hopGuard: Promise<boolean> | undefined;
  let hopGuardDispose: (() => void) | undefined;
  // Idle-session reaper (idleSessionTtlMs > 0, default 30 minutes): one unref'd interval for the
  // manager's lifetime. A session with nothing queued and no activity for the TTL is disposed exactly
  // like closeSession(), so later calls fail closed with ERR_PRISM_BROWSER_STATE. The
  // sweep runs at half the TTL, so a stale session is released within 1.0-1.5 x TTL.
  let sweeping = false;
  const reaper =
    limits.idleSessionTtlMs > 0
      ? setInterval(() => void sweepIdleSessions(), Math.max(1, Math.floor(limits.idleSessionTtlMs / 2)))
      : undefined;
  reaper?.unref();
  watchBrowser(browser);

  return {
    browser: () => browser,
    assertOpen,
    assertUsable,
    ensure: ensureSession,
    existing,
    beginRun,
    get: (sessionId) => sessions.get(sessionId),
    has: (sessionId) => !closed && sessions.has(sessionId),

    async closeSession(id) {
      const pending = creating.get(id);
      if (pending) {
        pending.cancelled = true;
        creating.delete(id);
      }
      const session = sessions.get(id);
      if (session) sessions.delete(id);
      await Promise.all([session ? disposeSession(session) : undefined, pending ? withinGrace(pending.promise) : undefined]);
    },

    async close() {
      closed = true;
      if (reaper) clearInterval(reaper);
      const open = [...sessions.values()];
      sessions.clear();
      const pending = [...creating.values()];
      creating.clear();
      for (const entry of pending) entry.cancelled = true;
      await Promise.all([...open.map((session) => disposeSession(session)), ...pending.map((entry) => withinGrace(entry.promise))]);
      if (hopGuard) await hopGuard.catch(() => false);
      hopGuardDispose?.();
      hopGuardDispose = undefined;
      unwatchBrowser?.();
      unwatchBrowser = undefined;
    },
  };

  /** Closes sessions idle for `idleSessionTtlMs` with nothing queued. Never rejects. */
  async function sweepIdleSessions(): Promise<void> {
    if (sweeping || closed) return;
    sweeping = true;
    try {
      const cutoff = Date.now() - limits.idleSessionTtlMs;
      for (const session of [...sessions.values()]) {
        if (session.closed || session.queued > 0 || session.lastUsedAt > cutoff) continue;
        sessions.delete(session.sessionId);
        await disposeSession(session).catch(() => undefined);
      }
    } finally {
      sweeping = false;
    }
  }

  function assertOpen(): void {
    if (closed) throw new BrowserError("ERR_PRISM_BROWSER_CLOSED", "Browser manager is closed");
  }

  function assertUsable(session: BrowserSession): void {
    if (session.closed) {
      throw new BrowserError("ERR_PRISM_BROWSER_CLOSED", `Browser context for session ${session.sessionId} is closed`);
    }
    if (session.crashed) {
      throw new BrowserError(
        "ERR_PRISM_BROWSER_CLOSED",
        lostWithBrowser.has(session)
          ? "the browser crashed; call browser_open"
          : `a page of the browser context for session ${session.sessionId} crashed; call browser_open`,
      );
    }
  }

  function existing(owner: BrowserOwner): BrowserSession {
    const session = sessions.get(owner.sessionId);
    if (!session) {
      throw new BrowserError("ERR_PRISM_BROWSER_STATE", `No browser context for session ${owner.sessionId}; call browser_open`);
    }
    beginRun(session, owner.runId);
    return session;
  }

  function beginRun(session: BrowserSession, runId: string): void {
    if (session.runId === runId) return;
    session.runId = runId;
    session.runStartedAt = Date.now();
    session.actionCount = 0;
    session.popupCount = 0;
    session.dialogCount = 0;
    session.networkBudget.requestCount = 0;
    session.networkBudget.webSocketCount = 0;
    session.screenshotBudget.count = 0;
    session.uploadBudget.count = 0;
    session.uploadBudget.aggregateBytes = 0;
    session.downloadBudget.count = 0;
  }

  async function ensureSession(owner: BrowserOwner): Promise<BrowserSession> {
    const sessionId = owner.sessionId;
    const current = sessions.get(sessionId);
    if (current && !current.closed && !current.crashed) return current;
    const pending = creating.get(sessionId);
    if (pending) return pending.promise;
    if (current) {
      // A crashed context is replaced: its pages are gone. Disposal runs on (bounded by closeGraceMs).
      sessions.delete(sessionId);
      void disposeSession(current).catch(noop);
    }
    const entry: PendingCreation = { promise: Promise.resolve(undefined as never), cancelled: false };
    entry.promise = createSession(owner, entry).finally(() => {
      if (creating.get(sessionId) === entry) creating.delete(sessionId);
    });
    creating.set(sessionId, entry);
    return entry.promise;
  }

  /** Throws when a close() or closeSession() overlapped this creation. */
  function assertCreationLive(entry: PendingCreation, sessionId: string): void {
    if (closed) throw new BrowserError("ERR_PRISM_BROWSER_CLOSED", "Browser manager is closed");
    if (entry.cancelled) {
      throw new BrowserError("ERR_PRISM_BROWSER_CLOSED", `Browser context for session ${sessionId} was closed while opening`);
    }
  }

  /** Waits for `promise` to settle or for closeGraceMs, whichever is first; the timer never holds the process. */
  async function withinGrace(promise: Promise<unknown>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, limits.closeGraceMs);
      (timer as { unref?: () => unknown }).unref?.();
    });
    try {
      await Promise.race([promise.then(noop, noop), grace]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Listens for the browser's "disconnected" event; a later browser replaces the listener. */
  function watchBrowser(target: PlaywrightBrowser): void {
    unwatchBrowser?.();
    unwatchBrowser = undefined;
    if (typeof target.on !== "function") return;
    const onDisconnected = () => {
      if (closed || target !== browser) return;
      markBrowserLost();
    };
    target.on("disconnected", onDisconnected);
    unwatchBrowser = () => target.off?.("disconnected", onDisconnected);
  }

  /** The browser went away: every session is crashed, and the browser-level hop guard died with it. */
  function markBrowserLost(): void {
    browserLost = true;
    for (const session of sessions.values()) {
      if (session.closed) continue;
      session.crashed = true;
      lostWithBrowser.add(session);
      invalidateSnapshot(session);
    }
    hopGuardDispose?.();
    hopGuardDispose = undefined;
    hopGuard = undefined;
  }

  /** The browser to create a context on: the current one, or a relaunched one after a disconnect. */
  async function liveBrowser(): Promise<PlaywrightBrowser> {
    if (!browserLost && browser.isConnected?.() === false) markBrowserLost();
    if (!browserLost) return browser;
    if (!options.relaunch) {
      throw new BrowserError("ERR_PRISM_BROWSER_CLOSED", "the browser disconnected and this manager has no relaunch callback");
    }
    const relaunch = options.relaunch;
    relaunching ??= (async () => {
      try {
        let next: PlaywrightBrowser;
        try {
          next = await relaunch();
        } catch (error) {
          throw new BrowserError("ERR_PRISM_BROWSER", "the browser crashed and relaunching it failed", foreignErrorText(error));
        }
        if (closed) {
          await Promise.resolve(next.close?.()).catch(noop);
          throw new BrowserError("ERR_PRISM_BROWSER_CLOSED", "Browser manager is closed");
        }
        browser = next;
        browserLost = false;
        watchBrowser(next);
        return next;
      } finally {
        relaunching = undefined;
      }
    })();
    return relaunching;
  }

  /** Opens the browser-level hop guard once per manager. Resolves false when the browser has no CDP. */
  function ensureHopGuard(): Promise<boolean> {
    hopGuard ??= (async () => {
      const cdp = await createBrowserHopSession(browser);
      if (!cdp) return false;
      const uninstall = await installFetchHopGuard(cdp, (input) =>
        checkRedirectHop(input, { policy: networkPolicy, limits, ledger: hopLedger }),
      );
      hopGuardDispose = () => {
        uninstall();
        void cdp.detach?.().catch(() => undefined);
      };
      return true;
    })();
    return hopGuard;
  }

  async function createSession(owner: BrowserOwner, entry: PendingCreation): Promise<BrowserSession> {
    const current = sessions.get(owner.sessionId);
    if (current && !current.closed && !current.crashed) return current;
    const live = await liveBrowser();
    assertCreationLive(entry, owner.sessionId);
    // A failed Fetch.enable rejects here and no context is created (fail closed); the next open retries.
    const cdpHopGuard = await ensureHopGuard().catch((error: unknown) => {
      hopGuard = undefined;
      throw error;
    });
    assertCreationLive(entry, owner.sessionId);
    const acceptDownloads = Boolean(options.downloads);
    let context: PlaywrightBrowserContext;
    try {
      context = await live.newContext({
        serviceWorkers: "block",
        acceptDownloads,
        ...(networkPolicy.containedProxyAttestation ? { proxy: { server: networkPolicy.containedProxyAttestation.proxyEndpoint } } : {}),
      });
    } catch (error) {
      throw new BrowserError("ERR_PRISM_BROWSER", "Failed to create BrowserContext", foreignErrorText(error));
    }
    context.setDefaultTimeout?.(limits.actionTimeoutMs);
    context.setDefaultNavigationTimeout?.(limits.navigationTimeoutMs);
    const session = newSession(owner, context);

    // Every failure from here on, and a close that overlapped the open, disposes the new context.
    try {
      assertCreationLive(entry, owner.sessionId);
      await attachSession(session, cdpHopGuard);
      assertCreationLive(entry, owner.sessionId);
    } catch (error) {
      await disposeSession(session);
      throw error;
    }
    sessions.set(owner.sessionId, session);
    return session;
  }

  /** Installs routing and context listeners, then opens the main page. */
  async function attachSession(session: BrowserSession, cdpHopGuard: boolean): Promise<void> {
    const context = session.context;
    // Always install routing for defense-in-depth scheme/private denial.
    pages.reserveListeners(session, 1);
    const uninstall = await installNetworkRouting({
      context,
      policy: networkPolicy,
      limits,
      budget: session.networkBudget,
      onWebSocketConnect: (url) => session.admittedSockets.set(url, (session.admittedSockets.get(url) ?? 0) + 1),
    });
    session.cleanup.push(uninstall);
    session.listenerCount += 1;

    if (!cdpHopGuard) {
      pages.reserveListeners(session, 1);
      const onRequest = (request: PlaywrightRequest) => void pages.detectDeniedHop(session, request);
      context.on("request", onRequest);
      session.cleanup.push(() => context.off?.("request", onRequest as never));
      session.listenerCount += 1;
    }

    const onPage = (pageOrDownload: PlaywrightPage | PlaywrightDownload) => {
      if (!pageOrDownload || typeof (pageOrDownload as PlaywrightPage).goto !== "function") return;
      // The event also fires for the manager's own newPage(), before it resolves: that page is accepted as main.
      if (session.openingOwnPages > 0) return;
      void pages.acceptPage(session, pageOrDownload as PlaywrightPage, "popup");
    };
    pages.reserveListeners(session, 1);
    context.on("page", onPage);
    session.cleanup.push(() => context.off?.("page", onPage as never));
    session.listenerCount += 1;

    if (options.downloads) attachDownloads(session, options.downloads);

    await pages.acceptPage(session, await pages.openOwnPage(session), "main");
  }

  /** Quarantines each download; the next browser_act result reports it, or its failure. */
  function attachDownloads(session: BrowserSession, downloads: BrowserDownloadOptions): void {
    const context = session.context;
    pages.reserveListeners(session, 1);
    const onDownload = (download: PlaywrightDownload) => {
      void (async () => {
        try {
          const meta = await quarantineDownload(download, downloads, limits, session.downloadBudget);
          // A download that finished after the session closed must not outlive it on disk.
          if (session.closed) {
            await cleanupDownloads(session.downloadBudget).catch(() => undefined);
            return;
          }
          session.lastDownloadId = meta.downloadId;
          session.downloadNotices.push({
            downloadId: meta.downloadId,
            name: meta.suggestedName,
            bytes: meta.bytes,
            sha256: meta.sha256,
            ...(meta.mimeType !== undefined ? { mimeType: meta.mimeType } : {}),
          });
        } catch (error) {
          // Reported in the next browser_act result; never thrown into the action queue.
          if (session.closed || session.downloadFailures.length >= MAX_REPORTED_DOWNLOAD_FAILURES) return;
          session.downloadFailures.push({ name: suggestedNameOf(download), reason: downloadFailureReason(error) });
        }
      })();
    };
    context.on("download", onDownload as (pageOrDownload: PlaywrightPage | PlaywrightDownload) => void);
    session.cleanup.push(() => context.off?.("download", onDownload as never));
    session.listenerCount += 1;
  }

  async function disposeSession(session: BrowserSession): Promise<void> {
    if (session.closed) return;
    session.closed = true;
    clearTimeout(session.dialogTimer);
    session.dialogTimer = undefined;
    invalidateSnapshot(session);
    await cleanupDownloads(session.downloadBudget).catch(() => undefined);
    for (const dispose of session.cleanup.splice(0)) {
      try {
        dispose();
      } catch {
        /* ignore */
      }
    }
    session.cdpPages.clear();
    // A close still pending after the grace keeps running in the background, its rejection handled.
    let closePromise: Promise<void>;
    try {
      closePromise = Promise.resolve(session.context.close());
    } catch {
      return;
    }
    await withinGrace(closePromise);
  }
}

function newSession(owner: BrowserOwner, context: PlaywrightBrowserContext): BrowserSession {
  const now = Date.now();
  return {
    sessionId: owner.sessionId,
    runId: owner.runId,
    context,
    createdAt: now,
    runStartedAt: now,
    pages: new Map(),
    activePageId: undefined,
    actionCount: 0,
    popupCount: 0,
    dialogCount: 0,
    listenerCount: 0,
    snapshot: undefined,
    pendingDialog: undefined,
    dialogNotice: undefined,
    dialogTimer: undefined,
    hostWaits: 0,
    hostWaitMs: 0,
    closed: false,
    crashed: false,
    queue: Promise.resolve(),
    queued: 0,
    lastUsedAt: Date.now(),
    cleanup: [],
    networkBudget: createNetworkBudget(),
    uploadBudget: createUploadBudget(),
    downloadBudget: createDownloadBudget(),
    screenshotBudget: createScreenshotBudget(),
    lastDownloadId: undefined,
    downloadNotices: [],
    downloadFailures: [],
    cdpPages: new Map(),
    policyViolation: undefined,
    admittedSockets: new Map(),
    openingOwnPages: 0,
    policyClose: undefined,
  };
}

function suggestedNameOf(download: PlaywrightDownload): string {
  try {
    return sanitizeDownloadName(download.suggestedFilename?.() ?? "download.bin");
  } catch {
    return "download.bin";
  }
}

/** The package's own text only: a foreign error (stream, filesystem) is reported by its BrowserError wrapper's message. */
function downloadFailureReason(error: unknown): string {
  return error instanceof BrowserError ? error.message : "download quarantine failed";
}
