import type { JsonObject, JsonValue } from "../contracts.js";
import { cloneJson, isPlainObject, isSafeKey } from "../json-safe.js";
import { PackageLoadError } from "./errors.js";

/**
 * The JSON Schema keyword subset package config may use (plan 146 Task 1(c)), derived from the
 * config shapes of the Part B conversions. Anything else is rejected, never silently ignored.
 * `additionalProperties` defaults to `false`, so an undeclared key fails closed.
 */
export interface JsonSchema {
  readonly type?: "string" | "number" | "integer" | "boolean" | "object" | "array" | "null";
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | JsonSchema;
  readonly items?: JsonSchema;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly enum?: readonly JsonValue[];
  readonly const?: JsonValue;
  readonly default?: JsonValue;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly oneOf?: readonly JsonSchema[];
  readonly anyOf?: readonly JsonSchema[];
  readonly description?: string;
  readonly title?: string;
  /** The field holds a credential: only an `env:` or `keyring:` ref is accepted, never a literal. */
  readonly "x-prism-secret"?: boolean;
  /** Documentation only: `contract` is frozen at API level 1, `tuning` may change in a minor version. Ignored by validation. */
  readonly "x-prism-stability"?: "contract" | "tuning";
  /**
   * The key grants authority (roots, allow-lists, approval modes, guards, commands, storage locations): only host,
   * code, or user scope may set it, never the project manifest (`config_scope_denied`). Allowed only on a direct child
   * of the root `properties`.
   */
  readonly "x-prism-authority"?: boolean;
  /** Documentation only: sample values. `packageConformance` uses `examples[0]` for an `x-prism-authority` key with no `default`. */
  readonly examples?: readonly unknown[];
}

export type SchemaErrorRule =
  | "type"
  | "enum"
  | "const"
  | "range"
  | "length"
  | "pattern"
  | "required"
  | "shape"
  | "unknown_key"
  | "secret"
  | "not_json";

/** One violation. The message names the rule, never the value. */
export interface SchemaError {
  readonly path: string;
  readonly message: string;
  readonly rule: SchemaErrorRule;
}

export interface SchemaResult {
  readonly ok: boolean;
  /** The value with defaults applied. Undefined when `ok` is false. */
  readonly value: JsonValue | undefined;
  readonly errors: readonly SchemaError[];
}

/** Accepted secret refs (roadmap §2.6): `env:NAME` or `keyring:name`. */
export const SECRET_REF = /^(env|keyring):[A-Za-z0-9_.\-/]+$/;

const MAX_PATTERN_LENGTH = 256;
const MAX_PATTERN_INPUT = 4096;
const MAX_SCHEMA_DEPTH = 32;
const MAX_VALUE_DEPTH = 64;
const MAX_ERRORS = 20;
const MAX_TOOL_ERRORS = 8;

const SUPPORTED_KEYWORDS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "minItems",
  "maxItems",
  "enum",
  "const",
  "default",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "pattern",
  "oneOf",
  "anyOf",
  "description",
  "title",
  "x-prism-secret",
  "x-prism-stability",
  "x-prism-authority",
  "examples",
]);
const TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);

interface Node {
  readonly schema: JsonSchema;
  readonly properties: ReadonlyMap<string, Node>;
  readonly additional: boolean | Node;
  readonly items: Node | undefined;
  readonly oneOf: readonly Node[] | undefined;
  readonly anyOf: readonly Node[] | undefined;
  readonly regex: RegExp | undefined;
  /** Tool-argument mode (plan 226 Task 2): lenient about the schema, no defaults, no secrets, fewer errors. */
  readonly tolerant: boolean;
}

/** Compile state for tolerant mode: keywords the subset ignores, and one node per schema object (a shared subschema compiles once). */
interface TolerantMode {
  readonly skipped: Set<string>;
  readonly nodes: Map<object, Node>;
}

