/**
 * What a session's pages reached: one entry per top-level navigation and per quarantined download, kept until the
 * next tool result and the package's audit events take it. Subresources and frames are not listed.
 */
import { stripUrl } from "../../research/src/urls.js";
import { remember } from "../../work/src/connectors/bounded-map.js";
import type { BrowserSession } from "./actions/types.js";
import type { ResolvedBrowserLimits } from "./limits.js";
import type { PlaywrightRequest, PlaywrightResponse } from "./types.js";

/** A top-level navigation: `browser_open`, `navigate`, a click or script that navigates, or a popup. */
export interface BrowserNavigationEntry {
  readonly kind: "navigation";
  /** The first URL of the chain. User info, fragment and credential-like query parameters are left out of every URL. */
  readonly url: string;
  readonly finalUrl?: string;
  /** The URL of each followed redirect, in order; the last one equals `finalUrl`. */
  readonly redirects?: readonly string[];
  readonly status?: number;
  /** The egress policy or the request budget refused it. For a refused redirect, `finalUrl` is the page that sent it. */
  readonly denied?: true;
  /** A code of this package, or Chromium's `net::ERR_…` name; never page text. */
  readonly error?: string;
  readonly at: string;
}

/** A download that was quarantined, or that failed on the way there (`error`). */
export interface BrowserDownloadEntry {
  readonly kind: "download";
  readonly url: string;
  /** The sanitised file name (chosen by the page). */
  readonly name: string;
  readonly downloadId?: string;
  readonly bytes?: number;
  readonly sha256?: string;
  readonly contentType?: string;
  readonly error?: string;
  readonly at: string;
}

/** Entries lost because nothing took them in time. */
export interface BrowserEgressDropped {
  readonly kind: "dropped";
  readonly count: number;
  readonly at: string;
}

export type BrowserEgressEntry = BrowserNavigationEntry | BrowserDownloadEntry | BrowserEgressDropped;

/** Entries one session can hold; a page can navigate itself in a loop. The oldest stay: they are the ones the model asked for. */
const MAX_PENDING_ENTRIES = 256;
/** Pages choose their URLs, so the recorded form is bounded. */
const MAX_AUDIT_URL_CHARS = 2_048;

type Unstamped<T> = T extends unknown ? Omit<T, "at"> : never;

export interface EgressLog {
  record(sessionId: string, entry: Unstamped<BrowserNavigationEntry | BrowserDownloadEntry>): void;
  /** The entries not taken yet, without taking them. */
  pending(sessionId: string): readonly BrowserEgressEntry[];
  take(sessionId: string): readonly BrowserEgressEntry[];
}

interface Held {
  readonly entries: BrowserEgressEntry[];
  dropped: number;
}

/** Keyed by session id and not kept on the session: the entries outlive a context that `browser_close` closes. */
export function createEgressLog(): EgressLog {
  const held = new Map<string, Held>();
  const now = () => new Date().toISOString();
  const pending = (sessionId: string): readonly BrowserEgressEntry[] => {
    const found = held.get(sessionId);
    if (found === undefined) return [];
    return found.dropped === 0 ? [...found.entries] : [...found.entries, { kind: "dropped", count: found.dropped, at: now() }];
  };
  return {
    pending,
    take(sessionId) {
      const entries = pending(sessionId);
      held.delete(sessionId);
      return entries;
    },
    record(sessionId, entry) {
      const found = held.get(sessionId) ?? { entries: [], dropped: 0 };
      if (found.entries.length < MAX_PENDING_ENTRIES) found.entries.push({ ...entry, at: now() });
      else found.dropped += 1;
      remember(held, sessionId, found);
    },
  };
}

/** Parameters that look like a credential. The kernel's redactor knows only values it resolved, in their literal form. */
const CREDENTIAL_PARAMETER =
  /token|secret|passw|pwd|credential|signature|authorization|apikey|accesskeyid|jwt|session|(?:^|[-_.])(?:auth|code|key|otp|pass|sid|sig)(?:$|[-_.])/iu;

