// Plan 270 Task 2: the CommonMark subset chat replies use (paragraphs, headings, lists, quotes, fenced and
// inline code, emphasis, links), parsed into flat styled runs for `render.ts`. Anything else stays literal text.
// Every pass is linear in the text's length: the input is model output.

/** A stretch of visible text with one formatting. `pre` is a fenced block and holds its language (`""` for none). */
export interface Run {
  readonly text: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly code?: boolean;
  readonly pre?: string;
  readonly link?: string;
  readonly quote?: boolean;
}

type Style = Omit<Run, "text">;

/** A longer link target stays text. */
const MAX_LINK_CHARS = 2_000;
/** Openers one emphasis closer looks back through, and the parentheses one link target may nest. */
const MAX_DELIMITER_DEPTH = 8;

const FENCE_OPENER = /^([ \t]*)(`{3,}|~{3,})([^`]*)$/;
const HEADING = /^ {0,3}#{1,6}[ \t]+(\S.*)$/;
const LIST_ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(\S.*)$/;
const QUOTE = /^ {0,3}>/;
const LANGUAGE = /^[A-Za-z0-9_+#.-]{1,32}/;
export const PUNCTUATION = /[\p{P}\p{S}]/u;
const ESCAPABLE = /[!-/:-@[-`{-~]/;

// --- Blocks -----------------------------------------------------------------------------------------------

interface Block {
  readonly quote: boolean;
  /** A fenced block's language; its `lines` are literal. */
  readonly pre?: string;
  readonly bold?: boolean;
  /** Text before the first line: a list item's indent and bullet. */
  readonly prefix?: string;
  readonly lines: string[];
}

/** The reply's blocks, one line-oriented pass. A blank line is an empty block, so spacing is kept as written. */
function parseBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let fence: { readonly block: Block; readonly marker: string; readonly indent: number } | undefined;
  let open: Block | undefined;
  for (const raw of text.split("\n")) {
    const quote = fence === undefined || fence.block.quote ? QUOTE.test(raw) : false;
    const line = (quote ? raw.replace(/^ {0,3}(?:> ?)+/, "") : raw).replace(/\r$/, "");
    // A quoted fence ends with its quote, like any other quoted block.
    if (fence !== undefined && fence.block.quote !== quote) fence = undefined;
    if (fence !== undefined) {
      if (closesFence(line, fence.marker)) fence = undefined;
      else fence.block.lines.push(line.slice(Math.min(fence.indent, leadingSpace(line))));
      open = undefined;
      continue;
    }
    const opener = FENCE_OPENER.exec(line);
    if (opener !== null) {
      const block: Block = { quote, pre: LANGUAGE.exec((opener[3] as string).trim())?.[0] ?? "", lines: [] };
      blocks.push(block);
      fence = { block, marker: opener[2] as string, indent: (opener[1] as string).length };
      continue;
    }
    const heading = HEADING.exec(line);
    const item = heading === null ? LIST_ITEM.exec(line) : null;
    if (heading !== null) {
      blocks.push({ quote, bold: true, lines: [(heading[1] as string).trimEnd()] });
      open = undefined;
    } else if (item !== null) {
      const marker = item[2] as string;
      open = { quote, prefix: `${item[1]}${marker.length === 1 ? "•" : marker} `, lines: [(item[3] as string).trimEnd()] };
      blocks.push(open);
    } else if (line.trim().length === 0) {
      blocks.push({ quote, lines: [""] });
      open = undefined;
    } else if (open !== undefined && open.quote === quote) {
      open.lines.push(line.trimEnd());
    } else {
      open = { quote, lines: [line.trimEnd()] };
      blocks.push(open);
    }
  }
  return blocks;
}

function leadingSpace(line: string): number {
  return line.length - line.trimStart().length;
}

function closesFence(line: string, marker: string): boolean {
  const run = line.trim();
  return run.length >= marker.length && run === (marker[0] as string).repeat(run.length);
}

/** `text` as styled runs. With `spellLinks`, a link becomes its label and its target in the text (Signal has no links). */
export function parseMarkdown(text: string, spellLinks: boolean): Run[] {
  const runs: Run[] = [];
  let previous: Block | undefined;
  for (const block of parseBlocks(text)) {
    if (block.pre !== undefined && block.lines.every((line) => line.trim().length === 0)) continue;
    const quote = block.quote ? { quote: true } : {};
    if (previous !== undefined) push(runs, "\n", previous.quote && block.quote ? quote : {});
    previous = block;
    if (block.pre !== undefined) {
      push(runs, block.lines.join("\n").trimEnd(), { ...quote, pre: block.pre });
      continue;
    }
    if (block.prefix !== undefined) push(runs, block.prefix, quote);
    for (const run of parseInline(block.lines.join("\n"), { ...quote, ...(block.bold === true ? { bold: true } : {}) }, spellLinks)) {
      push(runs, run.text, run);
    }
  }
  return spellLinks ? spellQuotes(runs) : runs;
}

/** Signal has no quote style: a quoted line starts with `> `. */
function spellQuotes(runs: readonly Run[]): Run[] {
  const out: Run[] = [];
  let lineStart = true;
  for (const run of runs) {
    for (const [index, line] of run.text.split("\n").entries()) {
      if (index > 0) {
        push(out, "\n", run);
        lineStart = true;
      }
      if (line.length === 0) continue;
      if (lineStart && run.quote === true) push(out, "> ", {});
      push(out, line, run);
      lineStart = false;
    }
  }
  return out;
}

/** Appends `text`, joined to the last run when the formatting is the same. */
function push(runs: Run[], text: string, style: Style): void {
  if (text.length === 0) return;
  const last = runs[runs.length - 1];
  const next: Run = {
    text,
    ...(style.bold === true ? { bold: true } : {}),
    ...(style.italic === true ? { italic: true } : {}),
    ...(style.code === true ? { code: true } : {}),
    ...(style.pre === undefined ? {} : { pre: style.pre }),
    ...(style.link === undefined ? {} : { link: style.link }),
    ...(style.quote === true ? { quote: true } : {}),
  };
  if (last !== undefined && sameStyle(last, next)) runs[runs.length - 1] = { ...last, text: last.text + text };
  else runs.push(next);
}

function sameStyle(a: Style, b: Style): boolean {
  return a.bold === b.bold && a.italic === b.italic && a.code === b.code && a.pre === b.pre && a.link === b.link && a.quote === b.quote;
}

// --- Inline -----------------------------------------------------------------------------------------------

interface Token {
  text: string;
  code?: boolean;
  link?: string;
  /** Net openings of a style at this token (closings are negative), summed left to right. */
  bold: number;
  italic: number;
}

interface Delimiter {
  readonly token: Token;
  readonly index: number;
  readonly char: string;
  readonly canClose: boolean;
  readonly length: number;
  count: number;
}

/** One paragraph's emphasis, code spans and links; anything that does not match stays literal. Linear in length. */
function parseInline(source: string, base: Style, spellLinks: boolean): Run[] {
  const tokens: Token[] = [];
  const delimiters: Delimiter[] = [];
  const brackets: number[] = [];
  const backticks = backtickRuns(source);
  let literal = "";
  let angle = source.indexOf(">");
  const add = (text: string, extra: Partial<Token> = {}): Token => {
    const token: Token = { text, bold: 0, italic: 0, ...extra };
    tokens.push(token);
    return token;
  };
  const flush = (): void => {
    if (literal.length > 0) add(literal);
    literal = "";
  };
  let index = 0;
  while (index < source.length) {
    const char = source[index] as string;
    if (char === "\\" && index + 1 < source.length && ESCAPABLE.test(source[index + 1] as string)) {
      literal += source[index + 1];
      index += 2;
    } else if (char === "`") {
      const length = runLength(source, index);
      const close = nextRun(backticks, length, index + length);
      flush();
      if (close === undefined) add(source.slice(index, index + length));
      else add(codeText(source.slice(index + length, close)), { code: true });
      index = close === undefined ? index + length : close + length;
    } else if (char === "*" || char === "_") {
      const length = runLength(source, index);
      flush();
      const token = add(source.slice(index, index + length));
      if (length <= 3) matchEmphasis(tokens, delimiters, token, source, index, length);
      index += length;
    } else if (char === "[" || (char === "!" && source[index + 1] === "[")) {
      flush();
      const opener = char === "[" ? "[" : "![";
      brackets.push(tokens.length);
      add(opener);
      index += opener.length;
    } else if (char === "]" && brackets.length > 0) {
      flush();
      const start = brackets.pop() as number;
      const target = source[index + 1] === "(" ? linkTarget(source, index + 2) : undefined;
      if (target === undefined) {
        literal += "]";
        index += 1;
      } else {
        closeLink(tokens, start, target.url, spellLinks);
        // Links do not nest: an outer bracket can no longer become one.
        brackets.length = 0;
        index = target.end;
      }
    } else if (char === "<") {
      // The next `>`, looked up once: many `<` before it (or none after) stay linear.
      if (angle >= 0 && angle < index) angle = source.indexOf(">", index);
      const url = safeUrl(source.slice(index + 1, Math.min(Math.max(angle, index), index + MAX_LINK_CHARS + 2)));
      if (url === undefined) {
        literal += "<";
        index += 1;
      } else {
        flush();
        add(url, spellLinks ? {} : { link: url });
        index = angle + 1;
      }
    } else {
      literal += char;
      index += 1;
    }
  }
  flush();
  return tokenRuns(tokens, base);
}

