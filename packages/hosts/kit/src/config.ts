import { readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  type CredentialResolver,
  CredentialUnavailableError,
  createEnvRefCredentialResolver,
  type JsonSchema,
  type Secret,
  validateJsonSchema,
} from "@arnilo/prism";
import { HostConfigError, type HostConfigIssue } from "./errors.js";

/** A kernel-subset JSON Schema, optionally carrying a top-level editor `$schema` URI. */
export type HostConfigSchema = JsonSchema & { readonly $schema?: string };

export interface HostConfigDefinitionOptions<T = Record<string, unknown>> {
  /** JSON Schema in the kernel's supported subset. Top-level `"$schema"` is allowed and stripped before validation. */
  readonly schema: HostConfigSchema;
  /** JSON pointers whose non-empty relative string values resolve against the config file's directory. */
  readonly paths?: readonly string[];
  /** Default values deep-merged beneath the parsed file before validation. */
  readonly defaults?: Partial<T> & Readonly<Record<string, unknown>>;
  /** Optional schema title emitted by `writeHostConfigSchema` when `schema.title` is unset. */
  readonly title?: string;
}

export interface HostConfigDefinition<T = Record<string, unknown>> {
  readonly schema: HostConfigSchema;
  readonly paths: readonly string[];
  readonly defaults?: Readonly<Record<string, unknown>>;
  readonly title?: string;
  readonly _type?: T;
}

/** Resolves a `keyring:` secret reference to a plaintext value or `Secret`. */
export type HostConfigSecretRefResolver = (ref: string) => string | Secret | undefined | Promise<string | Secret | undefined>;

export interface LoadHostConfigOptions {
  /** Environment map used for `env:` refs. Default `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Base directory for resolving a relative `file` path. Default `process.cwd()`. */
  readonly cwd?: string;
  /** Resolver for `keyring:` refs. Without one, resolving a `keyring:` ref throws `CredentialUnavailableError`. */
  readonly resolveRef?: HostConfigSecretRefResolver | CredentialResolver;
}

export interface HostConfigSecrets {
  /** Resolves the secret ref stored at `pointer`. Returns `undefined` when an optional secret field is absent. */
  resolve(pointer: string): Promise<string | undefined>;
  /** Frozen list of present JSON pointers marked `"x-prism-secret": true` in the schema. */
  readonly pointers: readonly string[];
}

export interface LoadedHostConfig<T> {
  readonly config: T;
  readonly file: string;
  readonly secrets: HostConfigSecrets;
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (UNSAFE_KEYS.has(key)) continue;
      out[key] = cloneValue(value[key]);
    }
    return out;
  }
  return value;
}

function mergeDefaults(defaults: Record<string, unknown>, input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(defaults)) {
    if (UNSAFE_KEYS.has(key)) continue;
    out[key] = cloneValue(defaults[key]);
  }
  for (const key of Object.keys(input)) {
    if (UNSAFE_KEYS.has(key)) continue;
    const incoming = input[key];
    const existing = Object.hasOwn(out, key) ? out[key] : undefined;
    if (isPlainObject(existing) && isPlainObject(incoming)) {
      out[key] = mergeDefaults(existing, incoming);
    } else {
      out[key] = incoming;
    }
  }
  return out;
}

function stripTopLevelSchemaKey(schema: JsonSchema): JsonSchema {
  if (!Object.hasOwn(schema, "$schema")) return schema;
  const copy = { ...(schema as Record<string, unknown>) };
  delete copy.$schema;
  return copy as JsonSchema;
}

function decodePointer(pointer: string): string[] {
  return pointer
    .slice(1)
    .split("/")
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
}

function encodePointer(segments: readonly string[]): string {
  return `/${segments.map((segment) => segment.replaceAll("~", "~0").replaceAll("/", "~1")).join("/")}`;
}

function isArrayIndex(segment: string): boolean {
  return /^(0|[1-9][0-9]*)$/.test(segment);
}

