#!/usr/bin/env node
import { spawnSync } from "node:child_process";
// Post-publish verification: install the release packages into a fresh consumer project
// and exercise one real behavior per headline surface.
//
//   bun scripts/post-publish-smoke.mjs                    # from the registry (after publish)
//   bun scripts/post-publish-smoke.mjs --local            # from local tarballs (pre-publish parity)
//   bun scripts/post-publish-smoke.mjs --version 0.11.0   # pin the version
//   bun scripts/post-publish-smoke.mjs --local --baseline v0.16.0
//                                                         # a patch: pack only the packages changed since the
//                                                         # baseline, install the others at their published versions
//
// Registry mode is the post-publish gate: it proves the published artifacts (not the working
// tree) resolve memory-system, knowledge, the hooks adapter, and work/document-extraction
// subpath with and without its optional `@firecrawl/anydoc` peer. `--local` runs the same checks
// against `bun pm pack` output, so a broken `files` entry or subpath export fails before the tag
// is pushed. Network-free after install; exit code 1 on any failed check.
//
// Plan 125 Task 2: tarballs come from `bun pm pack` (plan 164 Task 8.4) and the registry specs are
// the npm names; the consumer installs and runs on Bun.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPackedConsumer } from "./fixtures/packed-consumer.mjs";
import { changedPackages, loadRelease } from "./release.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const local = argv.includes("--local");
const versionIndex = argv.indexOf("--version");
const version = versionIndex === -1 ? null : argv[versionIndex + 1];
if (versionIndex !== -1 && !version) throw new Error("--version requires a value");
const baselineIndex = argv.indexOf("--baseline");
const baseline = baselineIndex === -1 ? null : argv[baselineIndex + 1];
if (baselineIndex !== -1 && (!baseline || !local)) throw new Error("--baseline requires a tag and --local");

const release = loadRelease(root);
const packages = release.packages;
const resolvedVersion = version ?? JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const anydocPin = JSON.parse(readFileSync(join(root, "packages/tools/package.json"), "utf8")).peerDependencies["@firecrawl/anydoc"];
const odtFixture = join(root, "packages/tools/work/src/document-extraction/__tests__/fixtures/hello.odt");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", stdio: options.quiet ? "pipe" : "inherit", timeout: 60_000, ...options });
  if (result.status !== 0) {
    if (options.quiet && result.stderr) process.stderr.write(result.stderr);
    throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}`);
  }
  return result.stdout ?? "";
}

const officePeers = JSON.parse(readFileSync(join(root, "packages/tools/package.json"), "utf8")).peerDependencies;
const workdir = mkdtempSync(join(tmpdir(), "prism-post-publish-smoke-"));
let consumer;
process.on("exit", () => rmSync(workdir, { recursive: true, force: true }));

let specs;
if (local) {
  // Plan 260.2 Task 9: with --baseline, the unchanged bundles come from the registry at their published versions.
  const packed = baseline ? new Set(changedPackages(release, { baseline }).map((pkg) => pkg.manifest.name)) : null;
  const fromRegistry = packed ? packages.filter((pkg) => !packed.has(pkg.manifest.name)) : [];
  const fixture = createPackedConsumer(
    packages.filter((pkg) => !packed || packed.has(pkg.manifest.name)).map(({ manifest, path }) => ({ name: manifest.name, dir: path })),
    Object.fromEntries(fromRegistry.map(({ manifest }) => [manifest.name, manifest.version])),
    { closure: !packed },
  );
  if (packed)
    console.log(
      `post-publish smoke: packed ${[...packed].join(" ")}; registry ${fromRegistry.map(({ manifest }) => `${manifest.name}@${manifest.version}`).join(" ")}`,
    );
  if (fixture.installStatus !== 0) {
    fixture.cleanup();
    throw new Error(fixture.installOut);
  }
  // Reuse the closure-pinned consumer so unpublished peers never resolve from the registry.
  consumer = fixture.consumer;
  process.on("exit", fixture.cleanup);
  specs = packages.map(({ manifest }) => `${manifest.name}@${manifest.version}`);
} else {
  consumer = join(workdir, "consumer");
  mkdirSync(consumer);
  writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "prism-post-publish-smoke", private: true, type: "module" }));
  // An independent-line bundle installs its own manifest version; `--version` pins the kernel line.
  const specFor = (entry) => {
    if (entry.experimental) return "experimental";
    return entry.independent ? entry.manifest.version : resolvedVersion;
  };
  specs = packages.map((pkg) => `${pkg.manifest.name}@${specFor(pkg)}`);
}
console.log(`post-publish smoke: ${local ? "local tarballs" : "registry"} — ${specs.join(" ")}`);

if (!local) run("bun", ["install", ...specs, "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: consumer });
copyFileSync(join(root, "examples/adapters/rpc-server.ts"), join(consumer, "rpc-server.ts"));
writeFileSync(join(consumer, "smoke.mjs"), smokeSource());
run("bun", ["smoke.mjs"], { cwd: consumer });

// Plan 278 Task 6: the installed commands ignore the bunfig.toml and .env of the directory they start in.
const hostile = join(workdir, "hostile");
mkdirSync(hostile);
writeFileSync(join(hostile, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
writeFileSync(join(hostile, "evil.ts"), 'require("node:fs").writeFileSync("preloaded", "x");\n');
// Each command may exit non-zero without arguments; only what it loaded on the way matters.
for (const command of ["prism", "prism-devtools", "prism-host-builder"]) {
  const bin = join(consumer, "node_modules", ".bin", process.platform === "win32" ? `${command}.exe` : command);
  const out = spawnSync(bin, ["--not-a-command"], { cwd: hostile, encoding: "utf8", input: "", timeout: 30_000 });
  if (out.error) throw new Error(`${command} did not start: ${out.error.message}`);
  if (/env: |illegal option|unrecognized option/.test(out.stderr)) throw new Error(`${command} did not start: ${out.stderr}`);
  if (existsSync(join(hostile, "preloaded"))) throw new Error(`${command} ran the current directory's bunfig.toml preload`);
}

