#!/usr/bin/env bun
/**
 * Plan 219.3 Task 2: the dense leg's pinned local embedders, for the offline screen and gate M-D. Nothing here is
 * product code, and nothing is a repository dependency: Transformers.js (Apache-2.0) is installed from the committed
 * lock (`dense/lock/`) into the bench cache, and each model's files are downloaded once at a pinned revision and
 * checked against their sha256 before every use.
 *
 *   timeout 900 bun scripts/memory-bench/dense/embedders.mjs --install   # runtime + both models into the cache
 *   timeout 60  bun scripts/memory-bench/dense/embedders.mjs --check     # installed and pinned?
 *
 * With a warm cache the screen makes no network call: models load with remote access off, and the run is wrapped in
 * {@link withNoNetwork}. Vectors are cached per embedder under the text's sha256; no text is written to the cache.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const HERE = dirname(new URL(import.meta.url).pathname);
const REPO = join(HERE, "..", "..", "..");
const LOCK = join(HERE, "lock");
export const TRANSFORMERS_VERSION = "4.3.2";

/**
 * The two pinned embedders (owner, 2026-12-05, plan 219.3 Task 2): one small English model and one small multilingual
 * model, both 384 dimensions, both used without a role prefix because the product sends no `input_type` (Task 1).
 * `files` maps each file the model loads to its sha256; a differing file is refused.
 */
export const EMBEDDERS = Object.freeze({
  "en-small": Object.freeze({
    model: "Xenova/bge-small-en-v1.5",
    upstream: "BAAI/bge-small-en-v1.5",
    license: "MIT",
    revision: "ea104dacec62c0de699686887e3f920caeb4f3e3",
    pooling: "cls",
    dimensions: 384,
    maxTokens: 512,
    files: Object.freeze({
      "config.json": "fa73f90bf92c8cace1fbcb709626306f2bdbc9ea3e5b5f94b440df9b6aa56350",
      "tokenizer.json": "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66",
      "tokenizer_config.json": "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3",
      "onnx/model.onnx": "828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35",
    }),
  }),
  "multi-small": Object.freeze({
    model: "Xenova/paraphrase-multilingual-MiniLM-L12-v2",
    upstream: "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
    license: "Apache-2.0",
    revision: "2c4055b12046f11709e9df2c122e59ffbdc2f900",
    pooling: "mean",
    dimensions: 384,
    maxTokens: 128,
    files: Object.freeze({
      "config.json": "05b570bff786faa5c4604152aa16f19f77ed6dfc31e47dd0f3dd987078693ac7",
      "tokenizer.json": "b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441",
      "tokenizer_config.json": "3f5961b9ac86288cccdb97f32fb848d6187c78e1603958c53f3ea1f296b7d8a2",
      "onnx/model.onnx": "185ae63f47e17a7e8d30d0e6a3cde6a6e4b79bc5b81666ecffc279a6856ca113",
    }),
  }),
});
export const EMBEDDER_NAMES = Object.freeze(Object.keys(EMBEDDERS));

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const sha256File = (path) => sha256(readFileSync(path));

/** `<PRISM_BENCH_CACHE or .cache/memory-bench>/219.3`: the runtime, the models and the vector cache. */
export const denseCacheRoot = (env = process.env) => join(env.PRISM_BENCH_CACHE ?? join(REPO, ".cache", "memory-bench"), "219.3");
export const runtimeDir = (env = process.env) => join(denseCacheRoot(env), `embedder-transformers-${TRANSFORMERS_VERSION}`);
export const modelsDir = (env = process.env) => join(runtimeDir(env), "models");
/** A model's files on disk: `<models>/<model>/<revision>/<file>`. */
export const modelFile = (name, file, env = process.env) => {
  const pin = pinOf(name);
  return join(modelsDir(env), pin.model, pin.revision, file);
};

function pinOf(name, pins = EMBEDDERS) {
  const pin = pins[name];
  if (!pin) throw new Error(`DenseEmbedders: unknown embedder ${name} (pinned: ${Object.keys(pins).join(", ")})`);
  return pin;
}

/** The identity a gate record names: model, revision, pooling, dimensions and each file's sha256. */
export function embedderIdentity(name, pins = EMBEDDERS) {
  const pin = pinOf(name, pins);
  return {
    name,
    model: pin.model,
    upstream: pin.upstream,
    license: pin.license,
    revision: pin.revision,
    pooling: pin.pooling,
    dimensions: pin.dimensions,
    maxTokens: pin.maxTokens,
    files: { ...pin.files },
    id: `${pin.model}@${pin.revision}#${sha256(JSON.stringify(pin.files)).slice(0, 12)}`,
  };
}

