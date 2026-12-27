#!/usr/bin/env node
import { describe, it } from "bun:test";
/**
 * Plan 267 Task 4: the small helpers `@arnilo/prism/util` exports (`errorMessage`, `isRecord`,
 * `asRecord`, `utf8ByteLength`, `clipUtf8`, `delay`) have no local copy in the kernel, the packages
 * or the apps. A function of one of those names, or of a name its former copies used (`messageOf`,
 * `isPlainObject`, `byteLength`, `abortableSleep`, `sleep`, `truncateUtf8`), is allowed only when its
 * contract differs from the util helper, and the allow-list below says how.
 *
 * Out of scope: tests, `src/util/` (the helpers themselves) and `packages/memory/**` (the memory track).
 * The scanned files are the ones git tracks or would track, the set `bun run lint` sees.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const NAMES = [
  "errorMessage",
  "messageOf",
  "isRecord",
  "isPlainObject",
  "asRecord",
  "utf8ByteLength",
  "byteLength",
  "abortableSleep",
  "delay",
  "sleep",
  "clipUtf8",
  "truncateUtf8",
];

const DEFINITION = new RegExp(`^\\s*(?:export\\s+)?(?:async\\s+)?function\\s+(${NAMES.join("|")})\\b`, "gm");

/** `path name` → why this same-named function is not the util helper. */
export const ALLOWED = new Map([
  ["src/driver-kit/relay-protocol.ts isRecord", "the relay's import closure is pinned by relay_imports_only_relay_module"],
  ["src/hooks/bus.ts isRecord", "accepts arrays; hook results and payload args depend on it"],
  ["src/json-safe.ts isPlainObject", "also requires an Object.prototype or null prototype"],
  [
    "packages/hosts/kit/src/config.ts isPlainObject",
    "also requires an Object.prototype or null prototype; config merge refuses class/custom prototypes",
  ],
  ["src/provider-kit/transport.ts errorMessage", "joins the cause's message"],
  ["src/testing/driver-conformance.ts delay", "takes no signal"],
  ["packages/extensions/mcp/src/reconnect.ts delay", "resolves false on abort instead of rejecting"],
  [
    "packages/extensions/workflows/src/util.ts sleep",
    "rejects with an AbortError DOMException (callers test isAbortError) and returns at once for ms <= 0",
  ],
  ["packages/hosts/ag-ui/src/ag-ui-mapper.ts truncateUtf8", "keeps its marker inside the byte budget"],
  ["packages/hosts/channels/src/adapter-kit.ts delay", "resolves on abort"],
  ["packages/hosts/channels/src/approvals.ts asRecord", "validates the approval record shape"],
  ["packages/hosts/channels/src/runtime-reconcile.ts delay", "unref'd timer, no signal"],
  ["packages/hosts/devtools/src/ui/inspector.ts errorMessage", "reads the message out of an HTTP error body"],
  ["packages/hosts/evals/src/curate.ts messageOf", "returns the Message of a message.completed event"],
  ["packages/knowledge/rag/src/util.ts byteLength", "takes unknown and measures JSON.stringify for non-strings"],
  ["packages/tools/coding/src/agent/forge/github.ts asRecord", "throws a ForgeError on a non-record"],
  ["packages/tools/work/src/connectors/args.ts asRecord", "a connector argument parser, owned by the tools-work plan (plan 267 Task 4)"],
  ["packages/tools/work/src/connectors/normalize.ts truncateUtf8", "returns { text, truncated }"],
]);

function inScope(path) {
  if (!/\.(ts|tsx|mts|js|mjs)$/.test(path)) return false;
  if (path.includes("/__tests__/") || /\.test\.[mc]?[jt]sx?$/.test(path)) return false;
  if (path.startsWith("src/util/")) return false;
  if (path.startsWith("packages/memory/")) return false;
  return path.startsWith("src/") || path.startsWith("packages/") || path.startsWith("apps/");
}

/** Every `path name` that defines one of the watched helper names in `source`. */
export function findDefinitions(path, source) {
  return [...source.matchAll(DEFINITION)].map((match) => `${path} ${match[1]}`);
}

function liveDefinitions() {
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--", "src", "packages", "apps"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\n")
    .filter(inScope);
  const found = new Set();
  for (const path of files) {
    let source;
    try {
      source = readFileSync(join(ROOT, path), "utf8");
    } catch (error) {
      // A file git lists but the tree no longer has (deleted, not yet staged) defines nothing.
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    for (const key of findDefinitions(path, source)) found.add(key);
  }
  return found;
}

describe("plan 267 Task 4: util helpers have no local copies", () => {
  it("no_local_copies_of_util_helpers", () => {
    const found = liveDefinitions();
    const unexpected = [...found].filter((key) => !ALLOWED.has(key)).sort();
    assert.deepEqual(unexpected, [], "import these from @arnilo/prism/util, or allow-list the copy with its different contract");
    const stale = [...ALLOWED.keys()].filter((key) => !found.has(key)).sort();
    assert.deepEqual(stale, [], "allow-list entries whose definition is gone: drop them");
  });

  it("util_copies_matcher_finds_planted_definitions", () => {
    const source = [
      "export function errorMessage(error: unknown): string {",
      "  async function delay(ms: number) {}",
      "function isRecordish(value: unknown) {}",
      "const isRecord = (value: unknown) => true;",
    ].join("\n");
    assert.deepEqual(findDefinitions("packages/x/src/a.ts", source), ["packages/x/src/a.ts errorMessage", "packages/x/src/a.ts delay"]);
  });
});
