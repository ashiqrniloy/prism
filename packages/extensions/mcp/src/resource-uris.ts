import type { McpResourceLists } from "./config.js";

/** The model repeats a URI to read it, and a longer one is no use in its context. */
export const MAX_RESOURCE_URI_CHARS = 2048;

const UNRESERVED = /[A-Za-z0-9._~-]/;
const decodeOnce = (text: string): string =>
  text.replace(/%([0-9a-f]{2})/gi, (_escape, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
/** Enough for any URI a server decodes more than once; one that still changes after this is refused. */
const MAX_DECODES = 8;

/**
 * One spelling per URI, for comparing it with the host's prefixes: escapes of plain characters decoded, `.` and `..`
 * resolved, repeated slashes joined, scheme and host in lower case, user info dropped. `undefined` for a string that is
 * not an absolute URI. Never sent to the server.
 */
export function normalizedUri(uri: string): string | undefined {
  const plain = uri.replace(/%([0-9a-f]{2})/gi, (escape, hex: string) => {
    const char = String.fromCharCode(Number.parseInt(hex, 16));
    return UNRESERVED.test(char) ? char : escape.toUpperCase();
  });
  if (!URL.canParse(plain)) return undefined;
  const url = new URL(plain);
  url.username = "";
  url.password = "";
  url.pathname = url.pathname.replace(/\/{2,}/g, "/");
  // The URL parser does this for `https:` and the like only.
  return url.href.replace(/^[^:/?#]+:\/\/[^/?#]*/, (start) => start.toLowerCase());
}

/**
 * The widest reading of a normalized URI, for deny prefixes only: every escape decoded, however often it was encoded,
 * backslashes and repeated slashes joined, an absent authority the same as an empty one, no root dot after the host.
 * `undefined` for one that still changes after `MAX_DECODES`.
 */
function widestReading(normalized: string): string | undefined {
  let text = normalized;
  for (let round = 0; round < MAX_DECODES; round += 1) {
    // URL parsers drop tabs and line breaks.
    const decoded = decodeOnce(text).replace(/[\t\n\r]/g, "");
    if (decoded === text) {
      const [, scheme = "", authority, path = ""] = /^([^:]*:)(?:\/\/([^/]*))?([\s\S]*)$/.exec(text.replaceAll("\\", "/")) ?? [];
      const rest = path.replace(/\/{2,}/g, "/");
      if (authority === undefined) return rest.startsWith("/") ? `${scheme}//${rest}` : `${scheme}${rest}`;
      const host = authority.toLowerCase();
      return `${scheme}//${rest === "" ? host : host.replace(/\.(?=(?::\d+)?$)/, "")}${rest}`;
    }
    text = decoded;
  }
  return undefined;
}

/** `prefix` covers `uri` whole or up to a segment end, so `https://a.example` does not cover `https://a.example.net`. */
function coversSegments(prefix: string, uri: string): boolean {
  if (!uri.startsWith(prefix)) return false;
  return uri.length === prefix.length || /[/:?#]$/.test(prefix) || /[/?#]/.test(uri.charAt(prefix.length));
}

const normalizedAll = (prefixes: readonly string[] | undefined): readonly string[] =>
  (prefixes ?? []).map(normalizedUri).filter((prefix) => prefix !== undefined);

/** Whether a `deny` prefix covers a normalized URI in any reading a server may take. One that cannot be read is covered. */
function isDenied(deny: readonly string[] | undefined, normalized: string): boolean {
  const prefixes = normalizedAll(deny);
  if (prefixes.length === 0) return false;
  // A server may decode `hr%2Fpay` to `hr/pay`; the parser then resolves any `..` that this uncovers.
  const slashed = normalizedUri(normalized.replace(/%(?:2f|5c)/gi, "/")) ?? normalized;
  const decoded = widestReading(slashed);
  if (decoded === undefined) return true;
  // Decoding can uncover a `.` segment, user info or an empty port, which a server that then parses the text drops.
  const parsed = widestReading(normalizedUri(decoded) ?? decoded);
  if (parsed === undefined) return true;
  return prefixes.some((prefix) => {
    if (normalized.startsWith(prefix) || slashed.startsWith(prefix)) return true;
    const widest = widestReading(prefix) ?? "";
    return decoded.startsWith(widest) || parsed.startsWith(widest);
  });
}

/** Whether the host's lists let the model see this URI. With a list set, a URI that cannot be compared is refused. */
export function isResourceAllowed(lists: McpResourceLists, uri: string): boolean {
  if (lists.allow === undefined && lists.deny === undefined) return true;
  const normalized = normalizedUri(uri);
  if (normalized === undefined) return false;
  if (isDenied(lists.deny, normalized)) return false;
  return lists.allow === undefined || normalizedAll(lists.allow).some((prefix) => coversSegments(prefix, normalized));
}

/** Whether a `..` segment hides anywhere in the URI, plain or percent-encoded any number of times. */
export function hasParentSegment(uri: string): boolean {
  // URL parsers drop tabs and line breaks, so `.<tab>.` is a parent segment too.
  let text = uri.replace(/[\t\n\r]/g, "");
  for (let round = 0; round < MAX_DECODES; round += 1) {
    if (text.split(/[/\\?#&=,;:]/).some((segment) => segment.trim() === "..")) return true;
    const decoded = decodeOnce(text).replace(/[\t\n\r]/g, "");
    if (decoded === text) return false;
    text = decoded;
  }
  return true;
}

/**
 * Whether a listed template can lead to an allowed URI, judged by its literal start. This only keeps hopeless templates
 * out of the listing: the expanded URI is checked again before it is read.
 */
export function mayExpandAllowed(lists: McpResourceLists, template: string): boolean {
  const start = normalizedUri(template.split("{", 1)[0] ?? "");
  if (start === undefined) return true;
  if (isDenied(lists.deny, start)) return false;
  return lists.allow === undefined || normalizedAll(lists.allow).some((prefix) => start.startsWith(prefix) || prefix.startsWith(start));
}
