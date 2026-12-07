import type { JsonObject } from "@arnilo/prism";
import type { GuardrailRule } from "../contracts.js";
import { normalizeForScan } from "../normalize.js";
import type { GuardrailPackDefinition } from "./types.js";

/**
 * The command's segments, each a list of words. A linear scan (plan 244 Task 4): segments split at
 * `;`, `&` (and `&&`), `|` (and `||`), newline, backtick, and `$(`, `<(`, `>(`. Words split at
 * whitespace and lose quotes and backslashes (the shell drops them too: `\rm`, `r''m`, `"-rf"`), and
 * leading `(`/`{` and trailing `)`/`}` (subshells and groups).
 */
function commandSegments(command: string): readonly (readonly string[])[] {
  const text = normalizeForScan(command).text;
  const segments: string[][] = [];
  let words: string[] = [];
  let wordStart = -1;
  let dirty = false;
  const endWord = (index: number) => {
    if (wordStart === -1) return;
    const word = text.slice(wordStart, index);
    // Most words hold no quote, backslash, or bracket: clean only the ones that do.
    const cleaned = dirty
      ? word
          .replace(/["'\\]/g, "")
          .replace(/^[({]+/, "")
          .replace(/[)}]+$/, "")
      : word;
    if (cleaned) words.push(cleaned);
    wordStart = -1;
    dirty = false;
  };
  const endSegment = (index: number) => {
    endWord(index);
    if (words.length > 0) segments.push(words);
    words = [];
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === ";" || char === "&" || char === "|" || char === "\n" || char === "`") endSegment(index);
    else if ((char === "$" || char === "<" || char === ">") && text[index + 1] === "(") {
      endSegment(index);
      index += 1;
    } else if (char === " " || char === "\t" || char === "\r") endWord(index);
    else {
      if (wordStart === -1) wordStart = index;
      if (char === '"' || char === "'" || char === "\\" || char === "(" || char === ")" || char === "{" || char === "}") dirty = true;
    }
  }
  endSegment(text.length);
  return segments;
}

function commandName(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1);
}

/** A long option or an unambiguous GNU-style abbreviation of it (`--rec` for `--recursive`). */
function longOption(word: string, option: string): boolean {
  return word.length >= 3 && option.startsWith(word);
}

/**
 * `rm` (any path prefix) with a recursive and a force flag, in any order or bundle. One pass: each `rm`
 * word starts a fresh flag set, so `rm -r a rm -f b` is two plain deletes.
 */
function recursiveForceDelete(words: readonly string[]): boolean {
  let inRm = false;
  let recursive = false;
  let force = false;
  for (const word of words) {
    if (commandName(word) === "rm") {
      inRm = true;
      recursive = false;
      force = false;
      continue;
    }
    if (!inRm) continue;
    if (word === "--") inRm = false;
    else if (word.startsWith("--")) {
      if (longOption(word, "--recursive")) recursive = true;
      else if (longOption(word, "--force")) force = true;
    } else if (/^-[A-Za-z]+$/.test(word)) {
      if (word.includes("r") || word.includes("R")) recursive = true;
      if (word.includes("f")) force = true;
    }
    if (recursive && force) return true;
  }
  return false;
}

/** `find` with `-delete`, or with `-exec`/`-execdir`/`-ok`/`-okdir` running `rm`. */
function findDelete(words: readonly string[]): boolean {
  const start = words.findIndex((word) => commandName(word) === "find");
  if (start === -1) return false;
  for (let index = start + 1; index < words.length; index += 1) {
    const word = words[index] as string;
    if (word === "-delete") return true;
    if (/^-(?:exec|execdir|ok|okdir)$/.test(word) && commandName(words[index + 1] ?? "") === "rm") return true;
  }
  return false;
}

/** `git … push` with `--force`, `--force-with-lease`, a short `-f` (any bundle), or a `+<ref>` refspec. */
function forcePush(words: readonly string[]): boolean {
  const git = words.findIndex((word) => commandName(word) === "git");
  if (git === -1) return false;
  const push = words.indexOf("push", git + 1);
  if (push === -1) return false;
  for (let index = push + 1; index < words.length; index += 1) {
    const word = words[index] as string;
    if (word === "--force" || word.startsWith("--force-with-lease")) return true;
    if (/^-[A-Za-z]+$/.test(word) && word.includes("f")) return true;
    if (word.length > 1 && word.startsWith("+")) return true;
  }
  return false;
}

/** `mkfs` (any variant), or `dd` writing to a device. */
function deviceOverwrite(words: readonly string[]): boolean {
  const dd = words.findIndex((word) => commandName(word) === "dd");
  if (dd !== -1 && words.slice(dd + 1).some((word) => word.startsWith("of=/dev/"))) return true;
  return words.some((word) => /^mkfs(?:\.\w+)?$/.test(commandName(word)));
}

/** SQL that drops or empties a table, database, or schema. Linear: one literal start per match. */
const DESTRUCTIVE_SQL = /\b(?:drop\s+(?:table|database|schema)|truncate(?:\s+table)?\s+[\w"`[])/i;

function onSegments(test: (words: readonly string[]) => boolean) {
  return (args: JsonObject): boolean => {
    const command = args.command;
    return typeof command === "string" && commandSegments(command).some(test);
  };
}

/** Shell commands that destroy data or history. Denies `--force-with-lease` too: both rewrite remote history. */
const DESTRUCTIVE_COMMANDS: readonly GuardrailRule[] = [
  { id: "no-recursive-force-delete", deny: onSegments(recursiveForceDelete), reason: "Recursive force delete is not allowed" },
  { id: "no-find-delete", deny: onSegments(findDelete), reason: "Deleting files with find is not allowed" },
  { id: "no-force-push", deny: onSegments(forcePush), reason: "Force push is not allowed" },
  {
    id: "no-destructive-sql",
    deny: (args) => typeof args.command === "string" && DESTRUCTIVE_SQL.test(normalizeForScan(args.command).text),
    reason: "Destructive SQL is not allowed",
  },
  { id: "no-device-overwrite", deny: onSegments(deviceOverwrite), reason: "Raw device overwrite is not allowed" },
];

/** Canned destructive shell/SQL rules on the `shell` tool's `command` argument. */
export const destructiveCommandsPack: GuardrailPackDefinition = {
  id: "destructive-commands",
  version: 1,
  description:
    "Blocks destructive shell and SQL commands (recursive force delete, find -delete, force push, drop or truncate, device overwrite).",
  build() {
    return { rules: DESTRUCTIVE_COMMANDS.map((rule) => ({ ...rule, tool: "shell" })) };
  },
};
