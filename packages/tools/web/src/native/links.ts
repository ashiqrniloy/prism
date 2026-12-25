/**
 * The links of an HTML page that a polite crawler may follow (internal, for `web_crawl`).
 *
 * They are read from the HTML itself with the tag scanner of `./convert.ts`, not from the converted article: Readability
 * drops navigation, and a page that is too deep or too large to convert still has links this way. Links in comments, scripts
 * and other raw text do not count.
 *
 * It is one pass, linear in the page: a long `<base href>` or link is not resolved, and only so many links are. The
 * conversion worker runs it (`./convert.ts`), so a page that is slow all the same meets a deadline off the event loop.
 */
import type { WebPageLinks } from "../types.js";
import { decodeEntities, nextToken, RAW_TEXT, rawTextEnd } from "./convert.js";

const MAX_LINKS = 1_000;
const MAX_LINK_CHARS = 2_048;
/** Links that are looked at, also those that are then left out. */
const MAX_HREFS = 10_000;

/**
 * Links to the origin of `pageUrl`, resolved against `<base href>`. A link with `rel="nofollow"` is left out, and a page with
 * `<meta name="robots" content="nofollow">` (or `none`) has none.
 */
export function pageLinks(html: string, pageUrl: string): WebPageLinks {
  const { origin } = new URL(pageUrl);
  const { base = "", hrefs, more, nofollow } = readTags(html);
  if (nofollow) return { urls: [] };
  // A browser would use a longer base too, but every link would then cost its length, and be too long to keep.
  const from = base.length > MAX_LINK_CHARS ? pageUrl : (parse(base, pageUrl)?.toString() ?? pageUrl);
  const urls = new Set<string>();
  for (const href of hrefs) {
    const url = parse(href, from);
    if (url === undefined || url.origin !== origin || url.username !== "" || url.password !== "") continue;
    url.hash = "";
    const link = url.toString();
    if (link.length > MAX_LINK_CHARS || urls.has(link)) continue;
    if (urls.size === MAX_LINKS) return { urls: [...urls], truncated: true };
    urls.add(link);
  }
  return { urls: [...urls], ...(more ? { truncated: true } : {}) };
}

interface PageTags {
  readonly base?: string;
  readonly hrefs: readonly string[];
  /** The page has more links than `hrefs`. */
  readonly more: boolean;
  readonly nofollow: boolean;
}

function readTags(html: string): PageTags {
  let base: string | undefined;
  let nofollow = false;
  let more = false;
  const hrefs: string[] = [];
  let index = 0;
  for (let token = nextToken(html, index); token !== undefined; token = nextToken(html, index)) {
    const start = index;
    index = token.end;
    if (token.kind !== "start") continue;
    const { name } = token;
    if (name === "a" || name === "area") {
      const { href, rel } = attributes(html.slice(start, token.end));
      if (href === undefined || href.length > MAX_LINK_CHARS || words(rel).includes("nofollow")) continue;
      if (hrefs.length < MAX_HREFS) hrefs.push(href);
      else more = true;
    } else if (name === "base") base ??= attributes(html.slice(start, token.end)).href;
    else if (name === "meta") nofollow ||= saysNofollow(attributes(html.slice(start, token.end)));
    else if (RAW_TEXT.has(name)) index = rawTextEnd(html, name, index);
  }
  return { ...(base === undefined ? {} : { base }), hrefs, more, nofollow };
}

function saysNofollow({ name, content }: Readonly<Record<string, string>>): boolean {
  return name?.trim().toLowerCase() === "robots" && words(content).some((word) => word === "nofollow" || word === "none");
}

function words(value: string | undefined): readonly string[] {
  return value?.toLowerCase().split(/[\s,]+/u) ?? [];
}

/** The attributes of one start tag by lower-case name; the first of a repeated one counts. */
function attributes(tag: string): Readonly<Record<string, string>> {
  const found: Record<string, string> = Object.create(null);
  // Past `<name`. Every alternative starts where the one before it ended, so the scan never goes back.
  const pattern = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/gu;
  pattern.lastIndex = tag.search(/[\s/]/u) + 1 || tag.length;
  for (const [, name = "", double, single, bare] of tag.matchAll(pattern))
    found[name.toLowerCase()] ??= decodeEntities(double ?? single ?? bare ?? "");
  return found;
}

function parse(href: string, base: string): URL | undefined {
  const url = URL.canParse(href, base) ? new URL(href, base) : undefined;
  return url?.protocol === "https:" || url?.protocol === "http:" ? url : undefined;
}
