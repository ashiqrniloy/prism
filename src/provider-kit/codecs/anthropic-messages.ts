import type { MediaContentBlock, ResolvedMediaContent } from "../../content.js";
import type {
  ContentBlock,
  DocumentContent,
  FileContent,
  JsonObject,
  Message,
  ModelConfig,
  ProviderEvent,
  ProviderRequest,
  TextCitation,
  ToolDefinition,
  Usage,
} from "../../contracts.js";
import {
  mapProviderStopReason,
  providerContentDelta,
  providerDone,
  providerError,
  providerTextDelta,
  providerThinkingDelta,
  providerToolCallDelta,
  providerUsage,
} from "../../models/events.js";
import {
  anthropicCacheEnabled,
  applyCacheControl,
  type CacheControlledMessage,
  type CacheControlValue,
  resolvePromptCachePlan,
  systemCacheControlField,
} from "../cache-helpers.js";
import { cleanObject } from "../json.js";
import {
  budgetProviderMedia,
  bytesToBase64,
  isPdfMediaType,
  type ProviderMediaCache,
  rejectProviderMediaBlock,
  resolveProviderMediaMessages,
  serializePdfDocumentWireBlock,
} from "../media.js";
import { OMITTED_TOOL_RESULT_IMAGE_NOTE, serializeToolResultText } from "../openai-primitives.js";
import { readResponseModel } from "../response-metadata.js";
import { canonicalizeJsonSchema } from "../schema.js";
import { assertStructuredOutputRequestSupported, StructuredOutputError } from "../structured-output.js";
import { resolvePreserveThinking, resolveReasoningEffort, resolveThinkingObject, stripOwnedCompat } from "../thinking.js";
import {
  blockWithoutWire,
  boundCitation,
  citedText,
  isServerToolCallType,
  MAX_CITATIONS_PER_BLOCK,
  serverToolFromWire,
  serverToolStreamLimits,
  toWireServerTools,
} from "../server-tools.js";
import { withWireToolCallIds } from "../tool-call-ids.js";
import { createToolNameMap, productToolName, type ToolNameMap, wireToolName } from "../tool-names.js";
import { type BoundedStreamLimits, classifyProviderFailure, readSseEvents, tryParseJsonObjectArguments } from "../transport.js";
import { normalizeUsage } from "../usage.js";
import { createToolCallAccumulator, draftToolCall, type ToolCallDraft } from "./tool-accumulator.js";

const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

/**
 * Shared Anthropic Messages route serializer (body + SSE events) for the
 * dual-route gateway adapters (opencode-go, hyper).
 *
 * Provider-specific behavior is injected through {@link AnthropicMessagesRouteHooks}
 * so the serializer itself stays provider-agnostic. All hooks have sensible defaults.
 */
export interface AnthropicMessagesRouteHooks {
  /** Applies the provider's cache-control markers and returns the messages to serialize. Defaults to request.messages. */
  readonly applyCacheControl?: (request: ProviderRequest) => readonly CacheControlledMessage[];
  /** Whether assistant thinking blocks are preserved on the wire. Defaults to resolvePreserveThinking. */
  readonly preserveThinking?: (request: ProviderRequest) => boolean;
  /** Removes provider-owned compat options so they never reach the wire. Defaults to stripOwnedCompat. */
  readonly stripOwnedCompat?: (compat: JsonObject | undefined) => JsonObject | undefined;
  /** Resolved Anthropic Messages `thinking` object (generation-aware). Defaults to resolveThinkingObject. */
  readonly thinking?: (request: ProviderRequest) => JsonObject | undefined;
  /** Resolved `output_config.effort` value (official field, not top-level `effort`). Defaults to resolveReasoningEffort. */
  readonly effort?: (request: ProviderRequest) => string | undefined;
  /** Optional session/cache affinity headers injected for the route. */
  readonly affinity?: (request: ProviderRequest) => Record<string, string>;
  /** Per-request product ↔ wire tool-name map. */
  readonly toolNames?: ToolNameMap;
  /**
   * Send `options.structuredOutput` as `output_config.format` (`json_schema`). Only the first-party
   * Claude API documents it; default off, so gateway routes keep failing closed (plan 235 F1).
   */
  readonly structuredOutput?: boolean;
  /** Final body transform, applied last (after `extra`); `encode()` shows its result. */
  readonly transformBody?: (body: JsonObject, request: ProviderRequest) => JsonObject;
  /** The provider instance's media cache; URL entries are scoped by `request.options.sessionId` (plan 257 Task 10). */
  readonly mediaCache?: ProviderMediaCache;
}

