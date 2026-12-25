import type { ContentBlock, JsonObject, Message, StructuredOutputOptions, Usage } from "@arnilo/prism";
import { BodyReadError, readBoundedBody } from "@arnilo/prism-hosts/kit";
import { invalid, RequestError, systemRefused, unsupported } from "./errors.js";
import { modelNamed, type ServedModel } from "./models.js";
import type { RunRequest } from "./request-run.js";

/** A validated Chat Completions request, in kernel terms. */
export interface ChatRequest extends RunRequest {
  readonly messages: readonly Message[];
  readonly stream: boolean;
  readonly includeUsage: boolean;
}

/** What the host accepts in a request, on every endpoint. */
export interface RequestPolicy {
  readonly models: ReadonlyMap<string, ServedModel>;
  readonly allowClientSystem: boolean;
  readonly allowSamplingParams: boolean;
  readonly maxMessages: number;
}

/** Fields that change nothing here: caller labels, and hints about how OpenAI itself serves a request. */
export const IGNORED_FIELDS = [
  "user",
  "metadata",
  "safety_identifier",
  "prompt_cache_key",
  "prompt_cache_retention",
  "service_tier",
] as const;

/** The top-level fields one endpoint takes. */
export interface FieldRules {
  readonly read: ReadonlySet<string>;
  readonly ignored: ReadonlySet<string>;
  /** Fields accepted only at the value that means "off", because clients send them by default. `[]` is an empty array. */
  readonly neutral: ReadonlyMap<string, unknown>;
}

/** How one endpoint spells the parts of a message. */
export interface MessageDialect {
  /** The request field that holds the messages. */
  readonly field: string;
  readonly userText: string;
  readonly assistantText: readonly string[];
  readonly image: string;
  imageUrl(part: Record<string, unknown>): unknown;
}

const CHAT_DIALECT: MessageDialect = {
  field: "messages",
  userText: "text",
  assistantText: ["text"],
  image: "image_url",
  imageUrl: (part) => (isRecord(part.image_url) ? part.image_url.url : undefined),
};

const CHAT_NEUTRAL: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  ["n", 1],
  ["logprobs", false],
  ["store", false],
  ["presence_penalty", 0],
  ["frequency_penalty", 0],
]);

const CHAT_READ = new Set([
  "model",
  "messages",
  "stream",
  "stream_options",
  "max_tokens",
  "max_completion_tokens",
  "temperature",
  "top_p",
  "response_format",
]);

const CHAT_FIELDS: FieldRules = { read: CHAT_READ, ignored: new Set(IGNORED_FIELDS), neutral: CHAT_NEUTRAL };

const IMAGE_DATA_URL = /^data:(image\/(?:png|jpeg|gif|webp));base64,/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const SCHEMA_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** The kernel's bound on a structured-output schema; past it the run would fail instead of the request. */
const MAX_SCHEMA_BYTES = 64 * 1024;
/** Put before a client's system text, which reaches the model as a user message. */
const CLIENT_SYSTEM_PREFACE = "Instructions from the API client:\n";

export async function readJsonBody(request: Request, maxBytes: number, signal: AbortSignal): Promise<Record<string, unknown>> {
  // A browser sends another type cross-site without a preflight, so only JSON is read.
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new RequestError(415, "unsupported_media_type", "Content-Type must be application/json");
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readBoundedBody(request, maxBytes, signal)));
  } catch (error) {
    if (error instanceof BodyReadError && error.reason === "too_large") {
      throw new RequestError(413, "request_too_large", "The request body is too large");
    }
    if (error instanceof BodyReadError && error.reason === "aborted") throw error;
    throw new RequestError(400, "invalid_json", "The request body must be JSON");
  }
  if (!isRecord(value)) throw new RequestError(400, "invalid_json", "The request body must be a JSON object");
  return value;
}

/** The fields that are set. A field the endpoint cannot honour is refused, never dropped silently. */
export function bodyFields(raw: Record<string, unknown>, rules: FieldRules): ReadonlyMap<string, unknown> {
  // `null` means "not set" in this API.
  const body = new Map(Object.entries(raw).filter(([, value]) => value !== null && value !== undefined));
  for (const [name, value] of body) {
    if (rules.read.has(name) || rules.ignored.has(name)) continue;
    if (rules.neutral.has(name) && isNeutral(value, rules.neutral.get(name))) continue;
    // An unknown name is the caller's text, so it goes to `param` only when it is short.
    throw unsupported("The parameter is not supported by this endpoint", name.slice(0, 64));
  }
  return body;
}

