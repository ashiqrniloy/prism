/**
 * A reader for the two files of the sitemap protocol 0.9, `urlset` and `sitemapindex` (internal, for `web_crawl`).
 *
 * It is a small scanner and not an XML parser: it takes the `<loc>` of each `<url>` or `<sitemap>`, with or without a
 * namespace prefix, and skips everything else, so the `<image:loc>` of an extension is not taken for a page. One pass over
 * the text. A file with a DOCTYPE, an ENTITY declaration or an entity that XML does not define itself is refused whole.
 */
import { WebToolError } from "./transport.js";

export interface Sitemap {
  /** `index` lists other sitemaps, `urlset` lists pages. */
  readonly kind: "urlset" | "index";
  readonly locations: readonly string[];
}

/** The protocol's own limit per file. */
const MAX_LOCATIONS = 50_000;
const MAX_LOCATION_CHARS = 2_048;
/** `urlset > url > image:image > image:loc` is four; nothing useful is deeper. */
const MAX_DEPTH = 16;
const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function parseSitemap(xml: string): Sitemap {
  if (/<!(?:DOCTYPE|ENTITY)/iu.test(xml)) throw refused("it declares a DOCTYPE or entities");
  const open: string[] = [];
  const locations: string[] = [];
  let kind: Sitemap["kind"] | undefined;
  /** The text of the `<loc>` being read. */
  let location: string | undefined;
  for (const token of tokens(xml)) {
    if (token.kind === "text") {
      if (location !== undefined && location.length <= MAX_LOCATION_CHARS) location += token.text;
    } else if (token.kind === "end") {
      if (open.pop() !== token.name) throw refused("its tags do not match");
      if (location !== undefined && locations.length < MAX_LOCATIONS && location.trim().length <= MAX_LOCATION_CHARS)
        locations.push(location.trim());
      location = undefined;
    } else {
      if (open.length === 0) {
        if (kind !== undefined) throw refused("it has more than one root");
        kind = rootKind(token.name);
      }
      if (isLocation([...open, token.name], kind)) location = "";
      if (token.empty) location = undefined;
      else open.push(token.name);
      if (open.length > MAX_DEPTH) throw refused("it is nested too deeply");
    }
  }
  if (kind === undefined) throw refused("it is not a sitemap");
  return { kind, locations };
}

function rootKind(name: string): Sitemap["kind"] {
  const local = localName(name);
  if (local === "urlset") return "urlset";
  if (local === "sitemapindex") return "index";
  throw refused("it is not a sitemap");
}

/** `<loc>` directly in an entry of the root. */
function isLocation(path: readonly string[], kind: Sitemap["kind"] | undefined): boolean {
  const [, entry = "", name = ""] = path;
  return path.length === 3 && localName(entry) === (kind === "index" ? "sitemap" : "url") && localName(name) === "loc";
}

function localName(name: string): string {
  return name.slice(name.indexOf(":") + 1);
}

type Token =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "start"; readonly name: string; readonly empty: boolean }
  | { readonly kind: "end"; readonly name: string };

function* tokens(xml: string): Generator<Token> {
  let index = 0;
  while (index < xml.length) {
    if (xml[index] !== "<") {
      const end = until(xml, "<", index);
      yield { kind: "text", text: decode(xml.slice(index, end)) };
      index = end;
    } else if (xml.startsWith("<!--", index)) index = past(xml, "-->", index + 4);
    else if (xml.startsWith("<![CDATA[", index)) {
      const end = until(xml, "]]>", index + 9);
      yield { kind: "text", text: xml.slice(index + 9, end) };
      index = end + 3;
    } else if (xml.startsWith("<?", index)) index = past(xml, "?>", index + 2);
    else {
      const end = tagEnd(xml, index + 1);
      const tag = xml.slice(index + 1, end);
      const name = /^\/?([^\s/>]+)/u.exec(tag)?.[1];
      if (name === undefined) throw refused("it has a broken tag");
      yield tag.startsWith("/") ? { kind: "end", name } : { kind: "start", name, empty: tag.endsWith("/") };
      index = end + 1;
    }
  }
}

function until(xml: string, mark: string, from: number): number {
  const at = xml.indexOf(mark, from);
  return at === -1 ? xml.length : at;
}

function past(xml: string, mark: string, from: number): number {
  return until(xml, mark, from) + mark.length;
}

/** The index of the `>` that ends the tag; one inside a quoted attribute value does not. */
function tagEnd(xml: string, from: number): number {
  let quote = "";
  for (let index = from; index < xml.length; index++) {
    const char = xml[index] ?? "";
    if (quote !== "") {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") quote = char;
    else if (char === ">") return index;
  }
  throw refused("it has a broken tag");
}

function decode(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9A-Fa-f]{1,6})|([\w.:-]+));/gu, (_whole, decimal?: string, hex?: string, name?: string) => {
    if (name !== undefined) {
      const known = Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : undefined;
      if (known === undefined) throw refused("it uses an entity that XML does not define");
      return known;
    }
    const code = decimal === undefined ? Number.parseInt(hex ?? "0", 16) : Number.parseInt(decimal, 10);
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : "\uFFFD";
  });
}

function refused(reason: string): WebToolError {
  return new WebToolError("ERR_PRISM_WEB_RESPONSE", `the sitemap is refused because ${reason}`);
}