export interface AnthropicMessagesEventsOptions {
  readonly signal?: AbortSignal;
  readonly secrets?: readonly (string | undefined)[];
  readonly mapUsage?: (usage: unknown) => Usage | undefined;
  /** Must be the same map that serialized the request. */
  readonly toolNames?: ToolNameMap;
  /** SSE event and buffer ceilings; default the transport's. Host-set: a provider response never raises them. */
  readonly streamLimits?: BoundedStreamLimits;
}

interface PartialBlock extends ToolCallDraft {
  type?: "tool_use" | "thinking" | "redacted_thinking";
  id?: string;
  name?: string;
  argumentsText: string;
  signature?: string;
  data?: string;
  complete?: boolean;
}

export async function anthropicMessagesBody(request: ProviderRequest, hooks: AnthropicMessagesRouteHooks = {}): Promise<JsonObject> {
  // Plan 243 Task 2: the provider's own ids for calls and results; `request` itself when no call carries a `providerId`.
  request = withWireToolCallIds(request);
  assertStructuredOutputRequestSupported(request.model, request.options);
  // This wire has no JSON-schema response format: fail closed instead of silently dropping the schema
  // (plan 235 Task 3, finding F1). A session run's `mode: "auto"` sends these models the prompted block.
  const structured = request.options?.structuredOutput;
  if (structured && !hooks.structuredOutput) {
    throw new StructuredOutputError(
      "unsupported_model",
      `The Anthropic Messages wire for ${request.model.provider}/${request.model.model} does not send structured output; ` +
        'set structuredOutput.mode to "prompted" (or "auto") on a session run',
    );
  }
  const toolNames = hooks.toolNames ?? createToolNameMap(request.tools);
  const preserveThinking = (hooks.preserveThinking ?? resolvePreserveThinking)(request);
  const { maxTokens, ...parameters } = request.model.parameters ?? {};
  const cacheEnabled = anthropicCacheEnabled(request);
  const breakpoints = cacheEnabled ? (request.options?.cache?.breakpoints ?? []) : [];
  const maxBreakpoints = request.model.cache?.maxBreakpoints;
  const ttl =
    (request.options?.cacheRetention ?? request.options?.cache?.retention) === "long" && request.model.cache?.longRetention !== false
      ? "1h"
      : undefined;
  const hasTools = Boolean(request.tools && request.tools.length > 0);

  // Budget media first: the cache plan, markers, resolution and serialization all read this view.
  const budgeted = budgetProviderMedia(toWireServerTools(request.messages, request.model.provider, "messages"));
  const plan = resolvePromptCachePlan(budgeted, breakpoints, {
    ttl,
    maxBreakpoints,
    hasTools,
  });

  const messages = hooks.applyCacheControl
    ? hooks.applyCacheControl(budgeted === request.messages ? request : { ...request, messages: budgeted })
    : cacheEnabled && breakpoints.length > 0
      ? applyCacheControl(budgeted, breakpoints, { ttl, maxBreakpoints, hasTools })
      : (budgeted as readonly CacheControlledMessage[]);

  const resolvedMedia = await resolveProviderMediaMessages(messages, request.model, {
    signal: request.signal,
    cache: hooks.mediaCache,
    scope: { sessionId: request.options?.sessionId },
  });
  const strip = hooks.stripOwnedCompat ?? stripOwnedCompat();
  const compatRest = strip(request.options?.compat);
  const functionTools = request.tools?.map((tool, index, array) => {
    const isLast = index === array.length - 1;
    const marker = plan.markTools && isLast ? plan.cacheControl : undefined;
    return toTool(tool, marker, toolNames);
  });
  // Vendor-run tools come next to the agent's own; a replaced list would leave the agent without its tools.
  const extraTools = request.options?.extra?.tools;
  const resolvedEffort = (hooks.effort ?? resolveReasoningEffort)(request);
  const resolvedThinking = (hooks.thinking ?? resolveThinkingObject)(request);
  const conversation = messages.filter((m) => m.role !== "system");
  const wire = await Promise.all(
    conversation.map((message) => toMessage(message, request.model, preserveThinking, resolvedMedia, toolNames)),
  );
  const body = cleanObject(
    {
      model: request.model.model,
      messages: omitEmptyAssistantMessages(mergeToolResultRuns(conversation, wire)),
      system: systemCacheControlField(messages, (m) => text(m, preserveThinking)),
      tools: functionTools,
      stream: true,
      ...parameters,
      max_tokens: maxTokens ?? request.model.limits?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      ...compatRest,
      ...(request.options?.extra ?? {}),
      ...(Array.isArray(extraTools) ? { tools: [...(functionTools ?? []), ...extraTools] } : {}),
      // Resolved official fields win over raw compat/extra escape hatches.
      thinking: resolvedThinking,
      output_config:
        resolvedEffort || structured
          ? cleanObject(
              {
                effort: resolvedEffort,
                format: structured ? { type: "json_schema", schema: structured.schema as JsonObject } : undefined,
              },
              { dropEmptyArrays: true },
            )
          : undefined,
    },
    { dropEmptyArrays: true },
  );
  return hooks.transformBody ? hooks.transformBody(body, request) : body;
}

