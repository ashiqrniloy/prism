import type { ProviderRequest } from "../contracts.js";
import type { RoutedProviderOptions, RoutedProviderRoute } from "./routed-provider.js";

/** Header names the provider owns: a caller header never sets them; an extra, route or affinity header may. */
const PROVIDER_OWNED_HEADERS = new Set(["content-type", "authorization", "x-api-key", "api-key", "anthropic-version"]);

/**
 * The request headers of one routed call, lowest to highest precedence (plan 257 Task 16): caller
 * (`request.options.headers`, minus the provider-owned names) < `extraHeaders` < resolved extra headers <
 * route headers < affinity headers < the provider's `content-type` and auth headers. Each layer replaces
 * any casing of a name it sets. Pure: the async `resolveExtraHeaders` result is passed in.
 *
 * Internal: kept out of the provider-kit barrel; tests import it from this module.
 */
export function assembleProviderHeaders(
  request: ProviderRequest,
  route: RoutedProviderRoute,
  options: Pick<RoutedProviderOptions, "extraHeaders">,
  apiKey: string | undefined,
  resolvedExtraHeaders?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(request.options?.headers ?? {})) {
    if (typeof value === "string" && !PROVIDER_OWNED_HEADERS.has(key.toLowerCase())) headers[key] = value;
  }
  const apply = (incoming: Record<string, string> | undefined): void => {
    for (const [key, value] of Object.entries(incoming ?? {})) {
      const lower = key.toLowerCase();
      for (const existing of Object.keys(headers)) {
        if (existing.toLowerCase() === lower) delete headers[existing];
      }
      headers[key] = value;
    }
  };
  apply(options.extraHeaders?.(request));
  apply(resolvedExtraHeaders);
  apply(route.headers?.(request));
  apply(route.affinity ? route.affinity(request) : (route.codec as any)?.affinity?.(request));
  apply({ "content-type": "application/json", ...providerAuthHeaders(route.auth ?? "bearer", apiKey) });
  return headers;
}

function providerAuthHeaders(auth: NonNullable<RoutedProviderRoute["auth"]>, apiKey: string | undefined): Record<string, string> {
  if (!apiKey) return {};
  if (auth === "bearer") return { authorization: `Bearer ${apiKey}` };
  if (auth === "x-api-key" || auth === "x-api-key+bearer") {
    return {
      ...(auth === "x-api-key+bearer" ? { authorization: `Bearer ${apiKey}` } : {}),
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    };
  }
  if (auth === "api-key") return { "api-key": apiKey };
  return {};
}
