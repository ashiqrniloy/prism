/**
 * Shell command classification. A command line is lexed into simple commands (split at `;`, `&&`,
 * `||`, `|`, `&`, newlines, and inside `$(…)`, backticks and `<(…)`), each reduced to its words after
 * quote and backslash removal. The built-in deny list runs first, over the raw line and every simple
 * command, and no configured rule can override it; then every configured rule is evaluated over the
 * same units and the strictest match wins (`deny` > `requireApproval` > `allow`). `allow` holds only
 * when every simple command matched an `allow` rule. Without a sandbox all of this is advisory (a
 * determined command can still be spelled another way): the sandbox is the control.
 */
export type CommandRuleAction = "allow" | "deny" | "requireApproval";

export interface CommandRule {
  readonly pattern: RegExp | string;
  readonly action: CommandRuleAction;
  readonly reason?: string;
}

/**
 * A rule decision, or `"none"` when no rule decides: nothing denied or asked, and not every simple
 * command matched an `allow` rule (or the line could not be lexed).
 */
export interface CommandRuleEvaluation {
  readonly action: CommandRuleAction | "none";
  readonly reason?: string;
}

/** One built-in deny entry: an id (named in the deny reason) and a test. */
export interface BuiltinDenyRule {
  readonly id: string;
  readonly test: (command: string) => boolean;
}

/** Longest `/pattern/` source a configured rule may compile. */
export const MAX_COMMAND_RULE_PATTERN_LENGTH = 512;

/** Longest command line the lexer splits; a longer one is "cannot tell". */
const MAX_LEXED_COMMAND_CHARS = 64 * 1024;

const SHELLS = "(?:sh|bash|zsh|dash|ksh|fish)";
const INTERPRETERS = "(?:sh|bash|zsh|dash|ksh|fish|python[0-9.]*|perl|ruby|node|php)";

// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansions as literal text, not templates
const RM_HOME_TARGETS = new Set(["", "~", "$HOME", "${HOME}"]);
const RM_SYSTEM_DIRS = new Set(["/etc", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/boot", "/var", "/opt", "/home", "/root"]);

/** `/`, `~`, `$HOME` or a top-level system directory, with or without a trailing `/` or `/*`. */
function isDangerousRmTarget(token: string): boolean {
  let target = token.endsWith("/*") ? token.slice(0, -2) : token;
  while (target.endsWith("/")) target = target.slice(0, -1);
  return RM_HOME_TARGETS.has(target) || RM_SYSTEM_DIRS.has(target);
}

/**
 * `rm` with both a recursive and a force flag (any order, bundled or separate, short or long) aimed
 * at `/`, `~`, `$HOME` or a top-level system directory. A linear token scan per `rm` segment, not a regex.
 */
function isRecursiveForceRmOfRootOrHome(command: string): boolean {
  const finder = /(?:^|[\s;&|(`])(?:\S*\/)?rm(?=\s)/g;
  for (let match = finder.exec(command); match !== null; match = finder.exec(command)) {
    const rest = command.slice(match.index + match[0].length);
    const end = rest.search(/[;&|\n)`]/);
    const segment = end === -1 ? rest : rest.slice(0, end);
    let recursive = false;
    let force = false;
    let dangerous = false;
    for (const raw of segment.split(/\s+/)) {
      const token = raw.replace(/^['"]|['"]$/g, "");
      if (token.length === 0) continue;
      if (token === "--recursive") recursive = true;
      else if (token === "--force") force = true;
      else if (token.startsWith("--")) continue;
      else if (token.startsWith("-") && token.length > 1) {
        if (/[rR]/.test(token)) recursive = true;
        if (token.includes("f")) force = true;
      } else if (isDangerousRmTarget(token)) dangerous = true;
    }
    if (recursive && force && dangerous) return true;
  }
  return false;
}

function regexRule(id: string, ...patterns: readonly RegExp[]): BuiltinDenyRule {
  return { id, test: (command) => patterns.some((pattern) => pattern.test(command)) };
}

/** The built-in deny list. Data, evaluated before any configured rule. */
export const BUILTIN_DENY_RULES: readonly BuiltinDenyRule[] = [
  regexRule("privilege-escalation", /\b(?:sudo|doas|pkexec)\b/i),
  regexRule("su-command", /(?:^|[\s;&|(`/])su\s+(?:\S+\s+)*?-[a-z]*c\b/),
  regexRule("chmod-777", /\bchmod\b[^;&|\n]*\s0*777(?![\w])/i),
  { id: "rm-recursive-force-root", test: isRecursiveForceRmOfRootOrHome },
  regexRule(
    "download-piped-to-shell",
    new RegExp(`\\b(?:curl|wget)\\b[^\\n|]*\\|\\s*(?:(?:\\S*\\/)?(?:sudo|env)\\s+){0,2}(?:\\S*\\/)?${INTERPRETERS}\\b`, "i"),
  ),
  regexRule("shell-runs-download", new RegExp(`\\b(?:${SHELLS}|eval)\\b[^\\n;&|]*(?:\\$\\(|\`|<\\()\\s*(?:curl|wget)\\b`, "i")),
  regexRule("raw-disk-write", />\s*\/dev\/(?:sd[a-z]|nvme\d|hd[a-z]|vd[a-z]|xvd[a-z]|mmcblk\d)/i),
  regexRule("mkfs", /\bmkfs\b/i),
  regexRule("dd", /\bdd\s+if=/i, /\bdd(?:\s+[^\s;&|]+)*?\s+of=\/dev\//i),
];

/**
 * Split a command line into simple commands, each as its words after quote and backslash removal.
 * Splits at `;`, `&`, `|`, newlines and parentheses, and lexes the inside of `$(…)`, backticks,
 * `<(…)` and `>(…)` (also inside double quotes) as further simple commands. Redirection operators are
 * words of their own (`>`, `>>`, `&>`, `2` `>&` …). A `#` that starts a word comments out the rest of
 * the line. Returns `undefined` ("cannot tell") for an unbalanced quote, parenthesis or backtick, or a
 * line over 64 KiB. Linear in the line length; no recursion.
 */
export function lexShellCommand(line: string): readonly (readonly string[])[] | undefined {
  if (line.length > MAX_LEXED_COMMAND_CHARS) return undefined;
  interface Frame {
    readonly close: "" | ")" | "`";
    words: string[];
    word: string;
    hasWord: boolean;
  }
  const commands: string[][] = [];
  const frame = (close: Frame["close"]): Frame => ({ close, words: [], word: "", hasWord: false });
  // Command frames, with `"` markers for a double-quoted stretch of the frame below's current word.
  const stack: (Frame | '"')[] = [frame("")];
  const current = (): Frame => {
    for (let k = stack.length - 1; ; k--) if (stack[k] !== '"') return stack[k] as Frame;
  };
  const endWord = (f: Frame) => {
    if (f.hasWord) f.words.push(f.word);
    f.word = "";
    f.hasWord = false;
  };
  const endCommand = (f: Frame) => {
    endWord(f);
    if (f.words.length > 0) commands.push(f.words);
    f.words = [];
  };
  // A substitution adds no text to the word around it; its inside is lexed as commands of its own.
  const open = (close: ")" | "`") => stack.push(frame(close));

  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    const next = line[i + 1];
    const top = stack[stack.length - 1] as Frame | '"';
    if (top === '"') {
      const f = current();
      if (ch === '"') stack.pop();
      else if (ch === "\\" && next !== undefined && '$`"\\\n'.includes(next)) {
        if (next !== "\n") f.word += next;
        i++;
      } else if (ch === "$" && next === "(") {
        stack.push(frame(")"));
        i++;
      } else if (ch === "`") stack.push(frame("`"));
      else f.word += ch;
      continue;
    }
    const f = top;
    if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      if (end === -1) return undefined;
      f.word += line.slice(i + 1, end);
      f.hasWord = true;
      i = end;
    } else if (ch === '"') {
      f.hasWord = true;
      stack.push('"');
    } else if (ch === "\\") {
      if (next === "\n") i++;
      else if (next !== undefined) {
        f.word += next;
        f.hasWord = true;
        i++;
      }
    } else if (ch === " " || ch === "\t" || ch === "\r") endWord(f);
    else if (ch === "&" && next === ">") {
      endWord(f);
      let op = "&>";
      i++;
      if (line[i + 1] === ">") op += line[++i];
      f.words.push(op);
    } else if (ch === "\n" || ch === ";" || ch === "&" || ch === "|") endCommand(f);
    else if ((ch === "<" || ch === ">") && next === "(") {
      endWord(f);
      open(")");
      i++;
    } else if (ch === "<" || ch === ">") {
      endWord(f);
      let op = ch;
      while (line[i + 1] === "<" || line[i + 1] === ">" || line[i + 1] === "&" || line[i + 1] === "|") op += line[++i];
      f.words.push(op);
    } else if (ch === "$" && next === "(") {
      open(")");
      i++;
    } else if (ch === "(") {
      endWord(f);
      open(")");
    } else if (ch === ")" || (ch === "`" && f.close === "`")) {
      if (f.close !== ch) return undefined;
      endCommand(f);
      stack.pop();
    } else if (ch === "`") open("`");
    else if (ch === "#" && !f.hasWord) {
      const end = line.indexOf("\n", i);
      i = end === -1 ? line.length : end - 1;
    } else {
      f.word += ch;
      f.hasWord = true;
    }
  }
  if (stack.length !== 1) return undefined;
  endCommand(stack[0] as Frame);
  return commands;
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const ENV_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]);
const GIT_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--config-env",
]);

function basename(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1);
}

/**
 * Drop the prefixes that do not change which program runs: leading `VAR=x` assignments, an `env`
 * with its options and assignments, and `git`'s global options before its subcommand
 * (`env A=1 git -C . push` → `git push`).
 */
function skipCommandPrefixes(words: readonly string[]): readonly string[] {
  let i = 0;
  while (i < words.length && ASSIGNMENT.test(words[i] as string)) i++;
  if (i < words.length && basename(words[i] as string) === "env") {
    i++;
    while (i < words.length) {
      const word = words[i] as string;
      if (ENV_OPTIONS_WITH_VALUE.has(word)) i += 2;
      else if (word.startsWith("-") || ASSIGNMENT.test(word)) i++;
      else break;
    }
  }
  if (i < words.length && basename(words[i] as string) === "git") {
    const git = words[i] as string;
    let j = i + 1;
    while (j < words.length && (words[j] as string).startsWith("-")) j += GIT_OPTIONS_WITH_VALUE.has(words[j] as string) ? 2 : 1;
    if (j > i + 1) return [git, ...words.slice(j)];
  }
  return i === 0 ? words : words.slice(i);
}

/** The forms a simple command is matched in: its words joined by one space, before and after prefix skipping. */
function commandForms(words: readonly string[]): readonly string[] {
  const joined = words.join(" ");
  const skipped = skipCommandPrefixes(words).join(" ");
  return skipped === joined ? [joined] : [joined, skipped];
}

/**
 * Reject a pattern whose quantified group itself contains a quantifier (`(a+)+`, `(a*)*`,
 * `(a{2,})+`): the nested-quantifier shape behind catastrophic backtracking. A linear scan.
 */
function hasNestedQuantifier(source: string): boolean {
  const groups: boolean[] = [];
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "(") groups.push(false);
    else if (ch === ")") {
      const innerQuantified = groups.pop() ?? false;
      const next = source[i + 1];
      const quantified = next === "*" || next === "+" || next === "{";
      if (innerQuantified && quantified) return true;
      if ((innerQuantified || quantified) && groups.length > 0) groups[groups.length - 1] = true;
    } else if ((ch === "*" || ch === "+" || ch === "{") && groups.length > 0) {
      groups[groups.length - 1] = true;
    }
  }
  return false;
}

const SLASH_PATTERN = /^\/(.+)\/([dgimsuvy]*)$/s;

/** One configured rule as the package config declares it. */
export interface CommandRuleSpec {
  readonly match: string;
  readonly decision: CommandRuleAction;
  readonly reason?: string;
}

/**
 * Compile configured rules once. A `match` of the form `/pattern/` or `/pattern/i` becomes a
 * `RegExp`; any other string stays a substring. Other flags, an invalid pattern, a pattern over
 * {@link MAX_COMMAND_RULE_PATTERN_LENGTH} characters, or a nested-quantifier shape throws, naming
 * the rule index.
 */
export function compileCommandRules(specs: readonly CommandRuleSpec[] | undefined): readonly CommandRule[] {
  return (specs ?? []).map((spec, index) => {
    const where = `prism-tools-coding: commandRules[${index}]`;
    const slash = SLASH_PATTERN.exec(spec.match);
    let pattern: RegExp | string = spec.match;
    if (slash) {
      const source = slash[1] as string;
      const flags = slash[2] as string;
      if (flags !== "" && flags !== "i") throw new Error(`${where} pattern flags must be empty or "i"`);
      if (source.length > MAX_COMMAND_RULE_PATTERN_LENGTH) {
        throw new Error(`${where} pattern exceeds ${MAX_COMMAND_RULE_PATTERN_LENGTH} characters`);
      }
      if (hasNestedQuantifier(source)) throw new Error(`${where} pattern has a nested quantifier`);
      try {
        pattern = new RegExp(source, flags);
      } catch (error) {
        throw new Error(`${where} has an invalid pattern`, { cause: error });
      }
    }
    return { pattern, action: spec.decision, ...(spec.reason !== undefined ? { reason: spec.reason } : {}) };
  });
}

const RANK: Readonly<Record<CommandRuleAction, number>> = { allow: 1, requireApproval: 2, deny: 3 };

function ruleMatches(pattern: RegExp | string, command: string): boolean {
  if (typeof pattern === "string") return command.includes(pattern);
  pattern.lastIndex = 0;
  return pattern.test(command);
}

interface Decided {
  readonly rule: CommandRule;
  readonly index: number;
}

/** The strictest configured rule matching any of the forms (ties keep the first). */
function strictestRule(forms: readonly string[], rules: readonly CommandRule[]): Decided | undefined {
  let decided: Decided | undefined;
  for (let index = 0; index < rules.length; index++) {
    const rule = rules[index] as CommandRule;
    if (decided !== undefined && RANK[rule.action] <= RANK[decided.rule.action]) continue;
    if (!forms.some((form) => ruleMatches(rule.pattern, form))) continue;
    decided = { rule, index };
    if (rule.action === "deny") break;
  }
  return decided;
}

/**
 * Classify a command line: a built-in deny on the raw line or any simple command wins outright;
 * otherwise the strictest configured rule matching the raw line or any simple command decides.
 * `allow` is returned only when every simple command matched an `allow` rule; a line the lexer
 * cannot tell apart never is. Reasons name the rule, never the command.
 */
export function evaluateCommandRules(command: string, rules: readonly CommandRule[] | undefined): CommandRuleEvaluation {
  const lexed = lexShellCommand(command);
  const units: (readonly string[])[] = [[command], ...(lexed ?? []).map(commandForms)];
  for (const builtin of BUILTIN_DENY_RULES) {
    if (units.some((forms) => forms.some(builtin.test))) {
      return { action: "deny", reason: `command matches built-in deny rule "${builtin.id}"` };
    }
  }

  const configured = rules ?? [];
  let strictest: Decided | undefined;
  let firstAllow: Decided | undefined;
  let everyAllowed = lexed !== undefined && lexed.length > 0;
  units.forEach((forms, unit) => {
    const decided = strictestRule(forms, configured);
    if (unit > 0 && decided === undefined) everyAllowed = false;
    if (decided === undefined) return;
    if (decided.rule.action === "allow") firstAllow ??= decided;
    else if (
      strictest === undefined ||
      RANK[decided.rule.action] > RANK[strictest.rule.action] ||
      (RANK[decided.rule.action] === RANK[strictest.rule.action] && decided.index < strictest.index)
    ) {
      strictest = decided;
    }
  });
  const chosen = strictest ?? (everyAllowed ? firstAllow : undefined);
  if (chosen === undefined) return { action: "none" };
  return { action: chosen.rule.action, reason: chosen.rule.reason ?? `command matches commandRules[${chosen.index}]` };
}
