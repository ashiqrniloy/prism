/**
 * What the native fetch backend does with a body, by its content type, and how code-like text is
 * shown. Reading the body and decoding it are separate (`./fetch.ts`, `./convert.ts`).
 */
import { truncateUtf8Bytes } from "../slice.js";

export type ContentClass = "html" | "text" | "pdf" | "refused";

const HTML_TYPES = new Set(["text/html", "application/xhtml+xml"]);
/** `application/*` types that are text. Every `text/*`, `application/*+json` and `application/*+xml` type is text as well. */
const TEXT_APPLICATION_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/ecmascript",
  "application/x-ndjson",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/sql",
  "application/graphql",
]);
const TEXT_SUFFIX = /^application\/[^/\s]+\+(?:json|xml)$/u;
/** Subtypes with a language tag of their own, an `x-` prefix removed. */
const LANGUAGES: ReadonlyMap<string, string> = new Map([
  ["json", "json"],
  ["ndjson", "json"],
  ["xml", "xml"],
  ["javascript", "javascript"],
  ["ecmascript", "javascript"],
  ["css", "css"],
  ["yaml", "yaml"],
  ["toml", "toml"],
  ["sql", "sql"],
  ["graphql", "graphql"],
]);
/** What may follow the opening fence. A server's subtype must not add words or line breaks to it. */
const LANGUAGE_TAG = /^[a-z0-9][a-z0-9+#.-]{0,31}$/u;
const SNIFF_BYTES = 8 * 1024;
const PDF_HEADER = "%PDF-";

/** `type` is lower case and has no parameters. A type this rule does not know is refused. */
export function classifyContentType(type: string): ContentClass {
  if (HTML_TYPES.has(type)) return "html";
  if (type === "application/pdf") return "pdf";
  return type.startsWith("text/") || TEXT_APPLICATION_TYPES.has(type) || TEXT_SUFFIX.test(type) ? "text" : "refused";
}

/** A body that came without a type: PDF by its header, text when its first 8 KiB are UTF-8 without a NUL byte. */
export function sniffContent(body: Uint8Array): ContentClass {
  const head = body.subarray(0, SNIFF_BYTES);
  if (Buffer.from(head.buffer, head.byteOffset, head.byteLength).toString("latin1", 0, PDF_HEADER.length) === PDF_HEADER) return "pdf";
  if (head.includes(0)) return "refused";
  try {
    // `stream` accepts a character that the 8 KiB edge cut in half; in a shorter body it is an error.
    new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: head.byteLength < body.byteLength });
    return "text";
  } catch {
    return "refused";
  }
}

export function isJsonType(type: string): boolean {
  return type === "application/json" || type === "text/json" || type.endsWith("+json");
}

/** The language tag of code-like text; `undefined` for text that is shown as it is. */
export function codeLanguage(type: string): string | undefined {
  const [top = "", subtype = ""] = type.split("/", 2);
  const suffix = /\+(json|xml)$/u.exec(subtype)?.[1];
  if (suffix !== undefined) return suffix;
  const name = subtype.replace(/^x-/u, "");
  const known = LANGUAGES.get(name);
  if (known !== undefined) return known;
  // `text/x-python` is code, `text/x-markdown` is not.
  if (top !== "text" || name === subtype || name.endsWith("markdown")) return undefined;
  return LANGUAGE_TAG.test(name) ? name : "";
}

/**
 * `text` in a fenced block of at most `maxBytes`, closing fence included. The fence is longer than any
 * run of backticks in the text, so the text cannot close it. With no room for both fences and some
 * text, the text is cut without a fence.
 */
export function fenceText(text: string, language: string, maxBytes: number): { readonly markdown: string; readonly truncated: boolean } {
  if (text === "") return { markdown: "", truncated: false };
  const fence = "`".repeat(Math.max(3, longestBacktickRun(text) + 1));
  const open = `${fence}${language}\n`;
  const close = `\n${fence}`;
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  const room = maxBytes - open.length - close.length;
  if (room < 1) return { markdown: truncateUtf8Bytes(text, maxBytes), truncated: true };
  const kept = truncateUtf8Bytes(body, room);
  return { markdown: `${open}${kept}${close}`, truncated: kept.length < body.length };
}

function longestBacktickRun(text: string): number {
  let longest = 0;
  for (const [run] of text.matchAll(/`+/gu)) longest = Math.max(longest, run.length);
  return longest;
}