function isNeutral(value: unknown, off: unknown): boolean {
  return Array.isArray(off) ? Array.isArray(value) && value.length === 0 : value === off;
}

/** Validates a Chat Completions body. */
export function parseChatRequest(raw: Record<string, unknown>, policy: RequestPolicy): ChatRequest {
  const body = bodyFields(raw, CHAT_FIELDS);
  const id = body.get("model");
  if (typeof id !== "string") throw invalid("model must be a string", "model");
  const model = modelNamed(policy.models, id);
  const stream = booleanField(body, "stream");
  const maxOutputTokens = outputTokens(body, ["max_completion_tokens", "max_tokens"]);
  const sampling = samplingParams(body);
  const structuredOutput = responseFormat(body.get("response_format"));
  return {
    model,
    messages: parseMessages(body.get("messages"), model, policy, CHAT_DIALECT),
    stream,
    includeUsage: streamOptions(body.get("stream_options"), stream),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(policy.allowSamplingParams && sampling ? { sampling } : {}),
    ...(structuredOutput ? { structuredOutput } : {}),
  };
}

export function parseMessages(value: unknown, model: ServedModel, policy: RequestPolicy, dialect: MessageDialect): readonly Message[] {
  const { field } = dialect;
  if (!Array.isArray(value) || value.length === 0) throw invalid(`${field} must be a non-empty array`, field);
  if (value.length > policy.maxMessages) throw invalid(`${field} has too many entries`, field);
  if ((value.at(-1) as { role?: unknown } | null)?.role !== "user") throw invalid("The last message must be a user message", field);
  return value.flatMap((entry: unknown, index): readonly Message[] => {
    const param = `${field}[${index}]`;
    if (!isRecord(entry)) throw invalid("A message must be an object", param);
    switch (entry.role) {
      case "user":
        return [{ role: "user", content: userContent(entry.content, param, model, dialect) }];
      case "assistant": {
        if (entry.tool_calls != null || entry.function_call != null) {
          throw unsupported("Assistant tool calls are not accepted: the agent runs its own tools", `${param}.tool_calls`);
        }
        const text = textContent(entry.content ?? "", `${param}.content`, dialect.assistantText);
        // An empty answer (a run that ended in a tool) says nothing, and some providers refuse an empty message.
        return text === "" ? [] : [{ role: "assistant" as const, content: [{ type: "text", text }] }];
      }
      case "system":
      case "developer": {
        if (!policy.allowClientSystem) throw systemRefused(`${param}.role`);
        return [clientSystem(requiredText(textContent(entry.content, `${param}.content`, [dialect.userText]), `${param}.content`))];
      }
      case "tool":
      case "function":
        throw new RequestError(400, "unsupported_role", "Tool messages are not accepted: the agent runs its own tools", {
          param: `${param}.role`,
        });
      default:
        throw invalid("The message role is not known", `${param}.role`);
    }
  });
}

/** Never a kernel `system` message: that would reach the provider beside the agent's own instructions. */
export function clientSystem(text: string): Message {
  return { role: "user", content: [{ type: "text", text: `${CLIENT_SYSTEM_PREFACE}${text}` }] };
}

function userContent(value: unknown, param: string, model: ServedModel, dialect: MessageDialect): readonly ContentBlock[] {
  const at = `${param}.content`;
  if (!Array.isArray(value)) return [{ type: "text", text: requiredText(value, at) }];
  if (value.length === 0) throw invalid("content must not be empty", at);
  return value.map((part: unknown, index): ContentBlock => {
    const partAt = `${at}[${index}]`;
    if (isRecord(part) && part.type === dialect.userText) return { type: "text", text: requiredText(part.text, `${partAt}.text`) };
    if (isRecord(part) && part.type === dialect.image) return imageBlock(dialect.imageUrl(part), `${partAt}.image_url`, model);
    throw invalid(`Only ${dialect.userText} and ${dialect.image} content parts are accepted`, `${partAt}.type`);
  });
}