/** A started block that is not one of the accumulator's: plain text, a call the vendor runs, or a type this codec skips. */
type OpenBlock =
  | { readonly type: "text"; length: number; readonly citations: TextCitation[] }
  | { readonly type: "server"; readonly start: JsonObject; argumentsText: string }
  | { readonly type: "other" };

/** A finished vendor-run call: its input is what streamed, or what the block started with when nothing did. */
function serverToolCall(block: Extract<OpenBlock, { type: "server" }>): ContentBlock | undefined {
  if (!block.argumentsText) return serverToolFromWire({ ...block.start, input: block.start.input ?? {} });
  const parsed = tryParseJsonObjectArguments(block.argumentsText);
  if (parsed.ok) return serverToolFromWire({ ...block.start, input: parsed.value });
  const call = serverToolFromWire({ ...block.start, input: {} });
  // The vendor would refuse a call whose input is not the one it made.
  return call && blockWithoutWire(call);
}

function toCitation(wire: JsonObject): TextCitation | undefined {
  const text = (...keys: readonly string[]) =>
    keys.map((key) => wire[key]).find((value): value is string => typeof value === "string" && value !== "");
  const [url, title, source, quote] = [
    text("url"),
    text("title"),
    text("source", "document_title", "filename", "file_id"),
    text("cited_text"),
  ];
  return boundCitation({
    ...(url ? { url } : {}),
    ...(title ? { title } : {}),
    ...(source ? { source } : {}),
    ...(quote ? { quote } : {}),
    // Only these are sent back; see `citedText`.
    ...(wire.type === "web_search_result_location" ? { wire } : {}),
  });
}

