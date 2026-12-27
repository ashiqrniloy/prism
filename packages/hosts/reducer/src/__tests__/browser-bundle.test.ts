import { test } from "bun:test";
import assert from "node:assert/strict";
import { join } from "node:path";

type BrowserBuild = {
  build(options: { entrypoints: string[]; target: "browser"; minify?: boolean }): Promise<{
    success: boolean;
    logs: Array<{ message: string }>;
    outputs: Array<{ text(): Promise<string> }>;
  }>;
};

test("reducer_bundles_for_the_browser", async () => {
  const result = await (Bun as unknown as BrowserBuild).build({
    entrypoints: [join(import.meta.dirname, "..", "index.ts")],
    target: "browser",
    minify: false,
  });
  assert.equal(result.success, true, result.logs.map((log) => log.message).join("\n"));
  const output = result.outputs[0];
  assert.ok(output, "the browser build emitted an output");
  const text = await output.text();
  assert.ok(text.includes("initialAgentView"));
  assert.ok(text.includes("reduceAgentEvent"));
  assert.doesNotMatch(text, /(?:from\s*|require\(\s*)["']node:/);
  assert.doesNotMatch(text, /(?:from\s*|require\(\s*)["']@arnilo\/prism["']/);
  assert.doesNotMatch(text, /\bprocess\./);
});
