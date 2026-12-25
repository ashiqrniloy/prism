import type { JsonObject, ToolEffectDeclaration } from "@arnilo/prism";
import { OpenApiToolError } from "./errors.js";
import type { ResolvedOpenApiLimits } from "./limits.js";
import { normalizeOpenApi30 } from "./normalize-3-0.js";
import { declaredResponseHeaders } from "./response-headers.js";
import { resolvePointer, SCHEMA_ARRAY_KEYWORDS, SCHEMA_MAP_KEYWORDS, SCHEMA_OBJECT_KEYWORDS } from "./schema-keywords.js";
import { readSecurity } from "./security.js";
import type { OpenApiPagination, OpenApiSecurityScheme } from "./types.js";

/** The OpenAPI parameter styles this package serializes; any other style fails the operation at compile time. */
export type ParameterStyle = "form" | "spaceDelimited" | "pipeDelimited" | "deepObject" | "simple";

export interface CompiledParameter {
  readonly name: string;
  readonly location: "path" | "query" | "header";
  readonly required: boolean;
  readonly schema: JsonObject;
  /** As declared, or the OpenAPI default: `form` for query, `simple` for path and header. */
  readonly style: ParameterStyle;
  /** As declared, or the OpenAPI default: `true` for `form`, `false` otherwise (`deepObject` is always exploded). */
  readonly explode: boolean;
}

export interface CompiledOperation {
  readonly toolName: string;
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  /** Path parameters in template order. */
  readonly pathParams: readonly CompiledParameter[];
  readonly queryParams: readonly CompiledParameter[];
  readonly headerParams: readonly CompiledParameter[];
  readonly bodyParam?: { readonly name: string; readonly schema: JsonObject; readonly required: boolean };
  /** Full argument schema: path + query + header + body, no $refs, bounded. */
  readonly parameters: JsonObject;
  readonly description: string;
  readonly effect: ToolEffectDeclaration;
  /** Effective security requirements (the operation's, else the document's): alternatives of conjunctions. */
  readonly security: readonly (readonly OpenApiSecurityScheme[])[];
  readonly paginatable: boolean;
  /** Header names the operation's responses declare, lower-cased and bounded. */
  readonly responseHeaders: readonly string[];
}

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS", "TRACE"]);
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const MAX_DESCRIPTION_BYTES = 16 * 1024;

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

function validateServerUrl(value: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS", `${label} is not an absolute URL`);
  }
  if (url.username || url.password) throw new OpenApiToolError("ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS", `${label} must not embed credentials`);
  if (url.hash) throw new OpenApiToolError("ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS", `${label} must not contain a fragment`);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHostname(url.hostname))) {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS", `${label} must be https (http allowed only for loopback hosts)`);
  }
  return url;
}

/** Every declared server URL must resolve to the pinned origin (relative URLs resolve against the pinned base). */
function assertServerOrigin(pinned: URL, serverUrl: unknown, label: string): void {
  if (typeof serverUrl !== "string" || !serverUrl) {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_SERVER_DRIFT", `${label} has an invalid server url`);
  }
  const resolved = new URL(serverUrl, pinned);
  if (resolved.origin !== pinned.origin) {
    throw new OpenApiToolError(
      "ERR_PRISM_OPENAPI_SERVER_DRIFT",
      `${label} origin ${resolved.origin} differs from pinned server origin ${pinned.origin}`,
    );
  }
}

function assertServers(servers: unknown, pinned: URL, label: string): void {
  if (servers === undefined) return;
  if (!Array.isArray(servers) || servers.length === 0) {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_SERVER_DRIFT", `${label} must be a non-empty array`);
  }
  for (const entry of servers) {
    const url = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>).url : undefined;
    assertServerOrigin(pinned, url, label);
  }
}

