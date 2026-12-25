/** Plain text of a page in Confluence storage format, an XHTML dialect whose code blocks are CDATA sections. */
import { htmlParser } from "../parsers.js";

const CDATA_START = "<![CDATA[";
const CDATA_END = "]]>";

/** Named entities the editor writes and `htmlParser` does not decode. */
const TYPOGRAPHY: Readonly<Record<string, string>> = {
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  bull: "•",
  middot: "·",
  rarr: "→",
  larr: "←",
  times: "×",
  euro: "€",
  pound: "£",
  copy: "©",
  reg: "®",
  trade: "™",
  deg: "°",
  sect: "§",
  auml: "ä",
  ouml: "ö",
  uuml: "ü",
  Auml: "Ä",
  Ouml: "Ö",
  Uuml: "Ü",
  szlig: "ß",
  eacute: "é",
  egrave: "è",
  agrave: "à",
  ccedil: "ç",
  ntilde: "ñ",
};

/** The page's text. Throws `RagLimitError` or `RagValidationError` when it is over a document limit. */
export async function storageToText(storage: string, uri: string, signal?: AbortSignal): Promise<string> {
  const document = { uri, mediaType: "text/html", text: decodeTypography(unwrapCdata(storage)) };
  return (await htmlParser.parse(document, signal ? { signal } : {})).text;
}

/** Replaces each CDATA section with its content, escaped: the HTML scanner would end a tag at the first `>` in the code. */
function unwrapCdata(storage: string): string {
  const out: string[] = [];
  let at = 0;
  for (;;) {
    const start = storage.indexOf(CDATA_START, at);
    if (start < 0) break;
    const end = storage.indexOf(CDATA_END, start + CDATA_START.length);
    out.push(storage.slice(at, start));
    out.push(escapeMarkup(storage.slice(start + CDATA_START.length, end < 0 ? undefined : end)));
    if (end < 0) return out.join("");
    at = end + CDATA_END.length;
  }
  out.push(storage.slice(at));
  return out.join("");
}

function escapeMarkup(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function decodeTypography(html: string): string {
  return html.replace(
    /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z]{2,8}));/g,
    (whole, decimal?: string, hex?: string, name?: string) => {
      if (name !== undefined) return TYPOGRAPHY[name] ?? whole;
      const code = decimal === undefined ? Number.parseInt(hex ?? "", 16) : Number(decimal);
      // Lone surrogates and out-of-range numbers are not characters.
      if (!(code > 0 && code <= 0x10ffff) || (code >= 0xd800 && code <= 0xdfff)) return " ";
      // A decoded `<` must stay text, not open a tag.
      return escapeMarkup(String.fromCodePoint(code));
    },
  );
}
