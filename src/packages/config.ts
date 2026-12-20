import type { JsonObject, JsonValue } from "../contracts.js";
import { mergeJson } from "../json-safe.js";
import { PackageLoadError, type PackageLoadErrorCode } from "./errors.js";
import { configAuthorityKeys, type JsonSchema, type SchemaError, schemaDefaults, toJsonValue, validateJsonSchema } from "./schema.js";

/** What config resolution needs from a package definition. */
export interface PackageConfigDefinition {
  readonly name: string;
  readonly config?: JsonSchema;
}

/** The config layers for one package, lowest precedence first (defaults come from the schema). */
export interface PackageConfigLayers {
  /** The manifest layer: the config of an instance `loadManifest` built. */
  readonly manifest?: unknown;
  /** The config a code instance carries (`coding({ root })`). */
  readonly code?: unknown;
  /** `AgentConfig.packageConfig[name]`. */
  readonly host?: unknown;
  /** Per-key scope provenance for manifest keys ("user" | "project"). */
  readonly manifestScopes?: Readonly<Record<string, "user" | "project">>;
  /** Default scope for manifest keys if not in manifestScopes (defaults to "project"). */
  readonly manifestScope?: "user" | "project";
}

export type PackageConfigSource = "default" | "user" | "project" | "code" | "host";

export interface ResolvedPackageConfig {
  /** The merged, validated config with defaults applied. */
  readonly config: JsonObject;
  /** Where each top-level key's value came from. Key names and sources only, never values. */
  readonly sources: Readonly<Record<string, PackageConfigSource>>;
}

/** A package with no schema declares no keys. One shared object, so it compiles once. */
const NO_CONFIG: JsonSchema = { type: "object", properties: {} };

const CODE_BY_RULE: Readonly<Record<SchemaError["rule"], PackageLoadErrorCode>> = {
  type: "config_invalid",
  enum: "config_invalid",
  const: "config_invalid",
  range: "config_invalid",
  length: "config_invalid",
  pattern: "config_invalid",
  required: "config_invalid",
  shape: "config_invalid",
  not_json: "config_invalid",
  unknown_key: "config_unknown_key",
  secret: "secret_literal",
};

function isObject(value: JsonValue): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function layerObject(name: string, label: string, value: unknown): JsonObject {
  if (value === undefined) return {};
  const json = toJsonValue(value);
  if ("error" in json) {
    throw new PackageLoadError(
      "config_invalid",
      `Package ${name} ${label} config${json.error.path === "/" ? "" : ` ${json.error.path}`} ${json.error.message}.`,
      {
        package: name,
        path: json.error.path,
      },
    );
  }
  if (!isObject(json.value))
    throw new PackageLoadError("config_invalid", `Package ${name} ${label} config must be an object.`, { package: name, path: "/" });
  return json.value;
}

/**
 * Resolves one package's config: schema defaults, then the manifest layer, then `packageConfig`,
 * deep-merging objects and replacing arrays, then validates the result. A key the schema marks
 * `x-prism-authority` that the project manifest layer sets fails `config_scope_denied`. Fails closed with a
 * `PackageLoadError` whose message names the path and rule, never the value.
 *
 * A package with no `config` schema accepts no config: any supplied key is `config_unknown_key`.
 */
export function resolvePackageConfig(definition: PackageConfigDefinition, layers: PackageConfigLayers = {}): ResolvedPackageConfig {
  const { name } = definition;
  const manifest = layerObject(name, "manifest", layers.manifest);
  const code = layerObject(name, "code", layers.code);
  const host = layerObject(name, "host", layers.host);
  const schema = definition.config ?? NO_CONFIG;
  if (schema.type !== undefined && schema.type !== "object") {
    throw new PackageLoadError("config_schema_unsupported", `Package ${name} config schema must describe an object.`, {
      package: name,
      path: "/",
    });
  }
  let defaults: JsonObject;
  let authority: readonly string[];
  try {
    defaults = schemaDefaults(schema);
    authority = configAuthorityKeys(schema);
  } catch (error) {
    if (error instanceof PackageLoadError)
      throw new PackageLoadError(error.code, `Package ${name}: ${error.message}`, {
        package: name,
        ...(error.path ? { path: error.path } : {}),
      });
    throw error;
  }
  const merged = mergeJson(mergeJson(mergeJson(defaults, manifest), code), host);
  let result: ReturnType<typeof validateJsonSchema>;
  try {
    result = validateJsonSchema(schema, merged);
  } catch (error) {
    if (error instanceof PackageLoadError)
      throw new PackageLoadError(error.code, `Package ${name}: ${error.message}`, {
        package: name,
        ...(error.path ? { path: error.path } : {}),
      });
    throw error;
  }
  if (!result.ok || result.value === undefined || !isObject(result.value)) {
    const first = result.errors[0] as SchemaError;
    const detail = result.errors.map((error) => `${error.path} ${error.message}`).join("; ");
    throw new PackageLoadError(CODE_BY_RULE[first.rule], `Package ${name} config is invalid: ${detail}.`, {
      package: name,
      path: first.path,
    });
  }
  // Authority keys come only from host, code, or user scope. The rule fires when the project layer sets the key,
  // whatever wins the merge, so a host value for part of an object key cannot launder the project's part.
  for (const key of authority) {
    if (!Object.hasOwn(manifest, key)) continue;
    if ((layers.manifestScopes?.[key] ?? layers.manifestScope ?? "project") !== "project") continue;
    throw new PackageLoadError(
      "config_scope_denied",
      `Package ${name} config key ${key} grants authority and cannot be set by the project manifest.`,
      { package: name, path: `/${key}` },
    );
  }
  const sources: Record<string, PackageConfigSource> = {};
  for (const key of Object.keys(result.value)) {
    sources[key] = Object.hasOwn(host, key)
      ? "host"
      : Object.hasOwn(code, key)
        ? "code"
        : Object.hasOwn(manifest, key)
          ? (layers.manifestScopes?.[key] ?? layers.manifestScope ?? "project")
          : "default";
  }
  return { config: result.value, sources: Object.freeze(sources) };
}