/** Keywords that never change what validates, so ignoring them is not worth a status note. */
function isSilentKeyword(keyword: string): boolean {
  return keyword.startsWith("x-") || keyword.startsWith("$") || SILENT_KEYWORDS.has(keyword);
}
const SILENT_KEYWORDS = new Set(["examples", "deprecated", "readOnly", "writeOnly"]);

/** Matches anything: what a subschema the subset cannot read compiles to in tolerant mode. */
function permissiveNode(): Node {
  return {
    schema: {},
    properties: new Map(),
    additional: true,
    items: undefined,
    oneOf: undefined,
    anyOf: undefined,
    regex: undefined,
    tolerant: true,
  };
}

/** Each schema object is checked and compiled at most once. */
const compiled = new WeakMap<object, Node>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pointer(parent: string, key: string | number): string {
  return `${parent}/${String(key).replace(/~/g, "~0").replace(/\//g, "~1")}`;
}

function unsupported(path: string, message: string): never {
  throw new PackageLoadError("config_schema_unsupported", `Config schema ${path || "/"}: ${message}`, { path: path || "/" });
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

interface PatternGroup {
  /** The body holds an unbounded quantifier (`*`, `+`, `{n,}`), directly or in a nested group. */
  unbounded: boolean;
  /** The body holds an alternation, directly or in a nested group. */
  alternation: boolean;
  /** The body holds any quantifier. */
  quantified: boolean;
  readonly lookbehind: boolean;
}

/** Reads a quantifier at `at`: its kind and the index after it (a trailing lazy `?` included). */
function readQuantifier(source: string, at: number): { readonly kind: "none" | "bounded" | "unbounded"; readonly end: number } {
  const c = source[at];
  let kind: "none" | "bounded" | "unbounded" = "none";
  let end = at;
  if (c === "*" || c === "+") {
    kind = "unbounded";
    end = at + 1;
  } else if (c === "?") {
    kind = "bounded";
    end = at + 1;
  } else if (c === "{") {
    const match = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(at, at + 24));
    if (match) {
      kind = match[2] !== undefined && match[3] === "" ? "unbounded" : "bounded";
      end = at + match[0].length;
    }
  }
  if (kind !== "none" && source[end] === "?") end += 1;
  return { kind, end };
}

/**
 * True when a regular expression's shape cannot backtrack exponentially (plan 256 Task 6). One
 * linear scan rejects: a group under an unbounded quantifier whose body holds an unbounded quantifier
 * or an alternation; a backreference (`\1`…`\9`, `\k<…>`); a lookbehind holding a quantifier. Meant
 * for sources that already compile with the `u` flag.
 */
export function isLinearPattern(source: string): boolean {
  const stack: PatternGroup[] = [{ unbounded: false, alternation: false, quantified: false, lookbehind: false }];
  let i = 0;
  while (i < source.length) {
    const top = stack[stack.length - 1] as PatternGroup;
    const c = source[i];
    if (c === "(") {
      const lookbehind = source.startsWith("(?<=", i) || source.startsWith("(?<!", i);
      stack.push({ unbounded: false, alternation: false, quantified: false, lookbehind });
      i += 1;
      continue;
    }
    if (c === "|") {
      top.alternation = true;
      i += 1;
      continue;
    }
    if (c === ")") {
      if (stack.length === 1) return false;
      stack.pop();
      const parent = stack[stack.length - 1] as PatternGroup;
      const quantifier = readQuantifier(source, i + 1);
      if (top.lookbehind && top.quantified) return false;
      if (quantifier.kind === "unbounded" && (top.unbounded || top.alternation)) return false;
      parent.unbounded ||= top.unbounded || quantifier.kind === "unbounded";
      parent.alternation ||= top.alternation;
      parent.quantified ||= top.quantified || quantifier.kind !== "none";
      i = quantifier.end;
      continue;
    }
    if (c === "\\") {
      const next = source[i + 1] ?? "";
      if ((next >= "1" && next <= "9") || (next === "k" && source[i + 2] === "<")) return false;
      i += 2;
    } else if (c === "[") {
      i += 1;
      while (i < source.length && source[i] !== "]") i += source[i] === "\\" ? 2 : 1;
      i += 1;
    } else {
      i += 1;
    }
    const quantifier = readQuantifier(source, i);
    if (quantifier.kind === "unbounded") top.unbounded = true;
    if (quantifier.kind !== "none") top.quantified = true;
    i = quantifier.end;
  }
  return stack.length === 1;
}

