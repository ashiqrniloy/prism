/** The host's store for browser state: a session's context starts with what it loads and hands back what it ends with. */
import type { OwnershipScope, Principal } from "@arnilo/prism";
import type { BrowserContextClosing, BrowserContextOptions } from "./context-options.js";
import { BrowserError } from "./errors.js";
import type { BrowserStorageState } from "./types.js";

/** Name of the optional service, for `prism.services.provide`. */
export const BROWSER_STORAGE_STATE_SERVICE = "browser.storageState";

/** Whose state it is: set by the kernel when the context opens, never by the model. */
export interface BrowserStorageScope {
  readonly sessionId: string;
  readonly ownership?: OwnershipScope;
  readonly principal?: Principal;
}

/**
 * Cookies and localStorage of a session, kept by the host. The state holds login sessions: store it like a password,
 * and keep only the origins you mean to keep, because any page the session visited can have added to it.
 */
export interface BrowserStorageStateService {
  /** Called once per context. Undefined starts an empty one; a throw fails `browser_open`. */
  load(scope: BrowserStorageScope): BrowserStorageState | undefined | Promise<BrowserStorageState | undefined>;
  /** Called when the session's context closes (`browser_close`, session close, agent dispose), never after a crash. */
  save?(scope: BrowserStorageScope, state: BrowserStorageState): void | Promise<void>;
  /** Also save when the idle timer closes the context. Default false. */
  readonly saveOnEvict?: boolean;
}

/** The part of a new context's options that the service decides. `warn` gets one line without any state in it. */
export async function storageContextOptions(
  service: BrowserStorageStateService,
  scope: BrowserStorageScope,
  warn: (message: string) => void,
): Promise<BrowserContextOptions> {
  const storageState = await loadState(service, scope);
  return {
    perUser: true,
    ...(storageState === undefined ? {} : { storageState }),
    ...(service.save === undefined ? {} : { beforeClose: (closing) => saveState(service, scope, closing, warn) }),
  };
}

async function loadState(service: BrowserStorageStateService, scope: BrowserStorageScope): Promise<BrowserStorageState | undefined> {
  let state: BrowserStorageState | null | undefined;
  try {
    state = await service.load(scope);
  } catch {
    // The host's error may quote the state, and an empty context would hide that the login is missing.
    throw new BrowserError("ERR_PRISM_BROWSER", "browser.storageState failed to load; no browser context was opened");
  }
  // A string would be a file path to Playwright.
  if (state !== undefined && state !== null && typeof state !== "object") {
    throw new BrowserError("ERR_PRISM_BROWSER", "browser.storageState did not return a storage state; no browser context was opened");
  }
  return state ?? undefined;
}

async function saveState(
  service: BrowserStorageStateService,
  scope: BrowserStorageScope,
  { reason, signal, storageState }: BrowserContextClosing,
  warn: (message: string) => void,
): Promise<void> {
  if (reason === "evict" && service.saveOnEvict !== true) return;
  const lost = () => warn("browser.storageState: a session's state was not saved before closeGraceMs");
  signal.addEventListener("abort", lost, { once: true });
  try {
    const state = await storageState();
    if (!signal.aborted) await service.save?.(scope, state);
  } catch {
    if (!signal.aborted) warn("browser.storageState: saving a session's state failed");
  } finally {
    signal.removeEventListener("abort", lost);
  }
}
