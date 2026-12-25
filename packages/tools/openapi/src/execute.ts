import { setTimeout as sleep } from "node:timers/promises";
import {
  type JsonObject,
  type JsonValue,
  type SecretRedactor,
  type ToolExecutionContext,
  type ToolResult,
  UNTRUSTED_EXTERNAL_TRUST,
} from "@arnilo/prism";
import { parseRetryAfterMs } from "@arnilo/prism/provider-kit";
import { ignore } from "@arnilo/prism/util";
import type { CompiledOperation, CompiledParameter } from "./compile.js";
import { OpenApiToolError } from "./errors.js";
import type { ResolvedOpenApiLimits } from "./limits.js";
import { readResponseHeaders } from "./response-headers.js";
import type { OpenApiCredentialResolver, OpenApiPagination, OpenApiPolicyCheck } from "./types.js";

export interface ExecuteOpenApiOperationOptions {
  readonly operation: CompiledOperation;
  readonly server: string;
  readonly toolName: string;
  readonly args: JsonObject;
  readonly context: ToolExecutionContext;
  readonly credentials?: OpenApiCredentialResolver;
  readonly policy?: OpenApiPolicyCheck;
  readonly redactor?: SecretRedactor;
  readonly pagination?: OpenApiPagination;
  readonly idempotencyKeyHeader?: boolean;
  readonly limits: ResolvedOpenApiLimits;
  readonly fetchImpl: typeof globalThis.fetch;
}

const PATH_BOUNDS_MESSAGE = "request path does not match the operation template";

type Primitive = string | number | boolean;

function isPrimitive(value: unknown): value is Primitive {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

/**
 * One parameter value as `[name, value]` pairs, serialized by the parameter's `style` and
 * `explode` (OpenAPI 3.1 §4.8.12.4). Query and path names and values come back percent-encoded,
 * so the style's delimiters (`,`, `|`, `[`, `]`, `=`) stay literal while the same characters inside
 * a value are encoded; header values come back as is. Array items and object properties must be
 * primitives: a nested value fails instead of being sent as `[object Object]`.
 *
 * - query `form`: `tags=x&tags=y` (explode) or `tags=x,y`; objects `a=1&b=2` or `filter=a,1,b,2`
 * - query `deepObject`: `filter[a]=1`
 * - query `spaceDelimited` / `pipeDelimited` (arrays): `tags=x%20y` / `tags=x|y`
 * - path and header `simple`: arrays `x,y`; objects `a,1,b,2` or (explode) `a=1,b=2`
 */
export function serializeParameter(param: CompiledParameter, value: JsonValue): Array<[string, string]> {
  const encode = param.location === "header" ? (text: string) => text : encodeURIComponent;
  const name = encode(param.name);
  const fail = (reason: string): never => {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", `parameter ${param.name} (${param.style}): ${reason}`);
  };
  if (isPrimitive(value)) return [[name, encode(String(value))]];
  if (Array.isArray(value)) {
    const items = value.map((item) => (isPrimitive(item) ? encode(String(item)) : fail("array items must be primitive values")));
    switch (param.style) {
      case "form":
        return param.explode && items.length > 0 ? items.map((item): [string, string] => [name, item]) : [[name, items.join(",")]];
      case "spaceDelimited":
        return [[name, items.join("%20")]];
      case "pipeDelimited":
        return [[name, items.join("|")]];
      case "simple":
        return [[name, items.join(",")]];
      default:
        return fail("arrays are not serializable with this style");
    }
  }
  if (value === null || typeof value !== "object") return fail("unsupported value");
  const entries = Object.entries(value).map(([key, item]): [string, string] => [
    encode(key),
    isPrimitive(item) ? encode(String(item)) : fail("object properties must be primitive values"),
  ]);
  switch (param.style) {
    case "form":
      return param.explode ? entries : [[name, entries.flat().join(",")]];
    case "deepObject":
      return entries.map(([key, item]): [string, string] => [`${name}[${key}]`, item]);
    case "simple":
      return [[name, param.explode ? entries.map(([key, item]) => `${key}=${item}`).join(",") : entries.flat().join(",")]];
    default:
      return fail("objects are not serializable with this style");
  }
}

function queryKey(pair: string): string {
  const raw = pair.slice(0, pair.includes("=") ? pair.indexOf("=") : pair.length);
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    return raw;
  }
}

