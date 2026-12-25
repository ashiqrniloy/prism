/** A new session's state, and who may use it. */
import type { BrowserOwner, BrowserSession } from "./actions/types.js";
import type { BrowserContextOptions } from "./context-options.js";
import { createDownloadBudget } from "./downloads.js";
import { BrowserError } from "./errors.js";
import { createFilledSecrets } from "./filled-secrets.js";
import { type BrowserNetworkPolicy, createNetworkBudget } from "./network.js";
import { createScreenshotBudget } from "./screenshot.js";
import type { PlaywrightBrowserContext } from "./types.js";
import { createUploadBudget } from "./uploads.js";

export interface NewSessionInput {
  readonly owner: BrowserOwner;
  readonly context: PlaywrightBrowserContext;
  readonly networkPolicy: BrowserNetworkPolicy;
  readonly options: BrowserContextOptions;
  /** The manager has a vault: what it fills belongs to the user it was resolved for. */
  readonly hasVault: boolean;
  /** Secrets that `options.storageState` may hold, because they were filled before it was saved. */
  readonly storedSecrets: Iterable<string>;
}

export function newSession({ owner, context, networkPolicy, options, hasVault, storedSecrets }: NewSessionInput): BrowserSession {
  const now = Date.now();
  return {
    sessionId: owner.sessionId,
    owner,
    runId: owner.runId,
    context,
    networkPolicy,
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
    dialogPageId: undefined,
    dialogNotice: undefined,
    dialogTimer: undefined,
    hostWaits: 0,
    hostWaitMs: 0,
    closed: false,
    crashed: false,
    queue: Promise.resolve(),
    queued: 0,
    lastUsedAt: now,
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
    secrets: createFilledSecrets(options.storageState === undefined ? [] : storedSecrets),
    evaluated: false,
    reportedNavigation: undefined,
    perUser: options.perUser ?? (hasVault || options.storageState !== undefined),
    beforeClose: options.beforeClose,
  };
}

/** A context keeps the proxy of the tenant it was made for, so a run of another tenant must not use it. */
export function assertSameTenant(created: BrowserOwner, owner: BrowserOwner): void {
  if (created.ownership?.tenantId === owner.ownership?.tenantId) return;
  throw openedForAnother("tenant");
}

/** The same, and for the user and principal too when the context holds one user's logins. */
export function assertSameOwner(session: BrowserSession, owner: BrowserOwner): void {
  assertSameTenant(session.owner, owner);
  if (session.perUser && userKey(session.owner) !== userKey(owner)) throw openedForAnother("user");
}

/** Who the owner is, tenant included. All sessions without an ownership and a principal count as one user. */
function userKey({ ownership, principal }: BrowserOwner): string {
  return JSON.stringify(
    [ownership?.tenantId, ownership?.accountId, ownership?.userId, principal?.kind, principal?.id].map((part) => part ?? null),
  );
}

function openedForAnother(who: "tenant" | "user"): BrowserError {
  return new BrowserError(
    "ERR_PRISM_BROWSER_STATE",
    `the browser context of this session was opened for another ${who}; call browser_close, then browser_open`,
  );
}