/** Checks and compiles a schema once. Throws `config_schema_unsupported` outside the supported subset. */
export function assertJsonSchemaSupported(schema: JsonSchema): void {
  compile(schema, "", 0);
}

function compile(schema: unknown, path: string, depth: number, mode?: TolerantMode): Node {
  if (mode) {
    // Tolerant: a subschema the subset cannot read accepts anything; the rest of the schema still checks.
    if (!isPlainObject(schema)) {
      mode.skipped.add("non-object schema");
      return permissiveNode();
    }
    const known = mode.nodes.get(schema);
    if (known) return known;
    let node: Node;
    try {
      node = compileObject(schema, path, depth, mode);
    } catch (error) {
      mode.skipped.add(error instanceof PackageLoadError ? error.message.replace(/^Config schema [^:]*: /, "") : "unreadable schema");
      node = permissiveNode();
    }
    mode.nodes.set(schema, node);
    return node;
  }
  if (!isPlainObject(schema)) unsupported(path, "a schema must be an object");
  const cached = compiled.get(schema);
  if (cached) return cached;
  return compileObject(schema, path, depth, undefined);
}

function compileObject(schema: Record<string, unknown>, path: string, depth: number, mode: TolerantMode | undefined): Node {
  if (depth > MAX_SCHEMA_DEPTH) unsupported(path, "schema is nested too deeply");
  for (const keyword of Object.keys(schema)) {
    if (SUPPORTED_KEYWORDS.has(keyword)) continue;
    if (!mode) unsupported(path, `keyword "${keyword}" is not supported`);
    if (!isSilentKeyword(keyword)) mode.skipped.add(`keyword "${keyword}" is not supported`);
  }
  const s = schema as JsonSchema & Record<string, unknown>;
  if (s.type !== undefined && !(typeof s.type === "string" && TYPES.has(s.type))) {
    unsupported(path, '"type" must be one of string, number, integer, boolean, object, array, null');
  }
  for (const keyword of ["minItems", "maxItems", "minLength", "maxLength"] as const) {
    if (s[keyword] !== undefined && !isCount(s[keyword])) unsupported(path, `"${keyword}" must be a non-negative integer`);
  }
  for (const keyword of ["minimum", "maximum"] as const) {
    if (s[keyword] !== undefined && !isFiniteNumber(s[keyword])) unsupported(path, `"${keyword}" must be a finite number`);
  }
  for (const keyword of ["description", "title"] as const) {
    if (s[keyword] !== undefined && typeof s[keyword] !== "string") unsupported(path, `"${keyword}" must be a string`);
  }
  if (s.enum !== undefined && !(Array.isArray(s.enum) && s.enum.length > 0)) unsupported(path, '"enum" must be a non-empty array');
  if (s.required !== undefined && !(Array.isArray(s.required) && s.required.every((entry) => typeof entry === "string"))) {
    unsupported(path, '"required" must be an array of strings');
  }
  if ("const" in s && s.const === undefined) unsupported(path, '"const" must be a JSON value');
  const secret = s["x-prism-secret"];
  const stability = s["x-prism-stability"];
  if (!mode) {
    if (secret !== undefined && typeof secret !== "boolean") unsupported(path, '"x-prism-secret" must be a boolean');
    if (secret === true && s.type !== undefined && s.type !== "string") unsupported(path, 'a secret field must be of type "string"');
    if (stability !== undefined && stability !== "contract" && stability !== "tuning") {
      unsupported(path, '"x-prism-stability" must be "contract" or "tuning"');
    }
    if (s["x-prism-authority"] !== undefined && typeof s["x-prism-authority"] !== "boolean") {
      unsupported(path, '"x-prism-authority" must be a boolean');
    }
    if (s.examples !== undefined && !Array.isArray(s.examples)) unsupported(path, '"examples" must be an array');
  }

  let regex: RegExp | undefined;
  if (s.pattern !== undefined) {
    if (typeof s.pattern !== "string" || s.pattern.length > MAX_PATTERN_LENGTH) {
      unsupported(path, `"pattern" must be a string of at most ${MAX_PATTERN_LENGTH} characters`);
    }
    try {
      regex = new RegExp(s.pattern, "u");
    } catch {
      unsupported(path, '"pattern" is not a valid regular expression');
    }
    // Tool schemas come from packages and MCP servers: a pattern that can backtrack exponentially
    // would block the event loop, so only that keyword is dropped (plan 256 Task 6).
    if (mode && !isLinearPattern(s.pattern)) {
      mode.skipped.add(`pattern ignored: may backtrack (${path || "/"}: ${JSON.stringify(s.pattern)})`);
      regex = undefined;
    }
  }

  const properties = new Map<string, Node>();
  if (s.properties !== undefined) {
    if (!isPlainObject(s.properties)) unsupported(path, '"properties" must be an object');
    for (const [key, child] of Object.entries(s.properties)) {
      if (!mode && !isSafeKey(key)) unsupported(pointer(path, key), `property name "${key}" is not allowed`);
      properties.set(key, compile(child, pointer(pointer(path, "properties"), key), depth + 1, mode));
    }
  }
  // Package config closes objects by default; tool arguments follow JSON Schema, where absent means open.
  let additional: boolean | Node = mode !== undefined;
  if (s.additionalProperties !== undefined) {
    additional =
      typeof s.additionalProperties === "boolean"
        ? s.additionalProperties
        : compile(s.additionalProperties, pointer(path, "additionalProperties"), depth + 1, mode);
  }
  const items = s.items === undefined ? undefined : compile(s.items, pointer(path, "items"), depth + 1, mode);
  const branches = (keyword: "oneOf" | "anyOf"): readonly Node[] | undefined => {
    const list = s[keyword];
    if (list === undefined) return undefined;
    if (!Array.isArray(list) || list.length === 0) unsupported(path, `"${keyword}" must be a non-empty array of schemas`);
    return list.map((branch, index) => compile(branch, pointer(pointer(path, keyword), index), depth + 1, mode));
  };
  const node: Node = {
    schema: s,
    properties,
    additional,
    items,
    oneOf: branches("oneOf"),
    anyOf: branches("anyOf"),
    regex,
    tolerant: mode !== undefined,
  };
  if (mode) return node;
  compiled.set(schema, node);

  // A declared default must itself satisfy the schema, or it would reach `setup` unvalidated.
  if ("default" in s) {
    const check = run(node, s.default as JsonValue, path, []);
    if (check.errors.length > 0) unsupported(path, '"default" does not satisfy its own schema');
  }
  return node;
}

