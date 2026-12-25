import { isRecord } from "@arnilo/prism/util";
import { resolvePointer, SCHEMA_ARRAY_KEYWORDS, SCHEMA_MAP_KEYWORDS, SCHEMA_OBJECT_KEYWORDS } from "./schema-keywords.js";

/**
 * A copy of an OpenAPI 3.0 document whose argument schemas are JSON Schema 2020-12, the dialect
 * OpenAPI 3.1 uses. It visits each schema an operation's arguments can reach (parameters, request
 * bodies, and every internal `$ref` from them) once; the rest of the document is left as it is,
 * because nothing else is compiled. The walk is iterative, so a deeply nested document cannot
 * overflow the stack before `maxSchemaDepth` refuses it.
 */
export function normalizeOpenApi30(document: Record<string, unknown>): Record<string, unknown> {
  const doc = JSON.parse(JSON.stringify(document)) as Record<string, unknown>;
  const pending: unknown[] = argumentSchemas(doc);
  const seen = new Set<object>();
  while (pending.length > 0) {
    const schema = pending.pop();
    if (!isRecord(schema) || seen.has(schema)) continue;
    seen.add(schema);
    if (typeof schema.$ref === "string") {
      // In 3.0 the siblings of a `$ref` are ignored, `nullable` included.
      pending.push(resolvePointer(doc, schema.$ref));
      continue;
    }
    for (const [key, value] of Object.entries(schema)) {
      if (SCHEMA_ARRAY_KEYWORDS.has(key) && Array.isArray(value)) for (const item of value) pending.push(item);
      else if (SCHEMA_MAP_KEYWORDS.has(key) && isRecord(value)) for (const item of Object.values(value)) pending.push(item);
      else if (SCHEMA_OBJECT_KEYWORDS.has(key)) pending.push(value);
    }
    normalizeSchema(schema);
  }
  return doc;
}

/** Every parameter and request-body schema declared under `paths`. */
function argumentSchemas(doc: Record<string, unknown>): unknown[] {
  const schemas: unknown[] = [];
  const parameters = (list: unknown): void => {
    if (Array.isArray(list)) for (const parameter of list) if (isRecord(parameter)) schemas.push(parameter.schema);
  };
  for (const pathItem of isRecord(doc.paths) ? Object.values(doc.paths) : []) {
    if (!isRecord(pathItem)) continue;
    parameters(pathItem.parameters);
    for (const operation of Object.values(pathItem)) {
      if (!isRecord(operation)) continue;
      parameters(operation.parameters);
      const content = isRecord(operation.requestBody) ? operation.requestBody.content : undefined;
      for (const media of isRecord(content) ? Object.values(content) : []) if (isRecord(media)) schemas.push(media.schema);
    }
  }
  return schemas;
}

/** Rewrites one 3.0 Schema Object in place, without its children. */
function normalizeSchema(schema: Record<string, unknown>): void {
  const nullable = schema.nullable === true;
  delete schema.nullable;
  delete schema.example;
  for (const key of Object.keys(schema)) if (key.startsWith("x-")) delete schema[key];
  exclusiveBound(schema, "minimum", "exclusiveMinimum");
  exclusiveBound(schema, "maximum", "exclusiveMaximum");
  if (!nullable) return;
  if (schema.type === undefined) {
    const inner = { ...schema };
    for (const key of Object.keys(schema)) delete schema[key];
    schema.anyOf = [inner, { type: "null" }];
    return;
  }
  const types: unknown[] = Array.isArray(schema.type) ? schema.type : [schema.type];
  schema.type = types.includes("null") ? types : [...types, "null"];
  if (Array.isArray(schema.enum) && !schema.enum.includes(null)) schema.enum = [...schema.enum, null];
}

/** `minimum: 1, exclusiveMinimum: true` → `exclusiveMinimum: 1`; `false`, or a flag without its bound, is dropped. */
function exclusiveBound(
  schema: Record<string, unknown>,
  bound: "minimum" | "maximum",
  flag: "exclusiveMinimum" | "exclusiveMaximum",
): void {
  if (typeof schema[flag] !== "boolean") return;
  const exclusive = schema[flag] === true && typeof schema[bound] === "number";
  if (exclusive) {
    schema[flag] = schema[bound];
    delete schema[bound];
  } else delete schema[flag];
}
