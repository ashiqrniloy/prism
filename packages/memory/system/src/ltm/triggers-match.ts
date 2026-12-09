/**
 * The one trigger matcher (plan 220 Task 4, design §5.6.2): firing and plan 221's Sleep acquisition share it.
 *
 * Every match form is literal, so a person can predict and audit what a trigger fires on:
 * - **`tool.call`:** a tool name and/or a bounded glob over the call's top-level string arguments;
 * - **`tool.result`:** an error-signature hash of a failed result's normalised text, with an optional tool name;
 * - **`user-turn`:** an exact phrase, case-folded, on word boundaries;
 * - **`path`:** project-relative path globs, the ones path notes use.
 *
 * A glob knows only `*` (any run) and `?` (one character); every other character is literal. No pattern is ever
 * compiled into a regular expression, and matching is a two-pointer scan over bounded input, so no pattern can make it
 * backtrack without bound (ReDoS). A trigger never matches by similarity or by meaning.
 */
import { createHash } from "node:crypto";
import { MemoryValidationError } from "@arnilo/prism-memory-system/core";
import { globMatches } from "./scope/glob.js";

/** Characters an argument glob may take. */
export const TRIGGER_GLOB_CHARS = 200;
/** Wildcards (`*`) an argument glob may hold. */
export const TRIGGER_GLOB_STARS = 8;
/** Literal (non-wildcard) characters an argument glob needs: a bare `*` would fire on every call. */
export const TRIGGER_GLOB_MIN_LITERAL = 3;
/** Characters a user-turn phrase may take, and the fewest it needs. */
export const TRIGGER_PHRASE_CHARS = 120;
export const TRIGGER_PHRASE_MIN_CHARS = 3;
/** Text the matcher reads from one argument value or one error; the rest is ignored. */
const MATCH_TEXT_CHARS = 4_096;
/** String arguments one call contributes to a match. */
const MATCH_ARGUMENTS = 16;
/** Characters of normalised error text a signature is taken over. */
const SIGNATURE_TEXT_CHARS = 240;

const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;
const SIGNATURE = /^[a-f0-9]{12}$/;

/** What a cue matches. */
export type MemoryTriggerCue =
  | { readonly on: "tool.call"; readonly match: { readonly tool?: string; readonly args?: string } }
  | { readonly on: "tool.result"; readonly match: { readonly tool?: string; readonly signature: string } }
  | { readonly on: "user-turn"; readonly match: { readonly phrase: string } }
  | { readonly on: "path"; readonly match: { readonly paths: readonly string[] } };

/** One observed event a cue is tested against. */
export type TriggerEvent =
  | { readonly on: "tool.call"; readonly tool: string; readonly args: unknown }
  | { readonly on: "tool.result"; readonly tool?: string; readonly signature: string }
  | { readonly on: "user-turn"; readonly text: string }
  | { readonly on: "path"; readonly path: string };

/** Why `pattern` is not a bounded argument glob, or `undefined` when it is. */
export function boundedGlobProblem(pattern: unknown): string | undefined {
  if (typeof pattern !== "string" || pattern.length === 0) return "args must be a non-empty glob";
  if (pattern.length > TRIGGER_GLOB_CHARS) return `args is ${pattern.length} characters; the limit is ${TRIGGER_GLOB_CHARS}`;
  if (/[\u0000-\u001f\u007f]/.test(pattern)) return "args must be one line without control characters";
  const stars = pattern.split("*").length - 1;
  if (stars > TRIGGER_GLOB_STARS) return `args holds ${stars} wildcards; the limit is ${TRIGGER_GLOB_STARS}`;
  const literal = pattern.replace(/[*?]/g, "").trim().length;
  if (literal < TRIGGER_GLOB_MIN_LITERAL) return `args needs at least ${TRIGGER_GLOB_MIN_LITERAL} literal characters`;
  return undefined;
}

/**
 * Whether `text` matches the glob as a whole. Two pointers and one backtrack point (the last `*`): time is bounded by
 * the product of the two lengths, both capped, and no input can make it worse.
 */