function kindOf(value: JsonValue): "null" | "array" | "object" | "string" | "number" | "boolean" {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value as "object" | "string" | "number" | "boolean";
}

function jsonEqual(a: JsonValue, b: JsonValue): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((entry, index) => jsonEqual(entry, b[index] as JsonValue));
  if (isRecord(a) && isRecord(b) && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key] as JsonValue, b[key] as JsonValue))
    );
  }
  return false;
}

/**
 * Returns a normalised JSON copy of `value`, or the first non-JSON finding. A function, symbol,
 * bigint, non-finite number, class instance, cycle, or unsafe key (`__proto__`) is not JSON. An
 * `undefined` object property counts as absent, matching `JSON.stringify`.
 */
export function toJsonValue(value: unknown, path = "", depth = 0): { readonly value: JsonValue } | { readonly error: SchemaError } {
  const bad = (message: string) => ({ error: { path: path || "/", message, rule: "not_json" as const } });
  if (depth > MAX_VALUE_DEPTH) return bad("is nested too deeply or cyclic");
  if (value === null || typeof value === "string" || typeof value === "boolean") return { value };
  if (typeof value === "number") return Number.isFinite(value) ? { value } : bad("is not a finite number");
  if (Array.isArray(value)) {
    const out: JsonValue[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const entry = toJsonValue(value[index], pointer(path, index), depth + 1);
      if ("error" in entry) return entry;
      out.push(entry.value);
    }
    return { value: out };
  }
  if (isPlainObject(value)) {
    const out: Record<string, JsonValue> = {};
    for (const [key, raw] of Object.entries(value)) {
      if (!isSafeKey(key)) return { error: { path: pointer(path, key), message: `key "${key}" is not allowed`, rule: "not_json" } };
      if (raw === undefined) continue;
      const entry = toJsonValue(raw, pointer(path, key), depth + 1);
      if ("error" in entry) return entry;
      out[key] = entry.value;
    }
    return { value: out };
  }
  return bad("is not JSON (functions and class instances cannot be config)");
}