function tokenRuns(tokens: readonly Token[], base: Style): Run[] {
  const runs: Run[] = [];
  let bold = 0;
  let italic = 0;
  for (const token of tokens) {
    bold += token.bold;
    italic += token.italic;
    push(runs, token.text, {
      ...base,
      bold: base.bold === true || bold > 0,
      italic: italic > 0,
      ...(token.code === true ? { code: true } : {}),
      ...(token.link === undefined ? {} : { link: token.link }),
    });
  }
  return runs;
}

/** CommonMark emphasis for one delimiter run: closes earlier openers, then may open. */
function matchEmphasis(tokens: Token[], stack: Delimiter[], token: Token, source: string, index: number, length: number): void {
  const char = source[index] as string;
  const before = index === 0 ? " " : (source[index - 1] as string);
  const after = source[index + length] ?? " ";
  const spaceBefore = /\s/.test(before);
  const spaceAfter = /\s/.test(after);
  const punctBefore = PUNCTUATION.test(before);
  const punctAfter = PUNCTUATION.test(after);
  const left = !spaceAfter && (!punctAfter || spaceBefore || punctBefore);
  const right = !spaceBefore && (!punctBefore || spaceAfter || punctAfter);
  const canOpen = left && (char === "*" || !right || punctBefore);
  const canClose = right && (char === "*" || !left || punctAfter);
  let count = length;
  while (canClose && count > 0) {
    const at = openerFor(stack, char, length, canOpen);
    if (at === undefined) break;
    const opener = stack[at] as Delimiter;
    const used = opener.count >= 2 && count >= 2 ? 2 : 1;
    const key = used === 2 ? "bold" : "italic";
    // The style starts after the opener's token and ends at this one.
    (tokens[opener.index + 1] as Token)[key] += 1;
    token[key] -= 1;
    opener.count -= used;
    count -= used;
    opener.token.text = char.repeat(opener.count);
    stack.length = opener.count === 0 ? at : at + 1;
  }
  token.text = char.repeat(count);
  if (canOpen && count > 0) stack.push({ token, index: tokens.length - 1, char, canClose, length, count });
}

