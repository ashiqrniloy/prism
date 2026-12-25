import type { ContentBlock, JsonObject, JsonValue, Message, ServerToolContent, TextCitation, TextContent } from "../contracts.js";
import { clipUtf8, utf8ByteLength } from "../util/text.js";
import type { BoundedStreamLimits } from "./transport.js";

/**
 * Stream bounds of the two codecs that carry vendor-run tools, when the host sets none: such a result is one event, so
 * an event must hold a raw block over {@link MAX_SERVER_TOOL_WIRE_BYTES} for it to be left out instead of failing the turn.
 */
const SERVER_TOOL_MAX_EVENT_BYTES = 4_194_304;
const SERVER_TOOL_MAX_BUFFER_BYTES = 8_388_608;
export const serverToolStreamLimits = (host: BoundedStreamLimits | undefined): BoundedStreamLimits => ({
  ...host,
  maxEventBytes: host?.maxEventBytes ?? SERVER_TOOL_MAX_EVENT_BYTES,
  maxBufferBytes: host?.maxBufferBytes ?? SERVER_TOOL_MAX_BUFFER_BYTES,
});
/** Vendor content is encrypted and must go back whole, so a larger raw block is left out instead of cut. */
const MAX_SERVER_TOOL_WIRE_BYTES = 1_048_576;
const MAX_SERVER_TOOL_RESULT_BYTES = 16_384;
export const MAX_CITATIONS_PER_BLOCK = 32;
const MAX_CITATION_BYTES = 2_048;

const TRUNCATED = "…[truncated]";
/** The Responses items that hold a whole vendor-run call: its input and, when the vendor sends one, its result. */
const RESPONSES_CALL_ITEMS: ReadonlySet<string> = new Set(["web_search_call", "file_search_call", "code_interpreter_call"]);

const jsonBytes = (value: unknown): number => utf8ByteLength(JSON.stringify(value));

type WireRole = "messages-call" | "messages-result" | "responses";

function wireRole(type: unknown): WireRole | undefined {
  if (typeof type !== "string") return undefined;
  if (type === "server_tool_use" || type === "mcp_tool_use") return "messages-call";
  if (type.endsWith("_tool_result")) return "messages-result";
  return RESPONSES_CALL_ITEMS.has(type) ? "responses" : undefined;
}

/** Whether a Messages content block starts a call the vendor runs; its input follows as deltas. */
export const isServerToolCallType = (type: unknown): boolean => wireRole(type) === "messages-call";

function withoutEncrypted(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(withoutEncrypted);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) => (key.startsWith("encrypted_") ? [] : [[key, withoutEncrypted(item)]])),
  );
}

/** The readable part of a result, within its bound: whole items of a list, else a cut string. */
function readableResult(value: JsonValue): JsonValue {
  const plain = withoutEncrypted(value);
  if (jsonBytes(plain) <= MAX_SERVER_TOOL_RESULT_BYTES) return plain;
  if (Array.isArray(plain)) {
    let room = MAX_SERVER_TOOL_RESULT_BYTES - 2;
    const end = plain.findIndex((item) => {
      room -= jsonBytes(item) + 1;
      return room < 0;
    });
    if (end > 0) return plain.slice(0, end);
  }
  const text = typeof plain === "string" ? plain : JSON.stringify(plain);
  return clipUtf8(text, MAX_SERVER_TOOL_RESULT_BYTES - utf8ByteLength(TRUNCATED)) + TRUNCATED;
}

const record = (value: JsonValue | undefined): JsonObject | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;

function resultFailed(wire: JsonObject): boolean {
  const type = record(wire.content)?.type;
  return wire.is_error === true || (typeof type === "string" && type.endsWith("_error"));
}

function responsesInput(wire: JsonObject): JsonObject | undefined {
  if (wire.type === "web_search_call") return record(wire.action);
  const { queries, code, container_id } = wire;
  const input = { ...(queries ? { queries } : {}), ...(code ? { code } : {}), ...(container_id ? { container_id } : {}) };
  return Object.keys(input).length > 0 ? input : undefined;
}

