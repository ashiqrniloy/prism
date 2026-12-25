/**
 * A small JavaScript/TypeScript lexer for the source gates (plan 267 Tasks 6 and 7): blank the
 * content of string, template and regular-expression literals so a pattern search over code does not
 * match text inside them. `blankComments` blanks comments as well.
 */

const REGEX_PREFIX = /[(,=:[!&|?{};+\-*%<>~^]$|(?:^|[^\w$])(?:return|typeof|case|do|else|in|of|void|yield|await|delete|throw|new)$/;

/** The word or punctuation before `pos`, skipping whitespace: decides whether a `/` starts a regex. */
function lastSignificant(source, pos) {
  let end = pos - 1;
  while (end >= 0 && /\s/.test(source[end])) end--;
  if (end < 0) return "";
  let start = end;
  while (start > 0 && /[\w$]/.test(source[start - 1])) start--;
  return source.slice(start, end + 1);
}

/** The index of the quote closing the string opened at `i` (or the line end). */
function stringEnd(source, i) {
  let k = i + 1;
  while (k < source.length && source[k] !== source[i] && source[k] !== "\n") k += source[k] === "\\" ? 2 : 1;
  return k;
}

/** The index of the `/` closing the regular expression opened at `i` (or the line end). */
function regexEnd(source, i) {
  let k = i + 1;
  let inClass = false;
  while (k < source.length && source[k] !== "\n") {
    if (source[k] === "\\") {
      k += 2;
      continue;
    }
    if (source[k] === "/" && !inClass) break;
    if (source[k] === "[") inClass = true;
    else if (source[k] === "]") inClass = false;
    k++;
  }
  return k;
}

/** One step inside a template literal: the next index, blanking literal text, pushing or popping frames. */
function templateStep(source, i, stack, blank) {
  const ch = source[i];
  if (ch === "\\") {
    blank(i, i + 2);
    return i + 2;
  }
  if (ch === "`") {
    stack.pop();
    return i + 1;
  }
  if (ch === "$" && source[i + 1] === "{") {
    stack.push({ kind: "code", depth: 0 });
    return i + 2;
  }
  blank(i, i + 1);
  return i + 1;
}

/** One step in code: the next index, skipping comments and blanking string and regex literals. */
function codeStep(source, i, stack, blank) {
  const ch = source[i];
  const next = source[i + 1];
  if (ch === "/" && next === "/") {
    const end = source.indexOf("\n", i);
    return end < 0 ? source.length : end;
  }
  if (ch === "/" && next === "*") {
    const end = source.indexOf("*/", i + 2);
    return end < 0 ? source.length : end + 2;
  }
  if (ch === '"' || ch === "'" || (ch === "/" && REGEX_PREFIX.test(lastSignificant(source, i) || "("))) {
    const end = ch === "/" ? regexEnd(source, i) : stringEnd(source, i);
    blank(i + 1, end);
    return end + 1;
  }
  const frame = stack[stack.length - 1];
  if (ch === "`") stack.push({ kind: "template" });
  else if (ch === "{") frame.depth++;
  else if (ch === "}" && frame.depth === 0 && stack.length > 1) stack.pop();
  else if (ch === "}") frame.depth--;
  return i + 1;
}

/**
 * `source` with every string, template and regular-expression literal's content blanked to spaces
 * (newlines kept, so offsets and line numbers hold). Comments and code are kept.
 */
export function blankLiterals(source) {
  const out = source.split("");
  const blank = (from, to) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  // Each frame is "code" (with a brace depth) or "template".
  const stack = [{ kind: "code", depth: 0 }];
  let i = 0;
  while (i < source.length) {
    i = stack[stack.length - 1].kind === "template" ? templateStep(source, i, stack, blank) : codeStep(source, i, stack, blank);
  }
  return out.join("");
}

/** `source` with literals and comments blanked (newlines kept), leaving only code. */
export function blankComments(source) {
  return blankLiterals(source).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (comment) => comment.replace(/[^\n]/g, " "));
}
