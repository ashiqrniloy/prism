/** helpers (0.2.5 plan 025 Task 1 split). Moved verbatim from agent-session.ts; public surface unchanged behind the barrel. */

import type {
  CompactionOptions,
  ContentBlock,
  ErrorInfo,
  Message,
  ProviderEvent,
  ToolCallContent,
  ToolCallDeltaContent,
  Usage,
} from "../contracts.js";
import { createId } from "../ids.js";
import type { AgentInput } from "../input.js";
import { defaultLoop } from "../loop/index.js";
import { reconstructToolCallDeltas } from "../models/events.js";

export function providerContent(event: Extract<ProviderEvent, { type: "content_delta" | "tool_call" }>): ContentBlock {
  return event.type === "content_delta" ? event.content : event.call;
}

/**
 * Calls only deltas announced. The deltas already carry the turn's assigned ids (plan 243 Task 2), so a
 * whole call the stream also emitted is recognized by its assigned id; `providerId` is carried over.
 */
export function reconstructMissingToolCalls(
  deltas: readonly ToolCallDeltaContent[],
  calls: readonly ToolCallContent[],
): readonly ToolCallContent[] {
  if (deltas.length === 0) return [];
  const seen = new Set(calls.map((call) => call.id));
  const providerIds = new Map<string, string>();
  for (const delta of deltas) if (delta.id !== undefined && delta.providerId !== undefined) providerIds.set(delta.id, delta.providerId);
  return reconstructToolCallDeltas(deltas)
    .filter((call) => !seen.has(call.id))
    .map((call) => {
      const providerId = providerIds.get(call.id);
      return providerId === undefined ? call : { ...call, providerId };
    });
}

export function inputToMessages(input: AgentInput): Message[] {
  if (typeof input === "string") return [{ role: "user", content: [{ type: "text", text: input }] }];
  if ("role" in input) return [input];
  return [...input];
}

const steerTextEncoder = new TextEncoder();

export function messageTextBytes(message: Message): number {
  let total = 0;
  for (const block of message.content) {
    if (block.type === "text") total += steerTextEncoder.encode(block.text).byteLength;
  }
  return total;
}

const STEER_SOFT_INTERRUPT_CODE = "steer_soft_interrupt";

export class SteerSoftInterrupt extends Error {
  readonly code = STEER_SOFT_INTERRUPT_CODE;
  constructor() {
    super("Provider turn soft-interrupted by steer");
    this.name = "SteerSoftInterrupt";
  }
}

export function isSteerSoftInterrupt(error: unknown): boolean {
  return (
    error instanceof SteerSoftInterrupt ||
    (typeof error === "object" && error !== null && (error as { code?: unknown }).code === STEER_SOFT_INTERRUPT_CODE)
  );
}

export class ProviderTurnFailure extends Error {
  constructor(
    readonly info: ErrorInfo,
    readonly observable: boolean,
  ) {
    super(info.message);
  }
}

export function mergeCompaction(
  agent: false | CompactionOptions | undefined,
  run: false | CompactionOptions | undefined,
): CompactionOptions | undefined {
  if (run === false) return undefined;
  if (run) return { ...(agent || {}), ...run };
  return agent || undefined;
}

/**
 * Durable-run gate: the built-in default loop is durable via the pending-call mechanism; a custom
 * strategy must declare per-run state (`state: "run"`) or both snapshot and restore hooks.
 */
export function isDurableLoop(loop: import("../loop/index.js").LoopStrategy): boolean {
  if (typeof loop !== "object" || loop === null) return true;
  if (loop === defaultLoop) return true;
  if (loop.state === "run") return true;
  return typeof loop.snapshot === "function" && typeof loop.restore === "function";
}

export function withoutTrailingInput(messages: readonly Message[], input: readonly Message[]): Message[] {
  const next = [...messages];
  for (let i = input.length - 1; i >= 0; i -= 1) {
    const last = next.at(-1);
    if (last && stableMessageKey(last) === stableMessageKey(input[i])) next.pop();
  }
  return next;
}