export async function* anthropicMessagesEvents(
  body: ReadableStream<Uint8Array>,
  options?: AnthropicMessagesEventsOptions,
): AsyncIterable<ProviderEvent> {
  const signal = options?.signal;
  const secrets = options?.secrets ?? [];
  const customMapUsage = options?.mapUsage;

  const blocks = createToolCallAccumulator<PartialBlock>(() => ({ type: "tool_use", argumentsText: "" }));
  let rawUsage: AnthropicUsage | undefined;
  let usage: Usage | undefined;
  let responseModel: string | undefined;
  let sawMessageStop = false;
  let stopReason: string | undefined;
  let refusalText: string | undefined;
  let sawText = false;
  const open = new Map<number, OpenBlock>();
  const serverCallNames = new Map<string, string>();

  function mergeAnthropicUsage(delta?: AnthropicUsage): void {
    if (!delta) return;
    rawUsage = {
      input_tokens: delta.input_tokens ?? rawUsage?.input_tokens,
      output_tokens: delta.output_tokens ?? rawUsage?.output_tokens,
      cache_read_input_tokens: delta.cache_read_input_tokens ?? rawUsage?.cache_read_input_tokens,
      cache_creation_input_tokens: delta.cache_creation_input_tokens ?? rawUsage?.cache_creation_input_tokens,
    };
  }

  function resolveUsage(): Usage | undefined {
    if (!rawUsage) return undefined;
    return customMapUsage ? customMapUsage(rawUsage) : toUsage(rawUsage);
  }

  for await (const sseEvent of readSseEvents(body, { ...serverToolStreamLimits(options?.streamLimits), signal })) {
    if (sseEvent.event === "ping") continue;
    const data = sseEvent.data.trim();
    if (!data) continue;
    if (data === "[DONE]") break;

    let event: AnthropicEvent;
    try {
      event = JSON.parse(data) as AnthropicEvent;
    } catch (parseError) {
      yield providerError(
        new Error(`Malformed Anthropic SSE frame: ${parseError instanceof Error ? parseError.message : String(parseError)}`),
        secrets,
      );
      return;
    }

    if (event.type === "ping") continue;

    if (event.type === "error" || sseEvent.event === "error") {
      const vendorError = event.error ?? {};
      const code = vendorError.type ?? "api_error";
      const err = new Error(vendorError.message ?? "Provider API error");
      err.name = "ProviderError";
      (err as any).code = code;
      // `rate_limit_error` → rate_limited, `overloaded_error` / `api_error` → transient (one wire-code
      // table in the shared classifier); any other vendor type cannot succeed on a retry.
      const failureClass = classifyProviderFailure(err);
      (err as any).failureClass = failureClass === "unknown" ? "permanent" : failureClass;
      yield providerError(err, secrets);
      return;
    }

    if (event.type === "message_start") {
      responseModel = readResponseModel(event.message?.model, secrets);
      mergeAnthropicUsage(event.message?.usage);
      usage = resolveUsage() ?? usage;
    }

    if (event.type === "message_stop") {
      sawMessageStop = true;
    }

    if (event.type === "message_delta" || event.type === "message.delta" || sseEvent.event === "message_delta") {
      if (event.delta?.stop_reason) {
        stopReason = event.delta.stop_reason;
        const explanation = event.delta.stop_details?.explanation;
        if (stopReason === "refusal" && typeof explanation === "string") refusalText = explanation;
      }
      mergeAnthropicUsage(event.usage);
      usage = resolveUsage() ?? usage;
      if (usage) {
        yield providerUsage(usage);
      }
    }

    if (event.type === "content_block_start") {
      const index = event.index ?? 0;
      const started = event.content_block;
      const blockType = started?.type;
      open.delete(index);
      if (blockType === "tool_use") {
        blocks.start(index, {
          type: "tool_use",
          id: event.content_block?.id,
          name: productToolName(event.content_block?.name ?? "", options?.toolNames),
          argumentsText: "",
        });
      } else if (blockType === "thinking") {
        blocks.start(index, {
          type: "thinking",
          argumentsText: "",
          signature: "",
        });
      } else if (blockType === "redacted_thinking") {
        const data = event.content_block?.data ?? "";
        blocks.start(index, {
          type: "redacted_thinking",
          argumentsText: "",
          data,
          complete: true,
        });
        yield providerContentDelta({ type: "thinking", text: "", redacted: true, data });
      } else if (blockType === "text") {
        open.set(index, { type: "text", length: 0, citations: [] });
      } else if (started && isServerToolCallType(blockType)) {
        open.set(index, { type: "server", start: started as JsonObject, argumentsText: "" });
        if (started.id && started.name) serverCallNames.set(started.id, started.name);
      } else if (started) {
        open.set(index, { type: "other" });
        const callId = started.tool_use_id;
        const result = serverToolFromWire(started as JsonObject, typeof callId === "string" ? serverCallNames.get(callId) : undefined);
        if (result) yield providerContentDelta(result);
      }
    }

    if (event.type === "content_block_stop") {
      const current = blocks.get(event.index ?? 0);
      if (current) current.complete = true;
      const block = open.get(event.index ?? 0);
      open.delete(event.index ?? 0);
      if (block?.type === "text" && block.length > 0 && block.citations.length > 0) {
        const citations = block.citations.map((citation) => ({ ...citation, start: -block.length, end: 0 }));
        yield providerContentDelta({ type: "text", text: "", citations });
      } else if (block?.type === "server") {
        const call = serverToolCall(block);
        if (call) yield providerContentDelta(call);
      }
    }

    if (event.type === "content_block_delta") {
      const delta = event.delta;
      const openBlock = open.get(event.index ?? 0);
      if (delta?.type === "text_delta" && delta.text) {
        sawText = true;
        if (openBlock?.type === "text") openBlock.length += delta.text.length;
        yield providerTextDelta(delta.text);
      }
      if (delta?.type === "thinking_delta" && delta.thinking) {
        yield providerThinkingDelta(delta.thinking);
      }
      if (delta?.type === "signature_delta" && delta.signature) {
        const current = blocks.get(event.index ?? 0);
        if (current) {
          current.signature = (current.signature ?? "") + delta.signature;
        }
        yield providerThinkingDelta("", delta.signature);
      }
      if (delta?.type === "citations_delta" && delta.citation && openBlock?.type === "text") {
        const citation = openBlock.citations.length < MAX_CITATIONS_PER_BLOCK ? toCitation(delta.citation) : undefined;
        if (citation) openBlock.citations.push(citation);
      }
      if (delta?.type === "input_json_delta" && openBlock) {
        if (openBlock.type === "server") openBlock.argumentsText += delta.partial_json ?? "";
      } else if (delta?.type === "input_json_delta") {
        const index = event.index ?? 0;
        const current = blocks.draft(index);
        current.argumentsText += delta.partial_json ?? "";
        yield providerToolCallDelta({ index, id: current.id, name: current.name, argumentsText: delta.partial_json });
      }
    }
  }

  const refused = stopReason === "refusal";
  // A refusal may cut a call in half, and none of its calls are used.
  const danglingBlock =
    !refused &&
    (blocks.firstIncomplete((block) => block.type !== "tool_use" || Boolean(block.id && block.name && block.complete)) !== undefined ||
      [...open.values()].some((block) => block.type === "server"));
  if (!sawMessageStop || danglingBlock) {
    // Truncated streams must fail loudly — emitting done would mark partial output as succeeded.
    yield providerError(
      new Error(
        `Anthropic messages stream ended without completion evidence ` +
          `(message_stop: ${sawMessageStop ? "received" : "missing"}, ` +
          `content blocks complete: ${danglingBlock ? "no" : "yes"})`,
      ),
      secrets,
    );
    return;
  }
  if (refused && !sawText && refusalText) yield providerTextDelta(refusalText);
  for (const call of refused ? [] : blocks.drafts()) {
    if (call.type === "tool_use") yield draftToolCall(call.id!, call);
  }
  yield providerDone(usage, stopReason === undefined ? undefined : mapProviderStopReason(stopReason), responseModel);
}

