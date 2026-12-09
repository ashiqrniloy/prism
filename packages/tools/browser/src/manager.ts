/**
 * Run-owned Playwright BrowserContext manager.
 * One non-persistent context per run; actions serialize through a per-run queue.
 * Task 6: egress routing, side-effect hooks, upload/download/screenshot policy.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { ACTION_HANDLERS, isActionName } from "./actions/index.js";
import type { ActionContext, BrowserOwner, BrowserSession, ManagedPage, PageCdpState } from "./actions/types.js";
import {
  type CdpMode,
  cdpNetworkEnable,
  cdpRuntimeEnable,
  createBrowserHopSession,
  createPageCdpSession,
  installFetchHopGuard,
  resolveCdpMode,
} from "./cdp.js";
import { withDeadline } from "./deadline.js";
import { type BrowserDownloadOptions, cleanupDownloads, createDownloadBudget, quarantineDownload } from "./downloads.js";
import { BrowserError, foreignErrorText, rememberDialog, rememberPageUrl } from "./errors.js";
import { evaluateInPage } from "./evaluate.js";
import { type BrowserLimitOptions, type ResolvedBrowserLimits, resolveBrowserLimits } from "./limits.js";
import {
  assertBrowserUrlAllowed,
  type BrowserNetworkPolicy,
  browserUrlDenyReason,
  checkRedirectHop,
  createNetworkBudget,
  createRedirectHopLedger,
  installNetworkRouting,
} from "./network.js";
import { createObservationRing, installCdpObservation } from "./observe.js";
import { classifyBrowserOperation, isSideEffectAction } from "./policy.js";
import { createScreenshotBudget } from "./screenshot.js";
import { captureAriaSnapshot, toSnapshotResult } from "./snapshot.js";
import { resolveTargetLocator } from "./targets.js";
import type {
  BrowserActionName,
  BrowserActRequest,
  BrowserActResult,
  BrowserCdpOptions,
  BrowserDialogInfo,
  BrowserDownloadInfo,
  BrowserEvaluateRequest,
  BrowserEvaluateResult,
  BrowserObserveResult,
  BrowserOpenResult,
  BrowserPageInfo,
  BrowserSnapshotResult,
  BrowserTarget,
  PlaywrightBrowser,
  PlaywrightBrowserContext,
  PlaywrightDialog,
  PlaywrightDownload,
  PlaywrightPage,
  PlaywrightRequest,
  PlaywrightWebSocket,
} from "./types.js";
import { type BrowserUploadOptions, createUploadBudget } from "./uploads.js";

export interface CreateBrowserManagerOptions {
  readonly browser: PlaywrightBrowser;
  readonly limits?: BrowserLimitOptions;
  /** CDP capability gating (Tasks 4-5, 0.1.4): default "auto" — enabled on Chromium hosts. */
  readonly cdp?: BrowserCdpOptions;
  /** Optional host hook invoked just before a mutating/high-impact action. */
  readonly beforeSideEffect?: (info: {
    sessionId: string;
    runId: string;
    action: BrowserActionName | "evaluate" | "observe";
    url?: string;
    pageId?: string;
    origin?: string;
    paths?: readonly string[];
    resource?: string;
    metadata?: Readonly<Record<string, unknown>>;
  }) => void | Promise<void>;
  /**
   * Egress policy for context routing. Defaults to deny private/loopback/file/data
   * and requireContainedProxy:true (fail closed without host attestation).
   * Playwright routing is defense in depth — not a DNS firewall.
   */
  readonly networkPolicy?: BrowserNetworkPolicy;
  readonly uploads?: BrowserUploadOptions;
  readonly downloads?: BrowserDownloadOptions;
}

export interface BrowserManager {
  readonly limits: ResolvedBrowserLimits;
  /** Opens (or reuses) the session's context. A call from a new run resets the per-run budgets. */
  open(owner: BrowserOwner, options?: { url?: string; signal?: AbortSignal }): Promise<BrowserOpenResult>;
  snapshot(owner: BrowserOwner, options?: { pageId?: string; signal?: AbortSignal }): Promise<BrowserSnapshotResult>;
  act(owner: BrowserOwner, request: BrowserActRequest, options?: { signal?: AbortSignal }): Promise<BrowserActResult>;
  evaluate(owner: BrowserOwner, request: BrowserEvaluateRequest, options?: { signal?: AbortSignal }): Promise<BrowserEvaluateResult>;
  observe(owner: BrowserOwner, options?: { pageId?: string; signal?: AbortSignal }): Promise<BrowserObserveResult>;
  /** Closes the session's context, pages and quarantined downloads. Idempotent. */
  closeSession(sessionId: string): Promise<void>;
  close(): Promise<void>;
  hasSession(sessionId: string): boolean;
  listDownloads(sessionId: string): readonly BrowserDownloadInfo[];
}