/**
 * Sets one query parameter by editing the raw query: `URLSearchParams.set` would re-encode the
 * whole query and turn the styles' literal delimiters into `%2C`, `%7C`, `%5B`, `%5D`.
 */
function setQueryParam(url: URL, name: string, value: string): void {
  const kept = url.search
    .slice(1)
    .split("&")
    .filter((pair) => pair !== "" && queryKey(pair) !== name);
  kept.push(`${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
  url.search = kept.join("&");
}

/**
 * Builds the request URL from the template. A path argument is one segment: it is serialized by
 * its style with every component percent-encoded, and an empty or dot-segment result is refused
 * (the URL parser would resolve it out of the operation); the built path must stay under the
 * server's base path with the template's segment count. Credentials are not part of this URL;
 * the caller adds them only after this check passes.
 */
function buildRequestUrl(operation: CompiledOperation, server: string, args: JsonObject): URL {
  let path = operation.path;
  for (const param of operation.pathParams) {
    const value = args[param.name];
    if (value === undefined || value === null) {
      throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", `missing path parameter: ${param.name}`);
    }
    const text = serializeParameter(param, value)[0][1];
    if (text === "" || text === "." || text === "..") {
      throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", `path parameter ${param.name} must not be empty or a dot segment`);
    }
    path = path.replace(`{${param.name}}`, text);
  }
  const base = server.replace(/\/+$/, "");
  const url = new URL(`${base}${path}`);
  const basePath = new URL(server).pathname.replace(/\/+$/, "");
  if (!url.pathname.startsWith(`${basePath}/`) || url.pathname.split("/").length !== `${basePath}${operation.path}`.split("/").length) {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", PATH_BOUNDS_MESSAGE);
  }
  const pairs: string[] = [];
  for (const param of operation.queryParams) {
    const value = args[param.name];
    if (value === undefined || value === null) continue;
    for (const [key, item] of serializeParameter(param, value)) pairs.push(`${key}=${item}`);
  }
  if (pairs.length > 0) url.search = [url.search.slice(1), ...pairs].filter(Boolean).join("&");
  return url;
}

function buildHeaders(
  operation: CompiledOperation,
  args: JsonObject,
  credentialHeaders: Readonly<Record<string, string>> | undefined,
  idempotencyKey: string | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const param of operation.headerParams) {
    const value = args[param.name];
    if (value === undefined || value === null) continue;
    headers[param.name] = serializeParameter(param, value)[0][1];
  }
  if (operation.bodyParam && args[operation.bodyParam.name] !== undefined) headers["content-type"] = "application/json";
  if (idempotencyKey !== undefined && operation.effect.kind !== "none") headers["idempotency-key"] = idempotencyKey;
  if (credentialHeaders) {
    for (const [key, value] of Object.entries(credentialHeaders)) {
      // Header names are case-insensitive: a differently cased duplicate would send both values.
      for (const existing of Object.keys(headers)) if (existing.toLowerCase() === key.toLowerCase()) delete headers[existing];
      headers[key] = value;
    }
  }
  return headers;
}

function buildBody(operation: CompiledOperation, args: JsonObject, maxBodyBytes: number): string | undefined {
  if (!operation.bodyParam) return undefined;
  const value = args[operation.bodyParam.name];
  if (value === undefined) return undefined;
  const text = JSON.stringify(value);
  if (text === undefined) {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_RESPONSE_BOUNDS", "request body is not JSON-serializable");
  }
  if (Buffer.byteLength(text, "utf8") > maxBodyBytes) {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_RESPONSE_BOUNDS", "request body exceeds maxBodyBytes");
  }
  return text;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new OpenApiToolError("ERR_PRISM_OPENAPI_RESPONSE_BOUNDS", "response exceeds maxResponseBytes");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function pointer(record: Record<string, unknown>, path: string): unknown {
  let current: unknown = record;
  for (const part of path.split(".")) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function nextToken(record: Record<string, unknown>, nextPath: string | undefined): string | undefined {
  const paths = nextPath ? [nextPath] : ["next", "nextPageToken"];
  for (const path of paths) {
    const value = pointer(record, path);
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

function result(options: ExecuteOpenApiOperationOptions, value: unknown): ToolResult {
  // No banner here: the kernel wraps untrusted results (UNTRUSTED_EXTERNAL_TRUST) in its envelope.
  return {
    toolCallId: options.context.toolCallId,
    name: options.toolName,
    value,
    metadata: {
      trust: UNTRUSTED_EXTERNAL_TRUST,
      source: openApiSource(options),
      operationId: options.operation.operationId,
      method: options.operation.method,
      path: options.operation.path,
    },
  };
}

/** The request URL without query or credentials — enough for the envelope's `source` attribute. */
function openApiSource(options: ExecuteOpenApiOperationOptions): string | undefined {
  const source = `${options.server.replace(/\/+$/, "")}${options.operation.path}`;
  try {
    const { protocol } = new URL(source);
    return protocol === "http:" || protocol === "https:" ? source : undefined;
  } catch {
    return undefined;
  }
}

/** One call's request, ready to send; pages differ only in their URL. */
interface PreparedRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
  /** 0 for a request that is not safe to repeat. */
  readonly maxRetries: number;
  /** Lower-cased names of the headers that carry this call's credentials. */
  readonly credentialHeaders: ReadonlySet<string>;
}

/** The longest delay a timer holds; a longer one would fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** A 429 or a 5xx: the server may answer the same request later. */
function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/** The wait before the next attempt; `undefined` when the server asked for longer than the cap. */
function retryDelay(response: Response | undefined, attempt: number, maxRetryAfterMs: number): number | undefined {
  const hint = parseRetryAfterMs(response?.headers);
  if (hint === undefined) return Math.min(250 * 2 ** attempt, 4_000, maxRetryAfterMs);
  return hint <= Math.min(maxRetryAfterMs, MAX_TIMER_MS) ? hint : undefined;
}

/** A header-named idempotency key makes any method repeatable; without one only the safe methods are. */
function isRepeatable(method: string, headers: Record<string, string>): boolean {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
  return Object.entries(headers).some(([name, value]) => name.toLowerCase() === "idempotency-key" && value.trim() !== "");
}

function redactText(options: ExecuteOpenApiOperationOptions, text: string): string {
  return options.redactor ? options.redactor.redact(text) : text;
}

async function prepareRequest(options: ExecuteOpenApiOperationOptions): Promise<PreparedRequest> {
  const { operation, context, limits } = options;
  const { operationId, method, path, security } = operation;
  await options.policy?.({ operationId, method, path, security, args: options.args }, context);
  const url = buildRequestUrl(operation, options.server, options.args);
  const credential = await options.credentials?.({ operationId, method, path, security }, context);
  for (const [key, value] of Object.entries(credential?.query ?? {})) setQueryParam(url, key, value);
  const headers = buildHeaders(
    operation,
    options.args,
    credential?.headers,
    options.idempotencyKeyHeader === true ? context.idempotencyKey : undefined,
  );
  return {
    url: url.href,
    headers,
    body: buildBody(operation, options.args, limits.maxBodyBytes),
    maxRetries: isRepeatable(method, headers) ? limits.maxRetries : 0,
    credentialHeaders: new Set(Object.keys(credential?.headers ?? {}).map((name) => name.toLowerCase())),
  };
}

/** One attempt; `undefined` after a transport failure that may be retried. Any other failure throws. */
async function sendOnce(
  options: ExecuteOpenApiOperationOptions,
  request: PreparedRequest,
  url: string,
  attempt: number,
): Promise<Response | undefined> {
  const { signal } = options.context;
  try {
    return await options.fetchImpl(url, {
      method: options.operation.method,
      headers: request.headers,
      body: request.body,
      signal,
      redirect: "manual",
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    if (attempt < request.maxRetries) return undefined;
    const reason = redactText(options, String(error));
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_RETRY_EXHAUSTED", `request failed after ${attempt} retries: ${reason}`);
  }
}

/**
 * Sends one request, repeating it up to `maxRetries` times after a transport failure, a 429 or a
 * 5xx. The last response is returned whatever its status, as is one whose `Retry-After` is over the cap.
 */
async function fetchWithRetries(options: ExecuteOpenApiOperationOptions, request: PreparedRequest, url: string): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const response = await sendOnce(options, request, url, attempt);
    if (response !== undefined && (!isRetryableStatus(response.status) || attempt >= request.maxRetries)) return response;
    const delay = retryDelay(response, attempt, options.limits.maxRetryAfterMs);
    if (response !== undefined) {
      if (delay === undefined) return response;
      void response.body?.cancel().catch(ignore("draining a retried response body is best effort"));
    }
    await sleep(delay, undefined, { signal: options.context.signal });
  }
}

/** `status`, the allowed headers, and on a 429 or 5xx the wait the server asked for. */
function responseFields(options: ExecuteOpenApiOperationOptions, request: PreparedRequest, response: Response): Record<string, unknown> {
  const headers = readResponseHeaders(response.headers, options.operation.responseHeaders, request.credentialHeaders, (text) =>
    redactText(options, text),
  );
  const retryAfterMs = isRetryableStatus(response.status) ? parseRetryAfterMs(response.headers) : undefined;
  return {
    status: response.status,
    ...(headers === undefined ? {} : { headers }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}

/** The redacted body: parsed when the response says it is JSON and it parses, else the text. */
async function readBody(options: ExecuteOpenApiOperationOptions, response: Response): Promise<unknown> {
  const text = redactText(options, await readBoundedText(response, options.limits.maxResponseBytes));
  if (!/json/i.test(response.headers.get("content-type") ?? "")) return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** One page's object and its items; anything else fails the call. */
async function readPage(
  options: ExecuteOpenApiOperationOptions,
  response: Response,
  itemsPath: string,
): Promise<{ record: Record<string, unknown>; items: readonly unknown[] }> {
  const text = redactText(options, await readBoundedText(response, options.limits.maxResponseBytes));
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_RESPONSE_BOUNDS", "pagination response is not JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_RESPONSE_BOUNDS", "pagination response must be a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  const items = pointer(record, itemsPath);
  if (!Array.isArray(items)) {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_RESPONSE_BOUNDS", `pagination items path ${itemsPath} is not an array`);
  }
  return { record, items };
}

function pageUrl(request: PreparedRequest, pagination: OpenApiPagination, token: string | undefined): string {
  const { pageParam, pageSizeParam, pageSize } = pagination;
  const url = new URL(request.url);
  if (token !== undefined) setQueryParam(url, pageParam, token);
  if (pageSizeParam !== undefined && pageSize !== undefined) setQueryParam(url, pageSizeParam, String(pageSize));
  return url.href;
}

async function executePaginated(
  options: ExecuteOpenApiOperationOptions,
  request: PreparedRequest,
  pagination: OpenApiPagination,
): Promise<ToolResult> {
  const { limits } = options;
  const items: unknown[] = [];
  let token: string | undefined;
  for (let pageCount = 1; pageCount <= limits.maxPages; pageCount++) {
    const response = await fetchWithRetries(options, request, pageUrl(request, pagination, token));
    const fields = responseFields(options, request, response);
    if (isRetryableStatus(response.status)) {
      // Not a page: the model gets the refusal, and what the earlier pages held.
      const earlier = pageCount > 1 ? { pageCount: pageCount - 1, items } : {};
      return result(options, { ...fields, body: await readBody(options, response), ...earlier });
    }
    const page = await readPage(options, response, pagination.itemsPath ?? "items");
    items.push(...page.items);
    if (items.length > limits.maxPaginationItems) {
      throw new OpenApiToolError("ERR_PRISM_OPENAPI_RESPONSE_BOUNDS", "pagination exceeded maxPaginationItems");
    }
    token = nextToken(page.record, pagination.nextPath);
    if (token === undefined) return result(options, { ...fields, pageCount, items });
  }
  throw new OpenApiToolError("ERR_PRISM_OPENAPI_RESPONSE_BOUNDS", "pagination exceeded maxPages");
}

/**
 * Runs one operation. The value is `{ status, headers?, retryAfterMs?, body }`, or with pagination
 * `{ status, headers?, pageCount, items }` from every page and the last page's headers.
 */
export async function executeOpenApiOperation(options: ExecuteOpenApiOperationOptions): Promise<ToolResult> {
  const request = await prepareRequest(options);
  if (options.pagination && options.operation.paginatable) return executePaginated(options, request, options.pagination);
  const response = await fetchWithRetries(options, request, request.url);
  return result(options, { ...responseFields(options, request, response), body: await readBody(options, response) });
}