function imageBlock(url: unknown, param: string, model: ServedModel): ContentBlock {
  const mimeType = typeof url === "string" ? IMAGE_DATA_URL.exec(url)?.[1] : undefined;
  const data = mimeType ? (url as string).slice((url as string).indexOf(",") + 1) : "";
  // Never fetched: a remote URL would let the caller point the host at any address.
  if (!mimeType || !BASE64.test(data)) throw invalid("image_url must be a base64 data: URL of a PNG, JPEG, GIF or WebP image", param);
  if (!model.acceptsImages()) throw invalid("The model does not accept images", param);
  return { type: "image", mimeType, data };
}

/** A string, or parts of the given text types joined. */
function textContent(value: unknown, param: string, types: readonly string[]): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) throw invalid("content must be a string or an array of parts", param);
  return value
    .map((part: unknown, index) => {
      if (!isRecord(part) || !types.includes(part.type as string) || typeof part.text !== "string") {
        throw invalid("Only text parts are accepted here", `${param}[${index}]`);
      }
      return part.text;
    })
    .join("");
}

export function requiredText(value: unknown, param: string): string {
  if (typeof value !== "string" || value === "") throw invalid("text must be a non-empty string", param);
  return value;
}

export function booleanField(body: ReadonlyMap<string, unknown>, name: string): boolean {
  const value = body.get(name) ?? false;
  if (typeof value !== "boolean") throw invalid(`${name} must be a boolean`, name);
  return value;
}

function streamOptions(value: unknown, stream: boolean): boolean {
  if (value === undefined) return false;
  if (!stream || !isRecord(value)) throw invalid("stream_options needs stream: true", "stream_options");
  const include = value.include_usage ?? false;
  if (typeof include !== "boolean") throw invalid("include_usage must be a boolean", "stream_options.include_usage");
  return include;
}

/** The smallest of the token limits the request sets. */
export function outputTokens(body: ReadonlyMap<string, unknown>, names: readonly string[]): number | undefined {
  const values = names.flatMap((name) => {
    const value = body.get(name);
    if (value === undefined) return [];
    if (!Number.isSafeInteger(value) || (value as number) < 1) throw invalid(`${name} must be a positive integer`, name);
    return [value as number];
  });
  return values.length > 0 ? Math.min(...values) : undefined;
}

export function samplingParams(body: ReadonlyMap<string, unknown>): JsonObject | undefined {
  const params: Record<string, number> = {};
  for (const [name, max] of [
    ["temperature", 2],
    ["top_p", 1],
  ] as const) {
    const value = body.get(name);
    if (value === undefined) continue;
    if (typeof value !== "number" || !(value >= 0 && value <= max)) throw invalid(`${name} must be a number from 0 to ${max}`, name);
    params[name] = value;
  }
  return Object.keys(params).length > 0 ? params : undefined;
}

function responseFormat(value: unknown): StructuredOutputOptions | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw invalid("response_format must be an object", "response_format");
  if (value.type === "text") return undefined;
  if (value.type !== "json_schema") {
    throw unsupported("Only the text and json_schema response formats are supported", "response_format.type");
  }
  return structuredFormat(value.json_schema, "response_format.json_schema");
}

/** A named JSON schema: `response_format.json_schema` in Chat Completions, `text.format` in Responses. */
export function structuredFormat(format: unknown, param: string): StructuredOutputOptions {
  if (!isRecord(format) || typeof format.name !== "string" || !SCHEMA_NAME.test(format.name)) {
    throw invalid("The schema's name must be 1 to 64 letters, digits, _ or -", `${param}.name`);
  }
  if (!isRecord(format.schema)) throw invalid("schema must be an object", `${param}.schema`);
  if (Buffer.byteLength(JSON.stringify(format.schema)) > MAX_SCHEMA_BYTES) throw invalid("schema is too large", `${param}.schema`);
  if (format.strict != null && typeof format.strict !== "boolean") throw invalid("strict must be a boolean", `${param}.strict`);
  return {
    name: format.name,
    schema: format.schema as JsonObject,
    ...(typeof format.strict === "boolean" ? { strict: format.strict } : {}),
  };
}

/** `usage` as this API names it. */
export function wireUsage(usage: Usage) {
  const prompt = usage.inputTokens ?? 0;
  const completion = usage.outputTokens ?? 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: usage.totalTokens ?? prompt + completion,
    ...(usage.cacheReadTokens !== undefined ? { prompt_tokens_details: { cached_tokens: usage.cacheReadTokens } } : {}),
  };
}

export function jsonResponse(body: unknown, status = 200, headers: Readonly<Record<string, string>> = {}): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
