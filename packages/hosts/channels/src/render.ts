// Plan 270 Task 2: a final reply's Markdown, rendered for one platform. The reply is parsed once into styled
// runs (visible text plus its formatting), the runs are split into pieces that fit one message, and each piece
// is rendered on its own, so formatting cut by a split is closed in one message and reopened in the next.
// Discord reads Markdown itself: its adapter splits the source with `chunkText` and never comes here.
import { preferredBreak } from "./adapter-kit.js";
import { cardParts } from "./approval-card.js";
import { PUNCTUATION, parseMarkdown, type Run } from "./markdown.js";

/** `"markdown"` renders a final reply's Markdown for the platform; `"plain"` sends its text as written. */
export type ChannelTextFormat = "markdown" | "plain";

export type RenderPlatform = "slack" | "telegram" | "signal" | "teams" | "google-chat" | "email" | "whatsapp";

/** One message of a rendered reply. */
export interface RenderedPiece {
  /** The platform's markup; for Signal the visible text, formatted by `styles`. */
  readonly text: string;
  /** The visible text without markup, for a send the platform refused to parse. */
  readonly plain: string;
  /** signal-cli `textStyle` ranges (`start:length:STYLE`, UTF-16 offsets into `text`). */
  readonly styles: readonly string[];
}

const ZERO_WIDTH_SPACE = "\u200b";

export function assertTextFormat(format: unknown, platform: string): void {
  if (format !== undefined && format !== "markdown" && format !== "plain") {
    throw new TypeError(`${platform} format must be "markdown" or "plain"`);
  }
}

/** The whole text as one message, however long: `renderPieces` is what a send uses. */
export function render(platform: RenderPlatform, text: string): string {
  return renderPieces(platform, text, Number.MAX_SAFE_INTEGER)
    .map((piece) => piece.text)
    .join("\n");
}

/**
 * Renders `text` as messages of at most `maxChars` UTF-16 units: the markup for Slack, Teams and Google Chat, the visible text for
 * Telegram (which counts after parsing its tags) and Signal. Breaks like `chunkText`: at a paragraph, a line
 * or a word, and inside a fenced block only when the block alone exceeds the limit.
 */
export function renderPieces(platform: RenderPlatform, text: string, maxChars: number): readonly RenderedPiece[] {
  const runs = parseMarkdown(text, platform === "signal" || platform === "whatsapp");
  return splitRuns(runs, maxChars, platform === "signal" ? visibleCost : MARKUP[platform].cost).map((piece) =>
    renderPiece(platform, piece),
  );
}

function renderPiece(platform: RenderPlatform, piece: readonly Run[]): RenderedPiece {
  const plain = piece.map((run) => run.text).join("");
  if (platform === "signal") return { text: plain, plain, styles: signalStyles(piece) };
  return { text: renderTagged(piece, MARKUP[platform].dialect), plain, styles: [] };
}

/** An approval card as one message: its code blocks are formatted, everything else is sent as written. */
export function renderCard(platform: RenderPlatform, text: string): RenderedPiece {
  const runs = cardParts(text).map((part, index): Run => (index % 2 === 1 ? { text: part, pre: "" } : { text: part }));
  const piece = renderPiece(
    platform,
    runs.filter((run) => run.text.length > 0),
  );
  return { ...piece, plain: text };
}

// --- Splitting --------------------------------------------------------------------------------------------

interface Cost {
  /** Units a run's markup may add to one piece, at most. */
  run(run: Run): number;
  point(point: string, run: Run): number;
}

const visibleCost: Cost = { run: () => 0, point: (point) => point.length };

/** Splits runs into pieces whose cost fits `max`; blank edges of a piece are dropped, and blank pieces too. */
function splitRuns(runs: readonly Run[], max: number, cost: Cost): Run[][] {
  const text = runs.map((run) => run.text).join("");
  const starts: number[] = [];
  const blocks: Array<{ readonly start: number; readonly end: number }> = [];
  let offset = 0;
  for (const run of runs) {
    starts.push(offset);
    if (run.pre !== undefined) blocks.push({ start: offset, end: offset + run.text.length });
    offset += run.text.length;
  }
  const pieces: Run[][] = [];
  let from = 0;
  let first = 0;
  while (from < text.length) {
    while (first + 1 < runs.length && (starts[first + 1] as number) <= from) first += 1;
    const limit = fittingLength(runs, starts, first, from, max, cost);
    let cut = text.length - from;
    if (limit < cut) {
      // Two units past the window: `preferredBreak` looks at the separator after it.
      const window = text.slice(from, from + limit + 2);
      const near = blocks
        .filter((block) => block.end > from && block.start < from + limit + 2)
        .map((block) => ({ start: block.start - from, end: block.end - from }));
      cut = preferredBreak(window, limit, near) ?? blockBreak(window, limit, near);
    }
    const piece = sliceRuns(runs, starts, first, from, from + cut, text);
    if (piece.length > 0) pieces.push(piece);
    from += cut;
  }
  return pieces;
}