function parseDocument(document: string | JsonObject, maxDocumentBytes: number): Record<string, unknown> {
  let text: string;
  let parsed: unknown;
  if (typeof document === "string") {
    text = document;
    if (Buffer.byteLength(text, "utf8") > maxDocumentBytes) {
      throw new OpenApiToolError("ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS", "document exceeds maxDocumentBytes");
    }
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new OpenApiToolError("ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS", "document is not valid JSON");
    }
  } else {
    try {
      text = JSON.stringify(document);
    } catch {
      throw new OpenApiToolError("ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS", "document is not JSON-serializable");
    }
    if (Buffer.byteLength(text, "utf8") > maxDocumentBytes) {
      throw new OpenApiToolError("ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS", "document exceeds maxDocumentBytes");
    }
    parsed = document;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS", "document must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/** The document with 2020-12 schemas, whichever supported version it declares; any other version is refused. */
function toSupportedDialect(doc: Record<string, unknown>): Record<string, unknown> {
  const version = doc.openapi ?? doc.swagger;
  if (typeof doc.openapi === "string") {
    if (/^3\.1\.\d+$/.test(doc.openapi)) return doc;
    if (/^3\.0\.[0-4]$/.test(doc.openapi)) return normalizeOpenApi30(doc);
  }
  const shown = typeof version === "string" ? version.slice(0, 32) : "no version";
  throw new OpenApiToolError(
    "ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS",
    `only OpenAPI 3.0.0-3.0.4 and 3.1.x documents are supported (found ${shown})`,
  );
}

/**
 * One resolver state per operation: every `$ref` resolution and every emitted schema byte of the
 * operation counts against one counter, and each `$ref` is resolved once and then reused.
 */
interface SchemaResolver {
  readonly doc: Record<string, unknown>;
  readonly limits: ResolvedOpenApiLimits;
  /** `$ref` resolutions so far in this operation, memo hits included. */
  refs: number;
  /** Serialized bytes emitted so far in this operation (a lower bound of the final size). */
  bytes: number;
  /** Resolved `$ref` → its schema, serialized size, and height (levels below and including it). */
  readonly memo: Map<string, ResolvedSchema>;
  /** `$ref`s on the current resolution path; one seen again is recursive. */
  readonly stack: Set<string>;
}

interface ResolvedSchema {
  readonly schema: JsonObject;
  readonly bytes: number;
  readonly height: number;
}

function createSchemaResolver(doc: Record<string, unknown>, limits: ResolvedOpenApiLimits): SchemaResolver {
  return { doc, limits, refs: 0, bytes: 0, memo: new Map(), stack: new Set() };
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
}

function addSchemaBytes(resolver: SchemaResolver, bytes: number): void {
  resolver.bytes += bytes;
  if (resolver.bytes > resolver.limits.maxSchemaBytes) {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", `schema exceeds maxSchemaBytes (${resolver.limits.maxSchemaBytes})`);
  }
}

function assertSchemaDepth(resolver: SchemaResolver, deepest: number): void {
  if (deepest > resolver.limits.maxSchemaDepth) {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", "schema exceeds maxSchemaDepth (nesting)");
  }
}

/**
 * Resolve internal `$ref`s into a self-contained schema. A `$ref` already on the resolution path
 * (a recursive schema) becomes an open schema; depth, ref count and emitted bytes are bounded per
 * operation; external refs are rejected.
 */
function resolveSchema(value: unknown, resolver: SchemaResolver, depth: number): ResolvedSchema {
  assertSchemaDepth(resolver, depth);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    addSchemaBytes(resolver, 2);
    return { schema: {}, bytes: 2, height: 1 };
  }
  const schema = value as Record<string, unknown>;
  if (typeof schema.$ref === "string") return resolveRef(schema.$ref, resolver, depth);

  const out: Record<string, unknown> = {};
  let bytes = 2; // {}
  let height = 1;
  const child = (item: unknown): JsonObject => {
    const resolved = resolveSchema(item, resolver, depth + 1);
    bytes += resolved.bytes;
    height = Math.max(height, resolved.height + 1);
    return resolved.schema;
  };
  let first = true;
  for (const [key, val] of Object.entries(schema)) {
    if (key === "$ref") continue;
    // `"key":`, and a comma before every member but the first.
    const keyBytes = jsonBytes(key) + 1 + (first ? 0 : 1);
    first = false;
    bytes += keyBytes;
    addSchemaBytes(resolver, keyBytes);
    if (SCHEMA_ARRAY_KEYWORDS.has(key) && Array.isArray(val)) {
      const arrayBytes = 2 + Math.max(0, val.length - 1);
      bytes += arrayBytes;
      addSchemaBytes(resolver, arrayBytes);
      out[key] = val.map(child);
    } else if (SCHEMA_MAP_KEYWORDS.has(key) && typeof val === "object" && val !== null && !Array.isArray(val)) {
      const mapped: Record<string, unknown> = {};
      const names = Object.keys(val);
      let mapBytes = 2 + Math.max(0, names.length - 1);
      for (const name of names) mapBytes += jsonBytes(name) + 1;
      bytes += mapBytes;
      addSchemaBytes(resolver, mapBytes);
      for (const [name, item] of Object.entries(val as Record<string, unknown>)) mapped[name] = child(item);
      out[key] = mapped as JsonObject;
    } else if (SCHEMA_OBJECT_KEYWORDS.has(key) && typeof val === "object" && val !== null && !Array.isArray(val)) {
      out[key] = child(val);
    } else {
      const valueBytes = jsonBytes(val);
      bytes += valueBytes;
      addSchemaBytes(resolver, valueBytes);
      out[key] = val;
    }
  }
  return { schema: out as JsonObject, bytes, height };
}

