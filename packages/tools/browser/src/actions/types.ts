import type { OwnershipScope, Principal } from "@arnilo/prism";
import type { BrowserContextCall, BrowserContextOptions } from "../context-options.js";
import type { BrowserDownloadOptions, DownloadBudget } from "../downloads.js";
import type { FilledSecrets } from "../filled-secrets.js";
import type { ResolvedBrowserLimits } from "../limits.js";
import type { BrowserNetworkPolicy, NetworkBudget } from "../network.js";
import type { ObservationRing } from "../observe.js";
import type { ScreenshotBudget } from "../screenshot.js";
import type { LiveSnapshot } from "../snapshot.js";
import type {
  BrowserActionName,
  BrowserActRequest,
  BrowserActResult,
  BrowserDialogInfo,
  BrowserDownloadFailure,
  BrowserDownloadInfo,
  BrowserDownloadNotice,
  BrowserScreenshotOptions,
  BrowserTarget,
  PlaywrightBrowserContext,
  PlaywrightCdpSession,
  PlaywrightDialog,
  PlaywrightLocator,
  PlaywrightPage,
} from "../types.js";
import type { BrowserUploadOptions, UploadBudget } from "../uploads.js";
import type { BrowserVault } from "../vault.js";

export interface ManagedPage {
  readonly pageId: string;
  readonly page: PlaywrightPage;
  readonly kind: "main" | "popup";
  closed: boolean;
  /** Counts up with every use in the session; the highest one is the page used last. */
  usedAt: number;
  /** Settles when the last chord with a modifier is over and the modifier is up again; never rejects. */
  heldKeys?: Promise<void>;
}

/** Per-page CDP state: session, observation ring, network/emulation controls. */
export interface PageCdpState {
  readonly session: PlaywrightCdpSession;
  readonly ring: ObservationRing;
  readonly unsubscribe: () => void;
  domainsEnabled: boolean;
  blockedPatterns: readonly string[] | undefined;
  throttled: boolean;
  emulated: boolean;
}

/**
 * Who calls the manager: the kernel-assigned session that owns the context, and the run inside it. A tool passes the
 * ownership and principal of the session too; none of it ever comes from a model argument.
 */
export interface BrowserOwner {
  readonly sessionId: string;
  readonly runId: string;
  /** Its `tenantId` selects the egress proxy, and a context opened for one tenant refuses the others. */
  readonly ownership?: OwnershipScope;
  readonly principal?: Principal;
}

/** One browser context per agent session; the run fields and budgets reset when a new run arrives. */
export interface BrowserSession {
  readonly sessionId: string;
  /** Who the context was created for. Its `runId` is the first run's; the current one is `runId` below. */
  readonly owner: BrowserOwner;
  /** The run the per-run budgets currently count for. */
  runId: string;
  readonly context: PlaywrightBrowserContext;
  /** The manager's egress policy as it applies to this session: whether it has a proxy differs per tenant. */
  readonly networkPolicy: BrowserNetworkPolicy;
  readonly createdAt: number;
  /** When the current run first used the context; `runWallTimeMs` counts from here. */
  runStartedAt: number;
  readonly pages: Map<string, ManagedPage>;
  activePageId: string | undefined;
  actionCount: number;
  popupCount: number;
  dialogCount: number;
  listenerCount: number;
  snapshot: LiveSnapshot | undefined;
  pendingDialog: PlaywrightDialog | undefined;
  /** The page that opened `pendingDialog`; the dialog goes with it. */
  dialogPageId: string | undefined;
  /** The open dialog (or one auto-dismissed and not yet reported); every result and error carries it. */
  dialogNotice: BrowserDialogInfo | undefined;
  /** Dismisses `pendingDialog` after `dialogTimeoutMs`. */
  dialogTimer: ReturnType<typeof setTimeout> | undefined;
  /** Host `beforeSideEffect` calls in flight, and their total time; the queue deadline leaves it out. */
  hostWaits: number;
  hostWaitMs: number;
  closed: boolean;
  crashed: boolean;
  queue: Promise<unknown>;
  queued: number;
  /** Last activity timestamp — read by the idle-session reaper (`idleSessionTtlMs`). */
  lastUsedAt: number;
  readonly cleanup: Array<() => void>;
  readonly networkBudget: NetworkBudget;
  readonly uploadBudget: UploadBudget;
  readonly downloadBudget: DownloadBudget;
  readonly screenshotBudget: ScreenshotBudget;
  lastDownloadId: string | undefined;
  /** Downloads quarantined, and quarantine failures, since the last `browser_act` result; drained into it. */
  readonly downloadNotices: BrowserDownloadNotice[];
  readonly downloadFailures: BrowserDownloadFailure[];
  readonly cdpPages: Map<string, PageCdpState>;
  /** Set by the redirect-hop fallback or the worker-socket detector when a page broke the egress policy; fails the running action. */
  policyViolation: string | undefined;
  /** WebSockets the route admitted and has not yet seen at `page.on("websocket")`, by URL (plan 250 Task 4). */
  readonly admittedSockets: Map<string, number>;
  /** Pages the manager is opening itself (newPage() pending); the context "page" listener skips them. */
  openingOwnPages: number;
  /** A page close a policy listener started; the action queue waits on it. */
  policyClose: Promise<void> | undefined;
  /** Vault values typed into this session's pages; every text the pages give back goes through its scrubber. */
  readonly secrets: FilledSecrets;
  /** `browser_evaluate` ran in this context, so its pages may hold the model's own script. */
  evaluated: boolean;
  /** First URL of a failed navigation the manager recorded itself; the browser's late failure event is then skipped. */
  reportedNavigation: string | undefined;
  /** The context belongs to one user and principal, not only to a tenant. */
  readonly perUser: boolean;
  readonly beforeClose: BrowserContextOptions["beforeClose"];
}

