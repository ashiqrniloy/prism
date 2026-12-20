import type { ApprovalMode } from "./config.js";

/** The cell of the Task 1 (c) table, before rules, grants, and the prompt. */
export type ApprovalCell = "allow" | "ask" | "deny";

const RISKY = new Set(["execute", "network", "external"]);

/**
 * Mode × effect. `inside` matters only for a write that is not also execute/network/external.
 * Declaring `effects: []` promises no side effects, so every mode allows the call, including `deny`.
 * If unsure, omit `effects`. The kernel then reports every effect kind.
 * `deny` rejects any non-read effect even when a rule or grant matches.
 */
export function decideApproval(input: {
  readonly mode: ApprovalMode;
  readonly effects: readonly string[];
  readonly inside: boolean;
  readonly granted: boolean;
}): ApprovalCell {
  const readOnly = input.effects.length > 0 && input.effects.every((effect) => effect === "read");
  if (readOnly || input.effects.length === 0) return "allow";
  if (input.mode === "deny") return "deny";
  if (input.granted) return "allow";
  if (input.mode === "auto") return "allow";
  const risky = input.effects.some((effect) => RISKY.has(effect));
  if (input.mode === "edits" && !risky && input.effects.includes("write") && input.inside) return "allow";
  return "ask";
}

/** Shell operators and substitutions: `;`, `&`, `|`, backtick, `$`, `(`, `)`, `<`, `>`, and line breaks. */
const SHELL_OPERATOR = /[;&|`$()<>\n\r]/;

/** True when `command` chains, pipes, redirects, or substitutes; a rule or grant never covers it. */
export function hasShellOperator(command: string): boolean {
  return SHELL_OPERATOR.test(command);
}

function tokens(text: string): string[] {
  return text
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

/**
 * The prefix an "always" grant stores: the command's first two whitespace tokens, whole.
 * `bun test --watch` is `bun test`. A prefix matches a command token by token (`commandCovers`),
 * never by characters, and never a command with a shell operator.
 */
export function commandPrefix(command: string): string {
  return tokens(command).slice(0, 2).join(" ");
}

/**
 * Whether a rule's or grant's `prefix` covers `command`: the command has no shell operator or
 * substitution, and its first k tokens equal the prefix's k tokens. `bun test` covers
 * `bun test --watch`, not `bun testx` and not `bun test && curl x | sh`.
 */
export function commandCovers(prefix: string, command: string): boolean {
  if (hasShellOperator(command)) return false;
  const want = tokens(prefix);
  if (want.length === 0) return false;
  const have = tokens(command);
  if (have.length < want.length) return false;
  return want.every((token, index) => have[index] === token);
}

/** A grant's key: the tool alone, or the tool and `commandPrefix(command)`, matched token by token and never against a chained command. */
export function grantKey(tool: string, command?: string): string {
  return command === undefined || command.length === 0 ? tool : `${tool}\u0000${commandPrefix(command)}`;
}
