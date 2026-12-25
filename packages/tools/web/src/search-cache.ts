/**
 * The session's search cache behind `web_search` (internal, not re-exported from the package entry).
 *
 * It keeps the backend's answer as it came, before the egress policy filters it: the caller filters every answer, cached or
 * not. A failed search is not kept.
 */
import type { ToolExecutionContext } from "@arnilo/prism";
import { singleLine } from "./render.js";
import { formatAge } from "./slice.js";
import type { FetchCache, SearchControls } from "./types.js";

export interface SearchCall {
  /** The backend that answers, and anything else fixed that shapes its answer. */
  readonly backend: string;
  readonly query: string;
  readonly count: number;
  readonly controls: SearchControls;
}

export interface SearchAnswer<T> {
  readonly response: T;
  /** Set when the answer came from the cache. */
  readonly cachedAgeMs?: number;
}

/** The kept answer for the same search in this session, else a new one from `search`. */
export async function cachedSearch<T extends object>(
  cache: FetchCache | undefined,
  context: ToolExecutionContext,
  call: SearchCall,
  search: () => Promise<T>,
): Promise<SearchAnswer<T>> {
  const key = searchKey(call, context.session?.ownership?.tenantId);
  const hit = cache?.readSearch?.(context.sessionId, key);
  // The key names the backend, so what it kept has that backend's shape.
  if (hit !== undefined) return { response: hit.response as T, cachedAgeMs: hit.ageMs };
  const response = await search();
  cache?.writeSearch?.(context.sessionId, key, response);
  return { response };
}

/** The text of a result list, with its age when it came from the cache. */
export function withSearchAge(text: string, cachedAgeMs: number | undefined): string {
  return cachedAgeMs === undefined ? text : `${text}\n\nThese results were cached ${formatAge(cachedAgeMs)} ago.`;
}

/** Spacing in the query and the order of domains do not change a search, so they do not change its key. */
function searchKey({ backend, query, count, controls }: SearchCall, tenantId: string | undefined): string {
  const { freshness, includeDomains = [], excludeDomains = [], country, language, offset = 0 } = controls;
  const text = singleLine(query) ?? "";
  const domains = [includeDomains, excludeDomains].map((list) => [...new Set(list)].sort());
  return JSON.stringify([backend, tenantId, text, count, freshness, ...domains, country, language, offset]);
}