function readAtPointer(root: unknown, pointer: string): unknown {
  if (!pointer.startsWith("/") || pointer.length <= 1) return undefined;
  let current: unknown = root;
  for (const segment of decodePointer(pointer)) {
    if (Array.isArray(current)) {
      if (!isArrayIndex(segment)) return undefined;
      const index = Number(segment);
      if (index < 0 || index >= current.length) return undefined;
      current = current[index];
    } else if (isPlainObject(current)) {
      if (!Object.hasOwn(current, segment)) return undefined;
      current = current[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

function resolvePointerPath(root: unknown, pointer: string, baseDir: string): unknown {
  const segments = decodePointer(pointer);
  if (segments.length === 0) return root;
  const setAt = (node: unknown, depth: number): unknown => {
    const segment = segments[depth] as string;
    const isLeaf = depth === segments.length - 1;
    if (Array.isArray(node)) {
      if (!isArrayIndex(segment)) return node;
      const index = Number(segment);
      if (index < 0 || index >= node.length) return node;
      const current = node[index];
      const next = isLeaf
        ? typeof current === "string" && current.length > 0 && !isAbsolute(current)
          ? resolve(baseDir, current)
          : current
        : setAt(current, depth + 1);
      if (next === current) return node;
      const copy = [...node];
      copy[index] = next;
      return copy;
    }
    if (isPlainObject(node)) {
      if (!Object.hasOwn(node, segment)) return node;
      const current = node[segment];
      const next = isLeaf
        ? typeof current === "string" && current.length > 0 && !isAbsolute(current)
          ? resolve(baseDir, current)
          : current
        : setAt(current, depth + 1);
      if (next === current) return node;
      return { ...node, [segment]: next };
    }
    return node;
  };
  return setAt(root, 0);
}

function schemaNodesAt(schema: JsonSchema, segments: readonly string[], depth: number): JsonSchema[] {
  if (depth === segments.length) return [schema];
  const segment = segments[depth] as string;
  const results: JsonSchema[] = [];

  if (schema.properties !== undefined && Object.hasOwn(schema.properties, segment)) {
    const child = schema.properties[segment];
    if (child !== undefined) results.push(...schemaNodesAt(child, segments, depth + 1));
  } else if (typeof schema.additionalProperties === "object" && schema.additionalProperties !== null) {
    results.push(...schemaNodesAt(schema.additionalProperties, segments, depth + 1));
  }

  if (schema.items !== undefined && isArrayIndex(segment)) {
    results.push(...schemaNodesAt(schema.items, segments, depth + 1));
  }

  for (const branch of schema.anyOf ?? []) {
    results.push(...schemaNodesAt(branch, segments, depth));
  }
  for (const branch of schema.oneOf ?? []) {
    results.push(...schemaNodesAt(branch, segments, depth));
  }

  return results;
}

function isSecretSchemaNode(schema: JsonSchema): boolean {
  if ((schema as Record<string, unknown>)["x-prism-secret"] === true) return true;
  if (schema.anyOf?.some(isSecretSchemaNode)) return true;
  if (schema.oneOf?.some(isSecretSchemaNode)) return true;
  return false;
}

function isSecretPointer(schema: JsonSchema, pointer: string): boolean {
  if (!pointer.startsWith("/") || pointer.length <= 1) return false;
  return schemaNodesAt(schema, decodePointer(pointer), 0).some(isSecretSchemaNode);
}

function collectSecretPointers(schema: JsonSchema, value: unknown, segments: readonly string[], out: Set<string>): void {
  if (segments.length > 0 && isSecretSchemaNode(schema) && typeof value === "string") {
    out.add(encodePointer(segments));
  }
  if (Array.isArray(value) && schema.items !== undefined) {
    for (let index = 0; index < value.length; index += 1) {
      collectSecretPointers(schema.items, value[index], [...segments, String(index)], out);
    }
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      const child =
        schema.properties !== undefined && Object.hasOwn(schema.properties, key)
          ? schema.properties[key]
          : typeof schema.additionalProperties === "object" && schema.additionalProperties !== null
            ? schema.additionalProperties
            : undefined;
      if (child !== undefined) {
        collectSecretPointers(child, value[key], [...segments, key], out);
      }
    }
  }
  for (const branch of schema.anyOf ?? []) {
    collectSecretPointers(branch, value, segments, out);
  }
  for (const branch of schema.oneOf ?? []) {
    collectSecretPointers(branch, value, segments, out);
  }
}

/**
 * Defines a typed host configuration validated by the kernel's `validateJsonSchema`.
 * Relative paths are declared by JSON pointer rather than a custom schema keyword.
 */
export function defineHostConfig<T = Record<string, unknown>>(options: HostConfigDefinitionOptions<T>): HostConfigDefinition<T> {
  const paths = options.paths ?? [];
  for (const pointer of paths) {
    if (typeof pointer !== "string" || pointer.length <= 1 || !pointer.startsWith("/")) {
      throw new RangeError(`host config path entry must be a JSON pointer starting with "/": ${String(pointer)}`);
    }
  }
  return Object.freeze({
    schema: options.schema,
    paths: Object.freeze([...paths]),
    ...(options.defaults !== undefined ? { defaults: options.defaults } : {}),
    ...(options.title !== undefined ? { title: options.title } : {}),
  });
}

/**
 * Reads, parses, defaults, validates, and resolves relative paths in a host config file.
 * Secret fields (`"x-prism-secret": true`) keep their `env:` / `keyring:` ref in `config` and are
 * resolved on demand through `secrets.resolve(pointer)`. Errors never include offending values.
 */
export async function loadHostConfig<T>(
  definition: HostConfigDefinition<T>,
  file: string,
  options: LoadHostConfigOptions = {},
): Promise<LoadedHostConfig<T>> {
  const resolvedFile = isAbsolute(file) ? file : resolve(options.cwd ?? process.cwd(), file);

  let raw: string;
  try {
    raw = await readFile(resolvedFile, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const reason = typeof code === "string" ? code : "read failed";
    throw new HostConfigError(resolvedFile, `Failed to read host config ${resolvedFile}: ${reason}`, {
      issues: [{ path: "", rule: "io", message: reason }],
      cause: error,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    // Never include SyntaxError.message: malformed JSON can echo literal secret tokens.
    throw new HostConfigError(resolvedFile, `Invalid host config ${resolvedFile}: invalid JSON`, {
      issues: [{ path: "", rule: "parse", message: "invalid JSON" }],
      cause: error,
    });
  }

  let input: unknown = parsed;
  if (isPlainObject(parsed) && Object.hasOwn(parsed, "$schema")) {
    if (typeof parsed.$schema !== "string") {
      throw new HostConfigError(resolvedFile, `Invalid host config ${resolvedFile}: /$schema must be of type string`, {
        issues: [{ path: "/$schema", rule: "type", message: "must be of type string" }],
      });
    }
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(parsed)) {
      if (key === "$schema" || UNSAFE_KEYS.has(key)) continue;
      copy[key] = parsed[key];
    }
    input = copy;
  }

  const candidate =
    definition.defaults !== undefined && isPlainObject(input)
      ? mergeDefaults(definition.defaults as Record<string, unknown>, input)
      : input;

  const schemaForValidation = stripTopLevelSchemaKey(definition.schema);
  const result = validateJsonSchema(schemaForValidation, candidate);
  if (!result.ok) {
    const issues: HostConfigIssue[] = result.errors.map((error) => ({
      path: error.path,
      rule: error.rule,
      message: error.message,
    }));
    const summary = issues.map((issue) => `${issue.path || "/"} ${issue.message}`).join("; ");
    throw new HostConfigError(resolvedFile, `Invalid host config ${resolvedFile}: ${summary}`, { issues });
  }

  const baseDir = dirname(resolvedFile);
  let resolvedValue: unknown = result.value;
  for (const pointer of definition.paths) {
    resolvedValue = resolvePointerPath(resolvedValue, pointer, baseDir);
  }

  const secretSet = new Set<string>();
  collectSecretPointers(schemaForValidation, resolvedValue, [], secretSet);
  const pointers = Object.freeze([...secretSet]);
  const envResolver = createEnvRefCredentialResolver(options.env);

  const secrets: HostConfigSecrets = Object.freeze({
    pointers,
    async resolve(pointer: string): Promise<string | undefined> {
      if (!isSecretPointer(schemaForValidation, pointer)) {
        throw new HostConfigError(resolvedFile, `Invalid host config ${resolvedFile}: ${pointer} is not a secret field`, {
          issues: [{ path: pointer, rule: "secret", message: "is not a secret field" }],
        });
      }
      const ref = readAtPointer(resolvedValue, pointer);
      if (ref === undefined) return undefined;
      if (typeof ref !== "string") {
        throw new HostConfigError(resolvedFile, `Invalid host config ${resolvedFile}: ${pointer} must be a secret reference string`, {
          issues: [{ path: pointer, rule: "secret", message: "must be a secret reference string" }],
        });
      }
      if (ref.startsWith("env:")) {
        const secret = await envResolver.resolve(ref, {});
        if (!secret?.value) throw new CredentialUnavailableError(ref);
        return secret.value;
      }
      if (ref.startsWith("keyring:")) {
        if (!options.resolveRef) throw new CredentialUnavailableError(ref);
        const found = typeof options.resolveRef === "function" ? await options.resolveRef(ref) : await options.resolveRef.resolve(ref, {});
        const value = typeof found === "string" ? found : found?.value;
        if (!value) throw new CredentialUnavailableError(ref);
        return value;
      }
      throw new HostConfigError(resolvedFile, `Invalid host config ${resolvedFile}: ${pointer} must be an env: or keyring: reference`, {
        issues: [{ path: pointer, rule: "secret", message: "must be an env: or keyring: reference" }],
      });
    },
  });

  return { config: resolvedValue as T, file: resolvedFile, secrets };
}

/** Writes the definition's JSON Schema (with a draft-07 `$schema` marker) to `out` for editors. */
export async function writeHostConfigSchema(definition: HostConfigDefinition<unknown>, out: string): Promise<void> {
  const doc = {
    $schema: "http://json-schema.org/draft-07/schema#",
    ...(definition.title !== undefined && definition.schema.title === undefined ? { title: definition.title } : {}),
    ...stripTopLevelSchemaKey(definition.schema),
  };
  await writeFile(out, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
}
