export type { BrowserOwner } from "./actions/types.js";
export {
  type CdpExceptionDetails,
  type CdpMode,
  type CdpRemoteObject,
  type CdpRuntimeEvaluateResponse,
  cdpAvailable,
  cdpEmulationClearDeviceMetrics,
  cdpEmulationSetDeviceMetrics,
  cdpEmulationSetUserAgent,
  cdpNetworkEmulateConditions,
  cdpNetworkEnable,
  cdpNetworkSetBlockedUrls,
  cdpRuntimeEnable,
  cdpRuntimeEvaluate,
  createPageCdpSession,
  resolveCdpMode,
} from "./cdp.js";
export {
  type BrowserCheckpoint,
  type BrowserCheckpointInput,
  type BrowserCheckpointLedger,
  type BrowserCheckpointLimitOptions,
  type BrowserCheckpointLimits,
  createBrowserCheckpointLedger,
  DEFAULT_MAX_CHECKPOINT_URL_BYTES,
  DEFAULT_MAX_CHECKPOINTS_PER_RUN,
  DEFAULT_MAX_DOMAIN_STATE_HASH_BYTES,
  DEFAULT_MAX_HOST_DATA_REF_BYTES,
  resolveBrowserCheckpointLimits,
} from "./checkpoint.js";
export type {
  BrowserContextCall,
  BrowserContextClosing,
  BrowserContextOptions,
  BrowserContextOptionsProvider,
  BrowserContextRequest,
} from "./context-options.js";
export {
  type BrowserDownloadOptions,
  cleanupDownloads,
  createDownloadBudget,
  type DownloadBudget,
  type DownloadMetadata,
  quarantineDownload,
  releaseDownload,
  sanitizeDownloadName,
} from "./downloads.js";
export type { BrowserDownloadEntry, BrowserEgressDropped, BrowserEgressEntry, BrowserNavigationEntry } from "./egress-log.js";
export { BrowserError, type BrowserErrorCode } from "./errors.js";
export { boundedJson, type EvaluateBounds, type EvaluateOutcome, evaluateInPage } from "./evaluate.js";
export {
  type BrowserLimitOptions,
  DEFAULT_ACTION_TIMEOUT_MS,
  DEFAULT_BROWSER_LIMITS,
  DEFAULT_CLOSE_GRACE_MS,
  DEFAULT_IDLE_SESSION_TTL_MS,
  DEFAULT_MAX_ACTION_INPUT_BYTES,
  DEFAULT_MAX_ACTIONS,
  DEFAULT_MAX_BLOCKED_URL_PATTERNS,
  DEFAULT_MAX_CONSOLE_ENTRIES,
  DEFAULT_MAX_DIALOGS,
  DEFAULT_MAX_DOWNLOAD_AGGREGATE_BYTES,
  DEFAULT_MAX_DOWNLOAD_BYTES,
  DEFAULT_MAX_DOWNLOADS,
  DEFAULT_MAX_EVALUATE_RESULT_BYTES,
  DEFAULT_MAX_LISTENERS,
  DEFAULT_MAX_NETWORK_REQUESTS,
  DEFAULT_MAX_PAGES,
  DEFAULT_MAX_POPUPS,
  DEFAULT_MAX_QUEUED_ACTIONS,
  DEFAULT_MAX_REDIRECTS_PER_REQUEST,
  DEFAULT_MAX_SCREENSHOT_BYTES,
  DEFAULT_MAX_SCREENSHOT_MEGAPIXELS,
  DEFAULT_MAX_SCREENSHOTS,
  DEFAULT_MAX_SNAPSHOT_BYTES,
  DEFAULT_MAX_SNAPSHOT_DEPTH,
  DEFAULT_MAX_SNAPSHOT_REFS,
  DEFAULT_MAX_UPLOAD_AGGREGATE_BYTES,
  DEFAULT_MAX_UPLOAD_BYTES,
  DEFAULT_MAX_UPLOADS,
  DEFAULT_MAX_WEBSOCKETS,
  DEFAULT_NAVIGATION_TIMEOUT_MS,
  DEFAULT_RUN_WALL_TIME_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  HARD_MAX_DEVICE_SCALE_FACTOR,
  HARD_MAX_EMULATE_DIMENSION,
  HARD_MAX_EMULATE_UA_BYTES,
  HARD_MAX_THROTTLE_KBPS,
  HARD_MAX_THROTTLE_LATENCY_MS,
  type ResolvedBrowserLimits,
  resolveBrowserLimits,
} from "./limits.js";
export { type BrowserManager, type CreateBrowserManagerOptions, createBrowserManager } from "./manager.js";
export {
  assertBrowserUrlAllowed,
  type BrowserNetworkPolicy,
  type BrowserUrlDecision,
  classifyBrowserUrl,
  createNetworkBudget,
  installNetworkRouting,
  type NetworkBudget,
} from "./network.js";
export { createObservationRing, installCdpObservation, type ObservationRing } from "./observe.js";
export {
  type BrowserEffectClass,
  type BrowserOperationClass,
  type BrowserRisk,
  classifyBrowserOperation,
  classifyBrowserToolEffect,
  isSideEffectAction,
} from "./policy.js";
export {
  type CaptureScreenshotOptions,
  captureBoundedScreenshot,
  createScreenshotBudget,
  type ScreenshotBudget,
  type ScreenshotResult,
} from "./screenshot.js";
export {
  createSharedSandboxBrowserOptions,
  type SharedSandboxBrowserAlignment,
  type SharedSandboxBrowserOptions,
} from "./shared-sandbox.js";
export { captureAriaSnapshot, createSnapshotId, type LiveSnapshot, toSnapshotResult } from "./snapshot.js";
export { BROWSER_STORAGE_STATE_SERVICE, type BrowserStorageScope, type BrowserStorageStateService } from "./storage-state.js";
export {
  assertValidRef,
  normalizeTarget,
  parseSnapshotRefs,
  requireUniqueLocator,
  resolveTargetLocator,
} from "./targets.js";
export { type BrowserToolsOptions, createBrowserTools, getBrowserManagerFromTools } from "./tools.js";
export type {
  BrowserActionName,
  BrowserActRequest,
  BrowserActResult,
  BrowserCdpOptions,
  BrowserDialogInfo,
  BrowserDownloadFailure,
  BrowserDownloadInfo,
  BrowserDownloadNotice,
  BrowserEvaluateRequest,
  BrowserEvaluateResult,
  BrowserObserveResult,
  BrowserOpenResult,
  BrowserPageInfo,
  BrowserScreenshotOptions,
  BrowserSnapshotResult,
  BrowserStorageState,
  BrowserTarget,
  CdpConsoleEntry,
  CdpNetworkEntry,
  PlaywrightBrowser,
  PlaywrightBrowserContext,
  PlaywrightCdpSession,
  PlaywrightDialog,
  PlaywrightDownload,
  PlaywrightElementHandle,
  PlaywrightFrame,
  PlaywrightLocator,
  PlaywrightPage,
  PlaywrightRequest,
  PlaywrightResponse,
  PlaywrightRoute,
  PlaywrightWebSocket,
  PlaywrightWebSocketRoute,
  SnapshotRefInfo,
} from "./types.js";
export {
  type ApprovedUploadFile,
  approveUploadPaths,
  type BrowserUploadOptions,
  createUploadBudget,
  resolveUploadCandidate,
  type UploadBudget,
} from "./uploads.js";

export type { BrowserVaultEntry, BrowserVaultOptions, BrowserVaultRequest } from "./vault.js";

export const packageName = "@arnilo/prism-tools/browser";
