/**
 * Lexical outline of one source file: its top-level declarations with 1-based lines. Pure, no parser
 * dependency: a table of modifiers and keywords per language, read at column 0, over one linear scan
 * that skips comments and strings.
 *
 * Limits, accepted for a map: only declarations that start at column 0 count, so members of a grouped
 * Go `type (...)` block and a declaration after a same-line decorator are missed, as are destructured
 * bindings and every name after the first in `const a = 1, b = 2`. A template literal ends at the next
 * backtick (balanced nesting inside `${}` still pairs up), and a slash the scan mistakes for a regular
 * expression hides at most the rest of its line.
 */
import { extname } from "node:path";

/** One top-level declaration: what it is, its name, and its 1-based line. */
export interface OutlineEntry {
  readonly kind: string;
  readonly name: string;
  readonly line: number;
}

/** Longest declaration name reported, in UTF-16 units; the rest is cut. */
export const MAX_OUTLINE_NAME_CHARS = 200;

interface OutlineLanguage {
  /** Words that may come before the keyword. */
  readonly modifiers: ReadonlySet<string>;
  /** Declaration keyword to reported kind. */
  readonly keywords: ReadonlyMap<string, string>;
  /** Words that still count as a modifier or keyword after a keyword (`const enum`, `const fn`), so never as the name. */
  readonly reserved?: ReadonlySet<string>;
  /** Characters skipped with the blanks between words (`@interface`, `non-sealed`). */
  readonly skip?: string;
  readonly lineComment: "//" | "#";
  readonly nestedComments?: boolean;
  /** Quotes that open a triple-quoted string. */
  readonly triple?: string;
  /** Quotes whose string may span lines. */
  readonly multiline?: string;
  /** Quotes whose string has no escapes. */
  readonly raw?: string;
  readonly regexLiterals?: boolean;
  /** `'` may open a lifetime, and `r#"..."#` is a raw string. */
  readonly rust?: boolean;
}

const words = (list: string): ReadonlySet<string> => new Set(list.split(" "));
/** `"class def=function"`: each word is a keyword reported as itself, or as the kind after `=`. */
const kinds = (list: string): ReadonlyMap<string, string> =>
  new Map(
    list.split(" ").map((item) => {
      const [keyword = "", kind = keyword] = item.split("=");
      return [keyword, kind];
    }),
  );

const TYPESCRIPT: OutlineLanguage = {
  modifiers: words("export default declare async abstract"),
  keywords: kinds("function class interface type enum const let var namespace module=namespace"),
  reserved: words("enum"),
  lineComment: "//",
  multiline: "`",
  regexLiterals: true,
};
const PYTHON: OutlineLanguage = {
  modifiers: words("async"),
  keywords: kinds("def=function class"),
  lineComment: "#",
  triple: "'\"",
};
const GO: OutlineLanguage = {
  modifiers: new Set(),
  keywords: kinds("func=function type const var"),
  lineComment: "//",
  multiline: "`",
  raw: "`",
};
const RUST: OutlineLanguage = {
  modifiers: words("pub async unsafe default extern mut"),
  keywords: kinds("fn=function struct enum union trait impl type const static mod"),
  reserved: words("fn unsafe async extern mut"),
  lineComment: "//",
  nestedComments: true,
  multiline: '"',
  rust: true,
};
const JAVA: OutlineLanguage = {
  modifiers: words("public protected private abstract final static sealed non strictfp"),
  keywords: kinds("class interface enum record"),
  skip: "@-",
  lineComment: "//",
  triple: '"',
};