function openerFor(stack: readonly Delimiter[], char: string, length: number, canOpen: boolean): number | undefined {
  for (let at = stack.length - 1; at >= 0 && at >= stack.length - MAX_DELIMITER_DEPTH; at -= 1) {
    const opener = stack[at] as Delimiter;
    if (opener.char !== char) continue;
    // CommonMark's rule of three keeps `*foo**bar*` one emphasis.
    const blocked = (opener.canClose || canOpen) && (opener.length + length) % 3 === 0 && !(opener.length % 3 === 0 && length % 3 === 0);
    if (!blocked) return at;
  }
  return undefined;
}

function runLength(source: string, index: number): number {
  let end = index + 1;
  while (source[end] === source[index]) end += 1;
  return end - index;
}

/** Start positions of every backtick run by length, each with a cursor that only moves forward. */
function backtickRuns(source: string): Map<number, { readonly starts: number[]; next: number }> {
  const runs = new Map<number, { readonly starts: number[]; next: number }>();
  for (let index = source.indexOf("`"); index >= 0; ) {
    const length = runLength(source, index);
    const entry = runs.get(length) ?? { starts: [], next: 0 };
    entry.starts.push(index);
    runs.set(length, entry);
    index = source.indexOf("`", index + length);
  }
  return runs;
}

