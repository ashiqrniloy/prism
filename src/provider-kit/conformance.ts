import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ContentBlock,
  EmbeddingsProvider,
  EmbeddingsResult,
  JsonObject,
  Message,
  ModelConfig,
  ModelProvider,
  ProviderEvent,
  ProviderRequest,
  ProviderRequestOptions,
  TextCitation,
  ToolCallContent,
  ToolDefinition,
  Usage,
} from "../contracts.js";
import { DecisionsError, EmbeddingsError } from "../contracts.js";
import { reconstructToolCallDeltas } from "../models/events.js";
import { SECRET_REF } from "../packages/schema.js";
import type { SecretSource } from "./provider-package.js";
import { canonicalizeJsonSchema } from "./schema.js";
import { serverToolFromWire } from "./server-tools.js";
import { type RecordedExchange, recordingHasErrorFrame, replayFetch } from "./wire-replay.js";

export interface ProviderStreamConformanceOptions {
  readonly provider: ModelProvider;
  readonly request: ProviderRequest;
  readonly expect?: {
    readonly text?: string;
    readonly usage?: Usage;
  };
}

export interface ProviderAbortConformanceOptions {
  readonly provider: ModelProvider;
  readonly request: Omit<ProviderRequest, "signal"> & { readonly signal?: AbortSignal };
  readonly reason?: unknown;
}

export interface ToolCallDeltaExpectation {
  readonly index: number;
  readonly id?: string;
  readonly name?: string;
  readonly arguments?: JsonObject;
}

export interface SerializedContentCoverageOptions {
  readonly unsupported?: readonly ContentBlock["type"][];
}

export interface ProviderHeaderOwnershipConformanceOptions {
  /** Provider-owned header names mapped to the authoritative values the provider must set. */
  readonly owned: Readonly<Record<string, string>>;
  /** Caller-supplied headers, including attempts to override owned names and non-owned additions. */
  readonly caller: Readonly<Record<string, string>>;
}

export async function collectProviderEvents(provider: ModelProvider, request: ProviderRequest): Promise<readonly ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of provider.generate(request)) events.push(event);
  return events;
}

export async function assertProviderStreamConforms(options: ProviderStreamConformanceOptions): Promise<readonly ProviderEvent[]> {
  const events = await collectProviderEvents(options.provider, options.request);
  const terminal = events.at(-1);
  if (!terminal || (terminal.type !== "done" && terminal.type !== "error")) throw new Error("Provider stream must end with done or error");
  if (events.slice(0, -1).some((event) => event.type === "done" || event.type === "error"))
    throw new Error("Provider stream terminal event must be last");

  if (options.expect?.text !== undefined && textFrom(events) !== options.expect.text)
    throw new Error(`Provider text mismatch: expected ${JSON.stringify(options.expect.text)}`);
  if (options.expect?.usage) assertUsageAccounting(events, options.expect.usage);
  return events;
}

export async function assertAbortIsObserved(options: ProviderAbortConformanceOptions): Promise<void> {
  const controller = new AbortController();
  controller.abort(options.reason ?? new Error("aborted"));
  let rejected = false;
  try {
    await collectProviderEvents(options.provider, { ...options.request, signal: controller.signal });
  } catch {
    rejected = true;
  }
  if (!rejected) throw new Error("Provider did not observe an already-aborted signal");
}

export function assertToolCallDeltasReconstruct(
  events: readonly ProviderEvent[],
  expected: readonly ToolCallDeltaExpectation[],
): readonly ToolCallContent[] {
  const calls = reconstructToolCallDeltas(events);
  for (const item of expected) {
    const call = calls[item.index];
    if (!call) throw new Error(`Missing tool call at index ${item.index}`);
    if (item.id !== undefined && call.id !== item.id) throw new Error(`Tool call id mismatch at index ${item.index}`);
    if (item.name !== undefined && call.name !== item.name) throw new Error(`Tool call name mismatch at index ${item.index}`);
    if (item.arguments !== undefined && JSON.stringify(call.arguments) !== JSON.stringify(item.arguments))
      throw new Error(`Tool call arguments mismatch at index ${item.index}`);
  }
  return calls;
}

export function assertSerializedRequestCoversContent(
  request: ProviderRequest,
  body: unknown,
  options: SerializedContentCoverageOptions = {},
): void {
  const unsupported = new Set(options.unsupported ?? []);
  const bodyText = JSON.stringify(body);
  for (const message of request.messages) {
    for (const block of message.content) {
      if (unsupported.has(block.type)) continue;
      const canaries = contentBlockCanaries(block);
      if (canaries.length === 0) continue;
      const missing = canaries.filter((canary) => !bodyText.includes(canary));
      if (missing.length > 0) {
        throw new Error(`Serialized request dropped ${block.type} content; missing canaries: ${JSON.stringify(missing)}`);
      }
    }
  }
}

export function assertCanonicalToolParameters(serialized: unknown, original: unknown): void {
  const expected = canonicalizeJsonSchema(original ?? { type: "object" });
  if (JSON.stringify(serialized) !== JSON.stringify(expected)) {
    throw new Error("Tool parameters were not canonicalized");
  }
}