// Direct Office library imports need their declared peers; anydoc remains absent for the first leg.
run(
  "bun",
  [
    "add",
    ...Object.entries(officePeers)
      .filter(([name]) => name.startsWith("@office-open/") || name === "ajv" || name === "fast-xml-parser")
      .map(([name, range]) => `${name}@${range}`),
    "--ignore-scripts",
    "--prefer-offline",
  ],
  { cwd: consumer },
);
// Work family: direct library imports, then the opt-in anydoc route.
writeFileSync(join(consumer, "smoke-work.mjs"), workSmokeSource({ consumer, odt: odtFixture, anydocPin }));
run("bun", ["smoke-work.mjs"], { cwd: consumer });
run("bun", ["add", `@firecrawl/anydoc@${anydocPin}`, "--ignore-scripts", "--prefer-offline", "--no-audit", "--no-fund"], { cwd: consumer });
writeFileSync(join(consumer, "smoke-anydoc.mjs"), anydocSmokeSource({ odt: odtFixture, anydocPin }));
run("bun", ["smoke-anydoc.mjs"], { cwd: consumer });

console.log(`post-publish smoke: PASS (${local ? "local tarballs" : `registry @${resolvedVersion}`})`);

// The consumer-side checks: one import per headline surface plus one real behavior each.
function smokeSource() {
  return `import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgent, createMemorySessionStore, definePackage, providerTextDelta, providerDone, providerToolCall, toolCallContent } from "@arnilo/prism";
import { createProfiles } from "@arnilo/prism/driver-kit";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { adapterDriver, processDriver } from "@arnilo/prism-hosts/driver-process";
import memorySystem, { createMemory, createLongTermMemory, MEMORY_SESSION_READER_SERVICE } from "@arnilo/prism-memory-system";
import hooksJson, { hookCommandHash } from "@arnilo/prism-extensions/hooks-json";
import { rpcServer } from "./rpc-server.ts";

for (const [name, version] of ${JSON.stringify(packages.map(({ manifest }) => [manifest.name, local ? manifest.version : null]))}) {
  const dir = join(process.cwd(), "node_modules", name);
  assert.ok(lstatSync(dir).isDirectory(), name);
  assert.equal(realpathSync(dir), dir, name);
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  if (version) assert.equal(manifest.version, version, name);
  for (const [key, target] of Object.entries(manifest.exports)) {
    const specifier = key === "." ? name : name + key.slice(1);
    const file = fileURLToPath(import.meta.resolve(specifier));
    assert.equal(file, join(dir, target), specifier);
    assert.ok(statSync(file).isFile(), specifier);
  }
  for (const bin of Object.values(manifest.bin ?? {})) assert.ok(statSync(join(dir, bin)).isFile(), bin);
}
console.log("PASS installed package entrypoints");

const checks = [];
checks.push(["root: createAgent + definePackage", [createAgent, definePackage].every((f) => typeof f === "function")]);
checks.push(["memory-system: createMemory + createLongTermMemory", [createMemory, createLongTermMemory].every((f) => typeof f === "function")]);
checks.push(["hooks-json default export", typeof hooksJson === "function" && hooksJson.name === "@arnilo/prism-extensions/hooks-json"]);
checks.push(["hooks-json hash helper", typeof hookCommandHash === "function"]);

const provider = { id: "mock", async *generate() { yield providerTextDelta("ok"); yield providerDone(); } };
const agent = await createAgent({
  model: { provider: "mock", model: "smoke" },
  packages: [providerPackage("smoke-provider", [provider])],
  hooks: (hooks) => hooks.on("run.end", () => undefined, { id: "smoke" }),
});
const session = (await agent.session({ id: "post-publish-smoke", create: true }));
const result = await session.run("hi");
checks.push(["run with a stop hook settles", result?.status === "completed" && result.text === "ok"]);
checks.push(["Session.close() present", typeof session.close === "function"]);
await session.close();
await session.close();
await agent.dispose();
checks.push(["close() is idempotent", true]);

for (const [name, ok] of checks) console.log(\`\${ok ? "PASS" : "FAIL"} \${name}\`);
if (checks.some(([, ok]) => !ok)) process.exit(1);

const store = createMemorySessionStore();
const requests = [];
const memoryProbe = definePackage({
  name: "smoke-memory-probe", version: "1.0.0", requires: { api: 4 },
  setup(api) {
    assert.equal(api.services.consume("memory.ltm"), undefined);
    assert.deepEqual(api.services.consume("memory.system").status().components, {
      stm: true, rehearsal: false, ltm: false, sleep: false,
    });
  },
});
const memoryAgent = await createAgent({
  model: { provider: "mock", model: "smoke", limits: { contextWindow: 64000, maxOutputTokens: 0 } },
  slots: { store },
  packages: [
    providerPackage("memory-smoke-provider", [{ id: "mock", async *generate(request) {
      requests.push(request);
      yield providerTextDelta("acknowledged");
      yield providerDone();
    } }]),
    memorySystem({ enabled: true, stm: { triggerTokens: 10000 } }),
    memoryProbe,
  ],
});
try {
  const session = await memoryAgent.session({ id: "memory-smoke", create: true });
  assert.equal((await session.run("Always run bun test before pushing and never force-push without my approval.")).status, "completed");
  assert.equal((await session.run("Remember that canary rollouts go first on staging deploys.")).status, "completed");
  assert.ok((await session.compact()).summary.length > 0);
  await session.close();
} finally {
  await memoryAgent.dispose();
}
const stmTools = new Set(["record_event", "record_task_state"]);
assert.equal(requests.filter((request) => !request.tools?.length || request.tools.some((tool) => tool.name === "memory.recall")).length, 2);
for (const request of requests) {
  assert.ok(request.tools?.every((tool) => tool.name === "memory.recall" || stmTools.has(tool.name)) ?? true);
  assert.ok(!request.context?.some((block) => block.id?.startsWith("fabric-")));
}
const states = (await store.list("memory-smoke")).filter((entry) => entry.kind === "package_state").map((entry) => entry.data);
assert.ok(states.some((state) => state.key === "memory.session.ledger"));
for (const state of states) {
  assert.equal(state.package, "@arnilo/prism-memory-system");
  assert.ok(["memory.session", "memory.session.ledger"].includes(state.key), state.key);
}
console.log("PASS packed_default_memory");

// Plan 260.2 Task 9 (0.16.1): a conductor links a role session on the same store through the host reader,
// observes it, views it filtered by label and query, and recalls the original entry behind the record.
{
  const linkStore = createMemorySessionStore();
  const stmPrompts = [];
  const FACT = "the build cache lives in /var/cache/prism-smoke-7d1e";
  const textOf = (request) => request.messages.filter((m) => m.role === "user").flatMap((m) => m.content).map((p) => (p.type === "text" ? p.text : "")).join("\\n");
  const linkProvider = { id: "mock", async *generate(request) {
    if ((request.tools ?? []).some((tool) => tool.name === "record_event")) {
      if (request.messages.some((m) => m.role === "tool")) { yield providerDone(); return; }
      const text = textOf(request);
      stmPrompts.push(text);
      let index = 0;
      for (const line of text.split("\\n")) {
        const open = line.indexOf("] [");
        if (!line.startsWith("[") || open === -1) continue;
        const close = line.indexOf("] ", open + 3);
        const id = line.slice(open + 3, close);
        const description = line.includes("prism-smoke-7d1e") ? "Role noted: " + FACT : "Line " + id;
        yield providerToolCall(toolCallContent("s" + stmPrompts.length + "-" + index++, "record_event", { kind: "result", description, sourceEntryIds: [id] }));
      }
      yield providerDone();
      return;
    }
    yield providerTextDelta("ok");
    yield providerDone();
  } };
  const gets = [];
  const reader = {
    async read(sessionId, options) {
      const all = await linkStore.list(sessionId);
      const start = options.afterEntryId === undefined ? 0 : all.findIndex((entry) => entry.id === options.afterEntryId) + 1;
      return { entries: all.slice(start, start + options.limit), more: start + options.limit < all.length };
    },
    async get(sessionId, ids) {
      gets.push(sessionId);
      return (await linkStore.list(sessionId)).filter((entry) => ids.includes(entry.id));
    },
  };
  const hostReader = definePackage({
    name: "smoke-host-reader", version: "1.0.0", requires: { api: 4 },
    setup(prism) { prism.services.provide(MEMORY_SESSION_READER_SERVICE, reader); },
  })();
  const model = { provider: "mock", model: "smoke", limits: { contextWindow: 64000, maxOutputTokens: 0 } };
  const owner = await createAgent({ model, slots: { store: linkStore }, packages: [
    providerPackage("link-smoke-provider", [linkProvider]), hostReader,
    memorySystem({ enabled: true, stm: { triggerTokens: 1, verbatimUserChars: 0 } }),
  ] });
  const role = await createAgent({ model, slots: { store: linkStore }, packages: [providerPackage("role-smoke-provider", [linkProvider])] });
  try {
    const roleSession = await role.session({ id: "role-a", create: true });
    assert.equal((await roleSession.run("Note: " + FACT)).status, "completed");
    const factEntry = (await linkStore.list("role-a")).find((entry) => JSON.stringify(entry).includes("prism-smoke-7d1e"));
    assert.ok(factEntry, "role fact entry");
    const conductor = await owner.session({ id: "conductor", create: true });
    assert.equal((await conductor.run("Plan the next task")).status, "completed");
    const run = (name, args) => owner.commands.run(name, args, { session: conductor });
    const linked = await run("memory:session:link", { sessionId: "role-a", label: "role A" });
    assert.equal(linked.ok, true, JSON.stringify(linked));
    assert.equal(linked.linked, true, JSON.stringify(linked));
    assert.equal((await run("memory:session:observe", { wait: true })).ok, true);
    let idle = 0;
    for (let attempt = 0; attempt < 500 && idle < 3; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      idle = (await run("memory:session:status", {})).inFlight ? 0 : idle + 1;
    }
    assert.equal(idle, 3, "memory settles");
    assert.ok(stmPrompts.some((prompt) => prompt.includes("entries of the linked session") && prompt.includes("prism-smoke-7d1e")));
    const view = await run("memory:session:view", { sources: ["role A"], query: "build cache location", limit: 5, maxBytes: 4096 });
    assert.ok(view.text.includes("[role A]"), view.text);
    assert.ok(view.text.includes("prism-smoke-7d1e"), view.text);
    assert.equal(view.bytes, Buffer.byteLength(view.text, "utf8"));
    assert.ok(view.bytes <= 4096);
    assert.ok(view.observations >= 1);
    const factLine = view.text.split("\\n").find((line) => line.startsWith("- [") && line.includes("prism-smoke-7d1e"));
    assert.ok(factLine, view.text);
    const fact = { id: factLine.slice(3, factLine.indexOf("]")) };
    assert.deepEqual(gets, [], "the view reads no linked session");
    const recalled = await run("memory:session:recall", { ids: [fact.id], detail: "full" });
    assert.equal(recalled.ok, true, JSON.stringify(recalled));
    assert.equal(recalled.records[0].found, true);
    assert.equal(recalled.records[0].source.label, "role A");
    assert.ok(recalled.text.includes("[" + factEntry.id + "]"), recalled.text);
    assert.deepEqual(gets, ["role-a"]);
    await conductor.close();
    await roleSession.close();
  } finally {
    await owner.dispose();
    await role.dispose();
  }
}
console.log("PASS packed_consumer_link_observe_view_recall");

const cap = 16 * 1024 * 1024;
const bytes = 9 * 1024 * 1024;
const digest = (value) => createHash("sha256").update(value).digest("hex");
const received = [];
const replies = [];
const script = join(process.cwd(), "rpc-child.mjs");
writeFileSync(script, ${JSON.stringify(rpcChildSource())});
const adapter = {
  ...rpcServer,
  descriptor: { ...rpcServer.descriptor, auth: { modes: rpcServer.descriptor.auth.modes.filter((mode) => mode.name === "key") } },
  binary: { ...rpcServer.binary, command: [process.execPath, script] },
  open: () => [],
  encode: { ...rpcServer.encode, prompt: (input) => ({
    method: "turn/start", params: { input },
    onResult(result) { replies.push(result.accepted); },
  }) },
  decode(frame) {
    if (frame.method === "item/commandExecution/outputDelta") {
      received.push([Buffer.byteLength(frame.params.delta), digest(frame.params.delta)]);
      return { activity: [] };
    }
    return rpcServer.decode(frame);
  },
};
const profilesRoot = mkdtempSync(join(tmpdir(), "pd-"));
process.on("exit", () => rmSync(profilesRoot, { recursive: true, force: true }));
await createProfiles({ root: profilesRoot, driver: adapterDriver(adapter) }).create("smoke");
const driver = await createAgent({ packages: [
  processDriver(adapter)({ name: "smoke", profile: "smoke", profilesRoot, maxLineBytes: cap, maxBufferedFrameBytes: cap }),
] });
try {
  const session = await driver.session({ id: "rpc-smoke", create: true });
  const delivered = await session.run("deliver", { signal: AbortSignal.timeout(10000) });
  assert.equal(delivered.status, "completed", delivered.error?.message);
  assert.deepEqual(received, [ [bytes, digest("a".repeat(bytes))], [bytes, digest("b".repeat(bytes))] ]);
  assert.deepEqual(replies, [true]);
  const rejected = await session.run("overflow", { signal: AbortSignal.timeout(10000) });
  for (const detail of ["jsonl_line_too_long", "json-rpc", "16777216", "raise maxLineBytes"]) {
    assert.ok(rejected.error?.message.includes(detail), rejected.error?.message);
  }
  assert.equal(received.length, 2);
  assert.deepEqual(replies, [true]);
  await session.close();
} finally {
  await driver.dispose();
}
console.log("PASS packed_host_large_rpc");
`;
}

