import type { ContentBlock, ErrorInfo, Message, ToolResult } from "./contracts.js";
import { UNTRUSTED_EXTERNAL_TRUST, valueCarriesText } from "./input.js";
import type { SecretRedactor } from "./redaction.js";
import { isRecord } from "./util/records.js";
import { clipUtf8, utf8ByteLength } from "./util/text.js";

export interface CapOptions {
  /** The run's `limits.maxToolResultBytes`; `null` or absent disables the cap. */
  readonly maxBytes: number | null | undefined;
  /** Applied before a cut, so half a secret never survives it. Omit when `result` is already redacted. */
  readonly redactor?: SecretRedactor;
  /** Reference to the stored full result, named in the marker. Default: a valid `metadata.resultRef`. */
  readonly ref?: string;
}

const RESULT_REF = /^prism-result:[0-9a-f]{32}$/;

/** Whether `value` has the shape of the refs the kernel makes; a host's own `resultRef` form does not. */
export function isResultRef(value: unknown): value is string {
  return typeof value === "string" && RESULT_REF.test(value);
}

/** `result` without a ref the tool itself wrote: only the kernel names a stored result, and a cut would repeat it. */
export function withoutResultRef(result: ToolResult): ToolResult {
  if (!isRecord(result) || !isResultRef(result.metadata?.resultRef)) return result;
  const { resultRef: _resultRef, ...metadata } = result.metadata;
  return { ...result, metadata };
}

/**
 * `after`, what a hook made of `before`, with the ref of `before` when its text still names it. Later runs, forks and
 * copies find a stored result by `metadata.resultRef`, not by the text.
 */
export function keepResultRef(before: ToolResult | undefined, after: ToolResult): ToolResult {
  return isRecord(after) ? keepRef(before, after, [after.content, after.value, after.error]) : after;
}

/** {@link keepResultRef} for the message that carries the result. */
export function keepMessageResultRef(before: Message, after: Message): Message {
  return isRecord(after) && after.role === "tool" ? keepRef(before, after, [after.content]) : after;
}

function keepRef<T extends ToolResult | Message>(before: T | undefined, after: T, shown: readonly unknown[]): T {
  const ref = before?.metadata?.resultRef;
  if (!isResultRef(ref) || after.metadata?.resultRef !== undefined) return after;
  const named = shown.some((part) => json(part).text?.includes(ref));
  return named ? { ...after, metadata: { ...after.metadata, resultRef: ref } } : after;
}

/** Blocks with their own media limits; they are neither counted nor cut. */
const MEDIA_BLOCKS: ReadonlySet<string> = new Set(["image", "audio", "video", "file", "document"]);
/** Size of a value too large (or too deep) to serialize: over any cap that a string can hold. */
const UNSERIALIZABLE_BYTES = 2 ** 31;

interface ResultSize {
  readonly total: number;
  /** JSON of `value`; absent when there is none or it cannot be serialized. */
  readonly valueJson: string | undefined;
  readonly valueBytes: number;
}

function json(value: unknown): { readonly text?: string; readonly bytes: number } {
  if (value === undefined) return { bytes: 0 };
  try {
    const text = JSON.stringify(value) as string | undefined;
    return text === undefined ? { bytes: 0 } : { text, bytes: utf8ByteLength(text) };
  } catch (error) {
    // A cycle or a BigInt has no JSON size: it is left for the store to refuse, as without a cap.
    return { bytes: error instanceof RangeError ? UNSERIALIZABLE_BYTES : 0 };
  }
}

function blockBytes(block: ContentBlock): number {
  if (MEDIA_BLOCKS.has(block.type)) return 0;
  if (block.type !== "text") return json(block).bytes;
  return (typeof block.text === "string" ? utf8ByteLength(block.text) : 0) + json(block.citations).bytes;
}

/** The result's error as an `ErrorInfo`; a tool can return a string or an array there at run time. */
export function errorOf(result: ToolResult): ErrorInfo | undefined {
  const error: unknown = result.error;
  if (isRecord(error)) return result.error;
  if (!error) return undefined;
  return { message: typeof error === "string" ? error : (json(error).text ?? "") };
}

