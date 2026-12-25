/**
 * Matcher compilation.
 *
 * Claude uses a hybrid: a pattern drawn only from letters, digits, `_`, `-`,
 * space, `,`, and `|` is a literal selector (pipe/comma separated alternatives),
 * anything else is an unanchored JavaScript regular expression. Codex patterns are
 * always regexes, and they fall into that branch too because a real pattern carries
 * metacharacters. Neither supports `$1` capture substitution — there is no
 * substitution step here.
 */
import { HooksConfigError } from "./schema.js";

const LITERAL_PATTERN = /^[A-Za-z0-9_\- ,|]+$/;

/** Compile a matcher into a predicate. Absent/`*` matches everything. */
export function compileMatcher(matcher: string | undefined): (candidate: string) => boolean {
  if (matcher === undefined || matcher.trim() === "" || matcher === "*") return () => true;
  const alternatives = literalAlternatives(matcher);
  if (alternatives !== undefined) return (candidate) => alternatives.includes(candidate);
  let regex: RegExp;
  try {
    regex = new RegExp(matcher);
  } catch {
    throw new HooksConfigError(`matcher ${JSON.stringify(matcher)} is not a valid regular expression`);
  }
  return (candidate) => regex.test(candidate);
}

/**
 * Claude Code tool names for Prism tools, so a hooks file written for Claude matches Prism calls. A call is matched
 * against its own name and every alias here. Arguments keep Prism's keys (`path`, not `file_path`).
 */
export const CLAUDE_TOOL_ALIASES: Readonly<Record<string, readonly string[]>> = {
  shell: ["Bash"],
  read: ["Read"],
  write: ["Write"],
  edit: ["Edit", "MultiEdit"],
  apply_patch: ["Edit", "MultiEdit", "Write"],
  rename_symbol: ["Edit"],
  notebook_edit: ["NotebookEdit"],
  glob: ["Glob"],
  grep: ["Grep"],
  web_fetch: ["WebFetch"],
  web_crawl: ["WebFetch"],
  web_search: ["WebSearch"],
  delegate: ["Task"],
};

/** The names a tool call is matched against: the Prism name, then its Claude aliases. */
export function toolMatchNames(name: string): readonly string[] {
  const aliases = Object.hasOwn(CLAUDE_TOOL_ALIASES, name) ? CLAUDE_TOOL_ALIASES[name] : undefined;
  return aliases === undefined ? [name] : [name, ...aliases];
}

/** The literal alternatives of a literal matcher; `undefined` for an absent, `*`, or regex matcher. */
export function literalAlternatives(matcher: string | undefined): readonly string[] | undefined {
  if (matcher === undefined || matcher.trim() === "" || matcher === "*" || !LITERAL_PATTERN.test(matcher)) return undefined;
  return matcher
    .split(/[|,]/)
    .map((part) => part.trim())
    .filter((part) => part !== "");
}
