/**
 * Glob match for `applies_to`: `/` is the separator, `**` crosses directories, `*` and `?` stay inside one segment.
 * Patterns and paths are project-root-relative with no `..` (validated on write).
 */
const GLOB_PATTERN_CACHE = new Map<string, RegExp>();
/** Compile once per distinct validated glob; the cache is bounded so an import cannot grow it forever. */
function globPattern(pattern: string): RegExp {
  const cached = GLOB_PATTERN_CACHE.get(pattern);
  if (cached !== undefined) return cached;
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "*" && pattern[index + 1] === "*") {
      index += 1;
      if (pattern[index + 1] === "/") {
        index += 1;
        source += "(?:[^/]+/)*";
      } else source += ".*";
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  const compiled = new RegExp(`${source}$`);
  if (GLOB_PATTERN_CACHE.size >= 1_024) GLOB_PATTERN_CACHE.clear();
  GLOB_PATTERN_CACHE.set(pattern, compiled);
  return compiled;
}

export function globMatches(pattern: string, path: string): boolean {
  return globPattern(pattern).test(path);
}