let pageSeq = 0;
const UNROUTED_SOCKET_VIOLATION = "a WebSocket bypassed the browser policy route";

function nextPageId(): string {
  pageSeq += 1;
  return `page_${pageSeq}`;
}

function defaultNetworkPolicy(input?: BrowserNetworkPolicy): BrowserNetworkPolicy {
  return {
    requireContainedProxy: input?.requireContainedProxy ?? true,
    allowLoopback: input?.allowLoopback ?? false,
    allowPrivateHosts: input?.allowPrivateHosts ?? false,
    ...(input?.containedProxyAttestation ? { containedProxyAttestation: input.containedProxyAttestation } : {}),
    ...(input?.validateUrl ? { validateUrl: input.validateUrl } : {}),
  };
}

export function createBrowserManager(options: CreateBrowserManagerOptions): BrowserManager {
  if (!options?.browser || typeof options.browser.newContext !== "function") {
    throw new BrowserError("ERR_PRISM_BROWSER_INPUT", "createBrowserManager requires a host-supplied Playwright Browser with newContext()");
  }
  const limits = resolveBrowserLimits(options.limits);
  const networkPolicy = defaultNetworkPolicy(options.networkPolicy);
  const cdpMode: CdpMode = resolveCdpMode(options.cdp);
  const sessions = new Map<string, BrowserSession>();
  const creating = new Map<string, Promise<BrowserSession>>();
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

  const manager: BrowserManager = {
    limits,
    async open(owner, openOptions) {
      assertManagerOpen();
      const id = assertOwner(owner);
      if (openOptions?.url) {
        assertInputBytes(openOptions.url);
        await assertBrowserUrlAllowed(openOptions.url, networkPolicy);
      }
      const session = await ensureSession(id);
      beginRun(session, id.runId);
      const openTimeoutMs = openOptions?.url ? limits.navigationTimeoutMs : limits.actionTimeoutMs;
      return enqueue(session, openOptions?.signal, openTimeoutMs, async () => {
        assertSessionUsable(session);
        chargeWallTime(session);
        if (openOptions?.url) {
          await maybeSideEffect(session, "navigate", { url: openOptions.url });
          await navigateActive(session, openOptions.url, openOptions.signal);
        }
        return summarizeOpen(session);
      });
    },

    async snapshot(owner, snapOptions) {
      assertManagerOpen();
      const session = existingSession(owner);
      return enqueue(session, snapOptions?.signal, limits.actionTimeoutMs, async () => {
        assertSessionUsable(session);
        chargeWallTime(session);
        const page = resolvePage(session, snapOptions?.pageId);
        const live = await captureAriaSnapshot(page.page, page.pageId, limits);
        session.snapshot = live;
        return toSnapshotResult(live);
      });
    },

    async act(owner, request, actOptions) {
      assertManagerOpen();
      const session = existingSession(owner);
      if (request.action === "dialog" && session.pendingDialog) {
        // The dialog blocks the page and so every queued action: answering it never waits in the queue.
        assertSessionUsable(session);
        chargeWallTime(session);
        session.lastUsedAt = Date.now();
        const budget = limits.actionTimeoutMs + limits.closeGraceMs;
        return withDeadline(performAction(session, request, actOptions?.signal), budget, actOptions?.signal, (reason) =>
          reason === "abort"
            ? new BrowserError("ERR_PRISM_BROWSER", "Operation aborted")
            : new BrowserError("ERR_PRISM_BROWSER_TIMEOUT", `the dialog answer did not settle within ${budget} ms`),
        );
      }
      return enqueue(session, actOptions?.signal, actTimeoutMs(request), async () => {
        assertSessionUsable(session);
        chargeWallTime(session);
        return performAction(session, request, actOptions?.signal);
      });
    },

    async evaluate(owner, request, evalOptions) {
      assertManagerOpen();
      const session = existingSession(owner);
      return enqueue(session, evalOptions?.signal, limits.actionTimeoutMs, async () => {
        assertSessionUsable(session);
        chargeWallTime(session);
        const page = resolvePage(session, request.pageId);
        chargeAction(session);
        await maybeSideEffect(session, "evaluate", { pageId: page.pageId });
        const state = await ensurePageCdp(session, page);
        const outcome = await evaluateInPage(state.session, request, limits, evalOptions?.signal);
        return {
          pageId: page.pageId,
          url: safeUrl(page.page),
          ...(outcome.value !== undefined ? { value: outcome.value } : {}),
          ...(outcome.exception !== undefined ? { exception: outcome.exception } : {}),
          ...(outcome.truncated ? { truncated: true } : {}),
        };
      });
    },

    async observe(owner, observeOptions) {
      assertManagerOpen();
      const session = existingSession(owner);
      return enqueue(session, observeOptions?.signal, limits.actionTimeoutMs, async () => {
        assertSessionUsable(session);
        chargeWallTime(session);
        const page = resolvePage(session, observeOptions?.pageId);
        const state = await ensurePageCdp(session, page);
        if (!state.domainsEnabled) {
          await cdpRuntimeEnable(state.session);
          await cdpNetworkEnable(state.session);
          state.domainsEnabled = true;
        }
        const { console: consoleEntries, network, truncated } = state.ring.drain();
        return {
          pageId: page.pageId,
          url: safeUrl(page.page),
          console: consoleEntries,
          network,
          truncated,
        };
      });
    },

    async closeSession(sessionId) {
      const id = assertSessionId(sessionId);
      const session = sessions.get(id);
      if (!session) return;
      sessions.delete(id);
      await disposeSession(session);
    },

    async close() {
      closed = true;
      if (reaper) clearInterval(reaper);
      const open = [...sessions.values()];
      sessions.clear();
      await Promise.all(open.map((session) => disposeSession(session)));
      if (hopGuard) await hopGuard.catch(() => false);
      hopGuardDispose?.();
      hopGuardDispose = undefined;
    },

    hasSession(sessionId) {
      return sessions.has(sessionId);
    },

    listDownloads(sessionId) {
      const session = sessions.get(assertSessionId(sessionId));
      if (!session) return [];
      return [...session.downloadBudget.items.values()].map(toDownloadInfo);
    },
  };

  return manager;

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

  function assertManagerOpen(): void {
    if (closed) throw new BrowserError("ERR_PRISM_BROWSER_CLOSED", "Browser manager is closed");
  }

  function assertSessionUsable(session: BrowserSession): void {
    if (session.closed) {
      throw new BrowserError("ERR_PRISM_BROWSER_CLOSED", `Browser context for session ${session.sessionId} is closed`);
    }
    if (session.crashed) {
      throw new BrowserError("ERR_PRISM_BROWSER_CLOSED", `Browser context for session ${session.sessionId} crashed`);
    }
  }

  /** The owner's open context, with its per-run budgets reset when the call comes from a new run. */
  function existingSession(owner: BrowserOwner): BrowserSession {
    const id = assertOwner(owner);
    const session = sessions.get(id.sessionId);
    if (!session) {
      throw new BrowserError("ERR_PRISM_BROWSER_STATE", `No browser context for session ${id.sessionId}; call browser_open`);
    }
    beginRun(session, id.runId);
    return session;
  }

  /**
   * Starts a new run's budgets on the session's context. Mutates the budget objects in place: the
   * network route captured `networkBudget` at context creation. Quarantined downloads (files on disk)
   * and their aggregate bytes stay with the session until it closes.
   */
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
    const existing = sessions.get(sessionId);
    if (existing && !existing.closed) return existing;
    const pending = creating.get(sessionId);
    if (pending) return pending;
    const created = createSession(owner).finally(() => creating.delete(sessionId));
    creating.set(sessionId, created);
    return created;
  }

  /** Opens the browser-level hop guard once per manager. Resolves false when the browser has no CDP. */
  function ensureHopGuard(): Promise<boolean> {
    hopGuard ??= (async () => {
      const cdp = await createBrowserHopSession(options.browser);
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

  async function createSession(owner: BrowserOwner): Promise<BrowserSession> {
    const existing = sessions.get(owner.sessionId);
    if (existing && !existing.closed) return existing;
    // A failed Fetch.enable rejects here and no context is created (fail closed); the next open retries.
    const cdpHopGuard = await ensureHopGuard().catch((error: unknown) => {
      hopGuard = undefined;
      throw error;
    });
    const acceptDownloads = Boolean(options.downloads);
    let context: PlaywrightBrowserContext;
    try {
      context = await options.browser.newContext({
        serviceWorkers: "block",
        acceptDownloads,
        ...(networkPolicy.containedProxyAttestation ? { proxy: { server: networkPolicy.containedProxyAttestation.proxyEndpoint } } : {}),
      });
    } catch (error) {
      throw new BrowserError("ERR_PRISM_BROWSER", "Failed to create BrowserContext", foreignErrorText(error));
    }
    context.setDefaultTimeout?.(limits.actionTimeoutMs);
    context.setDefaultNavigationTimeout?.(limits.navigationTimeoutMs);

    const now = Date.now();
    const session: BrowserSession = {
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
      cdpPages: new Map(),
      policyViolation: undefined,
      admittedSockets: new Map(),
      openingOwnPages: 0,
      policyClose: undefined,
    };

    // Always install routing for defense-in-depth scheme/private denial.
    try {
      const uninstall = await installNetworkRouting({
        context,
        policy: networkPolicy,
        limits,
        budget: session.networkBudget,
        onWebSocketConnect: (url) => session.admittedSockets.set(url, (session.admittedSockets.get(url) ?? 0) + 1),
      });
      session.cleanup.push(uninstall);
      session.listenerCount += 1;
    } catch (error) {
      await context.close().catch(() => undefined);
      throw error;
    }

    if (!cdpHopGuard) {
      const onRequest = (request: PlaywrightRequest) => void detectDeniedHop(session, request);
      context.on("request", onRequest);
      session.cleanup.push(() => context.off?.("request", onRequest as never));
      session.listenerCount += 1;
    }

    const onPage = (pageOrDownload: PlaywrightPage | PlaywrightDownload) => {
      if (!pageOrDownload || typeof (pageOrDownload as PlaywrightPage).goto !== "function") return;
      // The event also fires for the manager's own newPage(), before it resolves: that page is accepted as main.
      if (session.openingOwnPages > 0) return;
      void acceptPage(session, pageOrDownload as PlaywrightPage, "popup");
    };
    context.on("page", onPage);
    session.cleanup.push(() => context.off?.("page", onPage as never));
    session.listenerCount += 1;

    if (acceptDownloads && options.downloads) {
      const onDownload = (download: PlaywrightDownload) => {
        void (async () => {
          try {
            const meta = await quarantineDownload(download, options.downloads!, limits, session.downloadBudget);
            // A download that finished after the session closed must not outlive it on disk.
            if (session.closed) {
              await cleanupDownloads(session.downloadBudget).catch(() => undefined);
              return;
            }
            session.lastDownloadId = meta.downloadId;
          } catch {
            /* quarantine errors surface on next download_release / list; do not freeze queue */
          }
        })();
      };
      context.on("download", onDownload as (pageOrDownload: PlaywrightPage | PlaywrightDownload) => void);
      session.cleanup.push(() => context.off?.("download", onDownload as never));
      session.listenerCount += 1;
    }

    await acceptPage(session, await openOwnPage(session), "main");
    sessions.set(owner.sessionId, session);
    return session;
  }

  /** Opens a page for the manager itself; the context "page" listener skips it while newPage() is pending. */
  async function openOwnPage(session: BrowserSession): Promise<PlaywrightPage> {
    session.openingOwnPages += 1;
    try {
      return await session.context.newPage();
    } finally {
      session.openingOwnPages -= 1;
    }
  }

  async function acceptPage(session: BrowserSession, page: PlaywrightPage, kind: "main" | "popup"): Promise<ManagedPage | undefined> {
    if (session.closed) {
      try {
        await page.close();
      } catch {
        /* ignore */
      }
      return undefined;
    }
    // One page gets one entry and one set of listeners (two listeners would double-count its sockets).
    const existing = [...session.pages.values()].find((entry) => entry.page === page);
    if (existing) return existing;
    if (kind === "popup") {
      if (session.popupCount >= limits.maxPopups || session.pages.size >= limits.maxPages) {
        try {
          await page.close();
        } catch {
          /* ignore */
        }
        invalidateSnapshot(session);
        return undefined;
      }
      session.popupCount += 1;
    } else if (session.pages.size >= limits.maxPages) {
      try {
        await page.close();
      } catch {
        /* ignore */
      }
      throw new BrowserError("ERR_PRISM_BROWSER_LIMIT", `maxPages ${limits.maxPages} exceeded`);
    }

    const managed: ManagedPage = {
      pageId: nextPageId(),
      page,
      kind,
      closed: false,
    };
    session.pages.set(managed.pageId, managed);
    if (!session.activePageId) session.activePageId = managed.pageId;

    const onDialog = (dialog: PlaywrightDialog) => {
      session.dialogCount += 1;
      if (session.dialogCount > limits.maxDialogs) {
        void dialog.dismiss().catch(() => undefined);
        return;
      }
      // The newest dialog is the one blocking the page; the timer always tracks it.
      session.pendingDialog = dialog;
      session.dialogNotice = describeDialog(dialog);
      clearTimeout(session.dialogTimer);
      session.dialogTimer = setTimeout(() => autoDismissDialog(session, dialog), limits.dialogTimeoutMs);
      session.dialogTimer.unref?.();
    };
    const onClose = () => {
      managed.closed = true;
      if (session.activePageId === managed.pageId) {
        session.activePageId = [...session.pages.values()].find((p) => !p.closed)?.pageId;
      }
      invalidateSnapshot(session);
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
    session.listenerCount += 4;
    session.cleanup.push(() => {
      page.off?.("dialog", onDialog as never);
      page.off?.("close", onClose as never);
      page.off?.("crash", onCrash as never);
      page.off?.("websocket", onWebSocket as never);
    });
    invalidateSnapshot(session);
    return managed;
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

  /**
   * Runs `work` after every earlier action of the session. Each action gets a deadline of its own
   * `timeoutMs` plus `closeGraceMs`, counted from when it starts and leaving out host approval time;
   * past it the action fails and the queue moves on. Results and errors carry the dialog notice.
   */
  async function enqueue<T extends object>(
    session: BrowserSession,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    work: () => Promise<T>,
  ): Promise<T> {
    if (session.queued >= limits.maxQueuedActions) {
      throw new BrowserError("ERR_PRISM_BROWSER_LIMIT", `maxQueuedActions ${limits.maxQueuedActions} exceeded`);
    }
    session.queued += 1;
    session.lastUsedAt = Date.now();
    const budget = timeoutMs + limits.closeGraceMs;
    const run = session.queue.then(async () => {
      throwIfAborted(signal);
      const startedAt = Date.now();
      const hostWaitAtStart = session.hostWaitMs;
      const remaining = () => (session.hostWaits > 0 ? budget : startedAt + budget + (session.hostWaitMs - hostWaitAtStart) - Date.now());
      const body = async (): Promise<T> => {
        // A page closed for a policy violation is replaced outside the queue; wait so the action sees the new page.
        if (session.policyClose) await session.policyClose;
        throwPolicyViolation(session);
        const result = await work();
        throwPolicyViolation(session);
        return result;
      };
      try {
        return withDialogNotice(
          session,
          await withDeadline(body(), remaining, signal, (reason) =>
            reason === "abort"
              ? new BrowserError("ERR_PRISM_BROWSER", "Operation aborted")
              : new BrowserError("ERR_PRISM_BROWSER_TIMEOUT", `the action did not settle within ${budget} ms`),
          ),
        );
      } catch (error) {
        throwPolicyViolation(session);
        const reported = dialogTimeoutError(session, error);
        rememberPageUrl(reported, activePageUrl(session));
        rememberDialog(reported, takeDialogNotice(session));
        throw reported;
      }
    });
    session.queue = run.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await run;
    } finally {
      session.queued = Math.max(0, session.queued - 1);
      session.lastUsedAt = Date.now();
    }
  }

  /** Adds the dialog notice to a result; an auto-dismissed notice is reported once. */
  function withDialogNotice<T extends object>(session: BrowserSession, result: T): T {
    const dialog = takeDialogNotice(session);
    return dialog === undefined ? result : { ...result, dialog };
  }

  function takeDialogNotice(session: BrowserSession): BrowserDialogInfo | undefined {
    const dialog = session.dialogNotice;
    if (dialog?.autoDismissed) session.dialogNotice = undefined;
    return dialog;
  }

  /** A timeout while a dialog is open is the dialog's doing: say so, and keep the original text as detail. */
  function dialogTimeoutError(session: BrowserSession, error: unknown): unknown {
    const dialog = session.dialogNotice;
    if (dialog === undefined || dialog.autoDismissed || !isTimeoutError(error)) return error;
    const detail = error instanceof BrowserError ? (error.detail ?? error.message) : foreignErrorText(error);
    return new BrowserError("ERR_PRISM_BROWSER_TIMEOUT", `a ${dialog.type} dialog is open; answer it with browser_act dialog`, detail);
  }

  function autoDismissDialog(session: BrowserSession, dialog: PlaywrightDialog): void {
    if (session.pendingDialog !== dialog) return;
    session.pendingDialog = undefined;
    session.dialogTimer = undefined;
    if (session.dialogNotice) session.dialogNotice = { ...session.dialogNotice, autoDismissed: true };
    invalidateSnapshot(session);
    void dialog.dismiss().catch(() => undefined);
  }

  /** The deadline for one queued action: its own Playwright timeout. */
  function actTimeoutMs(request: BrowserActRequest): number {
    if (request.action === "navigate") return limits.navigationTimeoutMs;
    if (request.action === "wait") return limits.waitTimeoutMs;
    return limits.actionTimeoutMs;
  }

  async function performAction(
    session: BrowserSession,
    request: BrowserActRequest,
    signal: AbortSignal | undefined,
  ): Promise<BrowserActResult> {
    throwIfAborted(signal);
    const action = request.action;
    if (!isActionName(action)) {
      throw new BrowserError("ERR_PRISM_BROWSER_INPUT", `Unsupported action: ${String(action)}`);
    }
    const handler = ACTION_HANDLERS[action];
    if (!handler) {
      throw new BrowserError("ERR_PRISM_BROWSER_INPUT", `Unsupported action: ${action}`);
    }
    const ctx: ActionContext = {
      limits,
      networkPolicy,
      downloads: options.downloads,
      uploads: options.uploads,
      chargeAction,
      maybeSideEffect,
      resultFor,
      resolvePage,
      assertInputBytes,
      invalidateSnapshot,
      safeUrl,
      resolveTargetForAction,
      navigateActive,
      ensurePageCdp,
      toDownloadInfo,
      throwIfAborted,
    };
    return handler(ctx, session, request, signal);
  }

  async function ensurePageCdp(session: BrowserSession, page: ManagedPage): Promise<PageCdpState> {
    if (cdpMode === "off") {
      throw new BrowserError("ERR_PRISM_BROWSER_CDP_UNAVAILABLE", "CDP tools are disabled (cdp mode 'off')");
    }
    const existing = session.cdpPages.get(page.pageId);
    if (existing) return existing;
    const cdpSession = await createPageCdpSession(options.browser, session.context, page.page);
    const ring = createObservationRing({
      maxConsoleEntries: limits.maxConsoleEntries,
      maxNetworkRequests: limits.maxNetworkRequests,
    });
    const unsubscribe = installCdpObservation(cdpSession, ring);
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
      } catch {
        /* ignore */
      }
      void cdpSession.detach?.().catch(() => undefined);
    });
    return state;
  }

  async function resolveTargetForAction(
    session: BrowserSession,
    page: PlaywrightPage,
    target: BrowserTarget,
    snapshotId: string | undefined,
  ) {
    if ("ref" in target) {
      const live = session.snapshot;
      if (!live || live.snapshotId !== snapshotId) {
        throw new BrowserError("ERR_PRISM_BROWSER_TARGET", "Stale snapshotId; call browser_snapshot before using refs");
      }
      return resolveTargetLocator(page, target, live.refs, live.snapshotId);
    }
    return resolveTargetLocator(page, target, undefined, undefined);
  }

  async function navigateActive(session: BrowserSession, url: string, signal: AbortSignal | undefined, pageId?: string): Promise<void> {
    throwIfAborted(signal);
    await assertBrowserUrlAllowed(url, networkPolicy);
    const page = resolvePage(session, pageId);
    try {
      await page.page.goto(url, {
        timeout: limits.navigationTimeoutMs,
        waitUntil: "domcontentloaded",
      });
    } catch (error) {
      invalidateSnapshot(session);
      // A refused hop (or a request over the network budget) fails the navigation as blocked-by-client.
      if (error instanceof Error && /ERR_BLOCKED_BY_CLIENT/u.test(error.message)) {
        if (session.networkBudget.requestCount >= limits.maxNetworkRequests) {
          throw new BrowserError("ERR_PRISM_BROWSER_LIMIT", `maxNetworkRequests ${limits.maxNetworkRequests} exceeded`);
        }
        throw new BrowserError("ERR_PRISM_BROWSER_POLICY", "navigation reached a denied destination");
      }
      throw error;
    }
    invalidateSnapshot(session);
    await assertPageWithinPolicy(session, page);
  }

  /**
   * Final URL check: the page URL and every frame URL must pass the egress policy. A denied URL closes
   * the page (a fresh blank page replaces the last one) and fails the action; no page content returns.
   */
  async function assertPageWithinPolicy(session: BrowserSession, managed: ManagedPage): Promise<void> {
    const urls = [safeUrl(managed.page)];
    try {
      for (const frame of managed.page.frames?.() ?? []) urls.push(frame.url());
    } catch {
      /* page went away mid-check; the URL above is still checked */
    }
    for (const url of urls) {
      if (isLocalDocumentUrl(url)) continue;
      if (await browserUrlDenyReason(url, networkPolicy)) {
        await closeDeniedPage(session, managed);
        throw new BrowserError("ERR_PRISM_BROWSER_POLICY", "navigation reached a denied destination");
      }
    }
  }

  async function closeDeniedPage(session: BrowserSession, managed: ManagedPage): Promise<void> {
    invalidateSnapshot(session);
    managed.closed = true;
    session.pages.delete(managed.pageId);
    if (session.activePageId === managed.pageId) {
      session.activePageId = [...session.pages.values()].find((p) => !p.closed)?.pageId;
    }
    session.cdpPages.delete(managed.pageId);
    await managed.page.close().catch(() => undefined);
    if (session.activePageId || session.closed) return;
    // Keep the context usable: a fresh blank page replaces the last one.
    try {
      await acceptPage(session, await openOwnPage(session), "main");
    } catch {
      /* the next action fails with "No active page" */
    }
  }

  /**
   * Redirect-hop fallback for browsers without a browser-level CDP session: detection, not prevention
   * (the hop's request is already sent). A hop to a denied URL, or past `maxRedirectsPerRequest`, closes
   * the page that issued it and marks the session so the running action fails.
   */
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
          : await browserUrlDenyReason(request.url(), networkPolicy);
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

  function throwPolicyViolation(session: BrowserSession): void {
    const violation = session.policyViolation;
    if (violation === undefined) return;
    session.policyViolation = undefined;
    // Hop reasons can quote a page-chosen URL, so only the fixed socket text is passed through.
    throw new BrowserError(
      "ERR_PRISM_BROWSER_POLICY",
      violation === UNROUTED_SOCKET_VIOLATION ? UNROUTED_SOCKET_VIOLATION : "navigation reached a denied destination",
    );
  }

  async function maybeSideEffect(
    session: BrowserSession,
    action: BrowserActionName | "evaluate" | "observe",
    meta: {
      url?: string;
      pageId?: string;
      paths?: readonly string[];
      resource?: string;
      dialogResponse?: "accept" | "dismiss";
      pageKind?: "main" | "popup";
    },
  ): Promise<void> {
    if (!options.beforeSideEffect) return;
    const classified = classifyBrowserOperation(action, {
      dialogResponse: meta.dialogResponse,
      hasUrl: Boolean(meta.url),
      pageKind: meta.pageKind,
    });
    if (!classified.requiresSideEffectHook && !isSideEffectAction(action)) return;
    if (!classified.requiresSideEffectHook) return;
    let origin: string | undefined;
    if (meta.url) {
      try {
        origin = new URL(meta.url).origin;
      } catch {
        origin = undefined;
      }
    }
    session.hostWaits += 1;
    const hostWaitStartedAt = Date.now();
    try {
      await callBeforeSideEffect(session, action, meta, classified, origin);
    } finally {
      session.hostWaits -= 1;
      session.hostWaitMs += Date.now() - hostWaitStartedAt;
    }
  }

  async function callBeforeSideEffect(
    session: BrowserSession,
    action: BrowserActionName | "evaluate" | "observe",
    meta: { url?: string; pageId?: string; paths?: readonly string[]; resource?: string },
    classified: ReturnType<typeof classifyBrowserOperation>,
    origin: string | undefined,
  ): Promise<void> {
    if (!options.beforeSideEffect) return;
    await options.beforeSideEffect({
      sessionId: session.sessionId,
      runId: session.runId,
      action,
      url: meta.url,
      pageId: meta.pageId,
      origin,
      paths: meta.paths,
      resource: meta.resource,
      metadata: {
        action,
        effect: classified.effect,
        risk: classified.risk,
        operation: classified.operation,
      },
    });
  }

  function resolvePage(session: BrowserSession, pageId?: string): ManagedPage {
    const id = pageId ?? session.activePageId;
    if (!id) throw new BrowserError("ERR_PRISM_BROWSER_STATE", "No active page");
    const page = session.pages.get(id);
    if (!page || page.closed || page.page.isClosed()) {
      throw new BrowserError("ERR_PRISM_BROWSER_STATE", `Page ${id} is closed`);
    }
    return page;
  }

  function chargeWallTime(session: BrowserSession): void {
    if (Date.now() - session.runStartedAt > limits.runWallTimeMs) {
      throw new BrowserError("ERR_PRISM_BROWSER_LIMIT", `runWallTimeMs ${limits.runWallTimeMs} exceeded`);
    }
  }

  function chargeAction(session: BrowserSession): void {
    if (session.actionCount >= limits.maxActions) {
      throw new BrowserError("ERR_PRISM_BROWSER_LIMIT", `maxActions ${limits.maxActions} exceeded`);
    }
    session.actionCount += 1;
  }

  function assertInputBytes(value: string): void {
    if (Buffer.byteLength(value, "utf8") > limits.maxActionInputBytes) {
      throw new BrowserError("ERR_PRISM_BROWSER_LIMIT", `action input exceeds maxActionInputBytes ${limits.maxActionInputBytes}`);
    }
  }

  function resultFor(session: BrowserSession, action: BrowserActionName, page: ManagedPage): BrowserActResult {
    return {
      action,
      pageId: page.pageId,
      url: safeUrl(page.page),
      title: "",
      pages: listPages(session),
    };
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
    const closePromise = session.context.close();
    const grace = sleep(limits.closeGraceMs);
    await Promise.race([closePromise.catch(() => undefined), grace]);
    try {
      await closePromise;
    } catch {
      /* ignore */
    }
  }

  function summarizeOpen(session: BrowserSession): BrowserOpenResult {
    const page = resolvePage(session);
    return {
      sessionId: session.sessionId,
      pageId: page.pageId,
      url: safeUrl(page.page),
      title: "",
      pages: listPages(session),
    };
  }
}