export function boundedGlobMatches(pattern: string, text: string): boolean {
  const subject = text.length > MATCH_TEXT_CHARS ? text.slice(0, MATCH_TEXT_CHARS) : text;
  // Every literal piece must occur somewhere: one native substring search on the longest rejects most calls early.
  if (!subject.includes(longestLiteral(pattern))) return false;
  let p = 0;
  let t = 0;
  let star = -1;
  let resume = 0;
  while (t < subject.length) {
    const char = pattern[p];
    if (char !== undefined && char !== "*" && (char === "?" || char === subject[t])) {
      p += 1;
      t += 1;
    } else if (char === "*") {
      star = p;
      resume = t;
      p += 1;
    } else if (star >= 0) {
      p = star + 1;
      resume += 1;
      t = resume;
    } else return false;
  }
  while (pattern[p] === "*") p += 1;
  return p === pattern.length;
}

const literals = new Map<string, string>();

/** The longest run between wildcards; cached per pattern (patterns come from the bounded trigger index). */
function longestLiteral(pattern: string): string {
  let literal = literals.get(pattern);
  if (literal === undefined) {
    literal = pattern.split(/[*?]/).reduce((longest, piece) => (piece.length > longest.length ? piece : longest), "");
    if (literals.size >= 4_096) literals.clear();
    literals.set(pattern, literal);
  }
  return literal;
}

/** Why `phrase` is not a user-turn phrase, or `undefined`. */
export function phraseProblem(phrase: unknown): string | undefined {
  if (typeof phrase !== "string" || /[\r\n]/.test(phrase)) return "phrase must be one line";
  const folded = foldPhrase(phrase);
  if (folded.length < TRIGGER_PHRASE_MIN_CHARS || phrase.length > TRIGGER_PHRASE_CHARS)
    return `phrase must be ${TRIGGER_PHRASE_MIN_CHARS}-${TRIGGER_PHRASE_CHARS} characters`;
  return undefined;
}

/** Why `paths` is not a list of project-relative globs, or `undefined`. */
export function pathsProblem(paths: unknown): string | undefined {
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > 8) return "paths must be an array of 1-8 globs";
  for (const glob of paths) {
    if (typeof glob !== "string" || glob.length === 0 || glob.length > 512) return "each path glob must be a non-empty string";
    if (glob.includes("\0") || glob.includes("\\") || glob.startsWith("/") || glob.startsWith("~") || /^[A-Za-z]:/.test(glob))
      return `path glob must be relative to the project root: ${glob}`;
    if (glob.split("/").includes("..")) return `path glob must not traverse upward: ${glob}`;
    if (glob.replace(/[*?/]/g, "").length === 0) return `path glob must name something: ${glob}`;
  }
  return undefined;
}

export const isToolName = (value: unknown): value is string => typeof value === "string" && TOOL_NAME.test(value);
export const isErrorSignature = (value: unknown): value is string => typeof value === "string" && SIGNATURE.test(value);

/**
 * The normalised text of an error: its first three non-empty lines, lower-cased, with what varies between two runs of
 * the same failure (numbers, hex ids, absolute paths, quoted values) replaced by placeholders.
 */
