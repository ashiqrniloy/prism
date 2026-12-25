// The new text of a mail: HTML to text without rendering or fetching anything, and the quoted history and signature
// taken off. Every pass reads the text once: it comes from outside.

/** Lines an `On … wrote:` marker may be wrapped over, and its longest length. */
const MAX_MARKER_LINES = 3;
const MAX_MARKER_CHARS = 400;
/** The part of a tag in which its `href` is looked for. */
const MAX_TAG_CHARS = 4_096;

const ORIGINAL_MESSAGE = /^-{2,} ?original message ?-{2,}$/i;

/** The last line of an `On <date>, <name> wrote:` marker that starts at `at`. */
function markerEnd(lines: readonly string[], at: number): number | undefined {
  if (!/^On\s/.test(lines[at] as string)) return undefined;
  let marker = "";
  for (let line = at; line < lines.length && line < at + MAX_MARKER_LINES; line += 1) {
    marker += ` ${(lines[line] as string).trim()}`;
    if (marker.length > MAX_MARKER_CHARS) return undefined;
    // The digit is the date: a sentence of the sender can end in "wrote:" too.
    if (marker.endsWith("wrote:")) return /\d/.test(marker) ? line : undefined;
  }
  return undefined;
}

/** The mail's own text: no `>` lines, no `On … wrote:` marker, nothing from the signature (`-- `) on. */
export function stripReply(text: string): string {
  const lines = text.split(/\r\n|\r|\n/);
  const kept: string[] = [];
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at] as string;
    if (line.startsWith(">")) continue;
    const trimmed = line.trimEnd();
    if (trimmed === "--" || ORIGINAL_MESSAGE.test(trimmed)) break;
    const end = markerEnd(lines, at);
    if (end === undefined) {
      kept.push(trimmed);
      continue;
    }
    let next = end + 1;
    while (next < lines.length && (lines[next] as string).trim().length === 0) next += 1;
    // What follows the marker without `>` is the quoted mail as well.
    if (next < lines.length && !(lines[next] as string).startsWith(">")) break;
    at = end;
  }
  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const HIDDEN: ReadonlySet<string> = new Set(["script", "style", "head", "title", "template"]);
const BLOCKS: ReadonlySet<string> = new Set(
  "address article aside blockquote body div dl dd dt fieldset footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table tr ul".split(
    " ",
  ),
);
const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  hellip: "…",
  bull: "•",
  euro: "€",
};

function decodeEntities(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-z]{2,6}));/g, (whole, decimal, hex, name) => {
    if (name !== undefined) return ENTITIES[name] ?? whole;
    const point = decimal === undefined ? Number.parseInt(hex, 16) : Number(decimal);
    return point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff) ? "\ufffd" : String.fromCodePoint(point);
  });
}

function hrefOf(tag: string): string | undefined {
  const match = /\shref\s{0,8}=\s{0,8}(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag.slice(0, MAX_TAG_CHARS));
  const href = decodeEntities(match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim();
  return /^(?:https?:\/\/|mailto:)\S+$/i.test(href) ? href : undefined;
}

/** Collects lines; text inside a `<blockquote>` is written as quoted mail text, so `stripReply` drops it. */
class TextLines {
  readonly lines: string[] = [];
  quotes = 0;
  private line = "";

  add(text: string): void {
    this.line += text;
  }

  break(): void {
    this.lines.push(`${this.quotes > 0 ? "> " : ""}${this.line.trim()}`);
    this.line = "";
  }

  block(): void {
    if (this.line.trim().length > 0) this.break();
    this.line = "";
  }
}

/** The visible text of an HTML mail. Links keep their target; images, styles and scripts are dropped. */
export function htmlToText(html: string): string {
  const out = new TextLines();
  const links: Array<{ readonly href: string | undefined; label: string }> = [];
  let hidden: string | undefined;
  const text = (raw: string): void => {
    if (hidden !== undefined || raw.length === 0) return;
    const clean = decodeEntities(raw).replace(/\s+/g, " ");
    const link = links[links.length - 1];
    if (link !== undefined && link.label.length < MAX_TAG_CHARS) link.label += clean;
    out.add(clean);
  };
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open < 0) break;
    text(html.slice(at, open));
    const comment = html.startsWith("<!--", open);
    const close = html.indexOf(comment ? "-->" : ">", open);
    // Nothing closes any more: the rest cannot be read as HTML.
    if (close < 0) {
      if (!comment) text(html.slice(open));
      at = html.length;
      break;
    }
    at = close + (comment ? 3 : 1);
    if (comment) continue;
    const tag = html.slice(open, close);
    const name = /^<(\/?)([A-Za-z][A-Za-z0-9]{0,15})/.exec(tag);
    if (name === null) {
      if (!/^<[!?/]/.test(tag)) text(html.slice(open, at));
      continue;
    }
    const element = (name[2] as string).toLowerCase();
    const closing = name[1] === "/";
    if (HIDDEN.has(element)) {
      if (!closing) hidden ??= element;
      else if (hidden === element) hidden = undefined;
    } else if (hidden === undefined) applyTag(out, links, element, closing, tag);
  }
  text(html.slice(at));
  out.block();
  return out.lines.join("\n").replace(/\n{3,}/g, "\n\n");
}

function applyTag(
  out: TextLines,
  links: Array<{ readonly href: string | undefined; label: string }>,
  element: string,
  closing: boolean,
  tag: string,
): void {
  if (element === "br") out.break();
  else if (element === "td" || element === "th") out.add(closing ? "" : " ");
  else if (element === "a") {
    if (!closing) links.push({ href: hrefOf(tag), label: "" });
    else {
      const link = links.pop();
      if (link?.href !== undefined && link.label.trim() !== link.href) out.add(` (${link.href})`);
    }
  } else if (BLOCKS.has(element)) {
    out.block();
    if (element === "blockquote") out.quotes = Math.max(0, out.quotes + (closing ? -1 : 1));
    if (element === "li" && !closing) out.add("• ");
    if (element === "p" && closing) out.break();
  }
}