async function toMessage(
  message: CacheControlledMessage,
  model: ModelConfig,
  preserveThinking: boolean,
  resolvedMedia: ReadonlyMap<MediaContentBlock, ResolvedMediaContent>,
  toolNames?: ToolNameMap,
): Promise<JsonObject> {
  const capabilities = model.capabilities ?? {};
  if (message.role === "tool") {
    const result = message.content.find((part): part is Extract<ContentBlock, { type: "tool_result" }> => part.type === "tool_result");
    const last = message.content[message.content.length - 1];
    const marker = (last?.cache_control ?? undefined) as unknown as JsonObject | undefined;
    const text = serializeToolResultText(message);
    const images = message.content.filter((part): part is Extract<ContentBlock, { type: "image" }> => part.type === "image");
    // `tool_result.content` takes text and image blocks; a model without image input gets the note
    // in place of the images instead of a request the vendor rejects.
    const takesImages = !capabilities.input?.length || capabilities.input.includes("image");
    let content: string | JsonObject[] = text;
    if (images.length > 0 && !takesImages) {
      content = text ? `${text}\n${OMITTED_TOOL_RESULT_IMAGE_NOTE}` : OMITTED_TOOL_RESULT_IMAGE_NOTE;
    } else if (images.length > 0) {
      content = [
        ...(text ? [{ type: "text", text }] : []),
        ...images.map((part) => {
          const resolved = resolvedMedia.get(part)!;
          return { type: "image", source: { type: "base64", media_type: resolved.mediaType, data: bytesToBase64(resolved.bytes) } };
        }),
      ];
    }
    return {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: result?.toolCallId ?? "",
          ...(result?.error ? { is_error: true } : {}),
          content,
          ...(marker && text ? { cache_control: marker } : {}),
        },
      ],
    };
  }

  const content: JsonObject[] = [];
  for (const part of message.content) {
    const marker = (part.cache_control ?? undefined) as unknown as JsonObject | undefined;
    if (part.type === "text") {
      const pieces = message.role === "assistant" ? citedText(part, model.provider) : [part];
      pieces.forEach(({ text, citations }, index) => {
        const block: JsonObject = {
          type: "text",
          text,
          ...(citations ? { citations: citations as readonly JsonObject[] as JsonObject[] } : {}),
        };
        content.push(withMarker(block, index === pieces.length - 1 ? marker : undefined));
      });
    } else if (part.type === "server_tool") {
      // Only blocks this wire takes back are left; see `toWireServerTools`.
      if (part.wire) content.push({ ...part.wire });
    } else if (part.type === "thinking") {
      // Plan 245 Task 5: signed and redacted reasoning is bound to the provider that produced it.
      if (!replaysOwnThinking(part, model.provider)) continue;
      if (part.redacted) {
        content.push(withMarker({ type: "redacted_thinking", data: part.data ?? "" }, marker));
      } else if (preserveThinking && part.signature) {
        content.push(withMarker({ type: "thinking", thinking: part.text, signature: part.signature }, marker));
      }
      // Unsigned or unpreserved reasoning is omitted: the route cannot verify it, and replaying it as
      // `text` would show the model another provider's reasoning as if the assistant had said it.
    } else if (part.type === "image") {
      const resolved = resolvedMedia.get(part)!;
      const source: JsonObject = { type: "base64", media_type: resolved.mediaType, data: bytesToBase64(resolved.bytes) };
      content.push(withMarker({ type: "image", source }, marker));
    } else if (part.type === "document") {
      content.push(withMarker(toAnthropicDocument(part, resolvedMedia), marker));
    } else if (part.type === "file") {
      content.push(withMarker(toAnthropicFile(part, resolvedMedia), marker));
    } else if (part.type === "audio") {
      rejectProviderMediaBlock(part, capabilities, model);
    } else if (part.type === "tool_call") {
      content.push(withMarker({ type: "tool_use", id: part.id, name: wireToolName(part.name, toolNames), input: part.arguments }, marker));
    } else if (part.type === "tool_result") {
      throw new Error("Anthropic route tool_result blocks must appear in role=tool messages");
    }
  }

  // An assistant turn with nothing replayable is omitted by the body builder (`omitEmptyAssistantMessages`).
  if (message.role === "assistant" && content.length === 0) return { role: "assistant", content: [] };
  return {
    role: message.role === "assistant" ? "assistant" : "user",
    content: content.length > 0 ? content : [{ type: "text", text: "" }],
  };
}