/** How much of the text from `from` fits one piece; at least one code point. */
function fittingLength(runs: readonly Run[], starts: readonly number[], first: number, from: number, max: number, cost: Cost): number {
  let used = 0;
  let length = 0;
  for (let index = first; index < runs.length; index += 1) {
    const run = runs[index] as Run;
    used += cost.run(run);
    for (let at = Math.max(0, from - (starts[index] as number)); at < run.text.length; ) {
      const point = String.fromCodePoint(run.text.codePointAt(at) as number);
      used += cost.point(point, run);
      if (used > max) return length === 0 ? point.length : length;
      length += point.length;
      at += point.length;
    }
  }
  return length;
}

/** A break where no better one exists: after a whole line of the fenced block that fills the window, else a hard cut. */
function blockBreak(window: string, limit: number, blocks: readonly { readonly start: number; readonly end: number }[]): number {
  if (!blocks.some((block) => block.start <= 0 && block.end > limit)) return limit;
  const newline = window.lastIndexOf("\n", limit - 1);
  return newline > 0 ? newline + 1 : limit;
}

function sliceRuns(runs: readonly Run[], starts: readonly number[], first: number, from: number, to: number, text: string): Run[] {
  const slice = text.slice(from, to);
  // Leading spaces are kept (a code line's indentation); a blank first line is not.
  const start = from + (/^\n+/.exec(slice)?.[0].length ?? 0);
  const end = from + slice.trimEnd().length;
  const piece: Run[] = [];
  for (let index = first; index < runs.length && (starts[index] as number) < end; index += 1) {
    const run = runs[index] as Run;
    const base = starts[index] as number;
    const part = run.text.slice(Math.max(0, start - base), end - base);
    if (part.length > 0) piece.push({ ...run, text: part });
  }
  return piece;
}

// --- Markup -----------------------------------------------------------------------------------------------

/** One open tag. Two runs share it when `key` is equal. */
interface Layer {
  readonly key: string;
  readonly open: string;
  readonly close: string;
}

interface Dialect {
  /** The run's tags, outermost first. */
  layers(run: Run): Layer[];
  /** The run's text inside its tags. */
  text(run: Run, atLineStart: boolean): string;
  /** Slack, Teams and Google Chat: markers end at a line break, and quotes are a `>` on every line. */
  readonly lineMarkup: boolean;
  /** Slack: a marker counts only at a word boundary. */
  readonly wordMarkers?: boolean;
  /** Teams and Google Chat: a line after a quoted one stays in the quote unless a blank line ends it. */
  readonly lazyQuotes?: boolean;
}

/** Slack `mrkdwn` control characters; escaping keeps model text from forming `<!channel>` or links. */
export function escapeCodePoint(codePoint: string): string {
  return codePoint === "&" ? "&amp;" : codePoint === "<" ? "&lt;" : codePoint === ">" ? "&gt;" : codePoint;
}

export function escapeControls(text: string): string {
  return text.replace(/[&<>]/g, escapeCodePoint);
}

function slackUrl(url: string): string {
  return escapeControls(url.replaceAll("|", "%7C"));
}

const SLACK: Dialect = {
  lineMarkup: true,
  wordMarkers: true,
  text: (run) => escapeControls(run.text),
  layers(run) {
    // A backtick inside code would end it: such code is sent as text.
    if (run.pre !== undefined) return run.text.includes("```") ? [] : [{ key: "pre", open: "```\n", close: "\n```" }];
    if (run.text === "\n") return [];
    return [
      ...(run.bold === true ? [{ key: "b", open: "*", close: "*" }] : []),
      ...(run.italic === true ? [{ key: "i", open: "_", close: "_" }] : []),
      ...(run.link === undefined ? [] : [{ key: `a:${run.link}`, open: `<${slackUrl(run.link)}|`, close: ">" }]),
      ...(run.code === true && run.link === undefined && !run.text.includes("`") ? [{ key: "c", open: "`", close: "`" }] : []),
    ];
  },
};

