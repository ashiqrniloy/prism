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
import { type CdpMode, cdpAvailable, cdpNetworkEnable, cdpRuntimeEnable, resolveCdpMode } from "./cdp.js";
import type { BrowserContextCall, BrowserContextOptionsProvider } from "./context-options.js";
import { withDeadline } from "./deadline.js";
import type { BrowserDownloadOptions } from "./downloads.js";
import { auditUrl, type BrowserEgressEntry, blockedCode, createEgressLog, failure } from "./egress-log.js";
import { BrowserError, foreignErrorText } from "./errors.js";
import { evaluateInPage } from "./evaluate.js";
import { type HistoryDirection, readHistoryStep } from "./history.js";
import { type BrowserLimitOptions, type ResolvedBrowserLimits, resolveBrowserLimits } from "./limits.js";
import { assertBrowserUrlAllowed, type BrowserNetworkPolicy, browserUrlDenyReason, egressOf } from "./network.js";
import { createPageRegistry, invalidateSnapshot, isLocalDocumentUrl, listPages, safeUrl } from "./page-registry.js";
import { classifyBrowserOperation, isSideEffectAction } from "./policy.js";
import { assertPressKey } from "./press-keys.js";
import { assertScreenshotOptions, resolveScreenshotOptions } from "./screenshot.js";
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
  BrowserScreenshotOptions,
  BrowserSnapshotResult,
  BrowserTarget,
  PlaywrightBrowser,
  PlaywrightCdpSession,
  PlaywrightPage,
} from "./types.js";
import type { BrowserUploadOptions } from "./uploads.js";
import { type BrowserVaultOptions, compileVault } from "./vault.js";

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
    /** The key or chord of a `press`. */
    key?: string;
    /** Which way a `back` or `forward` goes. Its destination is in `url` when the browser tells it (CDP). */
    direction?: "back" | "forward";
    metadata?: Readonly<Record<string, unknown>>;
  }) => void | Promise<void>;
  /**
   * Egress policy for context routing. Defaults to deny private/loopback/file/data
   * and requireContainedProxy:true (fail closed without host attestation).
   * Playwright routing is defense in depth — not a DNS firewall.
   */
  readonly networkPolicy?: BrowserNetworkPolicy;
  /**
   * Options for one session's new context: its proxy, storage state, HAR file and what to do before it closes. Called once per context, so again
   * after a crash or an idle close, bounded by `actionTimeoutMs`; a throw or a timeout fails `open()`. A returned proxy
   * satisfies `requireContainedProxy` for that session. When `networkPolicy.egress` has proxies, a session that gets
   * none here is refused.
   */
  readonly contextOptions?: BrowserContextOptionsProvider;
  /**
   * Named secrets that `fill` can type, each on its own origin only. After one is typed, `evaluate` is refused in that
   * context, and after `evaluate` no secret is typed: a script could read the value or leave a trap for it.
   */
  readonly vault?: BrowserVaultOptions;
  readonly uploads?: BrowserUploadOptions;
  readonly downloads?: BrowserDownloadOptions;
  /** Defaults for the `screenshot` action; a call's own `format`, `quality` and `maxWidth` win. */
  readonly screenshot?: BrowserScreenshotOptions;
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
  open(owner: BrowserOwner, options?: { url?: string } & BrowserContextCall): Promise<BrowserOpenResult>;
  snapshot(owner: BrowserOwner, options?: { pageId?: string; signal?: AbortSignal }): Promise<BrowserSnapshotResult>;
  act(owner: BrowserOwner, request: BrowserActRequest, options?: BrowserContextCall): Promise<BrowserActResult>;
  evaluate(owner: BrowserOwner, request: BrowserEvaluateRequest, options?: { signal?: AbortSignal }): Promise<BrowserEvaluateResult>;
  observe(owner: BrowserOwner, options?: { pageId?: string; signal?: AbortSignal }): Promise<BrowserObserveResult>;
  /** Closes the session's context, pages and quarantined downloads. Idempotent. */
  closeSession(sessionId: string): Promise<void>;
  /** Closes every session, and waits for the ones already closing. Close the browser only after it. */
  close(): Promise<void>;
  hasSession(sessionId: string): boolean;
  listDownloads(sessionId: string): readonly BrowserDownloadInfo[];
  /** The secret names of the vault; empty without one. */
  readonly secretNames: readonly string[];
  /** Navigations and downloads not taken yet; also those of a context that has closed. */
  pendingEgress(sessionId: string): readonly BrowserEgressEntry[];
  /** The same, and forgets them. A session keeps at most 256; the last entry then says how many were dropped. */
  takeEgress(sessionId: string): readonly BrowserEgressEntry[];
}

