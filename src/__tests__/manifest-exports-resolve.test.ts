import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { resolvePackageExport } from "../manifest/exports-resolve.js";

describe("resolvePackageExport", () => {
  it("resolve_package_export_conditions_and_wildcards", () => {
    const exports = {
      ".": "./index.js",
      "./one": { import: "./one.mjs", require: "./one.cjs", default: "./one.js" },
      "./blocked": { require: null, default: "./one.js" },
      "./private/*": null,
      "./wild/*": "./wild-*.js",
      "./wild/deep/*": "./deep/*.js",
      "./conditional": { require: { unknown: "./private.js" }, default: "./conditional.js" },
      "./fallbacks": ["./a.js", { default: "./b.js" }],
      "./nested": { node: { bun: "./bun.js" } },
    };
    const table: Array<[unknown, string | undefined, string[]]> = [
      [exports, undefined, ["./index.js"]],
      [exports, "one", ["./one.cjs"]], // first accepted key in map order (`import` is not accepted)
      [exports, "blocked", []], // a null branch blocks before `default`
      [exports, "private/x", []],
      [exports, "wild/one", ["./wild-one.js"]],
      [exports, "wild/deep/two", ["./deep/two.js"]], // longest prefix wins
      [exports, "conditional", ["./conditional.js"]], // unknown inner condition falls through to `default`
      [exports, "fallbacks", ["./a.js", "./b.js"]],
      [exports, "nested", ["./bun.js"]],
      [exports, "missing", []],
      [exports, "one.js", []],
      ["./main.js", undefined, ["./main.js"]], // string sugar is the root only
      ["./main.js", "sub", []],
      [{ bun: "./bun.js", default: "./main.js" }, undefined, ["./bun.js"]], // condition sugar
      [undefined, undefined, []],
      [undefined, "sub", []],
    ];
    for (const [value, subpath, expected] of table) {
      assert.deepEqual(resolvePackageExport({ exports: value }, subpath), expected, `${JSON.stringify(value)} ${subpath}`);
    }
    assert.deepEqual(resolvePackageExport({ exports }, "one", ["import"]), ["./one.mjs"]);
  });
});