interface RunResult {
  readonly value: JsonValue;
  readonly errors: SchemaError[];
}

function run(node: Node, input: JsonValue, path: string, errors: SchemaError[]): RunResult {
  const s = node.schema;
  const maxErrors = node.tolerant ? MAX_TOOL_ERRORS : MAX_ERRORS;
  const failAt = (rule: SchemaErrorRule, at: string, message: string) => {
    if (errors.length < maxErrors) errors.push({ path: at || "/", message, rule });
  };
  const fail = (rule: SchemaErrorRule, message: string) => failAt(rule, path, message);
  let value = input;
  const kind = kindOf(value);
  if (s.type !== undefined) {
    const ok = s.type === "integer" ? kind === "number" && Number.isInteger(value) : s.type === kind;
    if (!ok) {
      fail("type", `must be of type ${s.type}`);
      return { value, errors };
    }
  }
  if (s.enum !== undefined && !s.enum.some((option) => jsonEqual(option, value))) fail("enum", "must be one of the allowed values");
  if ("const" in s && !jsonEqual(s.const as JsonValue, value)) fail("const", "must equal the required constant");

  if (typeof value === "string") {
    if (s.minLength !== undefined && value.length < s.minLength) fail("length", `must be at least ${s.minLength} characters`);
    if (s.maxLength !== undefined && value.length > s.maxLength) fail("length", `must be at most ${s.maxLength} characters`);
    if (node.regex) {
      if (value.length > MAX_PATTERN_INPUT) fail("pattern", `is too long to match a pattern (limit ${MAX_PATTERN_INPUT} characters)`);
      else if (!node.regex.test(value)) fail("pattern", "does not match the required pattern");
    }
    if (!node.tolerant && s["x-prism-secret"] === true && !SECRET_REF.test(value))
      fail("secret", "must be an env: or keyring: reference, not a literal value");
  } else if (typeof value === "number") {
    if (s.minimum !== undefined && value < s.minimum) fail("range", `must be at least ${s.minimum}`);
    if (s.maximum !== undefined && value > s.maximum) fail("range", `must be at most ${s.maximum}`);
  } else if (Array.isArray(value)) {
    if (s.minItems !== undefined && value.length < s.minItems) fail("length", `must have at least ${s.minItems} items`);
    if (s.maxItems !== undefined && value.length > s.maxItems) fail("length", `must have at most ${s.maxItems} items`);
    const itemNode = node.items;
    if (itemNode) value = value.map((entry, index) => run(itemNode, entry, pointer(path, index), errors).value);
  } else if (isRecord(value)) {
    // A node that only composes branches (`oneOf`/`anyOf`) declares no object shape of its own. Its
    // empty property map must not reject every key as unknown before the branches run, so the shape
    // keywords apply only when the node actually constrains an object.
    const constrainsObject =
      s.type === "object" || s.properties !== undefined || s.additionalProperties !== undefined || s.required !== undefined;
    if (constrainsObject) {
      const source = value as Record<string, JsonValue>;
      // Tolerant mode only checks: the tool receives its original arguments, so nothing is rebuilt or defaulted.
      const out: Record<string, JsonValue> | undefined = node.tolerant ? undefined : {};
      for (const key of Object.keys(source)) {
        const entry = source[key] as JsonValue;
        const declared = node.properties.get(key);
        if (declared) {
          const checked = run(declared, entry, pointer(path, key), errors).value;
          if (out) out[key] = checked;
        } else if (node.additional === true) {
          if (out) out[key] = entry;
        } else if (node.additional === false) {
          if (node.tolerant) failAt("unknown_key", pointer(path, key), "is not allowed");
          else fail("unknown_key", `unknown key "${key}"`);
        } else {
          const checked = run(node.additional, entry, pointer(path, key), errors).value;
          if (out) out[key] = checked;
        }
      }
      if (out) {
        for (const [key, declared] of node.properties) {
          if (Object.hasOwn(source, key)) continue;
          if ("default" in declared.schema) out[key] = cloneJson(declared.schema.default as JsonValue);
          else if (declared.properties.size > 0) {
            // A nested object materialises only when a default exists below it.
            const nested = schemaDefaults(declared.schema);
            if (Object.keys(nested).length > 0) out[key] = nested;
          }
        }
      }
      for (const key of s.required ?? []) if (!Object.hasOwn(out ?? source, key)) failAt("required", pointer(path, key), "is required");
      if (out) value = out;
    }
  }

  if (node.oneOf) {
    const matches = node.oneOf.map((branch) => run(branch, value, path, [])).filter((result) => result.errors.length === 0);
    if (matches.length === 1) value = (matches[0] as RunResult).value;
    else fail("shape", matches.length === 0 ? "does not match any allowed shape" : "matches more than one allowed shape");
  }
  if (node.anyOf) {
    const match = node.anyOf.map((branch) => run(branch, value, path, [])).find((result) => result.errors.length === 0);
    if (match) value = match.value;
    else fail("shape", "does not match any allowed shape");
  }
  return { value, errors };
}