function listPages(session: BrowserSession): BrowserPageInfo[] {
  const out: BrowserPageInfo[] = [];
  for (const page of session.pages.values()) {
    if (page.closed) continue;
    out.push({
      pageId: page.pageId,
      url: safeUrl(page.page),
      title: "",
      active: page.pageId === session.activePageId,
      kind: page.kind,
    });
  }
  return out;
}

function toDownloadInfo(meta: {
  downloadId: string;
  suggestedName: string;
  bytes: number;
  sha256: string;
  mimeType?: string;
  released: boolean;
  url: string;
}): BrowserDownloadInfo {
  return {
    downloadId: meta.downloadId,
    suggestedName: meta.suggestedName,
    bytes: meta.bytes,
    sha256: meta.sha256,
    mimeType: meta.mimeType,
    released: meta.released,
    url: meta.url,
  };
}

function invalidateSnapshot(session: BrowserSession): void {
  session.snapshot = undefined;
}

function safeUrl(page: PlaywrightPage): string {
  try {
    return page.url().slice(0, 2_048);
  } catch {
    return "";
  }
}

/** Documents that never leave the browser: blank, srcdoc, inline data/blob and Chromium's error page. */
function isLocalDocumentUrl(url: string): boolean {
  return (
    url === "" ||
    url === "about:blank" ||
    url === "about:srcdoc" ||
    url.startsWith("data:") ||
    url.startsWith("blob:") ||
    url.startsWith("chrome-error:")
  );
}