/** Whether the runtime is installed from the lock, and each file of `name` hashes to its pin. */
export function embedderStatus(name, { env = process.env, pins = EMBEDDERS } = {}) {
  const pin = pinOf(name, pins);
  const runtime = runtimeDir(env);
  const installed = join(runtime, "node_modules", "@huggingface", "transformers", "package.json");
  if (!existsSync(installed)) return { installed: false, reason: `runtime not installed (${runtime}); run dense/embedders.mjs --install` };
  const version = JSON.parse(readFileSync(installed, "utf8")).version;
  if (version !== TRANSFORMERS_VERSION)
    return { installed: false, reason: `transformers ${version} installed, ${TRANSFORMERS_VERSION} pinned` };
  if (sha256File(join(runtime, "package-lock.json")) !== sha256File(join(LOCK, "package-lock.json")))
    return { installed: false, reason: "the installed lock differs from dense/lock/package-lock.json" };
  for (const [file, hash] of Object.entries(pin.files)) {
    const path = join(modelsDir(env), pin.model, pin.revision, file);
    if (!existsSync(path)) return { installed: false, reason: `${name}: ${file} is missing; run dense/embedders.mjs --install` };
    if (sha256File(path) !== hash) return { installed: false, reason: `${name}: ${file} does not hash to its pin` };
  }
  return { installed: true, name, model: pin.model, revision: pin.revision };
}

/** Throws unless `name` is installed and pinned: the screen refuses an embedder whose files differ from the pin. */
export function assertEmbedderPinned(name, options = {}) {
  const status = embedderStatus(name, options);
  if (!status.installed) throw new Error(`DenseEmbedders: ${status.reason}`);
  return status;
}

/** `npm ci --ignore-scripts` from the committed lock into the cache (onnxruntime-node ships its CPU binary). */
export function installRuntime(env = process.env) {
  const dir = runtimeDir(env);
  mkdirSync(dir, { recursive: true });
  for (const file of ["package.json", "package-lock.json"]) cpSync(join(LOCK, file), join(dir, file));
  const result = spawnSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: dir, stdio: "inherit", timeout: 600_000 });
  if (result.status !== 0) throw new Error("DenseEmbedders: npm ci failed");
  return dir;
}

/**
 * Download each pinned file from the Hugging Face hub at its revision into `<models>/<model>/<revision>/`, then
 * verify. `pin: true` writes the observed hashes instead of checking them (used once, when a pin is created).
 */
export async function installModels({ env = process.env, names = EMBEDDER_NAMES, observe = false } = {}) {
  const observed = {};
  for (const name of names) {
    const pin = pinOf(name);
    observed[name] = {};
    for (const file of Object.keys(pin.files)) {
      const path = join(modelsDir(env), pin.model, pin.revision, file);
      if (!existsSync(path)) {
        const url = `https://huggingface.co/${pin.model}/resolve/${pin.revision}/${file}`;
        const response = await fetch(url);
        if (!response.ok) throw new Error(`DenseEmbedders: ${url} answered ${response.status}`);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(`${path}.tmp`, Buffer.from(await response.arrayBuffer()));
        renameSync(`${path}.tmp`, path);
      }
      observed[name][file] = sha256File(path);
    }
  }
  if (!observe) for (const name of names) assertEmbedderPinned(name, { env });
  return observed;
}

// --- the runtime -----------------------------------------------------------------------------------------------------

/**
 * Run `fn` with `fetch` refused: the screen with a warm cache must make no network call. Returns `fn`'s value; the
 * refused attempts are counted on the thrown error and in `calls`.
 */
export async function withNoNetwork(fn) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input) => {
    calls.push(String(input?.url ?? input));
    throw new Error(`DenseEmbedders: network call refused during an offline run (${calls.length})`);
  };
  try {
    const value = await fn();
    if (calls.length) throw new Error(`DenseEmbedders: ${calls.length} network calls were attempted`);
    return value;
  } finally {
    globalThis.fetch = original;
  }
}

/** A vector cache on disk for one embedder: `<cache>/vectors/<id hash>.bin`, keyed by the text's sha256. */
function openVectorCache(identityId, dimensions, env) {
  const path = join(denseCacheRoot(env), "vectors", `${sha256(identityId).slice(0, 16)}.bin`);
  const map = new Map();
  if (existsSync(path)) {
    const bytes = readFileSync(path);
    const record = 32 + dimensions * 4;
    for (let offset = 0; offset + record <= bytes.length; offset += record) {
      const key = bytes.subarray(offset, offset + 32).toString("hex");
      map.set(key, new Float32Array(bytes.buffer.slice(bytes.byteOffset + offset + 32, bytes.byteOffset + offset + record)));
    }
  }
  let dirty = false;
  return {
    get: (key) => map.get(key),
    set(key, vector) {
      map.set(key, vector);
      dirty = true;
    },
    get size() {
      return map.size;
    },
    flush() {
      if (!dirty) return;
      mkdirSync(dirname(path), { recursive: true });
      const parts = [];
      for (const [key, vector] of map)
        parts.push(Buffer.from(key, "hex"), Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength));
      writeFileSync(`${path}.tmp`, Buffer.concat(parts));
      renameSync(`${path}.tmp`, path);
      dirty = false;
    },
  };
}