/**
 * Validates `value` against `schema` and returns it with defaults applied. Errors carry a JSON
 * pointer and the failed rule, never the offending value. A schema outside the supported subset
 * throws `PackageLoadError` `config_schema_unsupported`.
 */
export function validateJsonSchema(schema: JsonSchema, value: unknown): SchemaResult {
  const node = compile(schema, "", 0);
  const json = toJsonValue(value);
  if ("error" in json) return { ok: false, value: undefined, errors: [json.error] };
  const errors: SchemaError[] = [];
  const result = run(node, json.value, "", errors);
  return errors.length === 0 ? { ok: true, value: result.value, errors } : { ok: false, value: undefined, errors };
}

const authorityCache = new WeakMap<object, readonly string[]>();

/** Fails `config_schema_unsupported` on any `x-prism-authority` under `schema`: provenance is per top-level key. */
function assertNoNestedAuthority(schema: unknown, path: string, depth: number): void {
  if (!isPlainObject(schema) || depth > MAX_SCHEMA_DEPTH) return;
  if ("x-prism-authority" in schema) {
    unsupported(path, '"x-prism-authority" is allowed only on a top-level config property');
  }
  const s = schema as Record<string, unknown>;
  if (isPlainObject(s.properties)) {
    for (const [key, child] of Object.entries(s.properties))
      assertNoNestedAuthority(child, pointer(pointer(path, "properties"), key), depth + 1);
  }
  assertNoNestedAuthority(s.additionalProperties, pointer(path, "additionalProperties"), depth + 1);
  assertNoNestedAuthority(s.items, pointer(path, "items"), depth + 1);
  for (const keyword of ["oneOf", "anyOf"] as const) {
    const list = s[keyword];
    if (!Array.isArray(list)) continue;
    for (const [index, branch] of list.entries()) assertNoNestedAuthority(branch, pointer(pointer(path, keyword), index), depth + 1);
  }
}