/**
 * One wire block or item of a tool the vendor ran, as Prism content; `undefined` when it is not one. `callName` names a
 * Messages result, which carries only the id of its call.
 */
export function serverToolFromWire(wire: JsonObject, callName?: string): ServerToolContent | undefined {
  const role = wireRole(wire.type);
  const id = role === "messages-result" ? wire.tool_use_id : wire.id;
  if (!role || typeof id !== "string" || !id) return undefined;
  const type = wire.type as string;
  let name: string;
  let status: ServerToolContent["status"];
  let input: JsonObject | undefined;
  let result: JsonValue | undefined;
  if (role === "messages-call") {
    if (typeof wire.name !== "string" || !wire.name) return undefined;
    [name, status, input] = [wire.name, "running", record(wire.input)];
  } else if (role === "messages-result") {
    [name, status, result] = [callName ?? type.slice(0, -"_tool_result".length), resultFailed(wire) ? "failed" : "completed", wire.content];
  } else {
    [name, input, result] = [type.slice(0, -"_call".length), responsesInput(wire), wire.results ?? wire.outputs ?? undefined];
    status = wire.status === "failed" || wire.status === "incomplete" ? "failed" : "completed";
  }
  return {
    type: "server_tool",
    id,
    name,
    ...(input && jsonBytes(input) <= MAX_SERVER_TOOL_RESULT_BYTES ? { input } : {}),
    ...(result === undefined ? {} : { result: readableResult(result) }),
    status,
    ...(jsonBytes(wire) <= MAX_SERVER_TOOL_WIRE_BYTES ? { wire } : {}),
  };
}

/** `citation` within its byte bound: the raw entry goes first, then the quote is cut; `undefined` when the rest is still too large. */
export function boundCitation(citation: TextCitation): TextCitation | undefined {
  const { wire, ...readable } = citation;
  const { quote, ...bare } = readable;
  const room = MAX_CITATION_BYTES - jsonBytes({ ...bare, quote: "" });
  const cut = quote && room > 0 ? { ...bare, quote: clipUtf8(quote, room) } : bare;
  return [citation, readable, cut, bare].find((candidate) => jsonBytes(candidate) <= MAX_CITATION_BYTES);
}

/** The block without the raw vendor data only a replay needs; the same object when it has none. */
export function blockWithoutWire<T extends ContentBlock>(block: T): T {
  if (block.type === "server_tool" && block.wire !== undefined) {
    const { wire: _wire, ...rest } = block;
    return rest as T;
  }
  if (block.type === "text" && block.citations?.some((citation) => citation.wire !== undefined)) {
    return { ...block, citations: block.citations.map(({ wire: _wire, ...rest }) => rest) };
  }
  return block;
}

/**
 * The message as events, prompts and reports show it: without the raw vendor data (`wire`) of server tools and
 * citations. Only the stored session entry keeps that. The same object when there is nothing to remove.
 */
export function messageWithoutWire(message: Message): Message {
  const content = message.content.map(blockWithoutWire);
  return content.some((block, index) => block !== message.content[index]) ? { ...message, content } : message;
}

/** Whether nothing but tool results follows `messages[index]`; a system message is not part of the conversation. */
function onlyToolResultsAfter(messages: readonly Message[], index: number): boolean {
  return messages.slice(index + 1).every((message) => message.role === "tool" || message.role === "system");
}

/** Whether a result in message `result` answers a call in message `call`: the same message, or the reply to its tool round. */
function answers(messages: readonly Message[], call: number, result: number): boolean {
  if (call === result) return true;
  return result > call && messages.slice(call + 1, result).every((message) => message.role === "tool" || message.role === "system");
}

interface Placed {
  readonly block: ServerToolContent;
  readonly message: number;
}