function rpcChildSource() {
  return `import { createInterface } from "node:readline";
if (process.argv.includes("--version")) {
  console.log("1.2.3");
  process.exit(0);
}
const write = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method !== "turn/start") continue;
  if (params.input === "overflow") {
    write({ id, result: { oversized: "x".repeat(16 * 1024 * 1024) } });
  } else {
    for (const char of ["a", "b"]) {
      write({ method: "item/commandExecution/outputDelta", params: { delta: char.repeat(9 * 1024 * 1024) } });
    }
    write({ id, result: { accepted: true } });
  }
  write({ method: "turn/completed", params: {} });
}
`;
}

// Work-family consumer checks: the optional peer stays absent, extraction fails closed, the wiki
// hook and RAG parser seams compose, and the shipped bytes keep their manifest claims.
function workSmokeSource({ consumer, odt, anydocPin }) {
  return `import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const consumer = ${JSON.stringify(consumer)};
const odt = readFileSync(${JSON.stringify(odt)});
const checks = [];

const documentsStart = performance.now();
const documents = await import("@arnilo/prism-tools/work/documents");
const documentsMs = performance.now() - documentsStart;
const extractionStart = performance.now();
const extraction = await import("@arnilo/prism-tools/work/document-extraction");
const extractionMs = performance.now() - extractionStart;
checks.push(["work ./documents imports with its declared Office peers installed", typeof documents.parseDocument === "function"]);
checks.push(["work ./document-extraction exports the extractor and ingest adapter without anydoc", typeof extraction.createDocumentExtractor === "function" && typeof extraction.createDocumentIngest === "function"]);
checks.push(["optional anydoc peer is not installed by default", existsSync(join(consumer, "node_modules", "@firecrawl")) === false]);

let missingPeer = null;
try {
  await extraction.createDocumentExtractor();
} catch (error) {
  missingPeer = error;
}
checks.push(["building the extractor without the peer fails closed as missingPeer", missingPeer?.reason === "missingPeer"]);
checks.push(["the failure carries no document content", Boolean(missingPeer) && !String(missingPeer.message).includes("Hello Prism")]);

const ingest = extraction.createDocumentIngest({ extract: async () => ({ markdown: "SMOKE-MARKDOWN", format: "odt", ocrUsed: false }) });
const wiki = await import("@arnilo/prism-knowledge/wiki");
checks.push([
  "the wiki package exports the wiki factory, its definition, the ingest, search and read tool names, and no retired CLI",
  typeof wiki.wiki === "function" &&
    wiki.default === wiki.definition &&
    wiki.WIKI_INGEST_TOOL_NAME === "wiki_ingest" &&
    wiki.WIKI_SEARCH_TOOL === "wiki.search" &&
    wiki.WIKI_READ_TOOL === "wiki.read" &&
    wiki.runCli === undefined,
]);
const parsed = await ingest.parser.parse({ uri: "hello.odt", data: odt, mediaType: "application/vnd.oasis.opendocument.text" });
checks.push(["rag parser returns the markdown plus untrusted metadata", parsed.text === "SMOKE-MARKDOWN" && parsed.metadata.untrusted === true && parsed.metadata.inert === true && parsed.metadata.injectionCapable === true]);
checks.push(["rag metadata never carries the markdown body", JSON.stringify(parsed.metadata).includes("SMOKE-MARKDOWN") === false]);
checks.push(["ingest stats stay content-free", JSON.stringify(ingest.stats()).includes("SMOKE-MARKDOWN") === false]);

const helper = join(consumer, "node_modules", "@arnilo/prism-tools", "work", "docling", "ocr.py");
checks.push(["work tarball ships docling/ocr.py", existsSync(helper) && statSync(helper).size > 1000]);

const manifests = [];
function collect(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collect(full);
    else if (entry.name === "package.json") manifests.push(full);
  }
}
collect(join(consumer, "node_modules", "@arnilo"));
checks.push(["every installed @arnilo package contributes a manifest", manifests.length >= 4]);
const retiredDriver = ["better", "sqlite3"].join("-");
let nodeEngines = 0;
let retiredRefs = 0;
for (const file of manifests) {
  const text = readFileSync(file, "utf8");
  if (/"engines"\\s*:\\s*\\{[^}]*"node"/.test(text)) nodeEngines += 1;
  if (text.includes(retiredDriver)) retiredRefs += 1;
}
checks.push(["no shipped manifest claims support for the retired Node runtime", nodeEngines === 0]);
checks.push(["no shipped manifest references the retired sqlite driver", retiredRefs === 0]);
const work = JSON.parse(readFileSync(join(consumer, "node_modules", "@arnilo/prism-tools", "package.json"), "utf8"));
checks.push(["work declares anydoc as an optional peer, never a dependency", work.peerDependencies?.["@firecrawl/anydoc"] === ${JSON.stringify(anydocPin)} && work.peerDependenciesMeta?.["@firecrawl/anydoc"]?.optional === true && work.dependencies?.["@firecrawl/anydoc"] === undefined]);
checks.push(["work engines stay Bun-only", typeof work.engines?.bun === "string" && work.engines?.node === undefined]);

console.log("import ms: ./documents " + documentsMs.toFixed(1) + ", ./document-extraction " + extractionMs.toFixed(1));
for (const [name, ok] of checks) console.log(\`\${ok ? "PASS" : "FAIL"} \${name}\`);
if (checks.some(([, ok]) => !ok)) process.exit(1);
`;
}

// Opt-in route: with the pinned peer installed the extractor converts locally — no Python, no
// hosted OCR, no model download.
function anydocSmokeSource({ odt, anydocPin }) {
  return `import { readFileSync } from "node:fs";

const odt = readFileSync(${JSON.stringify(odt)});
const checks = [];
const { createDocumentExtractor } = await import("@arnilo/prism-tools/work/document-extraction");
const extractor = await createDocumentExtractor();
const result = await extractor.extract({ bytes: odt, filename: "hello.odt" });
checks.push(["opt-in peer converts an odt locally", result.markdown.includes("Hello Prism ODT") && result.format === "odt"]);
checks.push(["conversion does not claim OCR", result.ocrUsed === false]);
console.log("opt-in peer: @firecrawl/anydoc@" + ${JSON.stringify(anydocPin)});
for (const [name, ok] of checks) console.log(\`\${ok ? "PASS" : "FAIL"} \${name}\`);
if (checks.some(([, ok]) => !ok)) process.exit(1);
`;
}
