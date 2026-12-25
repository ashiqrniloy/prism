import type { JsonValue } from "../../contracts.js";
import { DriverError } from "../errors.js";

export type JsonlItem = { readonly kind: "value"; readonly value: JsonValue } | { readonly kind: "invalid"; readonly raw: string };

export interface ReadJsonlOptions {
  /** Longest accepted line in bytes. A longer line is handled per `oversize`. */
  readonly maxLineBytes: number;
  /**
   * `"fail"` (default) throws `jsonl_line_too_long` on a line over `maxLineBytes`. `"skip"` discards the
   * line to its newline without keeping it and yields `{ kind: "invalid", raw: "<line over N bytes>" }`.
   */
  readonly oversize?: "fail" | "skip";
  readonly maxLines?: number;
  /** Applied to the raw text of an invalid line before it is reported. */
  readonly redact?: (text: string) => string;
  /**
   * Formats the `jsonl_line_too_long` error message in `"fail"` mode from a bounded prefix of the oversized line.
   * Defaults to `a line exceeded <maxLineBytes> bytes`. Callers must never include raw payload or secrets.
   */
  readonly formatOversizeError?: (prefix: string) => string;
}

const RAW_PREVIEW_CHARS = 256;
const OVERSIZE_PREFIX_CHARS = 512;

/**
 * Parses a byte or string stream as JSONL. Holds at most one line plus the current chunk. A malformed
 * line is reported as `{ kind: "invalid" }` (redacted, truncated) instead of throwing.
 */
export async function* readJsonl(
  stream: AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>,
  options: ReadJsonlOptions,
): AsyncGenerator<JsonlItem> {
  const decoder = new TextDecoder();
  let pending = "";
  let pendingBytes = 0;
  let lines = 0;
  const boundedPrefix = (head: string, extra: string): string => {
    if (head.length >= OVERSIZE_PREFIX_CHARS) return head.slice(0, OVERSIZE_PREFIX_CHARS);
    return (head + extra.slice(0, OVERSIZE_PREFIX_CHARS - head.length)).slice(0, OVERSIZE_PREFIX_CHARS);
  };
  const tooLong = (prefix: string): never => {
    const message = options.formatOversizeError
      ? options.formatOversizeError(prefix.slice(0, OVERSIZE_PREFIX_CHARS))
      : `a line exceeded ${options.maxLineBytes} bytes`;
    throw new DriverError("jsonl_line_too_long", message);
  };
  const parse = (line: string): JsonlItem | undefined => {
    const text = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (text.trim() === "") return undefined;
    try {
      return { kind: "value", value: JSON.parse(text) as JsonValue };
    } catch {
      const safe = options.redact ? options.redact(text) : text;
      return { kind: "invalid", raw: safe.slice(0, RAW_PREVIEW_CHARS) };
    }
  };
  const count = <T extends JsonlItem | undefined>(item: T): T => {
    if (item && options.maxLines !== undefined && ++lines > options.maxLines) {
      throw new DriverError("jsonl_line_too_long", `more than ${options.maxLines} lines`);
    }
    return item;
  };
  const emit = (line: string): JsonlItem | undefined => count(parse(line));
  const skip = options.oversize === "skip";
  const over = (prefix = ""): JsonlItem => {
    if (!skip) tooLong(prefix);
    return count({ kind: "invalid", raw: `<line over ${options.maxLineBytes} bytes>` });
  };
  // In skip mode, true while the rest of an oversize line is being discarded.
  let skipping = false;
  for await (const chunk of stream) {
    const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    let start = 0;
    for (;;) {
      const nl = text.indexOf("\n", start);
      if (nl === -1) break;
      const segment = text.slice(start, nl);
      start = nl + 1;
      if (skipping) {
        skipping = false;
        yield over();
        continue;
      }
      // Size is checked before the line is built, so an oversize line is never concatenated.
      if (pendingBytes + Buffer.byteLength(segment) > options.maxLineBytes) {
        const prefix = skip ? "" : boundedPrefix(pending, segment);
        pending = "";
        pendingBytes = 0;
        yield over(prefix);
        continue;
      }
      const line = pending + segment;
      pending = "";
      pendingBytes = 0;
      const item = emit(line);
      if (item) yield item;
    }
    if (skipping) continue;
    const rest = text.slice(start);
    pendingBytes += Buffer.byteLength(rest);
    if (pendingBytes > options.maxLineBytes) {
      if (!skip) tooLong(boundedPrefix(pending, rest));
      skipping = true;
      pending = "";
      pendingBytes = 0;
      continue;
    }
    pending += rest;
  }
  const flushed = decoder.decode();
  if (skipping) {
    yield over();
    return;
  }
  const tail = pending + flushed;
  if (Buffer.byteLength(tail) > options.maxLineBytes) {
    yield over(tail.slice(0, OVERSIZE_PREFIX_CHARS));
    return;
  }
  if (tail.trim() !== "") {
    const item = emit(tail);
    if (item) yield item;
  }
}