/** `raw` as the audit trail stores it. `scrub` removes the session's filled secrets, which a GET form puts in its URL. */
export function auditUrl(raw: string, scrub: (text: string) => string): string {
  const names = URL.canParse(raw) ? [...new URL(raw).searchParams.keys()].filter((name) => CREDENTIAL_PARAMETER.test(name)) : [];
  const url = stripUrl(raw, names);
  if (url === undefined) return "[not an http(s) URL]";
  const clean = scrub(url);
  return clean.length > MAX_AUDIT_URL_CHARS ? `${clean.slice(0, MAX_AUDIT_URL_CHARS)}…` : clean;
}

/** Which rule stopped a request that Chromium reports as blocked by the client. */
export function blockedCode(
  session: BrowserSession,
  limits: ResolvedBrowserLimits,
): "ERR_PRISM_BROWSER_LIMIT" | "ERR_PRISM_BROWSER_POLICY" {
  return session.networkBudget.requestCount >= limits.maxNetworkRequests ? "ERR_PRISM_BROWSER_LIMIT" : "ERR_PRISM_BROWSER_POLICY";
}

/** Listeners {@link watchNavigations} attaches to a context. */
export const NAVIGATION_LISTENERS = 2;

/**
 * Records every settled top-level navigation of a context. On the context and not on each page: a popup's first
 * response comes before its page is known.
 */
export function watchNavigations(session: BrowserSession, log: EgressLog, limits: ResolvedBrowserLimits): () => void {
  const answered = new WeakSet<PlaywrightRequest>();
  const onResponse = (response: PlaywrightResponse) => {
    const request = response.request();
    if (session.closed || !isTopLevelNavigation(request)) return;
    const status = response.status();
    // A followed redirect is part of the chain of the response that ends it.
    if (status >= 300 && status <= 399 && response.headers?.().location !== undefined) return;
    answered.add(request);
    log.record(session.sessionId, { ...navigationChain(session, request), status });
  };
  const onFailed = (request: PlaywrightRequest) => {
    // A navigation that turns into a download fails after its response.
    if (session.closed || !isTopLevelNavigation(request) || answered.has(request)) return;
    const chain = chainUrls(request);
    if (session.reportedNavigation !== undefined && session.reportedNavigation === chain[0]) {
      session.reportedNavigation = undefined;
      return;
    }
    log.record(session.sessionId, { ...navigationChain(session, request), ...failure(session, limits, request.failure?.()?.errorText) });
  };
  session.context.on("response", onResponse);
  session.context.on("requestfailed", onFailed);
  return () => {
    session.context.off?.("response", onResponse as never);
    session.context.off?.("requestfailed", onFailed as never);
  };
}

/** The outcome of a failed request, from the error text of the browser. */
export function failure(
  session: BrowserSession,
  limits: ResolvedBrowserLimits,
  text = "",
): { readonly denied?: true; readonly error: string } {
  if (/ERR_BLOCKED_BY_CLIENT/u.test(text)) return { denied: true, error: blockedCode(session, limits) };
  return { error: /net::ERR_\w+/u.exec(text)?.[0] ?? "ERR_PRISM_BROWSER" };
}

function isTopLevelNavigation(request: PlaywrightRequest): boolean {
  if (request.isNavigationRequest?.() !== true) return false;
  try {
    return (request.frame?.()?.parentFrame?.() ?? null) === null;
  } catch {
    return true; // Playwright throws for a popup's first request: its frame is not known yet
  }
}

/** Raw URLs, the first request first. */
function chainUrls(request: PlaywrightRequest): string[] {
  const urls: string[] = [];
  for (let at: PlaywrightRequest | null = request; at !== null; at = at.redirectedFrom?.() ?? null) urls.unshift(at.url());
  return urls;
}

function navigationChain(session: BrowserSession, request: PlaywrightRequest) {
  const urls = chainUrls(request).map((url) => auditUrl(url, session.secrets.scrub));
  const redirects = urls.slice(1);
  return {
    kind: "navigation" as const,
    url: urls[0] ?? "",
    finalUrl: urls.at(-1) ?? "",
    ...(redirects.length > 0 ? { redirects } : {}),
  };
}