/**
 * Whether a thinking block may reach this wire: a stamped block only from the request's own provider; a legacy
 * (unstamped) block unless it is recognisably another wire's — Responses reasoning data (`{ provider, item }`), a Chat
 * `reasoning_details` entry, or a Chat `reasoning_details` list as its signature.
 */
function replaysOwnThinking(part: Extract<ContentBlock, { type: "thinking" }>, provider: string): boolean {
  if (part.provider !== undefined) return part.provider === provider;
  return !isForeignThinkingData(part.data) && !Array.isArray(parseJsonOrUndefined(part.signature));
}

function isForeignThinkingData(data: string | undefined): boolean {
  const parsed = parseJsonOrUndefined(data);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  const isResponsesData = record.item !== null && typeof record.item === "object" && !Array.isArray(record.item);
  const isChatDetail = typeof record.type === "string" && record.type.startsWith("reasoning.");
  return isResponsesData || isChatDetail;
}

function parseJsonOrUndefined(text: string | undefined): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Plan 257 Task 12: a run of consecutive `role: "tool"` messages goes out as one `user` message whose `content` lists
 * their `tool_result` blocks in order, the shape the vendor documents for parallel calls. Each block keeps its own
 * `cache_control`. A round with one result is unchanged. `wire[i]` is the encoding of `source[i]`.
 */
function mergeToolResultRuns(source: readonly CacheControlledMessage[], wire: readonly JsonObject[]): JsonObject[] {
  const out: JsonObject[] = [];
  for (let index = 0; index < wire.length; index += 1) {
    const message = wire[index]!;
    if (source[index]!.role === "tool" && source[index - 1]?.role === "tool") {
      const last = out.at(-1)!;
      out[out.length - 1] = { ...last, content: [...(last.content as JsonObject[]), ...(message.content as JsonObject[])] };
    } else {
      out.push(message);
    }
  }
  return out;
}