function nextRun(runs: Map<number, { readonly starts: number[]; next: number }>, length: number, from: number): number | undefined {
  const entry = runs.get(length);
  if (entry === undefined) return undefined;
  while (entry.next < entry.starts.length && (entry.starts[entry.next] as number) < from) entry.next += 1;
  return entry.starts[entry.next];
}

function codeText(raw: string): string {
  const text = raw.replaceAll("\n", " ");
  return text.length > 2 && text.startsWith(" ") && text.endsWith(" ") && text.trim().length > 0 ? text.slice(1, -1) : text;
}

/** The target of `[label](target "title")`, read from just past the `(`; `undefined` when it is not a link we allow. */
function linkTarget(source: string, from: number): { readonly url: string; readonly end: number } | undefined {
  let index = from;
  let depth = 0;
  for (; index < source.length && index - from <= MAX_LINK_CHARS; index += 1) {
    const char = source[index] as string;
    if (/\s/.test(char) || char === "<" || char === ">") break;
    if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    if (depth < 0) break;
    if (depth > MAX_DELIMITER_DEPTH) return undefined;
  }
  const url = safeUrl(source.slice(from, index));
  if (url === undefined) return undefined;
  if (source[index] === " ") {
    const quote = source[index + 1];
    const close = quote === '"' || quote === "'" ? source.indexOf(quote, index + 2) : -1;
    if (close < 0) return undefined;
    index = close + 1;
  }
  return source[index] === ")" ? { url, end: index + 1 } : undefined;
}

/** Only web and mail links become links; `javascript:` and every other scheme stays text. */
function safeUrl(url: string): string | undefined {
  return url.length <= MAX_LINK_CHARS && /^(?:https?:\/\/|mailto:)[^\s<>]+$/i.test(url) ? url : undefined;
}

/** Turns the tokens after the bracket at `start` into a link to `url`. */
function closeLink(tokens: Token[], start: number, url: string, spellLinks: boolean): void {
  const opener = tokens[start] as Token;
  opener.text = "";
  const label = tokens.slice(start + 1);
  const visible = label.map((token) => token.text).join("");
  if (visible.trim().length === 0) tokens.push({ text: url, bold: 0, italic: 0, ...(spellLinks ? {} : { link: url }) });
  else if (spellLinks) {
    if (visible !== url) tokens.push({ text: ` (${url})`, bold: 0, italic: 0 });
  } else {
    for (const token of label) {
      token.link = url;
      token.text = token.text.replaceAll("\n", " ");
    }
  }
}
