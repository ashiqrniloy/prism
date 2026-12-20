/** The export conditions `importDefinition` accepts, in no particular order: the map's own key order picks the branch. */
export const DEFINITION_CONDITIONS: readonly string[] = ["bun", "node", "require", "default", "node-addons"];

/**
 * Resolves a package `exports` field for one subpath (`undefined` is the root, `"."`) the way Node does:
 * an exact key wins, else the `*` pattern with the longest prefix (then the longest key); condition
 * objects take the first key, in map order, that is in `conditions`; arrays are flattened as fallbacks;
 * `null` blocks. Returns the target paths (each `*` replaced by the matched part), or `[]` when the
 * subpath is not exported. A package without `exports` returns `[]` too; the caller decides what that means.
 */
export function resolvePackageExport(
  pkgJson: { readonly exports?: unknown },
  subpath: string | undefined,
  conditions: readonly string[] = DEFINITION_CONDITIONS,
): string[] {
  const exports = pkgJson.exports;
  let target: unknown = exports;
  let wildcard: string | undefined;
  if (exports && typeof exports === "object" && !Array.isArray(exports) && Object.keys(exports).some((key) => key.startsWith("."))) {
    const key = subpath === undefined ? "." : `./${subpath}`;
    const map = exports as Record<string, unknown>;
    const pattern = Object.keys(map)
      .filter((candidate) => {
        const star = candidate.indexOf("*");
        return (
          star >= 0 &&
          key.startsWith(candidate.slice(0, star)) &&
          key.endsWith(candidate.slice(star + 1)) &&
          key.length >= candidate.length - 1
        );
      })
      .sort((a, b) => b.indexOf("*") - a.indexOf("*") || b.length - a.length)[0];
    target = Object.hasOwn(map, key) ? map[key] : pattern !== undefined ? map[pattern] : undefined;
    if (!Object.hasOwn(map, key) && pattern !== undefined) {
      wildcard = key.slice(pattern.indexOf("*"), key.length - (pattern.length - pattern.indexOf("*") - 1));
    }
  } else if (subpath !== undefined) target = undefined;
  const targets = (value: unknown): string[] | undefined => {
    if (typeof value === "string") return [wildcard === undefined ? value : value.replaceAll("*", wildcard)];
    if (Array.isArray(value)) return value.flatMap((branch) => targets(branch) ?? []);
    if (value && typeof value === "object") {
      for (const [condition, branch] of Object.entries(value)) {
        if (conditions.includes(condition)) {
          const selected = targets(branch);
          if (selected !== undefined) return selected;
        }
      }
    }
    return value === null ? [] : undefined;
  };
  return targets(target) ?? [];
}