export function normalizeErrorText(text: string): string {
  return text
    .slice(0, MATCH_TEXT_CHARS)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, 3)
    .join(" ")
    .toLowerCase()
    .replace(/(["'`])(?:(?!\1).){0,200}\1/g, "''")
    .replace(/(?:^|\s)(?:[a-z]:)?[/\\][^\s:'"]+/g, " <path>")
    .replace(/\b0x[0-9a-f]+\b|\b[0-9a-f]{6,}\b/g, "#")
    .replace(/\d+/g, "0")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, SIGNATURE_TEXT_CHARS);
}

/** The 12-hex signature of an error text; two runs of the same failure share it. `undefined` for empty text. */
export function errorSignature(text: string): string | undefined {
  const normalized = normalizeErrorText(text);
  return normalized.length === 0 ? undefined : createHash("sha256").update(normalized).digest("hex").slice(0, 12);
}

const foldPhrase = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** The string values a call's arguments offer the glob: top-level strings, bounded. */
function argumentStrings(args: unknown): readonly string[] {
  if (typeof args === "string") return [args];
  if (args === null || typeof args !== "object" || Array.isArray(args)) return [];
  return Object.values(args as Record<string, unknown>)
    .filter((value): value is string => typeof value === "string")
    .slice(0, MATCH_ARGUMENTS);
}

/** Whether `cue` fires on `event`. Literal forms only; a different event type never matches. */
export function triggerCueMatches(cue: MemoryTriggerCue, event: TriggerEvent): boolean {
  switch (cue.on) {
    case "tool.call": {
      if (event.on !== "tool.call") return false;
      if (cue.match.tool !== undefined && cue.match.tool !== event.tool) return false;
      const glob = cue.match.args;
      return glob === undefined || argumentStrings(event.args).some((value) => boundedGlobMatches(glob, value));
    }
    case "tool.result":
      if (event.on !== "tool.result") return false;
      if (cue.match.tool !== undefined && cue.match.tool !== event.tool) return false;
      return cue.match.signature === event.signature;
    case "user-turn":
      return event.on === "user-turn" && ` ${foldPhrase(event.text)} `.includes(` ${foldPhrase(cue.match.phrase)} `);
    case "path":
      return event.on === "path" && cue.match.paths.some((glob) => globMatches(glob, event.path));
  }
}

/** Throw a {@link MemoryValidationError} unless `value` is a valid cue; returns the copy that is stored. */
export function validateTriggerCue(value: unknown): MemoryTriggerCue {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new MemoryValidationError("trigger.cue must be an object");
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== "on" && key !== "match"))
    throw new MemoryValidationError("trigger.cue takes only on and match");
  const match = record.match;
  if (match === null || typeof match !== "object" || Array.isArray(match))
    throw new MemoryValidationError("trigger.cue.match must be an object");
  const fields = match as Record<string, unknown>;
  const only = (allowed: readonly string[]): void => {
    const stray = Object.keys(fields).find((key) => !allowed.includes(key));
    if (stray !== undefined)
      throw new MemoryValidationError(`trigger.cue.match.${stray} is not a ${String(record.on)} match field (${allowed.join(", ")})`);
  };
  const tool = (): string | undefined => {
    if (fields.tool === undefined) return undefined;
    if (!isToolName(fields.tool)) throw new MemoryValidationError("trigger.cue.match.tool must be a tool name");
    return fields.tool;
  };
  switch (record.on) {
    case "tool.call": {
      only(["tool", "args"]);
      const name = tool();
      if (fields.args !== undefined) {
        const problem = boundedGlobProblem(fields.args);
        if (problem !== undefined) throw new MemoryValidationError(`trigger.cue.match.${problem}`);
      }
      if (name === undefined && fields.args === undefined)
        throw new MemoryValidationError("a tool.call cue needs a tool, an args glob, or both");
      return {
        on: "tool.call",
        match: { ...(name === undefined ? {} : { tool: name }), ...(fields.args === undefined ? {} : { args: fields.args as string }) },
      };
    }
    case "tool.result": {
      // A writer may give the error text; the stored form is its signature, never the text.
      only(["tool", "signature", "error"]);
      const name = tool();
      if ((fields.signature === undefined) === (fields.error === undefined))
        throw new MemoryValidationError("a tool.result cue needs exactly one of signature or error");
      const signature =
        fields.signature !== undefined ? fields.signature : typeof fields.error === "string" ? errorSignature(fields.error) : undefined;
      if (!isErrorSignature(signature))
        throw new MemoryValidationError("trigger.cue.match.signature must be a 12-hex error signature, or error a non-empty text");
      return { on: "tool.result", match: { ...(name === undefined ? {} : { tool: name }), signature } };
    }
    case "user-turn": {
      only(["phrase"]);
      const problem = phraseProblem(fields.phrase);
      if (problem !== undefined) throw new MemoryValidationError(`trigger.cue.match.${problem}`);
      return { on: "user-turn", match: { phrase: (fields.phrase as string).trim() } };
    }
    case "path": {
      only(["paths"]);
      const problem = pathsProblem(fields.paths);
      if (problem !== undefined) throw new MemoryValidationError(`trigger.cue.match.${problem}`);
      return { on: "path", match: { paths: [...(fields.paths as string[])] } };
    }
    default:
      throw new MemoryValidationError('trigger.cue.on must be "tool.call", "tool.result", "user-turn" or "path"');
  }
}
