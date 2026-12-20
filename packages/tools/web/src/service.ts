/**
 * The package's `web.fetch` service (internal, not re-exported from the package entry).
 */
import { withFetchCache } from "./cache.js";
import type { DomainPolicy } from "./domains.js";
import type { FetchCache, WebFetchService } from "./types.js";

/**
 * The backend's page path behind the session cache, with the host domain policy checked once per
 * call before the cache or the backend sees the URL.
 */
export function packageFetchService(
  service: WebFetchService,
  domains: DomainPolicy | undefined,
  cache: FetchCache,
  maxMarkdownBytes: number,
): WebFetchService {
  const guarded: WebFetchService =
    domains === undefined
      ? service
      : {
          fetch: (url, options) => {
            domains.assert(url);
            return service.fetch(url, options);
          },
        };
  return withFetchCache(guarded, cache, maxMarkdownBytes);
}
