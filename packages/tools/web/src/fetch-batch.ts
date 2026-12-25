/**
 * What `web_fetch` does with its arguments: one page for `url`, several for `urls` (internal, not re-exported from the
 * package entry).
 *
 * Both take the same path: `fetchRequest` checks the arguments before anything is requested, `fetchPages` fetches with a
 * bounded number at a time and settles every page, and `batchResult` puts several pages into one result. A page that fails
 * is an item with an error; the call fails only when every page did, or when it was aborted.
 *
 * All items share the kernel's one untrusted envelope, so an item starts with a heading line that no page can write: a URL,
 * title or error is one line, and the words of the heading are altered in page text.
 */
import type { JsonObject } from "@arnilo/prism";
import { tryCanonicalUrl } from "./cache.js";
import { ObscuraError } from "./obscura/errors.js";
import { clip, singleLine } from "./render.js";
import { type FetchSlice, type FetchSliceArgs, fetchSliceArgs, fetchSliceText, sliceMarkdown } from "./slice.js";
import { WebToolError } from "./transport.js";
import type { WebDocument } from "./types.js";

/** `fetch.maxBatchUrls` default. */
export const DEFAULT_MAX_BATCH_URLS = 5;
/** `fetch.batchConcurrency` default. */
export const DEFAULT_BATCH_CONCURRENCY = 3;

/** A slice of one character can grow to two, so that no surrogate pair is split; a share is never smaller. */
const MIN_ITEM_CHARS = 2;
const TITLE_CHARS = 200;
const ERROR_CHARS = 300;
const HEADING_URL_CHARS = 2_048;

export interface FetchRequest {
  readonly urls: readonly string[];
  /** The call named `urls`, so its result is a list of items, also for one URL. */
  readonly batch: boolean;
  readonly question?: string;
  /** The window of each page. */
  readonly slice: FetchSliceArgs;
}

export interface FetchRequestRules {
  readonly maxChars: number;
  readonly maxUrls: number;
  /** `fetch.prompt` is configured. */
  readonly prompt: boolean;
}

/** The arguments of one call, checked. Every refusal here comes before any request. */
export function fetchRequest(args: JsonObject, rules: FetchRequestRules): FetchRequest {
  const batch = args.urls !== undefined;
  const urls = batch ? batchUrls(args, rules) : [singleUrl(args, rules)];
  const question = args.prompt;
  if (question !== undefined && typeof question !== "string") throw invalid("prompt must be a string");
  if (question !== undefined && !rules.prompt) throw invalid("prompt is only available when fetch.prompt is configured");
  const slice = fetchSliceArgs(args, rules.maxChars);
  if (!batch) return { urls, batch, slice, ...(question === undefined ? {} : { question }) };
  if (question !== undefined) throw invalid("prompt cannot be used with urls; ask about one page with url");
  // 0 is the schema's default and what a batch does anyway, so an argument that repeats it is no mistake.
  if (slice.offset !== 0) throw invalid("offset cannot be used with urls; continue one page with url and offset");
  const maxChars = Math.floor(slice.maxChars / urls.length);
  if (maxChars < MIN_ITEM_CHARS)
    throw invalid(`max_chars ${slice.maxChars} is too small for ${urls.length} urls; pass at least ${urls.length * MIN_ITEM_CHARS}`);
  return { urls, batch, slice: { offset: 0, maxChars } };
}

function singleUrl(args: JsonObject, { maxUrls }: FetchRequestRules): string {
  if (args.url === undefined && maxUrls > 1) throw invalid("web_fetch needs url or urls");
  if (typeof args.url !== "string") throw invalid("url must be a string");
  return args.url;
}

function batchUrls(args: JsonObject, { maxUrls }: FetchRequestRules): readonly string[] {
  const { urls } = args;
  if (args.url !== undefined) throw invalid("web_fetch takes url or urls, not both");
  if (maxUrls <= 1) throw invalid("urls is not available here; pass one url");
  if (!Array.isArray(urls) || !urls.every((url) => typeof url === "string")) throw invalid("urls must be a string array");
  if (urls.length < 1 || urls.length > maxUrls) throw invalid(`urls must name 1 to ${maxUrls} pages`);
  return urls;
}

/** A page, or why there is none. */
export type PageOutcome = { readonly page: WebDocument } | { readonly error: unknown };

/**
 * One outcome per URL, in input order, with at most `concurrency` calls of `load` at a time. URLs of the same page share one
 * call. After an abort nothing more is started.
 */