// Key-order-insensitive comparison: a redacted-then-reassembled message with reordered
// keys must still dedupe against the trailing input, or auto-compaction duplicates it.
function stableMessageKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableMessageKey).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableMessageKey(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function bridgeAbort(signal: AbortSignal | undefined, controller: AbortController): () => void {
  if (!signal) return () => undefined;
  const abort = () => controller.abort(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  return () => signal.removeEventListener("abort", abort);
}

/** The run path's one abort check lives in `loop/dispatch.ts`; this module re-exports it for the session modules. */
export { throwIfAborted } from "../loop/index.js";

export function throwIfAbortedSignal(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Agent run aborted");
}

export function jsonBytes(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? 0 : Buffer.byteLength(serialized, "utf8");
  } catch {
    throw new TypeError("Provider request or event must be JSON-serializable for run limits");
  }
}

/**
 * Plan 228 Task 4: serialized size of one message, tool definition or context block, keyed by object
 * identity. These parts are immutable once built, and the same objects recur in every attempt of a run,
 * so each one is stringified once (which keeps `jsonBytes` as the serializability guard) and its size reused.
 */
const partBytesMemo = new WeakMap<object, number>();

function memoPartBytes(part: unknown): number {
  if (part === null || typeof part !== "object") return jsonBytes(part);
  let bytes = partBytesMemo.get(part);
  if (bytes === undefined) {
    bytes = jsonBytes(part);
    partBytesMemo.set(part, bytes);
  }
  return bytes;
}

/** Keys whose arrays carry the large, recurring parts of a request. */
const MEMOIZED_REQUEST_ARRAYS = new Set(["messages", "tools", "context"]);

/**
 * Plan 255 Task 11: the part sizes of a session's last request, per memoized key. A request repeats the previous
 * one's parts at the same positions (the branch grows at its end), so a part identical (`===`) to the one at its
 * position last time reuses that size without a lookup; any other part is sized through the identity memo.
 * Owned by one session; a stale entry costs only lookups, never a wrong size.
 */
export type RequestPartSizes = Map<string, { readonly items: readonly unknown[]; readonly sizes: readonly number[] }>;

/**
 * `maxRequestBytes` charge: the UTF-8 length of `JSON.stringify(request)`, computed without serializing the
 * whole request. Recurring parts (messages, tools, context blocks) are sized once by identity; the small
 * remaining fields are stringified each call. Exact for plain JSON data.
 */
export function requestBytes(request: object, previous?: RequestPartSizes): number {
  let total = 2; // {}
  let fields = 0;
  for (const [key, value] of Object.entries(request)) {
    if (value === undefined || typeof value === "function" || typeof value === "symbol") continue;
    let bytes: number;
    if (MEMOIZED_REQUEST_ARRAYS.has(key) && Array.isArray(value)) {
      bytes = value.length === 0 ? 2 : value.length + 1; // brackets and commas
      const last = previous?.get(key);
      const sizes: number[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const item: unknown = value[index];
        const reused = last !== undefined && last.items[index] === item ? last.sizes[index] : undefined;
        const size = reused ?? (memoPartBytes(item) || 4); // an unserializable item is `null`
        sizes.push(size);
        bytes += size;
      }
      previous?.set(key, { items: value, sizes });
    } else {
      bytes = jsonBytes(value);
      if (bytes === 0) continue; // serializes to undefined: the key is omitted
    }
    total += jsonBytes(key) + 1 + bytes + (fields > 0 ? 1 : 0);
    fields += 1;
  }
  return total;
}

/** Fixed per-event allowance for the JSON framing around an event's strings (keys, type tags, numbers). */
export const PROVIDER_EVENT_OVERHEAD_BYTES = 64;

function stringBytes(value: unknown): number {
  return typeof value === "string" ? Buffer.byteLength(value, "utf8") : 0;
}

/**
 * `maxResponseBytes` charge for one provider event, from the lengths of the strings it carries plus
 * {@link PROVIDER_EVENT_OVERHEAD_BYTES}; streamed text, thinking and tool-argument deltas are never
 * serialized, and JSON escaping inside their strings is not counted (the cap bounds what the host holds). Rare or structured events (a whole tool call, media, usage, errors) fall back to `jsonBytes`.
 */
export function providerEventBytes(event: ProviderEvent): number {
  if (event.type === "tool_call_delta") {
    if (event.argumentsText !== undefined && typeof event.argumentsText !== "string") return jsonBytes(event);
    return PROVIDER_EVENT_OVERHEAD_BYTES + stringBytes(event.id) + stringBytes(event.name) + stringBytes(event.argumentsText);
  }
  if (event.type === "content_delta") {
    const block = event.content;
    if (block.type === "text" && typeof block.text === "string" && !block.citations)
      return PROVIDER_EVENT_OVERHEAD_BYTES + stringBytes(block.text);
    if (
      block.type === "thinking" &&
      typeof block.text === "string" &&
      (block.signature === undefined || typeof block.signature === "string") &&
      (block.data === undefined || typeof block.data === "string")
    ) {
      return PROVIDER_EVENT_OVERHEAD_BYTES + stringBytes(block.text) + stringBytes(block.signature) + stringBytes(block.data);
    }
  }
  return jsonBytes(event);
}

export function createUsageAccumulator(): { add(usage: Usage): void; value(): Usage | undefined } {
  const sums = new Map<keyof Usage, number>();
  let costCurrency: string | undefined;
  let costCompatible = true;
  let estimated = false;
  let confidence: Usage["confidence"];

  return {
    add(usage) {
      for (const key of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
        const value = usage[key];
        if (value !== undefined) sums.set(key, (sums.get(key) ?? 0) + value);
      }
      const total =
        usage.totalTokens ??
        (usage.inputTokens !== undefined || usage.outputTokens !== undefined
          ? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
          : undefined);
      if (total !== undefined) sums.set("totalTokens", (sums.get("totalTokens") ?? 0) + total);
      if (usage.cost !== undefined && costCompatible) {
        if (!sums.has("cost")) costCurrency = usage.currency;
        else if (usage.currency !== costCurrency) costCompatible = false;
        if (costCompatible) sums.set("cost", (sums.get("cost") ?? 0) + usage.cost);
      }
      // Run totals keep estimate provenance (plan 091 T2): one estimated turn
      // labels the total, and the weakest confidence wins.
      if (usage.estimated === true) {
        estimated = true;
        if (usage.confidence !== undefined && (confidence === undefined || usage.confidence === "low")) confidence = usage.confidence;
      }
    },
    value() {
      if (sums.size === 0) return undefined;
      const usage: Record<string, number | string | boolean> = {};
      for (const [key, value] of sums) {
        if (key !== "cost" || costCompatible) usage[key] = value;
      }
      if (costCompatible && sums.has("cost") && costCurrency !== undefined) usage.currency = costCurrency;
      if (estimated) {
        usage.estimated = true;
        if (confidence !== undefined) usage.confidence = confidence;
      }
      return Object.keys(usage).length > 0 ? (usage as Usage) : undefined;
    },
  };
}

export const randomId = createId;
