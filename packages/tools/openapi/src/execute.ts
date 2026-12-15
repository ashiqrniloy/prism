import { setTimeout as sleep } from "node:timers/promises";
import { type JsonObject, type SecretRedactor, type ToolExecutionContext, type ToolResult, UNTRUSTED_EXTERNAL_TRUST } from "@arnilo/prism";
import type { CompiledOperation } from "./compile.js";
import { OpenApiToolError } from "./errors.js";
import type { ResolvedOpenApiLimits } from "./limits.js";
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

/**
 * Builds the request URL from the template. A path argument is one segment: empty and
 * dot-segment values are refused (the URL parser would resolve them out of the operation),
 * and the built path must stay under the server's base path with the template's segment count.
 * Credentials are not part of this URL; the caller adds them only after this check passes.
 */
function buildRequestUrl(operation: CompiledOperation, server: string, args: JsonObject): URL {
  let path = operation.path;
  for (const name of operation.pathParams) {
    const value = args[name];
    if (value === undefined || value === null) {
      throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", `missing path parameter: ${name}`);
    }
    const text = String(value);
    if (text === "" || text === "." || text === "..") {
      throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", `path parameter ${name} must not be empty or a dot segment`);
    }
    path = path.replace(`{${name}}`, encodeURIComponent(text));
  }
  const base = server.replace(/\/+$/, "");
  const url = new URL(`${base}${path}`);
  const basePath = new URL(server).pathname.replace(/\/+$/, "");
  if (!url.pathname.startsWith(`${basePath}/`) || url.pathname.split("/").length !== `${basePath}${operation.path}`.split("/").length) {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", PATH_BOUNDS_MESSAGE);
  }
  for (const param of operation.queryParams) {
    const value = args[param.name];
    if (value === undefined || value === null) continue;
    url.searchParams.set(param.name, String(value));
  }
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
    headers[param.name] = String(value);
  }
  if (operation.bodyParam && args[operation.bodyParam.name] !== undefined) headers["content-type"] = "application/json";
  if (idempotencyKey !== undefined && operation.effect.kind !== "none") headers["idempotency-key"] = idempotencyKey;
  if (credentialHeaders) {
    for (const [key, value] of Object.entries(credentialHeaders)) headers[key] = value;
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

export async function executeOpenApiOperation(options: ExecuteOpenApiOperationOptions): Promise<ToolResult> {
  const { operation, context, limits } = options;
  await options.policy?.(
    { operationId: operation.operationId, method: operation.method, path: operation.path, args: options.args },
    context,
  );
  const requestUrl = buildRequestUrl(operation, options.server, options.args);
  const credential = await options.credentials?.(
    { operationId: operation.operationId, method: operation.method, path: operation.path },
    context,
  );
  if (credential?.query) {
    for (const [key, value] of Object.entries(credential.query)) requestUrl.searchParams.set(key, value);
  }
  const url = requestUrl.href;
  const headers = buildHeaders(
    operation,
    options.args,
    credential?.headers,
    options.idempotencyKeyHeader === true ? context.idempotencyKey : undefined,
  );
  const body = buildBody(operation, options.args, limits.maxBodyBytes);
  const canRetry =
    operation.method === "GET" ||
    operation.method === "HEAD" ||
    operation.method === "OPTIONS" ||
    Object.entries(headers).some(([name, value]) => name.toLowerCase() === "idempotency-key" && value.trim() !== "");
  const maxRetries = canRetry ? limits.maxRetries : 0;

  const fetchPage = async (pageUrl: string): Promise<Response> => {
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) await sleep(Math.min(250 * 2 ** (attempt - 1), 4_000), undefined, { signal: context.signal });
      let response: Response;
      try {
        response = await options.fetchImpl(pageUrl, {
          method: operation.method,
          headers,
          body,
          signal: context.signal,
          redirect: "manual",
        });
      } catch (error) {
        if (context.signal?.aborted) throw error;
        if (attempt < maxRetries) continue;
        throw new OpenApiToolError("ERR_PRISM_OPENAPI_RETRY_EXHAUSTED", `request failed after ${attempt} retries: ${String(error)}`);
      }
      if (response.status < 500 || attempt >= maxRetries) return response;
      void response.body?.cancel().catch(() => {});
    }
  };

  if (options.pagination && operation.paginatable) {
    const { pageParam, pageSizeParam, pageSize, nextPath, itemsPath } = options.pagination;
    const items: unknown[] = [];
    let token: string | undefined;
    let pageCount = 0;
    for (;;) {
      pageCount += 1;
      if (pageCount > limits.maxPages) {
        throw new OpenApiToolError("ERR_PRISM_OPENAPI_RESPONSE_BOUNDS", "pagination exceeded maxPages");
      }
      const pageUrl = new URL(url);
      if (token !== undefined) pageUrl.searchParams.set(pageParam, token);
      if (pageSizeParam !== undefined && pageSize !== undefined) pageUrl.searchParams.set(pageSizeParam, String(pageSize));
      const response = await fetchPage(pageUrl.href);
      const text = await readBoundedText(response, limits.maxResponseBytes);
      const safe = options.redactor ? options.redactor.redact(text) : text;
      let parsed: unknown;
      try {
        parsed = JSON.parse(safe);
      } catch {
        throw new OpenApiToolError("ERR_PRISM_OPENAPI_RESPONSE_BOUNDS", "pagination response is not JSON");
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new OpenApiToolError("ERR_PRISM_OPENAPI_RESPONSE_BOUNDS", "pagination response must be a JSON object");
      }
      const record = parsed as Record<string, unknown>;
      const pageItems = pointer(record, itemsPath ?? "items");
      if (!Array.isArray(pageItems)) {
        throw new OpenApiToolError("ERR_PRISM_OPENAPI_RESPONSE_BOUNDS", `pagination items path ${itemsPath ?? "items"} is not an array`);
      }
      items.push(...pageItems);
      if (items.length > limits.maxPaginationItems) {
        throw new OpenApiToolError("ERR_PRISM_OPENAPI_RESPONSE_BOUNDS", "pagination exceeded maxPaginationItems");
      }
      const next = nextToken(record, nextPath);
      if (next === undefined) return result(options, { status: response.status, pageCount, items });
      token = next;
    }
  }

  const response = await fetchPage(url);
  const text = await readBoundedText(response, limits.maxResponseBytes);
  const safe = options.redactor ? options.redactor.redact(text) : text;
  const contentType = response.headers.get("content-type") ?? "";
  let value: unknown = safe;
  if (/json/i.test(contentType)) {
    try {
      value = JSON.parse(safe);
    } catch {
      value = safe;
    }
  }
  return result(options, { status: response.status, body: value });
}
