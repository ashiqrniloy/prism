import { parentPort } from "node:worker_threads";

/**
 * Worker entry for `./convert.ts` (plan 250 Task 9). The parent sends one message type,
 * `{ id, html, sourceUrl }`, and gets `{ id, ok: true, markdown, title? }` or `{ id, ok: false }`.
 * The worker posts `{ ready: true }` once linkedom, Readability and turndown are imported, so the
 * parent's conversion deadline does not count the import.
 *
 * The page is parsed once: Readability runs with `serializer: (el) => el` and turndown converts the
 * element it returns; when Readability finds nothing, the whole `<body>` is converted. Relative
 * links become absolute against the page URL, and a link whose scheme is not http(s) loses its
 * attribute rather than becoming a `javascript:` Markdown link. Scripts never run: linkedom does
 * not execute them and turndown removes their elements.
 */
export interface ConvertRequest {
  readonly id: number;
  readonly html: string;
  readonly sourceUrl: string;
}
export type ConvertReply =
  | { readonly ready: true }
  | { readonly id: number; readonly ok: true; readonly markdown: string; readonly title?: string }
  | { readonly id: number; readonly ok: false };

interface AttributeElement {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}
interface QueryRoot {
  querySelectorAll(selector: string): ArrayLike<AttributeElement>;
}

const [{ parseHTML }, { Readability }, { default: TurndownService }] = await Promise.all([
  import("linkedom"),
  import("@mozilla/readability"),
  import("turndown"),
]);
const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
turndown.remove(["script", "style", "noscript", "iframe", "object", "embed", "form"]);

function convert(html: string, sourceUrl: string): { markdown: string; title?: string } {
  const { document } = parseHTML(html);
  const article = new Readability<HTMLElement>(document as unknown as Document, {
    charThreshold: 0,
    serializer: (element) => element as HTMLElement,
  }).parse();
  const root = (article?.content ?? document.body) as unknown as (QueryRoot & HTMLElement) | null | undefined;
  const title = article?.title ?? document.title;
  if (root === null || root === undefined) return title ? { markdown: "", title } : { markdown: "" };
  absolutize(root, sourceUrl);
  const markdown = turndown.turndown(root).trim();
  return { markdown, ...(title ? { title } : {}) };
}

/** Links and images only: absolute http(s) or a drop. `#fragment` targets are page-local and kept. */
function absolutize(root: QueryRoot, base: string): void {
  for (const [selector, attribute] of [
    ["a[href]", "href"],
    ["img[src]", "src"],
  ] as const) {
    const elements = root.querySelectorAll(selector);
    for (let index = 0; index < elements.length; index++) {
      const element = elements[index]!;
      const raw = element.getAttribute(attribute);
      if (raw === null || raw.startsWith("#")) continue;
      try {
        const absolute = new URL(raw, base);
        if (absolute.protocol !== "http:" && absolute.protocol !== "https:") element.removeAttribute(attribute);
        else element.setAttribute(attribute, absolute.toString());
      } catch {
        element.removeAttribute(attribute);
      }
    }
  }
}

const port = parentPort;
if (port !== null) {
  port.on("message", (request: ConvertRequest) => {
    let reply: ConvertReply;
    try {
      reply = { id: request.id, ok: true, ...convert(request.html, request.sourceUrl) };
    } catch {
      // Nothing from the page crosses back in an error; the parent falls back to plain text.
      reply = { id: request.id, ok: false };
    }
    port.postMessage(reply);
  });
  port.postMessage({ ready: true } satisfies ConvertReply);
}
