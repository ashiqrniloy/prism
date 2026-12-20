import type { BrowserDownloadOptions, DownloadBudget } from "../downloads.js";
import type { ResolvedBrowserLimits } from "../limits.js";
import type { NetworkBudget } from "../network.js";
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
  BrowserTarget,
  PlaywrightBrowserContext,
  PlaywrightCdpSession,
  PlaywrightDialog,
  PlaywrightLocator,
  PlaywrightPage,
} from "../types.js";
import type { BrowserUploadOptions, UploadBudget } from "../uploads.js";

export interface ManagedPage {
  readonly pageId: string;
  readonly page: PlaywrightPage;
  readonly kind: "main" | "popup";
  closed: boolean;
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

/** Who calls the manager: the kernel-assigned session that owns the context, and the run inside it. */
export interface BrowserOwner {
  readonly sessionId: string;
  readonly runId: string;
}

/** One browser context per agent session; the run fields and budgets reset when a new run arrives. */
export interface BrowserSession {
  readonly sessionId: string;
  /** The run the per-run budgets currently count for. */
  runId: string;
  readonly context: PlaywrightBrowserContext;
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
  chargeAction(session: BrowserSession): void;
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
    },
  ): Promise<void>;
  resultFor(session: BrowserSession, action: BrowserActionName, page: ManagedPage): BrowserActResult;
  resolvePage(session: BrowserSession, pageId?: string): ManagedPage;
  assertInputBytes(value: string): void;
  invalidateSnapshot(session: BrowserSession): void;
  safeUrl(page: PlaywrightPage): string;
  resolveTargetForAction(
    session: BrowserSession,
    page: PlaywrightPage,
    target: BrowserTarget,
    snapshotId: string | undefined,
  ): Promise<PlaywrightLocator>;
  /** The one navigation path: checks the URL, charges the action when asked, runs the side-effect gate, then loads. */
  navigateActive(session: BrowserSession, url: string, signal: AbortSignal | undefined, options?: NavigateOptions): Promise<void>;
  ensurePageCdp(session: BrowserSession, page: ManagedPage): Promise<PageCdpState>;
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
