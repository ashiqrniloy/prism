/**
 * How the web tools apply the host's egress policy (internal, not re-exported from the package entry).
 *
 * The kernel evaluator (`createEgressPolicy` in `@arnilo/prism/net`) only answers. These helpers turn a refusal into the
 * package's error, and drop search rows that the policy does not permit.
 */
import type { EgressPolicy } from "@arnilo/prism/net";
import { WebToolError } from "./transport.js";

/** Throws `ERR_PRISM_WEB_DOMAIN` with the policy's reason when the URL is not permitted. Without a policy nothing is refused here. */
export function assertEgress(egress: EgressPolicy | undefined, url: string): void {
  const decision = egress?.check(url);
  if (decision?.allowed === false)
    throw new WebToolError("ERR_PRISM_WEB_DOMAIN", `Host egress policy does not permit this URL: ${decision.reason}`);
}

/** Keep only permitted rows; `filtered` counts the dropped ones. */
export function filterEgress<T extends { readonly url: string }>(
  egress: EgressPolicy | undefined,
  rows: readonly T[],
): { readonly results: readonly T[]; readonly filtered: number } {
  if (egress === undefined) return { results: rows, filtered: 0 };
  const results = rows.filter((row) => egress.check(row.url).allowed);
  return { results, filtered: rows.length - results.length };
}
