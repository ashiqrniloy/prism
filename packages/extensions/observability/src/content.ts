import type { ContentBlock, JsonObject, JsonValue, Message, ToolResult } from "@arnilo/prism";
import { clipUtf8, ignore, utf8ByteLength } from "@arnilo/prism/util";

const TRUNCATED = "…[truncated]";
/** A string is cut only when this much room is left, so a short field such as a part's `type` is never cut. */
const MIN_CUT_BYTES = 64;

const jsonBytes = (value: unknown): number => utf8ByteLength(JSON.stringify(value));

/** The longest prefix of `text` that, with the marker and as JSON, fits in `max` bytes. */
function clipString(text: string, max: number): string {
  const cut = (room: number) => clipUtf8(text, room) + TRUNCATED;
  // A search, because JSON escapes make a string longer than its text by an amount only its content tells.
  let [fits, over] = [0, max];
  while (over - fits > 1) {
    const middle = (fits + over) >> 1;
    if (jsonBytes(cut(middle)) <= max) fits = middle;
    else over = middle;
  }
  return cut(fits);
}

/** `value` within `max` bytes of JSON, or `undefined` when no useful part fits. The shape stays: what has no room is left out. */
function clipJson(value: JsonValue, max: number): JsonValue | undefined {
  if (jsonBytes(value) <= max) return value;
  if (typeof value === "string") return max < MIN_CUT_BYTES ? undefined : clipString(value, max);
  if (typeof value !== "object" || value === null) return undefined;
  const isArray = Array.isArray(value);
  const kept: [string, JsonValue][] = [];
  let room = max - 2;
  for (const [key, item] of Object.entries(value)) {
    const own = isArray ? 1 : jsonBytes(key) + 2;
    const fitted = clipJson(item as JsonValue, room - own);
    if (fitted === undefined) break;
    kept.push([key, fitted]);
    // Something was cut, so nothing after it is exported.
    if (fitted !== item) break;
    room -= own + jsonBytes(fitted);
  }
  if (kept.length === 0) return undefined;
  return isArray ? kept.map(([, item]) => item) : Object.fromEntries(kept);
}

/** `value` as plain JSON of at most `maxBytes`, or `undefined` when there is nothing to export. */
export function boundContent(value: unknown, maxBytes: number): JsonValue | undefined {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? undefined : clipJson(JSON.parse(text) as JsonValue, maxBytes);
  } catch (error) {
    ignore("a value that is not JSON has no exportable form")(error);
    return undefined;
  }
}

type MessagePart = JsonObject & { readonly type: string };
type ContentMessage = { readonly role: string; readonly parts: readonly MessagePart[] };

/** The one field of a part that may be cut. The others are required and short. */
const CUT_FIELD: Readonly<Record<string, string>> = { text: "content", tool_call: "arguments", tool_call_response: "response" };
const CUT_MARK: MessagePart = { type: "text", content: TRUNCATED };

/** `part` with its long field cut to fit in `max` bytes of JSON, or `undefined` when no useful part of it fits. */
function clipPart(part: MessagePart, max: number): MessagePart | undefined {
  const field = CUT_FIELD[part.type];
  const value = field === undefined ? undefined : part[field];
  if (field === undefined || value === undefined) return undefined;
  const cut = clipJson(value, max - (jsonBytes(part) - jsonBytes(value)));
  return cut === undefined ? undefined : { ...part, [field]: cut };
}

/**
 * Messages from {@link messageContent} within `max` bytes of JSON. The first part that does not fit is cut, what follows
 * is left out, and a cut always ends in the marker. Every part that stays has the fields the conventions require.
 */
export function boundMessages(messages: readonly ContentMessage[], max: number): readonly ContentMessage[] | undefined {
  if (jsonBytes(messages) <= max) return messages;
  const kept: ContentMessage[] = [];
  let used = 2;
  for (const { role, parts } of messages) {
    const own: MessagePart[] = [];
    used += jsonBytes({ role, parts: [] }) + 1;
    // The marker's room is kept free, so there is always a place to say that something is missing.
    const room = () => max - used - jsonBytes(CUT_MARK) - 1;
    let dropped = room() < 0;
    if (dropped) return kept.length > 0 ? closeWithMark(kept) : undefined;
    for (const part of parts) {
      const size = jsonBytes(part) + 1;
      dropped = size > room();
      if (dropped) {
        const isText = part.type === "text";
        // A cut text carries the marker itself.
        const cut = clipPart(part, isText ? Math.min(max - used - 1, size - 2) : room() - 1);
        if (cut) own.push(cut);
        if (!cut || !isText) own.push(CUT_MARK);
        break;
      }
      own.push(part);
      used += size;
    }
    kept.push({ role, parts: own });
    if (dropped) return kept;
  }
  return kept;
}

/** Marks the end of messages whose next one has no room. */
function closeWithMark(messages: readonly ContentMessage[]): readonly ContentMessage[] {
  const last = messages[messages.length - 1] as ContentMessage;
  return [...messages.slice(0, -1), { role: last.role, parts: [...last.parts, CUT_MARK] }];
}

/** The only content that leaves as a message part. Any other block (thinking, media, vendor-run tools) is left out. */
function partOf(block: ContentBlock): MessagePart | undefined {
  switch (block.type) {
    case "text":
      return { type: "text", content: block.text };
    case "tool_call":
      return { type: "tool_call", id: block.id, name: block.name, arguments: block.arguments };
    case "tool_result":
      return { type: "tool_call_response", id: block.toolCallId, response: (block.result ?? block.error?.message ?? null) as JsonValue };
    default:
      return undefined;
  }
}

/** Messages in the `{ role, parts }` shape of `gen_ai.input.messages` and `gen_ai.output.messages`; `undefined` when none has text. */
export function messageContent(messages: readonly Message[]): readonly ContentMessage[] | undefined {
  const out = messages.flatMap(({ role, content }) => {
    const parts = content.map(partOf).filter((part) => part !== undefined);
    return parts.length > 0 ? [{ role, parts }] : [];
  });
  return out.length > 0 ? out : undefined;
}

/** What a stored tool message says the call answered. An error without a value has no answer. */
export function storedToolResult(messages: readonly Message[], callId: string): unknown {
  // The last one: a resumed call can have an earlier, replaced result.
  const blocks = messages.flatMap(({ content }) => content).reverse();
  return blocks.flatMap((block) => (block.type === "tool_result" && block.toolCallId === callId ? [block.result] : []))[0];
}

/** What a tool answered: its value, else its text blocks. */
export function toolResultContent(result: ToolResult): unknown {
  if (result.value !== undefined) return result.value;
  const text = result.content?.flatMap((block) => (block.type === "text" ? [block.text] : []));
  return text?.length ? text.join("\n") : undefined;
}