const LANGUAGES: ReadonlyMap<string, OutlineLanguage> = new Map([
  ...[".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].map((ext) => [ext, TYPESCRIPT] as const),
  [".py", PYTHON],
  [".pyi", PYTHON],
  [".go", GO],
  [".rs", RUST],
  [".java", JAVA],
]);

const languageOf = (path: string): OutlineLanguage | undefined => LANGUAGES.get(extname(path).toLowerCase());

/** Whether {@link extractOutline} knows the language of `path`, by its extension. */
export function hasOutline(path: string): boolean {
  return languageOf(path) !== undefined;
}

/** An ASCII letter, digit, `_` or `$`. */
function isAsciiWord(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 95 || code === 36;
}

const UNICODE_WORD = /^\p{ID_Continue}$/u;

/** The end of the identifier starting at `at`; `at` itself when there is none. */
function wordEnd(text: string, at: number): number {
  let i = at;
  while (i < text.length) {
    const code = text.codePointAt(i) as number;
    if (!isAsciiWord(code) && (code < 128 || !UNICODE_WORD.test(String.fromCodePoint(code)))) break;
    i += code > 0xffff ? 2 : 1;
  }
  return i;
}

function skipBlanks(line: string, at: number, extra = ""): number {
  let i = at;
  while (i < line.length && (line[i] === " " || line[i] === "\t" || extra.includes(line[i] as string))) i++;
  return i;
}

/** The index after the bracket that closes the one at `at`; the line's end when none does. */
function skipBalanced(line: string, at: number, open: string, close: string): number {
  let depth = 0;
  for (let i = at; i < line.length; i++) {
    if (line[i] === open) depth++;
    // `->` inside `impl<F: Fn() -> T>` closes nothing.
    else if (line[i] === close && !(close === ">" && line[i - 1] === "-") && --depth === 0) return i + 1;
  }
  return line.length;
}

/** The type a Rust `impl` header is for: `impl<T> fmt::Display for Foo<T> where ...` is `Foo`. */
function implType(line: string, at: number): string {
  let name = "";
  let i = skipBlanks(line, at);
  while (i < line.length && line[i] !== "{") {
    if (line[i] === "<") {
      i = skipBalanced(line, i, "<", ">");
      continue;
    }
    const lifetime = line[i] === "'";
    const start = lifetime ? i + 1 : i;
    const end = wordEnd(line, start);
    if (end === start) {
      i = start + 1;
      continue;
    }
    const word = line.slice(start, end);
    i = end;
    if (word === "where") break;
    if (word === "for") name = "";
    else if (!lifetime && word !== "mut" && word !== "dyn") name = word;
  }
  return name;
}

/** Where the word after `word` (which ends at `end`) starts, past what may stand between them. */
function nextWord(line: string, word: string, end: number, language: OutlineLanguage): number {
  const i = skipBlanks(line, end, language.skip);
  if (word === "function" && line[i] === "*") return skipBlanks(line, i + 1);
  // `pub(crate)`, and the receiver of a Go method.
  if (line[i] === "(" && (word === "pub" || word === "func")) return skipBlanks(line, skipBalanced(line, i, "(", ")"));
  if (line[i] === '"' && word === "extern") {
    const close = line.indexOf('"', i + 1);
    return close === -1 ? line.length : skipBlanks(line, close + 1);
  }
  return i;
}

/** The declaration on one line that starts at column 0, or undefined. */
function declarationOn(line: string, language: OutlineLanguage): { readonly kind: string; readonly name: string } | undefined {
  let kind: string | undefined;
  let exported = false;
  let isDefault = false;
  // Reached only after an optional keyword: `export default` with no name of its own is still an export.
  const unnamed = () => (exported && isDefault ? { kind: kind ?? "export", name: "default" } : undefined);
  let i = language.skip?.includes(line[0] ?? "") ? 1 : 0;
  while (true) {
    const end = wordEnd(line, i);
    if (end === i) return unnamed();
    const word = line.slice(i, end);
    const known = kind === undefined || language.reserved?.has(word) === true;
    const keyword = known ? language.keywords.get(word) : undefined;
    if (keyword !== undefined) {
      kind = keyword;
      if (language === RUST && word === "impl") {
        const name = implType(line, end);
        return name === "" ? undefined : { kind, name: name.slice(0, MAX_OUTLINE_NAME_CHARS) };
      }
    } else if (known && language.modifiers.has(word)) {
      if (word === "export") exported = true;
      else if (word === "default") isDefault = true;
    } else if (kind === undefined) {
      return unnamed();
    } else {
      // `export default class extends Base` has no name.
      if (isDefault && (word === "extends" || word === "implements")) return unnamed();
      return { kind, name: word.slice(0, MAX_OUTLINE_NAME_CHARS) };
    }
    i = nextWord(line, word, end, language);
  }
}

/** The index after the string opened by the quote at `at`; a single-line string ends before its newline. */
function skipString(text: string, at: number, language: OutlineLanguage): number {
  const quote = text[at] as string;
  const triple = language.triple?.includes(quote) === true && text[at + 1] === quote && text[at + 2] === quote;
  const spansLines = triple || language.multiline?.includes(quote) === true;
  const raw = language.raw?.includes(quote) === true;
  let i = at + (triple ? 3 : 1);
  while (i < text.length) {
    const char = text[i];
    if (char === "\\" && !raw) i += 2;
    else if (char === quote && (!triple || (text[i + 1] === quote && text[i + 2] === quote))) return i + (triple ? 3 : 1);
    else if (char === "\n" && !spansLines) return i;
    else i++;
  }
  return text.length;
}

function skipBlockComment(text: string, at: number, nested: boolean): number {
  if (!nested) {
    const end = text.indexOf("*/", at + 2);
    return end === -1 ? text.length : end + 2;
  }
  let depth = 1;
  let i = at + 2;
  while (i < text.length && depth > 0) {
    if (text[i] === "*" && text[i + 1] === "/") {
      depth--;
      i += 2;
    } else if (text[i] === "/" && text[i + 1] === "*") {
      depth++;
      i += 2;
    } else i++;
  }
  return i;
}

/** The index after the regular expression at `at`. An unclosed one takes the rest of its line, so no text is scanned twice. */
function skipRegex(text: string, at: number): number {
  let inClass = false;
  let i = at + 1;
  while (i < text.length && text[i] !== "\n") {
    const char = text[i];
    if (char === "\\") i++;
    else if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) return i + 1;
    i++;
  }
  return Math.min(i, text.length);
}