/** The server-tool blocks this wire takes back unchanged. */
function replayable(messages: readonly Message[], provider: string, format: "messages" | "responses" | undefined): Set<ContentBlock> {
  const keep = new Set<ContentBlock>();
  if (!format) return keep;
  const pairs = new Map<string, { calls: Placed[]; results: Placed[] }>();
  messages.forEach((message, index) => {
    if (message.role !== "assistant") return;
    for (const block of message.content) {
      if (block.type !== "server_tool" || block.provider !== provider || !block.wire) continue;
      const role = wireRole(block.wire.type);
      if (format === "responses") {
        // One item holds the whole call, so it has no partner to lose.
        if (role === "responses") keep.add(block);
        continue;
      }
      if (!role || role === "responses") continue;
      const pair = pairs.get(block.id) ?? { calls: [], results: [] };
      pair[role === "messages-call" ? "calls" : "results"].push({ block, message: index });
      pairs.set(block.id, pair);
    }
  });
  // The vendor refuses a request with half a pair, which would fail every later turn of the session.
  for (const [id, { calls, results }] of pairs) {
    const [call, result] = [calls[0], results[0]];
    const valid =
      call !== undefined &&
      calls.length === 1 &&
      results.length <= 1 &&
      (result ? answers(messages, call.message, result.message) : onlyToolResultsAfter(messages, call.message));
    if (!valid) pairs.delete(id);
  }
  // A call made from inside another vendor call names it, so it cannot stay without it.
  for (let changed = true; changed; ) {
    changed = false;
    for (const [id, { calls, results }] of pairs) {
      const nestedIn = [...calls, ...results].map(({ block }) => record(block.wire?.caller)?.tool_id);
      if (nestedIn.every((caller) => typeof caller !== "string" || pairs.has(caller))) continue;
      pairs.delete(id);
      changed = true;
    }
  }
  for (const { calls, results } of pairs.values()) for (const { block } of [...calls, ...results]) keep.add(block);
  return keep;
}

/** The pages of the vendor web searches in `keep`, which raw search citations point into. */
function searchedUrls(keep: ReadonlySet<ContentBlock>): Set<string> {
  const urls = new Set<string>();
  for (const block of keep) {
    if (block.type !== "server_tool" || block.wire?.type !== "web_search_tool_result" || !Array.isArray(block.wire.content)) continue;
    for (const item of block.wire.content) {
      const url = record(item)?.url;
      if (typeof url === "string") urls.add(url);
    }
  }
  return urls;
}

/** `block` without the raw web search citations whose result is not in the request. */
function citedFrom(block: ContentBlock, urls: ReadonlySet<string>): ContentBlock {
  if (block.type !== "text" || !block.citations) return block;
  const lost = (wire: JsonObject | undefined) =>
    wire?.type === "web_search_result_location" && !(typeof wire.url === "string" && urls.has(wire.url));
  if (!block.citations.some((citation) => lost(citation.wire))) return block;
  return { ...block, citations: block.citations.map(({ wire, ...rest }) => (wire && !lost(wire) ? { ...rest, wire } : rest)) };
}

/** Appends text to the block before it, so an assistant message with a note still encodes as one text. */
function pushText(content: ContentBlock[], block: TextContent, joins: boolean): void {
  const last = content.at(-1);
  if (joins && last?.type === "text") content[content.length - 1] = { ...last, text: `${last.text}\n${block.text}` };
  else content.push(block);
}

/**
 * The messages with the vendor-run tool blocks `format`'s wire can take back: made by `provider`, on the same wire, and
 * with both halves of a call. Every other pair becomes one text note, and the text of such a message loses its
 * citations. On the Messages wire a raw web search citation stays only while a search result in the same request holds
 * its page: a compaction, or a result too large to keep, can remove that one from another message. Without `format` the
 * wire has no such blocks and all of them are dropped. Returns `messages` itself when nothing changes, so request bytes
 * stay the same.
 */