/** The most markup one stretch of a run adds: every marker opened and closed, each side with a zero-width space. */
function slackMarkup(run: Run): number {
  if (run.pre !== undefined) return 8;
  const markers = (run.bold === true ? 4 : 0) + (run.italic === true ? 4 : 0) + (run.code === true ? 4 : 0);
  return markers + (run.link === undefined ? 0 : slackUrl(run.link).length + 3) + (run.quote === true ? 1 : 0);
}

const slackCost: Cost = {
  run: slackMarkup,
  // A line break closes and reopens the run's markers, and a quoted line starts with `>`.
  point: (point, run) => (point === "\n" && run.pre === undefined ? 1 + slackMarkup(run) : escapeCodePoint(point).length),
};

/** WhatsApp has Slack's markers but no links, mentions or escapes: the parser has already spelled links and quotes out. */
const WHATSAPP: Dialect = { ...SLACK, text: (run) => run.text };

const whatsappCost: Cost = {
  run: slackMarkup,
  point: (point, run) => (point === "\n" && run.pre === undefined ? 1 + slackMarkup(run) : point.length),
};

const TELEGRAM: Dialect = {
  lineMarkup: false,
  text: (run) => escapeControls(run.text),
  layers(run) {
    const quote = run.quote === true ? [{ key: "q", open: "<blockquote>", close: "</blockquote>" }] : [];
    if (run.pre !== undefined) {
      const pre =
        run.pre === ""
          ? { key: "pre", open: "<pre>", close: "</pre>" }
          : { key: "pre", open: `<pre><code class="language-${run.pre}">`, close: "</code></pre>" };
      return [...quote, pre];
    }
    // Telegram allows no other style on code; a link to code keeps the link.
    if (run.code === true && run.link === undefined) return [...quote, { key: "c", open: "<code>", close: "</code>" }];
    return [
      ...quote,
      ...(run.link === undefined
        ? []
        : [{ key: `a:${run.link}`, open: `<a href="${escapeControls(run.link).replaceAll('"', "&quot;")}">`, close: "</a>" }]),
      ...(run.bold === true ? [{ key: "b", open: "<b>", close: "</b>" }] : []),
      ...(run.italic === true ? [{ key: "i", open: "<i>", close: "</i>" }] : []),
    ];
  },
};

/** HTML for a mail. It differs from Telegram's in what a mail program needs: line breaks and indents as markup. */
const EMAIL: Dialect = {
  lineMarkup: false,
  layers: (run) => TELEGRAM.layers(run),
  text(run, atLineStart) {
    const escaped = escapeControls(run.text);
    if (run.pre !== undefined) return escaped;
    const indent = (line: string) => line.replace(/^[ \t]+/, (space) => "&nbsp;".repeat(space.length));
    return escaped
      .split("\n")
      .map((line, index) => (index > 0 || atLineStart ? indent(line) : line))
      .join("<br>\n");
  },
};

/** Code Teams can take as code: a fence or backtick inside it would end it, so such code is sent as text. */
function teamsCode(run: Run): boolean {
  if (run.pre !== undefined) return !run.text.includes("```");
  return run.code === true && run.link === undefined && !run.text.includes("`");
}