function defaultNetworkPolicy(input?: BrowserNetworkPolicy): BrowserNetworkPolicy {
  const egress = egressOf(input ?? {});
  if (egress.hasProxies && input?.containedProxyAttestation) {
    throw new BrowserError("ERR_PRISM_BROWSER_INPUT", "networkPolicy takes containedProxyAttestation or egress proxies, not both");
  }
  return {
    requireContainedProxy: input?.requireContainedProxy ?? true,
    egress,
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
  const vault = options.vault === undefined ? undefined : compileVault(options.vault);
  const egressLog = createEgressLog();
  assertScreenshotOptions(options.screenshot ?? {});
  const cdpMode: CdpMode = resolveCdpMode(options.cdp);
  // The page registry reads the live browser from the session registry, which needs the page registry.
  let sessions: SessionRegistry | undefined;
  const pages = createPageRegistry({ limits, cdpMode, browser: () => (sessions as SessionRegistry).browser() });
  sessions = createSessionRegistry({
    browser: options.browser,
    ...(options.relaunch ? { relaunch: options.relaunch } : {}),
    ...(options.downloads ? { downloads: options.downloads } : {}),
    limits,
    networkPolicy,
    ...(options.contextOptions ? { contextOptions: options.contextOptions } : {}),
    pages,
    egressLog,
    hasVault: vault !== undefined,
  });
  const registry = sessions;
  const queue = createActionQueue({ limits, activePageUrl: pages.activePageUrl });
  const { resolvePage, ensurePageCdp } = pages;

  /** Checks that apply to every queued call on a session: still usable, still inside the run's wall time. */
  function begin(session: BrowserSession): void {
    registry.assertUsable(session);
    chargeWallTime(session);
  }

  /** A script could return a filled secret in a form that no scrubber recognises. */
  function assertNoSecrets(session: BrowserSession): void {
    if (session.secrets.size === 0) return;
    // State saved on close can hold the secret, and then the next context starts with it.
    const until =
      session.beforeClose === undefined ? "; call browser_close to use it again" : " and in those that start from its stored state";
    throw new BrowserError("ERR_PRISM_BROWSER_POLICY", `browser_evaluate is off after a secret fill in this browser context${until}`);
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
      const session = await registry.ensure(id, {
        ...(openOptions?.caller ? { caller: openOptions.caller } : {}),
        ...(openOptions?.signal ? { signal: openOptions.signal } : {}),
      });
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
        const live = await captureAriaSnapshot(page.page, page.pageId, limits, session.secrets.scrub);
        session.snapshot = live;
        return toSnapshotResult(live);
      });
    },

    async act(owner, request, actOptions) {
      registry.assertOpen();
      // Before the queue and the budgets: a call that cannot work costs nothing.
      if (request.action === "press") assertPressKey(request.key);
      if (request.action === "screenshot") resolveScreenshotOptions(request, options.screenshot);
      const session = existingSession(owner);
      const perform = () => performAction(session, request, assertOwner(owner), actOptions ?? {});
      if (request.action === "dialog" && session.pendingDialog) {
        // The dialog blocks the page and so every queued action: answering it never waits in the queue.
        begin(session);
        return queue.answerDialog(session, actOptions?.signal, perform);
      }
      return queue.enqueue(session, actOptions?.signal, queue.actTimeoutMs(request), async () => {
        begin(session);
        return perform();
      });
    },

    async evaluate(owner, request, evalOptions) {
      registry.assertOpen();
      const session = existingSession(owner);
      return queue.enqueue(session, evalOptions?.signal, limits.actionTimeoutMs, async () => {
        begin(session);
        assertNoSecrets(session);
        const page = resolvePage(session, request.pageId);
        chargeAction(session);
        await maybeSideEffect(session, "evaluate", { pageId: page.pageId });
        const state = await ensurePageCdp(session, page);
        // Again, with nothing awaited before the script is sent: the call may have been given up while the host or the
        // browser took its time, and a secret filled since.
        throwIfAborted(evalOptions?.signal);
        registry.assertUsable(session);
        assertNoSecrets(session);
        session.evaluated = true;
        const outcome = await evaluateInPage(state.session, request, limits, evalOptions?.signal);
        return {
          pageId: page.pageId,
          url: scrubbedUrl(session, page.page),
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
          url: scrubbedUrl(session, page.page),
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

    secretNames: vault?.names ?? [],
    pendingEgress: (sessionId) => egressLog.pending(sessionId),
    takeEgress: (sessionId) => egressLog.take(sessionId),
  };

  return manager;

  async function performAction(
    session: BrowserSession,
    request: BrowserActRequest,
    owner: BrowserOwner,
    call: BrowserContextCall,
  ): Promise<BrowserActResult> {
    const { signal } = call;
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
      vault,
      owner,
      call,
      chargeAction,
      async maybeSideEffect(...asked) {
        await maybeSideEffect(...asked);
        throwIfAborted(signal);
      },
      resultFor,
      resolvePage,
      assertInputBytes,
      invalidateSnapshot,
      safeUrl: scrubbedUrl,
      resolveTargetForAction,
      navigateActive,
      goInHistory,
      assertPageWithinPolicy: pages.assertPageWithinPolicy,
      closePage: pages.closePage,
      screenshotDefaults: options.screenshot,
      ensurePageCdp,
      pageCdpIfAny,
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

  /** Every navigation to a given URL (open with one, `navigate`) comes here: the URL check runs once, before the action is charged or approved. */
  async function navigateActive(
    session: BrowserSession,
    url: string,
    signal: AbortSignal | undefined,
    navigateOptions: NavigateOptions = {},
  ): Promise<void> {
    throwIfAborted(signal);
    await assertBrowserUrlAllowed(url, session.networkPolicy).catch((error: unknown) => {
      recordNavigation(session, url, { denied: true, error: error instanceof BrowserError ? error.code : "ERR_PRISM_BROWSER_NETWORK" });
      throw error;
    });
    if (navigateOptions.chargeAction) chargeAction(session);
    await maybeSideEffect(session, "navigate", { url, pageId: navigateOptions.pageId });
    const page = resolvePage(session, navigateOptions.pageId);
    await load(session, page, url, signal, () =>
      page.page.goto(url, { timeout: limits.navigationTimeoutMs, waitUntil: "domcontentloaded" }),
    );
  }

  /**
   * `back` and `forward`. With CDP the destination is checked before the page moves; the check of every request, and of
   * the page's URL afterwards, holds in any case. False when there is no entry.
   */
  async function goInHistory(
    session: BrowserSession,
    page: ManagedPage,
    direction: HistoryDirection,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    throwIfAborted(signal);
    const readStep = () => readHistoryStep(registry.browser(), session.context, page.page, direction);
    const step = await readStep();
    if (step !== undefined && step.url === undefined) {
      chargeAction(session);
      return false;
    }
    const url = step?.url;
    if (url !== undefined) await assertHistoryUrlAllowed(session, url, direction);
    chargeAction(session);
    const shown = url === undefined ? {} : { url: session.secrets.scrub(url) };
    await maybeSideEffect(session, direction, { pageId: page.pageId, direction, ...shown });
    // A page can change its history while the host decides, and then the host approved another address.
    if (options.beforeSideEffect && url !== undefined && (await readStep())?.url !== url) {
      throw new BrowserError("ERR_PRISM_BROWSER_STATE", `the page's history changed before the move; call ${direction} again`);
    }
    return moveInHistory(session, resolvePage(session, page.pageId), direction, url, signal);
  }

  async function assertHistoryUrlAllowed(session: BrowserSession, url: string, direction: HistoryDirection): Promise<void> {
    if (isLocalDocumentUrl(url) || (await browserUrlDenyReason(url, session.networkPolicy)) === undefined) return;
    recordNavigation(session, url, { denied: true, error: "ERR_PRISM_BROWSER_POLICY" });
    throw new BrowserError("ERR_PRISM_BROWSER_POLICY", `${direction} leads to a denied destination; the page was left as it was`);
  }

  async function moveInHistory(
    session: BrowserSession,
    managed: ManagedPage,
    direction: HistoryDirection,
    url: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    const { page } = managed;
    const move = (direction === "back" ? page.goBack : page.goForward)?.bind(page);
    const waitForFunction = page.waitForFunction?.bind(page);
    if (!move || !waitForFunction) throw new BrowserError("ERR_PRISM_BROWSER", "the browser's pages cannot go back or forward");
    const before = safeUrl(page);
    const recordedBefore = egressLog.pending(session.sessionId).length;
    const timeout = limits.navigationTimeoutMs;
    let response: unknown;
    try {
      response = await load(session, managed, url, signal, async () => {
        // A page out of the back/forward cache fires no `domcontentloaded`: ask the document instead.
        const arrived = await move({ timeout, waitUntil: "commit" });
        await waitForFunction(DOM_LOADED, undefined, { timeout, polling: 50 });
        return arrived;
      }).catch(async (error: unknown) => {
        // The page can have arrived all the same, and stays readable.
        await pages.assertPageWithinPolicy(session, managed);
        throw error;
      });
    } catch (error) {
      // A page that came back without a request (from memory) was not seen by the browser's own report.
      if (isPolicyError(error) && navigationsSince(session, recordedBefore).length === 0) {
        recordNavigation(session, url ?? safeUrl(page), { denied: true, error: "ERR_PRISM_BROWSER_POLICY" });
      }
      throw error;
    }
    // Without CDP, no response and the same URL is the only sign that there was no entry. An entry with the same URL
    // looks the same.
    return url !== undefined || (response !== null && response !== undefined) || safeUrl(page) !== before;
  }

  /** Runs one load under the navigation deadline, records its failure, and checks where the page arrived. `url`: when it is known. */
  async function load(
    session: BrowserSession,
    page: ManagedPage,
    url: string | undefined,
    signal: AbortSignal | undefined,
    start: () => Promise<unknown>,
  ): Promise<unknown> {
    // The host's hook ran before this, and the call may have been aborted meanwhile.
    throwIfAborted(signal);
    const recordedBefore = egressLog.pending(session.sessionId).length;
    if (url !== undefined && session.reportedNavigation === requestUrlOf(url)) session.reportedNavigation = undefined;
    let response: unknown;
    try {
      const loading = start();
      // Playwright's goto takes no signal: race it, and on abort stop the load and leave the page as it is.
      // Half the grace of the action's own deadline, and recorded in the callback: the entry is there when the call settles.
      response = await withDeadline(loading, limits.navigationTimeoutMs + limits.closeGraceMs / 2, signal, (reason) => {
        const expired =
          reason === "abort"
            ? new BrowserError("ERR_PRISM_BROWSER", "navigation aborted; the page was left as it was")
            : new BrowserError("ERR_PRISM_BROWSER_TIMEOUT", `navigation did not settle within ${limits.navigationTimeoutMs} ms`);
        recordFailedNavigation(session, url, expired, recordedBefore);
        return expired;
      });
    } catch (error) {
      invalidateSnapshot(session);
      recordFailedNavigation(session, url, error, recordedBefore);
      if (signal?.aborted) {
        void pages.stopLoading(session, page);
        throw error;
      }
      // A refused hop (or a request over the network budget) fails the navigation as blocked-by-client.
      if (error instanceof Error && /ERR_BLOCKED_BY_CLIENT/u.test(error.message)) {
        if (blockedCode(session, limits) === "ERR_PRISM_BROWSER_LIMIT") {
          throw new BrowserError("ERR_PRISM_BROWSER_LIMIT", `maxNetworkRequests ${limits.maxNetworkRequests} exceeded`);
        }
        throw new BrowserError("ERR_PRISM_BROWSER_POLICY", "navigation reached a denied destination");
      }
      throw error;
    }
    invalidateSnapshot(session);
    await pages.assertPageWithinPolicy(session, page);
    return response;
  }

  function navigationsSince(session: BrowserSession, recordedBefore: number): readonly BrowserEgressEntry[] {
    return egressLog
      .pending(session.sessionId)
      .slice(recordedBefore)
      .filter((entry) => entry.kind === "navigation");
  }

  /** A navigation that gave no response, as the manager knows it. */
  function recordNavigation(session: BrowserSession, url: string, outcome: { denied?: true; error: string }): void {
    egressLog.record(session.sessionId, { kind: "navigation", url: auditUrl(url, session.secrets.scrub), ...outcome });
  }

  /** Records a failed load unless the browser has done so: it reports an abort late, and a page that hangs never. */
  function recordFailedNavigation(session: BrowserSession, url: string | undefined, error: unknown, recordedBefore: number): void {
    const audited = url === undefined ? undefined : auditUrl(url, session.secrets.scrub);
    const recent = navigationsSince(session, recordedBefore);
    if (recent.some((entry) => entry.kind === "navigation" && (audited === undefined || entry.url === audited))) return;
    if (url !== undefined) session.reportedNavigation = requestUrlOf(url);
    recordNavigation(
      session,
      url ?? "",
      error instanceof BrowserError ? { error: error.code } : failure(session, limits, foreignErrorText(error)),
    );
  }

  async function pageCdpIfAny(session: BrowserSession, page: ManagedPage): Promise<PlaywrightCdpSession | undefined> {
    if (cdpMode === "off" || (cdpMode === "auto" && !cdpAvailable(registry.browser(), session.context))) return undefined;
    return (await ensurePageCdp(session, page)).session;
  }

  function scrubbedUrl(session: BrowserSession, page: PlaywrightPage): string {
    return safeUrl(page, session.secrets.scrub);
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
      key?: string;
      direction?: HistoryDirection;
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
    meta: { url?: string; pageId?: string; paths?: readonly string[]; resource?: string; key?: string; direction?: HistoryDirection },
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
      ...(meta.key === undefined ? {} : { key: meta.key }),
      ...(meta.direction === undefined ? {} : { direction: meta.direction }),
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
      url: scrubbedUrl(session, page.page),
      title: "",
      pages: listPages(session),
    };
  }

  function summarizeOpen(session: BrowserSession): BrowserOpenResult {
    const page = resolvePage(session);
    return {
      sessionId: session.sessionId,
      pageId: page.pageId,
      url: scrubbedUrl(session, page.page),
      title: "",
      pages: listPages(session),
    };
  }
}

/** True once the page's `DOMContentLoaded` is over; also for a page that a browser took from its back/forward cache. */
const DOM_LOADED = `document.readyState === "complete" || performance.timing.domContentLoadedEventEnd > 0`;

function isPolicyError(error: unknown): boolean {
  return error instanceof BrowserError && error.code === "ERR_PRISM_BROWSER_POLICY";
}

/** `url` as the browser's own request reports it: normalised and without its fragment. */
function requestUrlOf(raw: string): string {
  if (!URL.canParse(raw)) return raw;
  const url = new URL(raw);
  url.hash = "";
  return url.href;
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
  return {
    sessionId: assertIdBytes("sessionId", owner.sessionId),
    runId: assertIdBytes("runId", owner.runId),
    ...(owner.ownership ? { ownership: owner.ownership } : {}),
    ...(owner.principal ? { principal: owner.principal } : {}),
  };
}

function assertIdBytes(name: string, value: string): string {
  if (typeof value !== "string" || !value || Buffer.byteLength(value, "utf8") > 256) {
    throw new BrowserError("ERR_PRISM_BROWSER_INPUT", `${name} must be a non-empty string ≤256 bytes`);
  }
  return value;
}