export function errorTextOf(error: ErrorInfo | undefined): string {
  return typeof error?.message === "string" ? error.message : "";
}

function measure(result: ToolResult): ResultSize {
  let total = 0;
  if (Array.isArray(result.content)) for (const block of result.content as readonly ContentBlock[]) total += blockBytes(block);
  const value = json(result.value);
  const error = errorOf(result);
  if (error) total += utf8ByteLength(errorTextOf(error)) + json({ ...error, message: undefined }).bytes;
  return { total: total + value.bytes + json(result.metadata).bytes, valueJson: value.text, valueBytes: value.bytes };
}

export function isOverResultCap(result: ToolResult, maxBytes: number | null | undefined): boolean {
  return maxBytes !== null && maxBytes !== undefined && isRecord(result) && measure(result).total > maxBytes;
}

/**
 * Bounds what one tool result adds to events, the ledger, the effect store, the branch and the next request.
 * A result within the cap is returned as is. An oversized one keeps the head and tail of its text around a
 * marker line, and `metadata.truncated` holds the byte counts.
 */
export function capToolResult(result: ToolResult, options: CapOptions): ToolResult {
  const { maxBytes } = options;
  // A tool can return anything at run time; a result that is no object has nothing to cap.
  if (maxBytes === null || maxBytes === undefined || !isRecord(result)) return result;
  const size = measure(result);
  if (size.total <= maxBytes) return result;
  const redacted = options.redactor?.redact(result) ?? result;
  if (redacted === result) return cut(result, size, maxBytes, options.ref);
  const redactedSize = measure(redacted);
  return redactedSize.total <= maxBytes ? redacted : cut(redacted, redactedSize, maxBytes, options.ref);
}

function cut(result: ToolResult, size: ResultSize, maxBytes: number, givenRef: string | undefined): ToolResult {
  const share = (percent: number): number => Math.floor((maxBytes * percent) / 100);
  const keepValue = size.valueBytes <= share(10);
  const text = shownText(result, size, keepValue);
  const givenError = errorOf(result);
  const message = errorTextOf(givenError);
  const cutsMessage = text === "" && message !== "";
  const source = cutsMessage ? message : text;

  const storedRef = result.metadata?.resultRef;
  const ref = givenRef ?? (isResultRef(storedRef) ? storedRef : undefined);
  const previous = isRecord(result.metadata?.truncated) ? result.metadata.truncated.originalBytes : undefined;
  const originalBytes = typeof previous === "number" && Number.isSafeInteger(previous) ? Math.max(previous, size.total) : size.total;
  const valueBytes = keepValue ? size.valueBytes : 0;
  const metadata = keptMetadata(result, ref, share(3));
  const error = givenError && cutError(givenError, cutsMessage ? "" : clipUtf8(message, share(2)), share(2));

  // Everything but the shown text, with the longest counts the marker and `truncated` can hold.
  const widest = Number.MAX_SAFE_INTEGER;
  const fixed =
    valueBytes +
    json({ ...metadata, truncated: { originalBytes: widest, shownBytes: widest } }).bytes +
    (error ? utf8ByteLength(errorTextOf(error)) + json({ ...error, message: undefined }).bytes : 0) +
    utf8ByteLength(marker(widest, widest, ref)) +
    2;
  const room = Math.max(0, Math.min(share(80), maxBytes - fixed));
  const fits = utf8ByteLength(source) <= room;
  const head = fits ? source : clipUtf8(source, Math.floor((room * 3) / 4));
  const tail = fits ? "" : lastUtf8(source, Math.floor(room / 4));
  const shownBytes = utf8ByteLength(head) + utf8ByteLength(tail) + valueBytes;
  const shown = [head, marker(shownBytes, originalBytes, ref), tail].filter((part) => part !== "").join("\n");

  const { value, content, error: _error, metadata: _metadata, ...rest } = result;
  const blocks = cutContent(content, cutsMessage ? undefined : shown);
  return {
    ...rest,
    ...(blocks === undefined ? {} : { content: blocks }),
    ...(keepValue && value !== undefined ? { value } : {}),
    ...(error === undefined ? {} : { error: cutsMessage ? { ...error, message: shown } : error }),
    metadata: { ...metadata, truncated: { originalBytes, shownBytes } },
  };
}