/**
 * The top-level config keys a package schema marks `"x-prism-authority": true`. The position check walks the raw
 * schema, not the compiled-node cache (a shared subschema compiles once, whatever its position). A marker anywhere
 * but a direct child of the root `properties` throws `PackageLoadError` `config_schema_unsupported`.
 */
export function configAuthorityKeys(schema: JsonSchema): readonly string[] {
  const cached = authorityCache.get(schema);
  if (cached) return cached;
  if ("x-prism-authority" in schema) unsupported("", '"x-prism-authority" is allowed only on a top-level config property');
  const keys: string[] = [];
  const s = schema as Record<string, unknown>;
  for (const [key, child] of Object.entries(schema.properties ?? {})) {
    if (!isPlainObject(child)) continue;
    const { "x-prism-authority": marked, ...rest } = child;
    if (marked !== undefined && typeof marked !== "boolean")
      unsupported(pointer("/properties", key), '"x-prism-authority" must be a boolean');
    if (marked === true) keys.push(key);
    assertNoNestedAuthority(rest, pointer("/properties", key), 1);
  }
  for (const keyword of ["additionalProperties", "items", "oneOf", "anyOf"] as const)
    assertNoNestedAuthority({ [keyword]: s[keyword] }, "", 0);
  const frozen = Object.freeze(keys);
  authorityCache.set(schema, frozen);
  return frozen;
}

/** The defaults a schema declares, as a config object (`{}` when it declares none). */
export function schemaDefaults(schema: JsonSchema): JsonObject {
  const node = compile(schema, "", 0);
  const out: Record<string, JsonValue> = {};
  for (const [key, declared] of node.properties) {
    if ("default" in declared.schema) out[key] = cloneJson(declared.schema.default as JsonValue);
    else if (declared.properties.size > 0) {
      const nested = schemaDefaults(declared.schema);
      if (Object.keys(nested).length > 0) out[key] = nested;
    }
  }
  return out;
}

/** A tool `parameters` schema compiled in tolerant mode. */
export interface CompiledToolSchema {
  /** Keywords and values the kernel subset ignored, deduplicated. Empty when the whole schema was understood. */
  readonly skipped: readonly string[];
  /** One entry per failing path, at most 8. Never carries an argument value. */
  validate(args: unknown): readonly SchemaError[];
}

const compiledToolSchemas = new WeakMap<object, CompiledToolSchema>();

/**
 * Compiles a tool's `parameters` once for argument checking (plan 226 Task 2). Unlike
 * {@link validateJsonSchema} this never throws: a keyword outside the subset is ignored, a subschema
 * with unreadable values accepts anything, and a root that is not an object accepts anything. It
 * applies no defaults, ignores `x-prism-secret`, treats an absent `additionalProperties` as open, and
 * stops at 8 errors. Package config validation stays strict.
 */
export function compileToolSchema(schema: unknown): CompiledToolSchema {
  const cacheable = typeof schema === "object" && schema !== null;
  const cached = cacheable ? compiledToolSchemas.get(schema) : undefined;
  if (cached) return cached;
  const mode: TolerantMode = { skipped: new Set(), nodes: new Map() };
  let node: Node;
  try {
    node = compile(schema, "", 0, mode);
  } catch {
    mode.skipped.add("unreadable schema");
    node = permissiveNode();
  }
  const result: CompiledToolSchema = {
    skipped: [...mode.skipped],
    validate(args) {
      const errors: SchemaError[] = [];
      try {
        run(node, args as JsonValue, "", errors);
      } catch {
        // A schema that cannot be evaluated must not block a call the tool may accept.
        return [];
      }
      return errors;
    },
  };
  if (cacheable) compiledToolSchemas.set(schema, result);
  return result;
}