function resolveRef(ref: string, resolver: SchemaResolver, depth: number): ResolvedSchema {
  resolver.refs += 1;
  if (resolver.refs > resolver.limits.maxRefs) throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", "schema exceeds maxRefs");
  if (!ref.startsWith("#/")) {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", `external $ref is unsupported: ${ref}`);
  }
  if (resolver.stack.has(ref)) {
    const schema: JsonObject = { description: `recursive ${ref}; any value of that shape` };
    const bytes = jsonBytes(schema);
    addSchemaBytes(resolver, bytes);
    return { schema, bytes, height: 1 };
  }
  const memo = resolver.memo.get(ref);
  if (memo !== undefined) {
    // The shared subtree is emitted again at this place: count its bytes and check its depth here.
    assertSchemaDepth(resolver, depth + memo.height);
    addSchemaBytes(resolver, memo.bytes);
    return { ...memo, height: memo.height + 1 };
  }
  const target = resolvePointer(resolver.doc, ref);
  if (target === undefined) throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", `unresolvable $ref: ${ref}`);
  resolver.stack.add(ref);
  let resolved: ResolvedSchema;
  try {
    resolved = resolveSchema(target, resolver, depth + 1);
  } finally {
    resolver.stack.delete(ref);
  }
  resolver.memo.set(ref, resolved);
  return { ...resolved, height: resolved.height + 1 };
}

function sanitizeToolName(operationId: string): string {
  const name = operationId.replace(/[^A-Za-z0-9._:-]/g, "_");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(name) || name.length > 128) {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS", `operationId cannot be represented as a tool name: ${operationId}`);
  }
  return name;
}

function effectForMethod(method: string): ToolEffectDeclaration {
  if (SAFE_METHODS.has(method)) return { kind: "none", idempotency: "none" };
  if (MUTATING_METHODS.has(method)) return { kind: "external_mutation", idempotency: "required" };
  throw new OpenApiToolError("ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS", `unsupported HTTP method: ${method}`);
}

function pickJsonMedia(content: Record<string, unknown>): string | undefined {
  if (content["application/json"] !== undefined) return "application/json";
  return Object.keys(content).find((key) => /^application\/.*\+json$/i.test(key));
}

interface OperationRef {
  readonly method: string;
  readonly path: string;
  readonly operation: Record<string, unknown>;
  readonly pathItem: Record<string, unknown>;
}

const STYLES_BY_LOCATION: Readonly<Record<CompiledParameter["location"], readonly ParameterStyle[]>> = {
  query: ["form", "spaceDelimited", "pipeDelimited", "deepObject"],
  path: ["simple"],
  header: ["simple"],
};

function isNestedSchema(schema: unknown): boolean {
  if (typeof schema !== "object" || schema === null) return false;
  const s = schema as Record<string, unknown>;
  const types = Array.isArray(s.type) ? s.type : [s.type];
  return types.includes("object") || types.includes("array") || s.properties !== undefined || s.items !== undefined;
}

/**
 * The parameter's serialization (OpenAPI 3.1 §4.8.12.4). Styles outside the supported table,
 * `explode: true` on the delimited styles, `explode: false` on `deepObject`, and a `deepObject`
 * schema with nested properties fail the operation instead of sending `[object Object]`.
 */