/** Options for {@link ActionContext.navigateActive}. */
export interface NavigateOptions {
  readonly pageId?: string;
  /** Charge one action against the run budget after the URL check (the `navigate` action; `open` does not). */
  readonly chargeAction?: boolean;
}

export interface ActionContext {
  readonly limits: ResolvedBrowserLimits;
  readonly downloads: BrowserDownloadOptions | undefined;
  readonly uploads: BrowserUploadOptions | undefined;
  readonly vault: BrowserVault | undefined;
  /** Who makes this call; the session's `owner` is who opened the context. */
  readonly owner: BrowserOwner;
  readonly call: BrowserContextCall;
  chargeAction(session: BrowserSession): void;
  /** Asks the host. Throws when the call was aborted meanwhile, so that nothing is sent for it. */
  maybeSideEffect(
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
      direction?: "back" | "forward";
    },
  ): Promise<void>;
  resultFor(session: BrowserSession, action: BrowserActionName, page: ManagedPage): BrowserActResult;
  resolvePage(session: BrowserSession, pageId?: string): ManagedPage;
  assertInputBytes(value: string): void;
  invalidateSnapshot(session: BrowserSession): void;
  safeUrl(session: BrowserSession, page: PlaywrightPage): string;
  resolveTargetForAction(
    session: BrowserSession,
    page: PlaywrightPage,
    target: BrowserTarget,
    snapshotId: string | undefined,
  ): Promise<PlaywrightLocator>;
  /** The one navigation path: checks the URL, charges the action when asked, runs the side-effect gate, then loads. */
  navigateActive(session: BrowserSession, url: string, signal: AbortSignal | undefined, options?: NavigateOptions): Promise<void>;
  /**
   * Moves `page` back or forward: checks the entry's URL when the browser tells it, charges the action, runs the
   * side-effect gate, then loads and checks where it arrived. False when there is no such entry.
   */
  goInHistory(session: BrowserSession, page: ManagedPage, direction: "back" | "forward", signal: AbortSignal | undefined): Promise<boolean>;
  /** Fails the action, and closes the page, when the page or a frame of it is at a denied URL. */
  assertPageWithinPolicy(session: BrowserSession, page: ManagedPage): Promise<void>;
  closePage(session: BrowserSession, page: ManagedPage): Promise<void>;
  readonly screenshotDefaults: BrowserScreenshotOptions | undefined;
  ensurePageCdp(session: BrowserSession, page: ManagedPage): Promise<PageCdpState>;
  /** The page's CDP session; undefined when CDP is off or the browser has none. With mode `"on"` a missing one is an error. */
  pageCdpIfAny(session: BrowserSession, page: ManagedPage): Promise<PlaywrightCdpSession | undefined>;
  toDownloadInfo(meta: {
    downloadId: string;
    suggestedName: string;
    bytes: number;
    sha256: string;
    mimeType?: string;
    released: boolean;
    url: string;
  }): BrowserDownloadInfo;
  throwIfAborted(signal: AbortSignal | undefined): void;
}

export type ActionHandler = (
  ctx: ActionContext,
  session: BrowserSession,
  request: BrowserActRequest,
  signal: AbortSignal | undefined,
) => Promise<BrowserActResult>;