/** Whether a `/` after `text[previous]` opens a regular expression rather than a division or a JSX tag. */
function opensRegex(text: string, previous: number): boolean {
  if (previous < 0) return true;
  const char = text[previous] as string;
  if ("(,=:[!&|?{;+-*%~^".includes(char) || (char === ">" && text[previous - 1] === "=")) return true;
  const before = text.slice(Math.max(0, previous - 6), previous + 1);
  return before.endsWith("return") || before.endsWith("typeof") || before.endsWith("case");
}

/** The index after the Rust literal at `at` (`'x'`, `r#"..."#`), or `at` when it is a lifetime or a plain word. */
function skipRustLiteral(text: string, at: number): number {
  if (text[at] === "'") {
    if (text[at + 1] === "\\") {
      // The escaped character first, so `'\''` does not end at its own quote.
      let i = at + 3;
      while (i < text.length && text[i] !== "'" && text[i] !== "\n") i++;
      return text[i] === "'" ? i + 1 : i;
    }
    const width = (text.codePointAt(at + 1) ?? 0) > 0xffff ? 2 : 1;
    return text[at + 1 + width] === "'" ? at + 2 + width : at + 1;
  }
  let i = at + 1;
  while (text[i] === "#") i++;
  if (text[i] !== '"') return i;
  const close = text.indexOf(`"${"#".repeat(i - at - 1)}`, i + 1);
  return close === -1 ? text.length : close + (i - at);
}

/** The index after the comment at `at`, a line comment's newline excluded; `at` when none starts there. */
function skipComment(text: string, at: number, language: OutlineLanguage): number {
  if (text.startsWith(language.lineComment, at)) {
    const eol = text.indexOf("\n", at);
    return eol === -1 ? text.length : eol;
  }
  if (text[at] === "/" && text[at + 1] === "*" && language.lineComment === "//") {
    return skipBlockComment(text, at, language.nestedComments === true);
  }
  return at;
}

/** The index after the string or regular expression at `at`, or after its one character when it opens neither. */
function skipLiteral(text: string, at: number, previous: number, language: OutlineLanguage): number {
  const char = text[at] as string;
  if (language.rust === true && (char === "'" || (char === "r" && (text[at + 1] === '"' || text[at + 1] === "#")))) {
    return skipRustLiteral(text, at);
  }
  if (char === '"' || char === "'" || (char === "`" && language.multiline?.includes(char))) return skipString(text, at, language);
  if (char === "/" && language.regexLiterals === true && opensRegex(text, previous)) return skipRegex(text, at);
  return at + 1;
}

/** The top-level declarations of `text`, in file order. Empty for a file whose extension has no table. */
export function extractOutline(path: string, text: string): OutlineEntry[] {
  const language = languageOf(path);
  if (language === undefined) return [];
  const out: OutlineEntry[] = [];
  let line = 1;
  let previous = -1;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let lineStart = true;
  while (i < text.length) {
    if (lineStart) {
      lineStart = false;
      const eol = text.indexOf("\n", i);
      const found = declarationOn(text.slice(i, eol === -1 ? text.length : eol), language);
      if (found !== undefined) out.push({ ...found, line });
    }
    // Most of a file: a word or a blank opens nothing, except the `r` of a Rust raw string.
    const code = text.charCodeAt(i);
    if (code === 32 || code === 9 || (isAsciiWord(code) && !(code === 114 && language.rust === true))) {
      if (code > 32) previous = i;
      i++;
      continue;
    }
    const char = text[i] as string;
    if (char === "\n") {
      line++;
      i++;
      lineStart = true;
      continue;
    }
    const afterComment = skipComment(text, i, language);
    const comment = afterComment > i;
    const next = comment ? afterComment : skipLiteral(text, i, previous, language);
    // Compared one by one: an `indexOf` past `next` would rescan a long line once per token.
    for (let at = i + 1; at < next; at++) if (text[at] === "\n") line++;
    if (!comment && char !== "\r") previous = next - 1;
    i = next;
  }
  return out;
}