function assertSessionId(sessionId: string): string {
  return assertIdBytes("sessionId", sessionId);
}

/** The one owner check: both ids are kernel-assigned, never model arguments. */
function assertOwner(owner: BrowserOwner): BrowserOwner {
  if (typeof owner !== "object" || owner === null) {
    throw new BrowserError("ERR_PRISM_BROWSER_INPUT", "owner must be { sessionId, runId }");
  }
  return { sessionId: assertIdBytes("sessionId", owner.sessionId), runId: assertIdBytes("runId", owner.runId) };
}

function assertIdBytes(name: string, value: string): string {
  if (typeof value !== "string" || !value || Buffer.byteLength(value, "utf8") > 256) {
    throw new BrowserError("ERR_PRISM_BROWSER_INPUT", `${name} must be a non-empty string ≤256 bytes`);
  }
  return value;
}

const DIALOG_TYPES = new Set<BrowserDialogInfo["type"]>(["alert", "confirm", "prompt", "beforeunload"]);
const MAX_DIALOG_MESSAGE_BYTES = 512;

/** The dialog's type (a fixed word) and its message bounded to 512 bytes; the message is page text. */
function describeDialog(dialog: PlaywrightDialog): BrowserDialogInfo {
  let type: BrowserDialogInfo["type"] = "unknown";
  let message = "";
  try {
    const raw = dialog.type();
    if (DIALOG_TYPES.has(raw as BrowserDialogInfo["type"])) type = raw as BrowserDialogInfo["type"];
    message = String(dialog.message());
  } catch {
    /* a detached dialog still reports as open */
  }
  const bytes = Buffer.from(message, "utf8");
  if (bytes.byteLength > MAX_DIALOG_MESSAGE_BYTES) message = `${bytes.subarray(0, MAX_DIALOG_MESSAGE_BYTES).toString("utf8")}…`;
  return { type, message };
}

function isTimeoutError(error: unknown): boolean {
  if (error instanceof BrowserError) return error.code === "ERR_PRISM_BROWSER_TIMEOUT";
  return error instanceof Error && (error.name === "TimeoutError" || /Timeout \d+ms exceeded/u.test(error.message));
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new BrowserError("ERR_PRISM_BROWSER", "Operation aborted");
  }
}