export function assertProviderOwnedHeadersWin(captured: Headers, options: ProviderHeaderOwnershipConformanceOptions): void {
  const ownedLower: Record<string, string> = {};
  for (const [name, expected] of Object.entries(options.owned)) ownedLower[name.toLowerCase()] = expected;
  for (const [name, expected] of Object.entries(ownedLower)) {
    const actual = captured.get(name);
    if (actual !== expected)
      throw new Error(
        `Caller header overrode provider-owned "${name}": expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
      );
  }
  for (const [name, callerValue] of Object.entries(options.caller)) {
    if (Object.hasOwn(ownedLower, name.toLowerCase())) continue;
    const actual = captured.get(name);
    if (actual !== callerValue)
      throw new Error(
        `Provider dropped non-owned caller header "${name}": expected ${JSON.stringify(callerValue)}, got ${JSON.stringify(actual)}`,
      );
  }
}

export function assertNoSecretLeak(events: readonly ProviderEvent[], secrets: readonly string[]): void {
  const eventText = JSON.stringify(events);
  for (const secret of secrets) {
    if (!secret) continue;
    if (eventText.includes(secret)) throw new Error(`Secret leaked into provider events: ${secret.slice(0, 8)}...`);
  }
}

/** Known cache wire fields across protocols; any of these in a request body is an explicit cache control. */
const CACHE_WIRE_FIELDS = [
  "cache_control",
  "prompt_cache_key",
  "prompt_cache_retention",
  "prompt_cache_options",
  "prompt_cache_breakpoint",
  "cachedContent",
  "cachePoint",
] as const;

/**
 * Implicit/none-cache providers must serialize no foreign cache fields: implicit
 * caching works by byte-stable prefix reuse, not request payloads. `allowed` names
 * fields the provider documents for that route (e.g. `cachedContent` via the host
 * `extra.cachedContent` escape hatch on Gemini).
 */
export function assertNoForeignCacheFields(body: unknown, allowed: readonly string[] = []): void {
  const bodyText = JSON.stringify(body);
  for (const field of CACHE_WIRE_FIELDS) {
    if (allowed.includes(field)) continue;
    if (bodyText.includes(field)) throw new Error(`Serialized request carries foreign cache field "${field}"`);
  }
}

/** Provider construction and setup must perform zero network calls; discovery and streams are caller-gated. */
export function assertNoFetches(calls: readonly unknown[]): void {
  if (calls.length > 0) throw new Error(`Provider fetched ${calls.length} time(s) outside caller-gated discovery/stream`);
}

/** `models()` is optional; when present it resolves to a list of well-formed `ModelConfig` entries with unique ids. */
export async function assertModelsListValid(provider: ModelProvider): Promise<void> {
  if (provider.models === undefined) return;
  const models = await provider.models();
  if (!Array.isArray(models)) throw new Error("Provider models() must resolve to an array");
  const seen = new Set<string>();
  for (const model of models) {
    if (typeof model?.model !== "string" || model.model.length === 0) throw new Error("Provider models() entry has no model id");
    if (model.provider !== undefined && model.provider !== provider.id)
      throw new Error(`Provider models() entry "${model.model}" names provider "${model.provider}", not "${provider.id}"`);
    if (seen.has(model.model)) throw new Error(`Provider models() lists "${model.model}" twice`);
    seen.add(model.model);
  }
}

/** `auth` descriptors are optional; each is an `api-key` with a secret ref or an `oauth` method with an id and `login`. */
export function assertAuthDescriptorsWellFormed(provider: ModelProvider): void {
  if (provider.auth === undefined) return;
  if (!Array.isArray(provider.auth)) throw new Error("Provider auth must be an array");
  for (const method of provider.auth) {
    if (method.kind === "api-key") {
      if (typeof method.ref !== "string" || !SECRET_REF.test(method.ref))
        throw new Error("Provider api-key auth must carry an env: or keyring: ref");
    } else if (method.kind === "oauth") {
      if (typeof method.id !== "string" || method.id.length === 0) throw new Error("Provider oauth auth needs an id");
      if (typeof method.login !== "function") throw new Error(`Provider oauth auth "${method.id}" needs login()`);
    } else {
      throw new Error(`Provider auth kind "${String((method as { kind?: unknown }).kind)}" is unknown`);
    }
  }
}

export interface ProviderConformanceScenarioResult {
  readonly name: string;
  readonly ok: boolean;
  readonly events: readonly ProviderEvent[];
}

export interface ProviderConformanceResult {
  readonly ok: boolean;
  readonly scenarios: readonly ProviderConformanceScenarioResult[];
}

export interface ProviderConformanceOptions {
  /** A request the provider can serve against its (fake) transport. */
  readonly request?: ProviderRequest;
  /** Secret values the provider was given. At least one is required when recordings is omitted. */
  readonly secrets?: readonly string[];
  /**
   * Header ownership is always checked. `owned` maps provider-owned headers to the values they must carry;
   * `caller` is merged into `request.options.headers` (include an attempt to override an owned name);
   * `captured` returns the headers the fake transport saw for the last request.
   */
  readonly headers?: {
    readonly owned?: Readonly<Record<string, string>>;
    readonly caller?: Readonly<Record<string, string>>;
    readonly captured?: () => Headers | undefined;
  };
  readonly expect?: ProviderStreamConformanceOptions["expect"];
  readonly toolCalls?: readonly ToolCallDeltaExpectation[];
  /** Directory path or URL containing recorded wire scenarios. */
  readonly recordings?: string | URL;
  /** Catalog of models to match against recorded wire requests. */
  readonly models?: readonly ModelConfig[] | (() => Promise<readonly ModelConfig[]> | readonly ModelConfig[]);
}

function findJsonFiles(dir: string): string[] {
  const results: string[] = [];
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...findJsonFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

type WireRoute = "anthropic" | "responses" | "openai";

function wireRoute(requestPath: string | undefined): WireRoute | undefined {
  if (requestPath?.includes("messages")) return "anthropic";
  if (requestPath?.includes("responses")) return "responses";
  if (requestPath?.includes("chat/completions")) return "openai";
  return undefined;
}

function wireModelConfig(
  modelId: string,
  modelsList: readonly ModelConfig[],
  providerId: string,
  route: WireRoute | undefined,
): ModelConfig {
  const foundModel = modelsList.find((m) => m.model === modelId);
  if (foundModel) return { ...foundModel, ...(route ? { compat: { ...(foundModel.compat ?? {}), route } } : {}) };
  return { provider: providerId, model: modelId, ...(route ? { compat: { route } } : {}) };
}

function wireRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function wireString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

/** Recorded wire JSON (tool arguments, tool output) may be plain text: text that does not parse keeps `fallback`, as the codecs do. */
function parseWireJson(text: string, fallback: unknown): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/** A Responses-API input item that is not a message: a function call and its output replay as the tool call and result they are. */
function responsesItemMessage(item: Record<string, unknown>, providerId: string): Message | undefined {
  if (item.type === "function_call") {
    const args = (typeof item.arguments === "string" ? parseWireJson(item.arguments, {}) : {}) as JsonObject;
    return {
      role: "assistant",
      content: [{ type: "tool_call", id: wireString(item.call_id, "call_1"), name: wireString(item.name, "tool"), arguments: args }],
    };
  }
  if (item.type === "function_call_output") {
    const result = typeof item.output === "string" ? parseWireJson(item.output, item.output) : item.output;
    return { role: "tool", content: [{ type: "tool_result", name: "tool", toolCallId: wireString(item.call_id, ""), result }] };
  }
  if (item.type === "reasoning") {
    // Replay the recorded reasoning item exactly as the codec would: `data` carries the
    // provider-bound payload, so the encrypted round trip is exercised, not skipped.
    const summary = Array.isArray(item.summary)
      ? item.summary
          .map((part) => wireRecord(part)?.text)
          .filter((text): text is string => typeof text === "string")
          .join("")
      : "";
    return {
      role: "assistant",
      content: [{ type: "thinking", text: summary, redacted: true, data: JSON.stringify({ provider: providerId, item }) }],
    };
  }
  const block = recordedServerTool(item, providerId);
  return block && { role: "assistant", content: [block] };
}

function responsesContentBlock(part: Record<string, unknown>): ContentBlock | undefined {
  if (part.type === "input_text" || part.type === "output_text" || part.type === "text")
    return { type: "text", text: wireString(part.text, "") };
  if (part.type === "input_image" && typeof part.image_url === "string") return { type: "image", url: part.image_url };
  return undefined;
}

function responsesMessage(item: Record<string, unknown>): Message {
  const content: ContentBlock[] = [];
  if (typeof item.content === "string") {
    content.push({ type: "text", text: item.content });
  } else if (Array.isArray(item.content)) {
    for (const part of item.content) {
      const record = wireRecord(part);
      const block = record ? responsesContentBlock(record) : undefined;
      if (block) content.push(block);
    }
  }
  const role = wireString(item.role, "user");
  return {
    role: role === "assistant" ? "assistant" : role === "system" || role === "developer" ? "system" : "user",
    content: content.length > 0 ? content : [{ type: "text", text: "" }],
  };
}

function responsesMessages(obj: Record<string, unknown>, providerId: string): Message[] {
  const messages: Message[] = [];
  if (typeof obj.instructions === "string" && obj.instructions) {
    messages.push({ role: "system", content: [{ type: "text", text: obj.instructions }] });
  }
  const rawInput = Array.isArray(obj.input) ? obj.input : typeof obj.input === "string" ? [{ role: "user", content: obj.input }] : [];
  for (const raw of rawInput) {
    const item = wireRecord(raw);
    if (!item) continue;
    if (typeof item.type === "string" && item.type !== "message") {
      const message = responsesItemMessage(item, providerId);
      if (message) messages.push(message);
      continue;
    }
    messages.push(responsesMessage(item));
  }
  return messages;
}

/** The recorded block of a vendor-run tool as the kernel stores it, so the codec sends it back. */
function recordedServerTool(wire: Record<string, unknown>, provider: string): ContentBlock | undefined {
  const block = serverToolFromWire(wire as JsonObject);
  return block && { ...block, provider };
}

/** Recorded citations of one text block: each supports the whole block, which is how the wire cuts text. */
function recordedCitations(part: Record<string, unknown>, provider: string): { readonly citations?: readonly TextCitation[] } {
  if (!Array.isArray(part.citations) || part.citations.length === 0) return {};
  const end = wireString(part.text, "").length;
  return { citations: part.citations.map((wire) => ({ start: 0, end, provider, wire: wire as JsonObject })) };
}

function chatContentBlock(part: Record<string, unknown>, providerId: string): ContentBlock | undefined {
  const cacheControl = part.cache_control ? { cache_control: part.cache_control as JsonObject } : {};
  switch (part.type) {
    case "text":
      return { type: "text", text: wireString(part.text, ""), ...recordedCitations(part, providerId), ...cacheControl };
    case "thinking":
      return {
        type: "thinking",
        text: typeof part.thinking === "string" ? part.thinking : wireString(part.text, ""),
        signature: typeof part.signature === "string" ? part.signature : undefined,
        ...cacheControl,
      };
    case "redacted_thinking":
      return { type: "thinking", text: "", redacted: true, data: wireString(part.data, ""), ...cacheControl };
    case "tool_use":
      return {
        type: "tool_call",
        id: wireString(part.id, "call_1"),
        name: wireString(part.name, "tool"),
        arguments: part.input && typeof part.input === "object" ? (part.input as JsonObject) : {},
      };
    case "tool_result":
      return {
        type: "tool_result",
        name: wireString(part.name, "tool"),
        toolCallId: typeof part.tool_use_id === "string" ? part.tool_use_id : wireString(part.toolCallId, ""),
        result: typeof part.content === "string" ? parseWireJson(part.content, part.content) : part.content,
        ...cacheControl,
      };
    case "image":
      return part as unknown as ContentBlock;
    default:
      return recordedServerTool(part, providerId);
  }
}

function chatToolCalls(toolCalls: unknown): ContentBlock[] {
  if (!Array.isArray(toolCalls)) return [];
  const calls: ContentBlock[] = [];
  for (const tc of toolCalls) {
    const callObj = wireRecord(tc);
    if (!callObj) continue;
    const fnObj = callObj.function as Record<string, unknown> | undefined;
    const args = typeof fnObj?.arguments === "string" ? parseWireJson(fnObj.arguments, {}) : ((fnObj?.arguments as JsonObject) ?? {});
    calls.push({
      type: "tool_call",
      id: wireString(callObj.id, "call_1"),
      name: wireString(fnObj?.name, "tool"),
      arguments: args as JsonObject,
    });
  }
  return calls;
}

function chatMessages(raw: Record<string, unknown>, providerId: string): Message[] {
  const content: ContentBlock[] = [];
  if (typeof raw.content === "string") {
    content.push({ type: "text", text: raw.content });
  } else if (Array.isArray(raw.content)) {
    for (const part of raw.content) {
      const record = wireRecord(part);
      const block = record ? chatContentBlock(record, providerId) : undefined;
      if (block) content.push(block);
    }
  }
  content.push(...chatToolCalls(raw.tool_calls));
  const role = raw.role;
  if (role === "tool" || (role === "user" && content.some((c) => c.type === "tool_result"))) {
    const toolResults = content.filter((c) => c.type === "tool_result");
    const otherContent = content.filter((c) => c.type !== "tool_result");
    const messages: Message[] = [];
    if (otherContent.length > 0) messages.push({ role: "user", content: otherContent });
    if (toolResults.length > 0) messages.push({ role: "tool", content: toolResults });
    return messages;
  }
  return [
    {
      role: role === "assistant" ? "assistant" : role === "system" ? "system" : "user",
      content: content.length > 0 ? content : [{ type: "text", text: "" }],
    },
  ];
}

function wireTools(rawTools: unknown): ToolDefinition[] | undefined {
  if (!Array.isArray(rawTools)) return undefined;
  return rawTools.map((t) => {
    const toolObj = t as Record<string, unknown>;
    const fnObj = toolObj.function as Record<string, unknown> | undefined;
    const name = typeof toolObj.name === "string" ? toolObj.name : wireString(fnObj?.name, "tool");
    const description =
      typeof toolObj.description === "string"
        ? toolObj.description
        : typeof fnObj?.description === "string"
          ? fnObj.description
          : undefined;
    const parameters = (toolObj.input_schema ?? fnObj?.parameters ?? toolObj.parameters ?? { type: "object" }) as JsonObject;
    return { name, description, parameters, execute: () => ({ toolCallId: "call_mock", name, content: [] }) };
  });
}

function requestFromWire(body: unknown, modelsList: readonly ModelConfig[], providerId: string, requestPath?: string): ProviderRequest {
  const obj = wireRecord(body) ?? {};
  const modelId = typeof obj.model === "string" ? obj.model : (modelsList[0]?.model ?? "default");
  const route = wireRoute(requestPath);
  const messages: Message[] = [];
  if (route === "responses") {
    messages.push(...responsesMessages(obj, providerId));
  } else if (Array.isArray(obj.messages)) {
    for (const raw of obj.messages) {
      const record = wireRecord(raw);
      if (record) messages.push(...chatMessages(record, providerId));
    }
  }
  const tools = wireTools(obj.tools);
  const options: ProviderRequestOptions = obj.thinking ? { compat: { thinking: true } } : {};
  return {
    model: wireModelConfig(modelId, modelsList, providerId, route),
    messages: messages.length > 0 ? messages : [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    ...(tools && tools.length > 0 ? { tools } : {}),
    ...(Object.keys(options).length > 0 ? { options } : {}),
  };
}

type ProviderFactory = (fetchImpl?: typeof fetch, options?: { fetch?: typeof fetch }) => ModelProvider;

/**
 * One conformance run for a provider: stream shape, abort, tool-call deltas, header ownership, secret leak,
 * usage accounting, `models()` and `auth` descriptors. When `recordings` is provided, replays every recorded
 * scenario through the provider and verifies event order, usage rule, tool calls, and thinking signature round-trip.
 */
export async function providerConformance(
  factory: (fetchImpl?: typeof fetch, options?: { fetch?: typeof fetch }) => ModelProvider,
  options: ProviderConformanceOptions,
): Promise<ProviderConformanceResult> {
  if (!options.recordings) return await liveRequestConformance(factory, options);

  const recordingsDir = options.recordings instanceof URL ? fileURLToPath(options.recordings) : resolve(String(options.recordings));
  if (!existsSync(recordingsDir)) {
    throw new Error(`providerConformance: recordings directory does not exist: ${recordingsDir}`);
  }
  const modelsList = await conformanceModels(factory, options);
  const probe = factory();
  await assertModelsListValid(probe);
  assertAuthDescriptorsWellFormed(probe);

  const jsonFiles = findJsonFiles(recordingsDir);
  if (jsonFiles.length === 0) {
    if (options.request && options.headers && options.secrets) {
      return await providerConformance(factory, { ...options, recordings: undefined });
    }
    return { ok: true, scenarios: [] };
  }

  const secrets =
    options.secrets && options.secrets.filter(Boolean).length > 0
      ? options.secrets
      : ["canary-secret-should-not-leak", "sk-secret-token", "fake-key"];
  const scenarioResults: ProviderConformanceScenarioResult[] = [];
  for (const file of jsonFiles) {
    const recording = readRecording(file);
    if (recording.exchanges.length === 0) continue;
    const scenario = { ...recording, name: basename(file, ".json") };
    scenarioResults.push(await replayRecordedScenario(factory, scenario, modelsList, secrets, scenarioResults.length === 0));
  }
  return { ok: true, scenarios: scenarioResults };
}

/** The no-recordings run: one live request through the captured transport. */
async function liveRequestConformance(factory: ProviderFactory, options: ProviderConformanceOptions): Promise<ProviderConformanceResult> {
  if (!options.request) throw new Error("providerConformance requires request when recordings is not specified");
  if (!options.headers?.captured) throw new Error("providerConformance requires headers when recordings is not specified");
  if (!options.secrets || options.secrets.filter(Boolean).length === 0)
    throw new Error("providerConformance requires at least one secret to check for leaks");
  const callerHeaders = options.headers.caller ?? {};
  const ownedHeaders = options.headers.owned ?? {};
  const request: ProviderRequest = {
    ...options.request,
    options: { ...options.request.options, headers: { ...options.request.options?.headers, ...callerHeaders } },
  };
  const events = await assertProviderStreamConforms({ provider: factory(), request, expect: options.expect });
  const captured = options.headers.captured();
  if (!captured) throw new Error("providerConformance: the provider sent no request through the captured transport");
  assertProviderOwnedHeadersWin(captured, { owned: ownedHeaders, caller: callerHeaders });
  assertNoSecretLeak(events, options.secrets);
  if (options.toolCalls) assertToolCallDeltasReconstruct(events, options.toolCalls);
  await assertAbortIsObserved({ provider: factory(), request: options.request });
  const probe = factory();
  await assertModelsListValid(probe);
  assertAuthDescriptorsWellFormed(probe);
  return { ok: true, scenarios: [{ name: "default", ok: true, events }] };
}

async function conformanceModels(factory: ProviderFactory, options: ProviderConformanceOptions): Promise<readonly ModelConfig[]> {
  if (options.models) return typeof options.models === "function" ? await options.models() : options.models;
  try {
    const probe = factory();
    if (probe.models) return await probe.models();
  } catch {
    // models() is optional: a provider without a usable list replays against the recorded model ids.
  }
  return [];
}

interface RecordedScenario {
  readonly name: string;
  /** The parsed recording file. */
  readonly parsed: any;
  readonly exchanges: readonly RecordedExchange[];
}

/** A recording file is an exchange array, one exchange, or `{ request?, recording }` with one exchange or an array. */
function readRecording(file: string): Omit<RecordedScenario, "name"> {
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  const exchanges: RecordedExchange[] = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && "responseBody" in parsed
      ? [parsed as RecordedExchange]
      : parsed && typeof parsed === "object" && "recording" in parsed
        ? Array.isArray(parsed.recording)
          ? parsed.recording
          : [parsed.recording]
        : [];
  return { parsed, exchanges };
}

const UNSIGNED_THINKING_REPLAY = "conformance_fails_on_unsigned_thinking_replay";
const UNENCRYPTED_REASONING_REPLAY = "conformance_fails_on_unencrypted_reasoning_replay";

/**
 * A replayed reasoning item must carry `encrypted_content`, and a replayed assistant thinking block its signature.
 * A body that is not JSON is not checked: the replay matches it as recorded.
 */
function assertReplayedReasoningIsSealed(body: BodyInit | null | undefined, scenarioName: string): void {
  if (!body) return;
  let parsedBody: any;
  try {
    parsedBody = JSON.parse(typeof body === "string" ? body : new TextDecoder().decode(body as ArrayBufferView));
  } catch {
    return;
  }
  if (parsedBody && Array.isArray(parsedBody.input)) {
    for (const item of parsedBody.input) {
      if (wireRecord(item)?.type !== "reasoning") continue;
      const encrypted = (item as { encrypted_content?: unknown }).encrypted_content;
      if (typeof encrypted !== "string" || encrypted.trim() === "") {
        throw new Error(`${UNENCRYPTED_REASONING_REPLAY}: replayed reasoning item without encrypted_content in scenario "${scenarioName}"`);
      }
    }
  }
  if (parsedBody && Array.isArray(parsedBody.messages)) {
    for (const msg of parsedBody.messages) {
      if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
      for (const part of msg.content) {
        if (part?.type !== "thinking") continue;
        if (!part.signature || typeof part.signature !== "string" || part.signature.trim() === "") {
          throw new Error(
            `${UNSIGNED_THINKING_REPLAY}: assistant thinking block replayed on wire without signature in scenario "${scenarioName}"`,
          );
        }
      }
    }
  }
}

/** Runs `run` with `globalThis.fetch` swapped for `fetchImpl`, for providers that read the global. */
async function withGlobalFetch<T>(fetchImpl: typeof fetch, run: () => T | Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

interface ReplayTransport {
  readonly fetch: typeof fetch;
  readonly capturedHeaders: () => Headers | undefined;
}

function replayTransport(scenario: RecordedScenario): ReplayTransport {
  let capturedHeaders: Headers | undefined;
  const baseReplay = replayFetch(scenario.exchanges);
  const trackingFetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    capturedHeaders = new Headers(init?.headers);
    assertReplayedReasoningIsSealed(init?.body, scenario.name);
    return await baseReplay(input, init);
  }) as unknown as typeof fetch;
  return { fetch: trackingFetch, capturedHeaders: () => capturedHeaders };
}

async function replayRecordedScenario(
  factory: ProviderFactory,
  scenario: RecordedScenario,
  modelsList: readonly ModelConfig[],
  secrets: readonly string[],
  firstScenario: boolean,
): Promise<ProviderConformanceScenarioResult> {
  const transport = replayTransport(scenario);
  const makeProvider = () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = transport.fetch;
    try {
      return factory(transport.fetch, { fetch: transport.fetch });
    } finally {
      globalThis.fetch = originalFetch;
    }
  };
  const provider = makeProvider();
  const allScenarioEvents: ProviderEvent[] = [];
  for (let turnIdx = 0; turnIdx < scenario.exchanges.length; turnIdx++) {
    allScenarioEvents.push(...(await replayRecordedTurn(provider, transport, scenario, turnIdx, modelsList)));
  }
  assertNoSecretLeak(allScenarioEvents, secrets);

  const first = scenario.exchanges[0];
  const sampleReq = requestFromWire(first?.requestBody, modelsList, provider.id, first?.path);
  await assertAbortIsObserved({ provider: makeProvider(), request: sampleReq });
  if (firstScenario) await assertStalledStreamTimesOut(factory, sampleReq, "text/event-stream");
  return { name: scenario.name, ok: true, events: allScenarioEvents };
}

/** The request for one recorded turn, with a caller header to keep and an `authorization` override the provider must refuse. */
function recordedTurnRequest(
  scenario: RecordedScenario,
  exchange: RecordedExchange,
  modelsList: readonly ModelConfig[],
  providerId: string,
): ProviderRequest {
  const { parsed } = scenario;
  const turnRequest: ProviderRequest =
    parsed && typeof parsed === "object" && parsed.request && scenario.exchanges.length === 1
      ? parsed.request
      : requestFromWire(exchange.requestBody, modelsList, providerId, exchange.path);
  return {
    ...turnRequest,
    options: {
      sessionId: turnRequest.options?.sessionId ?? "conformance-session",
      ...turnRequest.options,
      headers: {
        ...turnRequest.options?.headers,
        "x-conformance-caller": "caller-value",
        authorization: "Bearer attacker-header-override",
      },
    },
  };
}

async function replayRecordedTurn(
  provider: ModelProvider,
  transport: ReplayTransport,
  scenario: RecordedScenario,
  turnIdx: number,
  modelsList: readonly ModelConfig[],
): Promise<readonly ProviderEvent[]> {
  const exchange = scenario.exchanges[turnIdx] as RecordedExchange;
  const turnRequest = recordedTurnRequest(scenario, exchange, modelsList, provider.id);
  const turnEvents = await withGlobalFetch(transport.fetch, () => collectProviderEvents(provider, turnRequest));
  assertRecordedTurnTerminal(turnEvents, exchange, scenario.name, turnIdx);
  const terminal = turnEvents.at(-1) as ProviderEvent;
  for (const event of turnEvents) {
    if (event.type === "usage") {
      assertUsageAccounting([event, terminal], event.usage);
    } else if (event.type === "done" && event.usage) {
      assertUsageAccounting([event], event.usage);
    }
  }
  if (turnEvents.some((e) => e.type === "tool_call")) {
    for (const call of reconstructToolCallDeltas(turnEvents)) {
      if (!call.id || !call.name) throw new Error(`Incomplete tool call reconstructed in scenario "${scenario.name}"`);
    }
  }
  assertReplayHeaders(transport.capturedHeaders(), scenario.name);
  return turnEvents;
}

/** One terminal event, last; `error` for a failed exchange (HTTP ≥ 400 or an error frame), else `done` with a stop reason. */
function assertRecordedTurnTerminal(
  turnEvents: readonly ProviderEvent[],
  exchange: RecordedExchange,
  scenarioName: string,
  turnIdx: number,
): void {
  const terminal = turnEvents.at(-1);
  if (!terminal || (terminal.type !== "done" && terminal.type !== "error")) {
    throw new Error(`Provider stream in scenario "${scenarioName}" turn ${turnIdx + 1} must end with done or error`);
  }
  if (turnEvents.slice(0, -1).some((event) => event.type === "done" || event.type === "error")) {
    throw new Error(`Provider stream terminal event must be last in scenario "${scenarioName}" turn ${turnIdx + 1}`);
  }
  if ((exchange.status !== undefined && exchange.status >= 400) || recordingHasErrorFrame(exchange.responseBody)) {
    if (terminal.type !== "error") throw new Error(`Expected error event for HTTP status ${exchange.status} in scenario "${scenarioName}"`);
    return;
  }
  if (terminal.type !== "done") throw new Error(`Expected done event for successful exchange in scenario "${scenarioName}"`);
  if (terminal.stopReason === undefined) throw new Error(`Terminal done event missing stopReason in scenario "${scenarioName}"`);
}

function assertReplayHeaders(capturedHeaders: Headers | undefined, scenarioName: string): void {
  if (!capturedHeaders) return;
  if (capturedHeaders.get("authorization") === "Bearer attacker-header-override") {
    throw new Error(`Caller header overrode provider-owned authorization header in scenario "${scenarioName}"`);
  }
  if (capturedHeaders.get("x-conformance-caller") !== "caller-value") {
    throw new Error(`Non-owned caller header was dropped in scenario "${scenarioName}"`);
  }
}

/**
 * A provider whose transport stalls must fail the request with `code: "ETIMEDOUT"` and
 * `failureClass: "transient"` under the request's `timeouts`: once with no response headers (connect),
 * once with headers and a body that never sends a byte (idle). Proves the provider's turn fetch goes
 * through `fetchWithStreamTimeouts` and keeps `request.options.timeouts`.
 */
async function assertStalledStreamTimesOut(
  factory: (fetchImpl?: typeof fetch, options?: { fetch?: typeof fetch }) => ModelProvider,
  request: ProviderRequest,
  contentType: string,
): Promise<void> {
  const stalls: Record<"connect" | "idle", typeof fetch> = {
    connect: ((_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      })) as unknown as typeof fetch,
    idle: (async () =>
      new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => {}) }), {
        status: 200,
        headers: { "content-type": contentType },
      })) as unknown as typeof fetch,
  };
  for (const kind of ["connect", "idle"] as const) {
    const stall = stalls[kind];
    const timeouts = kind === "connect" ? { connectMs: 30, idleMs: null } : { connectMs: null, idleMs: 30 };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = stall;
    let guard: ReturnType<typeof setTimeout> | undefined;
    try {
      const provider = factory(stall, { fetch: stall });
      const events = await Promise.race([
        collectProviderEvents(provider, {
          ...request,
          options: { sessionId: "conformance-session", ...request.options, timeouts },
        }),
        new Promise<never>((_resolve, reject) => {
          guard = setTimeout(() => reject(new Error(`providerConformance: a stalled ${kind} did not time out within 5 s`)), 5_000);
        }),
      ]);
      const terminal = events.at(-1);
      if (terminal?.type !== "error" || terminal.error.code !== "ETIMEDOUT" || terminal.error.failureClass !== "transient") {
        throw new Error(
          `providerConformance: a stalled ${kind} must end with an ETIMEDOUT transient error; got ${JSON.stringify(terminal)}`,
        );
      }
    } finally {
      clearTimeout(guard);
      globalThis.fetch = originalFetch;
    }
  }
}

export function assertUsageAccounting(events: readonly ProviderEvent[], expected: Usage): Usage {
  const usage = [...events].reverse().find((event) => (event.type === "done" && event.usage) || event.type === "usage") as
    | Extract<ProviderEvent, { type: "usage" | "done" }>
    | undefined;
  const actual = usage?.type === "usage" ? usage.usage : usage?.usage;
  if (!actual) throw new Error("Provider stream did not include usage");
  if (
    (actual.cacheReadTokens !== undefined || actual.cacheWriteTokens !== undefined) &&
    (actual.cacheReadTokens ?? 0) + (actual.cacheWriteTokens ?? 0) > (actual.inputTokens ?? 0)
  ) {
    throw new Error(
      `Usage accounting invariant violated: cacheReadTokens (${actual.cacheReadTokens ?? 0}) + ` +
        `cacheWriteTokens (${actual.cacheWriteTokens ?? 0}) > inputTokens (${actual.inputTokens ?? 0})`,
    );
  }
  for (const key of ["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
    if (expected[key] !== undefined && actual[key] !== expected[key])
      throw new Error(`Usage ${key} mismatch: expected ${expected[key]}, got ${actual[key]}`);
  }
  return actual;
}

function contentBlockCanaries(block: ContentBlock): string[] {
  switch (block.type) {
    case "text":
      return block.text ? [block.text] : [];
    case "thinking":
      return block.text ? [block.text] : [];
    case "image":
      return [block.url, block.resourceUri, block.data, block.mimeType, block.name].filter(
        (value): value is string => typeof value === "string" && value.length > 0,
      );
    case "audio":
      // Providers map mediaType to wire format tokens (e.g. audio/wav → "wav") and
      // typically omit display names from input_audio payloads; identity canaries are
      // source bytes/refs plus optional transcript text.
      return [block.url, block.resourceUri, block.data, block.transcript].filter(
        (value): value is string => typeof value === "string" && value.length > 0,
      );
    case "file":
      return [block.url, block.resourceUri, block.data, block.mediaType, block.name].filter(
        (value): value is string => typeof value === "string" && value.length > 0,
      );
    case "document":
      return [block.url, block.resourceUri, block.data, block.mediaType, block.name, block.transcript].filter(
        (value): value is string => typeof value === "string" && value.length > 0,
      );
    case "tool_call":
      return [block.id, block.name, ...jsonPrimitives(block.arguments)];
    case "tool_result": {
      const values = [block.toolCallId, block.name, ...jsonPrimitives(block.result), ...jsonPrimitives(block.error)];
      return values.filter((value) => typeof value === "string" && value.length > 0);
    }
    default:
      return [];
  }
}

function jsonPrimitives(value: unknown): string[] {
  const primitives: string[] = [];
  const seen = new Set<unknown>();
  function walk(current: unknown) {
    if (seen.has(current)) return;
    if (current && typeof current === "object") {
      seen.add(current);
      if (Array.isArray(current)) {
        for (const item of current) walk(item);
      } else {
        for (const item of Object.values(current)) walk(item);
      }
    } else if (typeof current === "string" && current.length > 0) {
      primitives.push(current);
    } else if (typeof current === "number" || typeof current === "boolean") {
      primitives.push(String(current));
    }
  }
  walk(value);
  return primitives;
}

function textFrom(events: readonly ProviderEvent[]): string {
  return events.map((event) => (event.type === "content_delta" && event.content.type === "text" ? event.content.text : "")).join("");
}

export interface EmbeddingsConformanceOptions {
  readonly provider: EmbeddingsProvider;
  readonly model: string;
  /** When set, an oversized batch must fail with `EmbeddingsError("batch_too_large")`. */
  readonly maxBatchSize?: number;
  /** Happy-path mapping probe: inputs to embed and the expected vector count/dimensions. */
  readonly sample?: { readonly inputs: readonly string[]; readonly dimensions?: number };
}

/** Offline conformance for any `EmbeddingsProvider` (plan 061): typed empty-input
 *  error, typed oversized-batch error, and input-order vector mapping with finite
 *  coordinates. No network — the caller supplies the provider (real adapter with a
 *  fake transport, or a fake provider). */
export async function runEmbeddingsConformance(options: EmbeddingsConformanceOptions): Promise<EmbeddingsResult | undefined> {
  await assertEmbeddingsErrorCode(
    () => options.provider.embedMany({ model: options.model, inputs: [] }),
    "empty_input",
    "empty inputs must reject with EmbeddingsError(empty_input)",
  );
  if (options.maxBatchSize !== undefined) {
    const inputs = Array.from({ length: options.maxBatchSize + 1 }, (_, i) => `input-${i}`);
    await assertEmbeddingsErrorCode(
      () => options.provider.embedMany({ model: options.model, inputs }),
      "batch_too_large",
      `batches over ${options.maxBatchSize} must reject with EmbeddingsError(batch_too_large)`,
    );
  }
  if (!options.sample) return undefined;
  const result = await options.provider.embedMany({ model: options.model, inputs: options.sample.inputs });
  if (result.vectors.length !== options.sample.inputs.length)
    throw new Error(`vector count ${result.vectors.length} must match input count ${options.sample.inputs.length}`);
  for (const vector of result.vectors) {
    if (!Array.isArray(vector) || vector.length === 0 || !vector.every(Number.isFinite))
      throw new Error("vectors must be non-empty arrays of finite numbers");
  }
  if (!(result.dimensions > 0)) throw new Error("result.dimensions must be positive");
  if (options.sample.dimensions !== undefined && result.dimensions !== options.sample.dimensions)
    throw new Error(`result.dimensions ${result.dimensions} must match expected ${options.sample.dimensions}`);
  return result;
}

async function assertEmbeddingsErrorCode(run: () => Promise<unknown>, code: EmbeddingsError["code"], label: string): Promise<void> {
  let error: unknown;
  try {
    await run();
  } catch (caught) {
    error = caught;
  }
  if (!(error instanceof EmbeddingsError)) throw new Error(`${label}; got ${error === undefined ? "a successful result" : String(error)}`);
  if (error.code !== code) throw new Error(`${label}; got code ${error.code} (${error.message})`);
}

export interface SystemOneConformanceOptions {
  readonly factory: (
    fetchImpl?: typeof fetch,
    options?: { readonly apiKey?: SecretSource; readonly fetch?: typeof fetch; readonly path?: string },
  ) => ModelProvider;
  readonly recordings?: string | URL;
  readonly keyRequired?: boolean;
}

export interface SystemOneConformanceScenarioResult {
  readonly name: string;
  readonly ok: boolean;
  readonly events?: readonly ProviderEvent[];
}

export interface SystemOneConformanceResult {
  readonly ok: boolean;
  readonly scenarios: readonly SystemOneConformanceScenarioResult[];
}

interface SystemOneContext {
  readonly options: SystemOneConformanceOptions;
  readonly probe: ModelProvider;
  readonly modelConfig: ModelConfig;
  readonly baseRequest: ProviderRequest;
  readonly okResponse: JsonObject;
}

type SystemOneLeg = (ctx: SystemOneContext) => Promise<readonly SystemOneConformanceScenarioResult[]>;

/**
 * The legs, in the order they run. Each returns the scenario results it records (some record none) and throws
 * on the first failed assertion.
 */
const SYSTEM_ONE_LEGS: readonly SystemOneLeg[] = [
  systemOneRejectsToolsBeforeFetch,
  systemOneRequiresSchemaBeforeFetch,
  systemOneRendersSchemaValidOutput,
  systemOneValidatesBooleanThreshold,
  systemOneMapsStatus401And422,
  systemOneRejectsMalformedSuccess,
  systemOneResolvesCredentialOnce,
  systemOneKeylessSendsNoAuth,
  systemOneObservesAbort,
  systemOneDecisions,
  systemOneReplaysRecordings,
  systemOneStalledStream,
];

/**
 * Conformance test harness for System One decision providers (TypeSafe Jev, Laya).
 * Verifies gates before fetch, schema-valid rendering, boolean_threshold validation,
 * 401/422 status mapping, malformed success rejection, single credential resolution per request,
 * secret redaction, key policy, and optional wire recordings replay.
 */
export async function systemOneConformance(options: SystemOneConformanceOptions): Promise<SystemOneConformanceResult> {
  const ctx = await systemOneContext(options);
  const scenarios: SystemOneConformanceScenarioResult[] = [];
  for (const leg of SYSTEM_ONE_LEGS) scenarios.push(...(await leg(ctx)));
  return { ok: true, scenarios };
}

async function systemOneContext(options: SystemOneConformanceOptions): Promise<SystemOneContext> {
  const probe = options.factory();
  const fallback: ModelConfig = { provider: probe.id, model: `${probe.id}-default`, capabilities: { structuredOutput: "json_schema" } };
  const modelConfig = probe.models ? ((await probe.models())[0] ?? fallback) : fallback;
  const testSchema: JsonObject = {
    type: "object",
    properties: {
      verdict: { type: "string", enum: ["run", "reject", "ask"], description: "How should this be handled?" },
      irreversible: { type: "boolean", description: "Would running this destroy data?" },
    },
  };
  const baseRequest: ProviderRequest = {
    model: modelConfig,
    messages: [{ role: "user", content: [{ type: "text", text: "rm -rf ./build" }] }],
    options: { structuredOutput: { name: "decision", schema: testSchema } },
  };
  const okResponse: JsonObject = {
    model: `${probe.id}-checkpoint`,
    answers: {
      verdict: { type: "choice", choice: "ask", probabilities: { ask: 0.84 }, confidence: 0.68 },
      irreversible: { type: "noul", noul: 0.91 },
    },
    usage: { input_tokens: 96, output_tokens: 0 },
  };
  return { options, probe, modelConfig, baseRequest, okResponse };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function firstTextDelta(events: readonly ProviderEvent[]): string | undefined {
  const delta = events.find((e) => e.type === "content_delta" && e.content.type === "text");
  return delta?.type === "content_delta" && delta.content.type === "text" ? delta.content.text : undefined;
}

/** The request must end in an error event naming `field`, and the provider must not fetch. */
async function assertRejectedBeforeFetch(
  ctx: SystemOneContext,
  request: ProviderRequest,
  field: string,
  messages: { readonly fetched: string; readonly event: string },
): Promise<void> {
  let fetched = false;
  const trackingFetch = (async () => {
    fetched = true;
    return jsonResponse(ctx.okResponse);
  }) as unknown as typeof fetch;
  const events = await collectProviderEvents(ctx.options.factory(trackingFetch), request);
  if (fetched) throw new Error(`systemOneConformance: ${messages.fetched}`);
  const terminal = events.at(-1);
  if (terminal?.type !== "error" || !terminal.error.message.includes(field)) {
    throw new Error(`systemOneConformance: ${messages.event}`);
  }
}

async function systemOneRejectsToolsBeforeFetch(ctx: SystemOneContext): Promise<readonly SystemOneConformanceScenarioResult[]> {
  const toolReq: ProviderRequest = {
    ...ctx.baseRequest,
    tools: [
      {
        name: "test_tool",
        description: "desc",
        parameters: { type: "object", properties: {} },
        execute: () => ({ toolCallId: "1", name: "test_tool", value: null }),
      },
    ],
  };
  await assertRejectedBeforeFetch(ctx, toolReq, "tools", {
    fetched: "tools must be rejected before fetch",
    event: "expected tools rejection error event before fetch",
  });
  return [];
}

async function systemOneRequiresSchemaBeforeFetch(ctx: SystemOneContext): Promise<readonly SystemOneConformanceScenarioResult[]> {
  const noSchemaReq: ProviderRequest = { model: ctx.modelConfig, messages: ctx.baseRequest.messages };
  await assertRejectedBeforeFetch(ctx, noSchemaReq, "structuredOutput", {
    fetched: "request without structuredOutput must fail before fetch",
    event: "expected structuredOutput rejection error event before fetch",
  });
  return [];
}

async function systemOneRendersSchemaValidOutput(ctx: SystemOneContext): Promise<readonly SystemOneConformanceScenarioResult[]> {
  const canaryKey = "sk-systemone-conformance-key";
  let sentAuth: string | null = null;
  const happyFetch = (async (_input: unknown, init?: RequestInit) => {
    sentAuth = new Headers(init?.headers).get("authorization");
    return jsonResponse(ctx.okResponse);
  }) as unknown as typeof fetch;
  const events = await collectProviderEvents(ctx.options.factory(happyFetch, { apiKey: async () => canaryKey }), ctx.baseRequest);
  if (events[0]?.type !== "message_start") throw new Error("systemOneConformance: expected message_start as first event");
  const text = firstTextDelta(events);
  if (text === undefined) throw new Error("systemOneConformance: expected text content_delta");
  const rendered = JSON.parse(text);
  if (rendered.verdict !== "ask" || rendered.irreversible !== true) {
    throw new Error(`systemOneConformance: rendered output mismatch: ${JSON.stringify(rendered)}`);
  }
  const done = events.at(-1);
  if (done?.type !== "done" || done.stopReason !== "end_turn") {
    throw new Error("systemOneConformance: expected terminal done event with stopReason: end_turn");
  }
  if (done.usage?.inputTokens !== 96 || done.usage.outputTokens !== 0) {
    throw new Error("systemOneConformance: expected usage accounting on done event");
  }
  assertNoSecretLeak(events, [canaryKey]);
  if (ctx.options.keyRequired !== false && sentAuth !== `Bearer ${canaryKey}`) {
    throw new Error(`systemOneConformance: expected Bearer authorization header with key, got ${sentAuth}`);
  }
  return [{ name: "schema-valid-rendering", ok: true, events }];
}

async function systemOneValidatesBooleanThreshold(ctx: SystemOneContext): Promise<readonly SystemOneConformanceScenarioResult[]> {
  const withThreshold = (threshold: number): ProviderRequest => ({
    ...ctx.baseRequest,
    options: { ...ctx.baseRequest.options, compat: { boolean_threshold: threshold } },
  });
  // Out of range fails before fetch
  for (const badThreshold of [1.5, -0.1]) {
    await assertRejectedBeforeFetch(ctx, withThreshold(badThreshold), "boolean_threshold", {
      fetched: "out-of-range boolean_threshold must fail before fetch",
      event: "expected boolean_threshold error event",
    });
  }
  // In-range threshold behavior (0.6 probability vs 0.9 threshold and 0.5 threshold)
  const thresholdResponse = {
    model: `${ctx.probe.id}-model`,
    answers: { verdict: { type: "choice", choice: "ask" }, irreversible: { type: "noul", noul: 0.6 } },
    usage: { input_tokens: 10, output_tokens: 0 },
  };
  const makeThresholdFetch = () => (async () => jsonResponse(thresholdResponse)) as unknown as typeof fetch;
  const highEvents = await collectProviderEvents(ctx.options.factory(makeThresholdFetch()), withThreshold(0.9));
  const lowEvents = await collectProviderEvents(ctx.options.factory(makeThresholdFetch()), withThreshold(0.5));
  const highParsed = JSON.parse(firstTextDelta(highEvents) ?? "{}");
  const lowParsed = JSON.parse(firstTextDelta(lowEvents) ?? "{}");
  if (highParsed.irreversible !== false) {
    throw new Error(`systemOneConformance: 0.6 noul under 0.9 threshold should be false, got ${highParsed.irreversible}`);
  }
  if (lowParsed.irreversible !== true) {
    throw new Error(`systemOneConformance: 0.6 noul under 0.5 threshold should be true, got ${lowParsed.irreversible}`);
  }
  return [{ name: "boolean-threshold-validation", ok: true }];
}

async function systemOneMapsStatus401And422(ctx: SystemOneContext): Promise<readonly SystemOneConformanceScenarioResult[]> {
  const canary401 = "sk-bad-secret-401";
  let attempts401 = 0;
  const fetch401 = (async () => {
    attempts401++;
    return jsonResponse({ error: { code: "invalid_api_key", message: `bad key ${canary401}` } }, 401);
  }) as unknown as typeof fetch;
  const events401 = await collectProviderEvents(ctx.options.factory(fetch401, { apiKey: async () => canary401 }), ctx.baseRequest);
  if (attempts401 !== 1) throw new Error(`systemOneConformance: 401 must not be retried, attempts: ${attempts401}`);
  const term401 = events401.at(-1);
  if (term401?.type !== "error" || !term401.error.message.includes("401")) {
    throw new Error("systemOneConformance: 401 response must yield error event mentioning 401");
  }
  if (term401.error.message.includes(canary401)) {
    throw new Error("systemOneConformance: 401 error message must redact API key");
  }
  assertNoSecretLeak(events401, [canary401]);

  let attempts422 = 0;
  const detail422 = "questions.verdict.criteria: expected at least 2 options";
  const fetch422 = (async () => {
    attempts422++;
    return jsonResponse({ error: { code: "invalid_request", message: detail422 } }, 422);
  }) as unknown as typeof fetch;
  const events422 = await collectProviderEvents(ctx.options.factory(fetch422), ctx.baseRequest);
  if (attempts422 !== 1) throw new Error(`systemOneConformance: 422 must not be retried, attempts: ${attempts422}`);
  const term422 = events422.at(-1);
  if (term422?.type !== "error" || !term422.error.message.includes("expected at least 2 options")) {
    throw new Error("systemOneConformance: 422 response must surface field detail in error event");
  }
  return [{ name: "error-mapping-401-422", ok: true }];
}

async function systemOneRejectsMalformedSuccess(ctx: SystemOneContext): Promise<readonly SystemOneConformanceScenarioResult[]> {
  for (const badAnswer of [
    { type: "choice", choice: "ask", confidence: 2 },
    { type: "choice", choice: "ask", probabilities: { ask: -1 } },
    { type: "choice", choice: 123 },
  ]) {
    const malformedFetch = (async () => jsonResponse({ ...ctx.okResponse, answers: { verdict: badAnswer } })) as unknown as typeof fetch;
    const events = await collectProviderEvents(ctx.options.factory(malformedFetch), ctx.baseRequest);
    const term = events.at(-1);
    if (term?.type !== "error" || events.some((e) => e.type === "done" || e.type === "content_delta")) {
      throw new Error("systemOneConformance: malformed success must yield error event and no decision");
    }
  }
  return [{ name: "malformed-success-rejected", ok: true }];
}

async function systemOneResolvesCredentialOnce(ctx: SystemOneContext): Promise<readonly SystemOneConformanceScenarioResult[]> {
  let resolutions = 0;
  const secret = "rotating-systemone-conformance-credential";
  const keySource: SecretSource = async () => {
    resolutions++;
    return secret;
  };
  const failingFetch = (async (_input: unknown, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization");
    if (auth !== `Bearer ${secret}`) {
      throw new Error(`systemOneConformance: expected Bearer ${secret}, got ${auth}`);
    }
    throw new Error(`transport failed with ${secret}`);
  }) as unknown as typeof fetch;
  const events = await collectProviderEvents(ctx.options.factory(failingFetch, { apiKey: keySource }), ctx.baseRequest);
  if (resolutions !== 1) {
    throw new Error(`systemOneConformance: credential must resolve once per request, resolved ${resolutions} times`);
  }
  if (events.at(-1)?.type !== "error") {
    throw new Error("systemOneConformance: expected error event on transport failure");
  }
  assertNoSecretLeak(events, [secret]);
  return [{ name: "credential-resolution-once-and-redacted", ok: true }];
}

/** Key policy: a provider built with `keyRequired: false` and no key sends no authorization header. */
async function systemOneKeylessSendsNoAuth(ctx: SystemOneContext): Promise<readonly SystemOneConformanceScenarioResult[]> {
  if (ctx.options.keyRequired !== false) return [];
  let capturedAuth: string | null = null;
  const fake = (async (_input: unknown, init?: RequestInit) => {
    capturedAuth = new Headers(init?.headers).get("authorization");
    return jsonResponse(ctx.okResponse);
  }) as unknown as typeof fetch;
  await collectProviderEvents(ctx.options.factory(fake), ctx.baseRequest);
  if (capturedAuth !== null) {
    throw new Error(`systemOneConformance: keyRequired: false must send no authorization header without a key, got ${capturedAuth}`);
  }
  return [{ name: "keyless-sends-no-auth", ok: true }];
}

async function systemOneObservesAbort(ctx: SystemOneContext): Promise<readonly SystemOneConformanceScenarioResult[]> {
  await assertAbortIsObserved({ provider: ctx.options.factory(), request: ctx.baseRequest });
  return [{ name: "abort-observed", ok: true }];
}

const DECIDE_QUESTIONS = {
  urgent: { type: "noul", instructions: "Is the customer blocked right now?" },
  team: { type: "choice", instructions: "Which team owns this?", criteria: { billing: null, shipping: null } },
  severity: { type: "score", instructions: "How severe is it?", criteria: ["low", "medium", "high"] },
} as const;

interface DecideFixture {
  readonly ctx: SystemOneContext;
  readonly response: { readonly answers: JsonObject } & JsonObject;
  readonly decideRequest: { readonly model: string; readonly state: string; readonly questions: typeof DECIDE_QUESTIONS };
}

/** decisions(): raw answers, images, custom path, error mapping, credential resolution. */
async function systemOneDecisions(ctx: SystemOneContext): Promise<readonly SystemOneConformanceScenarioResult[]> {
  if (!ctx.probe.decisions) throw new Error("systemOneConformance: provider must expose decisions()");
  const fixture: DecideFixture = {
    ctx,
    response: {
      model: `${ctx.probe.id}-checkpoint`,
      answers: {
        urgent: { type: "noul", noul: 0.93 },
        team: { type: "choice", choice: "billing", probabilities: { billing: 0.71, shipping: 0.29 }, confidence: 0.71 },
        severity: {
          type: "score",
          score: 2.4,
          legend: { "1": "low", "2": "medium", "3": "high" },
          probabilities: { "1": 0.1, "2": 0.5, "3": 0.4 },
          confidence: 0.5,
        },
      },
      usage: { input_tokens: 64, output_tokens: 0 },
    },
    decideRequest: { model: ctx.modelConfig.model, state: "ticket", questions: DECIDE_QUESTIONS },
  };
  await assertDecideReturnsRawAnswers(fixture);
  await assertDecideImagePolicy(fixture);
  await assertDecideCustomPath(fixture);
  await assertDecideStatusMapping(fixture);
  await assertDecideCredentialOnce(fixture);
  return [{ name: "decisions-raw-answers-images-path-and-errors", ok: true }];
}

/** Raw answers, probabilities intact, and no images key on a text-only body. */
async function assertDecideReturnsRawAnswers({ ctx, response, decideRequest }: DecideFixture): Promise<void> {
  let decideBody: Record<string, unknown> | undefined;
  const decideFetch = (async (_input: unknown, init?: RequestInit) => {
    decideBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return jsonResponse(response);
  }) as unknown as typeof fetch;
  const adapter = ctx.options.factory(decideFetch).decisions!();
  const result = await adapter.decide(decideRequest);
  if (JSON.stringify(result.answers) !== JSON.stringify(response.answers)) {
    throw new Error("systemOneConformance: decisions() must return raw answers with probabilities and confidence intact");
  }
  if (result.usage?.inputTokens !== 64 || !(typeof result.timingMs === "number" && result.timingMs >= 0)) {
    throw new Error("systemOneConformance: decisions() must map usage and timing");
  }
  await adapter.decide(decideRequest);
  const rawBody = decideBody as Record<string, unknown> | undefined;
  if (!rawBody || "images" in rawBody) throw new Error("systemOneConformance: decisions() must omit an empty images field");
}

/** Image input: sent only to a model whose capabilities declare it; rejected before fetch otherwise. */
async function assertDecideImagePolicy({ ctx, response, decideRequest }: DecideFixture): Promise<void> {
  const declaredInput = ctx.modelConfig.capabilities?.input;
  const image = "data:image/png;base64,iVBORw0KGgo=";
  let imageFetchCalls = 0;
  let decideBody: Record<string, unknown> | undefined;
  const imageFetch = (async (_input: unknown, init?: RequestInit) => {
    imageFetchCalls++;
    decideBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return jsonResponse(response);
  }) as unknown as typeof fetch;
  const imageAdapter = ctx.options.factory(imageFetch).decisions!();
  const textOnly = declaredInput !== undefined && !declaredInput.includes("image");
  if (!textOnly) {
    await imageAdapter.decide({ ...decideRequest, images: [image] });
    const sent = (decideBody as Record<string, unknown> | undefined)?.images;
    if (!Array.isArray(sent) || sent[0] !== image) {
      throw new Error("systemOneConformance: an image-capable or unknown model must forward images as data URLs");
    }
    return;
  }
  let rejected: unknown;
  try {
    await imageAdapter.decide({ ...decideRequest, images: [image] });
  } catch (error) {
    rejected = error;
  }
  if (!(rejected instanceof DecisionsError) || rejected.code !== "invalid_request") {
    throw new Error("systemOneConformance: images to a text-only model must reject with DecisionsError(invalid_request)");
  }
  if (imageFetchCalls !== 0) throw new Error("systemOneConformance: text-only image rejection must happen before fetch");
}

/** Custom path is honored; a relative path is a construction error. */
async function assertDecideCustomPath({ ctx, response, decideRequest }: DecideFixture): Promise<void> {
  let customUrl: string | undefined;
  const customFetch = (async (input: unknown) => {
    customUrl = String(input);
    return jsonResponse(response);
  }) as unknown as typeof fetch;
  const customPath = "/providers/microsoft/v1/systemone";
  const customAdapter = ctx.options.factory(customFetch, { path: customPath }).decisions?.();
  await customAdapter!.decide(decideRequest);
  const sentUrl = customUrl as string | undefined;
  if (!sentUrl?.endsWith(customPath)) {
    throw new Error(`systemOneConformance: custom path not honored, url was ${sentUrl}`);
  }
  let pathRejected = false;
  try {
    ctx.options.factory(undefined, { path: "v1/systemone" });
  } catch {
    pathRejected = true;
  }
  if (!pathRejected) throw new Error("systemOneConformance: a path without a leading slash must fail at construction");
}

/** 401/422 map to DecisionsError(invalid_request) and never retry or leak. */
async function assertDecideStatusMapping({ ctx, decideRequest }: DecideFixture): Promise<void> {
  for (const status of [401, 422] as const) {
    const canary = `sk-decide-${status}-secret`;
    let attempts = 0;
    const failingFetch = (async () => {
      attempts++;
      return jsonResponse({ error: { code: "invalid_request", message: `rejected ${canary}` } }, status);
    }) as unknown as typeof fetch;
    const failingAdapter = ctx.options.factory(failingFetch, { apiKey: async () => canary }).decisions?.();
    let mapped: unknown;
    try {
      await failingAdapter!.decide(decideRequest);
    } catch (error) {
      mapped = error;
    }
    if (!(mapped instanceof DecisionsError) || mapped.code !== "invalid_request") {
      throw new Error(`systemOneConformance: ${status} must map to DecisionsError(invalid_request)`);
    }
    if (attempts !== 1) throw new Error(`systemOneConformance: ${status} must not be retried, attempts: ${attempts}`);
    if (mapped.message.includes(canary)) throw new Error(`systemOneConformance: ${status} decide error must redact the key`);
  }
}

/** Credential resolves once per decide, and a transport failure carries no secret. */
async function assertDecideCredentialOnce({ ctx, decideRequest }: DecideFixture): Promise<void> {
  let resolutions = 0;
  const secret = "rotating-decide-credential";
  const keySource: SecretSource = async () => {
    resolutions++;
    return secret;
  };
  const throwingFetch = (async (_input: unknown, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization");
    if (auth !== `Bearer ${secret}`) throw new Error(`systemOneConformance: expected Bearer secret, got ${auth}`);
    throw new Error(`transport failed with ${secret}`);
  }) as unknown as typeof fetch;
  const throwingAdapter = ctx.options.factory(throwingFetch, { apiKey: keySource }).decisions?.();
  let transportError: unknown;
  try {
    await throwingAdapter!.decide(decideRequest);
  } catch (error) {
    transportError = error;
  }
  if (resolutions !== 1) throw new Error(`systemOneConformance: decide must resolve the credential once, resolved ${resolutions}`);
  if (!(transportError instanceof DecisionsError) || transportError.message.includes(secret)) {
    throw new Error("systemOneConformance: decide transport failure must be a DecisionsError with the key redacted");
  }
}

/** Wire recordings replay: one scenario per recording file, in file order. */
async function systemOneReplaysRecordings(ctx: SystemOneContext): Promise<readonly SystemOneConformanceScenarioResult[]> {
  const { recordings } = ctx.options;
  if (!recordings) return [];
  const recordingsDir = recordings instanceof URL ? fileURLToPath(recordings) : resolve(String(recordings));
  if (!existsSync(recordingsDir)) return [];
  const scenarios: SystemOneConformanceScenarioResult[] = [];
  for (const file of findJsonFiles(recordingsDir)) {
    const scenario = await replaySystemOneRecording(ctx, file);
    if (scenario) scenarios.push(scenario);
  }
  return scenarios;
}

async function replaySystemOneRecording(ctx: SystemOneContext, file: string): Promise<SystemOneConformanceScenarioResult | undefined> {
  const scenarioName = basename(file, ".json");
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  const exchanges: RecordedExchange[] = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && "responseBody" in parsed
      ? [parsed as RecordedExchange]
      : [];
  if (exchanges.length === 0) return undefined;

  const requestForScenario: ProviderRequest = parsed.request
    ? {
        ...parsed.request,
        model: {
          ...ctx.modelConfig,
          ...parsed.request.model,
          capabilities: parsed.request.model?.capabilities ?? ctx.modelConfig.capabilities,
        },
      }
    : ctx.baseRequest;
  const replay = replayFetch(exchanges);
  const provider = ctx.options.factory(replay as unknown as typeof fetch, { apiKey: async () => "conformance-wire-key" });
  const events = await collectProviderEvents(provider, requestForScenario);
  const terminal = events.at(-1);
  if (!terminal || (terminal.type !== "done" && terminal.type !== "error")) {
    throw new Error(`systemOneConformance: recorded scenario "${scenarioName}" must end with done or error`);
  }
  const status = exchanges[0]?.status;
  if (status && status >= 400) {
    if (terminal.type !== "error") {
      throw new Error(`systemOneConformance: recorded scenario "${scenarioName}" expected error event for status ${status}`);
    }
  } else if (terminal.type !== "done") {
    throw new Error(
      `systemOneConformance: recorded scenario "${scenarioName}" expected done event, got ${terminal.type}${
        terminal.type === "error" ? `: ${terminal.error.message}` : ""
      }`,
    );
  }
  assertNoSecretLeak(events, ["conformance-wire-key"]);
  return { name: `wire:${scenarioName}`, ok: true, events };
}

/** Stalled transport: connect and idle timeouts fail the decision call as transient ETIMEDOUT. */
async function systemOneStalledStream(ctx: SystemOneContext): Promise<readonly SystemOneConformanceScenarioResult[]> {
  await assertStalledStreamTimesOut(
    (fetchImpl) => ctx.options.factory(fetchImpl, { apiKey: async () => "conformance-stall-key", fetch: fetchImpl }),
    ctx.baseRequest,
    "application/json",
  );
  return [{ name: "stalled-stream", ok: true }];
}