function parameterStyle(
  location: CompiledParameter["location"],
  p: Record<string, unknown>,
  schema: JsonObject,
  operationId: string,
): { style: ParameterStyle; explode: boolean } {
  const name = p.name as string;
  const fail = (reason: string): never => {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", `parameter ${name} of ${operationId}: ${reason}`);
  };
  const declared = p.style ?? (location === "query" ? "form" : "simple");
  if (typeof declared !== "string" || !(STYLES_BY_LOCATION[location] as readonly string[]).includes(declared)) {
    return fail(`style ${String(declared)} is unsupported in ${location}`);
  }
  const style = declared as ParameterStyle;
  if (p.explode !== undefined && typeof p.explode !== "boolean") return fail("explode must be a boolean");
  if (style === "deepObject") {
    if (p.explode === false) return fail("deepObject requires explode: true");
    if (isNestedSchema(schema.items)) return fail("deepObject supports objects of primitive values only");
    const properties = schema.properties;
    if (typeof properties === "object" && properties !== null && Object.values(properties).some(isNestedSchema)) {
      return fail("deepObject supports objects of primitive values only");
    }
    if (isNestedSchema(schema.additionalProperties)) return fail("deepObject supports objects of primitive values only");
    return { style, explode: true };
  }
  if ((style === "spaceDelimited" || style === "pipeDelimited") && p.explode === true) {
    return fail(`${style} requires explode: false`);
  }
  return { style, explode: typeof p.explode === "boolean" ? p.explode : style === "form" };
}

function compileOperation(
  ref: OperationRef,
  doc: Record<string, unknown>,
  pinned: URL,
  limits: ResolvedOpenApiLimits,
  documentSecurity: CompiledOperation["security"],
  pagination: OpenApiPagination | undefined,
): CompiledOperation {
  const { method, path, operation, pathItem } = ref;
  const operationId = operation.operationId as string;
  assertServers(operation.servers, pinned, `servers for operation ${operationId}`);
  const toolName = sanitizeToolName(operationId);
  const resolver = createSchemaResolver(doc, limits);

  const merged = new Map<string, Record<string, unknown>>();
  for (const list of [pathItem.parameters, operation.parameters]) {
    if (!Array.isArray(list)) continue;
    for (const param of list) {
      if (typeof param !== "object" || param === null) continue;
      const p = param as Record<string, unknown>;
      if (typeof p.name !== "string" || typeof p.in !== "string") {
        throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", `invalid parameter in operation ${operationId}`);
      }
      merged.set(`${p.in}:${p.name}`, p);
    }
  }

  const templateNames: string[] = [];
  for (const match of path.matchAll(/\{([^}]+)\}/g)) templateNames.push(match[1]);
  for (const name of templateNames) {
    if (!merged.has(`path:${name}`)) {
      throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", `path parameter ${name} of ${operationId} has no declaration`);
    }
  }
  const pathByName = new Map<string, CompiledParameter>();

  const queryParams: CompiledParameter[] = [];
  const headerParams: CompiledParameter[] = [];
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  const argNames = new Set<string>();
  const addArg = (name: string, schema: JsonObject, isRequired: boolean): void => {
    if (argNames.has(name)) {
      throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", `duplicate argument name in ${operationId}: ${name}`);
    }
    argNames.add(name);
    properties[name] = schema;
    if (isRequired) required.push(name);
  };

  for (const [key, p] of merged) {
    const location = key.slice(0, key.indexOf(":"));
    const name = p.name as string;
    if (location === "cookie") {
      throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", `cookie parameters are unsupported: ${name}`);
    }
    if (p.content !== undefined) {
      throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", `parameter content is unsupported: ${name}`);
    }
    const schema = resolveSchema(p.schema ?? {}, resolver, 0).schema;
    const isRequired = p.required === true;
    if (location === "path") {
      pathByName.set(name, { name, location, required: true, schema, ...parameterStyle(location, p, schema, operationId) });
      addArg(name, schema, true);
    } else if (location === "query") {
      queryParams.push({ name, location, required: isRequired, schema, ...parameterStyle(location, p, schema, operationId) });
      addArg(name, schema, isRequired);
    } else if (location === "header") {
      headerParams.push({ name, location, required: isRequired, schema, ...parameterStyle(location, p, schema, operationId) });
      addArg(name, schema, isRequired);
    }
  }
  const pathParams = templateNames.map((name) => pathByName.get(name) as CompiledParameter);

  let bodyParam: CompiledOperation["bodyParam"];
  const requestBody = operation.requestBody;
  if (requestBody !== undefined) {
    if (typeof requestBody !== "object" || requestBody === null) {
      throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", `requestBody of ${operationId} is invalid`);
    }
    const rb = requestBody as Record<string, unknown>;
    const content = rb.content;
    if (typeof content !== "object" || content === null) {
      throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", `requestBody of ${operationId} has no content`);
    }
    const mediaName = pickJsonMedia(content as Record<string, unknown>);
    if (!mediaName) {
      throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", `requestBody of ${operationId} has no application/json content`);
    }
    const media = (content as Record<string, unknown>)[mediaName];
    const schema = resolveSchema(
      typeof media === "object" && media !== null ? ((media as Record<string, unknown>).schema ?? {}) : {},
      resolver,
      0,
    ).schema;
    const name = "body";
    addArg(name, schema, rb.required === true);
    bodyParam = { name, schema, required: rb.required === true };
  }

  const parameters: JsonObject = {
    type: "object",
    properties: properties as JsonObject,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
  if (jsonBytes(parameters) > limits.maxSchemaBytes) {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_SCHEMA_BOUNDS", `schema exceeds maxSchemaBytes (${limits.maxSchemaBytes})`);
  }

  const summary = typeof operation.summary === "string" ? operation.summary : "";
  const description = typeof operation.description === "string" ? operation.description : "";
  const full = [summary, description].filter(Boolean).join("\n\n");

  const paginatable = pagination !== undefined && queryParams.some((p) => p.name === pagination.pageParam);

  return {
    toolName,
    operationId,
    method,
    path,
    pathParams,
    queryParams,
    headerParams,
    bodyParam,
    parameters,
    description: full.slice(0, MAX_DESCRIPTION_BYTES),
    effect: effectForMethod(method),
    security: operation.security === undefined ? documentSecurity : readSecurity(doc, operation.security, `security of ${operationId}`),
    paginatable,
    responseHeaders: declaredResponseHeaders(doc, operation.responses),
  };
}

