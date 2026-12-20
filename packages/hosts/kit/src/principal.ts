import type { Principal } from "@arnilo/prism";

/**
 * A collision-free string key for a principal: `${kind.length}:${kind}:${id}`. The length prefix keeps
 * `{kind:"a:b", id:"c"}` and `{kind:"a", id:"b:c"}` apart. No principal → `""`.
 */
export function principalKeyOf(principal: Principal | undefined): string {
  return principal ? `${principal.kind.length}:${principal.kind}:${principal.id}` : "";
}