/** L2-normalise in place (a zero vector stays zero). */
export function normalize(vector) {
  let sum = 0;
  for (const value of vector) sum += value * value;
  const norm = Math.sqrt(sum);
  if (norm > 0) for (let index = 0; index < vector.length; index += 1) vector[index] /= norm;
  return vector;
}

/** Cosine of two normalised vectors, in Float32 accumulation order (the product's `rankDense` reads the same way). */
export function cosine(a, b) {
  let sum = 0;
  for (let index = 0; index < a.length; index += 1) sum += a[index] * b[index];
  return Math.fround(sum);
}

/**
 * Load a pinned embedder from the cache with remote access off. `embed(texts)` returns normalised Float32 vectors in
 * input order; repeated texts are read from the vector cache. Call `close()` to persist the cache.
 */
export async function loadEmbedder(name, { env = process.env, batch = 16 } = {}) {
  assertEmbedderPinned(name, { env });
  const pin = pinOf(name);
  const identity = embedderIdentity(name);
  const transformers = await import(join(runtimeDir(env), "node_modules", "@huggingface", "transformers", "dist", "transformers.node.mjs"));
  const { env: tenv, pipeline } = transformers;
  tenv.allowRemoteModels = false;
  tenv.allowLocalModels = true;
  tenv.localModelPath = `${modelsDir(env)}/`;
  tenv.useFSCache = false;
  // An absolute directory is read as a path, never resolved against the hub.
  const extractor = await pipeline("feature-extraction", join(modelsDir(env), pin.model, pin.revision), {
    dtype: "fp32",
    local_files_only: true,
  });
  const cache = openVectorCache(identity.id, pin.dimensions, env);
  let computed = 0;
  return {
    name,
    identity,
    dimensions: pin.dimensions,
    async embed(texts) {
      const keys = texts.map((text) => sha256(text));
      const missing = [...new Set(keys.filter((key) => !cache.get(key)))];
      const textOf = new Map(keys.map((key, index) => [key, texts[index]]));
      for (let start = 0; start < missing.length; start += batch) {
        const slice = missing.slice(start, start + batch);
        const tensor = await extractor(
          slice.map((key) => textOf.get(key)),
          { pooling: pin.pooling, normalize: true },
        );
        const dims = tensor.dims.at(-1);
        if (dims !== pin.dimensions) throw new Error(`DenseEmbedders: ${name} returned ${dims} dimensions, ${pin.dimensions} pinned`);
        for (const [row, key] of slice.entries()) cache.set(key, Float32Array.from(tensor.data.subarray(row * dims, (row + 1) * dims)));
        computed += slice.length;
      }
      return keys.map((key) => cache.get(key));
    },
    stats: () => ({ cached: cache.size, computed }),
    close: () => cache.flush(),
  };
}

/**
 * A deterministic fake embedder for tests: hashed unigrams and bigrams into `dimensions` buckets, normalised. Texts
 * that share words are near; it needs no model and no cache.
 */
export function createFakeEmbedder({ dimensions = 64, name = "fake" } = {}) {
  const embedOne = (text) => {
    const vector = new Float32Array(dimensions);
    const words =
      String(text)
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu) ?? [];
    const add = (token, weight) => {
      const digest = createHash("sha256").update(token).digest();
      vector[digest.readUInt32BE(0) % dimensions] += digest[4] & 1 ? weight : -weight;
    };
    words.forEach((word, index) => {
      add(word, 1);
      if (index > 0) add(`${words[index - 1]} ${word}`, 0.5);
    });
    return normalize(vector);
  };
  return {
    name,
    identity: { name, model: "fake", revision: "test", pooling: "hash", dimensions, files: {}, id: `fake@${dimensions}` },
    dimensions,
    embed: async (texts) => texts.map(embedOne),
    stats: () => ({ cached: 0, computed: 0 }),
    close: () => {},
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv.includes("--install")) {
    installRuntime();
    console.log(JSON.stringify(await installModels({ observe: argv.includes("--observe") }), null, 2));
  } else if (argv.includes("--check")) {
    const statuses = EMBEDDER_NAMES.map((name) => ({ ...embedderStatus(name), name }));
    console.log(JSON.stringify(statuses, null, 2));
    if (statuses.some((status) => !status.installed)) process.exit(1);
  } else {
    console.log("usage: embedders.mjs --install [--observe] | --check");
  }
}
