/**
 * One page cache for every fetch backend: session-scoped, bounded, and in process memory only.
 *
 * `web_fetch` returns a page in slices, so a second call for the same URL in one session must not
 * pay for a second fetch. With `cache` config the page is kept for `ttlSeconds` and marked
 * `cached`; without it Prism keeps the plan 192 paging memo (10 minutes, 8 pages, no annotations)
 * through the same implementation, so there is one cache, not two. Nothing is persisted: the
 * entries live in `prism.state.agent`, which resets at package dispose, and the `session.closed`
 * hook drops a session's entries so one tenant's page never answers another session.
 */
import type { ToolsWebCacheConfig } from "./config.js";
import { canonicalUrl } from "./normalize.js";
import { WebToolError } from "./transport.js";
import type { FetchCache, WebDocument, WebFetchOptions } from "./types.js";

/** `cache.maxEntries` default. */
export const DEFAULT_CACHE_MAX_ENTRIES = 64;
/** `cache.maxBytes` default: 16 MiB of Markdown per agent process. */
export const DEFAULT_CACHE_MAX_BYTES = 16 * 1024 * 1024;
/** Bytes the anonymous paging memo keeps (no host `cache` config). */
export const MEMO_MAX_BYTES = 64 * 1024 * 1024;
/** The anonymous paging memo kept when no `cache` is configured (plan 192's values). */
export const MEMO_TTL_SECONDS = 600;
export const MEMO_MAX_ENTRIES = 8;

export interface ResolvedFetchCache {
  readonly ttlMs: number;
  readonly maxEntries: number;
  readonly maxBytes: number;
  /** `false` for the implicit memo: no `cached` flag, no `refresh` argument. */
  readonly annotated: boolean;
}

interface CacheEntry {
  readonly document: WebDocument;
  readonly at: number;
  readonly bytes: number;
}

/** Validates `cache`; without it the memo defaults apply, unannotated. */
export function resolveFetchCache(config: ToolsWebCacheConfig | undefined): ResolvedFetchCache {
  if (config === undefined)
    return {
      ttlMs: MEMO_TTL_SECONDS * 1_000,
      maxEntries: MEMO_MAX_ENTRIES,
      maxBytes: MEMO_MAX_BYTES,
      annotated: false,
    };
  const ttl = config.ttlSeconds;
  // Host config: the host's value is the cap (plan 239 Task 5).
  if (!Number.isSafeInteger(ttl) || ttl < 1) throw new WebToolError("ERR_PRISM_WEB_INPUT", "cache.ttlSeconds must be a positive integer");
  const maxEntries = config.maxEntries ?? DEFAULT_CACHE_MAX_ENTRIES;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1)
    throw new WebToolError("ERR_PRISM_WEB_INPUT", "cache.maxEntries must be a positive integer");
  const maxBytes = config.maxBytes ?? DEFAULT_CACHE_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new WebToolError("ERR_PRISM_WEB_INPUT", "cache.maxBytes must be a positive integer");
  return { ttlMs: ttl * 1_000, maxEntries, maxBytes, annotated: true };
}

/**
 * The cache itself: one LRU map keyed by session and URL, bounded by count and Markdown bytes.
 * Insertion order is recency, so eviction is "delete the first key".
 */
export function createFetchCache(config: ResolvedFetchCache, now: () => number = Date.now): FetchCache {
  const entries = new Map<string, CacheEntry>();
  const key = (sessionId: string | undefined, url: string) => (sessionId === undefined ? undefined : `${sessionId}\u0000${url}`);
  let bytes = 0;
  const remove = (id: string): void => {
    const entry = entries.get(id);
    if (entry === undefined) return;
    entries.delete(id);
    bytes -= entry.bytes;
  };
  return {
    annotated: config.annotated,
    read(sessionId, url, at = now()) {
      const id = key(sessionId, url);
      if (id === undefined) return undefined;
      const entry = entries.get(id);
      if (entry === undefined) return undefined;
      if (at - entry.at > config.ttlMs) {
        remove(id);
        return undefined;
      }
      // Touch: delete and re-insert so this page is the newest entry.
      entries.delete(id);
      entries.set(id, entry);
      return { document: entry.document, ageMs: Math.max(0, at - entry.at) };
    },
    write(sessionId, url, document) {
      const id = key(sessionId, url);
      if (id === undefined) return;
      const size = Buffer.byteLength(document.markdown, "utf8");
      remove(id);
      // A page larger than the whole budget is fetched again rather than evicting everything else.
      if (size > config.maxBytes) return;
      entries.set(id, { document, at: now(), bytes: size });
      bytes += size;
      for (const oldest of entries.keys()) {
        if (entries.size <= config.maxEntries && bytes <= config.maxBytes) break;
        remove(oldest);
      }
    },
    dropSession(sessionId) {
      const prefix = `${sessionId}\u0000`;
      for (const id of [...entries.keys()]) if (id.startsWith(prefix)) remove(id);
    },
  };
}

