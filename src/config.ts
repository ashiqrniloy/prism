import type { JsonObject, JsonValue } from "./contracts.js";
import { assertSafeKey, isPlainObject, mergeJson } from "./json-safe.js";

export interface ConfigLoadContext {
  readonly signal?: AbortSignal;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ConfigProvider {
  readonly name: string;
  load(context?: ConfigLoadContext): Promise<JsonObject | undefined> | JsonObject | undefined;
}

export interface ConfigLayer {
  readonly name: string;
  readonly config: JsonObject;
}

export function isJsonObject(value: unknown): value is JsonObject {
  return isPlainObject(value) && isJsonValue(value) && isSafeJsonValue(value);
}

export function assertJsonObject(value: unknown, label = "value"): asserts value is JsonObject {
  if (!isPlainObject(value) || !isJsonValue(value)) throw new Error(`${label} must be a JSON object`);
  assertSafeJsonValue(value, label);
}

export async function loadConfigLayers(providers: readonly ConfigProvider[], context?: ConfigLoadContext): Promise<ConfigLayer[]> {
  const layers: ConfigLayer[] = [];
  for (const provider of providers) {
    const config = await provider.load(context);
    if (config !== undefined) {
      assertJsonObject(config, `config provider ${provider.name}`);
      layers.push({ name: provider.name, config });
    }
  }
  return layers;
}

export function mergeConfigLayers(layers: readonly ConfigLayer[]): JsonObject {
  let merged: JsonObject = {};
  for (const layer of layers) {
    assertJsonObject(layer.config, `config layer ${layer.name}`);
    merged = mergeJson(merged, layer.config);
  }
  return merged;
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null) return true;
  if (typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (isPlainObject(value)) return Object.values(value).every(isJsonValue);
  return false;
}

function isSafeJsonValue(value: JsonValue): boolean {
  try {
    assertSafeJsonValue(value, "value");
    return true;
  } catch {
    return false;
  }
}

function assertSafeJsonValue(value: JsonValue, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => {
      assertSafeJsonValue(entry, `${path}[${index}]`);
    });
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    assertSafeKey(key, childPath);
    assertSafeJsonValue(entry, childPath);
  }
}