export function compileOpenApiDocument(input: {
  readonly document: string | JsonObject;
  readonly operations: readonly string[];
  readonly server: string;
  readonly limits: ResolvedOpenApiLimits;
  readonly pagination?: OpenApiPagination;
  /** With it, an operation that fails to compile is skipped and reported; without it, the first error throws. */
  readonly onOperationError?: (operationId: string, error: unknown) => void;
}): readonly CompiledOperation[] {
  const { limits } = input;
  const doc = toSupportedDialect(parseDocument(input.document, limits.maxDocumentBytes));
  const pinned = validateServerUrl(input.server, "server");
  assertServers(doc.servers, pinned, "document servers");
  const paths = doc.paths;
  if (typeof paths !== "object" || paths === null || Array.isArray(paths)) {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS", "document paths must be an object");
  }
  if (input.operations.length > limits.maxOperations) {
    throw new OpenApiToolError("ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS", "operations allow-list exceeds maxOperations");
  }

  const documentSecurity = readSecurity(doc, doc.security, "document security");

  const byId = new Map<string, OperationRef>();
  for (const [path, pathItemValue] of Object.entries(paths)) {
    if (typeof pathItemValue !== "object" || pathItemValue === null) continue;
    const pathItem = pathItemValue as Record<string, unknown>;
    assertServers(pathItem.servers, pinned, `servers for path ${path}`);
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method];
      if (typeof operation !== "object" || operation === null) continue;
      const op = operation as Record<string, unknown>;
      const operationId = op.operationId;
      if (typeof operationId !== "string" || !operationId) continue;
      if (byId.has(operationId)) {
        throw new OpenApiToolError("ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS", `duplicate operationId: ${operationId}`);
      }
      byId.set(operationId, { method: method.toUpperCase(), path, operation: op, pathItem });
    }
  }

  const compiled: CompiledOperation[] = [];
  const usedNames = new Set<string>();
  for (const operationId of input.operations) {
    const ref = byId.get(operationId);
    if (!ref) throw new OpenApiToolError("ERR_PRISM_OPENAPI_OPERATION_UNKNOWN", `operationId not present in document: ${operationId}`);
    let operation: CompiledOperation;
    try {
      operation = compileOperation(ref, doc, pinned, limits, documentSecurity, input.pagination);
    } catch (error) {
      if (input.onOperationError === undefined) throw error;
      input.onOperationError(operationId, error);
      continue;
    }
    if (usedNames.has(operation.toolName)) {
      throw new OpenApiToolError("ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS", `tool name collision after sanitization: ${operation.toolName}`);
    }
    usedNames.add(operation.toolName);
    compiled.push(operation);
  }
  return compiled;
}
