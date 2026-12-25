/**
 * The package's `web.fetch` service (internal, not re-exported from the package entry).
 */
import type { EgressPolicy } from "@arnilo/prism/net";
import { withFetchCache } from "./cache.js";
import { assertEgress } from "./egress.js";
import type { FetchCache, WebFetchAdapter, WebFetchService } from "./types.js";

/** A backend's page path: `fetch`, and `revalidate` when it has one. */
export type FetchBackend = Pick<WebFetchAdapter, "fetch" | "revalidate">;

/**
 * The backend's page path behind the session cache, with the host egress policy checked once per
 * call before the cache or the backend sees the URL.
 */
export function packageFetchService(
  service: FetchBackend,
  egress: EgressPolicy | undefined,
  cache: FetchCache,
  maxMarkdownBytes: number,
): WebFetchService {
  const { revalidate } = service;
  const guarded: FetchBackend =
    egress === undefined
      ? service
      : {
          fetch: (url, options) => {
            assertEgress(egress, url);
            return service.fetch(url, options);
          },
          ...(revalidate === undefined
            ? {}
            : {
                revalidate: (url, validators, options) => {
                  assertEgress(egress, url);
                  return revalidate.call(service, url, validators, options);
                },
              }),
        };
  return withFetchCache(guarded, cache, maxMarkdownBytes);
}