/**
 * Drops assistant messages left with no blocks and merges the two user-role messages an omission made adjacent, in
 * order, so the wire never carries `{ type: "text", text: "" }` for a turn whose reasoning was not replayable. User
 * messages that were already adjacent (a tool result, then the user's text) stay as they were.
 */
function omitEmptyAssistantMessages(messages: readonly JsonObject[]): JsonObject[] {
  const out: JsonObject[] = [];
  let omitted = false;
  for (const message of messages) {
    const content = message.content as JsonObject[];
    if (message.role === "assistant" && content.length === 0) {
      omitted = true;
      continue;
    }
    const last = out.at(-1);
    if (omitted && last && last.role === "user" && message.role === "user") {
      out[out.length - 1] = { ...last, content: [...(last.content as JsonObject[]), ...content] };
    } else {
      out.push(message);
    }
    omitted = false;
  }
  return out;
}

function toAnthropicDocument(part: DocumentContent, resolvedMedia: ReadonlyMap<MediaContentBlock, ResolvedMediaContent>): JsonObject {
  const resolved = resolvedMedia.get(part)!;
  return serializePdfDocumentWireBlock({
    mediaType: resolved.mediaType,
    data: bytesToBase64(resolved.bytes),
    title: resolved.name,
  });
}

function toAnthropicFile(part: FileContent, resolvedMedia: ReadonlyMap<MediaContentBlock, ResolvedMediaContent>): JsonObject {
  const resolved = resolvedMedia.get(part)!;
  if (!isPdfMediaType(resolved.mediaType)) {
    throw new Error(`Anthropic route only maps PDF file blocks; got ${resolved.mediaType}`);
  }
  return serializePdfDocumentWireBlock({
    mediaType: resolved.mediaType,
    data: bytesToBase64(resolved.bytes),
    title: resolved.name,
  });
}

function withMarker(item: JsonObject, marker: JsonObject | undefined): JsonObject {
  if (!marker) return item;
  if (item.type === "text" && (!item.text || typeof item.text !== "string" || !item.text.trim())) {
    return item;
  }
  if (item.type === "thinking" && (!item.thinking || typeof item.thinking !== "string" || !item.thinking.trim())) {
    return item;
  }
  if (item.type === "redacted_thinking" && (!item.data || typeof item.data !== "string" || !item.data.trim())) {
    return item;
  }
  return { ...item, cache_control: marker };
}

function toTool(tool: ToolDefinition, marker?: CacheControlValue, names?: ToolNameMap): JsonObject {
  return cleanObject(
    {
      name: wireToolName(tool.name, names),
      description: tool.description,
      input_schema: canonicalizeJsonSchema(tool.parameters ?? { type: "object" }) as JsonObject,
      ...(marker ? { cache_control: marker as unknown as JsonObject } : {}),
    },
    { dropEmptyArrays: true },
  );
}

function text(message: Message, preserveThinking = false): string {
  return message.content
    .map((part) => {
      if (part.type === "text") return part.text;
      if (part.type === "thinking") return preserveThinking && !part.redacted ? part.text : "";
      return "";
    })
    .join("");
}

function toUsage(usage: AnthropicUsage | undefined): Usage | undefined {
  if (!usage) return undefined;
  return normalizeUsage({
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_input_tokens,
    cacheWriteTokens: usage.cache_creation_input_tokens,
    inputTokensInclusive: false,
  });
}

interface AnthropicEvent {
  readonly type?: string;
  readonly index?: number;
  readonly content_block?: {
    readonly type?: string;
    readonly id?: string;
    readonly name?: string;
    readonly data?: string;
    readonly tool_use_id?: string;
  };
  readonly delta?: {
    readonly type?: string;
    readonly text?: string;
    readonly thinking?: string;
    readonly signature?: string;
    readonly partial_json?: string;
    readonly stop_reason?: string;
    readonly stop_details?: { readonly explanation?: unknown } | null;
    readonly citation?: JsonObject;
  };
  readonly message?: { readonly model?: unknown; readonly usage?: AnthropicUsage };
  readonly usage?: AnthropicUsage;
  readonly error?: {
    readonly type?: string;
    readonly message?: string;
  };
}

interface AnthropicUsage {
  readonly input_tokens?: number;
  readonly output_tokens?: number;
  readonly cache_read_input_tokens?: number;
  readonly cache_creation_input_tokens?: number;
}
