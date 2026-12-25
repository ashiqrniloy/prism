/**
 * Plan 267 Task 10. Check first-party package JSON Schemas against runtime source tokens.
 * Matching the last segment is a heuristic. An unrelated use of the same name can count.
 * Function options (connectTelegram, CH-8, plan 263), store tables (SK-18, plan 261),
 * workflow cancel records (W11, plan 260), ledger traceId (K10, plan 255), and
 * disable.packages (KP-4, plan 256) are outside package config.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { activeBundles } from "./bundles.mjs";
import { blankComments } from "./source-literals.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
// Every exception must name its package, key, finding and plan. Delete it when the key is read or removed.
const ALLOW_LIST = [];
// Match explicit handoffs so keys used only by a shared consumer still have an owning source file.
const FORWARDS = [
  ["@arnilo/prism-ai/", "transport", ["src/provider-kit/transport.ts", "src/provider-kit/provider-package.ts"]],
  [
    "@arnilo/prism-ai/",
    "models",
    ["src/provider-kit/provider-package.ts", "src/agent/models.ts", "src/models/estimate.ts", "src/provider-kit/cache-helpers.ts"],
    "registerKeyedProvider",
  ],
  ["@arnilo/prism-extensions/delegate", "children.limits", ["src/run-limits.ts"]],
  ["@arnilo/prism-extensions/store-", "queryLimits", ["src/contracts-core/session.ts"]],
  // Both SQL stores hand `encryption` to `configuredEncryption`; the shared codec reads its keys.
  [
    "@arnilo/prism-extensions/store-",
    "encryption",
    ["packages/extensions/store-codecs/src/encryption-config.ts", "packages/extensions/store-codecs/src/codec.ts"],
    "configuredEncryption",
  ],
  ["@arnilo/prism-extensions/compaction", "trigger", ["src/contracts-core/compaction.ts"]],
  // Both packages compile the same object with the kernel's evaluator.
  ["@arnilo/prism-tools/web", "egress", ["src/net/egress.ts"], "createEgressPolicy"],
  ["@arnilo/prism-tools/browser", "egress", ["src/net/egress.ts"], "createEgressPolicy"],
  ["@arnilo/prism-memory-system", "worker", ["packages/memory/core/src/worker.ts"]],
  ["@arnilo/prism-memory-system", "ltm.store.markdown.indexWrite", ["packages/memory/core/src/fabric/index.ts"]],
  ["@arnilo/prism-knowledge/wiki", "consolidate.workerLimits", ["packages/memory/core/src/worker.ts"]],
];

function* configPaths(schema, parent = []) {
  for (const [key, child] of Object.entries(schema.properties ?? {})) {
    const path = [...parent, key];
    yield path;
    yield* configPaths(child, path);
  }
  const items = Array.isArray(schema.items) ? schema.items : [schema.items];
  for (const child of [...items, ...(schema.allOf ?? []), ...(schema.anyOf ?? []), ...(schema.oneOf ?? [])]) {
    if (child && typeof child === "object") yield* configPaths(child, parent);
  }
}

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && !["__tests__", "__fixtures__", "test", "tests", "fixtures", "node_modules"].includes(entry.name)) {
      yield* sourceFiles(path);
    } else if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name) && !/\.(?:d|test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) {
      yield path;
    }
  }
}

function tokensIn(source) {
  const code = blankComments(source);
  const objects = [];
  const schemas = [];
  // Inline schemas can share a file with setup. Skip the schema objects, including required/default literals.
  for (const { 0: token, index } of code.matchAll(/[{}]|(?:\bproperties|(["']) {10}\1)\s*:/g)) {
    if (token === "{") objects.push({ index, schema: false });
    else if (token === "}") {
      const object = objects.pop();
      if (object?.schema) schemas.push([object.index, index + 1]);
    } else if (objects.length && (token.startsWith("properties") || source.slice(index + 1, index + 11) === "properties")) {
      objects.at(-1).schema = true;
    }
  }

  const tokens = new Set();
  let from = 0;
  for (const [to, end] of [...schemas.sort(([left], [right]) => left - right), [code.length, code.length]]) {
    if (to < from) continue;
    const text = code.slice(from, to);
    for (const [, member, binding, call] of text.matchAll(/\.\s*([$\w]+)|[{,]\s*([$\w]+)(?=\s*[,}:=])|([$\w]+)(?=\s*\()/g)) {
      tokens.add(member ?? binding ?? call);
    }
    for (const match of text.matchAll(/(["'`]) *\1/g)) {
      tokens.add(source.slice(from + match.index + 1, from + match.index + match[0].length - 1));
    }
    from = end;
  }
  return tokens;
}

function isForwarded(root, readTokens, local, name, key, leaf) {
  // The OpenRouter `provider` request field serializes the whole routing object for the remote reader.
  if (name === "@arnilo/prism-ai/openrouter" && key.startsWith("routing.") && local.has("routing")) return true;
  return FORWARDS.some(
    ([owner, parent, files, handoff = parent.split(".").at(-1)]) =>
      (owner === name || ((owner.endsWith("/") || owner.endsWith("-")) && name.startsWith(owner))) &&
      (key === parent || key.startsWith(`${parent}.`)) &&
      (local.has(handoff) || local.has(parent.split(".").at(-1))) &&
      files.some((file) => readTokens(join(root, file)).has(leaf)),
  );
}

export async function checkConfigKeys({ root = ROOT, allowList = ALLOW_LIST } = {}) {
  const checked = new Map();
  const fileTokens = new Map();
  function readTokens(file) {
    if (!fileTokens.has(file)) fileTokens.set(file, tokensIn(readFileSync(file, "utf8")));
    return fileTokens.get(file);
  }

  const definitions = new Set();
  const bundles = activeBundles(root);
  for (const bundle of bundles) {
    const bundleDir = join(root, bundle.dir);
    const manifest = JSON.parse(readFileSync(join(bundleDir, "package.json"), "utf8"));
    for (const { path, dir } of bundle.subpaths) {
      const entry = await import(pathToFileURL(join(bundleDir, manifest.exports[path])).href);
      for (const definition of Object.values(entry)) {
        if (
          typeof definition !== "function" ||
          typeof definition.name !== "string" ||
          !definition.config ||
          typeof definition.config !== "object" ||
          definitions.has(definition)
        )
          continue;
        definitions.add(definition);
        const local = new Set();
        for (const file of sourceFiles(join(bundleDir, dir, "src"))) {
          for (const token of readTokens(file)) local.add(token);
        }
        for (const segments of configPaths(definition.config)) {
          const key = segments.join(".");
          const leaf = segments.at(-1);
          const read = local.has(leaf) || isForwarded(root, readTokens, local, definition.name, key, leaf);
          checked.set(`${definition.name}:${key}`, { package: definition.name, key, read });
        }
      }
    }
  }

  if (definitions.size === 0) throw new Error("No first-party package config schemas found");
  const exceptions = new Map(allowList.map((entry) => [`${entry.package}:${entry.key}`, entry]));
  const unread = [...checked]
    .filter(([id, entry]) => !entry.read && !exceptions.has(id))
    .map(([, { package: name, key }]) => ({ package: name, key }));
  const stale = [...exceptions].filter(([id]) => checked.get(id)?.read !== false).map(([, entry]) => entry);
  return { bundles: bundles.length, definitions: definitions.size, keys: checked.size, unread, stale };
}

if (import.meta.main) {
  const result = await checkConfigKeys();
  if (process.argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`Checked ${result.keys} config keys in ${result.definitions} definitions across ${result.bundles} bundles.`);
    for (const entry of result.unread) console.error(`${entry.package} ${entry.key}: no read found`);
    for (const entry of result.stale)
      console.error(`${entry.package} ${entry.key}: remove the allow-list entry (${entry.finding}, plan ${entry.plan})`);
  }
  if (result.unread.length || result.stale.length) process.exitCode = 1;
}