export function toWireServerTools(messages: readonly Message[], provider: string, format?: "messages" | "responses"): readonly Message[] {
  // A codec reports a malformed message after this step, so one without content passes through.
  const has = (test: (block: ContentBlock) => boolean) => messages.some((message) => message.content?.some(test));
  const cites = format === "messages" && has((block) => block.type === "text" && block.citations !== undefined);
  if (!cites && !has((block) => block.type === "server_tool")) return messages;
  const keep = replayable(messages, provider, format);
  const urls = cites ? searchedUrls(keep) : undefined;
  const noted = new Set<string>();
  let changed = false;
  const out = messages.map((message): Message => {
    if (!message.content?.some((block) => block.type === "server_tool" && !keep.has(block))) {
      const cited = urls && message.content?.map((block) => citedFrom(block, urls));
      if (!cited?.some((block, index) => block !== message.content[index])) return message;
      changed = true;
      return { ...message, content: cited };
    }
    changed = true;
    const content: ContentBlock[] = [];
    let afterNote = false;
    for (const block of message.content) {
      if (block.type === "server_tool" && !keep.has(block)) {
        if (noted.has(block.id)) continue;
        noted.add(block.id);
        pushText(content, { type: "text", text: `[${block.name} result omitted: it cannot be sent to this provider]` }, true);
        afterNote = true;
      } else if (block.type === "text") {
        const { citations: _citations, ...plain } = block;
        pushText(content, plain, afterNote);
        afterNote = false;
      } else {
        content.push(block);
        afterNote = false;
      }
    }
    return { ...message, content };
  });
  return changed ? out : messages;
}

/** Whether a cut at `at` falls inside a character that takes two code units; half of one is not valid in a request. */
const splitsCharacter = (text: string, at: number): boolean => at > 0 && at < text.length && text.codePointAt(at - 1)! > 0xffff;

/** One piece of a text block: plain, or with the raw citations the vendor sent for it. */
export interface CitedText {
  readonly text: string;
  readonly citations?: readonly JsonObject[];
}

/**
 * Cuts assistant text back into the vendor's cited blocks. Only web search citations of `provider` go back: a citation
 * into a document names the document's position in the request, which changes. A span that does not fit the text or
 * overlaps another is left out. Blank text joins its neighbour, because the vendor refuses a blank block.
 */
export function citedText(block: TextContent, provider: string): readonly CitedText[] {
  const spans = (block.citations ?? [])
    .flatMap(({ start, end, provider: from, wire }) =>
      from === provider &&
      wire?.type === "web_search_result_location" &&
      Number.isInteger(start) &&
      Number.isInteger(end) &&
      start! >= 0 &&
      start! < end! &&
      end! <= block.text.length &&
      !splitsCharacter(block.text, start!) &&
      !splitsCharacter(block.text, end!)
        ? [{ start: start!, end: end!, wire }]
        : [],
    )
    .sort((a, b) => a.start - b.start);
  if (spans.length === 0) return [{ text: block.text }];
  const out: { text: string; citations?: JsonObject[] }[] = [];
  let at = 0;
  let lastStart = -1;
  const plain = (until: number) => {
    const text = block.text.slice(at, until);
    const previous = out.at(-1);
    if (text && (text.trim() || !previous)) out.push({ text });
    else if (text && previous) previous.text += text;
  };
  for (const span of spans) {
    if (span.start === lastStart && span.end === at) {
      out.at(-1)!.citations!.push(span.wire);
      continue;
    }
    if (span.start < at) continue;
    plain(span.start);
    const blank = out.at(-1);
    const lead = blank && !blank.citations && !blank.text.trim() ? out.pop()!.text : "";
    out.push({ text: lead + block.text.slice(span.start, span.end), citations: [span.wire] });
    at = span.end;
    lastStart = span.start;
  }
  plain(block.text.length);
  return out;
}