/** The cache stores the canonical URL, never the requested one, so trailing `#fragment` is one page. */
export function tryCanonicalUrl(url: string): string | undefined {
  try {
    return canonicalUrl(url);
  } catch {
    return undefined;
  }
}

/**
 * The cache key's URL part: the canonical URL, plus the effective `maxBytes` when it lowers the
 * page. Absent and at-or-over `ceiling` (the adapter's `maxMarkdownBytes`) are the same page, so
 * the same key; without a known ceiling every explicit value is its own key.
 */
function pageKey(canonical: string, maxBytes: number | undefined, ceiling: number | undefined): string {
  if (maxBytes === undefined || (ceiling !== undefined && maxBytes >= ceiling)) return canonical;
  return `${canonical}\u0000maxBytes=${maxBytes}`;
}

/** One shared fetch and how many callers still wait on it. */
interface InFlight {
  readonly promise: Promise<WebDocument>;
  readonly controller: AbortController;
  waiters: number;
}

/**
 * Decorator over anything with a `fetch`: a hit makes no request. The adapter sees the original
 * URL (so redirects and citations are unchanged); the cache is keyed by its canonical form and the
 * effective `maxBytes`. A second call for the same key while the first is pending waits on the same
 * fetch. That fetch runs on its own signal, aborted only when every waiter has aborted; one
 * caller's abort rejects that caller alone. `refresh: true` bypasses both the cache and the pending
 * fetch, and later callers wait on the refreshed one. `maxMarkdownBytes` is the adapter's ceiling.
 */
export function withFetchCache<T extends { fetch(url: string, options?: WebFetchOptions): Promise<WebDocument> }>(
  target: T,
  cache: FetchCache,
  maxMarkdownBytes?: number,
): T {
  // Keyed like the cache (session id + page key), so no session waits on another's fetch.
  const inflight = new Map<string, InFlight>();
  const start = (id: string, sessionId: string, key: string, url: string, options: WebFetchOptions | undefined): InFlight => {
    const controller = new AbortController();
    const promise = target.fetch(url, { ...options, signal: controller.signal }).then((document) => {
      cache.write(sessionId, key, document);
      return document;
    });
    const entry: InFlight = { promise, controller, waiters: 0 };
    inflight.set(id, entry);
    const settle = () => {
      if (inflight.get(id) === entry) inflight.delete(id);
    };
    // The caught branch also keeps a fetch every waiter left from becoming an unhandled rejection.
    promise.then(settle, settle);
    return entry;
  };
  const wait = (entry: InFlight, signal: AbortSignal | undefined): Promise<WebDocument> => {
    entry.waiters += 1;
    // A caller without a signal never leaves, so the shared fetch always runs to the end for it.
    if (signal === undefined) return entry.promise;
    return new Promise<WebDocument>((resolve, reject) => {
      const leave = () => {
        entry.waiters -= 1;
        if (entry.waiters === 0) entry.controller.abort(signal.reason);
        reject(new WebToolError("ERR_PRISM_WEB_ABORTED", "web fetch aborted"));
      };
      signal.addEventListener("abort", leave, { once: true });
      entry.promise.then(
        (document) => {
          signal.removeEventListener("abort", leave);
          resolve(document);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", leave);
          reject(error);
        },
      );
    });
  };
  return {
    ...target,
    async fetch(url: string, options?: WebFetchOptions): Promise<WebDocument> {
      const sessionId = options?.sessionId;
      const canonical = sessionId === undefined ? undefined : tryCanonicalUrl(url);
      // An already-aborted caller starts nothing shared: the adapter fails it on its own signal.
      if (sessionId === undefined || canonical === undefined || options?.signal?.aborted === true) return target.fetch(url, options);
      const key = pageKey(canonical, options?.maxBytes, maxMarkdownBytes);
      const id = `${sessionId}\u0000${key}`;
      if (options?.refresh !== true) {
        const hit = cache.read(sessionId, key);
        if (hit !== undefined) {
          return cache.annotated ? { ...hit.document, cached: true, cachedAgeMs: hit.ageMs } : hit.document;
        }
        const pending = inflight.get(id);
        // A fetch every waiter already left is aborting: start a new one rather than join it.
        if (pending !== undefined && !pending.controller.signal.aborted) return wait(pending, options?.signal);
      }
      return wait(start(id, sessionId, key, url, options), options?.signal);
    },
  };
}
