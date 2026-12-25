/**
 * One page cache for every fetch backend: session-scoped, bounded, and in process memory only.
 *
 * `web_fetch` returns a page in slices, so a second call for the same URL in one session must not
 * pay for a second fetch. With `cache` config the page is kept for `ttlSeconds` and marked
 * `cached`; without it Prism keeps the plan 192 paging memo (10 minutes, 8 pages, no annotations)
 * through the same implementation, so there is one cache, not two. Nothing is persisted: the
 * entries live in `prism.state.agent`, which resets at package dispose, and the `session.closed`
 * hook drops a session's entries so one tenant's page never answers another session.
 *
 * A page past its TTL is not served again as it is, but one that came with an `ETag` or `Last-Modified` stays until it is
 * evicted: the backend asks the origin whether it changed, and a 304 makes the kept page fresh again. With
 * `searchTtlSeconds` the same store also keeps search answers, under their own key prefix and in the same count and bytes.
 */
import type { ToolsWebCacheConfig } from "./config.js";
import { codeOf, documentReport, pageEvidence } from "./egress-audit.js";
import { canonicalUrl } from "./normalize.js";
import { WebToolError } from "./transport.js";
import type { FetchCache, WebDocument, WebEgressReport, WebFetchAdapter, WebFetchOptions, WebValidators } from "./types.js";

/** `cache.maxEntries` default. */
export const DEFAULT_CACHE_MAX_ENTRIES = 64;
/** `cache.maxBytes` default: 16 MiB of Markdown and search answers per agent process. */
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
  /** How long a search answer stays fresh. Absent: searches are not cached. */
  readonly searchTtlMs?: number;
}

/** A page or a search answer; the key prefix says which. */
interface CacheEntry {
  readonly value: object;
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
  const searchTtl = config.searchTtlSeconds;
  if (searchTtl !== undefined && (!Number.isSafeInteger(searchTtl) || searchTtl < 1))
    throw new WebToolError("ERR_PRISM_WEB_INPUT", "cache.searchTtlSeconds must be a positive integer");
  const maxEntries = config.maxEntries ?? DEFAULT_CACHE_MAX_ENTRIES;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1)
    throw new WebToolError("ERR_PRISM_WEB_INPUT", "cache.maxEntries must be a positive integer");
  const maxBytes = config.maxBytes ?? DEFAULT_CACHE_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new WebToolError("ERR_PRISM_WEB_INPUT", "cache.maxBytes must be a positive integer");
  return {
    ttlMs: ttl * 1_000,
    maxEntries,
    maxBytes,
    annotated: true,
    ...(searchTtl === undefined ? {} : { searchTtlMs: searchTtl * 1_000 }),
  };
}

/**
 * The cache itself: one LRU map keyed by session, kind and URL (or search), bounded by count and bytes.
 * Insertion order is recency, so eviction is "delete the first key".
 */