function marker(shownBytes: number, originalBytes: number, ref: string | undefined): string {
  const hint = ref === undefined ? "" : `; read the rest with read_tool_result, ref ${ref}`;
  return `[tool result truncated: ${shownBytes} of ${originalBytes} bytes shown${hint}]`;
}

/** The text a cut keeps the ends of: the result's text, and its value when the value itself is dropped. */
function shownText(result: ToolResult, size: ResultSize, keepValue: boolean): string {
  const text = (Array.isArray(result.content) ? (result.content as readonly ContentBlock[]) : [])
    .map((block) => (block.type === "text" ? block.text : ""))
    .filter(Boolean)
    .join("\n");
  if (keepValue || result.value === undefined) return text;
  const valueText = typeof result.value === "string" ? result.value : (size.valueJson ?? "");
  if (text === "") return valueText;
  // The model reads an untrusted result's text only, never its value beside the text.
  if (result.metadata?.trust === UNTRUSTED_EXTERNAL_TRUST) return text;
  if (!valueCarriesText(result.value, text)) return `${text}\n${valueText}`;
  // The value repeats the text: show the text, unless it is only a small part of the value (a status line).
  return utf8ByteLength(text) * 2 >= size.valueBytes ? text : valueText;
}

/** One text block with the shown text where the first one was; media blocks keep their order. */
function cutContent(content: ToolResult["content"], shown: string | undefined): readonly ContentBlock[] | undefined {
  const blocks = Array.isArray(content) ? (content as readonly ContentBlock[]) : [];
  const text: ContentBlock[] = shown === undefined ? [] : [{ type: "text", text: shown }];
  const first = blocks.findIndex((block) => block.type === "text");
  const media = (part: readonly ContentBlock[]) => part.filter((block) => MEDIA_BLOCKS.has(block.type));
  const kept = first < 0 ? [...text, ...media(blocks)] : [...media(blocks.slice(0, first)), ...text, ...media(blocks.slice(first))];
  return kept.length === 0 ? undefined : kept;
}

/** All metadata when it is small; otherwise the keys the kernel reads. `trust` decides the untrusted envelope. */
function keptMetadata(result: ToolResult, ref: string | undefined, maxBytes: number): Readonly<Record<string, unknown>> {
  const { truncated: _truncated, ...metadata } = result.metadata ?? {};
  const resultRef = ref === undefined ? {} : { resultRef: ref };
  if (json(metadata).bytes <= maxBytes) return { ...metadata, ...resultRef };
  const { trust, source } = metadata;
  return {
    ...(trust !== undefined && json(trust).bytes <= 256 ? { trust } : {}),
    ...(typeof source === "string" && utf8ByteLength(source) <= Math.min(1024, maxBytes) ? { source } : {}),
    ...resultRef,
  };
}

/** The error with `message` replaced and without its `cause`; oversized other fields leave only `name` and `code`. */
function cutError(error: ErrorInfo, message: string, maxBytes: number): ErrorInfo {
  const { cause: _cause, message: _message, ...fields } = error;
  if (json(fields).bytes <= maxBytes) return { ...fields, message };
  const short = (value: unknown): value is string | number => value !== undefined && json(value).bytes <= 256;
  return {
    ...(short(fields.name) ? { name: fields.name } : {}),
    ...(short(fields.code) ? { code: fields.code } : {}),
    message,
  };
}

/** The longest suffix of `text` that fits in `maxBytes` UTF-8 bytes and starts on a code point. */
function lastUtf8(text: string, maxBytes: number): string {
  if (maxBytes === 0) return "";
  const bytes = Buffer.from(text.slice(-maxBytes));
  let start = Math.max(0, bytes.length - maxBytes);
  while (start > 0 && start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString("utf8");
}