function teamsUrl(url: string): string {
  return url.replaceAll("&", "&amp;").replace(/[()\\[\]*_`$]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Characters that would start markup, HTML, math or an image. An underscore inside a word starts nothing. */
const TEAMS_SPECIAL = /[&<>*`[\]$\\~]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu;

/** Text as character references, which can never form Markdown or HTML. Tables are left to Teams. */
function teamsText(text: string, atLineStart: boolean): string {
  return text
    .split("\n")
    .map((line, index) => {
      const escaped = line.replace(TEAMS_SPECIAL, (char) => (/[&<>]/.test(char) ? escapeCodePoint(char) : `&#${char.charCodeAt(0)};`));
      if (index === 0 && !atLineStart) return escaped;
      // An indented line would be a code block, and a leading `#` a heading.
      return escaped.replace(/^[ \t]+/, (space) => "\u00a0".repeat(space.length)).replace(/^#/, "&#35;");
    })
    .join("  \n");
}

/** Teams `extendedmarkdown`, written from the parsed runs: what the model wrote never reaches Teams as markup. */
const TEAMS: Dialect = {
  lineMarkup: true,
  lazyQuotes: true,
  text: (run, atLineStart) => (teamsCode(run) ? run.text : teamsText(run.text, atLineStart)),
  layers(run) {
    if (run.pre !== undefined) return teamsCode(run) ? [{ key: "pre", open: `\`\`\`${run.pre}\n`, close: "\n```" }] : [];
    if (run.text === "\n") return [];
    return [
      ...(run.link === undefined ? [] : [{ key: `a:${run.link}`, open: "[", close: `](${teamsUrl(run.link)})` }]),
      ...(run.bold === true ? [{ key: "b", open: "**", close: "**" }] : []),
      ...(run.italic === true ? [{ key: "i", open: "*", close: "*" }] : []),
      ...(teamsCode(run) ? [{ key: "c", open: "`", close: "`" }] : []),
    ];
  },
};

function teamsMarkup(run: Run): number {
  if (run.pre !== undefined) return run.pre.length + 8;
  const markers = (run.bold === true ? 4 : 0) + (run.italic === true ? 2 : 0) + (run.code === true ? 2 : 0);
  return markers + (run.link === undefined ? 0 : teamsUrl(run.link).length + 4) + 2;
}

const teamsCost: Cost = {
  run: teamsMarkup,
  // An upper bound: the longest reference is six units, and a line break is two spaces and the break.
  point: (point, run) =>
    point === "\n" ? 3 + (run.pre === undefined ? teamsMarkup(run) : 0) : /[&<>*`[\]$\\~_#]/.test(point) ? 6 : point.length,
};

/** Characters that would start markup, a mention or a link, and an ampersand that would start a character reference. */
const GOOGLE_SPECIAL = /[\\`*<>[\]~]|&(?=#?[A-Za-z0-9]{1,32};)|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu;

/** Brackets that close inside a URL. */
const URL_BRACKETS = /\[[^\s<>\\`|[\]]*\]/.source;
/** A special character, or as the first group a bare URL. It ends before a marker, as Markdown's autolinks do. */
const GOOGLE_TOKEN = new RegExp(
  `(https?://(?:[^\\s<>\\\\\`|[\\]]|${URL_BRACKETS})*(?:[^\\s<>\\\\\`|[\\]*~_]|${URL_BRACKETS}))|${GOOGLE_SPECIAL.source}`,
  "giu",
);

/** A backslash before every special character. In a bare URL it would break the link, so they are percent-encoded there. */
function googleEscape(line: string): string {
  return line.replace(GOOGLE_TOKEN, (token, url?: string) =>
    url === undefined
      ? `\\${token}`
      : url.replace(GOOGLE_SPECIAL, (char) => (char === "&" ? "\\&" : `%${char.charCodeAt(0).toString(16).toUpperCase()}`)),
  );
}

/** A line start Markdown reads as a heading or a list, and one that may also be a table's second row. */
const GOOGLE_BLOCK = /^[#+=-]/;
const GOOGLE_BLOCK_NOT_TABLE = /^(?:#|[-+=](?!.*\|))/;

const googleLabel = (line: string): string => line.replace(GOOGLE_SPECIAL, "\\$&");

/** Text with Markdown's backslash escapes, except in tables: Google Chat draws them. */
function googleText(text: string, atLineStart: boolean, block = GOOGLE_BLOCK_NOT_TABLE, escape = googleEscape): string {
  return text
    .split("\n")
    .map((line, index) => {
      const escaped = escape(line);
      if (index === 0 && !atLineStart) return escaped;
      // An indented line would be a code block.
      return escaped.replace(/^[ \t]+/, (space) => "\u00a0".repeat(space.length)).replace(block, "\\$&");
    })
    .join("  \n");
}

/** Text as written, for a Google Chat message that must be read as Markdown: Chat has no plain mode. */
export function googleChatPlain(text: string): string {
  return googleText(text, true, GOOGLE_BLOCK)
    .replaceAll("|", "\\|")
    .replace(/^(\d{1,9})(?=[.)] )/gm, "$1\\");
}

/** Google Chat's Markdown mode (`MARKUP_SYNTAX_MARKDOWN`); its own older syntax has no escapes at all. */
const GOOGLE_CHAT: Dialect = {
  lineMarkup: true,
  lazyQuotes: true,
  text(run, atLineStart) {
    if (teamsCode(run)) return run.text;
    // The label of a link is no link itself.
    return run.link === undefined ? googleText(run.text, atLineStart) : googleText(run.text, atLineStart, undefined, googleLabel);
  },
  // Google's page shows no fence with a language.
  layers: (run) => (run.pre !== undefined && teamsCode(run) ? [{ key: "pre", open: "```\n", close: "\n```" }] : TEAMS.layers(run)),
};

const googleCost: Cost = {
  run: (run) => teamsMarkup(run) + 1,
  // An upper bound: an escape is two units or in a URL three, and a line break is two spaces, the break and the next line's escape.
  point: (point, run) =>
    point === "\n"
      ? 4 + (run.pre === undefined ? teamsMarkup(run) : 0)
      : /[*[\]~_]/.test(point)
        ? 3
        : /[\\`<>&]/.test(point)
          ? 2
          : point.length,
};

/** Signal has no markup: its formatting is `signalStyles`. */
const MARKUP: Readonly<Record<Exclude<RenderPlatform, "signal">, { readonly dialect: Dialect; readonly cost: Cost }>> = {
  slack: { dialect: SLACK, cost: slackCost },
  telegram: { dialect: TELEGRAM, cost: visibleCost },
  teams: { dialect: TEAMS, cost: teamsCost },
  "google-chat": { dialect: GOOGLE_CHAT, cost: googleCost },
  whatsapp: { dialect: WHATSAPP, cost: whatsappCost },
  email: { dialect: EMAIL, cost: visibleCost },
};

/** Whether a marker next to `char` would not count as one: Slack formats only at a word boundary. */
function needsGap(char: string | undefined): boolean {
  return char !== undefined && !/\s/.test(char) && !PUNCTUATION.test(char);
}

function renderTagged(piece: readonly Run[], dialect: Dialect): string {
  const runs = dialect.lineMarkup ? piece.flatMap(splitLines) : piece;
  const open: Layer[] = [];
  let out = "";
  let previous: string | undefined;
  let afterQuote = false;
  for (const run of runs) {
    const layers = dialect.layers(run);
    let shared = 0;
    while (shared < open.length && open[shared]?.key === layers[shared]?.key) shared += 1;
    const gap = dialect.wordMarkers === true && run.pre === undefined;
    const atLineStart = previous === undefined || previous === "\n";
    if (open.length > shared) {
      while (open.length > shared) out += (open.pop() as Layer).close;
      if (gap && needsGap(run.text[0])) out += ZERO_WIDTH_SPACE;
    } else if (layers.length > shared && gap && needsGap(previous)) out += ZERO_WIDTH_SPACE;
    // The quote marker goes before any other, once a line.
    if (dialect.lineMarkup && run.pre === undefined && run.text !== "\n" && atLineStart) {
      if (run.quote === true) out += ">";
      else if (afterQuote && dialect.lazyQuotes === true) out += "\n";
      afterQuote = run.quote === true;
    }
    for (const layer of layers.slice(shared)) {
      out += layer.open;
      open.push(layer);
    }
    out += dialect.text(run, atLineStart);
    previous = run.text[run.text.length - 1];
  }
  while (open.length > 0) out += (open.pop() as Layer).close;
  return out;
}

/** Line breaks as their own runs, so no marker spans one. */
function splitLines(run: Run): Run[] {
  if (run.pre !== undefined || !run.text.includes("\n")) return [run];
  return run.text
    .split(/(\n)/)
    .filter((text) => text.length > 0)
    .map((text) => ({ ...run, text }));
}

function signalStyles(piece: readonly Run[]): string[] {
  const styles: string[] = [];
  const collect = (name: string, has: (run: Run) => boolean): void => {
    let offset = 0;
    let start: number | undefined;
    for (const run of piece) {
      if (has(run)) start ??= offset;
      else if (start !== undefined) {
        styles.push(`${start}:${offset - start}:${name}`);
        start = undefined;
      }
      offset += run.text.length;
    }
    if (start !== undefined) styles.push(`${start}:${offset - start}:${name}`);
  };
  collect("BOLD", (run) => run.bold === true);
  collect("ITALIC", (run) => run.italic === true);
  collect("MONOSPACE", (run) => run.code === true || run.pre !== undefined);
  return styles;
}