export function createFetchCache(config: ResolvedFetchCache, now: () => number = Date.now): FetchCache {
  const entries = new Map<string, CacheEntry>();
  const keyOf = (sessionId: string, kind: "page" | "search", key: string) => `${sessionId}\u0000${kind}\u0000${key}`;
  let bytes = 0;
  const remove = (id: string): void => {
    const entry = entries.get(id);
    if (entry === undefined) return;
    entries.delete(id);
    bytes -= entry.bytes;
  };
  const store = (id: string, value: object, size: number): void => {
    remove(id);
    // An entry larger than the whole budget is fetched again rather than evicting everything else.
    if (size > config.maxBytes) return;
    entries.set(id, { value, at: now(), bytes: size });
    bytes += size;
    for (const oldest of entries.keys()) {
      if (entries.size <= config.maxEntries && bytes <= config.maxBytes) break;
      remove(oldest);
    }
  };
  /** A used entry becomes the newest one. */
  const touch = (id: string, entry: CacheEntry): void => {
    entries.delete(id);
    entries.set(id, entry);
  };
  const ageOf = (entry: CacheEntry, at: number) => Math.max(0, at - entry.at);
  const { searchTtlMs } = config;
  return {
    annotated: config.annotated,
    read(sessionId, url, at = now()) {
      if (sessionId === undefined) return undefined;
      const id = keyOf(sessionId, "page", url);
      const entry = entries.get(id);
      if (entry === undefined) return undefined;
      const document = entry.value as WebDocument;
      if (at - entry.at > config.ttlMs) {
        // Kept only while it can still save a download; `readAny` returns it.
        if (document.validators === undefined) remove(id);
        return undefined;
      }
      touch(id, entry);
      return { document, ageMs: ageOf(entry, at) };
    },
    readAny(sessionId, url) {
      const entry = sessionId === undefined ? undefined : entries.get(keyOf(sessionId, "page", url));
      return entry === undefined ? undefined : { document: entry.value as WebDocument, ageMs: ageOf(entry, now()) };
    },
    write(sessionId, url, document) {
      if (sessionId === undefined) return;
      const links = document.links?.urls.reduce((total, link) => total + link.length, 0) ?? 0;
      store(keyOf(sessionId, "page", url), document, Buffer.byteLength(document.markdown, "utf8") + links);
    },
    ...(searchTtlMs === undefined
      ? {}
      : {
          readSearch(sessionId: string, key: string) {
            const id = keyOf(sessionId, "search", key);
            const entry = entries.get(id);
            if (entry === undefined) return undefined;
            const at = now();
            if (at - entry.at > searchTtlMs) {
              remove(id);
              return undefined;
            }
            touch(id, entry);
            return { response: entry.value, ageMs: ageOf(entry, at) };
          },
          writeSearch(sessionId: string, key: string, response: object) {
            store(keyOf(sessionId, "search", key), response, Buffer.byteLength(JSON.stringify(response), "utf8"));
          },
        }),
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

/** A page fetched through one tenant's proxy never answers another tenant, even in a session id that both use. */
function tenantKey(options: WebFetchOptions | undefined): string {
  const tenantId = options?.caller?.session?.ownership?.tenantId;
  return tenantId === undefined ? "" : `\u0000tenant=${tenantId}`;
}

/** One shared fetch and how many callers still wait on it. */
interface InFlight {
  readonly promise: Promise<WebDocument>;
  readonly controller: AbortController;
  waiters: number;
}

/** What the cache needs of a backend: `fetch`, and `revalidate` when it can check a stale page. */
type CacheTarget = Pick<WebFetchAdapter, "fetch" | "revalidate">;

/**
 * Asks the origin whether the kept page still stands. The backend reports the request itself; it cannot know the size and
 * hash of a page that was not downloaded, so those are added here.
 */
async function checkAgain(
  revalidate: NonNullable<WebFetchAdapter["revalidate"]>,
  url: string,
  validators: WebValidators,
  kept: WebDocument,
  options: WebFetchOptions,
): Promise<{ readonly document: WebDocument; readonly unchanged: boolean }> {
  const { onEgress } = options;
  let reported = false;
  const report = (entry: WebEgressReport) => {
    reported = true;
    onEgress?.(entry.revalidated === true ? { ...pageEvidence(kept), ...entry } : entry);
  };
  const answer = await revalidate(url, validators, { ...options, onEgress: report });
  if (answer !== "not_modified") return { document: answer, unchanged: false };
  if (!reported) onEgress?.({ url, finalUrl: validators.url, status: 304, revalidated: true, ...pageEvidence(kept) });
  return { document: kept, unchanged: true };
}

/**
 * Decorator over anything with a `fetch`: a hit makes no request. The adapter sees the original
 * URL (so redirects and citations are unchanged); the cache is keyed by its canonical form and the
 * effective `maxBytes`. A second call for the same key while the first is pending waits on the same
 * fetch. That fetch runs on its own signal, aborted only when every waiter has aborted; one
 * caller's abort rejects that caller alone. `refresh: true` bypasses both the cache and the pending
 * fetch, and later callers wait on the refreshed one. `maxMarkdownBytes` is the adapter's ceiling. A
 * call that sends no request of its own is reported to `onEgress` as `cached`, with or without annotation.
 *
 * A stale page, or any kept page with `refresh: true`, is revalidated when it has validators and the backend can: a 304
 * stores it again with a new age. A failed check is a failed fetch; the stale page is never returned in its place.
 */
export function withFetchCache<T extends CacheTarget>(target: T, cache: FetchCache, maxMarkdownBytes?: number): T {
  // Keyed like the cache (session id + page key), so no session waits on another's fetch.
  const inflight = new Map<string, InFlight>();
  /** The request behind a miss: a check of the kept page when there is one to check, else a full fetch. */
  const load = async (sessionId: string, key: string, url: string, options: WebFetchOptions): Promise<WebDocument> => {
    const kept = target.revalidate === undefined ? undefined : cache.readAny?.(sessionId, key)?.document;
    if (target.revalidate === undefined || kept?.validators === undefined) {
      const document = await target.fetch(url, options);
      cache.write(sessionId, key, document);
      return document;
    }
    const revalidate = target.revalidate.bind(target);
    const { document, unchanged } = await checkAgain(revalidate, url, kept.validators, kept, options);
    // Written again also when unchanged: that is what makes it fresh.
    cache.write(sessionId, key, document);
    return unchanged && cache.annotated ? { ...document, cached: true, cachedAgeMs: 0, revalidated: true } : document;
  };
  const start = (id: string, request: (signal: AbortSignal) => Promise<WebDocument>): InFlight => {
    const controller = new AbortController();
    const promise = request(controller.signal);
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
  /** Wait on another call's fetch; the adapter reports to that call only, so this one is reported here. */
  const join = async (entry: InFlight, url: string, options: WebFetchOptions | undefined): Promise<WebDocument> => {
    try {
      const document = await wait(entry, options?.signal);
      options?.onEgress?.(documentReport(url, document, true));
      return document;
    } catch (error) {
      options?.onEgress?.({ url, cached: true, error: codeOf(error) });
      throw error;
    }
  };
  return {
    ...target,
    async fetch(url: string, options?: WebFetchOptions): Promise<WebDocument> {
      const sessionId = options?.sessionId;
      const canonical = sessionId === undefined ? undefined : tryCanonicalUrl(url);
      // An already-aborted caller starts nothing shared: the adapter fails it on its own signal.
      if (sessionId === undefined || canonical === undefined || options?.signal?.aborted === true) return target.fetch(url, options);
      const key = pageKey(canonical, options?.maxBytes, maxMarkdownBytes) + tenantKey(options);
      const id = `${sessionId}\u0000${key}`;
      if (options?.refresh !== true) {
        const hit = cache.read(sessionId, key);
        if (hit !== undefined) {
          options?.onEgress?.(documentReport(url, hit.document, true));
          return cache.annotated ? { ...hit.document, cached: true, cachedAgeMs: hit.ageMs } : hit.document;
        }
        const pending = inflight.get(id);
        // A fetch every waiter already left is aborting: start a new one rather than join it.
        if (pending !== undefined && !pending.controller.signal.aborted) return join(pending, url, options);
      }
      const request = (signal: AbortSignal) => load(sessionId, key, url, { ...options, signal });
      return wait(start(id, request), options?.signal);
    },
  };
}
