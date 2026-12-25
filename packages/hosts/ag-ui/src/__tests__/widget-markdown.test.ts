import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { JsonObject } from "@arnilo/prism";
import { createSecretRedactor } from "@arnilo/prism";
import { cardArguments } from "../../../channels/src/approval-card.js";
import { argumentText } from "../interrupt-arguments.js";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("code shared with the channel library", () => {
  it("widget_markdown_parser_matches_the_channel_parser", () => {
    const start = "/** A stretch of visible text";
    const [channel, widget] = ["../../../channels/src/markdown.ts", "../widget/markdown.ts"].map((path) => {
      const source = read(path);
      assert.ok(source.includes(start), path);
      return source.slice(source.indexOf(start));
    });
    assert.ok(widget === channel, "copy channels/src/markdown.ts to ag-ui/src/widget/markdown.ts (keep the header comment)");
  });

  it("interrupt_arguments_match_the_channel_card", () => {
    const redactor = createSecretRedactor(["s3cret-value"]);
    const cases: JsonObject[] = [
      {},
      { b: 1, a: { d: [3, { z: null, y: true }], c: "s3cret-value" } },
      { command: "rm -rf /\u202Etxt.\u200B\u{E0041}", "key\u2028": "a\tb\nc" },
      JSON.parse('{"__proto__":{"x":1},"ok":2}') as JsonObject,
    ];
    for (const args of cases) {
      for (const used of [undefined, redactor]) assert.equal(argumentText(args, used), cardArguments(args, used));
    }
    assert.match(argumentText(cases[2] as JsonObject, undefined) as string, /\\u202e.*\\u200b\\udb40\\udc41/);
  });
});
