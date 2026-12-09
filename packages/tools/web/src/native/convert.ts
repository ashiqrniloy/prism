/**
 * HTML-to-Markdown conversion for the native fetch backend (plan 250 Task 9).
 *
 * Conversion never runs on the caller's event loop. A linear pre-scan counts start tags and
 * nesting depth first; a page over `maxHtmlDepth` or `maxHtmlElements` skips the parser and gets
 * the plain-text fallback. Every other page goes to a worker (`./convert-worker.ts`) that holds
 * linkedom, Readability and turndown: deep nesting makes Readability superlinear and a flat 2 MiB
 * page spends seconds in turndown, so only a worker that can be terminated bounds both. A
 * conversion past `convertTimeoutMs`, or a worker that fails, also gets the text fallback; the
 * fallback reads the original HTML, never a document Readability has mutated.
 *
 * Each converter keeps at most two workers, created on first use, `unref`'d, and terminated after
 * 30 s idle; a timed-out or aborted conversion terminates its worker and the next call starts a
 * new one. The deadline starts when the page is sent to a ready worker, so worker start and the
 * library import (a few hundred ms, once per worker) are not counted against it. Workers get an
 * empty env, and nothing from the page crosses back in an error.
 */
import { Worker } from "node:worker_threads";
import { DEFAULT_WEB_LIMITS } from "../limits.js";
import type { WebLimits } from "../types.js";
import type { ConvertReply, ConvertRequest } from "./convert-worker.js";

