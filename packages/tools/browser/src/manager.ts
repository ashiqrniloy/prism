/**
 * Run-owned Playwright BrowserContext manager.
 * One non-persistent context per session; actions serialize through a per-session queue.
 * A factory over three modules (plan 264 Task 12): `session-registry.ts` (sessions, the browser,
 * close and the reaper), `action-queue.ts` (the serial queue and its deadlines) and `page-registry.ts`
 * (pages, their listeners and limits, page CDP state). This file holds the public surface and the
 * actions' shared helpers: egress checks, side-effect hooks, budgets and results.
 */
import { createActionQueue, throwIfAborted } from "./action-queue.js";
import { ACTION_HANDLERS, isActionName } from "./actions/index.js";
import type { ActionContext, BrowserOwner, BrowserSession, ManagedPage, NavigateOptions } from "./actions/types.js";
import { type CdpMode, cdpNetworkEnable, cdpRuntimeEnable, resolveCdpMode } from "./cdp.js";
import { withDeadline } from "./deadline.js";
import type { BrowserDownloadOptions } from "./downloads.js";
import { BrowserError } from "./errors.js";
import { evaluateInPage } from "./evaluate.js";
import { type BrowserLimitOptions, type ResolvedBrowserLimits, resolveBrowserLimits } from "./limits.js";
import { assertBrowserUrlAllowed, type BrowserNetworkPolicy } from "./network.js";
import { createPageRegistry, invalidateSnapshot, listPages, safeUrl } from "./page-registry.js";
import { classifyBrowserOperation, isSideEffectAction } from "./policy.js";
import { createSessionRegistry, type SessionRegistry } from "./session-registry.js";
import { captureAriaSnapshot, toSnapshotResult } from "./snapshot.js";
import { resolveTargetLocator } from "./targets.js";
import type {
  BrowserActionName,
  BrowserActRequest,
  BrowserActResult,
  BrowserCdpOptions,
  BrowserDownloadInfo,
  BrowserEvaluateRequest,
  BrowserEvaluateResult,
  BrowserObserveResult,
  BrowserOpenResult,
  BrowserSnapshotResult,
  BrowserTarget,
  PlaywrightBrowser,
  PlaywrightPage,
} from "./types.js";
import type { BrowserUploadOptions } from "./uploads.js";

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
  /**
   * Launches a replacement browser after `browser` disconnects (a crash or a killed process). The
   * next `open()` calls it once (single-flight) and creates its context on the new browser; without
   * it, `open()` after a disconnect fails with ERR_PRISM_BROWSER_CLOSED. The caller owns and closes
   * the browsers it returns.
   */
  readonly relaunch?: () => Promise<PlaywrightBrowser>;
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
  // The page registry reads the live browser from the session registry, which needs the page registry.
  let sessions: SessionRegistry | undefined;
  const pages = createPageRegistry({ limits, networkPolicy, cdpMode, browser: () => (sessions as SessionRegistry).browser() });
  sessions = createSessionRegistry({
    browser: options.browser,
    ...(options.relaunch ? { relaunch: options.relaunch } : {}),
    ...(options.downloads ? { downloads: options.downloads } : {}),
    limits,
    networkPolicy,
    pages,
  });
  const registry = sessions;
  const queue = createActionQueue({ limits, activePageUrl: pages.activePageUrl });
  const { resolvePage, ensurePageCdp } = pages;

  /** Checks that apply to every queued call on a session: still usable, still inside the run's wall time. */
  function begin(session: BrowserSession): void {
    registry.assertUsable(session);
    chargeWallTime(session);
  }

  function existingSession(owner: BrowserOwner): BrowserSession {
    return registry.existing(assertOwner(owner));
  }

  const manager: BrowserManager = {
    limits,
    async open(owner, openOptions) {
      registry.assertOpen();
      const id = assertOwner(owner);
      if (openOptions?.url) assertInputBytes(openOptions.url);
      const session = await registry.ensure(id);
      registry.beginRun(session, id.runId);
      const openTimeoutMs = openOptions?.url ? limits.navigationTimeoutMs : limits.actionTimeoutMs;
      return queue.enqueue(session, openOptions?.signal, openTimeoutMs, async () => {
        begin(session);
        if (openOptions?.url) await navigateActive(session, openOptions.url, openOptions.signal);
        return summarizeOpen(session);
      });
    },

    async snapshot(owner, snapOptions) {
      registry.assertOpen();
      const session = existingSession(owner);
      return queue.enqueue(session, snapOptions?.signal, limits.actionTimeoutMs, async () => {
        begin(session);
        const page = resolvePage(session, snapOptions?.pageId);
        const live = await captureAriaSnapshot(page.page, page.pageId, limits);
        session.snapshot = live;
        return toSnapshotResult(live);
      });
    },

    async act(owner, request, actOptions) {
      registry.assertOpen();
      const session = existingSession(owner);
      if (request.action === "dialog" && session.pendingDialog) {
        // The dialog blocks the page and so every queued action: answering it never waits in the queue.
        begin(session);
        return queue.answerDialog(session, actOptions?.signal, () => performAction(session, request, actOptions?.signal));
      }
      return queue.enqueue(session, actOptions?.signal, queue.actTimeoutMs(request), async () => {
        begin(session);
        return performAction(session, request, actOptions?.signal);
      });
    },

    async evaluate(owner, request, evalOptions) {
      registry.assertOpen();
      const session = existingSession(owner);
      return queue.enqueue(session, evalOptions?.signal, limits.actionTimeoutMs, async () => {
        begin(session);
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
      registry.assertOpen();
      const session = existingSession(owner);
      return queue.enqueue(session, observeOptions?.signal, limits.actionTimeoutMs, async () => {
        begin(session);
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
      await registry.closeSession(assertSessionId(sessionId));
    },

    async close() {
      await registry.close();
    },

    hasSession(sessionId) {
      return registry.has(sessionId);
    },

    listDownloads(sessionId) {
      const session = registry.get(assertSessionId(sessionId));
      if (!session) return [];
      return [...session.downloadBudget.items.values()].map(toDownloadInfo);
    },
  };

  return manager;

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
    const ctx: ActionContext = {
      limits,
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
    return withDownloadNews(session, await handler(ctx, session, request, signal));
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

  /** Every navigation (open with a URL, `navigate`) comes here: the URL check runs once, before the action is charged or approved. */
  async function navigateActive(
    session: BrowserSession,
    url: string,
    signal: AbortSignal | undefined,
    navigateOptions: NavigateOptions = {},
  ): Promise<void> {
    throwIfAborted(signal);
    await assertBrowserUrlAllowed(url, networkPolicy);
    if (navigateOptions.chargeAction) chargeAction(session);
    await maybeSideEffect(session, "navigate", { url, pageId: navigateOptions.pageId });
    const page = resolvePage(session, navigateOptions.pageId);
    try {
      const loading = page.page.goto(url, {
        timeout: limits.navigationTimeoutMs,
        waitUntil: "domcontentloaded",
      });
      // Playwright's goto takes no signal: race it, and on abort stop the load and leave the page as it is.
      await withDeadline(loading, limits.navigationTimeoutMs + limits.closeGraceMs, signal, (reason) =>
        reason === "abort"
          ? new BrowserError("ERR_PRISM_BROWSER", "navigation aborted; the page was left as it was")
          : new BrowserError("ERR_PRISM_BROWSER_TIMEOUT", `navigation did not settle within ${limits.navigationTimeoutMs} ms`),
      );
    } catch (error) {
      invalidateSnapshot(session);
      if (signal?.aborted) {
        void pages.stopLoading(session, page);
        throw error;
      }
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
    await pages.assertPageWithinPolicy(session, page);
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

/** Moves the downloads and quarantine failures recorded since the previous result into this one. */
function withDownloadNews(session: BrowserSession, result: BrowserActResult): BrowserActResult {
  if (session.downloadNotices.length === 0 && session.downloadFailures.length === 0) return result;
  const downloads = session.downloadNotices.splice(0);
  const downloadErrors = session.downloadFailures.splice(0);
  return {
    ...result,
    ...(downloads.length > 0 ? { downloads } : {}),
    ...(downloadErrors.length > 0 ? { downloadErrors } : {}),
  };
}

function toDownloadInfo(meta: {
  downloadId: string;
  suggestedName: string;
  safeName?: string;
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
    ...(meta.released && meta.safeName !== undefined ? { path: meta.safeName } : {}),
  };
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