export async function fetchPages(
  urls: readonly string[],
  concurrency: number,
  signal: AbortSignal | undefined,
  load: (url: string) => Promise<WebDocument>,
): Promise<readonly PageOutcome[]> {
  const keys = urls.map((url) => tryCanonicalUrl(url) ?? url);
  const outcomes = new Map<string, PageOutcome>();
  // A shared iterator hands each worker the next page that nobody has taken.
  const queue = new Map(keys.map((key, index) => [key, urls[index] ?? key])).entries();
  const worker = async () => {
    for (const [key, url] of queue) {
      if (signal?.aborted === true) return;
      outcomes.set(key, await settle(load(url)));
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, worker));
  return keys.map((key) => outcomes.get(key) ?? { error: aborted() });
}

async function settle(loading: Promise<WebDocument>): Promise<PageOutcome> {
  try {
    return { page: await loading };
  } catch (error) {
    return { error };
  }
}

export function aborted(): WebToolError {
  return new WebToolError("ERR_PRISM_WEB_ABORTED", "web fetch aborted");
}

interface ItemError {
  readonly code: string;
  readonly message: string;
}

/** The value and text of a `urls` call. Throws when no page was read. */
export function batchResult(request: FetchRequest, outcomes: readonly PageOutcome[]): { readonly value: object; readonly text: string } {
  const failures = outcomes.flatMap((outcome) => ("error" in outcome ? [itemError(outcome.error)] : []));
  if (failures.length === outcomes.length) throw allFailed(failures);
  const count = outcomes.length;
  const rendered = outcomes.map((outcome, index) => {
    const url = request.urls[index] ?? "";
    const heading = `=== web_fetch item ${index + 1} of ${count}: ${clip(singleLine(url) ?? "", HEADING_URL_CHARS)} ===`;
    if ("error" in outcome) {
      const error = itemError(outcome.error);
      return { item: { url, error }, text: `${heading}\nError: ${error.message} (${error.code})` };
    }
    const slice = sliceMarkdown(outcome.page.markdown, request.slice);
    return { item: pageItem(url, outcome.page, slice), text: `${heading}\n${pageText(url, outcome.page, slice)}` };
  });
  return { value: { items: rendered.map(({ item }) => item) }, text: rendered.map(({ text }) => text).join("\n\n") };
}

/** `url` is the one that was asked for, so that a host can match items and a model can continue; `finalUrl` is where it led. */
function pageItem(url: string, page: WebDocument, slice: FetchSlice) {
  const { nextOffset, ...window } = slice;
  return {
    url,
    ...(isElsewhere(url, page) ? { finalUrl: page.url } : {}),
    ...(page.title === undefined ? {} : { title: page.title }),
    slice: window,
    ...(nextOffset === undefined ? {} : { nextOffset }),
    ...(page.sourceTruncated === true ? { sourceTruncated: true } : {}),
    ...(page.cached === true ? { cached: true, cachedAgeMs: page.cachedAgeMs } : {}),
    ...(page.revalidated === true ? { revalidated: true } : {}),
  };
}

function pageText(url: string, page: WebDocument, slice: FetchSlice): string {
  const title = singleLine(page.title);
  const facts = [
    ...(isElsewhere(url, page) ? [`Read from: ${clip(singleLine(page.url) ?? "", HEADING_URL_CHARS)}`] : []),
    ...(title === undefined ? [] : [`Title: ${clip(title, TITLE_CHARS)}`]),
  ];
  const body = fetchSliceText(
    { ...slice, markdown: withoutHeadings(slice.markdown) },
    page.sourceTruncated === true,
    page,
    "Call web_fetch with this url and",
  );
  return [...facts, body].join("\n");
}

function isElsewhere(url: string, page: WebDocument): boolean {
  return page.url !== (tryCanonicalUrl(url) ?? url);
}

/** Every heading holds the words "web_fetch item", so page text never does: the underscore becomes a dash, at the same length. */
function withoutHeadings(markdown: string): string {
  return markdown.replace(/web_fetch(?=\s+item\b)/giu, (name) => name.replace("_", "-"));
}

/** This package's own errors as they are. Any other error can quote a server, so only the fact is passed on. */
export function itemError(error: unknown): ItemError {
  if (error instanceof WebToolError || error instanceof ObscuraError)
    return { code: error.code, message: clip(singleLine(error.message) ?? error.code, ERROR_CHARS) };
  return { code: "ERR_PRISM_WEB_REQUEST", message: "web fetch failed" };
}

function allFailed(failures: readonly ItemError[]): WebToolError {
  const codes = new Set(failures.map(({ code }) => code));
  const [only] = codes;
  const code = codes.size === 1 && only !== undefined ? only : "ERR_PRISM_WEB_REQUEST";
  const reasons = failures.map(({ code, message }, index) => `url ${index + 1}: ${message} (${code})`);
  return new WebToolError(code, `web_fetch read none of ${failures.length} urls. ${reasons.join("; ")}`);
}

function invalid(message: string): WebToolError {
  return new WebToolError("ERR_PRISM_WEB_INPUT", message);
}