const CHARSET_IN_TYPE = /charset\s*=\s*["']?([\w.:-]+)/iu;
const CHARSET_IN_META = /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/iu;
/** A charset declaration lives in the head; scanning further would decode binary as text. */
const META_SCAN_BYTES = 1024;
const WORKER_ENTRY = new URL("./convert-worker.js", import.meta.url);
const MAX_WORKERS = 2;
const WORKER_IDLE_MS = 30_000;
/** Worker start plus the first library import measured 196–333 ms (plan 250 Task 1 (e)); this only catches a hung start. */
const WORKER_START_TIMEOUT_MS = 30_000;

export type ConversionReason = "depth" | "elements" | "timeout" | "worker_error";
export interface HtmlConversion {
  readonly markdown: string;
  readonly title?: string;
  readonly conversion: "markdown" | "text";
  readonly conversionReason?: ConversionReason;
}
export type HtmlConversionLimits = Pick<WebLimits, "maxHtmlDepth" | "maxHtmlElements" | "convertTimeoutMs">;
export interface HtmlConverter {
  /** Rejects with the signal's reason when `signal` aborts; every other failure becomes the text fallback. */
  convert(html: string, sourceUrl: string, signal?: AbortSignal): Promise<HtmlConversion>;
  /** Terminates every worker and rejects queued and in-flight conversions; a later call starts fresh workers. */
  close(): Promise<void>;
}

/** The header charset, else `<meta charset>` from the first 1 KiB, else UTF-8. Invalid bytes are replaced. */
export function decodeBody(bytes: Uint8Array, contentType: string | null): string {
  const declared = CHARSET_IN_TYPE.exec(contentType ?? "")?.[1] ?? metaCharset(bytes) ?? "utf-8";
  try {
    return new TextDecoder(declared, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

function metaCharset(bytes: Uint8Array): string | undefined {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, META_SCAN_BYTES));
  return CHARSET_IN_META.exec(head)?.[1];
}

// ---------------------------------------------------------------------------------------------
// A linear tag scanner shared by the pre-scan and the text fallback. Each character is visited a
// bounded number of times: quoted attribute values are skipped in one pass, and raw-text bodies
// (`<script>`, `<style>`, ...) are found with one sticky search for their end tag.

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
/** Bodies the HTML parser does not tokenize; the scanner jumps to their end tag. */
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext"]);
/** Bodies the text fallback drops (everything raw-text except the title, which is read separately, and textarea). */
const DROPPED = new Set(["script", "style", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext", "template", "svg", "math"]);
/** Start tags that implicitly close an open element of the same name (optional end tags). */
const SELF_CLOSING_SIBLINGS = new Set([
  "p",
  "li",
  "dt",
  "dd",
  "option",
  "optgroup",
  "tr",
  "td",
  "th",
  "rp",
  "rt",
  "thead",
  "tbody",
  "tfoot",
]);
/** Containers that stop a sibling start tag from closing an element outside them. */
const SIBLING_SCOPES = new Set(["ul", "ol", "dl", "table", "select", "datalist"]);
/** Block starts that close an open `<p>`. */
const CLOSES_P = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "details",
  "div",
  "dl",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "main",
  "menu",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "ul",
]);
/** Tags the text fallback turns into a line break. */
const BLOCK = new Set([...CLOSES_P, "br", "li", "dt", "dd", "tr", "td", "th", "caption", "title", "body", "html", "head"]);

interface Tag {
  readonly kind: "start" | "end";
  readonly name: string;
  readonly selfClosing: boolean;
  /** Index just past the tag's `>`. */
  readonly end: number;
}
type Token = { readonly kind: "text"; readonly start: number; readonly end: number } | Tag;

/** One token from `index`; `undefined` at the end of input. */
function nextToken(html: string, index: number): Token | undefined {
  if (index >= html.length) return undefined;
  if (html.charCodeAt(index) !== 60 /* < */) {
    const next = html.indexOf("<", index + 1);
    return { kind: "text", start: index, end: next === -1 ? html.length : next };
  }
  if (html.startsWith("<!--", index)) {
    const close = html.indexOf("-->", index + 4);
    return skip(close === -1 ? html.length : close + 3);
  }
  const first = html.charCodeAt(index + 1);
  if (first === 33 /* ! */ || first === 63 /* ? */) {
    const close = html.indexOf(">", index + 2);
    return skip(close === -1 ? html.length : close + 1);
  }
  const closing = first === 47; /* / */
  const nameStart = index + (closing ? 2 : 1);
  if (!isAsciiLetter(html.charCodeAt(nameStart))) {
    // A `<` that opens no tag is text.
    const next = html.indexOf("<", index + 1);
    return { kind: "text", start: index, end: next === -1 ? html.length : next };
  }
  let cursor = nameStart + 1;
  let lower = true;
  for (; cursor < html.length; cursor++) {
    const code = html.charCodeAt(cursor);
    if (code === 47 || code === 62 || code === 32 || (code >= 9 && code <= 13)) break;
    if (code >= 65 && code <= 90) lower = false;
  }
  const raw = html.slice(nameStart, cursor);
  const name = lower && isLowerAsciiLetter(html.charCodeAt(nameStart)) ? raw : raw.toLowerCase();
  let quote = 0;
  while (cursor < html.length) {
    const code = html.charCodeAt(cursor);
    if (quote !== 0) {
      if (code === quote) quote = 0;
    } else if (code === 34 || code === 39) quote = code;
    else if (code === 62 /* > */) break;
    cursor++;
  }
  const end = Math.min(cursor + 1, html.length);
  return {
    kind: closing ? "end" : "start",
    name,
    selfClosing: html.charCodeAt(cursor - 1) === 47,
    end,
  };
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}
function isLowerAsciiLetter(code: number): boolean {
  return code >= 97 && code <= 122;
}

/** A token that contributes nothing (comment, doctype, processing instruction). */
function skip(end: number): Token {
  return { kind: "text", start: end, end };
}

/** Index of the raw-text element's end tag (`</name`), or the end of input. */
function rawTextEnd(html: string, name: string, from: number): number {
  const pattern = new RegExp(`</${name}[\\s/>]`, "giu");
  pattern.lastIndex = from;
  return pattern.exec(html)?.index ?? html.length;
}

export interface HtmlShape {
  readonly elements: number;
  readonly depth: number;
  /** Set once a limit is passed; the scan stops there. */
  readonly over?: "depth" | "elements";
}

/** Counts start tags and the deepest nesting, stopping at the first limit passed. Linear in `html`. */
export function scanHtml(html: string, limits: { readonly maxHtmlDepth: number; readonly maxHtmlElements: number }): HtmlShape {
  const stack: string[] = [];
  let elements = 0;
  let depth = 0;
  let index = 0;
  for (let token = nextToken(html, index); token !== undefined; token = nextToken(html, index)) {
    index = token.end;
    if (token.kind === "text") continue;
    if (token.kind === "end") {
      // Pop to the matching open element; a stray end tag changes nothing. The stack never exceeds maxHtmlDepth.
      const at = stack.lastIndexOf(token.name);
      if (at !== -1) stack.length = at;
      continue;
    }
    elements++;
    if (elements > limits.maxHtmlElements) return { elements, depth, over: "elements" };
    const name = token.name;
    if (RAW_TEXT.has(name)) {
      index = rawTextEnd(html, name, index);
      continue;
    }
    if (VOID.has(name) || token.selfClosing) continue;
    if (SELF_CLOSING_SIBLINGS.has(name)) {
      // `<li>` closes an open `<li>` (and whatever it holds) up to the nearest list or table.
      const at = stack.lastIndexOf(name);
      if (at !== -1 && !scopeAbove(stack, at)) stack.length = at;
    }
    if (stack[stack.length - 1] === "p" && CLOSES_P.has(name)) stack.pop();
    stack.push(name);
    if (stack.length > depth) depth = stack.length;
    if (depth > limits.maxHtmlDepth) return { elements, depth, over: "depth" };
  }
  return { elements, depth };
}

/** True when a list or table opened inside `stack[at]` is still open. */
function scopeAbove(stack: readonly string[], at: number): boolean {
  for (let index = at + 1; index < stack.length; index++) if (SIBLING_SCOPES.has(stack[index]!)) return true;
  return false;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const ENTITY = /&(?:#(\d{1,7})|#[xX]([0-9A-Fa-f]{1,6})|([A-Za-z]{2,8}));/gu;

function decodeEntities(text: string): string {
  return text.replace(ENTITY, (whole, decimal: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (name !== undefined) return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
    const code = decimal !== undefined ? Number.parseInt(decimal, 10) : Number.parseInt(hex!, 16);
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : "�";
  });
}

/**
 * The plain-text fallback: tags removed, block tags turned into line breaks, entities decoded,
 * whitespace collapsed. Script, style and similar bodies are dropped, and no link target is kept,
 * so nothing here can become a `javascript:` link. The title comes from the first `<title>`.
 */
export function htmlToText(html: string): { markdown: string; title?: string } {
  const parts: string[] = [];
  let title: string | undefined;
  let index = 0;
  for (let token = nextToken(html, index); token !== undefined; token = nextToken(html, index)) {
    index = token.end;
    if (token.kind === "text") {
      if (token.end > token.start) parts.push(html.slice(token.start, token.end));
      continue;
    }
    if (token.kind === "start" && token.name === "title") {
      const close = rawTextEnd(html, "title", index);
      title ??= collapse(decodeEntities(html.slice(index, close))) || undefined;
      index = close;
      parts.push("\n");
      continue;
    }
    if (token.kind === "start" && DROPPED.has(token.name) && !token.selfClosing) {
      index = RAW_TEXT.has(token.name) ? rawTextEnd(html, token.name, index) : droppedEnd(html, token.name, index);
      continue;
    }
    // A `<textarea>` body is text and stays: it is tokenized like any text run.
    if (BLOCK.has(token.name)) parts.push("\n");
  }
  const markdown = decodeEntities(parts.join(""))
    .split("\n")
    .map(collapse)
    .filter((line) => line.length > 0)
    .join("\n");
  return title === undefined ? { markdown } : { markdown, title };
}

/** End of a dropped element that is tokenized normally (`<template>`, `<svg>`, `<math>`): just past its end tag. */
function droppedEnd(html: string, name: string, from: number): number {
  const at = rawTextEnd(html, name, from);
  if (at >= html.length) return html.length;
  const close = html.indexOf(">", at);
  return close === -1 ? html.length : close + 1;
}

function collapse(text: string): string {
  return text.replace(/[\s ]+/gu, " ").trim();
}

// ---------------------------------------------------------------------------------------------
// The worker client.

interface Job {
  readonly id: number;
  readonly html: string;
  readonly sourceUrl: string;
  readonly signal?: AbortSignal;
  readonly settle: (result: HtmlConversion | { readonly fallback: ConversionReason } | { readonly error: unknown }) => void;
}
interface Slot {
  readonly worker: Worker;
  ready: boolean;
  job?: Job;
  timer?: ReturnType<typeof setTimeout>;
}

/** A converter with its own workers. The package keeps one and closes it on dispose. */
export function createHtmlConverter(input: HtmlConversionLimits = {}): HtmlConverter {
  const maxHtmlDepth = input.maxHtmlDepth ?? DEFAULT_WEB_LIMITS.maxHtmlDepth;
  const maxHtmlElements = input.maxHtmlElements ?? DEFAULT_WEB_LIMITS.maxHtmlElements;
  const convertTimeoutMs = input.convertTimeoutMs ?? DEFAULT_WEB_LIMITS.convertTimeoutMs;
  const slots = new Set<Slot>();
  const queue: Job[] = [];
  let nextId = 0;

  const clearTimer = (slot: Slot): void => {
    if (slot.timer !== undefined) clearTimeout(slot.timer);
    slot.timer = undefined;
  };
  const drop = (slot: Slot): void => {
    if (!slots.delete(slot)) return;
    clearTimer(slot);
    void slot.worker.terminate();
  };
  const finish = (slot: Slot, result: Parameters<Job["settle"]>[0], keep: boolean): void => {
    const job = slot.job;
    slot.job = undefined;
    clearTimer(slot);
    if (!keep) drop(slot);
    job?.settle(result);
    pump();
  };
  const start = (slot: Slot, job: Job): void => {
    slot.job = job;
    clearTimer(slot);
    if (!slot.ready) {
      slot.timer = setTimeout(() => finish(slot, { fallback: "worker_error" }, false), WORKER_START_TIMEOUT_MS);
      slot.timer.unref?.();
      return;
    }
    slot.timer = setTimeout(() => finish(slot, { fallback: "timeout" }, false), convertTimeoutMs);
    slot.timer.unref?.();
    slot.worker.postMessage({ id: job.id, html: job.html, sourceUrl: job.sourceUrl } satisfies ConvertRequest);
  };
  const idle = (slot: Slot): void => {
    clearTimer(slot);
    slot.timer = setTimeout(() => drop(slot), WORKER_IDLE_MS);
    slot.timer.unref?.();
  };
  const spawn = (): Slot => {
    const worker = new Worker(WORKER_ENTRY, { env: {} });
    const slot: Slot = { worker, ready: false };
    worker.on("message", (reply: ConvertReply) => {
      if (!slots.has(slot)) return;
      if ("ready" in reply) {
        slot.ready = true;
        if (slot.job !== undefined) start(slot, slot.job);
        else idle(slot);
        return;
      }
      if (slot.job === undefined || reply.id !== slot.job.id) return;
      if (reply.ok) {
        const { markdown, title } = reply;
        finish(slot, { markdown, ...(title === undefined ? {} : { title }), conversion: "markdown" }, true);
      } else finish(slot, { fallback: "worker_error" }, true);
    });
    const failed = (): void => {
      if (!slots.has(slot)) return; // terminated on purpose
      if (slot.job === undefined) drop(slot);
      else finish(slot, { fallback: "worker_error" }, false);
    };
    worker.on("error", failed);
    worker.on("exit", failed);
    worker.unref();
    slots.add(slot);
    return slot;
  };
  const pump = (): void => {
    while (queue.length > 0) {
      let slot = [...slots].find((candidate) => candidate.job === undefined);
      if (slot === undefined) {
        if (slots.size >= MAX_WORKERS) return;
        slot = spawn();
      }
      start(slot, queue.shift()!);
    }
    for (const slot of slots) if (slot.job === undefined && slot.ready && slot.timer === undefined) idle(slot);
  };

  return {
    async convert(html, sourceUrl, signal) {
      signal?.throwIfAborted();
      const shape = scanHtml(html, { maxHtmlDepth, maxHtmlElements });
      if (shape.over !== undefined) return { ...htmlToText(html), conversion: "text", conversionReason: shape.over };
      const outcome = await new Promise<Parameters<Job["settle"]>[0]>((resolve) => {
        const onAbort = (): void => {
          const queued = queue.indexOf(job);
          if (queued !== -1) {
            queue.splice(queued, 1);
            job.settle({ error: signal!.reason });
            return;
          }
          const slot = [...slots].find((candidate) => candidate.job === job);
          if (slot !== undefined) finish(slot, { error: signal!.reason }, false);
        };
        const job: Job = {
          id: ++nextId,
          html,
          sourceUrl,
          ...(signal === undefined ? {} : { signal }),
          settle: (result) => {
            signal?.removeEventListener("abort", onAbort);
            resolve(result);
          },
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        queue.push(job);
        pump();
      });
      if ("error" in outcome) throw outcome.error;
      if ("fallback" in outcome) return { ...htmlToText(html), conversion: "text", conversionReason: outcome.fallback };
      return outcome;
    },
    async close() {
      const error = new Error("HTML converter closed");
      for (const job of queue.splice(0)) job.settle({ error });
      for (const slot of [...slots]) {
        const job = slot.job;
        slot.job = undefined;
        drop(slot);
        job?.settle({ error });
      }
    },
  };
}
